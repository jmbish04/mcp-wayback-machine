# Merge PR #4: hosted MCP with mandatory auth

- Date: 2026-12-01
- Status: open
- PR: https://github.com/jmbish04/mcp-wayback-machine/pull/4
- Maestro plan: https://colby-maestro.hacolby.workers.dev/projects/mcp-wayback-machine/plans/e05fbd877497

## What happened

PR #4 adds Markdown extraction, a semantic diff, site discovery, an OpenAPI surface and OAuth to the Worker. The architect accepted it on contract conformance. Merging it deploys to production through Workers Builds.

## Why it matters

1. The Worker stops accepting unauthenticated requests. Any client without `WORKER_API_KEY`, `MCP_AUTH_TOKEN` or an OAuth token gets 401.
2. `get_archived_url` returns Markdown and `compare_snapshots` returns a diff by default. Callers that parsed raw HTML must pass `format: "raw"` or `mode: "full"`.
3. The build token's D1 and Secrets Store permissions could not be read (403). If they are missing, the deploy fails and production stays on the old version.

## Question

May PR #4 be merged after #2 and #3, in that order?

## Options

1. **Merge in order #2, #3, #4 after Core B wires #3's storage services into #4. (Recommended.)** One deploy carries auth and request logging together.
2. Merge #4 now, before #3. Auth ships sooner; #3 then carries the wiring and a lockfile conflict.
3. Hold. Production keeps open, unauthenticated access.

## Default if no answer

Core B wires #3 into this branch when #3 is ready (option 1) and leaves the merge to Justin.

## Decision

(empty)
