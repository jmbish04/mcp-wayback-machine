"""Storage LXC service for mcp-wayback-machine.

One process on the storage LXC serves three jobs over HTTP, all behind the
same bearer token (WORKER_API_KEY, provisioned into STORE_TOKEN by deploy.sh):

  /results   raw result bytes on disk (ResultByteStore, contracts section 1)
  /cache     the proxmox-vpc HTTP cache backend (StorageAdapter protocol)
  /convert   docling -> Markdown AI copy written beside the raw file (M7)
  /health    component states only: no paths, hostnames or error text

Paths are built from ids, never from a URL, and every location the caller
sends back is resolved and checked to lie under STORE_ROOT. Writes are
temp file -> fsync -> rename -> fsync(dir).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import time
import uuid
from pathlib import Path
from typing import Callable, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import BaseModel
import threading

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
KEY_RE = re.compile(r"^[a-f0-9]{16,128}$")
MAX_RESULT_BYTES = 64 * 1024 * 1024
MAX_CACHE_BYTES = 8 * 1024 * 1024

class ConvertBody(BaseModel):
    diskLocation: str
    mediaType: str
    sourceUrl: str = ""


# A converter takes (raw_path, media_type) and returns Markdown text.
Converter = Callable[[Path, str], str]


def docling_converter(raw: Path, media_type: str) -> str:
    """Convert with docling. Imported lazily: it is heavy and only on the LXC."""
    from docling.document_converter import DocumentConverter  # type: ignore[import-not-found]

    # Docling picks its reader from the extension, and the raw file is ".bin".
    ext = {
        "text/html": ".html",
        "application/xhtml+xml": ".html",
        "application/pdf": ".pdf",
        "text/markdown": ".md",
        "text/csv": ".csv",
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/tiff": ".tiff",
        "image/bmp": ".bmp",
        "image/webp": ".webp",
    }.get(media_type.split(";")[0].strip().lower())
    if ext is None and media_type.startswith("application/vnd.openxmlformats-officedocument."):
        ext = {"wordprocessingml": ".docx", "presentationml": ".pptx", "spreadsheetml": ".xlsx"}.get(
            media_type.split(".")[-2] if "." in media_type else "", ".docx"
        )
    if ext is None:
        raise ValueError(f"unsupported media type {media_type}")
    link = raw.with_name(f".{raw.stem}-{uuid.uuid4().hex}{ext}")
    os.symlink(raw, link)
    try:
        result = DocumentConverter().convert(str(link))
        return result.document.export_to_markdown()
    finally:
        link.unlink(missing_ok=True)


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o750)
    tmp = path.parent / f".tmp-{uuid.uuid4().hex}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o640)
    try:
        # os.write may write fewer bytes than asked (nearly full disk); loop until
        # every byte is down, so the reported size and hash describe the file.
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise OSError("short write: 0 bytes written")
            view = view[written:]
        os.fsync(fd)
    except Exception:
        os.close(fd)
        tmp.unlink(missing_ok=True)
        raise
    else:
        os.close(fd)
    try:
        os.replace(tmp, path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    dfd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def create_app(root: Path, token: str, converter: Optional[Converter] = None) -> FastAPI:
    if not root.is_absolute():
        raise ValueError("STORE_ROOT must be absolute")
    if not token:
        # Refuse to start open: an unauthenticated byte store is never intended.
        raise ValueError("STORE_TOKEN is required")
    root = root.resolve()
    results_root = root / "results"
    cache_root = root / "cache"
    convert = converter or docling_converter
    convert_slots = threading.BoundedSemaphore(int(os.environ.get("STORE_CONVERT_CONCURRENCY", "2")))
    health_cache: dict = {"at": 0.0, "body": None}
    app = FastAPI(title="wayback-store", docs_url=None, redoc_url=None, openapi_url=None)

    def auth(authorization: str = Header(default="")) -> None:
        presented = authorization[7:] if authorization.startswith("Bearer ") else ""
        if not hmac.compare_digest(presented.encode(), token.encode()):
            raise HTTPException(status_code=401, detail="unauthorized")

    def contained(location: str) -> Path:
        p = Path(location)
        if not p.is_absolute():
            raise HTTPException(status_code=400, detail="location must be absolute")
        resolved = p.resolve()
        if not str(resolved).startswith(str(results_root) + os.sep):
            raise HTTPException(status_code=400, detail="location outside storage root")
        return resolved

    def result_path(request_id: str, name: str) -> Path:
        if not UUID_RE.match(request_id):
            raise HTTPException(status_code=400, detail="invalid request id")
        return results_root / request_id[:2] / request_id / name

    @app.get("/health")
    def health() -> JSONResponse:
        # Public and unauthenticated: probe the disk at most every 5 s, not per call.
        now = time.monotonic()
        if health_cache["body"] is not None and now - health_cache["at"] < 5:
            status, body = health_cache["body"]
            return JSONResponse(body, status_code=status)
        components = {"disk": "ok", "docling": "ok"}
        try:
            probe = root / ".health"
            write_atomic(probe, str(time.time()).encode())
            probe.unlink(missing_ok=True)
        except Exception:
            components["disk"] = "down"
        if converter is None:
            try:
                import importlib.util

                if importlib.util.find_spec("docling") is None:
                    components["docling"] = "down"
            except Exception:
                components["docling"] = "down"
        ok = all(v == "ok" for v in components.values())
        body = {"status": "ok" if ok else "degraded", "components": components}
        status = 200 if ok else 503
        health_cache["at"], health_cache["body"] = now, (status, body)
        return JSONResponse(body, status_code=status)

    # ---- result bytes ---------------------------------------------------
    @app.put("/results/{request_id}/{ordinal}", dependencies=[Depends(auth)], status_code=201)
    async def put_result(request_id: str, ordinal: int, request: Request) -> dict:
        if ordinal < 0:
            raise HTTPException(status_code=400, detail="invalid ordinal")
        body = await request.body()
        if len(body) > MAX_RESULT_BYTES:
            raise HTTPException(status_code=413, detail="result too large")
        # Unique per put: a second put for the same ordinal never overwrites the first.
        path = result_path(request_id, f"{ordinal}-{uuid.uuid4()}.bin")
        await run_in_threadpool(write_atomic, path, body)
        return {"diskLocation": str(path), "byteSize": len(body), "sha256": sha256_hex(body)}

    @app.get("/results", dependencies=[Depends(auth)])
    def get_result(location: str) -> Response:
        path = contained(location)
        if not path.is_file():
            raise HTTPException(status_code=404, detail="not found")
        return Response(path.read_bytes(), media_type="application/octet-stream")

    @app.get("/results/stale", dependencies=[Depends(auth)])
    def stale_results(older_than_hours: float = 24, limit: int = 500, after: str = "") -> dict:
        """Files older than the cutoff, in path order after `after`, for the sweep.

        Includes leftover .tmp-* files from a crashed write. The service cannot
        see Postgres; the caller deletes only locations no row references.
        """
        cutoff = time.time() - older_than_hours * 3600
        limit = max(1, min(limit, 5000))
        found: list[str] = []
        if results_root.exists():
            for p in results_root.rglob("*"):
                sp = str(p)
                if (not after or sp > after) and p.is_file() and p.stat().st_mtime < cutoff:
                    found.append(sp)
        found.sort()
        page = found[:limit]
        return {"locations": page, "next": page[-1] if len(found) > limit else None}

    @app.delete("/results", dependencies=[Depends(auth)], status_code=204)
    def delete_result(location: str) -> Response:
        contained(location).unlink(missing_ok=True)
        return Response(status_code=204)

    # ---- AI copy (docling) ----------------------------------------------
    # Plain def: FastAPI runs it in its threadpool, so a slow PDF never blocks
    # the event loop that serves PUT/GET/health. The semaphore bounds how many
    # docling conversions run at once.
    @app.post("/convert", dependencies=[Depends(auth)])
    def convert_result(body: ConvertBody) -> dict:
        with convert_slots:
            return _convert(body)

    def _convert(body: "ConvertBody") -> dict:
        raw = contained(body.diskLocation)
        media_type = body.mediaType
        if not raw.is_file() or raw.suffix != ".bin":
            raise HTTPException(status_code=404, detail="raw result not found")
        try:
            markdown = convert(raw, media_type)
        except ValueError as e:
            raise HTTPException(status_code=415, detail=str(e)) from e
        except Exception as e:  # noqa: BLE001 - report to the sweep, which records ai_error
            # 422: this file failed. Never 5xx, which the sweep reads as an outage.
            raise HTTPException(status_code=422, detail=f"conversion failed: {type(e).__name__}: {e}"[:500]) from e
        data = markdown.encode("utf-8")
        ai_path = raw.with_name(f"{raw.stem}.ai.md")
        write_atomic(ai_path, data)
        return {
            "aiLocation": str(ai_path),
            "aiMediaType": "text/markdown; charset=utf-8",
            "aiByteSize": len(data),
            "aiSha256": sha256_hex(data),
        }

    # ---- HTTP cache (proxmox-vpc StorageAdapter) ------------------------
    def cache_path(key: str) -> Path:
        if not KEY_RE.match(key):
            raise HTTPException(status_code=400, detail="invalid key")
        return cache_root / key[:2] / f"{key}.json"

    @app.get("/cache/{key}", dependencies=[Depends(auth)])
    def cache_get(key: str) -> Response:
        path = cache_path(key)
        try:
            entry = json.loads(path.read_text())
        except (FileNotFoundError, ValueError):
            raise HTTPException(status_code=404, detail="miss")
        if float(entry.get("expiry", 0)) <= time.time() * 1000:
            path.unlink(missing_ok=True)
            raise HTTPException(status_code=404, detail="miss")
        return Response(json.dumps(entry), media_type="application/json")

    @app.put("/cache/{key}", dependencies=[Depends(auth)], status_code=204)
    async def cache_put(key: str, request: Request) -> Response:
        body = await request.body()
        if len(body) > MAX_CACHE_BYTES:
            raise HTTPException(status_code=413, detail="entry too large")
        try:
            entry = json.loads(body)
            float(entry["expiry"])
        except (ValueError, KeyError, TypeError):
            raise HTTPException(status_code=400, detail="invalid entry")
        await run_in_threadpool(write_atomic, cache_path(key), body)
        return Response(status_code=204)

    @app.delete("/cache/{key}", dependencies=[Depends(auth)], status_code=204)
    def cache_delete(key: str) -> Response:
        cache_path(key).unlink(missing_ok=True)
        return Response(status_code=204)

    @app.delete("/cache", dependencies=[Depends(auth)], status_code=204)
    def cache_clear() -> Response:
        if cache_root.exists():
            for f in cache_root.rglob("*.json"):
                f.unlink(missing_ok=True)
        return Response(status_code=204)

    return app


def main() -> None:
    import uvicorn

    app = create_app(Path(os.environ["STORE_ROOT"]), os.environ.get("STORE_TOKEN", ""))
    uvicorn.run(app, host=os.environ.get("STORE_HOST", "0.0.0.0"), port=int(os.environ.get("STORE_PORT", "8790")))


if __name__ == "__main__":
    main()
