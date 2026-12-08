# OAuth

Yoplai has two OAuth layers:

1. Pi provider authentication for lead-agent model access.
2. Host extension OAuth connections (for tools such as Google Drive).

## Pi provider login

Build CLI, then log in:

```bash
pnpm build
pnpm yoplai auth login
pnpm yoplai auth login anthropic
pnpm yoplai auth status
pnpm yoplai auth logout anthropic
```

Provider list comes from installed Pi SDK. Common IDs include `anthropic`, `openai-codex`, `github-copilot`, `google-gemini-cli`, and `google-antigravity`.

Configure agent:

```yaml
id: my-agent
name: My Agent
auth:
  mode: oauth
model:
  provider: anthropic
  model: claude-sonnet-4-5
```

Credentials live in `$YOPLAI_HOME/auth.json`; protect this file and backups. OAuth tokens refresh through Pi SDK when supported.

### API-key mode

Use env-backed credentials rather than tracked plaintext:

```dotenv
# $YOPLAI_HOME/.env
OPENROUTER_API_KEY=...
```

```yaml
id: my-agent
name: My Agent
auth: { mode: api_key }
model:
  provider: openrouter
  model: anthropic/claude-sonnet-4
```

`auth.mode` values:

- `oauth`: require OAuth credential
- `api_key`: use API key/env credentials
- `proxy`: provider/custom proxy resolution

An explicit per-run model override, such as a scheduler job's `model`, resolves
credentials for the overridden provider independently of the agent's default
`auth.mode`. For example, an API-key agent can run a job with `openai-codex`
after `yoplai auth login openai-codex`; the agent's normal runs keep their
configured authentication behavior.

## Extension OAuth connections

Host OAuth framework manages provider authorize/callback/status/disconnect routes per agent. Extensions declare required provider/scopes and receive refreshed access token through runtime context.

An extension's `scopes` are requested on connect/reconnect and shown on the connection card. Optional `minimumScopes` lists the scopes a grant must hold to be usable at all (default: `scopes`). A grant holding `minimumScopes` but not every requested scope still resolves at tool calls, with its real granted `scopes`, so the extension can refuse only the features that need the missing ones; the card keeps asking to grant permissions until the full set is granted.

In the web connection card, choose **Just me** to use your Google account only for your own requests, or **Whole team** to share it with everyone on that agent. In multi-user mode only admins can change **Whole team**; other users see it read-only, or a note that an admin must set it up. Personal connections require a signed-in Yoplai user (multi-user mode). At each tool call, the gateway selects that requester's personal connection, falls back to the team connection if none exists, or returns a connect link. It never uses another user's personal connection. A revoked personal grant requires reconnecting rather than silently switching accounts.

The connection card shows and disconnects the selected scope. Google extensions on the same agent reuse that scoped Google connection. Existing agent-only connections are read as team connections and move to encrypted scoped records on their next save; current agents keep their access. Runs without a Yoplai user continue to use team credentials.

`GET /api/oauth/:provider/authorize?agent=<id>` asks for the scope; passing `scope=personal` or `scope=team` starts authorization directly. Personal ownership comes from the authenticated session, never a caller-supplied user ID. Status and disconnect accept the same scope; status without it reports the requester's effective connection. Team authorize/disconnect return `403 team_requires_admin` for non-admins in multi-user mode, and status includes `canConfigureTeam`.

Settings connect actions use a full-page redirect and pass `returnTo` with the current page path (including query and hash). Both provider OAuth and MCP OAuth accept only same-site paths without control characters or backslashes. The pending flow retains this path and its scope; callbacks redirect to it with `oauth=connected` or `oauth=error`, `oauth_scope=personal|team`, and `oauth_error` on failure. Pages show the result immediately and remove the flags with a history replace. Without a valid return path or pending flow, callbacks keep the popup result page used by chat and Slack links. The standalone Connections page retains its selected agent in the query.

MCP details fetch `GET /api/mcp/servers?agent=<id>&server=<name>` so unrelated servers are not contacted. The filtered response has the usual list shape and does not replace the agent's full-list browser cache. Adding a server sends `returnTo` in the JSON body and returns to Edit Agent after authorization.

Tokens are stored under `$YOPLAI_HOME/oauth/`. Persistence requires `oauth.encryptionKey` and fails closed rather than writing plaintext:

```json
{
  "oauth": {
    "encryptionKey": "$env:OAUTH_ENCRYPTION_KEY",
    "providers": {
      "google": {
        "clientId": "$env:GOOGLE_CLIENT_ID",
        "clientSecret": "$env:GOOGLE_CLIENT_SECRET"
      }
    }
  }
}
```

Connections expose connected, needs-reconnect, or disconnected state. Refresh failures that invalidate grant require reconnect; disconnect best-effort revokes provider grant.

Remote MCP servers (such as Claap) use the same personal/team choice from the agent’s **MCP servers** page, with **Whole team** likewise admin-only in multi-user mode. URL-only OAuth connections are encrypted in the host scoped credential store; existing MCP connections migrate as team. Each tool call and refresh uses the requester’s selected credential, and reconnect links let that requester connect their own account.

Remote MCP servers whose authorization server lacks dynamic client registration (DCR), such as Slack, HubSpot or Google, need their own OAuth app. Register `<BASE_URL>/api/mcp/oauth/callback` as a redirect URI on that app. Admins, superadmins and single users set the app up in the UI: **Add custom extension** asks for the client ID and optional secret when the server has no DCR, and the **Configure OAuth app** section on the server page changes them later. The client ID is saved in the agent's `mcp.json`; the secret is saved in the agent's `.env` (`MCP_<SERVER>_CLIENT_SECRET`) and `mcp.json` holds only a `${NAME}` reference. To set it up by hand, write an `oauth: { "clientId": "...", "clientSecret": "${NAME}" }` entry in the agent's `mcp.json`. The MCP extension no longer reads `oauth.providers.<name>` for MCP servers. See the MCP extension README.

For Google Drive, follow [Google Drive OAuth setup](oauth-google-drive-setup.md).

### Zendesk

Zendesk OAuth URLs are per account, so the provider also takes the account `subdomain`:

```json
{ "oauth": { "providers": { "zendesk": { "clientId": "$env:ZENDESK_CLIENT_ID", "clientSecret": "$env:ZENDESK_CLIENT_SECRET", "subdomain": "acme" } } } }
```

In Zendesk Admin Center (Apps and integrations > APIs > OAuth Clients) create a **Confidential** client and add the redirect URI `<redirectBaseUrl>/api/oauth/zendesk/callback`. The extension requests only the `read` scope. OAuth is the default mode: `extensions.zendesk: { enabled: true }` needs no `subdomain`, `email` or `apiKey`, and the agent page shows only the connect button. The legacy API-token setup needs `mode: api_key` plus `subdomain`, `email` and `apiKey`. Zendesk access tokens last about 30 minutes and the refresh token rotates on each refresh; both are stored. Zendesk has no revoke endpoint, so Disconnect only removes the local connection.

## Multi-user Google login

Multi-user authentication uses separate `extensions.multiUser.oauth.google` settings. See [multi-user extension README](../packages/extensions/multi-user/README.md). Do not confuse login OAuth with per-agent extension connections or Pi provider auth.
