<!-- BEGIN colby-ecosystem: managed by pull-agents, do not edit inside this block -->
## Machine-wide agent briefings (synced — do not edit here)

Pulled from `jmbish04/colby-ecosystem` by `.github/workflows/agents-sync.yml`, right-sized to this
repo's stack. Read them before your first load-bearing change; where they and the
notes below this block disagree, they win. Edit them in `jmbish04/colby-ecosystem`, never here.

@.agents/ecosystem/AGENTS.md
@.agents/ecosystem/AGENTS-maestro.md
@.agents/ecosystem/AGENTS-github.md
@.agents/ecosystem/AGENTS-cloudflare-workers.md
@.agents/ecosystem/AGENTS-mcp.md

The scripts in `scripts/` carrying a `colby-ecosystem: managed script` banner come from there too.
Use them rather than writing another: `scripts/gh.mjs` is the GitHub entry point
and wraps the `gh-tools` CLI, which already solves the auth this machine trips on.
`scripts/run.sh` is the verbose step runner: source it and put every step through
`run`, so a script that fails on its first line says so instead of reading as a
success. `bash scripts/run.sh --self-check` proves its own checks can fail.

Work is tracked in **colby-maestro** (`https://colby-maestro.hacolby.workers.dev/mcp`,
bearer `$(tokens show WORKER_API_KEY --value-only)`) — never in this repo and never
in colby-ecosystem, which only stores config. Refresh this block with
`.agents/ecosystem/pull-agents`.
<!-- END colby-ecosystem -->

# mcp-wayback-machine

Repo-local agent notes go below the block above.

## Repository & PR guardrails (jmbish04 fork — critical)

This repo is a detached fork of `Mearman/mcp-wayback-machine`. `origin` is
`jmbish04/mcp-wayback-machine`.

- NEVER open, create, or propose a pull request targeting `Mearman/mcp-wayback-machine`
  or any upstream/parent repository.
- NEVER push branches or commits to `Mearman/mcp-wayback-machine`, and never add an
  `upstream` remote pointing to it.
- Every PR, branch push, or GitHub operation MUST explicitly target
  `jmbish04/mcp-wayback-machine` (e.g. `gh pr create --repo jmbish04/mcp-wayback-machine`).
- Commit with `pnpm run commit -- "<type>: <message>"` (runs `scripts/commit-all.mjs`):
  it verifies `origin` is jmbish04, blocks Mearman, stages all changes, and fails safely
  with no message or no changes. Use it instead of raw `git commit`.
- License is `CC-BY-NC-SA-4.0` (NonCommercial + ShareAlike). Preserve LICENSE and author
  attribution (Joseph Mearman). Keep the retrofit non-commercial.
- If the remote or PR target is ever ambiguous, stop and ask before proceeding.
