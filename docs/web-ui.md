# Web UI

Gateway starts Solid.js UI by default. UI discovers enabled features from `/api/capabilities`; optional routes are lazy and capability-gated.

## Core routes

- `/` — configured home capability (board when enabled, otherwise agent list)
- `/agents` — agent catalog/list
- `/chat/:agentId` — direct agent chat
- `/shared/:token` — login-required, read-only shared chat (multi-user only)
- `/projects` — project lifecycle when projects/board enabled
- `/teams` — opens Administration → Teams (`/settings/admin/teams`) for multi-user staff, Your teams (`/settings/teams`) for members, or Agents in single-user mode.
- `/settings` — the one Settings menu (gear). One sidebar with up to three groups, same heading style. **Account** (General `/settings/general`, Your teams `/settings/teams`, Pairings `/settings/pairings`, Linked gateways `/settings/linked-gateways` on a single-user gateway or Linked devices `/settings/linked-devices` on a multi-user one). **Configuration** (single-user gateway only: Local CLIs, Extensions, MCP servers, Skills, Quota at `/settings/<page>`; it always means this computer). **Administration** (a multi-user gateway you administer: Users, Teams, Agent management, Server CLIs, Extensions, MCP servers, Skills, and Quota on a direct multi-user gateway, at `/settings/admin/<page>`, plus `?gateway=<name>` on a desktop linked to gateways). Server CLIs shows only when that gateway's capabilities say `localClis`. On a desktop linked to gateways, a custom picker under the Administration heading chooses the gateway when you administer two or more (one gateway shows its name beside the heading); it changes only Administration. A line above the page title says "This computer" or "<gateway> · <Role>". On a phone, `/settings` shows the whole list as the page and each page has a back link. Old `/admin/*`, `/account/*` and `/remote-gateways` links redirect.
- `/settings/admin/users` and `/settings/admin/teams` — User access and Teams management for staff on this computer (a multi-user gateway) or a linked gateway.
- `/settings/extensions` (this computer) and `/settings/admin/extensions` (a gateway) — open **Extensions** from the Settings sidebar to manage **Top extensions**: starred extensions/MCP servers sort first and are suggested in the chat **Connect <agent> to your tools** prompt (shown once per user and agent, with **Connect tools** in the sidebar footer to reopen it)

Persistent left navigation adapts to capabilities and role. Branding comes from capability config when set.

The account menu is at the bottom of the sidebar. In single-user mode, open
**Local**. In either mode, choose **Light**, **Dark**, or **System** under
**Theme**. The choice applies immediately and persists across reloads.

Search is the first navigation item, including in the collapsed sidebar. Click it
or press Cmd+K (Ctrl+K on Windows/Linux) on any page except login to search your
chat titles and user/assistant message text across accessible agents and chat
Projects. All whitespace-separated words must occur, in any order, ignoring
case. Archived chats and other users' chats are excluded.

The palette opens with a focused input and no recent-session list. Results show
the chat label, agent, relative date and a highlighted content snippet. Durable
Main results show a message snippet, agent, role and relative date, newest first.
Session results retain title matches first. Use Up/Down and Enter, or click a result, to open the
chat. Escape or clicking outside closes search.

## Theming

The gateway serves `$YOPLAI_HOME/theme.css` at `/api/theme.css`. The web UI
loads it after the inline theme defaults in `apps/web/index.html`.

Set `--accent` on `:root` to use the same accent in both modes. Add a
`[data-theme="light"]` rule after it for a different light-mode accent:

```css
:root {
  --accent: #7c3aed;
}

[data-theme="light"] {
  --accent: #6d28d9;
}
```

The light-mode default takes precedence over an `html` selector because
`[data-theme="light"]` has higher specificity.

## Chat

Core chat supports:

