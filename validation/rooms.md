# Durable Rooms browser validation

Use [the E2E playbook](../docs/validation_e2e.md) with Chrome through buu. Run
`pnpm dev` with a separate isolated `YOPLAI_HOME` for single-user, multi-user,
and a single-user gateway linked to the multi-user gateway. Seed a Pilot agent
on each gateway with a local deterministic streaming model. Give the
multi-user gateway three dummy accounts with owner, Can edit, and Can chat access.

| Scenario | Check | Evidence |
| --- | --- | --- |
| Single-user | Enable Durable, create a room with Pilot, pin it, and open the Room panel. Verify the panel omits People and Share. | Sidebar and panel DOM, screenshot. |
| Live mentions | Send two messages with Pilot mentions while the model is held. Observe Received, Working, and Replied. Open both live and finished traces. | Room feed frames, pill and trace DOM. |
| Run controls | Start runs as Can edit. Check the Can chat lock, then stop one run as the starter and one as the owner. Cancel a received mention as its author. | DOM, room feed and stop responses. |
| Context | Save instructions and notes, including an authored note and a legacy dated note. Upload and download a shared file. | Panel DOM, saved texts and downloaded bytes. |
| Sharing | Share with Can edit and Can chat. Verify View only for Can chat, 403 on a write, and 404 for an outsider. Leave with and without general access, and delete as the owner. | Dialog and role DOM, authenticated route responses. |
| Linked gateway | From the local gateway, create an empty room. Verify the default is the linked multi-user gateway and that the route, list, feed, and owner controls use it. | New room dialog screenshot and qualified watch. |
| Responsive | At phone width open the Room sheet in light and dark themes. Check a mention and its card buttons have at least 44 px tap targets. | Screenshots and measured DOM bounds. |
| Opt-out | Disable Durable and open both local and linked room URLs. Verify redirect to home. | Browser URL and legacy sidebar DOM. |

Keep proof under the issue workspace's `validation/` directory. Exclude
cookies and credentials.
