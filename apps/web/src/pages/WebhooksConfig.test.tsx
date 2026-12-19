// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getByRole, queryByRole } from "@testing-library/dom";
import { render } from "solid-js/web";
import { createSignal, type JSX } from "solid-js";

const { fetchWebhooksMock, updateWebhookMock, createWebhookMock, deleteWebhookMock, rotateWebhookMock, fetchAgentsMock, fetchAgentExtensionsMock, session, route } = vi.hoisted(
  () => ({
    fetchWebhooksMock: vi.fn(),
    updateWebhookMock: vi.fn(),
    createWebhookMock: vi.fn(),
    deleteWebhookMock: vi.fn(),
    rotateWebhookMock: vi.fn(),
    fetchAgentsMock: vi.fn(),
    fetchAgentExtensionsMock: vi.fn(),
    route: { agentId: undefined as (() => string) | undefined },
    session: {
      user: { id: "alice", role: "user" } as {
        id: string;
        role: string;
      } | null,
    },
  })
);

vi.mock("@solidjs/router", () => ({
  useParams: () => ({
    get agentId() {
      return route.agentId?.() ?? "scribe";
    },
  }),
  A: (props: { href: string; children?: JSX.Element }) => (
    <a href={props.href}>{props.children}</a>
  ),
}));
vi.mock("../components/LeftNavShell", () => ({
  LeftNavShell: (props: { children?: JSX.Element }) => (
    <div>{props.children}</div>
  ),
}));
vi.mock("../auth/client", () => ({
  useSession: () => () => ({
    data: session.user ? { user: session.user } : null,
  }),
}));
vi.mock("../api/webhooks", () => ({
  fetchWebhooks: fetchWebhooksMock,
  updateWebhook: updateWebhookMock,
  createWebhook: createWebhookMock,
  deleteWebhook: deleteWebhookMock,
  rotateWebhook: rotateWebhookMock,
}));
vi.mock("../api/agents", () => ({ fetchAgents: fetchAgentsMock }));
vi.mock("../api/extensions", () => ({ fetchAgentExtensions: fetchAgentExtensionsMock }));

import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../lib/capabilities";
import WebhooksConfigPage from "../extensions/webhooks/WebhooksRoute";
import { WebhooksBody } from "./WebhooksConfig";

let container: HTMLElement;
let dispose: (() => void) | undefined;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const WEBHOOK_URL = "https://example.test/hooks/scribe/triage";
const radio = (name: string) =>
  Array.from(
    container.querySelectorAll<HTMLButtonElement>('[role="radio"]')
  ).find((button) => button.textContent === name)!;
const checked = (name: string) =>
  radio(name).getAttribute("aria-checked") === "true";
