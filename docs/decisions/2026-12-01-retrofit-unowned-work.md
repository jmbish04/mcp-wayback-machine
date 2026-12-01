# Retrofit: work that no worker owns

- Date: 2026-12-01
- Status: open
- PRs: #2, #3, #4 on jmbish04/mcp-wayback-machine
- Merge question: recorded separately on `feat/surface-and-security`, `docs/decisions/2026-12-01-merge-pr-4-hosted-auth.md`

## What happened

The contracts, storage and surface code are reviewed and accepted. Four pieces are in no PR, and the worker sessions have ended.

1. Wiring PR #3 into the Worker: request logging, `/api/requests`, `/api/save-jobs`, async `save_url`, the job drainer and the scheduled sweeps. #3 and #4 conflict in 4 files.
2. Infrastructure: a Postgres database and role, a dedicated Hyperdrive, the storage LXC, and a service on guest 164.
3. The requests and results tabs (#100005417, #100005418).
4. CI: `gh run list` returns no runs and no PR has a check, although the CI workflow is active with a `pull_request` trigger. Every green result is a local run.

## Why it matters

Without 1 and 2, no request is logged and `save_url` stays synchronous on the Worker. M3, M6 and M7 cannot pass. Without 3, M6 cannot pass.

## Question

Who does this, and may an agent create the infrastructure?

## Options

1. **Dispatch one wiring agent on `feat/surface-and-security` now, and one infrastructure agent for Postgres, Hyperdrive and the LXC. Tabs after both. (Recommended.)**
2. Merge #2 and #3, then dispatch the wiring only. Infrastructure later.
3. Stop here and keep the PRs open.

## Default if no answer

Nothing is merged and no infrastructure is created. The PRs stay open.

## Decision

(empty)
