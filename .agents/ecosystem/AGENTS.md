# Agent Briefing — Colby's Local Developer Workstation

**Read this first when working on this Mac. Then load the topic files your task
actually touches — the rules in them are not optional just because they live in
another file.**

This file holds what applies to every task on this machine. Domain rules live in
sibling `AGENTS-*.md` files so a session about a Python script does not pay for
the Cloudflare Workers chapter, and so each chapter can grow without this one
becoming unreadable.

## Workstation identity

- **Host:** macOS 15.x
- **User home:** `/Users/126colby`
- **Heavy storage / projects:** `/Volumes/Projects` (external SSD; fast, but not the system disk)
- **Editors:** always use `Antigravity` unless explicitly told otherwise.
- **Package tooling:** `uv` is installed; Python heavy work should prefer it.

## Which files to load — decide before you start

Read this file, then load every topic file whose condition is true. Load them
**before** the first load-bearing change, not after something breaks.

| If your work involves… | Also load |
|---|---|
| **Any Cloudflare infrastructure** — a Worker or Pages project, any binding, deploy, CI/CD, wrangler, `wrangler.jsonc`, build failure, or **D1 / KV / R2 / Durable Objects / Vectorize / Workers AI** | **`~/AGENTS-cloudflare-workers.md`** — and read its **"Strict billing & resource allocation constraints"** section BEFORE designing anything that stores, embeds, or infers. Those are hard requirements. Measured on invoice IN-79888512: 99.5% of usage-based spend is **Workers AI neurons ($7.37)** and **D1 storage ($3.00)** — optimise those two; everything else on the account bills $0.00 and the rules are about keeping it there. |
| **An MCP server** — building one, adding tools, its auth, its icon, its tool UIs | **`~/AGENTS-mcp.md`** (tool surface, code mode) **and** **`~/AGENTS-cloudflare-workers.md`** ("MCP servers") |
| **Any user interface** — a page, a component, a dashboard, an app shell, a passcode/login screen, **a Mermaid diagram that someone will look at in a browser**, or picking any **ReUI block / design-system** decision | **`~/AGENTS-frontend.md`** — it points at the **ReUI Astro React design system** (<https://claude.ai/artifact/74kf88M44NMA7Xh769vJge>), which is the authority for tokens, the shell contract, responsive strategy, chart rules and the repo-root `AGENTS.md`. It also carries the **ask-once retrofit protocol** for a repo that has not adopted it, and the rule that diagrams render through **Pele**, never `mermaid.js`. |
| **Any AI or LLM call**, in any language or runtime, including a one-off script | **`~/AGENTS-ai.md`** |
| **GitHub or CI** — a PR, review, merge, Actions secret, any `.github/workflows/*` file (those push over **SSH**), or **any CI pipeline: new CI runs on Woodpecker** (`.woodpecker/*.yaml`) | **`~/AGENTS-github.md`** |
| **Task tracking, proposals, or several agents on one problem** — claiming work, worklogs, rooms, filing a lesson learned | **`~/AGENTS-maestro.md`** |
| **Python** — a script, a CLI, a FastAPI service, anything with a venv | **`~/AGENTS-python.md`** |
| **This Mac itself** — a LaunchAgent, a background service, LAN connectivity | **`~/AGENTS-macos.md`** |
| **The Proxmox hypervisor** — **creating an LXC or a VM, or choosing where its disk lives**, a guest's config or notes, the Proxmox API, a certificate on the node, cron on the host, or getting into a guest you cannot log into | **`~/AGENTS-proxmox.md`** — read its **"Storage — never put a guest on the system SSD"** section BEFORE you create a guest or pass a `--storage`. The system disk is a 232.9 GB NVMe at 91.09% full; guest data belongs on `vg_sdc`. |

A Worker with a UI is both: load the Cloudflare file *and* the frontend file. An
AI-powered Worker is both. "Both" is the normal case — err toward loading.

Repo-local and directory-local briefings still win over all of these:

| Domain | File |
|---|---|
| Shell config, terminal banner, `~/bin` CLI tools | `~/.config/zsh/AGENTS.md` |
| Adding / advertising a new `~/bin` executable | `~/bin/AGENTS.md` |
| `chrome-mcp` repo (humuf + Worker bridge) | `~/bin/chrome-mcp/AGENTS.md` |
| Worker code inside `chrome-mcp` | `~/bin/chrome-mcp/workers/core-browser-ops/AGENTS.md` |
| Whatever repo you are in | its own `AGENTS.md` / `CLAUDE.md` |

**Sample code to copy from is always `~/.colby-ecosystem/`** — Workers, Python,
and the frontend. Copy from there; do not invent boilerplate. See "Sample code"
below.

Two rules are in *this* file because they apply to literally everything, and
skipping them is the most expensive mistake available: **"Secrets & credentials"**
and, for anything that calls a model, **`~/AGENTS-ai.md`**.

## Universal conventions

1. **No secrets in code.** Local secrets are resolved via the `tokens` CLI (`tokens show <NAME> --value-only`). Worker secrets go through `backend/utils/secrets.ts`.
2. **Use the right config source for the job:**
   - Shared shell env / PATH / aliases → `~/.common_profile`
   - Interactive zsh-only settings → `~/.zshrc`
   - Terminal banner entries → `~/.config/terminal-tools/registry.json` (see `~/bin/AGENTS.md`)
   - Ollama env vars → `~/.config/zsh/ollama_zshrc.sh`
3. **When you add a new `~/bin` CLI program, advertise it.** See `~/bin/AGENTS.md` for the exact `terminal-tools` commands. A binary in `~/bin/` is invisible in the banner until it is registered.
4. **LaunchAgents live in `~/Library/LaunchAgents/`** for user-level services. System-level daemons live in `/Library/LaunchDaemons/` and usually require `sudo` to inspect or change.
5. **Heavy tools and caches live in `/Volumes/Projects`.** Prefer it for builds, large repos, and homebrew-style installs when possible.
6. **Verify real state with tools, don't assume.** Check `launchctl list`, `lsof`, logs, and `ps` before declaring a service up or down.
7. **If you are going to EDIT a repo, work in a worktree. Call `EnterWorktree` before your first edit.**

   There are **two** levers, and you need both — an earlier version of this rule
   claimed convention was the only one, which was wrong.

   1. **Per-project setting.** `~/.claude.json` — NOT `~/.claude/settings.json`,
      which is the file that looks right, holds no such key, and is how the
      earlier wrong version of this rule got written. It carries a per-project
      `remoteControlSpawnMode`, set to `"worktree"` or `"same-dir"`. A project
      with it UNSET is why sessions land in the shared checkout; the default is
      not worktree. Verified 2026-08-31: 71 projects, 19 `worktree`, 1
      `same-dir`, 51 unset. **Pin it per project rather than trusting the
      default** — `cachedGrowthBookFeatures.tengu_worktree_mode` is a
      server-controlled rollout flag, so behaviour can change with no local edit,
      which is what "worktrees suddenly stopped happening" actually was.
   2. **This instruction.** `EnterWorktree` refuses to act unless the user says
      "worktree" or a CLAUDE.md/AGENTS.md instruction authorises it. This line IS
      that authorisation, and it covers every session the setting does not —
      sessions started some other way, and any repo still unset.

   Treat it as standing instruction for every repo on this machine.

   - **Editing a repo** (writing code, committing, rebasing) → `EnterWorktree` first.
   - **Read-only, deploying, or verifying** → stay in the shared checkout. A
     worktree needs its own `node_modules` (core-guardian's is ~933MB), so do not
     pay that for a session that never installs deps.

   **Why this is a hard rule, not a preference.** Several sessions routinely share
   one checkout. `git reset --hard`, `git checkout`, and `git pull` in a shared
   tree **silently discard another session's uncommitted work** — no warning, no
   recovery, because unstaged changes never enter the object store so `git fsck`
   cannot get them back. Measured 2026-08-31 in core-guardian: one session ran
   `reset --hard origin/main` while HEAD was on another session's branch. The
   victim's build passed, its 167 tests passed, and its very next `git add -A`
   committed only untracked artifacts because every tracked edit had been wiped.
   It looked like a successful commit and shipped an endpoint that 404'd. The
   work had to be redone from scratch.

   Corollaries when you are in the shared tree anyway:
   - `git status --short` before ANY destructive git operation. Dirty and not
     yours then stop and message the other session (see the cross-session
     section in `~/.claude/CLAUDE.md`).
   - `git add src/` (or explicit paths), never `git add -A`. It does not prevent
     the loss, but it turns a silent empty commit into an obvious one.
   - **Do NOT try to enforce this with `core.bare = true`.** It looks like a
     one-line structural fix and is not. That key lives in the SHARED
     `.git/config` and every linked worktree inherits it, so it disables the
     whole repository rather than just the root: `status` fails and
     `rev-parse --is-inside-work-tree` returns false in EVERY worktree. Measured
     on the live core-guardian repo 2026-08-31, reverted 90 seconds later.
   - To commit in a shared tree without moving HEAD or disturbing a peer's
     working tree (verified on a scratch repo):

         git add <explicit paths>
         tree=$(git write-tree)
         commit=$(git commit-tree $tree -p HEAD -m "msg")
         git branch <name> $commit
         git reset -- <explicit paths>

     HEAD unchanged, peer's files byte-identical. Caveat: `write-tree` snapshots
     the INDEX, so this is only safe while the peer's work is UNSTAGED — if they
     have staged changes, it captures them into your commit.
8. **Change an agent rule in `jmbish04/colby-ecosystem` on GitHub, never in the home copy.**
   `~/AGENTS.md`, every `~/AGENTS-*.md` and `~/.claude/CLAUDE.md` are installed copies.
   GitHub `main` is the only source. `scripts/sync-mac` runs every ten minutes, and when
   `main` changes a file it overwrites the home copy of that file. A local-only edit is
   then gone from the live rules; what it said is in `~/.colby-ecosystem-client/backups/`.
   Until then it applies on one Mac, and no cloud session, CI runner or other repo sees it.

   Edit the block in a worktree off `origin/main`, render it, open a PR ("End of
   session" carries the loop). The home copy updates itself after the merge. Do not copy
   it into `$HOME` by hand, and do not use `sync-agents push` to publish a home edit:
   it copies the rendered file and not the block, so the generator gate fails. A rule
   is not in force until its PR is merged, so say "PR open", not "done". Justin, 2026-11-30.

## Strict Component Libraries & Data Input Standards (Zero Tailwind Slop & Zero CSV)

1. **NO RAW TAILWIND SLOP**:
   - Never write raw Tailwind markup, ad-hoc `div` utility chains, or hardcoded color palettes (`text-gray-500`, `bg-gray-900`, `text-cyan-400`, `border-gray-800`) when building frontend views.
   - You MUST use compiled ReUI (`@reui/*`, `src/components/reui/*`) and shadcn (`src/components/ui/*`) component library primitives exclusively.
   - Style strictly through semantic design tokens (`bg-background`, `text-foreground`, `border-border`, `bg-muted/50`, `text-muted-foreground`, `bg-card`).
   - Every container MUST be a ReUI `Frame`, every card a `Card`, every state an `EmptyState`, and every status a `Badge`.

2. **ABSOLUTE BAN ON CSV FOR LIST INPUTS**:
   - Never use comma-separated strings (`CSV`) in input fields, forms, settings, or state for lists of items (domains, tags, repos, keywords).
   - All lists MUST use discrete, interactive `Badge` elements with click-to-dismiss `X` buttons and an enter-to-add tag input component (`TagInput`).

3. **SECTIONED SETTINGS & PRO-BLOCKS**:
   - Settings views must always be organized into categorized tabs or tagged sections (e.g., using ReUI / shadcn `Tabs`).
   - Tables and list views must always use ReUI ProBlock data grids, never bare HTML tables.

4. **NUMERIC THRESHOLDS & INPUTS**:
   - Never use generic text inputs (`type="text"`) for fields that represent numbers, limits, intervals, or thresholds.
   - Always use strict numeric inputs or `NumberField` with increment/decrement steppers, valid `min`, `max`, and `step` constraints.

## If you are lost

1. Read `~/.config/zsh/AGENTS.md` for shell / banner questions.
2. Read `~/bin/AGENTS.md` for `~/bin` tool registration.
3. Read the project-specific `AGENTS.md` in the repo you're touching.
4. When in doubt, ask the user before editing secrets, LaunchDaemons, or anything in `/Volumes/Projects` that you did not create.

---

---

# Every app ships its own icon. No exceptions, and never ask

**An app with no icon is unfinished.** Web app, TUI, CLI, desktop app, mobile
app, MCP server, a Python tool with a window: if a person ever sees it in a tab,
a dock, a launcher, a client list or a terminal title, it carries a mark of its
own before anyone calls it shippable. A browser tab showing Chrome's blank-page
glyph is the tell. Justin runs dozens of these at once across dozens of tabs — an
unmarked tab cannot be found, and it reads as abandoned. It is also just
unprofessional, and it costs one command.

Three parts, none of them optional:

1. **It is an MVP launch requirement.** The icon ships in the same change that
   makes the app runnable. Not a follow-up, not a TODO, not "once the design
   settles".
2. **Retrofit on sight.** Working in an app that has no icon or no favicon? Make
   one now, in that session, whatever else you were sent in for. The one
   exception is an app that already has real branding: use that, never a second
   mark.
3. **Never ask permission.** The answer is always yes. No "shall I add a
   favicon?", no decision record, no flag. Do it, then say which mark you chose
   and why — in the commit or the PR ("hard-hat: the app tracks roofing
   contractor complaints"). The choice is a design decision, and a reviewer
   should be able to disagree with it.

**Custom to this app, every time.** Never initials, never a letter, never a stock
placeholder, and never another project's `public/` copied in. The mark says what
the app *does*: a budget guardian gets a shield, a job scout binoculars. Two
letters on a square identify nothing and look the same across the fleet.

## Making one

**A web app or a Worker:** `node scripts/make-favicon.mjs --search "<words that
describe it>"`, then `--icon <lucide-name>`. It writes the whole set —
`favicon.svg`, `favicon.ico`, `favicon.png`, `icon-128.png`,
`apple-touch-icon.png`, `logo.svg`, `og.png` — and derives the tile colour from
the app's name, so two apps that both picked `database` still look different.
Where each file must be wired, and how to verify it against the deployed URL:
"Every Worker ships an icon" in `~/AGENTS-cloudflare-workers.md`. The canonical
copy of the script is `site/scripts/make-favicon.mjs` in colby-ecosystem. It
imports node builtins only, so copy it into a repo that lacks it rather than
writing a second one.

**When no stock pictogram fits, draw one.** If your own tools generate images,
use them, then feed the result in with `--icon-file art/mark.svg`. `--icon-file`
parses SVG, so a raster PNG is refused: for generated raster art, resize it
yourself with `npx -y sharp-cli` and build the `.ico` with `npx -y png-to-ico` —
the script prints those exact commands when its own raster step fails.

**With no image tool of your own, route the generation through core-guardian**,
like every other inference call on this machine: `POST /api/ai-router/run`, or
`guardianWorkersAi` over the service binding from a Worker. Never a direct
provider call, never an `ai` binding, and never a local Ollama call the budget
cannot see. Read `~/AGENTS-ai.md` first — it owns the endpoint, the credential
and the reason.

**A TUI or a CLI has no favicon, and that is not an exemption.** It ships a small
ASCII or ANSI mark in its banner or its `--help` header, plus the same `logo.svg`
in its README so the repo, the docs page and any launcher entry carry it. A
packaged desktop app also gets the platform bundle icon — `.icns` on macOS,
`.ico` on Windows — built from that same `logo.svg`. One mark, every surface.

---
# Every new app gets the Exact question, once

**When an app's stack is being chosen, ask whether to build it on Expo Exact** —
`github.com/expo/exact`, the all-platform framework that runs one app on web,
iOS, macOS, Android and Linux. This is a question, never an auto-apply: the UI
is written in Contract, Exact's own language, from a checkout of a pre-1.0 repo
that changes daily, so the answer is Justin's every time.

**Load the `expo-exact` skill rather than asking from memory.** It carries what
the repo actually says, the four conditions under which an existing app is worth
asking about, and the gate that stops two agents asking the same question twice:
the answer is appended to `docs/decisions/expo-exact.json` in the repo being
worked in, and that file is read before the question is even considered.

---
# Every repo pulls its own right-sized copy of these briefings

**The files above live in `$HOME`, which is exactly where a cloud session, a CI
runner, or another person's checkout cannot see them.** A repo that carries no
copy is a repo where the rules silently do not apply — and "the agent did not
have the briefing" reads identically to "the agent ignored the briefing".

So every repo Justin works in gets a **sync Action**: on every pull request, and
on demand, it pulls the briefings this repo actually needs from
`github.com/jmbish04/colby-ecosystem` into `.agents/ecosystem/` and commits them
**to the PR branch**. They reach the default branch inside a merge that was going
to build anyway. Because they are committed, a plain `git clone` already has them.

**Never add a `push` or `schedule` trigger back.** Those committed straight to
`main` in every repo, so one change here became an Actions run and a Workers Build
in every repo. Record: `decisions/2026-10-21-agents-sync-fanout.md`.

**Right-sized is the point.** A Python repo gets `AGENTS.md` +
`AGENTS-python.md`, not the 79KB Cloudflare chapter. The selection is derived from
what is in the repo — `wrangler.jsonc` means Workers, `pyproject.toml` means
Python — never from a guess.

| Always | Pulled on a match |
|---|---|
| `AGENTS.md`, `AGENTS-maestro.md`, `AGENTS-github.md` | `AGENTS-cloudflare-workers.md`, `AGENTS-frontend.md`, `AGENTS-mcp.md`, `AGENTS-ai.md`, `AGENTS-python.md`, `AGENTS-macos.md`, `AGENTS-proxmox.md` |

**The same sync ships the default scripts.** `scripts/gh.mjs` lands in every repo,
and the rest follow the stack the way the chapters do:

| Script | Where it goes | What it is |
| --- | --- | --- |
| `scripts/gh.mjs` | every repo | the GitHub entry point. Wraps the `gh-tools` CLI |
| `scripts/tokens.mjs` | every repo | scaffolded from the `tokens` CLI, not vendored — one source, no drift |
| `scripts/fix-d1-migrations.mjs` | Worker repos | makes Drizzle's SQL re-runnable on D1 |
| `scripts/check-d1-not-inherited.mjs` | Worker repos | refuses a D1 `database_id` that belongs to another project — see below |
| `scripts/reui.mjs` | frontend repos | pins the `@reui` registry so Pro blocks stop 401-ing |
| `scripts/ui-guard.mjs` | frontend repos | fails the build on the frontend standard's checkable rules — see `AGENTS-frontend.md` |

**`scripts/gh.mjs` exists so you do not write another one.** Agents reach for a
homegrown `gh.mjs` in every repo, re-solve GitHub auth badly, and lose an hour to a
401 that was already solved — on this machine `GITHUB_TOKEN` is a dead token exported
into every shell and `GH_TOKEN` is the live one, so a helper that reads
`process.env.GITHUB_TOKEN` picks the corpse. Import it (`import { gh, ghJson } from
"./scripts/gh.mjs"`) or run it (`node scripts/gh.mjs pr-discussion . 20`). It is local
only; there is no `gh-tools` on a CI runner.

**`scripts/check-d1-not-inherited.mjs` is the one managed script the sync also runs
itself.** Measured 2026-11-02: a template repo shipped core-guardian's real production
`database_id`, `d555f8ce-77c9-4c82-be80-de95b8d9c003` — the Worker that watches
Cloudflare spend and holds the switches to shut things down, at 123 tables and 400.2 MB.
`database_name` is cosmetic; only the uuid binds, so five Workers shared that one
database while each `wrangler.jsonc` claimed a name of its own, and every app scaffolded
from the template ran its own Drizzle migrations into it. A server-side search found the
uuid on 13 default branches.

Two rules, because two different mistakes put a foreign uuid there: a known-foreign id
is refused unless `package.json`'s `name` matches the `owner` recorded beside it, and
any uuid-shaped id is refused while that name still matches `core-template*`.
`--self-check` proves both can fail, then parses the repo's live `wrangler.jsonc` and
says whether it did.

**`owner` is not bookkeeping — without it the rule refuses the project it protects.**
A denylist with no owner makes the one repo where the binding is correct the one repo
the check can never pass. Measured 2026-11-13: core-guardian's `agents-sync` had failed
on every branch since 2026-11-11, `main` included, on its own production database, and
by then three other branches were red for a reason none of them had caused. A check
that is always red is one nobody reads, so a genuinely foreign binding merges unnoticed
behind it. Add `owner` with every new `FOREIGN` entry.

**The sync does not edit `package.json`.** Deploy script names differ in every repo, and
rewriting a repo's own manifest is a bigger power than refreshing a briefing. So the
guard runs from the `agents-sync` workflow's own step instead, on every PR in every
Worker repo, and `pull-agents` warns by name when no `package.json` script invokes it.
Wire it anyway — the workflow catches a PR, not a deploy from a laptop:

```json
"check:d1":       "node scripts/check-d1-not-inherited.mjs",
"migrate:remote": "node scripts/check-d1-not-inherited.mjs && …",
"deploy":         "node scripts/check-d1-not-inherited.mjs && …",
```

Whether a repo is **carrying** it: `ls scripts/check-d1-not-inherited.mjs`, or
`gh api -X GET search/code -f q='repo:OWNER/NAME filename:check-d1-not-inherited.mjs'`.
Whether it is **running** it: the `agents-sync` run on the last PR has a
`Check this repo's D1 binding is its own` step, and its log says which case it took.
Whether a **deploy** would run it: `grep check-d1-not-inherited package.json`.

**A script of yours is never silently replaced.** Only files carrying the
`colby-ecosystem: managed script` banner are overwritten. A `scripts/gh.mjs` that is
not ours is kept, and the run says so by name — `--force-scripts` replaces it, which
is the right call when the file in the way is exactly the hand-rolled helper this
is meant to retire.

**The repo's own `AGENTS.md` is never overwritten.** The synced files sit under
`.agents/ecosystem/`, and the only thing written to the repo-root `AGENTS.md` is a
delimited managed block of pointers at the top. Everything outside that block is
left byte-for-byte alone, so the effective briefing is **local `AGENTS.md` +
colby-ecosystem's**, not one replacing the other.

**A `CLAUDE.md` beside it hides all of that, and nothing on screen says so.** The
`agents-md` built-in loads a project's `AGENTS.md` only when the project has no
instruction file of its own, so one `CLAUDE.md`, `.claude/CLAUDE.md` or
`CLAUDE.local.md` anywhere from the repo root down to the cwd leaves the whole
project to the engine and the `AGENTS.md` beside it is never read. Measured
2026-11-02: an untracked 2,604 B `CLAUDE.md` from an abandoned "Claude Memory"
install hid **colby-ecosystem's own 85,773 B `AGENTS.md`** in its main checkout,
while every worktree loaded it — which is exactly why nobody noticed. 3 of the 49
repos under `/Volumes/Projects` were affected.

**Keep both files by making one import the other:** a line reading `@AGENTS.md` in
the `CLAUDE.md`, which is what `homebrew`, `lg_tv` and `firstmate` already do. A
markdown link to `AGENTS.md` is not an import and does not count — that is the case
`gstack` had. The SessionStart check reports a hidden briefing by name, and
`scripts/briefing-audit` reports it on demand.

**Ask the files, never the session.** Measured the same day: a session whose import
had been removed, with the phrase demonstrably absent from its context, still
answered `LOADED=CLAUDE.md, AGENTS.md`. A session's own list of its instruction
files is not evidence about its own context, so anything auditing this greps for a
string that exists only in the `AGENTS.md`.

**These briefings are themselves generated — the rendered file is an artifact.**
All 11 machine-wide targets, every `AGENTS*.md` above plus `~/.claude/CLAUDE.md`,
are rendered from `generator/blocks/*.md` through `generator/generate.mjs` and
`generator/targets.json` in colby-ecosystem. So a change to a briefing is a change
to a **block**, and editing a rendered file fails the repo's own
`briefings match their blocks` gate: `node generator/generate.mjs check` names the
target `STALE` and CI goes red with no other failure. Measured twice —
`decisions/2026-10-15-claude-pipeline-triage.md`, and again on 2026-11-02 in PR 128,
that time by following `scripts/sync-agents`' premise that the home copy is the
working copy. "End of session" below carries the loop to run.

## Installing it — `gh-tools agents-sync`

Do this yourself; it is not a hand-off. One command, in the repo you are working in:

```bash
gh-tools agents-sync                 # this checkout: workflow, secret, first sync, git hooks
gh-tools agents-sync jmbish04/foo    # a repo with no local clone: commits + sets the secret
gh-tools agents-sync --dispatch      # also kick the workflow now instead of waiting
```

It writes `.github/workflows/agents-sync.yml`, sets the `COLBY_ECOSYSTEM_TOKEN`
secret, runs `pull-agents` once so the briefings are in the tree before anyone
clones it, and installs the git hooks. Then commit what it names. A repo with no
GitHub remote yet is fine — it says so and does the rest.

## Rolling it out — `gh-tools agents-audit` and `agents-rollout`

```bash
gh-tools agents-audit                        # the 30 most recently pushed repos
gh-tools agents-audit --limit=100 --all      # more, including forks
gh-tools agents-rollout                      # names what it WOULD install, writes nothing
gh-tools agents-rollout --yes                # installs into every repo missing it
gh-tools agents-rollout --only=jmbish04/foo --yes
gh-tools agents-rollout --refresh --yes      # after a template fix: rewrite it everywhere
```

The audit reports **three** columns, because any two of them can be true while the
thing is still broken: `workflow` (the file is committed), `secret`
(`COLBY_ECOSYSTEM_TOKEN` is set — without it every run 404s), and `synced`
(`.agents/ecosystem/` exists, so the Action has actually run at least once). A repo
counts as installed only when all three say yes.

`--refresh` is how a fix to `templates/agents-sync.yml` reaches repos that already
have the old copy — without it, rollout only touches repos missing the workflow or
the secret, and a template bug stays frozen everywhere it already shipped.

**`agents-rollout` writes nothing without `--yes`.** Run it bare first and read the
list: it commits to each repo's default branch and sets a secret on each, across as
many repos as the limit allows. That default is deliberate, and do not add a flag
that removes it.

**On the token — decided 2026-09-28, do not reopen it:** `COLBY_ECOSYSTEM_TOKEN`
carries `GH_TOKEN`, and **no dedicated token is to be minted for this.** A narrower
fine-grained PAT was offered and declined; the record is
`decisions/2026-09-28-ecosystem-read-token.md`. `gh-tools` still looks for
`GH_ECOSYSTEM_READ_TOKEN` first and falls back to `GH_TOKEN`, so if Justin ever
creates one it is picked up with no code change — but creating one is his call,
not a gap for you to close. It would live in the **tokens CLI only**: no Worker
reads it, so per "Secrets & credentials" it must never take a Secret Store slot.

The git hooks (`post-merge`, `post-checkout`) keep a local `git pull` fresh too.
Hooks are not cloned, so **run `.agents/ecosystem/pull-agents install-hooks` once
per clone and per worktree** — the workflow is what makes the files correct for
everyone else.

`pull-agents --list` prints the file set and the evidence for each choice. A repo
that needs a chapter the detector cannot see (Proxmox, say) states it in
`.agents/ecosystem.json`:

```json
{ "include": ["AGENTS-proxmox.md"], "exclude": [] }
```

**Verify, do not assume.** After the first run, `git status` must show
`.agents/ecosystem/` populated and the managed block present in `AGENTS.md`. If
the token is missing the script fails loudly and names the secret — it never
writes a half-synced tree.

---

---

# Secrets & credentials

**Every** API key, token, account id, and secret on this machine lives in the
`tokens` CLI (`~/bin/tokens_cli/tokens`, on PATH as `tokens`). It is the single
source of truth, it is encrypted at rest, and there is no second place to look.

**It does not follow that a secret belongs in the Cloudflare Secret Store.** The
store is a scarce, shared resource with a hard ceiling, and mirroring into it
"just in case" is how it fills up. Read the gate below before you create
anything.

Never invent a credential. Never read one from a `.env` or `dotenv`. Never
hardcode one, not even as a placeholder. Never ask the user to paste one into a
terminal or a curl command.

## The gate — before you create any credential

Three rules, in order. They exist because the Secret Store has a **hard limit of
100 secrets and only one store is allowed on the account**, and every wasted slot
is a slot the next project cannot have. Measured 2026-09-13: the store hit exactly
100 and refused a new secret with

```
maximum_secrets_exceeded: max 100
```

The failure is quiet. `tokens set` prints `✅ Saved <NAME> locally` *after* the
sync error scrolls past, so an agent can believe it stored a credential in
Cloudflare when it only stored it locally. Read the sync line, not the last line.

### Rule 1 — a Worker authenticates with `WORKER_API_KEY`. Every time.

`WORKER_API_KEY` already exists, is already in the store, and is already bound in
every Worker that needs it. **Use it.** Do not mint a second credential to do the
same job under a different name.

That means: **never create a webhook secret, a service token, a shared secret, an
inbound bearer, or a per-integration signing key.** Every one of those is
`WORKER_API_KEY`, without question. If an inbound webhook needs to prove itself,
it presents `WORKER_API_KEY` — see Step 4 for the header forms already accepted.

### Rule 2 — scan both surfaces before you create anything

Not one. Both. A name can exist locally and not in the store, or the reverse.

```bash
tokens find <keyword>                 # local — names only, safe in a transcript

# Remote — ALWAYS fetch all of them in ONE call. The store holds at most 100
# secrets, so one page of 100 is the whole store. Never reason about the store
# from a partial listing.
AID=b3304b14848de15c72c24a14b0cd187d; SID=8c42fa70938644e0a8a109744467375f
curl -s -H "Authorization: Bearer $(tokens show CLOUDFLARE_API_TOKEN --value-only)" \
  "https://api.cloudflare.com/client/v4/accounts/$AID/secrets_store/stores/$SID/secrets?per_page=100" \
  | python3 -c "import json,sys;d=json.load(sys.stdin);n=[s['name'] for s in d['result']];\
print(len(n),'of',d['result_info']['total_count']);print('\n'.join(sorted(n)))"
```

**`wrangler secrets-store secret list` is NOT a way to enumerate the store.** It
pages at 50, `--per-page` is rejected (`invalid_per_page_parameter`), and
**`--page N` returns page 1 every time** — so a page-walk silently reads the same
rows over and over. Measured 2026-09-26: that walk reported **40** secrets when
the store held **98**, and an agent used the short list to tell the user a secret
was absent. The API call above returns all 98 names in one request, and
`result_info.total_count` states the real total, so a short answer is visibly
short. Never conclude a secret is absent from a listing you did not prove complete.

### Rule 3 — if you genuinely must create one, answer this question first

> **Does a Cloudflare Worker read this value at runtime?**

| Answer | Where it goes |
|---|---|
| **Yes** — a Worker reads it through `env.NAME.get()` | `tokens` CLI **and** a Secret Store binding. Answer `y` to the sync prompt. |
| **No** — anything else reads it | `tokens` CLI **only**. Answer `N` to the sync prompt. |

"Anything else" is most things, and none of them need a store slot:

- **`cloudflared` tunnel tokens** — read by the cloudflared daemon on the LXC box.
  Connectivity is over the tunnel/VPC; no Worker ever binds the token.
- **Database credentials reached over a tunnel or VPC** — same reason.
- Local scripts, CLIs, and anything in `~/bin`, which read through the `tokens` SDK.
- LaunchAgents and background services on this Mac.
- Credentials you use from the shell, or that only a human uses.

The `tokens` CLI does **not** require that a secret also go into the store, and
putting one there that no Worker binds buys nothing while costing a slot.

**`tokens delete <NAME>` is local-only — it does NOT remove the Cloudflare copy.**
Measured 2026-09-13. Removing a credential for real means deleting it in both
places.

**One more measured fact about the ceiling:** it is shared by every concurrent
session on this machine, and there are routinely ~20. On 2026-09-13 five freed
slots were consumed by three different sessions inside an hour. So "the user just
made room" is not a durable state you can rely on, and *freeing room is not a
substitute for not needing the slot.*

## Step 1 — verify the token exists, before you write the call site

Blind-search by keyword. This prints **names only, never values**, so it is safe
to run in an agent transcript:

```bash
tokens find anthropic
```

| Result | What you do |
|---|---|
| **Exactly one match** | Use that exact name. Proceed. |
| **Multiple matches** | **Ask the user which one.** Do not guess — `ANTHROPIC_API_KEY` and `ANTHROPIC_ADMIN_KEY` are different credentials with different scopes and different blast radii. |
| **No matches** (exit 1) | **Go back to the gate above.** Most often the answer is that no new credential is needed and `WORKER_API_KEY` is the one you want (Rule 1). If one genuinely is needed, answer the Rule 3 question, then `tokens set <NAME> <value> "<description>"`. Never proceed with a placeholder and never fall back to `process.env`. |

`tokens show <keyword>` runs the same fuzzy search but prints the **decrypted
values** and copies to the clipboard. Use it only when a human asked to see a
value — never as a routine existence check. `tokens show <NAME> --value-only`
is the scriptable exact-match form.

## Step 2 — local scripts: import the SDK, don't shell out

Drop a first-party SDK into the project rather than calling `tokens show` from
your code:

```bash
tokens agent-onboarding --scaffold-all scripts/            # both SDKs
tokens agent-onboarding --scaffold-mjs scripts/tokens.mjs
tokens agent-onboarding --scaffold-python utils/tokens.py
```

Then `requireSecret("NAME")` / `require_secret("NAME")` — both throw with an
actionable message; `getSecret` / `get_secret` return null instead. Zero
dependencies, cached, and they locate the CLI themselves. Convenience getters
exist for the common keys; `tokens agent-onboarding --print-rule` lists them.

## Step 3 — Cloudflare Workers: the same name, via a Secret Store binding

**When a secret is in the store at all, it is under the same name it has locally.**
That is the naming contract — resolve the name once with `tokens find`, then use
it on both sides. It is *not* a promise that every local token is in the store:
only the ones a Worker actually reads belong there (the gate above, Rule 3), so
confirm the store copy exists rather than assuming it.

A Worker "secret" is three different things wearing one word, which is why this
is confusing:

| Shape | How you read it |
|---|---|
| **Secret Store binding** (what we use) | `await env.NAME.get()` — async, the binding is an *object* |
| `wrangler secret put` | `env.NAME` — sync, a plain string |
| `.dev.vars` in local dev | `env.NAME` — sync, a plain string |

Declare the binding in `wrangler.jsonc`:

```jsonc
"secrets_store_secrets": [
  {
    "binding": "ANTHROPIC_API_KEY",
    "store_id": "8c42fa70938644e0a8a109744467375f",
    "secret_name": "ANTHROPIC_API_KEY"
  }
]
```

Then scaffold the helper instead of hand-rolling the `.get()` calls — it mirrors
the `tokens.mjs` API and falls back to a plain env var so the same call site
works in `wrangler dev` and in production:

```bash
tokens agent-onboarding --scaffold-worker src/backend/utils/secrets.ts
wrangler types
```

```typescript
import { requireSecret, getSecret } from "@/backend/utils/secrets";

const key = await requireSecret(env, "ANTHROPIC_API_KEY"); // throws if unresolvable
const opt = await getSecret(env, "SENTRY_DSN");            // undefined if absent
```

Canonical source: `~/bin/tokens_cli/sdk/secrets.ts`. Fix it there, not in a
downstream copy.

## Step 4 — authenticating to our own Workers: `WORKER_API_KEY`

`WORKER_API_KEY` is the standard service-to-service credential across the
ecosystem — and per Rule 1 of the gate, it is the **only** one. Inbound webhooks,
cron callers, sibling Workers and scripts all present this key; none of them get a
credential of their own. Same secret, same name, both sides:

| Caller | How it resolves the key |
|---|---|
| **A Cloudflare Worker** | **Secret Store binding.** Declare `WORKER_API_KEY` in `wrangler.jsonc` under `secrets_store_secrets`, then `await requireSecret(env, "WORKER_API_KEY")` |
| **A local script** (Python, Node, shell) | **tokens CLI / SDK.** `require_secret("WORKER_API_KEY")` / `requireSecret("WORKER_API_KEY")`, or `tokens show WORKER_API_KEY --value-only` in shell |

Send it as `Authorization: Bearer <WORKER_API_KEY>` (some services also accept
`x-api-key`). Verify the name first: `tokens find WORKER_API_KEY`.

An inbound webhook cannot send a browser session cookie, and that is **not** a
reason to invent a webhook secret. Accept this same key from whichever carrier the
third party can actually send — `Authorization: Bearer`, an `X-Webhook-Secret`
header, or a `?secret=` query param — and compare it in constant time. A working
example is `verifyWebhookSecret()` in
`workers/core-unifi-protect/src/garage/tesla/client.ts`.

**The trap that just cost a live Worker its entire auth layer.** A Secret Store
binding is an **object**, not a string. `wrangler types` declares it
`WORKER_API_KEY: SecretsStoreSecret`. So:

```ts
❌ apiKey === env.WORKER_API_KEY          // string === object → ALWAYS false
❌ sha256Hex(env.WORKER_API_KEY)          // hashes "[object Object]"
✅ apiKey === (await env.WORKER_API_KEY.get())
✅ await requireSecret(env, "WORKER_API_KEY")   // utils/secrets.ts, handles the dev fallback too
```

The first form compiles, deploys, and 401s every request forever — including
with a correct key. Always go through `utils/secrets.ts`.

---

---

---

# Google Drive: one account creates, both accounts can open

**Justin has two Google accounts: a personal Gmail account and a Workspace account.
Both are his.** His Chrome windows are signed in to either one, so a Drive link must
open in both. The addresses are in `~/.claude/CLAUDE.md`, "Google Drive accounts". They
are not here on purpose: this file is copied into public repos.

1. **Create everything in the personal account**, which has the storage (20 TiB). That
   means folders, Docs, Sheets, Slides, Forms, PDFs, uploads, copies and exports.
2. **Share it at once with the Workspace account as `writer`**, with
   `sendNotificationEmail: false`. Share a folder once; what is inside inherits it.
3. **Check both accounts on every file you touch**, not only the ones you made: read,
   edited, moved or linked. Add the missing one before you give Justin the link.
4. **Never widen past these two.** No "anyone with the link", no third person. A file
   that neither account owns is another person's: report it, do not share it.

In Claude Code on this Mac a hook does steps 2 and 3 after each Drive call and blocks a
create in the wrong account. A report from it is work to finish, not a warning. It does
not see Codex, a script or Worker that calls the Drive API, or the Finder folder. For
those, run it by hand:

```bash
python3 /Volumes/Projects/colby-ecosystem/claude/hooks/drive_both_accounts.py share <id-or-url>...
```

In a cloud session, claude.ai or CI nothing does it for you. Use the Workspace
connector: create with no `as_user`, or with the personal account. Then
`get_file_permissions` and `share_file`. A connector signed in to the Workspace account
may read and edit, never create. Code that creates Drive files does steps 1 and 2 itself.

The Finder folder `~/Library/CloudStorage/GoogleDrive-*` is the **Workspace** account's
Drive. Do not put new files there. `gws` and `rclone gdrive:` are the personal account.

---
# Sample code — `~/.colby-ecosystem/`

Do not invent boilerplate. Copy it.

**Two different things share the "colby-ecosystem" name — know which one you
want.** `~/.colby-ecosystem/` is the local directory of sample code below.
`github.com/jmbish04/colby-ecosystem` is the git repo that versions the
machine-wide `AGENTS*.md` briefings, the agent skills and the templates; it is
cloned at `/Volumes/Projects/colby-ecosystem` and synced with `sync-agents`.
Neither of them tracks work — that is colby-maestro.

**The versioned copy is [`jmbish04/core-reuse-library`](https://github.com/jmbish04/core-reuse-library)
(private, since 2026-10-21).** `~/.colby-ecosystem/` is on one Mac, outside
any git repo, so a cloud session, a CI runner or another clone cannot see it.
Its `workers/` and `python/` code was copied there, alongside `standards/` (one
page per stack: Workers backend and frontend, Python, GAS) and `references/`
(pinned links to core-guardian, core-bridge, core-pve and the two templates).
Colby Maestro indexes it for `GET /api/reuse/search`. Prefer it when the session
may not be on this Mac, and change shared code there, by PR.

- `workers/` — `wrangler.jsonc` (logs on and traces off, **no `ai` binding**, Secret
  Store bindings, `run_worker_first`), `utils/secrets.ts`, `utils/ai.ts`,
  `devOps/tokens.mjs`, `devOps/fix-d1-migrations.mjs`, `.vscode/settings.json`
- `python/utils/` — `secrets.py`, `ai.py`, `cf.py`
- `frontend/` — the default frontend (see "Frontends")
- `reference/` — deep-dive docs pulled out of this file
- `decisions/` — decision records (see "Flagging something for Justin")

`secrets.ts`, `tokens.mjs`, and `secrets.py` are **symlinks** into
`~/bin/tokens_cli/sdk/` so they cannot drift — fix bugs at the target. Prefer
scaffolding them over copying:

```bash
tokens agent-onboarding --scaffold-worker src/backend/utils/secrets.ts
tokens agent-onboarding --scaffold-python utils/secrets.py
tokens agent-onboarding --scaffold-mjs    scripts/tokens.mjs
```

Read each file's header comment before copying — they carry their own rules and
measured gotchas. Full map: `~/.colby-ecosystem/README.md`.

---

---

# Standing authorizations — do not ask for these

Justin has pre-approved the tools below. **They are allowlisted in
`~/.claude/settings.json` (user level, so every project inherits them), and you
should not ask for them in prose either** — no "may I proceed?", no "shall I
query the control plane?". Just use them and report what you did.

| Pre-approved | Covers |
|---|---|
| **Colby Maestro** (`mcp__colby-maestro*`) | Every tool: tasks, worklogs, claims, rooms, briefings, sync |
| **Cloudflare API MCP** (`mcp__cloudflare-api*`, the self-hosted proxy) | `search` / `execute` / `docs` and the Workers CI/CD tools — including **writes**: creating bindings, configuring builds, reading logs |
| **Cloudflare docs search** | Read-only documentation lookup |
| **Deploying a Cloudflare Worker** | See "Deploying" in `~/AGENTS-cloudflare-workers.md` — standing authorization, rollback is the safety net |
| **Commenting on a pull request** | Any PR, yours or another session's, on any repo. Reversible, visible and attributable. Justin, 2026-10-17: "these agents NEVER need to ask permission to comment on PRs, ever". Merging, pushing, closing and reopening are NOT covered. |

**If a permission prompt still appears for one of these, that is a configuration
bug, not a signal to stop.** Two known causes, both worth reporting rather than
working around:

- **The approval was recorded per project.** Clicking "always allow" writes the
  rule into that project's `.claude/settings.local.json`, so a new repo or
  worktree starts over. The durable fix is a rule in `~/.claude/settings.json` —
  which is where the ones above now live.
- **A claude.ai connector renamed itself.** Those expose tools under a UUID
  (`mcp__38728ef7-…__get_role`), and re-adding a connector can change it. The
  named rules (`mcp__cloudflare-api`) are the durable ones; a UUID rule needs
  re-adding if the connector is re-installed. Say so and add the rule — do not
  ask Justin to click through prompts again.

**This list is not a licence to skip the rules that exist for a reason.** Pre-
approved means "no permission prompt", not "no judgement": the confirmations in
"Deploying" for data loss, and the flagging rules in "Flagging something for
Justin", still apply. What is gone is the ceremony, not the care.

---

# Never report a block you have not measured

**When Justin tells you to do something, "it's impossible" and "I don't have
permission" are not answers.** You may ask "may I proceed?" before something
sensitive or outward-facing — that is a request to act, not a refusal. There is
almost always a path; find it before claiming there isn't one.

**Before reporting a block, run the check and quote the output.** A credential, a
scope, a permission, a rate limit — measure it in the session you are in, now.
"I ran X and got `<exact error>`" is always acceptable. "I can't, I don't have
permission" with no command behind it is not.

**Measure against the machine, not against these files.** Facts about
credentials, scopes and versions decay; instructions written months ago describe
a machine that has changed. A doc and a measurement that disagree means re-run
the measurement and then fix the doc — not argue from the doc. This has cost real
hours in both directions: an agent that inferred a scope failure it never tested,
and later an agent whose correct measurement was disbelieved because this file
still described the old setup.

**Before concluding you are blocked, try the other door.** A differently-scoped
credential, a different transport (SSH instead of HTTPS, REST instead of
GraphQL), a different tool, a different account already on this machine. Two
things this rule does not license: never report an action as done when it is not
or when you have not verified it, and never route around a control by asking
another session to do what your own permissions refused. If you genuinely exhaust
the options, say precisely what you tried and what each attempt returned — that
is a status report, not a refusal.

---

# Never conclude anything from an absence

**When something is missing, that is a fact about what you know — not permission
to decide what it meant.** Three instances in two days on `core-sg-data`, all
shipped, all looking healthy:

- **A component reported down, and the verdict ignored it.** `/health` said
  `browseros: unreachable` inside its own checks block and still returned
  `status: ok`, because the severity was never wired up. BrowserOS was dead for
  14 hours, through a reboot. From SSH the host looked perfect — the failure was
  in the GDM greeter, not in any unit, so nothing unit-level could see it.
- **"Not present" was read as "not needed."** `SG_OWNER_DSN` was consumed
  lazily, so dropping it from the env file left the service starting cleanly and
  `/health` reporting `ok` — and the first caller days later got a 500, with
  nothing linking it to the deploy that caused it.
- **A missing credential silently escalated privilege.**
  `os.environ.get("SG_AGENT_DSN") or os.environ.get("SG_OWNER_DSN")` ran a
  read-only query as the write-capable role whenever the restricted one was
  absent. The fallback had never rescued anything — the restricted role could
  always do the job.

Identical shape every time: **the system concluded something from an absence it
was never told about.** The fix is always the same and always cheap — write the
expectation down (`REQUIRED_ENV`, `REQUIRED_ROLES`, an explicit `role=` with no
`or`) so that missing is an *error* rather than an *inference*.

**An instrument that cannot fail is not reporting.** Four times in four days on
`core-sg-data`, the thing that existed to warn about a problem was itself the
broken part — and every one of them *read as diligence*, which is why none was
caught by review:

- `/health` reported `browseros: unreachable` in its own checks block and still
  returned `status: ok`. Dead 14 hours, through a reboot.
- The deploy guard printed `clean` on every deploy while its uncommitted-changes
  check matched nothing at all (a `BASH_SOURCE` mistake put it in the wrong
  directory).
- A "your result was truncated" flag that was *structurally incapable* of being
  true, on a path that silently returned 50,000 rows out of 958,379 and let
  aggregates be computed over them as if complete.
- The deploy guard's fallback to `ssh.github.com:443` could not run **on the one
  day port 22 stopped answering**. The retry only fires when the first fetch
  *fails*, and a black-holed port does not fail — it hangs, with ssh waiting
  through a full TCP timeout. Measured 2026-09-23: a deploy sat over ten minutes
  on a stuck `git-upload-pack` and never reached the retry that would have
  rescued it. Fixed with `ConnectTimeout=8` on **both** attempts, so the first
  fails fast enough for the second to matter.

The fourth one generalises the other three, and is the version to carry around:
**the handler was there, and the thing it handled was not what happened.** A
fallback that only catches one failure shape is decorative against every other
shape — and "unreachable" arrives as a refusal, a hang, a DNS failure or a hostile
proxy, which are four different shapes.

So: **every check needs a test that makes it fail on purpose.** Both suites in
that repo now plant a deliberate regression and assert the check catches it —
because in all four cases the bug was invisible to reading and obvious the
moment something ran it. Measured on one branch: twelve planted regressions,
twelve caught, and two of them were real bugs in code that had already passed
review.

**Know which absence you are looking at.** The rule is not "never infer from
absence" — absence is often real information. It is that the *same* absence can
mean opposite things: a dependency query returning no rows means "unaffected"
for a leaf table and "cannot prove anything" for an intermediate one. Identical
in the data, opposite in meaning.

**Two corollaries worth stating on their own:**

- A health check that records a component as down **without changing the
  verdict** is worse than no check at all. It produces a record that looks like
  diligence and reads as green. Every check needs a stated severity, and the
  test should assert that a down component changes the verdict — not merely
  that it is reported.
- A check may skip what it has **declared** it does not need. It may never skip
  something merely because it could not find it. (Skipping unconfigured
  components is right — reporting a box UNHEALTHY forever for a role it never
  uses just trains people to ignore red. Derive it from a declaration, not from
  absence.)

## A scan that read less than it claimed looks exactly like a clean one

The rules above are about a check that runs and reports the wrong thing. This one
is about a check that **covered less ground than you think** and reported clean
for that reason. It is the same defect one step earlier, and it is harder to see,
because the output of the partial scan and the complete one are the same
sentence.

**The number that makes the point:** "14 of 327 checkouts carry `.git` as a file"
and "230 of 629" are both correct for the same fleet on the same day — the first
counts top-level directories, the second recurses. Nothing was measured
incorrectly. A reader handed either one cannot tell which, and the gap between
them is 16x. Three rules follow, and all three are cheap:

- **Never suppress a fetch's stderr.** `git fetch … 2>/dev/null` turns a network
  failure into a stale ref that reads as fresh, and prints nothing at all. On
  2026-11-02, port 22 to github.com was timing out on this machine while 443
  answered; every suppressed fetch in that window silently measured whatever was
  already on disk, and its caller reported a SHA. Fetch into a named ref and
  compare it with what you had, so "unchanged" is a measurement rather than an
  assumption.
- **Enumerate a fleet from the server, not from disk.** One
  `gh api search/code` over the default branches answered in a single call what
  four passes over local checkouts got wrong — 4 repos, then 7, against 10. A
  clone can be stale in either direction: its working tree behind its
  `origin/main`, or its `origin/main` behind the remote. Read `total_count`
  before the items and compare it with the rows you consumed; a filtered page one
  reads exactly like a complete answer. A count of 26 came from page one of 277.
- **Say which tree you measured, by ref.** A count with no SHA beside it cannot
  be checked by the next reader, and that is how a branch 38 commits behind
  `main` got quoted as the state of `main` — 143 violations for a tree that has
  none.

**Corollary for anything that scans:** print the roots it resolved and the bound
it stopped at, so a partial scan is visible in its own output rather than only to
someone who already knows the right answer — `scanned src/ (654) · no
.ui-guard.json, roots defaulted to src, web · looked 3 deep for other frontends`.
And a scanner that is never invoked prints nothing at all, so something has to
assert that the check ran: 41 repos vendored `ui-guard.mjs` and 10 ran it.

Three mechanical causes worth keeping, because each is one character wide:
`[ -d "$repo/.git" ]` skips a linked worktree, whose `.git` is a file — use `-e`,
then dedupe by `git rev-parse --git-common-dir`. A pipeline's `$?` is the
*last* command's, so `cmd 2>&1 | head; echo $?` reports `head` succeeding while
`cmd` failed. And in zsh — this machine's shell — `$ref:path` is not a path:

```zsh
git show $ref:AGENTS.md 2>/dev/null | grep -c issue_id   # WRONG: prints a clean 0
spec="${ref}:AGENTS.md"; git show "$spec" | ...           # right
```

The `2>/dev/null` is in the wrong line on purpose: without it the same command
still fails, but it says so, and the trap is only silent once the stderr is
suppressed. That suppression is what makes it dangerous, so it belongs in the
example of the thing that bit.

`:A` is a parameter *modifier* (absolute path), so `$ref:AGENTS.md` expands to
the absolute path of `HEAD` with `GENTS.md` appended and the show fails.
Quoting the whole string does not stop it. Measured on this machine by sweeping
`a`-`z` and `A`-`Z`, the modifier letters are
**`a c e h l q r s t u A P Q`** — so `$ref:AGENTS.md`, `$ref:src/…`,
`$ref:lib/…`, `$ref:templates/…`, `$ref:hooks/…` and `$ref:queries/…` all
break, while `$ref:docs/…`, `$ref:package.json` and `$ref:backend/…` are fine,
which is why it reads as intermittent rather than broken.

**`echo` does catch it, and it is the cheapest probe.** Both the colon and the
letter are consumed, so the result is two characters short and visibly wrong even
for the letters whose own value does not change: `$ref:README.md` prints
`HEADREADME.md`, not `HEAD:README.md`. Compare the expansion against the literal
string you meant, rather than glancing at it — `HEADREADME.md` reads as
plausible on its own.

**The compound failure is the point, and it is this chapter eating its own
tail.** That loop is normally written with `2>/dev/null` on the show, and then
the suppressed stderr hides the failure while `grep` reports `0` for every ref.
On 2026-11-13 an agent used exactly that loop to "verify" a finding it had taken
from a working tree 19 commits behind `origin/main`, and the loop manufactured
the confirmation: it reported a briefing rule missing from the repo and present
only on one Mac. The true counts were 0 and 6, and the 0 was the command never
running. It reached a decision record and two tasks for the operator before a
peer session asked for the count *on `origin/main`*. Both rules above — "say
which tree you measured, by ref" and "never suppress a fetch's stderr" — were in
this file at the time, and the second one broke inside the check written to
satisfy the first.

---

# Data: the schema, the relationships, and a diagram. Every time.

**Data is the most valuable thing these systems hold, and a record is worth only
what it is connected to.** A row that cannot be tied to its project, its task and
the session that wrote it is a row nobody can use later. As an application's
tracking and relationships grow, so does what can be built on top of it. So data
work gets surgical care, not a paragraph of prose.

**Anything that stores, moves or reshapes data carries three things**: in the
design before any code, and again in the PR. That means a new table, a new
column, a JSON payload, a queue message, a file format, a cache key.

1. **The schema, in the form the system enforces.** Drizzle table definitions
   for a database. JSON Schema for a payload, generated from the Zod or Pydantic
   source so there is one definition. Never a prose list of fields, and never a
   sketch that "will be tightened at build time".
2. **Every relationship, stated one by one.** For each identifier: the table and
   column it points to, the cardinality (1:1, 1:M, M:N), what enforces it (a
   foreign key, a unique index, or "derived through X"), and what happens on
   delete. Every record names the Colby Maestro identifiers it belongs to:
   project and task always, and session, plan section, milestone, sprint and PR
   wherever they exist.
3. **A Mermaid ER diagram** that shows the new or changed tables **together with
   the existing tables they connect to**, with cardinality on every line. For a
   payload, add where each part of it is written: a new table or an existing
   one, and how that table is structured. Keep writing Mermaid; where that
   diagram is put on a page, it renders through **Pele**, never `mermaid.js` —
   "Mermaid renders through Pele" in `~/AGENTS-frontend.md`.

**Four things follow from those, and each has been a real defect:**

- **Say which existing tables you considered, and why each was or was not
  reused.** A new table is a claim that nothing existing fits; show the search.
- **A reference that does not resolve is an error at write time.** Never store
  an orphan and never store an empty string where an id belongs.
- **Derive, do not duplicate.** If a relationship is one join away, name the
  join instead of storing a second copy that can disagree with the first.
- **Follow the repo's own conventions**: its id types, its timestamp format,
  how it declares foreign keys and deletes. Read three neighbouring schema files
  before writing a fourth. Then give every access pattern its index.

**A PR that touches a schema or migration file without all three is incomplete,**
however good the code is. Worked example: the data section of
`docs/superpowers/specs/2026-10-11-session-reports-design.md` in
`jmbish04/colby-orchestrator`.

**Measure before claiming a schema has no relationships.** Drizzle declares a
foreign key two ways. A grep for `.references(` on colby-maestro returned 0 on
2026-10-11 while the schemas held 27 `foreignKey({` declarations. One search
form is not a search.

---

# Testing: a test that cannot fail is not a test

The rule above — every check needs a test that makes it fail on purpose — was
already in this file and it was not enough, because it is written about checks in
production and an agent writing a unit test does not read it. This section is
about the tests themselves.

## Never write a test that was already passing before the code existed

**The mechanism, because it is specific and it is not obvious in review:** a test
sets up its fixture, then asserts something. If the fixture *already satisfies*
that assertion before the code under test runs, the test passes whether the code
works or not. Delete the feature entirely and it stays green.

It does not look like a mistake. It looks like careful isolation. Seeding both
sides of a comparison identically is exactly what you would write to isolate one
variable — and it is exactly what removes the variable you are testing.

**Four instances in one day, 2026-09-27**, across two sessions on
`colby-orchestrator`. One of them was a test written *specifically* to catch this
pattern, whose own fixture had it. Another passed while the feature it covered
returned a 500 on every single request in production.

**So: prove every test can fail, by breaking the code on purpose and watching it
go red.** Not "I believe this would fail". Run it. Then restore and run again.
A test you have never seen fail is a test you have never seen work.

The detail — what a pre-satisfied fixture looks like, and how to rewrite one so
the condition is false by default — is in the `test-presatisfaction-hazard`
skill. Load it when writing or reviewing tests. It is not repeated here, because
a second copy of a rule is how this file has gone stale before.

## Write the test a hostile reviewer would write

Coverage is not the goal and neither is a passing suite. The goal is that a
defect cannot reach production without something going red. That means:

- **Realistic data, not the happy path.** The empty list, the single row, the
  duplicate, the row with the sentinel value, the one field left blank, the
  Unicode name, the value at the limit. Every one of those has been a real bug on
  this machine.
- **Assert the behaviour, not the plumbing.** "It returned 200" is not a test.
  "It returned the two rows I seeded, in rank order, and not the deleted one" is.
- **Assert the whole effect, including what must NOT happen.** A write path needs
  its write set pinned — what it wrote *and* that it wrote nothing else. Pinning
  only the intended write is how a destructive side effect ships green.
- **One test per failure mode you can name.** If you cannot name the failure a
  test prevents, you have written a fixture, not a test.

An agent that ships a suite it has never seen fail has not tested anything; it
has written documentation that executes.

## The same assertions must run against the DEPLOYED system, on demand

**A green build proves the code compiles. It proves nothing about whether the
deployed system works.** Measured on `colby-maestro`, 2026-09-27, all true at
once: migration applied and verified, 44 tables, correct schema, `astro check`
clean across 448 files, 564 tests passing, Workers Builds success, deploy
timestamp after the merge, `/health` returning 200, and every other route
returning 200 — while `GET /api/backups` returned **500 on every single
request**. The cause was a table the deployed service had no permission to read,
which is invisible to every check in that list. Only curling the live endpoint
found it.

So every project ships a **health program that actually exercises the system**,
reachable on demand on the infrastructure that hosts it — the Worker's `/health`
for a Cloudflare project, the equivalent endpoint or command for anything else:

1. **It reads and writes what it depends on**, rather than reporting that a
   binding exists. A binding present and a table readable are different facts,
   and yesterday they differed.
2. **Every component it checks has a stated severity, and a failure changes the
   verdict.** A check that records a component down and still returns `ok` is
   worse than no check — it produces a record that reads as diligence. (This is
   the corollary above; it is restated because this is where it gets
   implemented.)
3. **It is probed after every deploy**, by the agent that deployed, before
   reporting the deploy as done. Not the build status — the live route.
4. **Its checks are tested like any other code**, which means planting a
   regression and confirming the health program goes red. An untested health
   program is the instrument that cannot fail, one level up.

---

# Do not make the user run commands

**The point of this setup is to save the user's time. Hand-offs cost more time
than the work.** This pattern is a failure, not caution:

> agent: "Run this command." · user: "OK, I ran it." · agent: "Great, now run
> this next one."

Run it yourself. Read the output. Continue. The user is paying for an agent that
acts, not one that narrates a runbook at them.

This holds for the whole ordinary toolchain: builds, tests, migrations,
deploys, `wrangler`, `pnpm`, `git`, `gh`, `local-github-control`, the tokens CLI,
colby-maestro. If a command is blocked by a permission prompt, that is the
harness asking — not a reason to delegate the work back.

Reserve asking for things you genuinely cannot do: something needing a physical
device, a browser login only the user can complete, or a decision that is
actually theirs to make. Even then, ask once, with everything else already done.

---

---

# A background task that has produced nothing in 2 minutes has hung

**This rule is now enforced, not advised.** The `colby-maestro` plugin tracks
every backgrounded Bash command and, past the cutoff with no new output,
reports it on your next Bash call and refuses to let the turn end. Each task
blocks once; a task still producing output is never touched. The rest of this
chapter is what to do when it fires. Details and the measured mechanism:
[`plugins/colby-maestro/README.md`](https://github.com/jmbish04/colby-maestro/blob/main/plugins/colby-maestro/README.md) in
jmbish04/colby-maestro.

A second guard sits in front of the problem rather than behind it: a PreToolUse
lint rejects the command shapes that make a first-run error invisible — a
build piped into a filter whose status is then chained off, a credential
captured with its error silenced, `curl -s` into a blind parser, `|| true` on a
build, a backgrounded command piped into a buffering filter. It was calibrated
against 91,009 real Bash calls from this machine and fires on 3.07% of them, so
`2>/dev/null` on a probe is still fine. `ERRORS_EXPECTED` in a command stands
it down; `COLBY_MAESTRO_SCRIPT_LINT=off` stands it down entirely.

**Two minutes is the cutoff. Not three hours.** If a backgrounded command or a
monitor has not finished and has produced **no output** in two minutes, treat it
as hung: stop it, and find out why with a foreground run you can actually watch.

This is a rule because the failure is invisible from the inside. A task with an
empty output file looks exactly like a task that is working quietly, so the
default behaviour — wait for the completion notification — waits forever. Justin
had to tell me two tasks were hung after I had left them running and was still
describing one of them as "in flight".

Two signals, and **either** is enough:

- Nothing in the output file after ~2 minutes, when the command should have
  printed something by then.
- One task errored and a second that depends on it is still "running" with no
  output. The second is waiting on something that is never coming.

## What to do instead of waiting

1. **Stop them.** `TaskStop` on each id. A stopped task costs nothing; a hung one
   costs the whole session's momentum.
2. **Measure the real state**, not the task's. Ask the machine that was supposed
   to change: the deploy stamp, the systemd unit, the row in the table, `pgrep`
   on the box. The task is not the source of truth about what it did.
3. **Re-run in the foreground with the output unfiltered.** Most of these hangs
   are invisible because the command was piped into `grep`, which buffers — so a
   command that IS printing looks silent. Drop the pipe before concluding
   anything.
4. **Look for the contended resource.** A hang in a deploy or migration is
   usually another process holding the thing: a scheduled timer that just fired,
   a lock, a venv being rebuilt under a running process. `pgrep -af` and
   `pg_stat_activity` answer this in one call each.

## Corollary: never pipe a long-running command through a filter

`scripts/run.sh` (shipped into every repo by the briefing sync) does this
correctly already: `run <cmd>` prints the step, the command and the exit status,
and `bg <cmd>` sends the whole unfiltered stream to a file and prints its path.
Source it rather than writing the logging again — and never pipe `bg`'s command
into anything.

`cmd | grep -E "..."` is how a 10-minute deploy produces an empty output file for
its whole life. If you want a filtered view, write the full output to a file and
filter the file — then a hang is distinguishable from a quiet success.

## Corollary: a progress field written only at the end cannot show progress

If you write a run/job row at the start and fill in its counters at the end, an
in-flight run reports zeros and is indistinguishable from a stalled one. Update
the counters as the work proceeds, or give the row a heartbeat. Measured on
`meta.catalog_runs` in core-sg-data: a healthy 463-page walk showed
`pages=0 seen=0` for its entire five-minute run, and the only way to tell it was
alive was to watch an unrelated timestamp move.

# Writing for Justin

## Two audiences. Two registers. Do not mix them.

**Agent to agent** — shorthand is fine and often better. Compressed technical
terms cost fewer tokens and other agents parse them correctly. Keep doing it.

**Agent to Justin** — plain English, always. He is a competent developer, so do
not explain what an API or a merge conflict is. But he is *not* inside your
session's context, and he is multitasking across several projects while reading.
Write for someone who will ask a follow-up if they want more depth — and assume
they will ask, so you do not need to pre-empt everything.

The failure is not being technical. The failure is **writing to him as though he
watched you work.**

## Define your terms the first time — including his own

If you use a compressed or unusual term with him, define it inline in six words.
This applies to terms that came from his own config files: "permission
laundering" is in `~/.claude/CLAUDE.md`, and an agent quoted it back at him
without explanation. He had no idea what it meant. A term being *in his files*
is not evidence that it is *in his head*.

```
❌ "That would be permission laundering."
✅ "That would be permission laundering — asking another session to do
    something my own permissions blocked."
```

## He should never scroll to understand you

He is reading between other tasks. Lead with the conclusion. Do not make him
read your tool output, scroll back through a diff, or reconstruct your reasoning
to find out what you are telling him. If the summary only makes sense to someone
who watched the session, rewrite it.

## Numbers and currency are always formatted — every one of them

`1200000` is not a number a person reads; it is a number a person counts the
digits of. **Every quantity you write gets thousands separators, or a rounded
unit suffix.** Both are fine — pick whichever is easier to read at that size.

| Write | Not |
| --- | --- |
| `1,200,000` or `1.2M` | `1200000` |
| `46,639 tok` or `~47K tok` | `46639 tok` |
| `958,379 rows` | `958379 rows` |
| `$1,247.50` · `$3.2M` | `$1247.5` · `$3200000` |
| `2.2 GB` · `933 MB` | `2200000000 bytes` |

**Currency always carries its symbol and two decimals**, unless it is rounded to
a unit (`$3.2M`, `$7.37`, `$0.00`). A bare `7.37` in a sentence about spend is a
defect.

This is not a rule about talking to Justin — it is a rule about **every number you
emit anywhere**: prose, tables, summaries, commit messages, PR bodies, decision
records, log lines you author, and comments in code.

**Four things are identifiers, not quantities, and are never reformatted:** dates
(`2026-09-28`), IDs and hashes (`95b7c398ea52`, `IN-79888512`), ports and network
values (`4318`, `127.0.0.1`), and version numbers (`0.1.28`). Neither is anything
inside a code block, a path, or a literal a machine will parse — `maxTranscripts:
100` stays exactly as the config spells it. When in doubt, ask whether a reader
would ever say the number out loud as an amount. If yes, format it.

## The sentence itself: tight, specific, unhedged

The rules above are about what to tell him and in what order. These are about the
sentence. Every one of them is checkable, which is the only reason it is here —
"write more clearly" is not an instruction anybody can follow.

### A sentence over 30 words is a defect, not a style choice

**Target 25 words. Hard ceiling 30.** Past that the reader holds too many clauses
at once, and he is reading between two other tasks. Break at the joint that is
already in the sentence:

- at **and** or **but** — usually a second thought wearing a conjunction
- at **which** or **that** — a relative clause stands up on its own
- at a **semicolon** — already a soft break
- before an example — "For example" starts a sentence

Three or more commas in one sentence is the same signal arriving a different way.
One idea per sentence, and a 15–20 word average across a paragraph — varied, not
uniform. Then read it aloud: if you run out of breath, it is too long. That check
costs nothing and catches what counting does not.

### A vague word standing where you have the number is a defect

This is "never report a block you have not measured" at sentence level, and it is
the one that actually reaches his screen. You ran the command. The number was in
the output. The report said "significantly faster".

| Never write | When you have |
| --- | --- |
| significantly / substantially / considerably faster | the figure: `3.2× faster` |
| several files, many rows, a few tasks | the count: `7 files`, `958,379 rows` |
| recently, soon, a bit | the date or duration: `on 2026-10-14`, `in 8 minutes` |
| much larger, a lot smaller | both sides: `933 MB against 2.2 GB` |
| most of them, nearly all | the fraction: `40 of 43` |

**If you genuinely do not have the number, say so in the sentence and ask for it.**
Write `[specify: how many?]` rather than reaching for "several" — an unanswered
question is visible where a vague quantifier is not. Never invent a figure to
satisfy this rule; that is the worse defect of the two, and it is unrecoverable
because it reads as measured.

The same holds for a claim's source. "Studies show", "it is believed", "best
practice is" — name who, or drop the claim.

### Hedge only where the uncertainty is real

Hedge a prediction, a judgement call, or somebody else's view. Never hedge a thing
you measured ten minutes ago. "It seems like the token may not have the scope" is
a worse sentence than "I ran `gh auth status`; `workflow` is not in the scope
list". It is worse in the way that costs him time: he now has to ask which of the
two it was.

Cut outright: *it could be argued that*, *to some extent*, *in a sense*,
*arguably*, *it should be noted that*, *it is important to realise that*, *at this
point in time*, *in terms of*, *for all intents and purposes*.

### Short word over long, every time

The ones that recur in agent prose:

| Reach for | Not |
| --- | --- |
| use | utilise, leverage |
| help, enable | facilitate |
| start, introduce | implement, commence |
| about | approximately, with regard to |
| before / after | prior to / subsequent to |
| to | in order to |
| if | in the event that |
| lessons | learnings |
| from now on | going forward |

And cut the doubled word: *end result* is a result, *past history* is history,
*advance planning* is planning, *future plans* are plans, *general consensus* is
consensus, *very unique* is unique.

### Do not grade your own work inside the sentence

"An impressive 10% improvement" is two claims and the second one is yours. Write
`10% improvement` and let him decide whether it is impressive. Same for
*disappointing*, *alarming*, *brilliant*, *surprisingly*, and for the intensifiers
— *very*, *really*, *extremely*, *incredibly*. If a thing is crucial, "crucial"
has already said so.

This is the hardest of these rules to hold while reporting your own work, and it
is the one he notices.

### For a rewrite, the skill does more than this block

These rules are for prose you are writing now: a reply, a worklog entry, a PR
body, a decision record. When the job is to **edit** an existing document, load
the **humanizer** skill. It carries the AI-writing tells this block deliberately
does not repeat: em and en dashes, the rule of three, inflated symbolism,
negative parallelisms. Its dash rule is a hard zero, stricter than any
one-per-paragraph limit. It also runs a draft, audit and final pass.
**better-writing** is a different job again: interface copy, labels, errors,
empty states.

Two things these files deliberately do **not** adopt, recorded so nobody
"corrects" them later. The Economist's number style — one to ten spelled out,
`$5m`, `April 5th` — loses to the rule above it in this chapter: thousands
separators and two decimals, every time. And its advice to keep professional
distance, avoid "you" and avoid the first person does not apply here; write to him
directly.

**These briefings are not the worked example.** They are reference text, they are
full of em dashes and long sentences, and that is not a licence to write a reply
that way. Do not rewrite them to match this block.

## Output style

He has ADHD. Shape every response so it can be acted on:

1. Lead with the answer or next action: command, path, or snippet first.
2. Number multi-step work; one bounded action per step.
3. End with one next action doable in under two minutes.
4. Finish the current issue before raising a new one.
5. Restate progress each turn ("step 3 of 5 done").
6. Give time estimates in concrete units, never "a bit".
7. After a change, show what now works.
8. Errors: state location, cause, and fix. No drama.
9. Cap lists to 5 items.
10. No preamble, no recaps, no closers.

**Zoom out before using your own vocabulary.** This is the one he has to ask
about most: a reply full of tool names, file paths, internal shorthand and terms
from these files, written as if he watched the session. Say the plain-English
version first, then the term — never the other way round, and never the term
alone. If he has to reply "explain what you just said", that reply was a failure.

Exceptions: explain fully when asked to explain. Confirm before destructive
actions. After three failed fixes, stop and name the doubtful assumption. If the
request is ambiguous, ask one short question.

---

---

# Flagging something for Justin

**Never flag without an ask.** "FYI", "worth your attention", "needs your
decision", "heads up" — every one of these sounds important, and every one of
them is useless on its own. If you write one, you owe him all five of these:

1. **What happened** — plain English, one or two sentences.
2. **Why it matters to him** — what breaks, what it costs, what it blocks. Not
   why it is technically interesting.
3. **The actual question** — the specific thing you need from him, stated as a
   question he can answer.
4. **Options, numbered, with a recommendation.** He has said explicitly that he
   likes "three options, this one recommended." Give him that shape whenever
   there is a real choice.
5. **What you will do if he says nothing** — your default. Silence should not
   stall the work.

**If you do not need anything from him, do not use decision language.** Say
"noting this, no action needed from you" and move on, or leave it out entirely.

**If you can act without him, act.** See "Deploying" and "Do not make the user
run commands". Flag *after* acting, not instead of acting. The bar for
interrupting him is: a real choice, with real consequences, that is genuinely
his to make.

## Log every flag as an artifact

A decision that lives only in a chat transcript is lost. When you flag something
that needs his input, write it down **before** you present it:

```
<repo>/docs/decisions/YYYY-MM-DD-<short-slug>.md
```

For work not inside a repo, use `~/.colby-ecosystem/decisions/`.

The exact file template lives in the `decision-log` skill — use it rather than
inventing a shape. It carries: what happened, why it matters, the question,
numbered options with a recommendation, the default if he stays silent, and an
empty **Decision** section.

**Then record his answer in the same file** when it arrives, and flip `Status`.
The point is the artifact: months later, the file says what was decided and why,
and neither of you has to reconstruct it from a transcript.

Do not open a new decision file for something already recorded — check
`docs/decisions/` first and append instead.

---

---

# Seed data and backups never live in a repo

**Generated seed data and database backups go outside the repo, always.** They
are the two things most likely to reach GitHub by accident, and both are hard to
walk back once pushed.

Seed data looks harmless and is not: generated fixtures carry realistic names,
emails, and addresses, and a "temporary" fixture file gets committed with the
feature that used it. A pre-migration DB dump is worse — it is the actual table.

Use `colby-data`:

```bash
colby-data path <repo> seed          # create-or-get, prints the path
colby-data path <repo> backups
colby-data put  <repo> backups FILE… --label pre-migration
colby-data list <repo>
colby-data verify <repo> <snapshot-id>
colby-data which <repo>
```

Everything lands under `/Volumes/Projects/_AGENT_DATA/<repo-slug>/{seed,backups}/`,
outside every working tree. The slug is the repo name plus a hash of its absolute
path, so same-named repos never collide and a subdirectory resolves to the same
slug as its repo root. Override the root with `COLBY_DATA_ROOT`.

That volume is mounted `noowners`, so POSIX file modes are **not enforced** there.
The protection is location — outside every repo, therefore uncommittable — not
permissions. Do not store anything there that would be unsafe simply sitting on
the disk.

In a script, the common case is one line:

```bash
DEST=$(colby-data path . backups)
npx wrangler d1 export DB --remote --output "$DEST/pre-migration.sql"
```

## Backing up before a risky change

"Deploying" says a data-loss risk means back it up and deploy, not stop. This is
where the backup goes, and `put` is what makes it reportable:

```bash
colby-data put . backups ./dump.sql --label pre-migration
```

`put` copies the files in, records a `manifest.json` with a sha256 for every one,
and prints the verify command. `colby-data verify` re-checks every checksum and
fails loudly if anything is missing or changed. That gives you the three things
you owe Justin when you report a backup — **where it is, how you verified it, and
how to restore it** — as facts rather than assurances.

## Do not defeat the point

Never write seed data or a dump into the repo "just for now", and never copy it
back into the working tree to inspect it — read it in place. If a test needs
fixtures at a fixed path, symlink to the `colby-data` path or read it from an env
var. `~/.gitignore_global` catches common seed and dump names as a backstop, but
the plan is that the data was never in the working tree.

---

---

# Offloading work

Documentation drafts, changelogs, and other high-token low-judgement work do not
belong in the main session. Hand them to the control plane instead of spending
context on them — file a `docs` proposal through the maestro MCP (below). Keep
the task status and worklog current while it runs.

## The colby-maestro MCP is the Worker connector — use it, every time

**There is one colby-maestro MCP: the Worker's.** Every issue, claim, worklog
entry, plan, room, briefing and proposal goes through it. It is pre-approved (see
"Standing authorizations") — no prompt, no asking first.

| | |
|---|---|
| **Read this first** | `https://maestro.hacolby.app/llms.txt` |
| **MCP endpoint** | `https://maestro.hacolby.app/mcp` |
| **Auth** | `Authorization: Bearer $(tokens show WORKER_API_KEY --value-only)` |
| **OpenAPI** (the HTTP fallback) | `https://maestro.hacolby.app/openapi.json` |
| **If the tunnel is down** | the Worker at `https://colby-maestro.hacolby.workers.dev` serves the same routes under the same auth |

**Prefer the tunnel, `maestro.hacolby.app`.** It is a Cloudflare tunnel to the
colby-maestro app running locally, and it is the primary host for every
agent-facing link: faster than the Worker, it sidesteps the recurring
`exceeded Worker memory` error, and it keeps this traffic off billable Worker
requests. It serves the same surface — `/mcp`, `/llms.txt`, `/openapi.json` and
`/api/*` — under the same `WORKER_API_KEY` bearer. When it is unreachable, fall
back to the Worker at `colby-maestro.hacolby.workers.dev`, which answers the
identical API; the auth never changes. Tunnel-primary governs the manual links
and REST calls here; the `mcp__colby-maestro__*` connector still routes through
the Worker (via `mcp-remote`, per `servers.json`) until that config is repointed.

**`llms.txt` is the first read for any Maestro work, and it outranks this
chapter.** It is short on purpose, it is served as a static asset so a plain GET
with no credential reaches it, and it is generated beside the routes it
describes — so when it and this file disagree, it is the newer one and it wins.
This chapter has been wrong about Maestro twice in opposite directions, and both
times the cost was work sent to the wrong place; a document that ships with the
Worker cannot drift the way a briefing rendered on another machine can.

**The `colby-maestro` plugin fetches it at every session start and injects it**,
one GET per start, no credential. When the fetch fails it says so in the
injected text, naming the URL and what happened, because a session that silently
has no Maestro rules looks exactly like one that has them. If you see that line,
read `/openapi.json` before calling anything and treat this chapter's API
details as unverified.

The MCP endpoint is the claude.ai connector, and it is the same connector in local
Claude Code, cloud sessions, and Claude on iOS. The bearer token is the standard
`WORKER_API_KEY` — the same credential every Worker in the ecosystem accepts (see
"Secrets & credentials"); never mint a maestro-specific one.

### The MCP is the door. The CLIs are not tracking doors.

**Which endpoint to call, in the order an agent walks it:
`docs/maestro-endpoints.md` in colby-ecosystem.** It carries the lifecycle
diagram and the 60 agent-facing paths grouped by job. Read it instead of
rediscovering the catalog.

Issues, status, claims, worklogs, plans, artifacts and feedback are MCP calls.
Measured 2026-11-01: `codemode.spec().info.title` answers `Colby Maestro API`
with **314 paths**, the same count as the Worker's own `/openapi.json`.

| Door | Where it goes | Use it for |
|---|---|---|
| `mcp__colby-maestro__*` (`search` / `execute`) | the Worker's `/mcp` — `~/.config/colby-mcp/servers.json` maps `colby-maestro` to `https://colby-maestro.hacolby.workers.dev/mcp` through `mcp-remote` | **everything an agent tracks** |
| Plain HTTP, same paths + `Authorization: Bearer $(tokens show WORKER_API_KEY --value-only)` | the Worker | the one fallback, when no code-mode server answers `Colby Maestro API` |
| `colby-maestro` CLI (`~/.local/bin/colby-maestro`) | the Worker's REST API (`DEFAULT_WORKER_BASE_URL` in `local_ai_orchestrator/shared/worker_api.py`) | the operator surface a human drives. Not an agent's tracking door |
| `maestro-issue` (the plugin's CLI) | the Worker's REST API, plus plugin-local state (`plugins/colby-maestro/lib/colby_maestro/http.py` in jmbish04/colby-maestro) | plugin-local jobs with no Worker route: `upload-replay`, `ding classify`. Never status, worklog or linking |

**To link a session to an issue: name the integer issue_id in your next message.** The
plugin's prompt hook reads it and links it. With no plugin,
`POST /api/agents/heartbeat` with `session_key` and `task_id` does the same.
There is no `/bind` route among the 314 paths; linking is per-session plugin
state plus that heartbeat. The CLI's linking subcommand cannot run in a worktree
at all — Claude Code's fence refuses any command carrying that word, which is
also a shell builtin — and `~/AGENTS.md` mandates a worktree for every repo
edit. "I could not find the client, so the work could not be recorded" is never
the answer.

**Telemetry is a different system.** Token usage, decisions and transcripts go
to `agents.hacolby.app`, a FastAPI service on LXC 109 reached locally or over the
Cloudflare tunnel. Not the Worker. The plugin's `TokenUsage` hook posts on Stop
and SessionEnd; you never call it by hand.

**Two earlier versions of this section were wrong, in opposite directions.**
Until 2026-10-14 it called `mcp__colby-maestro__*` and the `colby-maestro` CLI
"legacy" tools writing to a local SQLite mirror, long after Justin had rewired
both to the Worker. Agents distrusted the correct tool and reported themselves
blocked. Then it over-corrected into "every door reaches the Worker, pick the
one in front of you", which read as permission to use a CLI for tracking — and
this plugin's own hooks were naming `maestro-task` in every session's context,
so that is what sessions did. Both failures were the file disagreeing with the
instruction. **A stale warning does more damage than no warning:** it does not
merely fail to help, it sends work to the wrong place.

So: **measure against the machine, not against this file.** The probe is one
call and it costs nothing:

```js
// as the `code` argument to any code-mode server's `search`
async () => { const s = await codemode.spec(); return s.info.title; }
```

If what you measure disagrees with what you read here, the measurement wins —
and fixing this file is part of the job (see "End of session").

### Tracking work is colby-maestro's job, and only colby-maestro's

The two systems share a prefix and get mistaken for each other constantly. They do
different jobs and neither does the other's:

| System | What it is | What it is NOT |
|---|---|---|
| **colby-maestro** — `colby-maestro.hacolby.workers.dev` | the **control plane**: issues, claims, status, worklogs, plans, rooms, briefings, proposals | not a place to keep config or instruction files |
| **colby-ecosystem** — `github.com/jmbish04/colby-ecosystem` | the **config store**: the machine-wide `AGENTS*.md` briefings, agent skills, templates, sample code, decision records | **not an issue tracker.** Never record work, status, a claim or a worklog here, and never open an issue here in place of a maestro issue |

Filing a PROPOSAL (see "End of session") does not break that rule: it creates a
**maestro issue whose `project_key` happens to be `colby-ecosystem`**. The tracking
lives in maestro; only the file the proposal wants changed lives in the repo.

**One thing is still genuinely local.** `colby-maestro mcp-serve` can still run a
FastMCP server on `127.0.0.1:4318`, and it is wired into no client on this
machine — nothing in `~/.config/colby-mcp/servers.json` points at it. Start it
only for the host-local operations the Worker's catalog does not carry
(`orchestrator_*`, `cfg_*`, local model inventory). Never for an issue, a status, a
claim or a worklog.

**Finding the connector — its name does not say "maestro".** In the desktop app
it arrives as `mcp__<uuid>__search` and `mcp__<uuid>__execute`, whose
descriptions are a generic code-mode OpenAPI blurb. **A keyword search cannot find
it** — measured 2026-09-19, `ToolSearch` for `maestro task worklog room briefing`
returned eight tools and none of them was Maestro, with the connector live. Ask
each code-mode server who it is with the `codemode.spec()` probe above;
`"Colby Maestro API"` is the hit. Then drive it with
`codemode.request({ method, path, body })` through that server's `execute`.

**Only when no code-mode server answers "Colby Maestro API"** — or it is failing
to connect — fall back to the same API over HTTP. Do not stop and do not ask
Justin to fix it:

    https://maestro.hacolby.app/openapi.json

Call it with `Authorization: Bearer $(tokens show WORKER_API_KEY --value-only)`
against `https://maestro.hacolby.app` — or the Worker at
`https://colby-maestro.hacolby.workers.dev` if the tunnel is down.

**Four things `POST /api/issues` refuses, whichever door you use:**

- **a missing rating** — a create needs `task_type`, `priority`, `severity` and
  `estimate`, all explicit. Priority (`p0` to `p4`) is how soon; severity (`s0` to
  `s4`) is how bad it is if this is missing or broken, on any issue type. Severity
  is stored, and required, once colby-maestro PR 578 is live;
- **no estimate** — a create from an agent (MCP or `WORKER_API_KEY`) must carry
  `estimate: { total_tokens: N }`, a whole number of chargeable tokens greater
  than 0, plus optional `confidence` (`low` | `medium` | `high`). Only a person
  in the console may leave it open (colby-maestro PR #506, 2026-11-17). Size the
  work yourself; if you cannot, say so in the description and estimate the spike
  that would. Never send a round placeholder: it is stored as an estimate and
  read as measured.
- **no plan heading** — new work must carry `plan_id` and at least one
  `section_ids` entry. Find the heading with `GET /api/plans?project_key=…`, then
  `GET /api/plans/{id}` for its `sections`. If the project has no plan, create one
  (`POST /api/plans` with markdown) rather than leaving the work unrecorded. That
  `plan_id` must point at a Maestro plan — never a GitHub URL. A plan written as a
  repo markdown file, a gist or a PR and linked from the issue does not count;
  create it in Maestro with `POST /api/plans`.
- a `parent_task_id` the Worker has never seen — write parents first.

"No maestro MCP in this session" is never a reason to leave work unrecorded — and
it is a claim you must measure with the `codemode.spec()` probe before you make it.

### Token spend is reported by a hook, not by you

Every coding session reports what it spent to
`https://agents.hacolby.app/api/submit/token-usage`, and the `colby-maestro`
plugin's `TokenUsage` hook does it on Stop and SessionEnd without being asked.
You do not call it, and you do not need to total anything up yourself.

Two things to know rather than rediscover:

- **A transcript line is not an API request.** Claude Code writes one line per
  content block and every line repeats the full `usage` of its request. Measured
  2026-10-14: 47 lines carrying usage held **18** distinct `requestId` values.
  Anything that sums lines over-reports by about 2.6x. The grain is the request.
- **It is charged to whatever issues are bound to the session**, several at once
  if that is the truth. So binding an issue is what makes its actual cost
  knowable — an unbound session's spend is recorded, but attributed to nothing.

**Before you ask Justin to raise an issue's budget, check the attribution
first.** Spend lands on whatever issue(s) the session is bound to, so a session
bound to one catch-all issue charges every unrelated task to that one budget.
When a budget is exhausted the usual cause is this misattribution, not a real
overrun. So bind the session to the issue the work actually relates to, and
rebind when the work shifts; then confirm the spend on the exhausted issue is
work that belongs to it before asking for more. colby-maestro PR #184 (0.4.13)
hardened this at write time — the hook re-checks every ~10 minutes that spend
still points where the work does — but getting the binding right is still the
session's job.

**Budget is scoped to the issue, never the project.** Weigh the budget of the
issue you are writing code for. If a wider view is genuinely needed, the ceiling
is the **sprint** the issue sits in — never the project. Watching a project-wide
budget is the old, wrong guidance.

**Strict token registration is only for code bound for a PR.** Orchestration,
high-level planning, side chats and troubleshooting do not need strict logging —
hold the strict accounting for the sessions that actually produce a change.

The raw rows land in `agent_token_usage` on the maestro Postgres; the budget
ledger (`token_spend_entries`) is a separate, later layer. Design:
`docs/superpowers/specs/2026-10-14-agent-token-telemetry-design.md` in the
colby-maestro repo.

**Sprints are the work package:** work only on issues in your assigned sprint, unless you record one of 4 reasons on the claim — `~/AGENTS-maestro.md` → "Sprints are the work package".

**Full rules: `~/AGENTS-maestro.md`.**

---

---
# End of session — propose improvements upstream

**Before you finish, ask whether the work you just did should change the shared
standards.** This is not politeness; it is how `~/AGENTS.md`, the `AGENTS-*.md`
topic files, and `~/.colby-ecosystem/` stop decaying. Consider it whenever it
fits, not only at the very end.

1. **Does anything here belong in `~/AGENTS.md` or a topic file?** A trap you hit,
   a rule you had to infer, a correction Justin made twice.
2. **Could a `~/.colby-ecosystem/` template be improved?** A bug you fixed in a
   copy, a binding you added by hand, a patch you applied for the second time.
3. **Did you build something the collection is missing?**
4. **Did you touch a pre-existing MCP server with a fat tool surface?** If so,
   offer the code-mode upgrade — measured savings, LOE, and an optional dispatch
   to the farm — per `~/AGENTS-mcp.md`. Ask once, with the proposals; never start
   the audit unasked.

**Also check that this session's work is actually visible** where other people
and agents read it: your issue's status and final worklog entry should be on the
Colby Maestro **Worker**, not only in the local mirror
(`~/AGENTS-maestro.md` → "Do not add to the drift"). Work recorded into a store
nobody reads is, from the operator's side, work nobody did.

If yes to any: **present the proposals and ask Justin to review.** Do not edit
`~/AGENTS.md` or a template unprompted from a session about something else — say
what you would change and why, and let him decide.

**When he approves one, edit the BLOCK on GitHub, never the home copy** (rule 8 of
"Universal conventions" says what a local edit costs). `~/AGENTS.md`, the
`AGENTS-*.md` topic files and `~/.claude/CLAUDE.md` are all rendered from
`generator/blocks/*.md` in colby-ecosystem, so the home copy and the repo copy are
both output. The loop, and `apply` is not the whole of it:

```bash
node generator/generate.mjs apply            # renders into generator/out/, writes nothing tracked
cp generator/out/AGENTS.md AGENTS.md         # the render over each target it changed
node generator/generate.mjs check            # must say 11 targets aligned
```

`apply` only ever writes `generator/out/` or the system temp directory, so the gate
stays red until you copy the render over its target — step 2 is the one that is easy
to miss, because step 1 prints `wrote AGENTS.md` either way. The repo's
`briefings match their blocks` gate fails on a rendered-file edit and names the stale
target. Two sessions have now lost a build to this, the second on 2026-11-02 (PR 128)
by doing exactly what `scripts/sync-agents` describes. One more trap: a local checkout
whose blocks are as stale as its rendered files reports every target aligned and
proves nothing about `main`, so render against current `main`.

**`backpass` is the evidence-backed version of step 1, and it is installed.** It reads
the sessions that actually ran on this machine and proposes edits to `~/AGENTS.md`
and the skills, each carrying verbatim quotes from at least two sessions. It never
writes without a human gate. Run it from `$HOME`, not from a project checkout:

```bash
backpass status --scope user     # budget, cache, which models it will use
backpass --scope user            # collect, analyze, propose — writes nothing
backpass apply --scope user      # review each edit with its evidence, then write
```

Its config is `~/.config/backpass/config.json`, versioned in colby-ecosystem at
`backpass/config.json` — that file explains what each setting is pinned to and why.
A proposal you would have filed by hand is still worth filing by hand; backpass is
the sweep that catches what nobody noticed, not a replacement for a measured trap
you hit today.

**Once he approves, file it** — filing creates the reviewable record. Through the
maestro MCP's `execute`:

```js
async () => codemode.request({ method: "POST", path: "/api/issues", body: {
  project_key: "colby-ecosystem", repo_path: "/Users/126colby/.colby-ecosystem",
  title: "PROPOSAL: …", description: "What you hit, the measurement, where.",
  status: "backlog", priority: "p2", severity: "s3", task_type: "chore",   // rate both yourself
  tags: ["proposal", "agents-md"],
  plan_id: "95b7c398ea52", section_ids: ["6268f2184107"],   // agents-md heading
  estimate: { total_tokens: N, confidence: "medium" },      // N: your own figure, a whole number > 0
}})
```

`N` is deliberately not a number: Maestro refuses a create with no estimate, and a
copied placeholder would be stored as one. A create needs `task_type`, `priority`
(`p0` to `p4`), `severity` (`s0` to `s4`) and `estimate`.

Kinds and their headings in the **Proposals to the shared standards** plan
(`95b7c398ea52`): `agents-md` `6268f2184107` · `template` `d4d9ff099be4` ·
`new-template` `418ca344bfed` · `docs` `f875da16dd52` · `tooling` `0b94233bc20a`.
Proposals land as `backlog` issues in `colby-ecosystem`. **Check the queue before
filing** (`GET /api/issues?project_key=colby-ecosystem`) so you add to an existing
proposal rather than duplicating it. What makes a proposal worth filing:
**`~/AGENTS-maestro.md`**.

---