const toggle = () =>
  container.querySelector<HTMLButtonElement>('[role="switch"]')!;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  setCapabilitiesForTests({ multiUser: true });
  session.user = { id: "alice", role: "user" };
  route.agentId = undefined;
  fetchWebhooksMock.mockReset().mockResolvedValue([
    {
      name: "triage",
      enabled: true,
      url: WEBHOOK_URL,
      credentialMode: "team",
    },
  ]);
  fetchAgentExtensionsMock.mockReset().mockResolvedValue([{ id: "webhooks", canConfigureTeam: true }]);
  createWebhookMock.mockReset();
  deleteWebhookMock.mockReset().mockResolvedValue(undefined);
  rotateWebhookMock.mockReset();
  fetchAgentsMock.mockReset().mockResolvedValue([{ id: "scribe", name: "Iris" }]);
  updateWebhookMock.mockReset().mockResolvedValue({
    name: "triage",
    enabled: true,
    url: WEBHOOK_URL,
    credentialMode: "owner",
    ownerUserId: "alice",
  });
});
afterEach(() => {
  resetCapabilitiesForTests();
  dispose?.();
  dispose = undefined;
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("WebhooksConfigPage", () => {
  it("shows provenance and the outcome of the latest delivery", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 19, 21));
    fetchAgentsMock.mockResolvedValue([{ id: "scribe", name: "Pif" }]);
    fetchWebhooksMock.mockResolvedValue([{
      name: "triage", enabled: true, credentialMode: "team", url: WEBHOOK_URL,
      askedBy: { at: new Date(2026, 11, 19, 20, 5).toISOString(), conversation: "main" },
      lastCall: { at: new Date(2026, 11, 18, 19, 15).toISOString(), outcome: "refused", reason: "bad_signature" },
    }]);
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(container.textContent).toContain("Asked byPif, in Main · today 8:05 PM");
    expect(container.textContent).toContain("Last callyesterday 7:15 PM · Refused · signature didn't match");
  });

  it.each([
    [{ conversation: "thread:ledger" }, "in Ledger review"],
    [{ conversation: "thread:deleted" }, "in a thread"],
    [{ conversation: "room:finance/thread:one" }, "in a room"],
    [{ source: "slack" }, "in Slack"],
    [{ userId: "bob", userDisplayName: "Bob", source: "slack" }, "for Bob"],
  ])("labels webhook attribution from %j", async (askedBy, label) => {
    const threadList = vi.fn(async () => Response.json([{ id: "ledger", title: "Ledger review" }]));
    vi.stubGlobal("fetch", threadList);
    fetchWebhooksMock.mockResolvedValue([{
      name: "triage", enabled: true, credentialMode: "team", url: WEBHOOK_URL,
      askedBy: { at: "2025-11-30T22:14:00.000Z", ...askedBy },
    }]);
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(container.textContent).toContain(`Asked byIris, ${label} · `);
    expect(threadList.mock.calls).toHaveLength("conversation" in askedBy && askedBy.conversation.startsWith("thread:") ? 1 : 0);
  });

  it.each([
    ["running", undefined, "Running"],
    ["done", undefined, "Done"],
    ["failed", undefined, "Failed"],
    ["stopped", undefined, "Stopped"],
    ["skipped", undefined, "Skipped"],
    ["skipped", "duplicate", "Skipped · duplicate delivery"],
    ["refused", "too_large", "Refused · too large"],
    ["refused", "owner_missing", "Refused · owner missing"],
    ["refused", "owner_needs_multi_user", "Refused · needs multi-user mode"],
    [undefined, undefined, ""],
  ])("shows last call with outcome %s and reason %s", async (outcome, reason, label) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 19, 21));
    fetchWebhooksMock.mockResolvedValue([{
      name: "triage", enabled: true, credentialMode: "team", url: WEBHOOK_URL,
      lastCall: { at: new Date(2026, 11, 19, 20, 5).toISOString(), outcome, reason },
    }]);
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(container.querySelector("dd")?.textContent).toBe(`today 8:05 PM${label ? ` · ${label}` : ""}`);
    expect(container.textContent).not.toContain("Asked by");
  });

  it("reads a linked agent's webhooks through its gateway", async () => {
    route.agentId = () => "agent@east";
    fetchAgentsMock.mockResolvedValue([{ id: "agent@east", name: "Cedar", gateway: "east" }]);
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(fetchWebhooksMock).toHaveBeenCalledWith("agent@east", "east");
    expect(getByRole(container, "heading", { name: "1 webhook" })).toBeTruthy();
    expect(container.textContent).toContain("starts a run of Cedar with the prompt you set");
    expect(container.textContent).not.toContain("Asked by");
    expect(container.textContent).not.toContain("Last call");
  });

  it("counts visible webhooks and offers Add when the requester can create", async () => {
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(getByRole(container, "heading", { name: "1 webhook" })).toBeTruthy();
    expect(getByRole(container, "button", { name: "Add webhook" })).toBeTruthy();
  });
  it("hides ownership choices and toggles a single-user webhook without changing its stored mode", async () => {
    setCapabilitiesForTests({ multiUser: false });
    session.user = null;
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();

    expect(queryByRole(container, "radiogroup")).toBeNull();
    expect(container.textContent).not.toContain("Choose whose connections");
    expect(container.textContent).not.toContain("Mine requires");
    getByRole(container, "switch", { name: "Enable triage webhook" }).click();
    expect(updateWebhookMock).toHaveBeenCalledWith("scribe", "triage", { enabled: false }, undefined);
  });

  it("shows the URL and allows edits for an existing Mine webhook in single-user mode", async () => {
    setCapabilitiesForTests({ multiUser: false });
    session.user = null;
    fetchWebhooksMock.mockResolvedValue([
      { name: "triage", enabled: true, url: WEBHOOK_URL, credentialMode: "owner", ownerUserId: "previous-owner" },
    ]);
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();

    expect(getByRole(container, "button", { name: "Copy URL for triage" })).toBeDefined();
    expect(queryByRole(container, "radiogroup")).toBeNull();
    getByRole(container, "switch", { name: "Enable triage webhook" }).click();
    expect(updateWebhookMock).toHaveBeenCalledWith("scribe", "triage", { enabled: false }, undefined);
  });

  it("lets a signed-in user run a Team webhook as Mine", async () => {
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(container.querySelector("h1")?.textContent).toBe("Webhooks");
    expect(checked("Team")).toBe(true);
    radio("Mine").click();
    await settle();
    expect(updateWebhookMock).toHaveBeenCalledWith("scribe", "triage", {
      credentialMode: "owner",
    }, undefined);
    expect(checked("Mine")).toBe(true);
    expect(container.textContent).toContain("Owned by you");
  });
  it.each(["user", "superadmin"])(
    "keeps another owner's webhook read-only for %s",
    async (role) => {
      session.user = { id: "alice", role };
      fetchWebhooksMock.mockResolvedValue([
        {
          name: "triage",
          enabled: true,
          url: WEBHOOK_URL,
          credentialMode: "owner",
          ownerUserId: "bob",
          ownerDisplayName: "Bob",
        },
      ]);
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      expect(container.textContent).toContain("Owned by Bob");
      for (const control of container.querySelectorAll<HTMLButtonElement>(
        '[role="radio"]'
      )) {
        expect(control.disabled).toBe(true);
        control.click();
      }
      expect(updateWebhookMock).not.toHaveBeenCalled();
    }
  );

  it("hides the URL and actions on another owner's webhook", async () => {
    fetchWebhooksMock.mockResolvedValue([
      {
        name: "triage",
        enabled: true,
        url: WEBHOOK_URL,
        credentialMode: "owner",
        ownerUserId: "bob",
        ownerDisplayName: "Bob",
      },
    ]);
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(toggle().disabled).toBe(true);
    expect(toggle().title).toBe("Only the owner can change this webhook");
    toggle().click();
    expect(updateWebhookMock).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Webhook URL for triage"]'
      )?.value
    ).toBeUndefined();
    expect(container.querySelector(".wh-more")).toBeNull();
  });

  it("lets a member create Mine but hides Team actions", async () => {
    fetchAgentExtensionsMock.mockResolvedValue([{ id: "webhooks", canConfigureTeam: false }]);
    fetchWebhooksMock.mockResolvedValue([{ name: "triage", enabled: true, credentialMode: "team" }]);
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(toggle().disabled).toBe(true);
    expect(container.querySelector(".wh-more")).toBeNull();
    expect(queryByRole(container, "textbox", { name: "Webhook URL for triage" })).toBeNull();
    getByRole(container, "button", { name: /Add webhook/ }).click();
    expect(getByRole(document.body, "dialog")).toBeTruthy();
    const modes = Array.from(getByRole(document.body, "dialog").querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(modes[0].getAttribute("aria-checked")).toBe("true");
    expect(modes[1].disabled).toBe(true);
  });

  it("lists Mine before Team", async () => {
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    const labels = Array.from(container.querySelectorAll('[role="radio"]')).map(
      (button) => button.textContent
    );
    expect(labels).toEqual(["Mine", "Team"]);
  });

  it("turns a webhook off with the switch", async () => {
    updateWebhookMock.mockResolvedValue({
      name: "triage",
      enabled: false,
      url: WEBHOOK_URL,
      credentialMode: "team",
    });
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(toggle().getAttribute("aria-label")).toBe("Enable triage webhook");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    toggle().click();
    await settle();
    expect(updateWebhookMock).toHaveBeenCalledWith("scribe", "triage", {
      enabled: false,
    }, undefined);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("Disabled");
  });

  it("approves a pending webhook named constructor", async () => {
    const pendingHook = { name: "constructor", enabled: false, pendingApproval: true, url: WEBHOOK_URL, credentialMode: "team" };
    fetchWebhooksMock.mockResolvedValue([pendingHook]);
    updateWebhookMock.mockResolvedValue({ ...pendingHook, enabled: true, pendingApproval: false });
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("Waiting for approval");
    toggle().click();
    await settle();
    expect(updateWebhookMock).toHaveBeenCalledWith("scribe", "constructor", { enabled: true }, undefined);
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).not.toContain("Waiting for approval");
  });

  it("shows the URL and copies it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Webhook URL for triage"]'
    )!;
    expect(input.value).toBe(WEBHOOK_URL);
    expect(input.readOnly).toBe(true);
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Copy URL for triage"]'
      )!
      .click();
    await settle();
    expect(writeText).toHaveBeenCalledWith(WEBHOOK_URL);
    expect(getByRole(container, "status").textContent).toBe("Copied");
  });

  it("disables both modes and explains why without an authenticated user", async () => {
    session.user = null;
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(radio("Mine").disabled).toBe(true);
    expect(radio("Team").disabled).toBe(true);
    expect(container.textContent).toContain(
      "Mine requires an authenticated user in multi-user mode."
    );
    radio("Mine").click();
    expect(updateWebhookMock).not.toHaveBeenCalled();
  });

  it("keeps the saved mode and disables duplicate edits while saving", async () => {
    let resolveUpdate!: (value: unknown) => void;
    updateWebhookMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        })
    );
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    radio("Mine").click();
    await settle();
    expect(radio("Team").disabled).toBe(true);
    expect(radio("Mine").disabled).toBe(true);
    resolveUpdate({
      name: "triage",
      enabled: true,
      url: WEBHOOK_URL,
      credentialMode: "owner",
      ownerUserId: "alice",
    });
    await settle();
    expect(radio("Mine").disabled).toBe(false);
    expect(checked("Mine")).toBe(true);
  });

  it("blocks the switch while a mode save is in flight", async () => {
    let resolveUpdate!: (value: unknown) => void;
    updateWebhookMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        })
    );
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    radio("Mine").click();
    await settle();
    expect(toggle().disabled).toBe(true);
    toggle().click();
    expect(updateWebhookMock).toHaveBeenCalledTimes(1);
    resolveUpdate({
      name: "triage",
      enabled: true,
      url: WEBHOOK_URL,
      credentialMode: "owner",
      ownerUserId: "alice",
    });
    await settle();
    expect(toggle().disabled).toBe(false);
  });

  it("blocks Runs with while a switch save is in flight", async () => {
    let resolveUpdate!: (value: unknown) => void;
    updateWebhookMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        })
    );
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    toggle().click();
    await settle();
    expect(radio("Mine").disabled).toBe(true);
    expect(radio("Team").disabled).toBe(true);
    radio("Mine").click();
    expect(updateWebhookMock).toHaveBeenCalledTimes(1);
    resolveUpdate({
      name: "triage",
      enabled: false,
      url: WEBHOOK_URL,
      credentialMode: "team",
    });
    await settle();
    expect(radio("Mine").disabled).toBe(false);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
  });

  it("shows a failed save, keeps Team selected, and allows a retry", async () => {
    updateWebhookMock.mockRejectedValueOnce(
      new Error("Connection lost. Try again.")
    );
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    radio("Mine").click();
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Connection lost. Try again."
    );
    expect(checked("Team")).toBe(true);
    expect(radio("Mine").disabled).toBe(false);
    radio("Mine").click();
    await settle();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(checked("Mine")).toBe(true);
  });

  it("shows loading, reports a failed load, and reloads on Retry", async () => {
    let rejectLoad!: (error: Error) => void;
    fetchWebhooksMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectLoad = reject;
        })
    );
    dispose = render(() => <WebhooksConfigPage />, container);
    expect(container.textContent).toContain("Loading webhooks…");
    rejectLoad(new Error("Webhooks unavailable. Try again."));
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Webhooks unavailable. Try again."
    );
    Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent === "Retry")!
      .click();
    await settle();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(checked("Team")).toBe(true);
  });

  it("explains an empty webhook list", async () => {
    fetchWebhooksMock.mockResolvedValue([]);
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(container.textContent).toContain("No webhooks yet");
    expect(Array.from(container.querySelectorAll("button")).filter((button) => button.textContent?.includes("Add webhook"))).toHaveLength(1);
    expect(container.textContent).not.toContain("agent.yaml");
    expect(container.querySelector('[role="radio"]')).toBeNull();
  });

  it("releases a timed-out save and lets the user retry", async () => {
    vi.useFakeTimers();
    const actual =
      await vi.importActual<typeof import("../api/webhooks")>(
        "../api/webhooks"
      );
    updateWebhookMock.mockImplementation(actual.updateWebhook);
    const request = vi
      .fn()
      .mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError"))
            );
          })
      )
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            name: "triage",
            enabled: true,
            url: WEBHOOK_URL,
            credentialMode: "owner",
            ownerUserId: "alice",
          })
        )
      );
    vi.stubGlobal("fetch", request);
    dispose = render(() => <WebhooksConfigPage />, container);
    await vi.advanceTimersByTimeAsync(0);
    radio("Mine").click();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Updating webhook timed out. Try again."
    );
    expect(radio("Mine").disabled).toBe(false);
    radio("Mine").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(checked("Mine")).toBe(true);
    expect(request).toHaveBeenLastCalledWith(
      "/api/agents/scribe/webhooks/triage",
      expect.objectContaining({
        method: "PATCH",
        body: '{"credentialMode":"owner"}',
        credentials: "include",
      })
    );
  });

  it("times out a stalled load and lets Retry load the list", async () => {
    vi.useFakeTimers();
    const actual =
      await vi.importActual<typeof import("../api/webhooks")>(
        "../api/webhooks"
      );
    fetchWebhooksMock.mockImplementation(actual.fetchWebhooks);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementationOnce(
          (_url: string, init: RequestInit) =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener("abort", () =>
                reject(new DOMException("Aborted", "AbortError"))
              );
            })
        )
        .mockResolvedValue(
          new Response(
            JSON.stringify([
              {
                name: "triage",
                enabled: true,
                url: WEBHOOK_URL,
                credentialMode: "team",
              },
            ])
          )
        )
    );
    dispose = render(() => <WebhooksConfigPage />, container);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Loading webhooks timed out. Try again."
    );
    Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent === "Retry")!
      .click();
    await vi.advanceTimersByTimeAsync(0);
    expect(checked("Team")).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("ignores a previous agent's pending save after navigation", async () => {
    const [agentId, setAgentId] = createSignal("scribe");
    route.agentId = agentId;
    let resolveUpdate!: (value: unknown) => void;
    updateWebhookMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        })
    );
    fetchWebhooksMock
      .mockResolvedValueOnce([
        {
          name: "triage",
          enabled: true,
          url: WEBHOOK_URL,
          credentialMode: "team",
        },
      ])
      .mockResolvedValue([
        {
          name: "triage",
          enabled: true,
          url: WEBHOOK_URL,
          credentialMode: "owner",
          ownerUserId: "bob",
          ownerDisplayName: "Bob",
        },
      ]);
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    radio("Mine").click();
    setAgentId("archive");
    await settle();
    expect(container.textContent).toContain("Owned by Bob");
    resolveUpdate({
      name: "triage",
      enabled: true,
      url: WEBHOOK_URL,
      credentialMode: "owner",
      ownerUserId: "alice",
    });
    await settle();
    expect(container.textContent).toContain("Owned by Bob");
    expect(container.textContent).not.toContain("Owned by you");
    expect(radio("Mine").disabled).toBe(true);
    expect(container.querySelector("a")?.getAttribute("href")).toBe(
      "/agents/archive/edit"
    );
  });

  it("lets the owner switch back to Team", async () => {
    fetchWebhooksMock.mockResolvedValue([
      {
        name: "triage",
        enabled: true,
        url: WEBHOOK_URL,
        credentialMode: "owner",
        ownerUserId: "alice",
      },
    ]);
    updateWebhookMock.mockResolvedValue({
      name: "triage",
      enabled: true,
      url: WEBHOOK_URL,
      credentialMode: "team",
    });
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    radio("Team").click();
    await settle();
    expect(updateWebhookMock).toHaveBeenCalledWith("scribe", "triage", {
      credentialMode: "team",
    }, undefined);
    expect(checked("Team")).toBe(true);
    expect(container.textContent).not.toContain("Owned by");
  });
  it("labels a missing owner without claiming anonymous ownership", async () => {
    session.user = null;
    fetchWebhooksMock.mockResolvedValue([
      {
        name: "triage",
        enabled: true,
        url: WEBHOOK_URL,
        credentialMode: "owner",
      },
    ]);
    dispose = render(() => <WebhooksConfigPage />, container);
    await settle();
    expect(container.textContent).toContain("Owner missing");
    expect(container.textContent).not.toContain("Owned by you");
    expect(radio("Team").disabled).toBe(true);
    expect(radio("Mine").disabled).toBe(true);
  });

  describe("add, edit and delete", () => {
    const body = () => document.body;
    const byText = (selector: string, text: string) =>
      Array.from(body().querySelectorAll<HTMLElement>(selector)).find((el) => el.textContent?.trim() === text);
    const click = async (el: HTMLElement | undefined) => {
      expect(el).toBeDefined();
      el!.click();
      await settle();
    };
    const typeInto = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const field = <T extends HTMLElement>(selector: string) => body().querySelector<T>(selector)!;
    const NEW_URL = "https://example.test/hooks/scribe/deploys/s3cret";
    const hook = (extra: Record<string, unknown> = {}) => ({
      name: "triage",
      enabled: true,
      url: WEBHOOK_URL,
      credentialMode: "team",
      prompt: "Summarise $WEBHOOK_PAYLOAD",
      langfuseTracing: false,
      maxPayloadSize: 1048576,
      verification: null,
      hasSigningSecret: false,
      ...extra,
    });
    const openMenu = async (name = "triage") => click(body().querySelector<HTMLElement>(`[aria-label="More actions for ${name}"]`)!);

    it("shows the agent's name in the description and an empty state with an Add button", async () => {
      fetchWebhooksMock.mockResolvedValue([]);
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      expect(container.textContent).toContain("Each call to it starts a run of Iris with the prompt you set.");
      expect(container.textContent).toContain("start Iris when something happens");
      expect(Array.from(container.querySelectorAll("button")).filter((b) => b.textContent?.includes("Add webhook"))).toHaveLength(1);
    });

    it("falls back to the raw agent id when the agent has no name", async () => {
      fetchAgentsMock.mockResolvedValue([]);
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      expect(container.textContent).toContain("starts a run of scribe with");
    });

    it("rejects a bad name and an empty prompt under their fields and keeps what was typed", async () => {
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await click(byText("button", "Add webhook"));
      typeInto(field("#wh-name"), "github:push");
      await click(Array.from(body().querySelectorAll<HTMLElement>(".wh-dialog-actions button")).pop());
      expect(createWebhookMock).not.toHaveBeenCalled();
      expect(body().textContent).toContain("Use letters, digits, - and _ only. No “:”.");
      expect(body().textContent).toContain("Write a prompt.");
      expect(field<HTMLInputElement>("#wh-name").value).toBe("github:push");
      expect(field("#wh-name").getAttribute("aria-invalid")).toBe("true");
    });

    it("previews the URL while typing the name and creates the webhook, then shows the URL", async () => {
      createWebhookMock.mockResolvedValue(hook({ name: "deploys", url: NEW_URL }));
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await click(byText("button", "Add webhook"));
      expect(field(".wh-preview").textContent).toBe("…/hooks/scribe/name/…");
      typeInto(field("#wh-name"), "deploys");
      expect(field(".wh-preview").textContent).toBe("…/hooks/scribe/deploys/…");
      typeInto(field("#wh-prompt"), "Post a note about $WEBHOOK_PAYLOAD");
      await click(Array.from(body().querySelectorAll<HTMLElement>(".wh-dialog-actions button")).pop());
      expect(createWebhookMock).toHaveBeenCalledWith(
        "scribe",
        { name: "deploys", prompt: "Post a note about $WEBHOOK_PAYLOAD", credentialMode: "team" },
        undefined
      );
      expect(body().textContent).toContain("“deploys” is on");
      expect(field<HTMLInputElement>(".wh-big-url input").value).toBe(NEW_URL);
      await click(byText("button", "Done"));
      expect(body().querySelector('[role="dialog"]')).toBeNull();
      expect(body().querySelector('input[aria-label="Webhook URL for deploys"]')).not.toBeNull();
    });

    it("sends the size in bytes, a signing secret, a setup check and the Langfuse choice", async () => {
      setCapabilitiesForTests({ multiUser: false, extensions: { langfuse: true } });
      session.user = null;
      createWebhookMock.mockResolvedValue(hook({ name: "deploys", url: NEW_URL }));
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await click(byText("button", "Add webhook"));
      typeInto(field("#wh-name"), "deploys");
      typeInto(field("#wh-prompt"), "Go");
      field<HTMLInputElement>('.wh-check input').click();
      await click(byText("button", "Advanced Signing secret, setup check, size limit"));
      typeInto(field("#wh-secret"), "whsec_123");
      await click(getByRole(body(), "button", { name: "Where the check field is" }));
      await click(getByRole(body(), "option", { name: "Payload" }));
      typeInto(field('input[aria-label="Field name"]'), "verification_token");
      typeInto(field("#wh-size"), "2");
      await click(Array.from(body().querySelectorAll<HTMLElement>(".wh-dialog-actions button")).pop());
      expect(createWebhookMock).toHaveBeenCalledWith(
        "scribe",
        {
          name: "deploys",
          prompt: "Go",
          langfuseTracing: false,
          maxPayloadSize: 2048,
          verification: { location: "payload", fieldName: "verification_token" },
          signingSecret: "whsec_123",
        },
        undefined
      );
    });

    it("shows a server error under the field it names", async () => {
      createWebhookMock.mockRejectedValue(Object.assign(new Error("A webhook named deploys already exists."), { field: "name" }));
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await click(byText("button", "Add webhook"));
      typeInto(field("#wh-name"), "deploys");
      typeInto(field("#wh-prompt"), "Go");
      await click(Array.from(body().querySelectorAll<HTMLElement>(".wh-dialog-actions button")).pop());
      expect(field("#wh-name-note").textContent).toBe("A webhook named deploys already exists.");
      expect(field<HTMLTextAreaElement>("#wh-prompt").value).toBe("Go");
    });

    it("hides the Langfuse checkbox when the extension is off and shows it when on", async () => {
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await click(byText("button", "Add webhook"));
      expect(body().textContent).not.toContain("Trace runs in Langfuse");
      await click(byText("button", "Cancel"));
      setCapabilitiesForTests({ multiUser: true, extensions: { langfuse: true } });
      await settle();
      await click(byText("button", "Add webhook"));
      expect(body().textContent).toContain("Trace runs in Langfuse");
      expect(field<HTMLInputElement>(".wh-check input").checked).toBe(true);
    });

    it("opens Edit from the name with the saved values, never a secret, and saves a patch", async () => {
      fetchWebhooksMock.mockResolvedValue([hook({ hasSigningSecret: true, verification: { location: "header", fieldName: "x-check" }, maxPayloadSize: 2097152 })]);
      updateWebhookMock.mockResolvedValue(hook({ prompt: "New prompt" }));
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await click(byText("button.wh-name", "triage"));
      expect(body().textContent).toContain("Edit “triage”");
      expect(field<HTMLInputElement>("#wh-name").readOnly).toBe(true);
      expect(body().textContent).toContain("A webhook can’t be renamed.");
      expect(field<HTMLTextAreaElement>("#wh-prompt").value).toBe("Summarise $WEBHOOK_PAYLOAD");
      expect(body().textContent).toContain("Signing secret set");
      await click(body().querySelector<HTMLElement>(".wh-adv-toggle")!);
      expect(body().querySelector(".wh-secret-set .wh-ok")?.textContent).toBe("Set");
      expect(body().querySelector('input[type="password"]')).toBeNull();
      expect(field<HTMLInputElement>("#wh-size").value).toBe("2048");
      expect(field<HTMLInputElement>('input[aria-label="Field name"]').value).toBe("x-check");
      typeInto(field("#wh-prompt"), "New prompt");
      await click(byText("button", "Remove"));
      await click(byText("button", "Save"));
      expect(updateWebhookMock).toHaveBeenCalledWith(
        "scribe",
        "triage",
        {
          prompt: "New prompt",
          credentialMode: "team",
          maxPayloadSize: 2097152,
          verification: { location: "header", fieldName: "x-check" },
          signingSecret: "",
        },
        undefined
      );
      expect(body().querySelector('[role="dialog"]')).toBeNull();
    });

    it("adds a signing secret when editing an unsigned webhook", async () => {
      fetchWebhooksMock.mockResolvedValue([hook({ hasSigningSecret: false })]);
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await click(byText("button.wh-name", "triage"));
      await click(body().querySelector<HTMLElement>(".wh-adv-toggle")!);
      typeInto(field("#wh-secret"), "sample-signing-key");
      await click(byText("button", "Save"));
      expect(updateWebhookMock).toHaveBeenCalledWith("scribe", "triage", expect.objectContaining({ signingSecret: "sample-signing-key" }), undefined);
    });

    it("publishes the visible list after loading, toggling, creating and deleting", async () => {
      const first = hook({ enabled: false });
      const second = hook({ name: "deploys", url: NEW_URL });
      fetchWebhooksMock.mockResolvedValue([first]);
      updateWebhookMock.mockResolvedValue(hook());
      createWebhookMock.mockResolvedValue(second);
      const onListChange = vi.fn();
      dispose = render(() => <WebhooksBody agentId="scribe" onListChange={onListChange} />, container);
      await settle();
      expect(onListChange).toHaveBeenLastCalledWith([first]);
      await click(toggle());
      expect(onListChange).toHaveBeenLastCalledWith([hook()]);

      await click(byText("button", "Add webhook"));
      typeInto(field("#wh-name"), "deploys");
      typeInto(field("#wh-prompt"), "On deploy");
      await click(getByRole(getByRole(body(), "dialog"), "button", { name: "Add webhook" }));
      expect(onListChange).toHaveBeenLastCalledWith([hook(), second]);

      await click(byText("button", "Done"));
      await openMenu("deploys");
      await click(getByRole(body(), "menuitem", { name: "Delete…" }));
      await click(getByRole(getByRole(body(), "alertdialog"), "button", { name: "Delete webhook" }));
      expect(onListChange).toHaveBeenLastCalledWith([hook()]);
    });

    it("lists prompts and signing status only where available to the requester", async () => {
      fetchWebhooksMock.mockResolvedValue([
        hook({ hasSigningSecret: true }),
        hook({ name: "status", prompt: "Check status" }),
        hook({ name: "private", prompt: "Private instructions", url: undefined, credentialMode: "owner", ownerUserId: "bob" }),
      ]);
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      expect(getByRole(container, "heading", { name: "3 webhooks" })).toBeTruthy();
      expect(container.textContent).toContain("“Check status”");
      expect(container.textContent).toContain("“Summarise $WEBHOOK_PAYLOAD”");
      expect(container.textContent).not.toContain("Private instructions");
      expect(container.textContent?.match(/Set · checked before each run/g)).toHaveLength(1);
    });

    it("shows the review banner for a webhook waiting for approval and approves it with the switch", async () => {
      fetchWebhooksMock.mockResolvedValue([hook({ enabled: false, pendingApproval: true })]);
      updateWebhookMock.mockResolvedValue(hook({ enabled: true, pendingApproval: false }));
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      expect(container.textContent).toContain("Waiting for approval");
      expect(container.textContent).not.toContain("Disabled");
      expect(queryByRole(container, "textbox", { name: "Webhook URL for triage" })).toBeNull();
      expect(getByRole(container, "switch", { name: "Enable triage webhook" })).toBeTruthy();
      await openMenu();
      expect(getByRole(container, "menuitem", { name: "Delete…" })).toBeTruthy();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await click(byText("button", "Review"));
      expect(body().textContent).toContain("Check the prompt, then turn it on from the list.");
      await click(byText("button", "Cancel"));
      await click(toggle());
      expect(updateWebhookMock).toHaveBeenCalledWith("scribe", "triage", { enabled: true }, undefined);
      expect(container.textContent).not.toContain("Waiting for approval");
    });

    it("keeps another user's pending Mine webhook read-only, with owner line and no Review link", async () => {
      fetchWebhooksMock.mockResolvedValue([
        { name: "triage", enabled: false, pendingApproval: true, url: WEBHOOK_URL, credentialMode: "owner", ownerUserId: "bob", ownerDisplayName: "Bob" },
      ]);
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      expect(container.textContent).toContain("Waiting for approval");
      expect(container.textContent).toContain("Owned by Bob");
      expect(byText("button", "Review")).toBeUndefined();
      expect(container.querySelector("button.wh-name")).toBeNull();
      expect(container.querySelector(".wh-more")).toBeNull();
      expect(toggle().title).toBe("Only the owner can change this webhook");
    });

    it("regenerates the URL after a confirmation and shows the new one", async () => {
      rotateWebhookMock.mockResolvedValue(hook({ url: NEW_URL }));
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await openMenu();
      expect(Array.from(body().querySelectorAll('[role="menuitem"]')).map((i) => i.textContent)).toEqual(["Edit…", "Regenerate URL…", "Delete…"]);
      await click(byText('[role="menuitem"]', "Regenerate URL…"));
      expect(body().textContent).toContain("Regenerate the URL of “triage”?");
      expect(rotateWebhookMock).not.toHaveBeenCalled();
      await click(byText("button", "Regenerate URL"));
      expect(rotateWebhookMock).toHaveBeenCalledWith("scribe", "triage", undefined);
      expect(body().textContent).toContain("New URL for “triage”");
      expect(field<HTMLInputElement>(".wh-big-url input").value).toBe(NEW_URL);
      expect(body().textContent).not.toContain("copy it again");
      await click(byText("button", "Done"));
      expect(container.querySelector<HTMLInputElement>('input[aria-label="Webhook URL for triage"]')!.value).toBe(NEW_URL);
    });

    it("deletes after a confirmation with Cancel focused, naming Team in multi-user only", async () => {
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await openMenu();
      await click(byText('[role="menuitem"]', "Delete…"));
      expect(body().textContent).toContain("Delete “triage”?");
      expect(body().textContent).toContain("stops getting these events. It's a Team webhook, so this removes it for everyone. This can't be undone.");
      expect(document.activeElement?.textContent).toBe("Cancel");
      expect(deleteWebhookMock).not.toHaveBeenCalled();
      await click(byText("button", "Delete webhook"));
      expect(deleteWebhookMock).toHaveBeenCalledWith("scribe", "triage", undefined);
      expect(container.textContent).toContain("No webhooks yet");
      expect(container.querySelector(".wh-empty")?.querySelector("button")?.textContent).toContain("Add webhook");
    });

    it("keeps the dialog open with the error when a delete fails", async () => {
      deleteWebhookMock.mockRejectedValue(new Error("Only the owner can delete this webhook."));
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await openMenu();
      await click(byText('[role="menuitem"]', "Delete…"));
      await click(byText("button", "Delete webhook"));
      expect(body().querySelector('[role="alert"]')?.textContent).toBe("Only the owner can delete this webhook.");
      expect(container.querySelector("button.wh-name")).not.toBeNull();
    });

    it("shows no multi-user copy on a single-user gateway", async () => {
      setCapabilitiesForTests({ multiUser: false });
      session.user = null;
      fetchWebhooksMock.mockResolvedValue([hook()]);
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      expect(container.textContent).not.toMatch(/Runs with|Owned by|Mine/);
      expect(toggle().disabled).toBe(false);
      await openMenu();
      await click(byText('[role="menuitem"]', "Delete…"));
      expect(body().textContent).not.toContain("Team webhook");
      await click(byText("button", "Cancel"));
      await click(container.querySelector<HTMLElement>(".wh-btn-primary")!);
      expect(body().textContent).not.toMatch(/Runs with|Mine|Team/);
    });

    it("lets a multi-user form pick Mine and sends it", async () => {
      createWebhookMock.mockResolvedValue(hook({ name: "deploys", url: NEW_URL, credentialMode: "owner", ownerUserId: "alice" }));
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await click(container.querySelector<HTMLElement>(".wh-btn-primary")!);
      expect(body().textContent).toContain("Uses the team's connections. Only agent managers can change it.");
      await click(byText('.wh-dialog [role="radio"]', "Mine"));
      expect(body().textContent).toContain("Uses your personal connections first, then the team's. Only you can change it.");
      typeInto(field("#wh-name"), "deploys");
      typeInto(field("#wh-prompt"), "Go");
      await click(Array.from(body().querySelectorAll<HTMLElement>(".wh-dialog-actions button")).pop());
      expect(createWebhookMock.mock.calls[0][1]).toMatchObject({ credentialMode: "owner" });
    });

    it("drops an answer of a previous agent: a late create changes nothing after navigation", async () => {
      const [agentId, setAgentId] = createSignal("scribe");
      route.agentId = agentId;
      let resolveCreate!: (value: unknown) => void;
      createWebhookMock.mockImplementationOnce(() => new Promise((resolve) => { resolveCreate = resolve; }));
      dispose = render(() => <WebhooksConfigPage />, container);
      await settle();
      await click(container.querySelector<HTMLElement>(".wh-btn-primary")!);
      typeInto(field("#wh-name"), "deploys");
      typeInto(field("#wh-prompt"), "Go");
      await click(Array.from(body().querySelectorAll<HTMLElement>(".wh-dialog-actions button")).pop());
      setAgentId("archive");
      await settle();
      resolveCreate(hook({ name: "deploys", url: NEW_URL }));
      await settle();
      expect(body().querySelector('[role="dialog"]')).toBeNull();
      expect(container.querySelector('input[aria-label="Webhook URL for deploys"]')).toBeNull();
    });
  });
});
