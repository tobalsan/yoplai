# mage-eval-base

Vendor-neutral base Docker image shared by every Harbor task.

## What it provides

- Node 24 + the `mage` CLI (built from source)
- Python 3 + pytest (via uv)
- Non-root `agent` user (matches `task.toml [agent].user = "agent"`)
- `MAGE_HOME=/eval` with a placeholder `mage.json`
- `/logs/agent/`, `/logs/verifier/`, `/app/out/` preconfigured with correct ownership

## What consuming repos must provide

The base image does **not** include agent config. Blueprint repos must
supply their own `mage.json`, `models.json`, `agents/`, and
`connectors/` into `/eval` — either via `COPY` in the task Dockerfile
or via bind-mount in `docker-compose.yaml`.

## Build

From the monorepo root (context must include `packages/` + `apps/`):

```bash
docker build -t mage-eval-base:local \
  -f examples/harbor/base/mage-eval/Dockerfile .
```

Task images then: `FROM mage-eval-base:local`
