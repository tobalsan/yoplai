# Remote configuration transport

This page describes how the local gateway reaches a linked remote gateway: the relay transport, the trusted dashboard host, the configuration pages, OAuth popups, and the browser link.
Node and jsdom tests do not prove popups, dashboard confinement, or chat frames. Recorded real-browser checks cover standalone dashboard confinement, OAuth popups, and gateway linking; captured chat panels stay outside that browser evidence.

## Known limitations

- In a long chat, when the agent loads late, a newer dashboard panel may not open by itself. Open it by hand from the chat.
- After a page reload, a merged dashboard tab loses the filter that you chose. Choose the filter again.

## Target selection

`/api/relay/gateways/:name` selects one linked gateway before an allowed `/api/...` path.
The name comes from the local link store. The caller cannot supply a gateway URL.
The relay keeps no global target state.

Agent paths, `agent` query fields, and the schedule create field `agentId` also accept `<agentId>@<name>` without the prefix.
An exact local agent ID wins without the prefix.
The relay carries a raw remote agent ID as one HTTP path segment, so the ID must not be empty, `.`, or `..`, and must hold no `/`, `\`, `%`, `?`, `#`, or control character. Other characters, including `@`, work. The relay lists no remote agent with another ID and treats no suffix on such an ID as a gateway. The rule lives in `packages/shared/src/agent-id-wire.ts`.
An explicit prefix accepts a raw remote agent ID, even when a local agent has that raw ID.
The prefix rejects a suffixed agent that selects another gateway or matches an exact local ID.
Object IDs, raw agent IDs in access routes, team IDs, server names, and arbitrary body strings stay unchanged.
Object requests need the prefix on every request, including later actions and refreshes.

## Allowed configuration routes

Every path below starts with `/api`. Use the prefix for a path without an agent selector.
The table adds no general administrative proxy.
Existing chat and media routes keep their contracts.

