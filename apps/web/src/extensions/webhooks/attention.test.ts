// @vitest-environment jsdom
import { batch, createRoot, createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { fetchWebhooks, type WebhookCredentials } from "../../api/webhooks";
import { createWebhookAttention } from "./attention";

vi.mock("../../api/webhooks", () => ({ fetchWebhooks: vi.fn() }));

const waiting: WebhookCredentials = {
  name: "triage", enabled: false, pendingApproval: true, credentialMode: "team",
  url: "https://studio-mac.example.test/hooks/scribe/triage",
};
const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0));
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  vi.resetAllMocks();
});

function mount(refreshOpen = () => false) {
  return createRoot((cleanup) => {
    dispose = cleanup;
    const [agent, setAgent] = createSignal<string | undefined>("scribe");
    const [gateway, setGateway] = createSignal<string>();
    const [working, setWorking] = createSignal(false);
    const attention = createWebhookAttention(agent, gateway, working, refreshOpen);
    return { ...attention, setAgent, setGateway, setWorking };
  });
}

it("counts only actionable waiting webhooks and replaces them from a panel change", async () => {
  vi.mocked(fetchWebhooks).mockResolvedValue([
    waiting,
    { ...waiting, name: "active", enabled: true },
    { ...waiting, name: "disabled", pendingApproval: false },
    { ...waiting, name: "private", credentialMode: "owner", url: undefined },
  ]);
  const attention = mount();
  await nextTick();
  expect(attention.waitingCount()).toBe(1);

  attention.replaceList([{ ...waiting, enabled: true }]);
  expect(attention.waitingCount()).toBe(0);
  expect(fetchWebhooks).toHaveBeenCalledTimes(1);
});

it("refreshes on run completion and lets an open list own the request", async () => {
  vi.mocked(fetchWebhooks).mockResolvedValueOnce([]).mockResolvedValueOnce([waiting]);
  const refreshOpen = vi.fn(() => false);
  const attention = mount(refreshOpen);
  await nextTick();
  attention.setWorking(true);
  await nextTick();
  expect(fetchWebhooks).toHaveBeenCalledTimes(1);

  attention.setWorking(false);
  await nextTick();
  expect(attention.waitingCount()).toBe(1);

  refreshOpen.mockReturnValue(true);
  attention.setWorking(true);
  await nextTick();
  attention.setWorking(false);
  await nextTick();
  expect(refreshOpen).toHaveBeenCalledTimes(2);
  expect(fetchWebhooks).toHaveBeenCalledTimes(2);
});

it("drops a prior agent's answer and clears the count after a failed read", async () => {
  let finishPrevious!: (list: WebhookCredentials[]) => void;
  vi.mocked(fetchWebhooks)
    .mockReturnValueOnce(new Promise((resolve) => { finishPrevious = resolve; }))
    .mockResolvedValueOnce([waiting, { ...waiting, name: "second" }])
    .mockRejectedValueOnce(new Error("timed out"));
  const attention = mount();
  await nextTick();

  batch(() => {
    attention.setGateway("east");
    attention.setAgent("agent@east");
  });
  await nextTick();
  expect(fetchWebhooks).toHaveBeenLastCalledWith("agent@east", "east");
  expect(attention.waitingCount()).toBe(2);

  finishPrevious([waiting]);
  await nextTick();
  expect(attention.waitingCount()).toBe(2);

  attention.setWorking(true);
  await nextTick();
  attention.setWorking(false);
  await nextTick();
  expect(attention.waitingCount()).toBe(0);
});
