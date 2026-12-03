// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { render } from "solid-js/web";

window.matchMedia = () => ({ matches: false }) as MediaQueryList;

const fetchDurableChat = vi.fn();
const fetchLegacyChat = vi.fn();
vi.mock("../../api/legacy-sessions", () => ({
  fetchDurableChat, fetchLegacyChat, continueLegacyChat: vi.fn(),
}));
vi.mock("@solidjs/router", () => ({
  useLocation: () => ({ hash: "" }),
  useNavigate: () => vi.fn(),
}));

const { LegacyChatViewer } = await import("./LegacyChatViewer");

afterEach(() => { document.body.innerHTML = ""; vi.clearAllMocks(); });

const messages = [
  { role: "user", content: [{ type: "text", text: "Check the seedlings." }], timestamp: 1 },
  { role: "assistant", content: [{ type: "text", text: "The seedlings are ready." }], timestamp: 2 },
];

it("shows a Durable chat read-only after a rollback, with no composer and no Continue action", async () => {
  fetchDurableChat.mockResolvedValue({ agentId: "pilot", sessionId: "durable-main", title: "", archived: false, messages });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const dispose = render(() => <LegacyChatViewer agentId="pilot" sessionId="durable-main" durable />, container);
  await vi.waitFor(() => expect(container.textContent).toContain("The seedlings are ready."));
  expect(container.textContent).toContain("Durable chat, read-only");
  expect(container.textContent).toContain("Check the seedlings.");
  expect(container.querySelector("textarea, [contenteditable]")).toBeNull();
  expect(Array.from(container.querySelectorAll("button")).map((button) => button.textContent)).not.toContain("Continue");
  expect(fetchLegacyChat).not.toHaveBeenCalled();
  dispose();
});

it("keeps the Continue action on an older chat in the Durable shell", async () => {
  fetchLegacyChat.mockResolvedValue({ agentId: "pilot", sessionId: "old", title: "Old plan", archived: false, messages });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const dispose = render(() => <LegacyChatViewer agentId="pilot" sessionId="old" />, container);
  await vi.waitFor(() => expect(container.textContent).toContain("Older chat, read-only"));
  expect(Array.from(container.querySelectorAll("button")).map((button) => button.textContent)).toContain("Continue");
  dispose();
});