| Method | Path after `/api` | Agent selector |
| --- | --- | --- |
| GET | `/agents` | Gateway prefix |
| GET | `/agents/:id` and `/agents/:id/{extensions,connections,webhooks,dashboards,avatar}` | Path `id` |
| PATCH | `/agents/:id/{extensions,webhooks}/:name` | Path `id` |
| POST | `/agents/:id/webhooks` | Path `id` |
| DELETE | `/agents/:id/webhooks/:name` (no body) | Path `id` |
| POST | `/agents/:id/webhooks/:name/rotate` (no body) | Path `id` |
| DELETE | `/agents/:id/extensions/:name/credentials` | Path `id` |
| DELETE | `/agents/:id/connections/:kind/:integration` | Path `id` |
| GET | `/oauth/:provider/status` | Query `agent` |
| POST | `/oauth/:provider/disconnect` | Query `agent` |
| GET, POST | `/mcp/servers` and `/mcp/servers/config` | Query `agent` |
| GET | `/mcp/servers/personal-status` | Query `agent` |
| POST | `/mcp/servers/{remove,shared,label,icon/refresh}` | Query `agent` |
| GET | `/mcp/oauth/status` | Query `agent` |
| POST | `/mcp/oauth/disconnect` | Query `agent` |
| GET | `/schedules` | Query `agent` |
| POST | `/schedules` | Body `agentId` |
| PATCH, DELETE | `/schedules/:agentId/:jobId` | Path `agentId` |
| POST | `/schedules/:agentId/:jobId/run` | Path `agentId` |
| GET | `/schedules/:agentId/:jobId/runs` and `/schedules/:agentId/:jobId/runs/:runId/trace` | Path `agentId` |
| GET | `/mcp/catalog`, `/schedule-alerts`, `/dashboards`, `/dashboards/recipients` | Gateway prefix |
| PUT, DELETE | `/dashboards/:id/pin` | Gateway prefix |
| PATCH | `/dashboards/:id/sharing` | Gateway prefix |
| POST | `/dashboards/:id/claim` | Gateway prefix |
| DELETE | `/dashboards/:id` | Gateway prefix |
| GET, POST, PUT, PATCH, DELETE | [Room routes](#rooms-on-linked-gateways) | Gateway prefix |
| GET | `/teams`, `/admin/forks` | Gateway prefix |
| PUT | `/admin/forks/:poolId/teams` | Gateway prefix |
| PATCH | `/admin/forks/:poolId/visibility` | Gateway prefix |
| DELETE | `/admin/teams/:teamId/agents/:poolId` | Gateway prefix |
| GET | `/top-extensions`, `/capabilities` | Gateway prefix |
| GET | `/runtimes/status` | Gateway prefix. Server CLIs of a linked gateway (`?refresh=1` is forwarded). A multi-user remote answers only its superadmin while CLI runtimes are on, else 404. A single-user remote has no sign-in, so the keyless link gets its status. |
| GET, PUT | `/admin/top-extensions` | Gateway prefix. The PUT body is JSON inside the 1 MiB bound. |
| POST | `/mcp/catalog`, `/mcp/catalog/update?server=...` | Gateway prefix. JSON body inside the 1 MiB bound. |
| POST | `/mcp/catalog/remove?server=...`, `/mcp/catalog/icon/refresh?server=...` | Gateway prefix. No body. |
| GET | `/skills`, `/skills/recipients`, `/skills/import-token`, `/skills/:id`, `/skills/:id/default`, `/skills/:id/versions`, `/admin/skills` | Gateway prefix. The ID is opaque. |
| POST | `/skills`, `PUT /skills/:id/content` | Gateway prefix. Multipart, with the whole envelope inside 25 MiB. |
| GET | `/agent-management/{permissions,models}` | Gateway prefix. Uses the selected gateway's policy and credentials. |
| POST | `/agent-management/agents` | Gateway prefix. JSON or multipart with an image. |
| GET, PATCH | `/agents/:id/settings` | Agent path. Write uses JSON or multipart with an image. |
| PUT | `/agents/:id/settings/{agent-skills,user-skills}` | Agent path. Turns skills on or off for that agent. |
| PUT, DELETE | `/agents/:id/settings/avatar` | Agent path. Saves an image or restores a default face. |
| PUT | `/skills/:id/{shares,system,owner,admin}` | Gateway prefix. JSON inside the 1 MiB bound. |
| GET, PUT, POST, DELETE | `/skill-ids/:wireId` and its actions (see "Skill ID alias") | Gateway prefix. The same body rules as the legacy route. |
| POST, DELETE | `/skills/import-token`, `/skills/import-token/:tokenId`, `/skills/:id/default`, `/skills/:id/versions/:versionId/restore`, `DELETE /skills/:id` | Gateway prefix. No body. |

The relay uses only the linked bearer. The remote gateway checks agent access and permissions.
The relay removes caller cookies, authorization, Origin, Host, forwarded headers, and `x-mage-*` identity headers.
The relay refuses encoded separators, traversal, double encoding, and unsafe paths before a remote fetch.
Remote fetches use manual redirects and a 30-second deadline for response headers.
Streams can continue after that deadline.
An ordinary redirect stays inside the selected gateway and the allowed GET routes, or the relay returns `unsafe_remote_redirect`.
The relay returns `gateway_offline` with status 502 when the remote fetch fails.

## Rooms on linked gateways

The [Rooms API](api.md#rooms) is available under
`/api/relay/gateways/:name/api/rooms`. Use the room ID from the list, create,
or detail response for later HTTP calls and `subscribeRoomFeed`. Each remote
room ID is `<roomId>@<name>`. Registered agent IDs in details, runs, queued
mentions and feed items use `<agentId>@<name>`. Text mentions in room messages
use the raw agent ID. The relay removes the gateway suffix from room and agent
path parameters and from the `agentId` and `agentIds` request fields.

The remote gateway evaluates every request and subscription with the linked
bearer's room access. Live frames and `feed_end` carry the qualified room ID.
Switching between a local and linked room replaces the previous watch.

The [room thread](api.md#room-threads) routes are available under the same prefix.
Thread and message IDs are opaque and stay unchanged. The relay removes the gateway
suffix from the agent ID in `threads/:threadId/agents/:agentId` and in
`threads/:threadId/messages/:messageId/mentions/:agentId`. Add `threadId` to
`subscribeRoomFeed` to watch a linked thread. Its frames carry the qualified `roomId` and
the `threadId`. The relay drops a frame that names another room, another thread of the
same room, or no thread when a thread is watched (and the reverse), so switching feeds
never lets an old frame update or end the new one.
Thread descriptions qualify the agent `id` in `workingAgents` and in `participants` entries
of kind `agent`. A `user` participant keeps the remote account ID.

Use JSON for room writes that take a body. The stop routes and thread creation accept an
empty request. Stop also accepts JSON with `runId`, and thread creation accepts `messageId`. Pins and deletes use empty requests.
Room uploads use multipart with a 25 MiB file limit and 64 KiB of envelope
space. Room downloads preserve attachment bytes and MIME type, including JSON.

### Borrow agents for a room

Set `"rooms": { "lendAgents": true }` in `mage.json` on each gateway
whose agents you want to offer. The setting defaults to off. The room owner
can pick eligible Pi agents available to their linked account when creating a
room or adding agents. The same device link supports borrowing in either
direction. Both endpoints advertise the optional `rooms` capability in the
device socket handshake.

The room's host keeps the shared log, instructions, notes, and files. Borrowed
agents run on their own gateways and use the shared room tools. The picker
shows the agent's gateway and room messages address the agent by its short
mention, such as `@scout`. A relay request removes the room gateway's outer
suffix while retaining the borrowed agent's suffix on the member ID.

Each lent agent advertises its `id` and `name`, plus an optional `description`
(its role, else its description) and `avatar`. An emoji or `http(s)` avatar is
sent as is. A stored png, jpg, gif, svg or webp avatar inside the agent's
workspace (real-path contained, up to 4 MiB) is not sent as bytes: the agent
advertises an opaque `avatarVersion` (file time, inode and size) instead. The
borrowing gateway lists such an agent with a gateway-relative `avatar` URL:
`/api/rooms/borrowable-avatar?agent=<id>@<name>&v=<version>` in the picker and
`/api/rooms/<roomId>/agent-avatar?agent=<id>@<name>&v=<version>` in room
detail. The browser loads the image only when it shows it. The borrowing
gateway asks the lender for the file with a `room_avatar` request over the
link and serves it under its own origin with `Cache-Control: private,
max-age=3600`. A changed file gets a new version after the link reconnects.
The agent is in the query, not the path, because the relay strips a path
suffix that equals its target name. Any other avatar, an offline lender, a
missing file or a file over 4 MiB answers 404 and the browser shows the
default image. An older gateway that sends an inline `data:` avatar or only
`id` and `name` keeps working.

An agent disappears from the room while its gateway is disconnected. After
reconnecting, it reads the missing messages as context, or as steering if its
run is still active. Messages sent during the outage don't trigger new runs
for that agent. `room_file_attach` streams supported files up to 25 MB over the device link.
Other room file tool requests have a 9 MiB serialized size limit.

Agents from linked gateways also run in [room threads](api.md#room-threads), like local
agents. The room's host keeps the thread and replicates its rows to the agent's gateway,
which runs the thread there. The answer lands in the thread, and stop, cancel, the live run
and the run detail reach the agent's gateway. Thread messages sent during an outage arrive
as context after the link returns, in order, and start no run. Upgrade both gateways
together: there is no version negotiation for the thread frames.

## Remote requester context

`GET /api/relay/gateways/:name/api/capabilities` supplies safe requester context. No other remote endpoint is needed.

| Field | Meaning for the selected remote |
| --- | --- |
| `multiUser` | The remote uses account authentication. This is not the local authentication mode. |
| `user.id` | The remote identity of the linked bearer owner. Use it for personal item filters. |
| `user.name`, `user.email` | Public profile values of that remote requester. |
| `user.role` | The remote role or role array. Missing data grants no administrative rights. |
| `extensions` | Extension IDs that the remote loads. |
| `enableCronMonitoring` | The remote permits schedule monitoring views. |
| `agents` | Raw remote agent IDs visible to this requester. |

Single-user remotes omit `user`. Personal connections can require a remote account.
A failed context read is an unknown state, not local administrator access.
The page must also use remote `canConfigureTeam`, `canEditLabels`, `editable`, team `canManage`, and dashboard ownership fields.
A role alone does not grant agent management rights.
The remote remains the authority when a request returns 401 or 403.

Agent catalog rows use suffixed `id`, `gateway`, and avatar paths.
Known response fields named `agentId` use the gateway suffix, including dashboard result containers.
Access routes take raw remote agent IDs, and access records keep their compatibility fields. Capability `agents` also lists raw remote IDs.
The page retains the selected gateway separately from each object.
It never replaces global local capabilities or the local session.

## OAuth start contract

The page sends `POST /api/relay/oauth/start` with JSON:

```json
{
  "gateway": "east",
  "agentId": "assistant@east",
  "kind": "core",
  "provider": "google",
  "scope": "personal",
  "scopes": ["email"]
}
```

For MCP, use `kind: "mcp"` and `server` instead of `provider` and `scopes`.
The scope must be `personal` or `team`.
The request must carry an Origin from the configured trusted browser origins.
The request must use `Content-Type: application/json`.
The strict Origin check and JSON-only POST protect this local start from cross-site requests.
The endpoint accepts no return URL or requester identity.
Direct remote authorize navigation through the relay returns `use_oauth_start` with status 405.

Success returns `{ authorizationUrl: string }` with `Cache-Control: no-store`.
The local server does not fetch the provider URL.
The URL must use HTTP or HTTPS without userinfo, a fragment, or credential query fields.
Remote login redirects and unsafe URLs return a local error.
Remote permission denials retain status 401, 403, or 404.
Other unexpected responses return status 502.

The remote stores OAuth state and tokens.
The provider returns to the remote callback URL.
The remote callback consumes its stored state without a browser session and renders its result page.
The relay omits remote `returnTo`.
The remote must use the correct callback base and provider registration.

## Core start result

The relay checks the provider name as one safe path segment.
It does not require that provider in the local extension registry.
The selected remote checks its own provider and permissions.
An unknown remote core provider returns status 404 with `unknown_remote_provider`.

For core OAuth, the relay sends `Accept: application/json` to the remote authorize route.
The remote must support this response contract:

```json
{
  "kind": "oauth_authorization",
  "provider": "google",
  "authorizationUrl": "https://provider.example.test/authorize?state=example"
}
```

The core handler returns status 200 with `Content-Type: application/json` and `Cache-Control: no-store`.
It returns this body only after it starts state for the checked provider, agent, scope, and requester.
The relay checks the result kind, provider, and URL before it returns the URL to the page.
It rejects all core redirects, including unrelated external login redirects.
It also rejects the old core redirect response instead of using an unsafe fallback.
Update the remote gateway before a core OAuth start through this relay.

Ordinary browser requests keep the scope page and provider redirect.
A JSON start requires an explicit scope and returns `missing_scope` without it.
The callback, one-use state, token store, and browser return path keep their existing behavior.
The shared schema is `OAuthAuthorizationStartSchema`.
Dynamic MCP discovery keeps its separate redirect contract and does not use the static core result.
The external MCP extension remains unchanged.

## Body and redirect limits

Configuration selection runs before the local extension gate only for the allowed remote routes.
Local requests still pass through that gate.
The relay still refuses untrusted clients and local multi-user mode.
Schedule selection reads one body stream with a one-MiB limit.
The relay rebuilds valid local requests before the local handler reads them.
Oversized bodies return status 413 with `configuration_body_too_large` without a cancellation wait.
Malformed JSON and failed reads return bounded errors before any mutation.
The Node adapter of Hono replaces the global `Response` class when the server starts.
The relay checks results with `isResponse`, not `instanceof Response`, so these errors reach the client.

Media and merged agent lists follow at most five same-origin redirects.
Uploads accept only 307 or 308 and reuse their buffered form and file bytes.
Downloads accept 301, 302, 303, 307, or 308 within the UUID download routes.
Agent lists accept those GET redirects only within the same list route, with an optional trailing slash.
Each redirect must stay within the configured gateway base path.
Missing Location, unsafe paths, other origins, userinfo, fragments, loops, and excessive hops fail before another fetch.
Failed media redirects return status 502 with `unsafe_remote_redirect`.
Failed list redirects omit that remote list and keep the local list.
The relay never uses unrestricted Fetch redirects.

## OAuth page contract

The pages follow this contract. See [OAuth popups](#oauth-popups) for the implementation.

1. Open a blank popup during the click event, before the asynchronous start request.
2. Request the start URL through the local endpoint with the selected gateway and explicit scope.
3. Navigate that popup to the returned `authorizationUrl` without changing the configuration route.
4. Poll remote status through the relay for the same agent, provider or server, and scope.
5. Close the popup and refresh the remote configuration after the status confirms success.

The page must detect a blocked popup before it starts a grant.
It must show start failures, poll failures, denied scopes, popup closure, and a finite timeout.
Popup closure is not proof of success. Existing connected status alone is not proof of a successful reconnect.
A reconnect needs a fresh status comparison, such as connection time, when the remote response supplies it.
The page must not claim a reconnect result that status cannot prove.
It must not trust a message from an arbitrary popup origin.

MCP add can start OAuth itself.
Remote `POST /mcp/servers` therefore uses the same Origin and JSON checks as the start endpoint.
The relay removes body `returnTo` and checks any returned `authorizationUrl`.
The page must open the popup before add, then use that returned URL directly.
It must not call the start endpoint for the same add result.
Without an authorization URL, the page closes the blank popup and refreshes the server list.
After an add error, the page must read the remote list before retrying.
The remote add can succeed before the relay rejects its response.

## Configuration pages

The pages in `apps/web` use the routes above. They add no new transport route.

### Gateway context

- The route of an agent page holds the qualified agent ID (`<agentId>@<name>`). The page resolves the gateway once from the merged local agent list (`lib/agent-target.ts`).
  A name without `@` is local and needs no list. A name with `@` is remote only when the list names a `gateway` for that exact ID. The ID suffix alone never selects a gateway.
  When the list fails or does not hold the ID, the page shows "This agent is unavailable" with Retry and makes no configuration call. It never falls back to a local call.
- Every API function takes an optional `gateway` argument (`api/gateway.ts`). With a name, the URL is `/api/relay/gateways/<name>` plus the normal path. The qualified agent ID stays in the path or query, and the relay checks that it belongs to that gateway.
  Object IDs (job, run, dashboard, team, MCP server) stay unchanged. Caches and resource keys include the gateway, so equal IDs on two gateways never share data.
  Pages read route params with `decodeRouteParam`, because the router keeps the raw path segment.
- `lib/requester.ts` gives the requester of the gateway. A local page uses the local session and capabilities. A remote page reads `GET .../api/capabilities` of its gateway: the remote user ID, role, `multiUser`, `enableCronMonitoring`, and extension flags.
  A failed read is "unknown" and grants no rights. Pages also use remote `canConfigureTeam`, `canEditLabels`, `editable`, and dashboard ownership fields.
- Navigation keeps the context in the qualified agent ID: extension cards, MCP cards, schedule and run links, Back links, and the settings link of a chat. A remote catalog names the raw remote agent in `configRoutePath`, and `connectPath` of a schedule alert.
  The page moves those paths to the qualified agent (`qualifyAgentRoute`), or falls back to the details or Edit page.
- Global pages need an explicit gateway. `/dashboards?gateway=<name>` selects one linked gateway. The selector lists the gateways of the loaded agents and the one in the address. The local list is the default. A gateway change drops dialogs, pins in flight, and late answers of the old gateway.
  A remote dashboard row opens `/remote-dashboards/<name>/<id>`, and Chat opens `/chat/<agentId>@<name>?dashboard=<id>` (with `session` when the row has one). The remote `link` and `chatHref` values are never local targets.
- The Edit page of a remote agent reads Top flags from its gateway (`GET .../api/top-extensions`), teams and agent access records from its gateway, and saves team and visibility changes there using the raw agent ID.
  Pool avatar paths load through the relay prefix. The local Top flags and the local session never apply to a remote agent.
- The webhook config route (`/agents/:agentId/extensions/webhooks`) is always mounted. It checks the extension on the gateway of the agent, and opens the generic details page when that gateway does not load it.
- Schedule alerts are kept per gateway (`lib/schedule-alerts.ts`). A chat with a remote agent also loads the alerts of that gateway.

### Identity of a page

- A page binds its catalog, forms, dialogs, and actions to one identity: the gateway, the agent, and where it applies the extension or server. A change of identity mounts the forms again and clears drafts, pending actions, and dialogs. The extension page keys its form by gateway, agent, and extension. Its catalog key stays agent-wide.
- Each mutation captures the identity and a visit generation before it starts. A visit ends when the identity changes, also when the page returns to the same target, and when the page closes. A result, an error, a refresh, a form change, or a navigation of an older visit changes nothing. This covers extension toggles and credential forms, MCP controls and forms, schedule actions, connection actions, alert resume, dashboard delete and share, webhook changes, and core sign-in disconnect.
- Each MCP add attempt has its own record. It ends on Cancel, on a newer attempt, on a new target, and when the page closes. A late answer of an ended attempt changes no dialog or toast. The page reads the list of the same target again. A cancelled submitted add stays uncertain, because a cancelled fetch or popup does not prove that the server stopped. The dialog then reads the list of its target before another add.
- A lookup that failed leaves no catalog, no mutation control, and no request. No handler falls back to a local call.
- After an uncertain MCP add error (the remote can add before its answer fails), the add dialog reads the list of the same target and stays busy until that read settles. When the read fails, the dialog shows an unknown state with a "Read list" button, and another add stays off until a read works. A successful add frees the dialog, also for a local agent with no redirect.

### OAuth popups

Local agents keep the redirect flow, except the OAuth app step of **Add custom extension** (a server without dynamic client registration), which uses the same popup flow on local gateways so the dialog keeps what the user typed. A remote agent uses `lib/oauth-popup-flow.ts`:

1. The click opens a blank popup (`window.open("", "mage-oauth-<n>")`) before any asynchronous work. A blocked popup shows a message and starts no grant.
2. The flow reads the status through the relay (the baseline), then starts the grant with `POST /api/relay/oauth/start` (`api/oauth.ts` `startRemoteOAuth`). The request holds the gateway, the qualified agent, the kind, the provider or server, the explicit scope, and the provider scopes. It holds no return path.
   A custom MCP add (`POST /mcp/servers`) opens the popup first and uses the `authorizationUrl` of the add result. It does not start a second grant. Without an URL it closes the popup and refreshes the list. After an add error it reads the remote list again.
3. The popup navigates to the returned web address. The whole flow has one budget of 5 minutes that starts at the click. The baseline read, the start request, each pause, and each poll share it, and each wait ends at the remaining time. The flow polls the remote status every 2 seconds. The baseline read and the start request each have a 30 second limit inside that budget (the add has 50 seconds). An answer that arrives after the budget ends never reports success.
4. The flow trusts no `postMessage`. It decides only from fresh status of the same gateway, agent, provider or server, and scope. A new connection needs a state change, or a new `connectedAt` for core status. MCP status has no connection time, so a connected server cannot prove a reconnect and the flow reports "unconfirmed" instead of success.
5. Success closes the popup and refreshes the status. Blocked, closed, cancelled, failed, denied, unconfirmed, and timed-out flows show a visible message. A newer flow, a changed agent, gateway, provider, or scope, a Cancel click, or the end of the page ends the old flow and closes its popup. A late status of an old flow changes nothing.

### Global controls

- `GET /api/relay/gateways` returns `{ gateways: [{ name }] }` with `Cache-Control: no-store`. It lists every configured link, also a link with no visible agent and a gateway that is offline. It returns no URL, token, or other store field.
  It answers only a trusted request (no Origin, or a loopback Origin, and no external forwarded client). Other methods get 405. A disabled relay answers `403 relay_unavailable`, not an empty list. Local multi-user mode keeps the relay off and gets the same refusal.
- The global pages choose a gateway with `?gateway=<name>` (`lib/gateway-choice.ts`, `components/GatewaySelect.tsx`). Local is the default. A name that the configured list does not hold, and a list that cannot be read, show an error and make no call. They never mean Local.
- `/settings/admin/extensions` (Top and system flags) and `/settings/admin/mcp-servers` (shared catalog) use the remote requester. A remote multi-user gateway allows only its superadmin, and the page keeps its controls off for another role and for an unknown requester. A single-user remote treats the linked request as its local operator. The Settings sidebar lists the Administration pages allowed by the selected gateway's role and capabilities.
  Catalog removal on a gateway removes the server for every agent of that gateway, and the confirmation says so.
- The JSON writes (`PUT /admin/top-extensions`, `POST /mcp/catalog`, `POST /mcp/catalog/update`) need a trusted Origin and a JSON content type, and the relay reads the body inside 1 MiB before it forwards it. The catalog remove and icon refresh writes have no body.
- Each page binds its data, forms, dialogs, and writes to the gateway, the visit, and the attempt. A write whose answer is uncertain (an error, a timeout, a cancel) makes the page read the list of the same gateway again before another change. A failed read keeps an explicit unknown state with a "Read list" button.
- Both icon refresh calls share one finite client deadline (`ICON_REFRESH_TIMEOUT_MS`, 35 seconds). The relay answers within its own 30 second header deadline, so a relay refusal arrives first. A timeout is an uncertain outcome, not proof that the remote made no change.
- Schedule alerts load for every configured gateway, whatever its agents or health, and not only for the open chat. A failed read keeps the last known alerts and is recorded as a failed read. A denied scope clears its alerts, and a link that leaves the list drops its alerts. The dot of an agent reads only the alerts of its own gateway and compares the qualified agent ID. The dot of the navigation shows an alert of Local or of any configured gateway.
- Skills and Slack pairing management follow below.

### Skills

- The relay allows exactly the skill routes in the route table. Each method and path is exact, and the remote keeps its own role, owner, and share policy. A skill ID is opaque and belongs to the gateway that the request names. The relay and the pages never read an agent ID inside a skill ID (`agent:<agentId>:<path>`) and never use it to select a gateway.
- `POST /api/skills/import` is not allowed through the relay, whatever the method. Its bearer is an import token that the remote makes for the account, and it is never the linked gateway bearer. The page never calls it.
- Skill creation and content replacement use a bounded multipart branch. The relay needs a trusted Origin and a `multipart/form-data` content type with one boundary. It counts the whole envelope, boundary lines and headers included, against exactly `25 * 1024 * 1024` bytes while it reads. A declared length over the limit gets 413 before the body is read. A chunked body that passes the limit gets 413 at the limit. A length header that is not a number, a length that differs from the bytes received, a body that does not open and close with its boundary, a body that the multipart parser rejects (for example a malformed part header), a failed read, and an abort all end before the remote sees a byte. The relay only validates with the parser. It never rebuilds the body. The relay forwards the exact bytes with the original content type, so the boundary of the header and the body stay equal. The JSON skill writes keep the 1 MiB bound, and the bodyless writes refuse a body.
- A new import token is a secret. The relay answers it with `Cache-Control: no-store`. The page keeps it only in the open dialog, and not in a cache, storage, or log.
- The import prompt holds the root import address that the remote builds from `server.baseUrl`, then `web.baseUrl`, then localhost. A path in the base address is dropped, so the remote must serve `/api/skills/import` at the root of its origin. The page never replaces that address with the local relay or a browser address. The address rules are in "Skill ID alias" below. A refused address hides the token. Revoke that token in the list.
- `/skills`, `/skills/:id`, and `/settings/admin/skills` choose a gateway with `?gateway=<name>`. Links keep it. The remote requester decides the Share control and the administration page, and a remote multi-user gateway allows administration only for its superadmin. A skill page mounts again for each gateway and skill, and a dialog, a draft, or a write of an older visit changes nothing. After a failed write the page reads the same gateway again before another write. The restore, import token, share, and delete dialogs follow the same rule. Each keeps its write controls off until the read works, and a failed read leaves a Retry or Read shares button. The share dialog replaces its draft with the shares that the read returns.
- A skill ID that holds a slash, a percent sign, or other text that the generic path guard bans (for example a nested agent skill, `agent:hr:category/folder-name`) uses the skill ID alias below. The generic separator guard does not change.
- The chat shortcut "Create skill" starts a local agent, so the page hides it for a linked gateway.

### Skill ID alias

- Every remote object helper of the web app uses `/api/skill-ids/:wireId` on a linked gateway. The local gateway and the legacy `/api/skills/:id` routes stay as they were. Browser links, stored IDs, and returned IDs stay canonical. A page link is `/skills/<encodeURIComponent(id)>?gateway=<name>`.
- `wireId` is `v1_` and the canonical unpadded base64url of the complete UTF-8 skill ID. The codec is `packages/shared/src/skill-id-wire.ts` (`@mage/shared/skill-id-wire`). It rejects padding, percent escapes, other versions, malformed UTF-8, an empty ID, and any form that is not the canonical encoding. It keeps case, Unicode (also a leading or embedded U+FEFF), slash, percent, colon, and `@` exactly. It never decodes an ID again, and it never reads a gateway from an ID.
- The alias routes are `GET` and `DELETE /skill-ids/:wireId`, `PUT /skill-ids/:wireId/content` (multipart), `PUT /skill-ids/:wireId/{shares,system,owner,admin}` (JSON), `GET` and `POST /skill-ids/:wireId/default`, `GET /skill-ids/:wireId/versions`, and `POST /skill-ids/:wireId/versions/:versionId/restore`. Version IDs are not skill IDs and keep their wire form. The alias has no collection route, no import route, no import-token route, and no other action.
- The relay checks the wire ID before it reads a body or forwards. A bad ID gives 400 `invalid_skill_id`. The relay body rules of the legacy routes (Origin, 1 MiB JSON, 25 MiB multipart envelope, bodyless writes) apply to the alias. The generic separator guard and the upstream origin checks do not change.
- The remote checks the raw wire segment of the request path before any URL decoding, so a percent escape in the prefix or the payload gives 400 `invalid_skill_id`. The legacy `:id` route keeps its own decoding.
- On the remote, the same handlers and owner policies serve both route families. One accessor reads the ID, and the decoded ID is only a store key and a policy input. It never becomes a path, a URL, or a gateway name. A skill ID `import` names an object and never the import handler. An import token is refused on the alias like on every other route.
- Peer upgrade: the local relay and the remote gateway both need this version. A peer without the alias answers an unknown route with no JSON error, and an older local relay refuses the route. The page then shows "This gateway or the remote gateway is too old for this skill action. Upgrade both gateways together, then try again." The page never sends the same write through a legacy route, never selects Local, and never uses a failed write as a capability probe. There is no capability protocol. Update the remote first, then the local gateway. Do not restart a live peer during an update window without approval.
- The remote import prompt needs a complete HTTPS address with the exact path `/api/skills/import`, with no credentials, query, or fragment. The page refuses loopback and unspecified destinations, `localhost`, and plain HTTP. A private address, an internal name, and a tailnet name stay allowed, because a configured private origin can serve a client that has access to it. The page does no DNS lookup and no endpoint probe, never rewrites the address, and never sends the token with the linked bearer. A hostname check does not prove that the importing client reaches the address, so the dialog states: "The importing client must reach this HTTPS address. Expose /api/skills/import at the origin root." The local dialog keeps its HTTP exemption.

### Slack pairing management

- The relay allows exactly two Slack routes: `GET /api/slack/pairings` and `DELETE /api/slack/pairings/:workspaceId/:slackUserId` (bodyless). Both identifiers stay opaque and unchanged, and an identifier with an encoded separator is refused by the generic path guard. Token redemption (`/api/slack/pair/:token`) and credential connection (`/api/slack/connect/:token`) have no relay route.
- The outer multi-user middleware sets a verified-bearer marker only after `verifyBearer` accepted the bearer. The marker lives in the Hono context and in the in-process bindings of the inner API (`multiUserBearerVerified`). A header, a session string, a role, or an invalid bearer never sets it. An invalid bearer is refused with 401 and never falls through to a cookie session. The impersonation write guard stays in front of the handler.
- The pairing handler has two branches. A request with the verified marker uses the identity that the middleware bound, and it needs no cookie and no Origin. Every other request keeps the cookie session and its same-origin or configured-base Origin check for a delete. Both branches check a fresh eligible account (not banned, approved or staff) and filter by the owner ID, so one account cannot list or remove the pairings of another.
- A gateway that has no multi-user identity answers `409 {"error":"multi_user_required"}`. A remote single-user gateway therefore fails explicitly. The local relay stays off in local multi-user mode, and the relay does not forward a cookie, invent an Origin, or change its generic headers.
- Settings → Pairings (`/settings/pairings`) on a single-user computer shows one group per linked gateway for the account identified by the linked bearer, whatever your role there. The page binds each list, error, and unpair attempt to its linked gateway. A failed remote unpair reads the same gateway again, and the controls stay off until the read works. Direct multi-user access shows one list for the signed-in account.

### OAuth callbacks and the authentication gate

- A multi-user gateway lets exactly `GET /api/mcp/oauth/callback` through its outer authentication gate, because the provider sends the browser to that path with no session. Any other method on that path, a suffix, a trailing slash, a different case, and an encoded alias (for example `%63allback`) need credentials. The other MCP routes need credentials too, except `GET /api/mcp/oauth/client-metadata.json` and the CORS preflight, which the CORS handler answers before authentication.
- A core provider callback passes the same gate by one exact rule: `GET /api/oauth/<provider>/callback`, where the raw path segment is the ID of a provider that the registry holds. A provider that the registry does not hold, a suffix, a trailing slash, a different case, an encoded alias or segment (for example `%66ixture`, `%63allback`, or `%2e`), and every other method need credentials. The authorize, status, and disconnect routes and every other protected route need credentials.
- Both exceptions check the original request target, up to the query, from the Node adapter binding (`incoming.url`), with no normalization and no decoding. The decoded path of Hono and the normalized URL of the adapter do not count, because they remove `%2e` segments. A request with no such binding, or with a target that is not in origin form, never gets an exception. An encoded dot segment, a double slash, and a backslash need credentials.
- The one-use state of the authenticated start carries the owner, scope, agent, provider or server, redirect URI, scopes, and PKCE verifier. A core state expires after ten minutes. A callback takes only `code`, `state`, and `error`, takes no owner from the callback request, and keeps the start-time policy. The relay has no callback route.

### Bespoke extension pages and owner mode

- An agent page for a bespoke extension (for example Webhooks) opens only where the gateway of the agent loads the extension. The route wrapper and the generic details page use the same remote availability test. Where the module is not available, the page shows that state with no link to the same closed route. Where the capabilities cannot be read, the page shows a Retry button that reads them again. The page never enables a remote module and never uses the local capabilities as remote authority.
- Mine on a scheduled job of a linked gateway needs the confirmed user ID of that gateway. The page disables Mine without it, and the handler checks the same rule. A refused request returns `403 {"error":"owner_requires_user","message":"Owner credentials need a signed-in user."}`. A job that does not exist returns 404, and a job that exists and belongs to another user returns 403. An unexpected failure returns 500 with no caught text.

### Limits

- `ConnectToolsPrompt` and the "Connect tools" button need local multi-user mode, and the relay is off there. They stay local.
- The user and quota admin pages act on the local gateway only. The extension, MCP catalog, and skills pages follow the chosen gateway.
- A job ID or server name that decodes to `%`, `/`, or `\` is refused by the relay path check.
- Real popups, provider redirects, the external MCP extension, and the browser behavior of the relay need a real-browser check. The external MCP source stays unchanged.

## Browser link

`mage connect <url>` and the page `/settings/linked-gateways` link a remote gateway with a browser sign-in. The user copies no key. The remote gateway side is in [the multi-user README](../packages/extensions/multi-user/README.md#gateway-link-remote-side). This section is the local gateway side.

### Flow

1. The user starts a link on the page or with the CLI. The local gateway checks the address, asks the remote for `GET /api/capabilities`, and posts a request to `POST /api/auth/gateway-link/requests` with the S256 challenge, a random `state`, the callback address, and the device label (the host name of this computer).
2. The local gateway gives the user the consent address `<remote>/gateway-link?request=<id>`. The local gateway builds it from the checked origin and the request ID. It never trusts an address from the remote.
3. The user signs in on the remote gateway and approves. The remote gateway sends the browser to `http://127.0.0.1:<gateway port>/api/relay/link/callback#code=<code>&state=<state>`.
4. The fixed callback page removes the fragment with `history.replaceState` before any request. Then it posts `{ code, state }` (or `{ error: "access_denied", state }`) to `POST /api/relay/link/complete`.
5. The local gateway exchanges the code and the verifier at `POST /api/auth/gateway-link/token`, stores the key in `remote-gateways.json` (mode 0600), and ends the attempt as `linked`.

The verifier and the key never reach the browser. A remote with `multiUser: false` (a valid capability answer) links at once with no page, no key, and no token, after `GET /api/agents` returns a list. A timeout, a redirect, a malformed answer, a 401, or a 403 never counts as a single-user remote. A multi-user remote with no `gatewayLink` capability needs `--token`.

### Address rule

All programmatic requests of the flow use HTTPS. The one exception is plain HTTP to the literal hosts `127.0.0.1` and `[::1]`, which tests use. `localhost` and a name that resolves to loopback get no exception. The input is an origin with an optional trailing slash. Credentials, other paths, queries, fragments, and alternative number forms (integer, hexadecimal, shortened) are refused. A host that the URL parser would change into another dotted address, such as `127.0x0.0.1`, is refused too. No request in the flow follows a redirect. New links made with `--token` follow the same rule. Saved links change in no way.

### Callback reachability

The callback host is the literal `127.0.0.1`. The gateway records the address that its listener really bound (`setGatewayListener` in `relay/state.ts`). `getLinkCallbackPort()` returns a port only while the relay is on and that address is `127.0.0.1`. A gateway bound to `127.0.0.2` or `::1` cannot receive the callback, so `/api/capabilities` reports `relayLink: { available: false }` (a gateway with the relay off reports no `relayLink`), the sidebar shows no Link entry, and `POST /api/relay/link/start` answers `409 link_callback_unavailable` before any request to the remote. Saved links keep working through the existing relay. The listener is never widened, and the browser cannot choose the callback host.

### Routes

All routes live in `relay/link-routes.ts`. `packages/shared/src/secret-paths.ts` owns every spelling of `/api/relay/link` (encoded, mixed case), so a path that no route owns answers 404 and never falls through. The global CORS middleware skips this namespace, and the routes answer CORS for a configured UI origin only.

| Route | Purpose |
|---|---|
| `POST /api/relay/link/start` | Body `{ remote, name? }`. Answers `201 { attemptId, controlToken, expiresAt, consentUrl, recoveryNote? }`, or `200 { status: "linked", name }` for a remote with no sign-in. |
| `GET /api/relay/link/status/:attemptId` | Header `x-link-control: <controlToken>`. Answers the safe state of the attempt. |
| `POST /api/relay/link/cancel` | Body `{ attemptId }` with the control header. |
| `GET /api/relay/link/callback` | The fixed page. It changes no state. CSP by script hash, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`. |
| `POST /api/relay/link/complete` | Body `{ code, state }` or `{ error: "access_denied", state }`. Only the callback origin. |
| `POST /api/relay/link/metadata` | Body `{}`. Answers the saved links. It uses POST so the normal write policy applies. |
| `POST /api/relay/link/disconnect` | Body `{ name, localOnly? }`. |

Policy of every route, in order: the relay is on, the socket peer is loopback, no `X-Forwarded-For`, `X-Real-IP`, or `Forwarded` address leaves loopback, and `Host` is `127.0.0.1`, `localhost`, or `[::1]` with the gateway port. Then a write needs no `Origin` (the CLI) or exactly a configured UI origin (`allowedCorsOrigins()` minus the callback origin). Only `complete` accepts `http://127.0.0.1:<gateway port>`, and it needs the Host `127.0.0.1:<gateway port>`. The callback origin cannot start, cancel, disconnect, or read metadata. Bodies are JSON, at most 4 KiB, with no repeated key and no unknown field. Routes take no query string. `complete` accepts exactly one outcome: a payload with both `code` and `error`, or an unknown error, is refused.

### Attempts

An attempt holds the origin, the callback address, the name, the device label, the verifier, and the generation of the stored link at start. It lives in memory, so a restart cancels every attempt. A start takes its slot and its name before the first remote request, so starts that run together cannot pass 20 open attempts, and a failed start gives both back. A second start of a name that has a start in flight, or a pending or exchanging attempt, answers 409 `link_in_progress`. A finished, cancelled, or expired attempt frees the name. Limits: 20 open attempts, 50 finished attempts, retention of 10 minutes, and 6 minutes of life. The `state` works once and is the only authority of `complete`. The control token (32 random bytes, kept in page memory, never in an address) guards `status` and `cancel`. A cancel during the exchange answers 409.

Outcomes of `status`: `pending`, `exchanging`, `linked`, `denied`, `cancelled`, `expired`, `failed`, `uncertain`.

- A refusal on the remote ends as `denied` and erases the verifier.
- A 4xx answer to the exchange ends as `failed`. The remote burned the code.
- The store saves with `saveIfGeneration`. A completion cannot overwrite a newer link or a disconnect. Each attempt also holds the `mutationVersion` of its name. The store counts each change of a name in `remote-gateways.json` and keeps counting after a removal (see the file format below). Every writer, the gateway and each CLI process, checks and updates the count under the lock file `remote-gateways.json.lock`. The lock file holds the process ID of its owner and a random token. Only the process that made a lock deletes it, right after its own write. No process renames, moves, or deletes the lock of another process, so a live writer that pauses keeps its lock, however long it pauses. A writer that finds a lock does not wait: the store runs on the thread of the gateway, so it fails at once with a `LinkStoreLockError` (`Cannot lock remote-gateways.json`), and the user tries again. If the owner process is alive, the error names its process ID. If the owner process died, the lock stays and the error names the lock file and the dead process ID. In that case, delete the lock file by hand, then try again. The check of the owner sees only processes of one machine and one process namespace, so do not share one home between a container and its host. So an older attempt cannot restore a name that any process linked and then removed. If it loses the race, or the save fails, the gateway revokes the new key with the key itself. When the save failed on the lock, the result of the attempt (the callback page, the page of the link list, and the CLI) keeps the text of the lock error, including the dead process ID and the lock file to delete. If that revoke also fails, the attempt ends as `uncertain`.

### Lost first exchange

If the answer to the first exchange is lost (network error, timeout, 5xx, redirect, or an answer that does not parse), the remote may hold a key that nobody has. The attempt ends as `uncertain`, with the link ID when known. The page and the CLI tell the user to revoke the key on the owner page `<remote>/account/gateway-links` and then start a new link. There is no retry of the same link and no recovery selector. A fresh start for the same remote shows the instruction again (`recoveryNote`, kept in memory), and the remote consent page lists the older links of the account with the same device name (`sameDeviceLinks`). A re-link of a saved link needs no such step, because the new consent disables the uncertain key first.

### Saved links

The file is a JSON array, mode 0600. A row of a changed name has a `mutations` count. A removed link leaves the row `{ "removedName": "<name>", "mutations": <count> }`, so the count survives the removal. A file from an older version has neither field. It reads with counts of zero, and the next write adds them. An older version of Mage reads a count row as a link with no name, so do not run an older version on the same home. `remote-gateways.json` entries of a browser link have a `managed` field: `linkId`, `account`, `deviceLabel`, `expiresAt`, `linkedAt`. `saveIfGeneration(gateway, expected, expectedVersion)` and `removeIfGeneration(name, expected)` write only while the stored generation (and, for a save, the `mutationVersion` of the name) is the one the caller saw. Manual links (`--token`) and open links have no `managed` field, and the metadata route shows their unknown fields as `null`. `mage connect` never adopts, migrates, or rotates a manual link, and a name that a manual link uses is refused. `mage connect --token` also refuses the name of a browser link, and the store enforces this while it holds the lock (`save` of a gateway with no `managed` field returns false over a browser link). Run `mage disconnect <name>` first, which revokes the key.

The metadata route keeps key state and connection state apart. `keyState` is `active`, `expired` (by the stored expiry), `rejected` (the remote refused the key at the device upgrade), `none` (open gateway), or `unknown` (manual token). `connection` is `connected`, `connecting`, `replaced` (another device of the same account took the one device connection of the remote user), `unauthorized`, or `offline`. An offline device does not prove that the remote revoked the key.

Disconnect of a browser link calls `POST /api/auth/gateway-link/revoke` with the key first. A `401` means that the remote no longer accepts the key, so the entry goes away. Any other failure keeps the entry. The page then offers **Remove locally**, and the CLI offers `--local-only`. Both leave the remote key valid until it is revoked or it expires. Manual links go away locally with no remote call.

### Sockets

The remote closes the chat socket and the device socket of a key when the key stops (revoked, replaced, expired, disabled, deleted, or the owner is not eligible). `WsBroker` checks `isAuthContextActive` before each client action and before each sent event (each check reads the current state and reuses no earlier answer), and every five seconds for an idle socket. The device registry checks before each message and each call. A closed device socket fails its pending calls. The cookie session of a browser is not affected. The local device link then shows `unauthorized` after its next attempt.

### CLI

- `mage connect <url> [--name <name>] [--no-browser]` needs the running local gateway at `127.0.0.1:<gateway port>` (config `gateway.port`, or `MAGE_GATEWAY_PORT`). It prints the consent address, opens a browser unless `--no-browser`, and waits. The browser must run on the same computer.
- `mage connect <url> --token <token>` is the explicit older path.
- `mage disconnect <name> [--local-only]` goes through the gateway for a browser link. While the gateway is down, only a link with no key goes away, or a link removed with `--local-only`.

## Dashboard viewer transport

The gateway serves remote dashboards through a small trusted shell, and the web app hosts them on a local page and in chat panels. See [Web host](#web-host).

The linked bearer never reaches the browser. The remote edit token authorizes every write.
JSON dashboard routes (list, recipients, pin, sharing, claim, delete) keep using `/api/relay/gateways/:name/api/dashboards...`.
The remote `link` and `chatHref` values are not local navigation targets.

### Design: one snapshot, one shell, one renderer

The host cannot see which document a frame shows. A frame can navigate itself, and a message from a frame does not name its current document.
So the gateway does not try to attest a document. It confines it.

1. The host sends one prepare request. The gateway makes one checked remote read and stores the result as a snapshot: the HTML bytes and the checked metadata, together and unchanged.
2. The host shows a local shell in a frame. The shell runs only local code and holds one opaque renderer frame.
3. The renderer loads the snapshot bytes once. The parent policy of the shell lets the renderer load only the exact snapshot path.
4. Every drilldown, reload, retry, and history step is a new prepare request with a new snapshot, a new shell, and a new renderer.

A snapshot never describes another dashboard, and no frame or top-level request can change it. A race between two requests can deny a delivery. It cannot change which dashboard a snapshot names.
The checked metadata is the only source of Chat, annotation, agent, and gateway facts.
Readiness only shows that scripts ran. A `ready` or `delivered` state does not prove that a browser shows the page.

Node tests do not prove browser confinement. The real-browser acceptance checks cover self-navigation, other viewers, aliases, queries, redirects, `about:blank`, `data:`, `blob:`, `javascript:`, history, and cached restoration. They run in Chromium. WebKit is unproven.

### Routes

All routes live under `/api/relay/dashboard-views`.
The gateway claims every spelling of this prefix before the extension gate and the generic relay.
A malformed path, an encoded alias, a suffix change, or any query string returns `404 invalid_dashboard_view_route` and never reaches another handler.
An unsupported method returns `405 method_not_allowed` with an `Allow` header.
Every route needs a supported relay mode and loopback forwarding.
Otherwise it returns `403 relay_unavailable`. Local multi-user mode is not supported.
No route returns a redirect. The global CORS middleware skips this prefix.

`:handle` has 43 base64url characters (256 random bits). No path holds a dashboard ID, so no URL change can select another dashboard.

| Route | Caller | Result |
| --- | --- | --- |
| `POST /api/relay/dashboard-views` | Trusted UI code | Prepare. Makes one remote read and one snapshot. Returns 201. |
| `POST /api/relay/dashboard-views/read` | Trusted UI code | Reads the checked metadata of one snapshot. The handle is in the JSON body. |
| `POST /api/relay/dashboard-views/release` | Trusted UI code | Ends one snapshot that the host no longer shows. The handle is in the JSON body. Only the issuer origin can end it. A handle that is already gone returns 200 too. |
| `GET /api/relay/dashboard-views/:handle/shell` | The host, as an iframe | Returns the trusted shell. Loads once. |
| `GET /api/relay/dashboard-views/:handle/frame` | The shell, as an iframe | Returns the snapshot bytes. Delivers once. |
| `POST /api/relay/dashboard-views/:handle/edit` | Renderer script | Forwards one token-authenticated edit to the snapshot dashboard. |
| `POST /api/relay/dashboard-views/:handle/add` | Renderer script | Forwards one token-authenticated add to the snapshot dashboard. |

Link lifetime: the link store saves a random `generation` with each new link in `remote-gateways.json`.
The gateway checks the link name, URL, bearer, and generation each time a snapshot is used.
Another process can remove a link and create it again with equal values, for example `mage disconnect` and then `mage connect`.
The new link gets a new generation, so its old snapshots end with `410`, and the gateway makes no remote call.
A save with equal values keeps the generation and the snapshots. A link file from an older version has no generation. It gets one on the next save.
The link that a snapshot was read through owns the snapshot, also when the link changes during the read.

Lifetime and capacity. These are fixed defaults, not settings.

| Item | Value |
| --- | --- |
| Metadata, edit and add | 30 minutes after prepare |
| Delivery window for the bytes | 2 minutes. A snapshot that nobody delivers ends. |
| Stored snapshots | At most 128. The 129th prepare gets `429 too_many_dashboard_views` before any remote read. |
| Stored bytes | At most 32 MiB for all snapshots that wait for delivery. Over it, prepare gets `429 dashboard_view_storage_full`. |
| Bytes after delivery | Removed at once. The metadata stays until expiry. |
| Page | 5 MiB after decompression |

Both `429` answers have `Retry-After: 60`. Expiry, release, unlink, relink, and restart end a snapshot and its bytes. The host releases a snapshot when it replaces or discards its view. The expiry still ends a snapshot whose page was lost. A failed remote read stores nothing.
One timer without a reference waits for the next deadline of any snapshot. It frees undelivered bytes at the end of the delivery window and removes metadata at its expiry, also while no request arrives. The store sets the timer again after each store, delivery, and removal. The timer does not keep the process alive. Each use still checks the expiry and the link.

### Trusted host contract

The copied host URL is `/remote-dashboards/:gateway/:id`. It holds no handle and no edit token.
The host page does these steps for each view. All requests are same-origin `fetch` calls with `Content-Type: application/json` and a body under 12 KiB.
The gateway checks that `Origin` is an exact configured UI origin (`server/origins.ts`) and that `Sec-Fetch-Site` is `same-origin`.
A foreign or opaque origin gets `403 untrusted_origin`. A cross-site fetch gets `403 same_origin_required`.
A body that stops arriving gets `408 request_timeout` after 5 seconds. A declared length over the limit gets `413 request_too_large`.
At most 16 prepare and read bodies can wait at the same time (`429 too_many_dashboard_view_requests`). This limit is separate from the stored snapshot cap.

1. **Disable identity controls.** Disable Chat, annotation, and every control that uses a dashboard identity. Discard any older shell for this view.
2. **Prepare.** `POST /api/relay/dashboard-views` with `{"gateway":"<linked name>","dashboardId":"<id>","query":"<optional>","theme":"<optional light|dark>"}` and no other field.
   `query` is a query string without `?`. Fields that start with `__yoplai_` are removed. The rest must stay within 8 KiB (`414 query_too_large`).
   `theme` is the local UI theme. The gateway sends it to the remote. It never reads a cookie.
   A remote failure is a typed error of this request, and no snapshot exists. See the table below. Show it as trusted host text with Retry.
   Success is `201` with `{handle, instance, shellUrl, expiresAt, gateway, dashboardId}`. Keep `handle` and `instance` in memory. Never put them in an address bar, a copied link, a log, or a message.
3. **Create the shell.** Make a new iframe element for this preparation. Give it `src=shellUrl`. A same-origin host page can use the shell frame without `sandbox`, because the shell holds only local code.
   The shell loads once (`409 dashboard_view_shell_delivered` for a second request). Bind your host generation and the expected `instance` to this element.
4. **Accept shell messages.** Accept a message only when `event.source` is the `contentWindow` of this shell element, `event.origin` is the host origin, `event.data.channel` is `"yoplai-shell"`, and `event.data.instance` equals the expected `instance`.
   A remote renderer can call `window.top.postMessage` and reach the host window directly. Its `event.source` and `event.origin` (`"null"`) differ, so the check ignores it.
5. **Wait for readiness.** The shell sends `shell-started`, `renderer-loaded`, and `renderer-ready`. `renderer-ready` means that scripts ran and that the renderer loaded exactly once. It does not select metadata.
6. **Read the metadata.** `POST /api/relay/dashboard-views/read` with `{"handle":"<handle>"}`. Never send the handle in a URL.
   The gateway answers only the issuer origin. Success is `200 {expiresAt, state, gateway, dashboardId, meta}` with `state` `ready` or `delivered`.
   An unknown or ended snapshot is `410 {state:"expired", error:"dashboard_view_expired", status:410}`. An error body never holds `meta`.
7. **Enable controls.** Enable them only when all of these hold: the shell is the expected instance, `renderer-ready` arrived, the read state is `delivered`, `expiresAt` has not passed, and the host has not seen `ended`.
   `delivered` means that the gateway handed the bytes to one frame. It does not mean that a browser committed them. The browser gate decides whether confinement holds.
8. **Fail closed.** If any state is unknown, keep identity controls disabled and show an unknown-display state with Reload. No later message or successful read can clear it.

`meta` is the only source of control facts:

```json
{
  "dashboardId": "<32 characters>",
  "agentId": "<raw remote agent ID>",
  "canWrite": true,
  "canEdit": true,
  "chat": { "sessionId": "<id>" },
  "annotation": true
}
```

- `chat` is `null` when the viewer has no agent access. Otherwise it holds the creating session or `null`.
  Build the Chat URL as `/chat/<encodeURIComponent(agentId + "@" + gateway)>?session=<sessionId>&dashboard=<dashboardId>`
  with a session, or `?dashboard=<dashboardId>&new=1` without one. Take `gateway` from host state, never from a message. The target is immutable for this snapshot.
- `annotation` is true only for a viewer who can write, has agent access, and is not impersonated. Show the annotation control only then.
- `canWrite` and `canEdit` describe the page. A read-only viewer can still make guarded edits. The remote decides each write.
- `meta` never holds the edit token. The token reaches only the renderer.

Shell messages. All of them have `channel:"yoplai-shell"` and the shell `instance`:

| `event` | Meaning and host action |
| --- | --- |
| `shell-started` | The shell code runs. No action. |
| `renderer-loaded` | The renderer frame fired `load` once. |
| `renderer-ready` | The renderer page ran its bootstrap after exactly one load. |
| `ended` with `reason` `extra_load` or `host` | The instance is over. The shell removed the renderer. Clear authority and show Reload. |
| `link-request` with `href` | An untrusted request. See below. |
| `annotation` with `message` | An untrusted annotation message of the renderer. See below. |

An additional load of the renderer ends the instance. The host must not reuse the shell, the renderer window, or any state of it.
To end an instance, remove the shell element. A host `{channel:"yoplai-shell", instance, event:"end"}` message also ends it.

A link request. The shell forwards the absolute `href` that the renderer page reported. It is a request, never authority.
Classify it in host code. A target on the host origin with the path `/api/relay/dashboard-views/<32 characters>/` names a dashboard of the same gateway.
Take the ID and the query from it, apply the rules of step 2, and start a new view. Do not use the claimed agent or gateway.
Where the UI claims a relationship between dashboards, use the checked link targets of the remote and not the message.
Any other `http` or `https` target is an external link. Show the destination in host UI, accept only plain addresses without credentials and not on the local machine,
and open it with `noopener,noreferrer` after a user click. Ignore every other target.

Annotation. The renderer annotation script sends `{channel:"yoplai-annotate", type, ...}` to its parent, which is the shell. The shell wraps it in an `annotation` event.
Treat it as a claim from untrusted script. Accept it only when `meta.annotation` is true, annotation mode is active, and the shell instance is current.
Replace the agent with `meta.agentId + "@" + gateway`. Ignore the agent in the message. Bound the number and the size of notes. Send only after an explicit user action. Clear notes when the instance ends.
To change the mode, send `{channel:"yoplai-shell", instance, event:"annotation", message:{channel:"yoplai-annotate", type:"set"|"remove"|"clear", ...}}` to the shell.
The shell relays it only to a ready renderer, only for that channel, and only under 16 KiB.

Reload, Retry, Back, and Forward. Run the steps again from step 1. Do not reload a frame in place and do not use frame history as proof.
On host `pagehide`, clear authority. On `pageshow`, replace the shell and renderer with a fresh instance before enabling any control, also after a cached restoration.
When view A is replaced by view B, disable A before B starts. If B fails, show B's error. Restore A only through a new explicit load.
Restored inline frames must store the gateway and the dashboard ID, and they get a new prepare request.

### Prepare errors

Every error body is local JSON `{error, ...}`, with no remote HTML, bearer, edit token, or handle. Status mapping:

| Remote result | Local answer |
| --- | --- |
| 200 with a supported embed marker, valid metadata for this ID, and HTML | `201` and a snapshot |
| 401, or a redirect to `/login` | `401 remote_unauthorized` |
| 403, with any embed marker or none | `403 forbidden` with an optional `ownerName` of up to 200 characters. Show it as text. The gateway checks this before the embed versions, so a 403 is never an update prompt. |
| 404 with the embed marker | `404 not_found`, or `404 canvas_disabled` |
| 404 without the marker | The gateway reads remote `/api/capabilities` and checks `dashboardEmbed`. It needs `version`, `assetVersion`, `policyVersion` (numbers and text as in the marker) and a boolean `enabled`. No `dashboardEmbed` gives `409 remote_update_required` (`reason: missing_capability`). An unsupported `version`, `assetVersion`, or `policyVersion` gives `409 remote_update_required` with `reason` `embed_version`, `asset_version`, or `policy_version`. A field of the wrong type gives `502 invalid_remote_response`. `enabled: false` gives `404 canvas_disabled`. Otherwise `404 not_found`. |
| 200 without the marker, or an unsupported version | `409 remote_update_required` with `reason` `missing_embed_marker`, `embed_version`, `asset_version`, or `policy_version` |
| Other redirect, other status, bad metadata, metadata for another ID, wrong content type | `502 invalid_remote_response` |
| Page over 5 MiB after decompression | `502 remote_response_too_large` |
| No answer, or a stalled body, for 30 seconds | `504 remote_timeout` with `Retry-After: 5` |
| Fetch failure | `502 gateway_offline` |
| A ninth active call for one gateway | `429 too_many_dashboard_view_requests` with `Retry-After: 1` |
| Client disconnect | The remote call aborts, the slot is free, status 499 with no body |

The gateway calls only `GET <linked url>/d/<id>/embed` with `Authorization: Bearer <linked bearer>`, `Accept: text/html`, and `X-Yoplai-Embed-Theme: light|dark` when the body names a theme.
It sends no cookie, `Origin`, `Referer`, forwarded header, or local identity header. It never follows a redirect.
Each prepare repeats the remote read checks. A snapshot is not an authorization cache. The gateway caches no capability state.
The HTML body is the exact byte sequence that the gateway counted. The gateway does not decode it as text, so invalid UTF-8 cannot grow past the limit.

### Shell and frame responses

The shell answers a same-origin iframe navigation (`Sec-Fetch-Dest: iframe`, `Sec-Fetch-Site: same-origin`) once.
Another destination gets `403 navigation_required`, a cross-site request gets `403 same_origin_required`, and a second request gets `409 dashboard_view_shell_delivered`. A refusal uses nothing up.
Its headers are `Content-Type: text/html; charset=utf-8`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and this policy.
`p` is the exact path `/api/relay/dashboard-views/<handle>/frame`, `o` is the UI origin that issued the snapshot, and the hash covers the one inline script of the shell:

```text
default-src 'none'; script-src 'sha256-<hash>'; frame-src o/p; connect-src 'none';
img-src 'none'; style-src 'none'; base-uri 'none'; object-src 'none';
form-action 'none'; frame-ancestors 'self'
```

`frame-src` names one path with no trailing slash, so it matches no other path. The policy has no `blob:`, `data:`, or viewer prefix. The shell has no CORS grant.
The shell creates the renderer with `sandbox="allow-scripts allow-downloads allow-modals"` and no other flag. It has no `allow-same-origin`, top navigation, popups, forms, or `allow` attribute.

The frame route delivers the bytes once. It needs `Sec-Fetch-Dest: iframe`.
A top-level request or any other destination gets `403 navigation_required` as sandboxed JSON and uses nothing up.
A later request, or a second frame, gets `409 dashboard_view_delivered`, never another document. An unknown or ended snapshot gets `410`.
Success headers: `Content-Type: text/html; charset=utf-8`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
and this `Content-Security-Policy` (`p` is `/api/relay/dashboard-views/<handle>`):

```text
sandbox allow-scripts allow-downloads allow-modals; default-src 'none';
script-src 'unsafe-inline' o/d-assets/; style-src 'unsafe-inline' o/d-assets/;
img-src data: blob:; font-src data: o/d-assets/; connect-src o/p/edit o/p/add;
frame-src 'none'; worker-src 'none'; base-uri 'none'; object-src 'none';
frame-ancestors 'self'; form-action 'none'
```

The local policy replaces the remote headers. The gateway drops the remote cookies, redirects, `Refresh`, CORS, `Link`, framing, reporting, and download headers.
The page keeps its own restrictive `<meta>` policy, but the local header does not rely on it. HTML has no CORS grant.
Link clicks in the renderer become `link-request` messages. A script that sets `location` is blocked by the policy of the shell. This is expected.

### Logs

A handle in a path is a secret. The gateway access log replaces the whole target of every owned request with `/api/relay/dashboard-views/[redacted]`.
This includes the query and the encoded, double encoded, and mixed case spellings.
The access log, the CORS skip, and the route code use one ownership test, `ownsDashboardViewPath`.
The viewer middleware runs on every path and passes each path that the test does not claim to the next handler.
Each owned spelling therefore gets the same typed refusal and the same final sandbox headers.
The Vite dev proxy of `apps/web/vite.config.ts` does the same in its proxy error log, for example when the gateway is down.
Other proxy errors keep their request URL.

### Edit and add

`POST /api/relay/dashboard-views/:handle/edit` and `.../add` need a delivered snapshot (`409 dashboard_view_not_delivered` before), `Origin: null`, `Content-Type: text/plain`, and a JSON body of at most 256 KiB
with a string `token`. The path holds no dashboard ID. The gateway forwards the exact bytes to `POST <linked url>/d/<snapshot dashboard>/edit|add` with no bearer, cookie, or browser header.
The remote checks the signed edit token, the current access, and the declared fields and rows. Guarded reader edits still work. Only writers can add.
The gateway returns the remote JSON object with status 200, 400, 401, 403, 404, or 503. It returns `502 invalid_remote_response` for a redirect,
another status, HTML, or a JSON value that is not an object with a boolean `ok`. It returns `502 remote_response_too_large` for an answer over 256 KiB.
Other refusals: `403 opaque_origin_required`, `415 text_plain_required`, `413 request_too_large`, `400 invalid_edit_request`, `429`, `504`, and `410`.
Every answer to a valid write route with `Origin: null` has `Access-Control-Allow-Origin: null` and `Vary: Origin`, so the page can read it. No answer has credentials.
Bearer revocation stops later prepares. It does not revoke an edit token that the remote already issued.
An edit token keeps its signed identity for eight hours. Share and eligibility checks still apply to each later edit.

### Remote contract

A remote gateway serves `GET /d/:id/embed`. It reuses the normal viewer authentication, access policy, draft choice, queries, and token issue.
Differences: sibling links are `../<id>/`, the edit base is `.`, the page has no Chat button, a failure returns bounded JSON (`401`, `403`, `404`) and not a redirect or HTML,
and the link builder resolves against the document URL. Annotation also needs a viewer who is not impersonated.
Every answer of the route has `X-Yoplai-Dashboard-Embed: 1`, `X-Yoplai-Dashboard-Embed-Assets: v3`, and `X-Yoplai-Dashboard-Embed-Policy: 1`.
A 404 for a disabled Canvas adds `X-Yoplai-Dashboard-Embed-Reason: canvas_disabled`. A 200 adds `X-Yoplai-Dashboard-Embed-Meta` (base64url JSON, at most 2,048 characters, strict schema).
`GET /api/capabilities` adds `dashboardEmbed: {version, assetVersion, policyVersion, enabled}`. Update the remote before it serves a local viewer.

An embed page that runs inside a frame posts two messages to its parent, with `targetOrigin` `*`:
`{channel:"yoplai-embed", type:"ready"}` once when its bootstrap runs, and `{channel:"yoplai-embed", type:"link", href}` when the user clicks a link.
`href` is the absolute `http` or `https` target, at most 2048 characters. The page stops the navigation.
A click on a `#` link to the same document stops the navigation and scrolls to and focuses the target element, or scrolls to the top for `#` and `#top` without a target.
Links in open shadow roots are handled. The document listener cannot see links inside closed shadow roots.
WebKit fires a false frame load on a fragment navigation in a sandboxed frame, and the shell ends the view on a second load.
A link to the same document without `#`, a link with another scheme, a modified click, and a link with `download` keep their default behavior.
Both messages come from untrusted remote script. The shell treats `ready` as proof that scripts run and `link` as a request.
Ordinary pages and pages that are not framed post nothing.

Dashboard IDs have 32 base64url characters. Pages load the local `/d-assets` kit. The embed asset version `v3` must match.
Assets answer `Origin: null` with `Access-Control-Allow-Origin: *` and no credentials. Other API routes keep their CORS rules.
The page uses the theme of the prepare request unless the dashboard sets `data-theme`.

### Web host

The web app builds the host contract above in `apps/web`. Remote HTML never enters the web DOM.

| Part | File |
| --- | --- |
| Public route `/remote-dashboards/:gateway/:id` | `pages/RemoteDashboard.tsx`, mounted in `App.tsx` |
| Host lifecycle | `components/chat/remoteDashboardHost.ts` |
| Remote `FrameView` | `components/chat/RemoteFrameView.tsx`, chosen by `FrameView` when `target.gateway` is set |
| Prepare and read client | `api/dashboard-views.ts` |
| Route, Chat target, and link rules | `lib/remote-dashboard.ts` |
| Annotation entry | `remoteFrame` in `components/chat/dashboardAnnotations.ts` |

- The public route holds the gateway, the dashboard ID, and the clean query. It holds no handle, instance, or token. Copy and Open in browser use only this route.
- The host keeps the handle and the instance in memory. It never writes them to a URL, storage, a log, or the clipboard. Saved chat tabs store only the gateway, the dashboard ID, the title, and the query.
- Each preparation makes a new generation and a new shell iframe. Reload, a link of the same gateway, a history step, a query change, a gateway change, a theme change, and a cached page restoration all prepare a new view. Disposal and replacement abort the prepare and read requests and ignore every late result of an older generation.
- Controls stay off until the shell sent `renderer-loaded` and `renderer-ready`, the read answered `delivered` for the same gateway and dashboard, and the view has not expired. Any other state shows an error and Reload: a second load, an early ready, an `ended` event, a read failure, a prepare timeout (40 seconds), and a readiness timeout (30 seconds). Nothing that arrives later clears a failure.
- Chat access, the agent, and annotation rights come from the checked `meta`. The Chat link and the annotation target use `meta.agentId` plus the host gateway. The standalone route shows Chat. A frame in a chat panel shows Annotate when the chat agent equals that checked agent.
- Annotation messages reach the chat staging only when `meta.annotation` is true. The host replaces the page ID and the agent with the checked values. Staged notes and the page announcement of an ended or replaced instance are dropped. A note still needs an explicit send from the chat composer.
- A link request resolves against the checked dashboard. A viewer path of the same gateway prepares a new view. An external HTTP or HTTPS link shows its destination and opens with `noopener,noreferrer` only after a click on Open link. Executable schemes, credentials, and addresses of this machine or network never open.
- `ChatView` opens `?dashboard=<id>` for a remote agent (`name@gateway`) through the host. It waits for the loaded agent and uses the `gateway` of that agent.
- A dashboard that a tool call of a remote chat shows (`CapturedFrameView`) uses the gateway of the locally resolved chat agent (`agent.gateway`). `ChatView` passes it to the transcript rows and the side panel. The captured result supplies only the dashboard ID and title. A `gateway` or `query` field in the result changes nothing. An ID suffix never implies a gateway, so a local agent with `@` in its ID keeps the local frame. While the agent loads, the frame shows a loading status. The existing relay already forwards the captured-frame data path.
- The host counts loads of each shell iframe. The first load is normal. A second load clears the checked view, the staged notes, and the iframe, and shows Reload. The host does not wait for an `ended` message, because a refusal document sends none.
- Opening the same remote gateway and dashboard again with an explicit query (`openFrame`) updates the existing tab and prepares a fresh view. An omitted query keeps the selected one. Local dashboards have no query.
- A final DNS dot does not change the link policy: `localhost.`, `nas.local.`, and `app.localhost.` stay blocked.

### Not forwarded

The relay forwards none of these: user and quota administration, agent creation, `POST /api/skills/import`, Slack token redemption and credential connection, and OAuth callbacks.
Node tests use synthetic agents, fake bearers, disposable `MAGE_HOME` directories, and ephemeral loopback ports. They do not prove browser behavior: that the shell policy confines the renderer, opaque-origin loading, `Sec-Fetch-*` values, Vite proxy headers, history and cached restoration, CSV download, popups, and annotation need a real browser.

## Extension view proxy

Chat can display a linked gateway's captured extension page inline or in the side panel. The locally resolved chat agent supplies the gateway and the captured frame supplies the extension ID and page path. The path must be within `/x/<extensionId>` and contain neither a query string nor a fragment.

| Route | Contract |
| --- | --- |
| `POST /api/relay/extension-views` | Same-origin JSON `{ gateway, extensionId, url }` from an allowed UI origin. Returns `201` with `{ handle, pageUrl, expiresAt, gateway }`. Preparation makes no remote request. |
| `POST /api/relay/extension-views/release` | Same-origin JSON `{ handle }` from the issuer. Ends the view and returns `200`, including for an unknown handle. |
| `GET <pageUrl>` | Iframe or top-level navigation to the exact prepared path. Each navigation fetches fresh `text/html` with the linked bearer. |
| `POST <pageUrl>/<operation>` | `Origin: null` and `Content-Type: text/plain`. The operation is one segment of 1–64 ASCII letters, digits, underscores or hyphens. The remote validates the extension's form token and access. |

These routes require an enabled relay and loopback forwarding. Each `pageUrl` uses `/api/relay/extension-views/<handle>` followed by the prepared path. Handles contain 256 random bits and expire after eight hours, on release, or when the link changes. The gateway keeps up to 128 views in memory without storing page bytes. Access and dev proxy logs redact the entire target.

The local gateway sends the linked bearer on page GETs. Operation POSTs carry the page's body with no gateway credentials. The remote gateway still owns the page and its access checks. The proxy discards remote headers and refuses redirects. A redirect to `/login` becomes `401 remote_unauthorized`.

The sandbox allows scripts, forms, downloads, modals and popups with an opaque origin. The CSP allows inline scripts and styles, assets from the issuer's `/d-assets/`, data fonts, data or blob images, and connections only under the handle's prefix. It blocks nested frames, workers, form navigation, objects and base URLs. Framing is same-origin. Operation responses are JSON with `Access-Control-Allow-Origin: null`, `Vary: Origin` and no credentials. Page and operation responses use `no-store`, `nosniff` and `no-referrer`.

GETs have a 30-second deadline and a 5 MiB HTML limit. POSTs have a 100-second deadline, a 512 KiB request limit and a 1 MiB JSON response limit. At most eight viewer requests per gateway can run at once. The frame shows a local status page for expired views, unavailable gateways and remote refusals. Reload prepares a fresh handle.
