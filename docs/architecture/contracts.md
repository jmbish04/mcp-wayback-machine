# Shared contracts

Maestro plan: [mcp-wayback-machine — Retrofit Plan](https://colby-maestro.hacolby.workers.dev/projects/mcp-wayback-machine/plans/e05fbd877497), heading "Shared contracts".

The TypeScript files are the contract. This page states the rules types cannot express. Change a contract by PR to `feat/architecture`, not by redefining it on a feature branch.

| Contract | File | Implemented by |
| --- | --- | --- |
| Postgres schema | `src/db/schema.ts` | Engineer A: migration in `drizzle/pg`, `src/db/client.ts` |
| D1 schema | `src/db/d1-schema.ts` | Engineer A, where a D1 store is chosen |
| Request log | `src/contracts/requests.ts` | Engineer A: `src/db/recorder.ts`, `src/utils/storage/` |
| HTTP routes | `src/http/kit.ts` | Engineer B: `src/http/app.ts`, `src/http/ui.ts` |
| Auth | `src/contracts/auth.ts` | Engineer B: `src/auth/` |
| Async SPN2 | `src/contracts/spn2.ts` | Engineer A: `src/utils/jobs/`, `src/tools/job-status.ts` |
| Semantic diff | `src/contracts/diff.ts` | Engineer B: `src/diff/` |

Engineer B owns `src/worker.ts`. Engineer A exposes functions for it to call.

## 1. Data

### Where things live

| Data | Store | Why |
| --- | --- | --- |
| Result bytes, raw and AI copy | LXC disk | M6 forbids result bytes on any Cloudflare product |
| Request and result rows | Postgres, schema `wayback` | M6 |
| Save jobs | D1 `save_jobs`, or an OpenOrange object | Coordination state, kept 7 days |
| Redeemed OAuth codes | D1 `oauth_consumed_codes` | Single use, kept 5 minutes |

D1 holds coordination state only. It never holds result bytes, request history or a credential. A deployment that picks OpenOrange for `SaveJobStore` and `CodeReplayGuard` needs no D1 binding.

```mermaid
erDiagram
    requests ||--o{ results : "request_id, ON DELETE RESTRICT"
    requests |o..o| save_jobs : "request_id, logical (other database)"
    requests {
        uuid id PK
        request_origin origin "api | mcp"
        text operation
        text search_term "nullable"
        request_status status "pending | succeeded | failed"
        text error "set exactly when failed"
        timestamptz ts
        timestamptz completed_at "set exactly when not pending"
    }
    results {
        uuid id PK
        uuid request_id FK
        int ordinal "unique per request"
        text source_url
        text snapshot_timestamp "nullable, 14 digits"
        text media_type
        bigint byte_size
        text sha256
        text disk_location UK "absolute path"
        ai_status ai_status "pending | succeeded | failed | skipped"
        text ai_location UK "set exactly when ai_status succeeded"
        text ai_media_type
        bigint ai_byte_size
        text ai_sha256
        text ai_error "set exactly when ai_status failed"
        timestamptz created_at
    }
    save_jobs {
        text id PK
        text request_id "nullable"
        text url
        text options "JSON"
        text credential_source "worker | caller | anonymous"
        text state
        text spn2_job_id "nullable"
        int next_run_at
        int lease_until
        int version
        int expires_at
    }
    oauth_consumed_codes {
        text jti PK
        int expires_at
    }
```

### Relationships

| From | To | Cardinality | Enforced by | On delete |
| --- | --- | --- | --- | --- |
| `results.request_id` | `requests.id` | M:1 | foreign key, NOT NULL | restrict |
| `save_jobs.request_id` | `requests.id` | 0..1:0..1 | nothing can: different databases. Insert the request first. | independent; the job expires |
| `oauth_consumed_codes.jti` | the `jti` in a signed code | 1:1 | primary key | expires |

Existing tables considered: the repo has none. Maestro's `agent_token_usage` and similar tables describe agent work, not archive traffic. These rows therefore carry no Maestro task or session id. The project is the schema name.

### Rules

1. `requests` is written before any work, as `pending`. `succeed` or `fail` closes it.
2. Write bytes first, row second. A crash between the two leaves an unreferenced file, never a row with no file. A sweep removes unreferenced files older than 24 hours.
3. A logging failure never fails the user's call. It is logged with `console.error`, and `/health` reports it as degraded.
4. `search_term` is the URL or query. Never store headers, credentials or a URL's userinfo.
5. Retention is 365 days. The purge runs on the LXC and deletes in this order: AI file, raw file, `results` row, `requests` row. The foreign key refuses any other order.
6. `disk_location` and `ai_location` are absolute paths under the storage root. The store builds them from ids, never from a URL. It rejects a path that resolves outside the root.
7. This project uses its own database role and its own Hyperdrive config. Hyperdrive `76037228db004897addf4c150279dc37` belongs to colby-maestro production. Never bind it here.
8. Listing is keyset paging over `(ts, id)` descending. Timestamps have precision 3, so a cursor built from a JS Date is exact. A malformed cursor is a 400. The `searchTerm` filter is an exact match.
9. Recorded results come from structured tool output, never from text scraped out of the rendered answer. The fence is for the model and may change.

## 2. HTTP routes

1. Declare every JSON route with `createRoute`, a unique `operationId`, and Zod schemas shared with the MCP tool. Mount it through a `RouteModule`.
2. Order is fixed: `newApp()`, then the auth gate, then `assemble(app, modules, info)`. Hono middleware covers later registrations only.
3. Gate on `isPublicPath(pathname)`. It is an exact match, so an unknown path needs credentials.
4. `/openapi.json` is computed per request from the registry. Do not commit a generated copy.
5. `/scalar` and `/swagger` are HTML pages that load `/openapi.json`. Pin the CDN asset version and add an SRI hash.
6. A protected route spreads `...protectedRoute` and `...errorResponses`.
7. Register OAuth, `/health`, `/scalar` and `/swagger` with `app.openapi` or plain Hono. MCP is plain Hono: it is JSON-RPC, not REST.

| Path | Auth | Owner |
| --- | --- | --- |
| `/mcp`, and `POST /` for existing clients | required | B |
| `/api/requests`, `/api/requests/{id}/results` | required | A writes the query, B mounts it |
| `/api/save-jobs`, `/api/save-jobs/{jobId}` | required | A writes the service, B mounts it |
| `/openapi.json`, `/scalar`, `/swagger`, `/health` | public | B |
| `/oauth/*`, `/.well-known/oauth-*`, icons | public | B |

`/health` is public, so it returns component names and states only. It returns no hostname, path, or error text.

## 3. Auth

### Bearer keys

1. Bind `WORKER_API_KEY` in `wrangler.toml` as `[[secrets_store_secrets]]`. The binding is an object: resolve it with `src/utils/secrets.ts`, never compare `env.WORKER_API_KEY` directly.
2. Accept `Authorization: Bearer` for a key or an access token. `MCP_AUTH_TOKEN` stays valid when set.
3. Compare with a function that satisfies `ConstantTimeEqual`. `constantTimeEqual` in `src/auth/provider.ts` returns early when lengths differ, so replace it.
4. Fail closed. When no key resolves, answer 503. The current "no token set means open" behaviour ends on the Worker. Stdio mode has no network boundary and is unchanged.
5. A 401 carries `wwwAuthenticate(origin)`.

### OAuth 2.1

1. PKCE S256 only. `AuthorizationRequest` refuses anything else, on the GET and again on the POST.
2. Signing key: HKDF-SHA-256 of `WORKER_API_KEY` with info `SIGNING_KEY_INFO`. The house template signs with the raw shared key and no audience, so one Worker's token is valid at every Worker. Here `iss` and `aud` must equal this deployment's configured origin.
3. `client_id` is a signed `ClientClaims`, so registration is stateless and `redirectMatches` still checks the registered list.
4. A code binds `client_id`, `redirect_uri` and `code_challenge`. `/oauth/token` checks all three, then calls `CodeReplayGuard.consume`. Verify first: a wrong verifier must not burn the code.
5. The access token lives `ACCESS_TOKEN_TTL_SECONDS`. `expires_in` and `exp` come from that one constant.
6. The sign-in page says "Passcode" and names the redirect host. It never names the key. It sends `frame-ancestors 'none'` and `Cache-Control: no-store`. Its CSP `form-action` lists `'self'` and the redirect's origin: Chrome applies `form-action` to the redirect after the POST, so `'self'` alone blocks every client.
7. Rate-limit failed passcodes.
8. Rotating `WORKER_API_KEY` revokes every grant. That is the revocation path, and the README says so.
9. Metadata advertises `S256`, `authorization_code`, and token auth method `none`. The bare `/.well-known/oauth-protected-resource` names `origin` as its resource. The `/mcp` one names `origin/mcp`. A client compares the resource with its own URL, so one value cannot serve both.
10. `resource`, when sent, must be `origin` or `origin/mcp`. Anything else is `invalid_target`.

## 4. Async SPN2

```mermaid
stateDiagram-v2
    [*] --> queued: submit persists, returns jobId
    queued --> submitting: drainer leases
    submitting --> polling: SPN2 returns a job id
    submitting --> succeeded: already archived
    submitting --> queued: retryable error or lapsed lease
    polling --> polling: still pending
    polling --> succeeded
    polling --> failed
    submitting --> failed
    queued --> failed: deadline
    succeeded --> [*]
    failed --> [*]
```

1. `submit` never awaits SPN2. Its POST timeout is 60 seconds and the budget is 2.
2. `save_url` changes from a synchronous result to a `SaveJobTicket`. Say so in the tool description. Stdio mode has no drainer, so it keeps the synchronous path.
3. Credentials are never persisted. A `caller` job is advanced by `waitUntil` after submit, then by that caller's own `status` calls with the headers. `leaseDue` never returns it.
4. Poll no faster than `MIN_POLL_INTERVAL_SECONDS`. `CachingFetcher` caches `/save/status/` for 30 seconds, keyed by URL alone.
5. Every write is compare-and-set on `version`. A false return means re-read.
6. A crash after SPN2 accepted but before the write means a second POST. A duplicate capture is harmless.
7. One Durable Object with a stable name, drained by an alarm. Never one object per job, never `setInterval`.
8. Purge jobs past `expiresAt` in the drain.
9. The job id is a random UUID and is the only capability to read a job. Unknown and purged look the same.

## 5. Semantic diff

1. Input is Markdown from M2, split by `ToBlocks`. Normalise: Unicode NFC, collapse whitespace outside code, strip tracking parameters and Wayback prefixes from links, drop empty blocks.
2. `DiffBlocks` is Myers over blocks using `sameBlock`. Runs of delete and insert pair into `replace` when kinds match and word similarity reaches `replaceThreshold`. Words are then diffed the same way.
3. Past `maxEdits`, keep the common prefix and suffix and emit the middle as deletes then inserts. Set `coarse`.
4. `RenderDiff` produces the model-facing text. `omittedChanges` is non-zero exactly when `truncated` is true.
5. The fence needs a random nonce per call. Archived text can contain the literal `--- END UNTRUSTED …` line and break out of a fixed fence.

Properties the tests must assert, on random inputs as well as fixtures:

| Property | Assertion |
| --- | --- |
| Reconstruction | `projectBefore(ops)` equals `before`, `projectAfter(ops)` equals `after`, in coarse mode too |
| Words | for each `replace`, `projectWords` rebuilds both texts |
| Identity | `identical` is true exactly when the ops are all `equal` |
| Stats | counts equal the ops, whatever rendering drops |
| Determinism | same input gives deep-equal output |
| Symmetry | swapping sides swaps inserted and deleted counts |
| Bounds | empty, one block, all different, 10,000 blocks under 1 second |

An `equal` op carries the `after` block. `section` may differ from the `before` block, so compare with `sameBlock` in reconstruction tests.

## Known problems on `main` at 1f11a9d

| Problem | State |
| --- | --- |
| `tsc` fails in the vendored `src/utils/secrets.ts` | excluded here from typecheck, lint and the untested scan |
| No script typechecks `src/worker.ts`; `@cloudflare/workers-types` is not a dependency | open, M1 (#100005384) |
| ESLint cannot parse the three Worker files | open, M1 (#100005384) |
| `resolveTtl` and `CachingFetcher` key on URL alone, so credentialed and anonymous answers share an entry | open, M1 (#100005386) |