- WebSocket streaming and background subscriptions
- simple and full structured history views
- Copy reply after the last agent bubble's timestamp copies all text in a completed turn, excluding tools, thinking, files and failure notices. Rich paste preserves structure while using the destination's font and colors; plain paste removes markdown formatting. Incomplete turns from paginated history cannot be copied until their beginning is loaded.
- Copy code on each agent code block copies its raw text, including indentation and newlines. Both copy controls support keyboard/touch and remain visible on narrow screens. Clipboard access requires HTTPS or localhost; browsers without rich clipboard support fall back to plain text. Reply copying is limited to the main chat; code copying also works in shared read-only chats.
- thinking/tool/file blocks where authorized
- file picker and drag-and-drop uploads
- stop/abort with partial response preservation
- explicit sessions and session history
- empty chats open on a centered hero: avatar, random one-liner, composer, and prompt suggestions (or a note when none are configured); the composer animates to the docked position on first send
- clicking "Chat" in the Agents catalog always starts a fresh session (new logical session key per click; never the agent's "main" session)
- `/new`, `/reset`, and `/compact`
- context usage warning and automatic compaction near limit

Full tool/thinking/model view is restricted in multi-user mode. Canonical transcript lives in gateway history store; Pi runtime session files are not UI source of truth.

### Durable Main

Press **Stop** to interrupt a reply. Any text already streamed stays in the
chat, marked **Stopped**, and is still there after you reload the page.

Drag an agent row in the sidebar to reorder it. You can also use Option+↑/↓ or the row menu.
Local and linked agent rows show a Nova orb and the name of the active thread
while an agent works. When the turn ends, the row shows the latest message time
and a plain-text excerpt from Main or the newest thread reply. Unread replies
get a dot and full-contrast text, and the collapsed Agents icon shows a dot
when any agent has new messages. Open Main or a thread to mark that agent read.
With reduced motion, the orb is still and the row updates immediately. The chat
sound toggle also controls the continuous-session finish chime.

Use **+** or **Threads → New thread** to open a draft at the right of the tab
bar. Sending the first message creates the thread. Closing the draft leaves
the closed-threads list unchanged. Switching agents or reloading discards the
draft.

Reopened threads appear at the right. Drag a thread tab or press
**Ctrl+Shift+Left/Right** on a focused tab to move it. Main stays pinned first.
The agent's gateway saves the order for web and desktop, including linked agents.

Main opens at the latest messages. Scroll up to read earlier pages. A Cmd+K
message result opens its surrounding messages and briefly highlights the match.
Share or bookmark the same position with `/chat/<agent>#m=<id>`. A missing
message link shows a notice and opens the latest messages.

Scroll in either direction from an older window. **Jump to latest** returns to
the live end and counts new user and assistant messages seen while you read
earlier pages. Sending a message also takes you to the live end.

A dashed **Context compacted** row marks where the model's context was
compacted. Hover or focus the row for the reason and the number of older
requests carried forward. Earlier messages remain readable.

The chat header's settings menu holds **Agent settings**, **Set as default agent**,
and, for saved multi-user chats, **Share link**, in that order, with icons and the
sidebar context-menu styling in both themes. It opens without hiding the chat while
sharing or preference requests load. Agent settings keeps Back navigation to the
current chat; project chats and the known accessible default agent hide the
default-agent picker. Sharing copies the link; the menu then offers **Copy link** and
**Revoke link**. Revoking takes effect immediately, and sharing again creates a
new link.

Anyone logged in to the same deployment can read a shared link, including users
without access to its agent. Logged-out visitors return to the link after login.
The **Shared, read-only** page shows the full persisted conversation, tool calls
and tool output; reload to see later turns. It has no composer or chat actions.
Files and attachments show names only, without previews or downloads, and app
views show a placeholder. Unknown, revoked or deleted chats show
“This link is not available.” Sharing never changes the agent's context.

Agent-sent PNG, JPEG, GIF and WebP files show lazy previews up to 400px high,
above their original download cards, both live and after reload. Click a preview
(or use Enter/Space) to open the image fitted to the viewport, with its filename
and Download link. Escape, Close and clicking the backdrop dismiss the viewer;
keyboard focus stays inside while open and returns to the preview on close.
Failed previews fall back to the card. SVG, other formats, inbound uploads and
older files stored with a generic MIME type keep their existing presentation.
All previews and downloads use the existing authenticated media route.

### Rooms

The Durable sidebar lists rooms above Agents. Use **+** beside Rooms to create one and choose its gateway. If a linked multi-user gateway is available, it is selected by default. Pin a room from its row menu to keep it near the top.

Mention a room agent in the composer to request a reply. Open the mention pill to check its status or view the run, or use **View run** in the action row under an agent reply. Message actions show on hover or keyboard focus, and on tap without hover. The **Room** button opens people, agents, instructions, shared files, and notes. Owners can share rooms on multi-user gateways. Owners and editors can edit instructions and notes.

#### Room threads

A bar under the room header holds the **Room** tab, one tab per open thread, **+** and a **Threads** menu. Every member sees every thread. **+** opens a Draft tab, and the first message creates the thread. **Reply in thread**, in the action row under any room message (a person's or an agent's), opens a thread from that message. The thread shows the source message, muted, above its feed. A message that already has a thread offers no second one. Once the thread has replies, a link under the source message shows who replied, the reply count, and either who is working or the time of the last reply. It opens the thread, and reopens a closed one.

A thread feed follows the room rules: mention pills with live status, the hover card, **Open run**, **Stop** for the run starter or the owner, and **Cancel request** for the message author or the owner. The Room panel then reads "Status in this thread". Threads take no attachments and have no read marks, so the room's unread stays about the room log. Each tab keeps its own unsent text, and the open thread lives in the URL as `?thread=<id>`. An unknown or closed thread falls back to the Room tab.

Close a thread with the **x** on its tab. Closing is refused while an agent runs or a mention waits in the thread. A thread idle for 24 hours closes by itself, leaves one digest row in the room log, and moves to the Threads menu, which also reopens closed threads. Without a push event for the thread list, the page re-reads it on open, on window focus, every 15 seconds and after each action. On a phone the tab strip shows only the Room tab and the open thread, the Threads menu lists every thread (open and closed, the open one checked), and the header names the open thread.

## Dashboards in chat

Successful `dashboard_create` and `dashboard_update` calls show the dashboard
under the tool call. Use **Expand** to open it beside the conversation, **Collapse**
to return it inline, or **Open** to view its page in a new tab. Live creates and
updates automatically open the panel when the viewport is wider than 768 px and
the chat row has at least 726 px for a split. Updates of the same dashboard reload
its view; different dashboards keep separate views. Reload and old sessions replay
saved views without automatically opening the panel. No apps origin is needed.

The dashboard page, the **Dashboards** page rows, and the agent's **Dashboards**
tab offer **Chat** only when you have access to the dashboard's agent. Creators
return to the conversation recorded at creation if it still exists; everyone
else starts a fresh chat with that agent. Missing original conversations and
older dashboards also start fresh chats. The dashboard opens in the panel,
including the overlay on narrow screens, and stays open after the first message.
The dashboard page's Chat link opens a new tab and is hidden inside a chat frame.
Shared dashboard access alone does not grant chat access; creators who lose agent
access can still manage their dashboards but see no Chat action.

Dashboard frames use their existing `/d/<id>` access checks and published/draft
rules. Scripts run in an opaque sandbox without access to the chat's storage.
Opening a chat from a dashboard does not tell the agent which dashboard you opened;
name it in your message when asking about it.

## MCP App views

`send_file` uses the built-in `yoplai` file viewer without requiring `mcp.json`.
It displays HTML, sanitized Markdown, images (including SVG as an image), text
and code, PDF pages, pretty JSON and CSV (first 500 rows). Unsupported formats and files
over 10 MB show name, type and size. An optional `title` accepts up to 200 characters.
HTML runs in a nested opaque sandbox: scripts from jsDelivr, cdnjs and unpkg,
plus Google Fonts are allowed; fetch, XHR and WebSocket connections are blocked.
Anchors scroll inside reports; only HTTP(S) links open externally. A failed
capture or unavailable apps origin preserves the existing file card.

PDFs (including generic-typed `.pdf` files) render at the view width and screen
pixel density, with accessible page names. Only the first 50 pages render; larger
documents show the total and a reminder to download all pages. Invalid, damaged
or password-protected PDFs, missing bytes, and PDF.js load failures (10-second
deadline) fall back to the file card; the header's Download remains available.
PDF search, zoom and text selection are not supported. External fonts, CMaps
and Wasm decoders that require connections are unavailable under the sandbox CSP.

Markdown Mermaid fences render as diagrams; broken blocks keep their source.
PDF.js 5.4.624 and Pele 1.9.0 load from jsDelivr inside the opaque report frame,
which also renders sanitized Markdown with the existing typography, anchors,
links and height bridge. Plain Markdown loads no CDN script and works offline.
Diagrams and PDF pages need CDN access; third-party code never runs in the
bundled viewer frame. File views refuse `ui/message` and
`ui/update-model-context` and advertise neither capability; other MCP Apps
retain their existing message and context support.

File views show the title (or filename), type, size and **Download** for the
original file in their header, inline and in the side panel. Different filenames
get separate views; sending the exact same filename again updates its view and
shows **View updated** on the later row. Filenames are basenames, so files with
the same name in different directories share a view.

Once a file view loads, **Open in browser** opens its currently shown file on
the separate apps origin. HTML opens as a page, PDFs in the browser's PDF viewer,
and PNG, JPEG, GIF, WebP and SVG as images. Text, code, JSON and CSV open as plain
text. Markdown and unsupported formats have no Open button. Download stays
available for every file. If a new tab is blocked, allow pop-ups and try again;
request failures show a short status in the header.
An open request times out after 15 seconds and closes its blank tab; the file
view, Download and chat remain usable while it waits.

An opened HTML report keeps the report's CDN rules and blocked fetch, XHR and
WebSocket connections, in an opaque sandbox without access to apps storage.
Its links and fragment anchors work natively; external links navigate that tab.
Tabs have no opener or referrer. Their bearer URL expires after one hour and
is invalidated when the session is deleted.

An outbound file card hides only after its view delivers that file's data.
Loading, failed capture, unavailable origin and view errors keep the card,
including supported inline image previews. A successful update restores the
older version's card and hides the newer version's card; a failed or timed-out
update keeps the old content, header and Download while the newer card stays
available. Expand/Collapse keeps the shown file's card hidden through remount.
Reload and old sessions show cards first, then hide them as their views load.
Uploaded files keep their existing cards. Production chats require a reachable
HTTPS `apps.origin` on a separate hostname; without it all file cards remain.

MCP App tool calls appear as their own rows in the main chat, in simple and full
mode. The row starts with "Loading view…" and stays visible when surrounding
activity collapses. Non-file headers identify the server and "MCP App". The view's
inline height is clamped to 40–800 px. Ordinary tools keep their existing groups.

Use **Expand** in the view header to open one side panel beside the chat; the
composer stays usable. Drag the panel's left edge to resize the split. The panel
covers the chat at viewport widths of 768 px or less, or when the chat area cannot
fit a 320 px panel, a 400 px chat and the 6 px handle. Opening another view adds
and activates a tab; opening an existing view activates its tab. One open view
has no tab bar. With two or more, tabs show the view icon, title and close button.
Switching tabs keeps inactive views mounted, preserving their iframe state.
**Collapse** or a tab's close button closes only that view and returns it inline;
closing the active tab selects its right neighbour, or its left neighbour when
none is to the right. Closing the last tab closes the panel. Expand and Collapse
reload that view once, so unsaved state can be lost. Panel width and iframe-internal
state are not saved across page reloads.

Open tabs, their order and active selection are saved in sessionStorage for each
agent and concrete chat session, separately in each browser tab. After history
loads on a wide layout, saved tabs reopen in order; an explicitly linked dashboard
stays active alongside them. Views absent from the loaded history are skipped: only
the last 100 messages load initially, so older views are not restored and loading
earlier messages does not reopen them later. Dashboard-link frame tabs need no
history entry. Narrow layouts (viewport <=768 px or chat row <726 px) skip restore
to keep the chat visible. Unavailable or invalid storage never blocks the chat.

Use Left/Right arrows to switch tabs, or Home/End for the first/last tab.
Ctrl+Shift+Left/Right moves the focused tab one place and keeps focus on it.
Drag a tab's title to reorder it; a marker shows the drop position. Reordering
moves only the tab buttons, keeping every view mounted in place without reload.
The tab bar scrolls horizontally when needed, including in the narrow overlay.

HTML, Markdown and PDF files sent during a live turn automatically open the
panel when the viewport is wider than 768 px and the chat row has at least
726 px for the split. A later document opens a new tab; a re-send of the same
filename updates and activates its existing tab. Live dashboards follow the same
rule. History replay and reconnect do not auto-open new tabs; reload restores
only saved tabs on wide layouts. Images, text, data and external MCP Apps stay
inline unless explicitly expanded or restored. The compact
file/dashboard card says "shown in the side panel" for the active view, or
"open in a side panel tab" for an inactive one. Clicking it activates its tab
and focuses the panel. Older update links show a disabled "Displayed in side
panel" for the active tab, or "Show in side panel" to activate an inactive tab;
with no tab they retain "Click to see it" and scroll to the inline view.

Views initialize with their saved arguments and raw result, including returned
error results. Reloading, reopening a session or restarting the gateway replays
the saved data without running the tool again. Within a session, calls sharing
the same server and resource URI reuse one live view (file views also match the
exact filename). The newest successful captured call hosts it; older calls
link to the inline view or its panel tab.
Successful captures deliver the newest input and raw result to the same iframe.
A later failed capture shows its text and "View unavailable" without replacing
the live view. Failed or hung updates keep each tab's last good version, including
inactive tabs. Reload replays the latest captured data in restored tabs or inline.

The panel host lives outside the transcript and stays loaded through turn
completion, reconnects, simple/full switches and history reloads. It retains its
last valid latest call in every tab while history is temporarily empty or stale.
Switching session, starting a new chat or leaving the page closes all tabs without
erasing their saved entries. Switching back within the same page mount does not
restore; leaving and returning to the chat page may restore on the new mount.
Closing the last tab yourself removes its saved entry. Restored tabs all mount
eagerly; lazy mounting inactive tabs is a possible follow-up for many dashboards.
Inline views may
reinitialize during those transcript transitions or when loading earlier history
moves the host row to an older call.

The host advertises `inline` and `fullscreen`; a view's own fullscreen request
opens the side panel. If the app declares display modes, only modes it declares
and the host supports are allowed. A view that disallows its initial mode shows
"View unavailable"; it does not automatically open the panel. Mode and size
changes send `ui/notifications/host-context-changed`. Inline dimensions include
width and an 800 px maximum height; panel dimensions include its actual width
and height, and the view fills that space. `pip` is unsupported.

Views may call their own server's app-visible tools and read its resources as the
signed-in viewer. HTTP(S) links open in a new tab; other schemes are refused.
Initialization has a 15-second deadline, including the view request. A relayed
request with no response within 32 seconds removes the view. Loading failures,
unavailable resources/origins and timeouts show the text result and "View
unavailable"; view work does not block Stop or sending another message. A normal
JSON-RPC error, such as a model-only tool refusal, stays inside the view. Fetching
new data for a reused view has a 32-second deadline: failure or timeout logs a
warning and keeps the last delivered data. Newer updates cancel older fetches,
and late responses cannot replace newer data.

Views can send text-only `ui/message` requests directly as normal user messages
of the signed-in viewer. Text blocks are joined with a blank line. Messages must
be nonempty after trimming, at most 4000 characters, and cannot start with `/`.
Each app view may reserve one send every 2 seconds and at most 10 in 10 minutes.
The limit survives expand/collapse and transcript remounts, resets on session
change, and is not shared across tabs or persisted across reloads. Refusals return
`-32000` with a short reason; malformed or non-text content returns `-32602`.
Hosts without a message callback omit the capability and return `-32601`.

A view message queues while the agent streams in queue mode; other busy modes
refuse it without interrupting the run. History loading, uploads, impersonation,
or another send preparing also refuse it. The host checks again after restoring
an archived chat or compacting context, including whether the session changed.
Success means local send handoff; a later transport failure uses the chat's usual
error display. Audit logs record outcome and length, never message text.

`ui/update-model-context` replaces the latest context of that session's app view.
Text blocks and optional structured JSON are supported; other valid content
blocks are ignored. Empty context clears the selection. Each update is limited
to 16 KiB of UTF-8 text and JSON; an invalid or oversized replacement keeps the
previous value. The gateway keeps at most 8 views per session and 1000 entries
overall, evicting the least recently updated. Context is memory-only and lost on
gateway restart or session deletion. Audit logs record size and outcome only.

The next newly started Pi or container run receives one marked context block per
view as model input, outside the transcript and canonical stored user message.
It is consumed only after the initial run succeeds without an abort; failures
keep it for a later run. Updates arriving during that run survive consumption.
Messages joining an active run do not inject or consume context. Thinking-level
retries reuse the same snapshot, and reviewer rewrites do not receive a new
context nudge. Model SDK session files
may retain the injected prompt, and the agent may quote it: consuming context
does not make the model forget it.

No device permissions are granted. The apps origin must have a different hostname from the
chat; a different port alone is insufficient. All servers' views share one apps
origin and its storage, separate from chat storage/cookies. CSP uses approved
origin lists and drops wildcards; see [configuration](configuration.md#mcp-apps).

The bootstrap uses a private ticket variant: the host sends
`ui/notifications/sandbox-resource-ready` with empty HTML and the bootstrap loads
the saved resource through its ticket. That bootstrap message is not literal MCP
Apps specification conformance. Two further deliberate extensions of the stable
spec are that `fullscreen` uses a side panel instead of the full window, and
reuse repeats `tool-input`/`tool-result` during one view lifetime (the stable spec
sends `tool-input` once; see [ext-apps #430](https://github.com/modelcontextprotocol/ext-apps/issues/430)).
Payload shapes follow SDK 1.7.5. Apps must handle repeated input and result events
to support reuse; the host currently has no per-server opt-out.

## Projects and board

Projects provide lifecycle views, editable pitch/spec documents, slice kanban, threads, activity, subagent runs, and Space integration. Board home provides a full-width canvas with local Scratchpad and Project lifecycle tabs, project projections, and worktree status.

Project detail:

- Pitch uses `PITCH.md`; legacy README body may be fallback.
- Slice specs use `SPECS.md`; tasks, validation, and thread stay separate.
- Agent tab shows scoped subagent runs, their logs, and follow-up messages.
- Changes tab displays Space queue, diffs, commits, rebase/conflict, and integration actions.

See [Projects](projects.md).

## Optional routes

Optional route bundles register under `apps/web/src/extensions/*/routes.tsx`. Core `App.tsx` must not import board/projects modules directly. New extension UI should declare capability/config routes and remain buildable when package is absent.

## Remote web development

Vite can proxy UI on one machine to gateway on another. See [Development](development.md). For end-user remote access, use secure self-hosting path instead of dev proxy; see [Self-hosting](self-hosting.md).

Vite preview and packaged desktop serve the web shell with the same Content-Security-Policy and `Referrer-Policy: no-referrer`. Preserve both headers in any reverse proxy in front of preview. Use an uploaded avatar rather than a custom external avatar URL on these surfaces; Google profile photos on `*.googleusercontent.com` still load.

Web Markdown views that support inline images load same-origin images and show external image references as alt text or filenames. User messages, shared transcripts, and room Markdown file previews show image references as text. Boards and project or slice documents use clickable filenames instead of embedding images.

MCP Markdown file previews keep inline equations, self-contained SVG diagrams, and embedded data images. External Markdown images appear as alt text or filenames. `DashboardKit.md` is separate: the dashboard content security policy blocks remote images, but the renderer does not substitute filename text.
