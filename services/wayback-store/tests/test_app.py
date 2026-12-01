import hashlib
import json
import time
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from wayback_store.app import create_app

TOKEN = "t" * 32
H = {"Authorization": f"Bearer {TOKEN}"}


@pytest.fixture
def client(tmp_path: Path):
    def fake_convert(raw: Path, media_type: str) -> str:
        if media_type == "application/x-broken":
            raise RuntimeError("boom")
        if media_type == "application/json":
            raise ValueError("unsupported media type application/json")
        return "# converted\n" + raw.read_text()

    return TestClient(create_app(tmp_path, TOKEN, converter=fake_convert)), tmp_path


def test_refuses_to_start_without_token(tmp_path):
    with pytest.raises(ValueError):
        create_app(tmp_path, "")


def test_auth_required(client):
    c, _ = client
    rid = str(uuid.uuid4())
    assert c.put(f"/results/{rid}/0", content=b"x").status_code == 401
    assert c.put(f"/results/{rid}/0", content=b"x", headers={"Authorization": "Bearer wrong"}).status_code == 401


def test_result_roundtrip_and_containment(client):
    c, root = client
    rid = str(uuid.uuid4())
    r = c.put(f"/results/{rid}/2", content=b"hello", headers=H)
    assert r.status_code == 201
    body = r.json()
    assert body["byteSize"] == 5
    assert body["sha256"] == hashlib.sha256(b"hello").hexdigest()
    loc = Path(body["diskLocation"])
    assert loc.parent == root.resolve() / "results" / rid[:2] / rid
    assert loc.name.startswith("2-") and loc.suffix == ".bin"
    second = c.put(f"/results/{rid}/2", content=b"other", headers=H).json()["diskLocation"]
    assert second != body["diskLocation"]
    assert Path(body["diskLocation"]).read_bytes() == b"hello"
    assert c.get("/results", params={"location": body["diskLocation"]}, headers=H).content == b"hello"
    assert c.get("/results", params={"location": "/etc/passwd"}, headers=H).status_code == 400
    assert c.get("/results", params={"location": body["diskLocation"] + "/../../../../x"}, headers=H).status_code == 400
    assert c.put("/results/not-a-uuid/0", content=b"x", headers=H).status_code == 400
    assert c.delete("/results", params={"location": body["diskLocation"]}, headers=H).status_code == 204
    assert c.get("/results", params={"location": body["diskLocation"]}, headers=H).status_code == 404


def test_convert_writes_ai_copy_beside_raw(client):
    c, _ = client
    rid = str(uuid.uuid4())
    loc = c.put(f"/results/{rid}/0", content=b"<h1>x</h1>", headers=H).json()["diskLocation"]
    r = c.post("/convert", json={"diskLocation": loc, "mediaType": "text/html", "sourceUrl": "https://a/"}, headers=H)
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["aiLocation"] == loc[: -len(".bin")] + ".ai.md"
    data = Path(out["aiLocation"]).read_bytes()
    assert data == b"# converted\n<h1>x</h1>"
    assert out["aiSha256"] == hashlib.sha256(data).hexdigest()
    assert out["aiByteSize"] == len(data)


def test_convert_errors(client):
    c, _ = client
    rid = str(uuid.uuid4())
    loc = c.put(f"/results/{rid}/0", content=b"x", headers=H).json()["diskLocation"]
    assert c.post("/convert", json={"diskLocation": loc, "mediaType": "application/x-broken"}, headers=H).status_code == 422
    assert c.post("/convert", json={"diskLocation": loc, "mediaType": "application/json"}, headers=H).status_code == 415
    assert c.post("/convert", json={"diskLocation": "/etc/passwd", "mediaType": "text/html"}, headers=H).status_code == 400


def test_cache_protocol(client):
    c, _ = client
    key = "ab" * 32
    entry = {"status": 200, "statusText": "OK", "headers": {}, "body": "x", "expiry": time.time() * 1000 + 60_000}
    assert c.get(f"/cache/{key}", headers=H).status_code == 404
    assert c.put(f"/cache/{key}", content=json.dumps(entry), headers=H).status_code == 204
    assert c.get(f"/cache/{key}", headers=H).json()["body"] == "x"
    expired = dict(entry, expiry=1)
    assert c.put(f"/cache/{key}", content=json.dumps(expired), headers=H).status_code == 204
    assert c.get(f"/cache/{key}", headers=H).status_code == 404
    assert c.put("/cache/../../etc", content="{}", headers=H).status_code in (400, 404)
    assert c.put(f"/cache/{key}", content="not json", headers=H).status_code == 400
    assert c.delete("/cache", headers=H).status_code == 204


def test_health_has_no_paths(client):
    c, root = client
    r = c.get("/health")
    assert r.status_code == 200
    assert str(root) not in r.text
    assert r.json() == {"status": "ok", "components": {"disk": "ok", "docling": "ok"}}


def test_short_writes_are_completed(client, monkeypatch):
    """A nearly full disk can make os.write return fewer bytes; all must land."""
    import os as _os
    import wayback_store.app as appmod

    real_write = _os.write

    def dribble(fd, data):
        return real_write(fd, bytes(data[:3]))  # at most 3 bytes per call

    monkeypatch.setattr(appmod.os, "write", dribble)
    c, _ = client
    rid = str(uuid.uuid4())
    payload = b"0123456789" * 100
    body = c.put(f"/results/{rid}/0", content=payload, headers=H).json()
    assert Path(body["diskLocation"]).read_bytes() == payload
    assert body["byteSize"] == len(payload)


def test_zero_byte_write_fails_and_leaves_no_file(client, monkeypatch):
    import wayback_store.app as appmod

    monkeypatch.setattr(appmod.os, "write", lambda fd, data: 0)
    c, root = client
    rid = str(uuid.uuid4())
    with pytest.raises(OSError):
        c.put(f"/results/{rid}/0", content=b"abc", headers=H)
    leftovers = list((root / "results").rglob("*")) if (root / "results").exists() else []
    assert not [p for p in leftovers if p.is_file()]


def test_stale_listing_only_returns_old_files(client):
    import os as _os

    c, _ = client
    rid = str(uuid.uuid4())
    old = c.put(f"/results/{rid}/0", content=b"old", headers=H).json()["diskLocation"]
    new = c.put(f"/results/{rid}/1", content=b"new", headers=H).json()["diskLocation"]
    t = time.time() - 48 * 3600
    _os.utime(old, (t, t))
    got = c.get("/results/stale", params={"older_than_hours": 24}, headers=H).json()["locations"]
    assert got == [old]
    assert new not in got
    assert c.get("/results/stale").status_code == 401


def test_stale_listing_pages_and_includes_tmp_leftovers(client):
    import os as _os

    c, root = client
    rid = str(uuid.uuid4())
    locs = [c.put(f"/results/{rid}/{i}", content=b"x", headers=H).json()["diskLocation"] for i in range(5)]
    tmp = Path(locs[0]).parent / ".tmp-crashed"
    tmp.write_bytes(b"partial")
    t = time.time() - 48 * 3600
    for p in locs + [str(tmp)]:
        _os.utime(p, (t, t))
    seen, after = [], ""
    for _ in range(10):
        r = c.get("/results/stale", params={"older_than_hours": 24, "limit": 2, "after": after}, headers=H).json()
        seen += r["locations"]
        if r["next"] is None:
            break
        after = r["next"]
    assert sorted(seen) == sorted(locs + [str(tmp)])
    assert len(seen) == len(set(seen))
