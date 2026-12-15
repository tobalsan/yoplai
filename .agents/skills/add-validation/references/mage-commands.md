# Mage commands for validation steps

Canonical commands to use in generated `## E2E Validation` sections. These are
real `package.json` scripts and conventions in this repo. Verify against
`package.json` if anything here looks stale before writing it into a spec.

## Worktree (conditional)

Create only if NOT already inside a worktree. Branch name usually matches the
PRD/slice.

```bash
git -C ~/code/mage worktree add ~/.worktrees/mage/<branch> -b <branch>
cd ~/.worktrees/mage/<branch>
pnpm install
```

If already in a worktree, skip this — `cd` to the existing one and `pnpm install`
if `node_modules` is missing.

## Seed config (conditional)

Seed only if `$CWD/.mage` is absent. This writes `.mage/mage.json` and
`.mage/agents/`.

```bash
pnpm init-dev-config        # = node scripts/create-local-config.js
```

The seed template (`scripts/config-template.json`) ships a minimal config. If
the feature depends on `orchestrator` / `board` / a specific extension being
enabled, the steps must say to add those blocks to `.mage/mage.json` so the
preview matches prod.

Seed PRD-specific canary projects/slices with the dev CLI:

```bash
MAGE_HOME=$(pwd)/.mage pnpm mage:dev project create "<name>" --area Mage
MAGE_HOME=$(pwd)/.mage pnpm mage:dev projects update PRO-XXX --repo ~/code/mage
MAGE_HOME=$(pwd)/.mage pnpm mage:dev slices add --project PRO-XXX --specs "<spec>" "<slice title>"
```

## Unit tests (scoped)

Use the scoped script for the changed package — faster and avoids cross-package
flakiness. Run serially (one command at a time).

```bash
pnpm test:web        # apps/web
pnpm test:gateway    # apps/gateway
pnpm test:shared     # packages/shared
pnpm test:cli        # packages/extensions/projects CLI
```

Single file: `pnpm exec vitest run <path-to-test-file>`. Avoid positional
filters (`pnpm test -- <path>`) — unreliable in this repo.

## Launch preview gateway

```bash
MAGE_HOME=$(pwd)/.mage pnpm dev
```

`pnpm dev` (= `tsx scripts/dev.ts`) auto-picks free ports — gateway 4001+, UI
3001+. Note the chosen ports in the run. Dev mounts the web UI at `/`. Never run
against the prod `~/.mage` home.

## CLI / API drive

- CLI: `MAGE_HOME=$(pwd)/.mage pnpm mage:dev <subcommand>` — e.g.
  `project ...`, `subagents ...`, `scheduler ...`, `send`, `agent list`.
- HTTP/WS: hit `http://127.0.0.1:<gateway_port>/api/...` or `/ws` with
  curl / a WS client. Re-fetch state to assert server-side persistence.

## UI browser drive (web UI AND chat UI)

Drive with **either** (name both in the generated steps — don't leave it generic):

- the `playwright-cli` skill (`~/dotagents/skills/browser-testing/playwright-cli`),
  or
- the claude-in-chrome MCP tools (`mcp__claude-in-chrome__*`).

Two kinds of browser scenario:

- **Web UI** — navigate to a page/modal, click, assert rendered state, capture.
- **Chat UI / agent tool** — open the chat at the running UI port, send a prompt
  that should make the agent use the new tool/behavior, assert the agent invoked
  it and the visible result, capture. This is the primary proof for any PRD that
  changes what an agent can do — an agent tool exists to be called from chat, so
  validating it means watching an agent call it there. Confirm persisted state
  afterward via the CLI / a re-read (e.g. `mage:dev scheduler list`,
  `.mage/agents/<id>/cron/jobs.json`).

Capture numbered screenshots and DOM snapshots into the repo-root `validation/`
directory.

## Artifact location

Repo-root `validation/`. Numbered screenshots (`01-*.png`, `02-*.png`, …) and
DOM snapshots (`*.dom.txt`).
