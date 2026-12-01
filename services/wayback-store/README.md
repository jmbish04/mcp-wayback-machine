# wayback-store

The storage LXC service for mcp-wayback-machine. Result bytes never go to any
Cloudflare product; the Worker streams them here.

| Route | Job |
| --- | --- |
| `PUT /results/{requestId}/{ordinal}` | write raw result bytes; returns `diskLocation`, `byteSize`, `sha256` |
| `GET` / `DELETE /results?location=` | read or delete a stored result (path must lie under `STORE_ROOT/results`) |
| `POST /convert` | docling: write a Markdown AI copy beside the raw file; returns `aiLocation` |
| `GET/PUT/DELETE /cache/{key}`, `DELETE /cache` | the `proxmox-vpc` HTTP cache backend |
| `GET /health` | public; component states only |

Every route but `/health` needs `Authorization: Bearer <WORKER_API_KEY>`.

Files: `{root}/results/{id[0:2]}/{requestId}/{ordinal}-{uuid}.bin` and
`...-{uuid}.ai.md`. Each put gets a unique name, so nothing is overwritten.

```bash
python3 -m venv .venv && .venv/bin/pip install -e '.[test]' && .venv/bin/python -m pytest -q
./deploy.sh root@<storage-lxc>
```
