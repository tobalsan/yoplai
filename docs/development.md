# Development

## Commands

```bash
pnpm install
pnpm dev          # gateway + web, dev isolation and port discovery
pnpm dev:gateway  # production-mode gateway/shared/web hot reload
pnpm dev:web      # Vite UI only
pnpm build
pnpm build:web
pnpm typecheck
pnpm lint
```

Dev entrypoints use `NODE_OPTIONS=--conditions=development` so workspace extension/shared imports resolve source without rebuilding dist.

## Dev mode

`pnpm dev`:

- finds free gateway/UI ports when defaults are occupied
- disables messaging transports, scheduler, and heartbeat
- skips Tailscale Serve changes
- shows dev banner/title/badge

Use `pnpm yoplai gateway` after build for production-like local testing with all configured services.

`pnpm init-dev-config` creates fixture-oriented repo-local `.yoplai`; it is for repository development, not beginner self-host deployment. If used, export:

```bash
export YOPLAI_HOME="$PWD/.yoplai"
pnpm init-dev-config
```

Review generated config before running because it may include development fixtures.

## Tests

The suite needs no build: subprocess fixtures run the source through tsx. `pnpm test:e2e:routing` runs the built CLI when `apps/gateway/dist` exists and the source otherwise. Build again after source edits if you want the built path.

CI splits the suite into 8 shards of equal measured duration (`vitest.sequencer.ts`, `vitest.durations.json`). The table holds CI-runner timings; after adding or growing heavy tests, refresh it from Vitest JSON reports, from a CI runner when possible: `pnpm exec vitest run --shard=i/8 --reporter=json --outputFile=shard-i.json`, then `node scripts/update-test-durations.mjs shard-*.json`.

Run scoped suites serially:

```bash
pnpm test:gateway
pnpm test:web
pnpm test:shared
pnpm test:cli
pnpm exec vitest run path/to/exact.test.ts
```

Do not use `pnpm test -- <path>` for one file. Run `pnpm install` when `node_modules` is missing. User-facing changes should follow [end-to-end validation](validation_e2e.md).

Wait for observable subprocess readiness/completion with startup headroom; fake timers do not flush real filesystem I/O.

### Durable web test harness

`apps/gateway/src/test-utils/durable-gateway.ts` starts a real HTTP/WS gateway on
an ephemeral port with a temporary v3 home and a scripted Faux provider.
It enables Durable mode through `PUT /api/me/durable-mode` for each fixture user.
Pass `enableDurableMode: false` to exercise the default. Use
`gateway.setDurableMode(user, enabled)` to change the setting during a test.

Single-user example

```ts
const gateway = await startDurableTestGateway();
try {
  gateway.script("The seedlings are ready.");
  const response = await gateway.send("local", "Check the greenhouse", { clientSendId: "garden-1" });
  expect(response.status).toBe(200);
  expect((await gateway.history("local")).messages).toHaveLength(2);
} finally {
  await gateway.close();
}
```

Multi-user example

```ts
const gateway = await startDurableTestGateway({ multiUser: true });
try {
  gateway.script("The seedlings are ready.");
  const socket = await gateway.send("alice", "Check the greenhouse", { clientSendId: "garden-1" }, "ws");
  await vi.waitFor(() => expect(socket.events).toContainEqual(expect.objectContaining({ type: "done" })));
  expect((await gateway.history("bob")).messages).toEqual([]);
} finally {
  await gateway.close();
}
```

For feed scenarios, script an array of text, thinking, and tool blocks as one
Faux response. Thinking blocks can carry `redacted` and `signature` fixture
fields. Use `fixture` for Durable tools with custom output and
`writePassiveEntry` to seed entry kinds unavailable through HTTP. Pass a
`feedSendComplete` promise to hold the broker's send completion and exercise
snapshot recovery while the gateway processes more changes.

Multi-user mode signs up two fixture accounts through production auth. Use
`subscribe(user)` for a watching tab, a `reviewer` fixture to exercise draft
holding, and `restart()` to reopen the same gateway home in process. For identity
recovery, `failBetweenCommits()` interrupts one send after Main creation and
`mainConversationId(user)` lets the test compare the id across the restart.

#### Durable crash tests

`apps/gateway/src/test-utils/durable-crash-child.ts` starts the same HTTP
gateway under Node with `--import tsx --conditions=development`. The parent
runs it in an isolated `YOPLAI_HOME`, opens a fresh child on the same home
after SIGKILL, and waits for the resumed Faux request log before making any
agent request. The unsafe tool fixture records its side effect and waits past
Durable's progress commit window before signaling readiness.

Run the mid-stream and mid-tool scenarios in
`apps/gateway/src/server/durable-crash.test.ts` and its `-tools` and `-runtime`
siblings (split so a CI shard does not wait on all of them). They verify the resumed model
input, feed and history, live watch snapshot, and metrics route through the
gateway's production auth in single-user and email/password multi-user mode.

### Sandbox shipping gate

Run `pnpm test:sandbox` before changes to the Durable sandbox or container
runner ship. It requires a running Docker daemon, builds the test image, and
checks scoped mounts and handles, binary upload and readback, ordered output
streaming, deadlines and cancellation, and container cleanup and interrupted
`bash` write recovery after killing the gateway. Run it separately from
`pnpm test:gateway`.

Use `pnpm test:cli` to run the gateway CLI tests in `apps/gateway/src/cli`.

## Remote web development

When UI runs on machine A and the gateway runs on machine B:

Machine B `yoplai.json`:

```json
{
  "gateway": { "bind": "lan", "port": 4000 }
}
```

Machine A config used by Vite:

```json
{
  "gateway": { "host": "machine-b-host", "port": 4000 }
}
```

Run only `pnpm dev:web` on machine A. Vite proxies relative `/api` and `/ws` to configured gateway host/port.

Do not run gateway commands on machine A with remote `gateway.host`; local process may try binding remote address and fail `EADDRNOTAVAIL`.

`apiUrl`/`YOPLAI_API_URL` controls HTTP CLI target. `gateway.host`/`gateway.port` control server bind and are reused by Vite proxy; they are not equivalent.

## Repository ownership

```text
apps/gateway/              gateway, CLI, runtime, APIs
apps/web/                  Solid.js UI
container/agent-runner/    Docker sandbox entrypoint
packages/extensions/       optional feature packages
packages/shared/           schemas/types/protocols
docs/                      human and LLM guides
```

Architecture invariants and change-placement rules: [LLM repository map](llms.md).
