// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, getByRole, queryByRole, within } from "@testing-library/dom";
import { createSignal, splitProps } from "solid-js";
import { render } from "solid-js/web";
import { defaultAvatarSources } from "../lib/default-avatar.fixture";

// matchMedia must exist before theme.ts module-level code runs
window.matchMedia = () => ({ matches: false }) as MediaQueryList;

const [pathname, setPathname] = createSignal("/projects");
const fetchProjectsMock = vi.fn<() => Promise<unknown[]>>();
const fetchAgentsMock = vi.fn();
const fetchAgentSessionsMock = vi.fn(async () => ({ items: [] as unknown[] }));
const fetchChatProjectsMock = vi.fn(async () => ({ items: [] as { id: string; name: string; createdAt: number; updatedAt: number }[] }));
const moveChatToProjectMock = vi.fn(async () => {});
const createChatProjectMock = vi.fn(async () => ({ id: "created" }));
const renameChatProjectMock = vi.fn(async () => {});
const deleteChatProjectMock = vi.fn(async () => {});
const navigateMock = vi.fn();
const pinAgentSessionMock = vi.fn(async () => {});
const archiveAgentSessionMock = vi.fn(async () => {});
const fetchTopExtensionsMock = vi.fn(async () => ({ extensions: ["exa"], mcp: [] as string[] }));
const showToastMock = vi.fn();
const useSessionMock = vi.fn<() => () => {
  data: { user: { name: string; email: string } | null };
}>(() => () => ({ data: { user: null } }));
let actualRouter = false;

function setVisibility(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
}

class UnauthenticatedError extends Error {
  constructor() {
    super("Unauthenticated");
    this.name = "UnauthenticatedError";
  }
}

vi.mock("../api", () => ({
  fetchProjects: fetchProjectsMock,
  fetchAgents: fetchAgentsMock,
  fetchAgentSessions: fetchAgentSessionsMock,
  deleteAgentSession: vi.fn(),
  renameAgentSession: vi.fn(),
  pinAgentSession: pinAgentSessionMock,
  archiveAgentSession: archiveAgentSessionMock,
  UnauthenticatedError,
}));

vi.mock("../api/chat-projects", () => ({
  fetchChatProjects: fetchChatProjectsMock,
  createChatProject: createChatProjectMock,
  renameChatProject: renameChatProjectMock,
  deleteChatProject: deleteChatProjectMock,
  moveChatToProject: moveChatToProjectMock,
}));

vi.mock("../api/top-extensions", () => ({
  EMPTY_TOP_EXTENSIONS: { extensions: [], mcp: [] },
  fetchTopExtensions: fetchTopExtensionsMock,
}));

vi.mock("../lib/toast", () => ({
  showToast: showToastMock,
}));

vi.mock("../auth/client", () => ({ useSession: useSessionMock, signOut: vi.fn() }));

vi.mock("@solidjs/router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solidjs/router")>();
  return {
  ...actual,
  A: (props: Parameters<typeof actual.A>[0]) => {
    if (actualRouter) return <actual.A {...props} />;
    const [, anchorProps] = splitProps(props, ["state"]);
    return <a {...anchorProps} />;
  },
  useLocation: () => actualRouter ? actual.useLocation() : ({
    get pathname() {
      return pathname();
    },
    search: "",
  }),
  useNavigate: () => actualRouter ? actual.useNavigate() : navigateMock,
  useBeforeLeave: (listener: Parameters<typeof actual.useBeforeLeave>[0]) => {
    if (actualRouter) actual.useBeforeLeave(listener);
  },
  };
});

const { AgentSidebar, positionSidebarMenu } = await import("./AgentSidebar");
const { LeftNavShell } = await import("./LeftNavShell");
const { NavRail } = await import("./NavRail");
const { setSidebarCollapsedPersistent } = await import("../lib/layout");
const { refreshScheduleAlerts } = await import("../lib/schedule-alerts");
const { Router, Route } = await import("@solidjs/router");
const { SessionSearch } = await import("./SessionSearch");
const { connectPromptRequest, clearConnectPromptRequest } = await import("./connect-prompt-state");
const { resetCapabilitiesForTests, setCapabilitiesForTests } = await import(
  "../lib/capabilities"
);

async function openSidebarMenu(container: HTMLElement, label = "Session menu") {
  container.querySelector<HTMLElement>('[aria-label="' + label + '"]')!.click();
  await vi.advanceTimersByTimeAsync(1);
}

function layOutAgentRows(links: HTMLElement[]) {
  const rows = links.map((link) => link.parentElement!);
  const list = rows[0].closest<HTMLElement>('[role="list"]')!;
  list.getBoundingClientRect = () => new DOMRect(0, 0, 240, 240);
  Object.defineProperty(list, "clientHeight", { value: 240 });
  for (const row of rows) {
    Object.defineProperties(row, {
      offsetTop: { configurable: true, get: () => Array.from(list.children).indexOf(row) * 58 },
      offsetHeight: { value: 48 },
    });
    row.getBoundingClientRect = () => new DOMRect(0, row.offsetTop - list.scrollTop, 240, 48);
    row.setPointerCapture = () => {};
    row.releasePointerCapture = () => {};
  }
}

function agentPointer(target: HTMLElement, type: string, clientY: number) {
  fireEvent(target, Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientY }), {
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
  }));
}

function watchSidebarResize() {
  let resize: (() => void) | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  return () => resize?.();
}

type TestLayout = { agentIds: string[]; pinned?: string[]; groups?: { id: string; name: string; agentIds: string[] }[] };

async function mountDurableOrder(
  put = (_ids: string[], layout: TestLayout): Response | Promise<Response> => Response.json(layout),
  initial: TestLayout = { agentIds: ["alpha", "birch", "cedar"] },
  deletion?: { mainAgentId?: string; remove: (id: string) => Response | Promise<Response>; openAgent?: string },
  roomResponse?: (url: string, init?: RequestInit) => Response | undefined,
) {
  const returnTo = window.location.href;
  window.history.replaceState(null, "", deletion?.openAgent ? "/chat/" + deletion.openAgent : "/agents");
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  actualRouter = true;
  setCapabilitiesForTests({ multiUser: true, user: { id: crypto.randomUUID() } });
  fetchAgentsMock.mockResolvedValue([
    { id: "cedar", name: "Cedar" },
    { id: "alpha", name: "Alpha", canDelete: !!deletion },
    { id: "birch", name: "Birch", canDelete: !!deletion },
  ]);
  const writes: string[][] = [];
  const layoutWrites: TestLayout[] = [];
  let storedLayout = initial;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/me/durable-mode")) return Response.json({ enabled: true });
    if (url.endsWith("/me/main-agent")) return Response.json({ mainAgentId: deletion?.mainAgentId ?? null });
    if (deletion && init?.method === "DELETE" && /\/agents\/[^/]+$/.test(url)) {
      return deletion.remove(decodeURIComponent(url.split("/").at(-1)!));
    }
    if (url.endsWith("/me/sidebar-order")) {
      if (init?.method === "PUT") {
        const layout: TestLayout = JSON.parse(String(init.body));
        const { agentIds } = layout;
        writes.push(agentIds);
        layoutWrites.push(layout);
        const response = await put(agentIds, layout);
        if (response.ok) storedLayout = layout;
        return response;
      }
      return Response.json(storedLayout);
    }
    return roomResponse?.(url, init) ?? Response.json({ items: [] });
  });
  const container = document.body.appendChild(document.createElement("div"));
  const mount = () => render(() => <Router><Route path="*" component={() => <AgentSidebar collapsed={() => false} />} /></Router>, container);
  let dispose = mount();
  const reload = () => { dispose(); dispose = mount(); };
  const sidebar = () => within(getByRole(container, "region", { name: "Your agents" }));
  const link = (name: string) => sidebar().getByRole("link", { name });
  const order = () => sidebar().getAllByRole("link").map((row) => row.getAttribute("href"));
  const close = () => {
    dispose();
    container.remove();
    window.history.replaceState(null, "", returnTo);
  };
  try {
    await vi.waitFor(() => expect(order().filter((href) => href?.startsWith("/chat/"))).toEqual(["/chat/alpha", "/chat/birch", "/chat/cedar"]));
    if (!roomResponse) layOutAgentRows(sidebar().getAllByRole("link"));
    return { close, link, order, reload, sidebar, writes, layoutWrites };
  } catch (error) {
    close();
    throw error;
  }
}

describe("AgentSidebar", () => {
  it("keeps the selected agent visible when Agents is folded and restores the fold on remount", async () => {
    const { close, reload, sidebar } = await mountDurableOrder(undefined, {
      agentIds: ["alpha", "birch", "cedar"],
      groups: [{ id: "research", name: "Research", agentIds: ["birch", "cedar"] }],
    }, { remove: () => new Response(null, { status: 204 }), openAgent: "cedar" });
    const toggle = () => sidebar().getByRole("button", { name: "Agents" });
    const expectFolded = () => {
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      expect(sidebar().getByRole("link", { name: "Cedar", current: "page" })).toBeTruthy();
      expect(sidebar().queryByRole("link", { name: "Alpha" })).toBeNull();
      expect(sidebar().queryByRole("link", { name: "Birch" })).toBeNull();
      expect(sidebar().queryByRole("button", { name: "Research" })).toBeNull();
    };
    try {
      toggle().click();
      expectFolded();
      reload();
      await sidebar().findByRole("link", { name: "Cedar", current: "page" });
      expectFolded();
      toggle().click();
      expect(toggle().getAttribute("aria-expanded")).toBe("true");
      expect(sidebar().getByRole("link", { name: "Alpha" })).toBeTruthy();
      expect(await sidebar().findByRole("link", { name: "Birch" })).toBeTruthy();
    } finally {
      close();
      localStorage.removeItem("mage:collapsed-agents");
    }
  });

  it("shows age only on the idle, read agent row", async () => {
    const { startAgentActivity } = await import("../lib/agent-activity");
    const timestamp = Date.now() - 3 * 60_000;
    const { close, sidebar } = await mountDurableOrder(undefined, undefined, undefined, (url) => {
      if (!url.endsWith("/me/agent-activity")) return;
      return Response.json({ agents: {
        alpha: { lastResponseAt: timestamp, excerpt: "All set", running: false, unread: false },
        birch: { lastResponseAt: timestamp, excerpt: "Draft ready", running: false, unread: true },
        cedar: { lastResponseAt: timestamp, excerpt: "Previous reply", running: true, unread: false },
      } });
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const activity = startAgentActivity(() => {});
    try {
      await sidebar().findByText("All set");
      const read = sidebar().getByRole("link", { name: /^Alpha/ });
      const unread = sidebar().getByRole("link", { name: /Birch.*New messages/ });
      const working = sidebar().getByRole("link", { name: /Cedar.*Working/ });
      expect(within(read).getByText("3m")).toBeTruthy();
      expect(within(unread).getByText("Draft ready")).toBeTruthy();
      expect(within(unread).queryByText("3m")).toBeNull();
      expect(within(working).getByText("Working…")).toBeTruthy();
      expect(within(working).queryByText("3m")).toBeNull();
    } finally {
      activity.stop();
      close();
    }
  });

  it("offers deletion only with permission, protects the main agent, and restores focus on cancel", async () => {
    const remove = vi.fn(() => new Response(null, { status: 204 }));
    const { close, link, sidebar } = await mountDurableOrder(undefined, undefined, { mainAgentId: "alpha", remove });
    const body = within(document.body);
    async function menu(name: string) {
      sidebar().getByLabelText(name + " menu").click();
      return within(await body.findByRole("group", { name: name + " menu actions" }));
    }
    try {
      const cedarMenu = await menu("Cedar");
      expect(cedarMenu.queryByRole("button", { name: "Delete agent…" })).toBeNull();
      const alphaMenu = await menu("Alpha");
      expect(alphaMenu.getByRole<HTMLButtonElement>("button", { name: "Delete agent…" }).disabled).toBe(true);
      expect(alphaMenu.getByText("Alpha is your main agent. Choose another main agent first.")).toBeTruthy();

      (await menu("Birch")).getByRole("button", { name: "Delete agent…" }).click();
      const confirm = within(sidebar().getByRole("group", { name: "Delete Birch?" }));
      expect(sidebar().queryByRole("link", { name: "Birch" })).toBeNull();
      expect(confirm.getByText("It moves to the agent trash, with its chats, threads and memory.")).toBeTruthy();
      const deleteButton = confirm.getByRole("button", { name: "Delete" });
      await vi.waitFor(() => expect(document.activeElement).toBe(deleteButton));
      fireEvent.keyDown(deleteButton, { key: "Escape" });
      await vi.waitFor(() => expect(document.activeElement).toBe(link("Birch")));

      (await menu("Birch")).getByRole("button", { name: "Delete agent…" }).click();
      sidebar().getByRole("button", { name: "Cancel" }).click();
      await vi.waitFor(() => expect(document.activeElement).toBe(link("Birch")));
      expect(remove).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it("confirms from the pinned shelf, retries a failure, and moves to the next agent after deletion", async () => {
    const pending = Promise.withResolvers<Response>();
    const remove = vi.fn((id: string) => id === "alpha" ? pending.promise : new Response(null, { status: 404 }));
    const { close, link, sidebar } = await mountDurableOrder(undefined, {
      agentIds: ["alpha", "birch", "cedar"], pinned: ["alpha"],
    }, { remove, openAgent: "birch" });
    try {
      fireEvent.keyDown(link("Alpha"), { key: "F10", shiftKey: true });
      (await within(document.body).findByRole("button", { name: "Delete agent…" })).click();
      const shelf = within(sidebar().getByRole("region", { name: "Pinned" }));
      expect(shelf.getByRole("link", { name: "Alpha" })).toBe(link("Alpha"));
      const confirmation = within(shelf.getByRole("group", { name: "Delete Alpha?" }));
      confirmation.getByRole("button", { name: "Delete" }).click();
      expect(confirmation.getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(true);
      expect(confirmation.getByRole("img", { name: "Deleting" })).toBeTruthy();
      pending.resolve(Response.json({ message: "The other gateway refused deletion." }, { status: 409 }));
      const retry = await shelf.findByRole("button", { name: "Try again" });
      expect(shelf.getByRole("alert").textContent).toContain("The other gateway refused deletion.");
      await vi.waitFor(() => expect(document.activeElement).toBe(retry));
      retry.click();
      expect(shelf.getByRole("group", { name: "Delete Alpha?" })).toBeTruthy();
      shelf.getByRole("button", { name: "Cancel" }).click();

      sidebar().getByLabelText("Birch menu").click();
      (await within(document.body).findByRole("button", { name: "Delete agent…" })).click();
      sidebar().getByRole("button", { name: "Delete" }).click();
      await vi.waitFor(() => {
        expect(sidebar().queryByRole("link", { name: "Birch" })).toBeNull();
        expect(window.location.pathname).toBe("/chat/cedar");
        expect(document.activeElement).toBe(link("Cedar"));
      });
      expect(sidebar().getByRole("status").textContent).toBe("Birch deleted.");
      expect(remove.mock.calls).toEqual([["alpha"], ["birch"]]);
    } finally {
      close();
    }
  });

  it("pins a dragged agent over a group heading hidden by the scrolled shelf", async () => {
    const { close, link, sidebar, layoutWrites } = await mountDurableOrder(undefined, {
      agentIds: ["alpha", "birch", "cedar"],
      pinned: ["alpha"],
      groups: [{ id: "team", name: "Team", agentIds: ["cedar"] }],
    });
    try {
      const list = sidebar().getByRole("list");
      list.getBoundingClientRect = () => new DOMRect(0, 0, 240, 240);
      list.scrollTop = 90;
      sidebar().getByRole("region", { name: "Pinned" }).getBoundingClientRect = () => new DOMRect(0, 0, 240, 80);
      sidebar().getByRole("button", { name: /Team/ }).getBoundingClientRect = () => new DOMRect(0, 50, 240, 28);
      const birch = link("Birch");
      birch.parentElement!.getBoundingClientRect = () => new DOMRect(0, 110, 240, 48);
      agentPointer(birch, "pointerdown", 130);
      agentPointer(birch, "pointermove", 65);
      agentPointer(birch, "pointerup", 65);
      await vi.waitFor(() => expect(layoutWrites[0]).toMatchObject({
        pinned: ["alpha", "birch"],
        groups: [{ id: "team", agentIds: ["cedar"] }],
      }));
    } finally {
      close();
    }
  });

  it("scrolls upward just below the shelf and holds still over it", async () => {
    const { close, link, sidebar } = await mountDurableOrder(undefined, {
      agentIds: ["alpha", "birch", "cedar"],
      pinned: ["alpha"],
    });
    try {
      const list = sidebar().getByRole("list");
      list.getBoundingClientRect = () => new DOMRect(0, 0, 240, 240);
      list.scrollTop = 90;
      sidebar().getByRole("region", { name: "Pinned" }).getBoundingClientRect = () => new DOMRect(0, 0, 240, 80);
      const birch = link("Birch");
      birch.parentElement!.getBoundingClientRect = () => new DOMRect(0, 145, 240, 48);
      vi.useFakeTimers();
      agentPointer(birch, "pointerdown", 165);
      agentPointer(birch, "pointermove", 20);
      vi.advanceTimersByTime(32);
      expect(list.scrollTop).toBe(90);

      agentPointer(birch, "pointermove", 90);
      vi.advanceTimersByTime(32);
      expect(list.scrollTop).toBeLessThan(90);
      fireEvent.keyDown(birch, { key: "Escape" });
    } finally {
      close();
      vi.useRealTimers();
    }
  });

  it("reserves scroll padding only while the shelf fits within half the list", async () => {
    const resize = watchSidebarResize();
    try {
      const { close, sidebar } = await mountDurableOrder(undefined, {
        agentIds: ["alpha", "birch", "cedar"],
        pinned: ["alpha"],
      });
      try {
        const list = sidebar().getByRole("list");
        const shelf = sidebar().getByRole("region", { name: "Pinned" });
        let height = 88;
        Object.defineProperty(shelf, "offsetHeight", { get: () => height });
        resize();
        expect(list.style.scrollPaddingTop).toBe("88px");

        height = 121;
        resize();
        expect(list.style.scrollPaddingTop).toBe("0px");

        height = 120;
        resize();
        expect(list.style.scrollPaddingTop).toBe("120px");
      } finally {
        close();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reveals a keyboard-reordered agent below the scrolled shelf", async () => {
    const resize = watchSidebarResize();
    try {
      const { close, link, sidebar } = await mountDurableOrder(undefined, {
        agentIds: ["alpha", "birch", "cedar"],
        pinned: ["alpha"],
      });
      try {
        const list = sidebar().getByRole("list");
        const shelf = sidebar().getByRole("region", { name: "Pinned" });
        Object.defineProperty(shelf, "offsetHeight", { value: 88 });
        resize();

        list.scrollTop = 100;
        const cedar = link("Cedar");
        Object.defineProperty(cedar.parentElement!, "offsetTop", { value: 140 });
        fireEvent.keyDown(cedar, { key: "ArrowUp", altKey: true });
        await vi.waitFor(() => expect(sidebar().getByRole("status").textContent).toBe("Cedar moved to position 1 of 2."));
        expect(list.scrollTop).toBe(52);
      } finally {
        close();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("moves mixed pins by drag and keyboard while keeping an offline room slot", async () => {
    const { close, sidebar, layoutWrites } = await mountDurableOrder(undefined, {
      agentIds: ["alpha", "birch", "cedar"],
      pinned: ["alpha", "room/Mac%20Studio/offline", "birch"],
    }, undefined, (url) => {
      if (url === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Mac Studio" }] });
      if (url === "/api/relay/gateways/Mac%20Studio/api/rooms") return new Response(null, { status: 503 });
      if (url === "/api/rooms") return Response.json({ items: [{ id: "garden", name: "Garden", pinned: true }] });
    });
    try {
      const garden = await sidebar().findByRole("link", { name: /Garden/ });
      const shelf = within(sidebar().getByRole("region", { name: "Pinned" }));
      const order = () => shelf.getAllByRole("link").map((link) => link.getAttribute("href"));
      expect(order()).toEqual(["/chat/alpha", "/chat/birch", "/rooms/garden"]);
      sidebar().getByRole("list").getBoundingClientRect = () => new DOMRect(0, 0, 240, 240);
      shelf.getAllByRole("link").forEach((tile, index) => {
        const row = tile.parentElement!;
        row.getBoundingClientRect = () => new DOMRect(index * 60, 10, 55, 60);
        row.setPointerCapture = () => {};
      });
      const pointer = (type: string, clientX: number) => fireEvent(garden,
        Object.assign(new MouseEvent(type, { bubbles: true, clientX, clientY: 36 }), {
          pointerId: 1, pointerType: "mouse", isPrimary: true,
        }));
      pointer("pointerdown", 146);
      pointer("pointermove", 68);
      pointer("pointerup", 68);
      await vi.waitFor(() => expect(layoutWrites[0]?.pinned)
        .toEqual(["alpha", "room/Mac%20Studio/offline", "room//garden", "birch"]));
      expect(order()).toEqual(["/chat/alpha", "/rooms/garden", "/chat/birch"]);
      expect(sidebar().getByRole("status").textContent).toBe("Garden moved to position 2 of 3.");
      expect(document.activeElement).toBe(garden);

      fireEvent.keyDown(garden, { key: "ArrowUp", altKey: true });
      await vi.waitFor(() => expect(layoutWrites[1]?.pinned)
        .toEqual(["room//garden", "room/Mac%20Studio/offline", "alpha", "birch"]));
      expect(sidebar().getByRole("status").textContent).toBe("Garden moved to position 1 of 3.");
      const alpha = shelf.getByRole("link", { name: "Alpha" });
      fireEvent.keyDown(alpha, { key: "ArrowUp", altKey: true });
      await vi.waitFor(() => expect(layoutWrites[2]?.pinned)
        .toEqual(["alpha", "room/Mac%20Studio/offline", "room//garden", "birch"]));
      expect(sidebar().getByRole("status").textContent).toBe("Alpha moved to position 1 of 3.");
      expect(document.activeElement).toBe(alpha);
    } finally {
      close();
    }
  });

  it("places delete confirmation after the fourth mixed tile and focuses the next agent", async () => {
    const { close, sidebar } = await mountDurableOrder(undefined, {
      agentIds: ["alpha", "birch", "cedar"],
      pinned: ["alpha", "room//garden", "room//orchard", "birch", "room//grove", "cedar"],
    }, { openAgent: "alpha", remove: () => new Response(null, { status: 204 }) }, (url) => {
      if (url === "/api/rooms") return Response.json({ items: [
        { id: "garden", name: "Garden", pinned: true },
        { id: "orchard", name: "Orchard", pinned: true },
        { id: "grove", name: "Grove", pinned: true },
      ] });
    });
    try {
      const shelf = within(sidebar().getByRole("region", { name: "Pinned" }));
      const grove = await shelf.findByRole("link", { name: /Grove/ });
      const birch = shelf.getByRole("link", { name: "Birch" });
      fireEvent.contextMenu(shelf.getByRole("link", { name: "Alpha" }));
      (await within(document.body).findByRole("button", { name: "Delete agent…" })).click();
      const confirmation = shelf.getByRole("group", { name: "Delete Alpha?" });
      expect(birch.compareDocumentPosition(confirmation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(confirmation.compareDocumentPosition(grove) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      within(confirmation).getByRole("button", { name: "Delete" }).click();
      await vi.waitFor(() => {
        expect(location.pathname).toBe("/chat/birch");
        expect(document.activeElement).toBe(birch);
      });
    } finally {
      close();
    }
  });

  it("keeps a successfully pinned room in its last saved slot when the layout write fails", async () => {
    let roomPinned = false;
    const pending = Promise.withResolvers<Response>();
    const { close, sidebar, layoutWrites } = await mountDurableOrder((_, layout) =>
      layout.pinned?.includes("cedar") ? Response.json(layout) : pending.promise, {
      agentIds: ["alpha", "birch", "cedar"],
      pinned: ["alpha", "room//garden", "birch"],
    }, undefined, (url, init) => {
      if (url === "/api/rooms/garden/pin") {
        roomPinned = init?.method === "PUT";
        return Response.json({ pinned: roomPinned });
      }
      if (url === "/api/rooms") return Response.json({ items: [{ id: "garden", name: "Garden", pinned: roomPinned }] });
    });
    try {
      const shelf = within(sidebar().getByRole("region", { name: "Pinned" }));
      const order = () => shelf.getAllByRole("link").map((link) => link.getAttribute("href"));
      await sidebar().findByRole("link", { name: /Garden/ });
      sidebar().getByLabelText("Garden menu").click();
      (await within(document.body).findByRole("button", { name: "Pin to top" })).click();
      await vi.waitFor(() => expect(layoutWrites[0]?.pinned).toEqual(["alpha", "birch", "room//garden"]));
      expect(order()).toEqual(["/chat/alpha", "/chat/birch", "/rooms/garden"]);

      pending.resolve(new Response(null, { status: 503 }));
      expect((await sidebar().findByRole("alert")).textContent).toContain("save the room");
      expect(order()).toEqual(["/chat/alpha", "/rooms/garden", "/chat/birch"]);
      expect(sidebar().getByRole("status").textContent).toBe("Garden pinned to the top.");

      sidebar().getByLabelText("Cedar menu").click();
      (await within(document.body).findByRole("button", { name: "Pin to top" })).click();
      await vi.waitFor(() => expect(layoutWrites[1]?.pinned).toEqual(["alpha", "room//garden", "birch", "cedar"]));
      await vi.waitFor(() => expect(sidebar().queryByRole("alert")).toBeNull());
    } finally {
      pending.resolve(new Response(null, { status: 503 }));
      close();
    }
  });

  it("pins a grouped agent and returns it to that group when unpinned", async () => {
    const groups = [{ id: "research", name: "Research", agentIds: ["cedar"] }];
    const { close, link, sidebar, layoutWrites } = await mountDurableOrder(undefined, {
      agentIds: ["alpha", "birch", "cedar"], pinned: [], groups,
    });
    try {
      expect(sidebar().queryByRole("region", { name: "Pinned" })).toBeNull();
      const research = within(sidebar().getByRole("region", { name: "Research" }));
      expect(research.getByRole("link", { name: "Cedar" })).toBe(link("Cedar"));
      research.getByLabelText("Cedar menu").click();
      (await within(document.body).findByRole("button", { name: "Pin to top" })).click();

      const shelf = within(sidebar().getByRole("region", { name: "Pinned" }));
      const tile = shelf.getByRole("link", { name: "Cedar" });
      expect(research.queryByRole("link", { name: "Cedar" })).toBeNull();
      expect(layoutWrites.at(-1)).toEqual({ agentIds: ["alpha", "birch", "cedar"], pinned: ["cedar"], groups });

      fireEvent.contextMenu(tile);
      (await within(document.body).findByRole("button", { name: "Unpin" })).click();
      expect(research.getByRole("link", { name: "Cedar" })).toBe(link("Cedar"));
      expect(sidebar().queryByRole("region", { name: "Pinned" })).toBeNull();
      await vi.waitFor(() => expect(layoutWrites.at(-1)).toEqual({
        agentIds: ["alpha", "birch", "cedar"], pinned: [], groups,
      }));
    } finally {
      close();
    }
  });

  it("creates, renames, reorders, and ungroups sidebar groups through their menus", async () => {
    const { close, link, sidebar, layoutWrites } = await mountDurableOrder();
    const cryptoUuid = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      throw new TypeError("randomUUID is unavailable over HTTP");
    });
    const menuAction = async (trigger: string, action: string) => {
      sidebar().getByLabelText(trigger).click();
      const open = await within(document.body).findByRole("group", { name: `${trigger} actions` });
      within(open).getByRole("button", { name: action }).click();
    };
    try {
      await menuAction("New agent or group", "New group");
      const draft = sidebar().getByRole("textbox", { name: "Group name" });
      expect(document.activeElement).toBe(draft);
      fireEvent.keyDown(draft, { key: "Escape" });
      expect(sidebar().queryByRole("region", { name: "New group" })).toBeNull();
      expect(layoutWrites).toHaveLength(0);

      await menuAction("New agent or group", "New group");
      const research = sidebar().getByRole("textbox", { name: "Group name" });
      fireEvent.input(research, { target: { value: "Research" } });
      fireEvent.keyDown(research, { key: "Enter" });
      expect(sidebar().getByRole("button", { name: "Research", expanded: true })).toBeTruthy();

      await menuAction("Cedar menu", "Research");
      expect(within(sidebar().getByRole("region", { name: "Research" })).getByRole("link", { name: "Cedar" })).toBe(link("Cedar"));
      await menuAction("New agent or group", "New group");
      const planning = sidebar().getByRole("textbox", { name: "Group name" });
      fireEvent.input(planning, { target: { value: "Planning" } });
      fireEvent.blur(planning);
      await menuAction("Planning group menu", "Move group up");
      await vi.waitFor(() => expect(layoutWrites.at(-1)?.groups?.map((group) => group.name)).toEqual(["Planning", "Research"]));

      await menuAction("Research group menu", "Rename");
      const rename = sidebar().getByRole("textbox", { name: "Group name" });
      fireEvent.input(rename, { target: { value: "Engineering" } });
      fireEvent.keyDown(rename, { key: "Enter" });
      await menuAction("Engineering group menu", "Ungroup");
      expect(sidebar().queryByRole("region", { name: "Engineering" })).toBeNull();
      expect(link("Cedar")).toBeTruthy();
      expect(sidebar().getByRole("status").textContent).toBe("Engineering ungrouped. Its agents moved back to the list.");
    } finally {
      cryptoUuid.mockRestore();
      close();
    }
  });

  it("offers a pin target during desktop drag and drops a row onto a group", async () => {
    const { close, link, sidebar, layoutWrites } = await mountDurableOrder(undefined, {
      agentIds: ["alpha", "birch", "cedar"],
      groups: [{ id: "research", name: "Research", agentIds: [] }],
    });
    try {
      const header = sidebar().getByRole("button", { name: "Research" });
      header.getBoundingClientRect = () => new DOMRect(0, 190, 240, 30);
      const alpha = link("Alpha");
      expect(sidebar().queryByText("Drop here to pin")).toBeNull();
      agentPointer(alpha, "pointerdown", 24);
      agentPointer(alpha, "pointermove", 206);
      expect(sidebar().getByText("Drop here to pin")).toBeTruthy();
      agentPointer(alpha, "pointerup", 206);
      expect(sidebar().queryByText("Drop here to pin")).toBeNull();
      await vi.waitFor(() => expect(layoutWrites.at(-1)?.groups).toEqual([
        { id: "research", name: "Research", agentIds: ["alpha"] },
      ]));
      expect(within(sidebar().getByRole("region", { name: "Research" })).getByRole("link", { name: "Alpha" })).toBeTruthy();
      expect(sidebar().getByRole("status").textContent).toBe("Alpha moved to Research.");
    } finally {
      close();
    }
  });

  it("identifies a linked agent's gateway in the durable sidebar", async () => {
    const linkedName = "Alexandria Montgomery, Release Engineering";
    setCapabilitiesForTests({ multiUser: true, user: { id: "sidebar-gateway-dummy" } });
    fetchAgentsMock.mockResolvedValue([
      { id: "cedar", name: "Cedar", description: "Planning", durable: true },
      { id: "birch@remote", name: linkedName, role: "Dock Coordinator", gateway: "remote", durable: true },
    ]);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).endsWith("/me/durable-mode")) return Response.json({ enabled: true });
      if (String(input).endsWith("/me/sidebar-order")) return Response.json({ agentIds: ["cedar", "birch@remote"] });
      return Response.json({ items: [] });
    });
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      const sidebar = within(await within(container).findByRole("region", { name: "Your agents" }));
      const remote = await sidebar.findByRole("link", { name: /^Alexandria Montgomery, Release Engineering\s*, on remote\s*Dock Coordinator$/ });
      const local = sidebar.getByRole("link", { name: /^Cedar\s*Planning$/ });
      expect(remote.querySelector(".durable-agent-remote")).toBeNull();
      expect(remote.querySelector(".lucide-cloud")).toBeNull();
      const label = remote.querySelector(".durable-agent-gateway");
      expect(label?.textContent).toBe("@remote");
      expect(label?.getAttribute("aria-hidden")).toBe("true");
      expect(label?.getAttribute("title")).toBe("Runs on remote (linked gateway)");
      const name = within(remote).getByText(linkedName);
      const avatar = within(remote).getByRole("presentation");
      expect(name.getAttribute("title")).toBe("Runs on remote (linked gateway)");
      expect(avatar.closest("[title]")?.getAttribute("title")).toBe("Runs on remote (linked gateway)");
      expect(local.querySelector(".durable-agent-remote, .lucide-cloud, .durable-agent-gateway")).toBeNull();
      expect(within(local).queryByTitle(/linked gateway/)).toBeNull();
    } finally {
      dispose();
      resetCapabilitiesForTests();
      fetch.mockRestore();
    }
  });

  it("lists linked rooms above Agents and saves pin and unpin from the sidebar menu", async () => {
    setCapabilitiesForTests({ multiUser: true, user: { id: "room-sidebar-dummy" } });
    fetchAgentsMock.mockResolvedValue([{ id: "cedar", name: "Cedar" }]);
    let pinned = false;
    let layoutPins = ["cedar"];
    const writes: string[][] = [];
    const stalled = Promise.withResolvers<Response>();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/me/durable-mode") return Response.json({ enabled: true });
      if (url === "/api/me/sidebar-order") {
        if (init?.method === "PUT") {
          layoutPins = JSON.parse(String(init.body)).pinned;
          writes.push(layoutPins);
        }
        return Response.json({ agentIds: ["cedar"], pinned: layoutPins });
      }
      if (url === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Mac-Studio" }, { name: "Offline" }] });
      if (url === "/api/relay/gateways/Offline/api/rooms") return stalled.promise;
      if (url === "/api/relay/gateways/Mac-Studio/api/rooms/orchard/pin") {
        pinned = init?.method === "PUT";
        return Response.json({ pinned });
      }
      if (url === "/api/relay/gateways/Mac-Studio/api/rooms") return Response.json({ items: [
        { id: "orchard@Mac-Studio", name: "Orchard", role: "owner", ownerUserId: "owner", pinned, unread: true, working: false },
        { id: "grove@Mac-Studio", name: "Grove", role: "read", ownerUserId: "owner", pinned: false, unread: true, working: true },
      ] });
      return Response.json({ items: [] });
    });
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      const sidebar = within(await within(container).findByRole("region", { name: "Your agents" }));
      const orchard = await sidebar.findByRole("link", { name: /#\s*Orchard.*@MS/ });
      expect(orchard.getAttribute("href")).toBe("/rooms/Mac-Studio/orchard");
      expect(sidebar.getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Rooms", "Agents"]);
      expect(sidebar.getByRole("button", { name: "New room" })).toBeTruthy();
      expect(sidebar.queryByText("No rooms yet.")).toBeNull();
      stalled.resolve(Response.json({ items: [] }));
      expect(within(orchard).getByLabelText("Unread")).toBeTruthy();
      expect(within(sidebar.getByRole("link", { name: /#\s*Grove/ })).queryByLabelText("Unread")).toBeNull();
      sidebar.getByLabelText("Orchard menu").click();
      (await within(document.body).findByRole("button", { name: "Pin to top" })).click();
      const shelf = within(sidebar.getByRole("region", { name: "Pinned" }));
      await vi.waitFor(() => expect(shelf.getAllByRole("link").map((link) => link.getAttribute("href")))
        .toEqual(["/chat/cedar", "/rooms/Mac-Studio/orchard"]));
      shelf.getByLabelText("Orchard menu").click();
      (await within(document.body).findByRole("button", { name: "Unpin" })).click();
      await vi.waitFor(() => expect(shelf.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["/chat/cedar"]));
      await vi.waitFor(() => expect(writes).toEqual([["cedar", "room/Mac-Studio/orchard"], ["cedar"]]));
      expect(sidebar.getByRole("status").textContent).toBe("Orchard unpinned.");
    } finally {
      stalled.resolve(Response.json({ items: [] }));
      dispose();
      container.remove();
      resetCapabilitiesForTests();
      fetch.mockRestore();
    }
  });

  it("offers one create action after the empty room lists settle", async () => {
    setCapabilitiesForTests({ multiUser: true, user: { id: "empty-room-sidebar" } });
    fetchAgentsMock.mockResolvedValue([{ id: "cedar", name: "Cedar" }]);
    const linked = Promise.withResolvers<Response>();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/me/durable-mode") return Response.json({ enabled: true });
      if (url === "/api/me/sidebar-order") return Response.json({ agentIds: [] });
      if (url === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Offline" }] });
      if (url === "/api/relay/gateways/Offline/api/rooms") return linked.promise;
      return Response.json({ items: [] });
    });
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      const sidebar = within(await within(container).findByRole("region", { name: "Your agents" }));
      await sidebar.findByRole("heading", { name: "Rooms" });
      expect(sidebar.queryByText("No rooms yet.")).toBeNull();
      expect(sidebar.queryByRole("button", { name: "New room" })).toBeNull();

      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledWith("/api/rooms", expect.anything());
        expect(fetch).toHaveBeenCalledWith("/api/relay/gateways/Offline/api/rooms", expect.anything());
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sidebar.queryByText("No rooms yet.")).toBeNull();
      expect(sidebar.queryByRole("button", { name: "New room" })).toBeNull();

      linked.resolve(new Response(null, { status: 503 }));
      expect(await sidebar.findByText("No rooms yet.")).toBeTruthy();
      expect(sidebar.getByText("A room is one chat for people and agents.")).toBeTruthy();
      expect(sidebar.queryByRole("button", { name: "New room" })).toBeNull();
      sidebar.getByRole("button", { name: "Create a room" }).click();
      expect(await within(document.body).findByRole("dialog", { name: "New room" })).toBeTruthy();
    } finally {
      linked.resolve(new Response(null, { status: 503 }));
      dispose();
      container.remove();
      resetCapabilitiesForTests();
      fetch.mockRestore();
    }
  });

  it.each(["/api/rooms", "/api/relay/gateways"])("waits for a successful retry after %s fails", async (failedUrl) => {
    setCapabilitiesForTests({ multiUser: true, user: { id: failedUrl } });
    fetchAgentsMock.mockResolvedValue([{ id: "cedar", name: "Cedar" }]);
    const failure = Promise.withResolvers<Response>();
    let recover = false;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/me/durable-mode") return Response.json({ enabled: true });
      if (url === "/api/me/sidebar-order") return Response.json({ agentIds: [] });
      if (url === failedUrl && !recover) return failure.promise;
      if (url === "/api/relay/gateways") return Response.json({ gateways: [] });
      return Response.json({ items: [] });
    });
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      const sidebar = within(await within(container).findByRole("region", { name: "Your agents" }));
      await sidebar.findByRole("heading", { name: "Rooms" });
      failure.resolve(new Response(null, { status: 503 }));
      // Let the settled read publish any sidebar update before retrying.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sidebar.queryByText("No rooms yet.")).toBeNull();
      expect(sidebar.queryByRole("button", { name: "New room" })).toBeNull();

      recover = true;
      window.dispatchEvent(new Event("focus"));
      expect(await sidebar.findByRole("button", { name: "Create a room" })).toBeTruthy();
    } finally {
      failure.resolve(new Response(null, { status: 503 }));
      dispose();
      container.remove();
      resetCapabilitiesForTests();
      fetch.mockRestore();
    }
  });

  it("defaults a new room to a linked multi-user gateway and allows zero agents", async () => {
    setCapabilitiesForTests({ multiUser: false });
    fetchAgentsMock.mockResolvedValue([
      { id: "cedar", name: "Cedar" },
      { id: "pilot@Mac-Studio", name: "Pilot", gateway: "Mac-Studio" },
    ]);
    const create = vi.fn<(body: unknown) => void>();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/me/durable-mode") return Response.json({ enabled: true });
      if (url === "/api/me/sidebar-order") return Response.json({ agentIds: [] });
      if (url === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Laptop" }, { name: "Mac-Studio" }] });
      if (url.endsWith("/api/capabilities")) return Response.json({ multiUser: url.includes("Mac-Studio") });
      if (url === "/api/relay/gateways/Mac-Studio/api/rooms" && init?.method === "POST") {
        create(JSON.parse(String(init.body)));
        return Response.json({ id: "orchard@Mac-Studio", name: "Orchard" }, { status: 201 });
      }
      return Response.json({ items: [] });
    });
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      (await within(container).findByRole("button", { name: "Create a room" })).click();
      const dialog = within(await within(document.body).findByRole("dialog", { name: "New room" }));
      const radio = (label: RegExp) => dialog.getByRole("radio", { name: label });
      await vi.waitFor(() => expect(radio(/Mac-Studio/).getAttribute("aria-checked")).toBe("true"));
      expect(dialog.getByRole("checkbox", { name: "Pilot" })).toBeTruthy();
      expect(dialog.getByRole("radiogroup", { name: "Where it lives" })).toBeTruthy();
      dialog.getByRole("checkbox", { name: "Pilot" }).click();
      expect(dialog.getByText("· 1 chosen")).toBeTruthy();
      radio(/This Mac/).click();
      expect(dialog.queryByText("· 1 chosen")).toBeNull();
      expect(dialog.getByText("Write instructions next.")).toBeTruthy();
      expect(dialog.getByRole("checkbox", { name: "Cedar" })).toBeTruthy();
      expect(dialog.queryByRole("checkbox", { name: "Pilot" })).toBeNull();
      radio(/Mac-Studio/).click();
      fireEvent.input(dialog.getByLabelText("Name"), { target: { value: "Orchard" } });
      dialog.getByRole("button", { name: "Create room" }).click();
      await vi.waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/rooms/Mac-Studio/orchard"));
      expect(create).toHaveBeenCalledWith({ name: "Orchard", agentIds: [] });
    } finally {
      dispose();
      container.remove();
      resetCapabilitiesForTests();
      fetch.mockRestore();
    }
  });

  it("shortens a pinned linked agent's gateway to initials on its tile", async () => {
    setCapabilitiesForTests({ multiUser: true, user: { id: "sidebar-tile-gateway-dummy" } });
    fetchAgentsMock.mockResolvedValue([
      { id: "pom@Mac-Studio", name: "Pom", gateway: "Mac-Studio", durable: true },
    ]);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).endsWith("/me/durable-mode")) return Response.json({ enabled: true });
      if (String(input).endsWith("/me/sidebar-order")) return Response.json({ agentIds: ["pom@Mac-Studio"], pinned: ["pom@Mac-Studio"], groups: [] });
      return Response.json({ items: [] });
    });
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      const sidebar = within(await within(container).findByRole("region", { name: "Your agents" }));
      const shelf = within(await sidebar.findByRole("region", { name: "Pinned" }));
      const tile = (await shelf.findByRole("link", { name: /Pom/ })).closest(".durable-pinned-tile")!;
      expect(tile).not.toBeNull();
      const label = tile.querySelector(".durable-agent-gateway");
      expect(label?.textContent).toBe("@MS");
      expect(label?.previousElementSibling?.textContent).toBe("Pom");
      expect(label?.getAttribute("title")).toBe("Runs on Mac-Studio (linked gateway)");
      expect(tile.querySelector(".durable-agent-sr-only")?.textContent).toBe(", on Mac-Studio");
    } finally {
      dispose();
      resetCapabilitiesForTests();
      fetch.mockRestore();
    }
  });

  it("reorders local and linked agents together and closes gaps when a link is down", async () => {
    setCapabilitiesForTests({ multiUser: true, user: { id: "sidebar-order-dummy" } });
    const localAgents = [
      { id: "maple", name: "Maple", description: "Support" },
      { id: "cedar@local", name: "Cedar", description: "Planning", durable: true },
      { id: "pine", name: "Pine", description: "Inventory" },
    ];
    const allAgents = [
      ...localAgents,
      { id: "birch@remote", name: "Birch", role: "Dock Coordinator", description: "Plans dock arrivals.", gateway: "remote", durable: true },
    ];
    fetchAgentsMock.mockResolvedValue(allAgents);
    const writes: string[][] = [];
    let storedOrder = ["pine", "cedar@local"];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/me/durable-mode")) return Response.json({ enabled: true });
      if (url.endsWith("/me/sidebar-order")) {
        if (init?.method === "PUT") {
          const { agentIds } = JSON.parse(String(init.body));
          writes.push(agentIds);
          storedOrder = agentIds.includes("birch@remote")
            ? agentIds
            : ["cedar@local", "birch@remote", "pine", "maple"];
        }
        return Response.json({ agentIds: storedOrder });
      }
      return Response.json({ items: [{ timestamp: 1860000000000 }], live: null });
    });
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      const list = () => within(getByRole(container, "region", { name: "Your agents" }));
      const order = () => list().getAllByRole("link").map((link) => link.getAttribute("href"));
      await vi.waitFor(() => expect(order()).toEqual(["/chat/pine", "/chat/cedar%40local", "/chat/maple", "/chat/birch%40remote"]));
      expect(queryByRole(container, "region", { name: "Recent" })).toBeNull();
      expect(list().getByRole("link", { name: /cedar/i }).textContent).toContain("Planning");

      const birch = list().getByRole("link", { name: /birch/i });
      layOutAgentRows(list().getAllByRole("link"));
      agentPointer(birch, "pointerdown", 198);
      agentPointer(birch, "pointermove", 74);
      agentPointer(birch, "pointerup", 74);
      await vi.waitFor(() => expect(writes[0]).toEqual(["pine", "birch@remote", "cedar@local", "maple"]));
      expect(order()).toEqual(["/chat/pine", "/chat/birch%40remote", "/chat/cedar%40local", "/chat/maple"]);

      const menu = list().getByLabelText("Birch menu");
      menu.click();
      await vi.waitFor(() => expect(getByRole(document.body, "button", { name: "Move down" })).toBeTruthy());
      getByRole(document.body, "button", { name: "Move down" }).click();
      await vi.waitFor(() => expect(writes[1]).toEqual(["pine", "cedar@local", "birch@remote", "maple"]));
      await vi.waitFor(() => list().getByRole("list", { busy: false }));

      expect(birch.textContent).toContain("Dock Coordinator");
      expect(birch.textContent).not.toContain("Plans dock arrivals.");
      fireEvent.keyDown(birch, { key: "ArrowUp", altKey: true });
      await vi.waitFor(() => expect(writes[2]).toEqual(["pine", "birch@remote", "cedar@local", "maple"]));
      expect(list().getByRole("status").textContent).toBe("Birch moved to position 2 of 4.");
      expect(document.activeElement).toBe(birch);
      await vi.waitFor(() => list().getByRole("list", { busy: false }));

      fetchAgentsMock.mockResolvedValue(localAgents);
      fireEvent.focus(window);
      await vi.waitFor(() => expect(order()).toEqual(["/chat/pine", "/chat/cedar%40local", "/chat/maple"]));

      fireEvent.keyDown(list().getByRole("link", { name: /pine/i }), { key: "ArrowDown", altKey: true });
      await vi.waitFor(() => expect(writes[3]).toEqual(["cedar@local", "pine", "maple"]));
      await vi.waitFor(() => list().getByRole("list", { busy: false }));
      fetchAgentsMock.mockResolvedValue(allAgents);
      window.dispatchEvent(new Event("chat-projects-changed"));
      await vi.waitFor(() => expect(order()).toEqual(["/chat/cedar%40local", "/chat/birch%40remote", "/chat/pine", "/chat/maple"]));

      storedOrder = ["pine", "cedar@local", "maple", "birch@remote"];
      fireEvent.focus(window);
      await vi.waitFor(() => expect(order()).toEqual(["/chat/pine", "/chat/cedar%40local", "/chat/maple", "/chat/birch%40remote"]));
    } finally {
      dispose();
      container.remove();
      resetCapabilitiesForTests();
      fetch.mockRestore();
    }
  });

  it("opens the chat on a click and stays in it when another row is dragged", async () => {
    const { close, link, sidebar, writes } = await mountDurableOrder();
    try {
      const cedar = link("Cedar");
      agentPointer(cedar, "pointerdown", 140);
      agentPointer(cedar, "pointerup", 140);
      fireEvent.click(cedar, { detail: 1 });
      await vi.waitFor(() => expect(window.location.pathname).toBe("/chat/cedar"));
      expect(writes).toEqual([]);

      const birch = link("Birch");
      agentPointer(birch, "pointerdown", 82);
      agentPointer(birch, "pointermove", 16);
      agentPointer(birch, "pointerup", 16);
      fireEvent.click(birch, { detail: 1 });
      await vi.waitFor(() => sidebar().getByRole("list", { busy: false }));
      expect(window.location.pathname).toBe("/chat/cedar");
      expect(writes).toEqual([["birch", "alpha", "cedar"]]);
    } finally {
      close();
    }
  });

  it("cancels a held reorder on Escape without saving or opening a chat", async () => {
    const { close, link, order, writes } = await mountDurableOrder();
    try {
      const birch = link("Birch");
      agentPointer(birch, "pointerdown", 82);
      agentPointer(birch, "pointermove", 16);
      fireEvent.keyDown(birch, { key: "Escape" });
      agentPointer(birch, "pointerup", 16);
      fireEvent.click(birch, { detail: 1 });
      expect(writes).toEqual([]);
      expect(order()).toEqual(["/chat/alpha", "/chat/birch", "/chat/cedar"]);
      expect(window.location.pathname).toBe("/agents");
    } finally {
      close();
    }
  });

  it("shows a second move immediately and saves it after the first one finishes", async () => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const { close, link, order, reload, sidebar, writes } = await mountDurableOrder((ids) =>
      ids[1] === "alpha" ? first.promise : second.promise);
    try {
      fireEvent.keyDown(link("Birch"), { key: "ArrowUp", altKey: true });
      expect(order()).toEqual(["/chat/birch", "/chat/alpha", "/chat/cedar"]);
      fireEvent.keyDown(link("Cedar"), { key: "ArrowUp", altKey: true });
      expect(order()).toEqual(["/chat/birch", "/chat/cedar", "/chat/alpha"]);
      expect(writes).toEqual([["birch", "alpha", "cedar"]]);
      expect(sidebar().getByRole("list", { busy: true })).toBeTruthy();

      first.resolve(Response.json({ agentIds: ["birch", "alpha", "cedar"] }));
      await vi.waitFor(() => expect(writes[1]).toEqual(["birch", "cedar", "alpha"]));
      expect(order()).toEqual(["/chat/birch", "/chat/cedar", "/chat/alpha"]);
      second.resolve(Response.json({ agentIds: ["birch", "cedar", "alpha"] }));
      await vi.waitFor(() => sidebar().getByRole("list", { busy: false }));

      reload();
      await vi.waitFor(() => expect(order()).toEqual(["/chat/birch", "/chat/cedar", "/chat/alpha"]));
    } finally {
      close();
    }
  });

  it("keeps the latest queued order when the sidebar closes and reopens during a save", async () => {
    const first = Promise.withResolvers<Response>();
    const { close, link, order, reload, sidebar, writes } = await mountDurableOrder((ids) =>
      ids[0] === "birch" ? first.promise : Response.json({ agentIds: ids }));
    try {
      fireEvent.keyDown(link("Birch"), { key: "ArrowUp", altKey: true });
      fireEvent.keyDown(link("Cedar"), { key: "ArrowUp", altKey: true });
      fireEvent.keyDown(link("Birch"), { key: "ArrowDown", altKey: true });
      expect(order()).toEqual(["/chat/cedar", "/chat/birch", "/chat/alpha"]);
      expect(writes).toEqual([["birch", "alpha", "cedar"]]);

      reload();
      await vi.waitFor(() => expect(order()).toEqual(["/chat/cedar", "/chat/birch", "/chat/alpha"]));
      expect(sidebar().getByRole("list", { busy: true })).toBeTruthy();
      first.resolve(Response.json({ agentIds: ["birch", "alpha", "cedar"] }));
      await vi.waitFor(() => sidebar().getByRole("list", { busy: false }));
      expect(writes).toEqual([["birch", "alpha", "cedar"], ["cedar", "birch", "alpha"]]);
    } finally {
      close();
    }
  });

  it("rolls back a failed second save to the first confirmed order and clears the alert after a successful retry", async () => {
    const second = Promise.withResolvers<Response>();
    const retry = Promise.withResolvers<Response>();
    const { close, link, order, sidebar, writes } = await mountDurableOrder((ids) => {
      if (ids[0] === "alpha") return retry.promise;
      if (ids[1] === "cedar") return second.promise;
      return Response.json({ agentIds: ids });
    });
    try {
      fireEvent.keyDown(link("Birch"), { key: "ArrowUp", altKey: true });
      fireEvent.keyDown(link("Cedar"), { key: "ArrowUp", altKey: true });
      await vi.waitFor(() => expect(writes[1]).toEqual(["birch", "cedar", "alpha"]));
      second.resolve(new Response(null, { status: 500 }));
      const message = "Couldn't save the new order. Cedar went back to its place.";
      await vi.waitFor(() => expect(sidebar().getByRole("alert").textContent).toBe(message));
      expect(order()).toEqual(["/chat/birch", "/chat/alpha", "/chat/cedar"]);
      expect(document.activeElement).toBe(link("Cedar"));

      fireEvent.keyDown(link("Birch"), { key: "ArrowDown", altKey: true });
      expect(sidebar().getByRole("alert").textContent).toBe(message);
      retry.resolve(Response.json({ agentIds: ["alpha", "birch", "cedar"] }));
      await vi.waitFor(() => expect(sidebar().queryByRole("alert")).toBeNull());
      expect(order()).toEqual(["/chat/alpha", "/chat/birch", "/chat/cedar"]);
    } finally {
      close();
    }
  });

  it("cancels a held drag and discards a queued move when the in-flight save fails", async () => {
    const first = Promise.withResolvers<Response>();
    const { close, link, order, sidebar, writes } = await mountDurableOrder(() => first.promise);
    try {
      fireEvent.keyDown(link("Birch"), { key: "ArrowUp", altKey: true });
      fireEvent.keyDown(link("Cedar"), { key: "ArrowUp", altKey: true });
      const alpha = link("Alpha");
      agentPointer(alpha, "pointerdown", 140);
      agentPointer(alpha, "pointermove", 60);

      first.resolve(new Response(null, { status: 500 }));
      await vi.waitFor(() => expect(sidebar().getByRole("alert").textContent)
        .toBe("Couldn't save the new order. Birch went back to its place."));
      agentPointer(alpha, "pointerup", 60);
      fireEvent.click(alpha, { detail: 1 });

      expect(order()).toEqual(["/chat/alpha", "/chat/birch", "/chat/cedar"]);
      expect(writes).toEqual([["birch", "alpha", "cedar"]]);
      expect(window.location.pathname).toBe("/agents");
    } finally {
      close();
    }
  });

  it("applies and saves themes from the keyboard-navigable account menu", () => {
    setCapabilitiesForTests({ multiUser: false });
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <NavRail showUnread={false} />, container);
    try {
      const toggle = getByRole(container, "button", { name: "Settings" });
      fireEvent.keyDown(toggle, { key: "ArrowDown" });
      const menu = within(getByRole(container, "menu"));
      const settings = menu.getByRole("menuitem", { name: "Settings" });
      const archive = menu.getByRole("menuitem", { name: "Archive" });
      const themes = within(menu.getByRole("radiogroup", { name: "Theme" }));
      expect(document.activeElement).toBe(settings);
      fireEvent.keyDown(settings, { key: "ArrowDown" });
      expect(document.activeElement).toBe(archive);
      fireEvent.keyDown(archive, { key: "ArrowDown" });

      const light = themes.getByRole("radio", { name: "Light", checked: false });
      expect(document.activeElement).toBe(themes.getByRole("radio", { checked: true }));
      light.click();
      expect(themes.getByRole("radio", { checked: true })).toBe(light);
      expect(localStorage.getItem("mage-theme")).toBe("light");
      expect(document.documentElement.dataset.theme).toBe("light");

      const dark = themes.getByRole("radio", { name: "Dark", checked: false });
      fireEvent.keyDown(light, { key: "ArrowRight" });
      expect(document.activeElement).toBe(dark);
      dark.click();
      expect(themes.getByRole("radio", { checked: true })).toBe(dark);
      expect(localStorage.getItem("mage-theme")).toBe("dark");
      expect(document.documentElement.dataset.theme).toBe("dark");

      fireEvent.keyDown(dark, { key: "ArrowLeft" });
      expect(document.activeElement).toBe(light);
      light.click();
      fireEvent.keyDown(light, { key: "Home" });
      expect(document.activeElement).toBe(settings);
      const system = themes.getByRole("radio", { name: "System", checked: false });
      fireEvent.keyDown(settings, { key: "End" });
      const profile = menu.getByRole("menuitem", { name: "Local user Add your name and email" });
      expect(document.activeElement).toBe(profile);
      fireEvent.keyDown(profile, { key: "ArrowUp" });
      expect(document.activeElement).toBe(light);
      fireEvent.keyDown(light, { key: "ArrowLeft" });
      expect(document.activeElement).toBe(system);
      expect(themes.getByRole("radio", { checked: true })).toBe(system);
      expect(localStorage.getItem("mage-theme")).toBe("system");
      expect(document.documentElement.dataset.theme).toBe("dark");

      fireEvent.keyDown(system, { key: "Escape" });
      expect(queryByRole(container, "menu")).toBeNull();
      expect(document.activeElement).toBe(toggle);
    } finally {
      dispose();
      container.remove();
    }
  });

  it("keeps one toolbar toggle in both sidebar states", () => {
    setPathname("/chat/x");
    setSidebarCollapsedPersistent(false);
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <LeftNavShell><h1>Agents</h1></LeftNavShell>, container);
    try {
      const toggle = getByRole(container, "button", { name: "Toggle sidebar", expanded: true });
      toggle.click();
      getByRole(container, "button", { name: "Toggle sidebar", expanded: false }).click();
      expect(getByRole(container, "button", { name: "Toggle sidebar", expanded: true })).toBeTruthy();
    } finally {
      dispose();
      setSidebarCollapsedPersistent(false);
      container.remove();
    }
  });

  it("shows Local identity and settings in the single-user menu", () => {
    setCapabilitiesForTests({ multiUser: false });
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <NavRail showUnread={false} />, container);
    try {
      const toggle = getByRole(container, "button", { name: "Settings" });
      expect(queryByRole(container, "radiogroup", { name: "Theme" })).toBeNull();
      toggle.click();
      const menu = within(getByRole(container, "menu"));
      expect(menu.getByText("Local user")).toBeTruthy();
      expect(menu.getByRole("menuitem", { name: "Local user Add your name and email" }).getAttribute("href")).toBe("/settings/general");
      expect(menu.getByRole("menuitem", { name: "Settings" })).toBeTruthy();
      expect(menu.queryByRole("menuitem", { name: "Sign out" })).toBeNull();
    } finally {
      dispose();
      container.remove();
    }
  });

  it("shows a signed-in avatar and account menu beside the Connect tools footer", async () => {
    useSessionMock.mockReturnValueOnce(() => ({ data: { user: { name: "Test User", email: "test@example.com" } } }));
    setCapabilitiesForTests({ multiUser: true, user: { id: "u1", role: "admin" } });
    setPathname("/chat/scribe");
    const container = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <LeftNavShell />, container);
    try {
      const sidebar = within(container);
      const toggle = await sidebar.findByRole("button", { name: "Settings" });
      expect(within(toggle).queryByText("TU")).toBeNull();
      expect(sidebar.queryByRole("radiogroup", { name: "Theme" })).toBeNull();
      const connect = await sidebar.findByRole("button", { name: "Connect tools" });
      expect(within(sidebar.getByRole("complementary", { name: "Agent sidebar" })).getByRole("button", { name: "Connect tools" })).toBe(connect);

      fireEvent.keyDown(toggle, { key: "ArrowUp" });
      const popup = sidebar.getByRole("menu");
      const menu = within(popup);
      expect(menu.getAllByRole("menuitem")[0]).toBe(menu.getByRole("menuitem", { name: "Settings" }));
      expect(menu.getByRole("menuitem", { name: "Settings" }).getAttribute("href")).toBe("/settings");
      expect(menu.queryByRole("menuitem", { name: "Admin" })).toBeNull();
      expect(popup.lastElementChild?.textContent).toBe("Sign out");
      expect(menu.getByText("Test User").closest(".account-menu-identity")?.textContent).toContain("TU");
      expect(document.activeElement).toBe(menu.getByRole("menuitem", { name: "Sign out" }));
      fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
      expect(document.activeElement).toBe(menu.getByRole("radio", { checked: true }));
    } finally {
      dispose();
      container.remove();
    }
  });

  it("marks Agents while any actionable credential pause remains", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify([{
      agentId: "scribe", jobId: "digest", jobName: "Digest", mode: "owner",
      pausedReason: { kind: "credentials", integration: "Acme Mail", at: "2026-11-07T12:00:00Z" },
    }])));
    await refreshScheduleAlerts();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <NavRail showUnread={false} />, container);
    try {
      expect(getByRole(container, "link", { name: "Agents", description: "Jobs paused for credentials" })).toBeTruthy();
      fetchMock.mockResolvedValue(new Response("[]"));
      await refreshScheduleAlerts();
      expect(container.querySelector('a[href="/agents"] [aria-label="Jobs paused for credentials"]')).toBeNull();
    } finally {
      dispose();
      fetchMock.mockResolvedValue(new Response("[]"));
      await refreshScheduleAlerts();
    }
  });

  afterEach(() => {
    actualRouter = false;
    document.body.innerHTML = "";
    document.documentElement.removeAttribute("data-theme");
    localStorage.removeItem("mage-theme");
    localStorage.removeItem("mage:recent-project-views");
    localStorage.removeItem("mage:collapsed-chat-projects");
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("mage:chat-read")) localStorage.removeItem(key);
    }
    fetchChatProjectsMock.mockReset();
    fetchChatProjectsMock.mockResolvedValue({ items: [] });
    moveChatToProjectMock.mockReset();
    moveChatToProjectMock.mockResolvedValue(undefined);
    createChatProjectMock.mockReset();
    createChatProjectMock.mockResolvedValue({ id: "created" });
    renameChatProjectMock.mockReset();
    renameChatProjectMock.mockResolvedValue(undefined);
    deleteChatProjectMock.mockReset();
    deleteChatProjectMock.mockResolvedValue(undefined);
    setPathname("/projects");
    pinAgentSessionMock.mockReset();
    pinAgentSessionMock.mockResolvedValue(undefined);
    archiveAgentSessionMock.mockReset();
    archiveAgentSessionMock.mockResolvedValue(undefined);
    showToastMock.mockReset();
    fetchAgentSessionsMock.mockResolvedValue({ items: [] });
    vi.useRealTimers();
    vi.restoreAllMocks();
    fetchProjectsMock.mockReset();
    fetchProjectsMock.mockResolvedValue([]);
    resetCapabilitiesForTests();
    vi.clearAllMocks();
  });

  it.each([
    { trigger: { top: 40, bottom: 60, right: 220 }, size: { width: 160, height: 200 }, viewport: { width: 390, height: 800 }, expected: { left: 60, top: 64 } },
    { trigger: { top: 740, bottom: 760, right: 390 }, size: { width: 180, height: 200 }, viewport: { width: 390, height: 800 }, expected: { left: 202, top: 536 } },
    { trigger: { top: 5, bottom: 25, right: 30 }, size: { width: 160, height: 100 }, viewport: { width: 390, height: 800 }, expected: { left: 8, top: 29 } },
    { trigger: { top: 5, bottom: 25, right: 390 }, size: { width: 374, height: 300 }, viewport: { width: 390, height: 320 }, expected: { left: 8, top: 12 } },
  ])("positions a sidebar menu within the viewport: $expected", ({ trigger, size, viewport, expected }) => {
    expect(positionSidebarMenu(trigger, size, viewport)).toEqual(expected);
  });

  it("keeps row details off the title line and exposes them on keyboard focus", async () => {
    vi.useFakeTimers();
    actualRouter = true;
    const chat = {
      agentId: "alpha", sessionId: "main", title: "Planning a careful release", createdAt: Date.now() - 120000,
      lastActivity: Date.now() - 120000, messageCount: 3, isMain: true, pinned: Date.now(),
    };
    const actualApi = await vi.importActual<typeof import("../api")>("../api");
    const actualProjects = await vi.importActual<typeof import("../api/chat-projects")>("../api/chat-projects");
    fetchAgentSessionsMock.mockImplementation(actualApi.fetchAgentSessions);
    fetchChatProjectsMock.mockImplementation(actualProjects.fetchChatProjects);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => Response.json({
      items: String(input).endsWith("/agents/sessions") ? [chat] : [],
    }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <Router><Route path="*" component={() => <AgentSidebar collapsed={() => false} />} /></Router>, container);
    await vi.advanceTimersByTimeAsync(1);
    const row = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes(chat.title))!;
    expect(row.textContent?.trim()).toBe(chat.title);
    expect(defaultAvatarSources(row)).toHaveLength(1);
    const description = document.getElementById(row.getAttribute("aria-describedby")!);
    expect(description?.textContent).toContain("2m · alpha");
    expect(description?.textContent).toContain("MAIN");
    expect(description?.textContent).toContain("Pinned");
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    row.focus();
    const tooltip = container.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toContain(chat.title);
    expect(tooltip?.textContent).toContain("2m · alpha");
    expect(tooltip?.textContent).toContain("MAIN");
    expect(tooltip?.textContent).toContain("Pinned");
    row.blur();
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    dispose();
  });

  it("lists a read-only Durable chat without the session menu", async () => {
    vi.useFakeTimers();
    actualRouter = true;
    const now = Date.now();
    const chats = [
      { agentId: "alpha", sessionId: "durable-main", title: "Durable chat (read-only)", createdAt: now, lastActivity: now, messageCount: 2, isMain: false, readOnly: true },
      { agentId: "alpha", sessionId: "older", title: "Older plan", createdAt: now, lastActivity: now - 1000, messageCount: 1, isMain: false },
    ];
    const actualApi = await vi.importActual<typeof import("../api")>("../api");
    const actualProjects = await vi.importActual<typeof import("../api/chat-projects")>("../api/chat-projects");
    fetchAgentSessionsMock.mockImplementation(actualApi.fetchAgentSessions);
    fetchChatProjectsMock.mockImplementation(actualProjects.fetchChatProjects);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => Response.json({ items: String(input).endsWith("/agents/sessions") ? chats : [] }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <Router><Route path="*" component={() => <AgentSidebar collapsed={() => false} />} /></Router>, container);
    await vi.advanceTimersByTimeAsync(1);
    const wraps = Array.from(container.querySelectorAll<HTMLElement>(".session-row-wrap"));
    expect(wraps.map((wrap) => wrap.querySelector(".session-title-text")?.textContent)).toEqual(["Durable chat (read-only)", "Older plan"]);
    expect(wraps.map((wrap) => wrap.querySelector('[aria-label="Session menu"]') !== null)).toEqual([false, true]);
    dispose();
  });

  it("shows one card after pointer rest and dismisses it when interaction moves on", async () => {
    vi.useFakeTimers();
    actualRouter = true;
    const chat = { agentId: "alpha", sessionId: "hover", title: "Hover details", createdAt: Date.now(), lastActivity: Date.now(), messageCount: 1, isMain: false };
    const actualApi = await vi.importActual<typeof import("../api")>("../api");
    const actualProjects = await vi.importActual<typeof import("../api/chat-projects")>("../api/chat-projects");
    fetchAgentSessionsMock.mockImplementation(actualApi.fetchAgentSessions);
    fetchChatProjectsMock.mockImplementation(actualProjects.fetchChatProjects);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => Response.json({ items: String(input).endsWith("/agents/sessions") ? [chat] : [] }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const [collapsed, setCollapsed] = createSignal(false);
    const dispose = render(() => <Router><Route path="*" component={() => <AgentSidebar collapsed={collapsed} />} /></Router>, container);
    await vi.advanceTimersByTimeAsync(1);
    const row = container.querySelector<HTMLButtonElement>(".session-row")!;
    const wrap = row.parentElement!;
    const hover = async () => {
      wrap.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(449);
      expect(container.querySelector('[role="tooltip"]')).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(container.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
      expect(container.querySelector('[role="tooltip"]')?.textContent).toContain("Hover details");
    };
    await hover();
    wrap.dispatchEvent(new MouseEvent("mouseleave"));
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    wrap.dispatchEvent(new MouseEvent("mouseenter"));
    await vi.advanceTimersByTimeAsync(300);
    wrap.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(150);
    expect(container.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    await hover();
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    await hover();
    container.querySelector(".sessions-list")!.dispatchEvent(new Event("scroll"));
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    setCollapsed(true);
    wrap.dispatchEvent(new MouseEvent("mouseenter"));
    await vi.advanceTimersByTimeAsync(450);
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    setCollapsed(false);
    await hover();
    container.querySelector("aside")!.dispatchEvent(new MouseEvent("mouseleave"));
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    dispose();
  });

  it("shows unread answers in rows and collapsed projects and updates reads from another tab", async () => {
    vi.useFakeTimers();
    actualRouter = true;
    localStorage.setItem("mage:chat-read-init:local", "1");
    localStorage.setItem("mage:collapsed-chat-projects", '["work"]');
    const chats = [
      { agentId: "alpha", sessionId: "ordinary-dot", title: "Ordinary answer", createdAt: 1, lastActivity: 1, messageCount: 1, isMain: false, lastWebCompletion: { id: "ordinary-ready", endedAt: 20 } },
      { agentId: "alpha", sessionId: "project-dot", title: "Project answer", projectId: "work", createdAt: 1, lastActivity: 1, messageCount: 1, isMain: false, lastWebCompletion: { id: "project-ready", endedAt: 30 } },
    ];
    const actualApi = await vi.importActual<typeof import("../api")>("../api");
    const actualProjects = await vi.importActual<typeof import("../api/chat-projects")>("../api/chat-projects");
    fetchAgentSessionsMock.mockImplementation(actualApi.fetchAgentSessions);
    fetchChatProjectsMock.mockImplementation(actualProjects.fetchChatProjects);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => Response.json({
      items: String(input).endsWith("/agents/sessions") ? chats : [{ id: "work", name: "Work", createdAt: 1, updatedAt: 1 }],
    }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <Router><Route path="*" component={() => <AgentSidebar collapsed={() => false} />} /></Router>, container);
    await vi.advanceTimersByTimeAsync(1);
    const projects = container.querySelector('section[aria-label="Projects"]')!;
    expect(projects.querySelector('[role="img"][aria-label="Unread messages"]')).not.toBeNull();
    expect(projects.textContent).not.toContain("Project answer");
    expect(container.querySelectorAll('[role="img"][aria-label="Unread messages"]')).toHaveLength(2);
    getByRole(container, "button", { name: "Work" }).click();
    const projectRow = Array.from(projects.querySelectorAll("button")).find((button) => button.textContent?.includes("Project answer"))!;
    expect(projectRow.querySelector('[role="img"][aria-label="Unread messages"]')).not.toBeNull();
    const readInOtherTab = (sessionId: string, completionId: string) => {
      const key = `mage:chat-read:local:alpha:${sessionId}`;
      localStorage.setItem(key, completionId);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: completionId }));
    };
    readInOtherTab("project-dot", "project-ready");
    expect(projects.querySelector('[role="img"][aria-label="Unread messages"]')).toBeNull();
    expect(container.querySelectorAll('[role="img"][aria-label="Unread messages"]')).toHaveLength(1);
    readInOtherTab("ordinary-dot", "ordinary-ready");
    expect(container.querySelector('[role="img"][aria-label="Unread messages"]')).toBeNull();
    dispose();
  });

  it.each([false, true])("opens Search above Agents without a Sessions header (collapsed=%s)", async (collapsed) => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    setSidebarCollapsedPersistent(collapsed);
    const dispose = render(() => <>
      <LeftNavShell />
      <SessionSearch />
    </>, container);
    const search = Array.from(container.querySelectorAll("button")).find((item) => item.getAttribute("aria-label") === "Search");
    const agents = getByRole(container, "link", { name: "Agents" });
    expect(search).toBeDefined();
    expect(search!.compareDocumentPosition(agents) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.textContent).not.toContain("Sessions");
    search!.click();
    await Promise.resolve();
    const input = container.querySelector('[aria-label="Search chats"]');
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(input);
    dispose();
    setSidebarCollapsedPersistent(false);
  });

  it("does not render recents anymore", async () => {
    setCapabilitiesForTests({
      extensions: { projects: true },
    });
    localStorage.setItem(
      "mage:recent-project-views",
      JSON.stringify([{ id: "PRO-1", viewedAt: Date.now() - 60_000 }])
    );
    setPathname("/projects/PRO-2");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const [collapsed] = createSignal(false);

    const dispose = render(
      () => (
        <AgentSidebar
          collapsed={collapsed}
        />
      ),
      container
    );

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(container.querySelector(".sidebar-recent")).toBeNull();

    const stored = JSON.parse(
      localStorage.getItem("mage:recent-project-views") ?? "[]"
    );
    expect(stored[0]?.id).toBe("PRO-1");

    dispose();
  });

  it("renders session avatar from configured session data and no new button", async () => {
    fetchAgentSessionsMock.mockResolvedValue({
      items: [
        {
          agentId: "alpha",
          sessionId: "s1",
          createdAt: Date.now(),
          lastActivity: Date.now(),
          messageCount: 1,
          firstUserMessage: "Hello",
          avatar: "🦊",
          isMain: true,
        },
      ],
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const [collapsed] = createSignal(false);

    const dispose = render(
      () => (
        <AgentSidebar
          collapsed={collapsed}
        />
      ),
      container
    );

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(container.textContent).toContain("🦊");
    expect(container.querySelector('button[aria-label="New project"]')).toBeTruthy();

    dispose();
  });

  it("groups projects before pins/recent, persists collapse and moves chats in/out", async () => {
    vi.useFakeTimers();
    fetchChatProjectsMock.mockResolvedValue({ items: [{ id: "p1", name: "Work", createdAt: 1, updatedAt: 1 }] });
    const items = [
      { agentId: "a", sessionId: "new", lastActivity: 30, firstUserMessage: "New", pinned: null, projectId: "p1" },
      { agentId: "a", sessionId: "pin", lastActivity: 10, firstUserMessage: "Project pin", pinned: 10, projectId: "p1" },
      { agentId: "a", sessionId: "recent", lastActivity: 40, firstUserMessage: "Recent", pinned: null, projectId: null },
      { agentId: "a", sessionId: "global", lastActivity: 20, firstUserMessage: "Global pin", pinned: 20, projectId: null },
    ];
    fetchAgentSessionsMock.mockResolvedValue({ items });
    const container = document.createElement("div");
    document.body.appendChild(container);
    let dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    await vi.advanceTimersByTimeAsync(1);
    expect(Array.from(container.querySelectorAll(".sessions-section")).map((node) => node.getAttribute("aria-label"))).toEqual(["Projects", "Pinned", "Recent"]);
    expect(Array.from(container.querySelectorAll(".session-title-text")).map((node) => node.textContent)).toEqual(["Project pin", "New", "Global pin", "Recent"]);
    const toggle = () => getByRole(container, "button", { name: "Work" });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(toggle().querySelector("a")).toBeNull();
    expect(container.querySelector('button[aria-label="Toggle Work"]')).toBeNull();
    toggle().click();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem("mage:collapsed-chat-projects")).toBe('["p1"]');
    expect(container.querySelector('[aria-label="Projects"]')!.textContent).not.toContain("Project pin");
    dispose();
    dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    await vi.advanceTimersByTimeAsync(1);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    toggle().click();
    const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".session-action"));
    const menu = container.querySelectorAll<HTMLDetailsElement>("details")[1]!;
    menu.querySelector("summary")!.click();
    await vi.advanceTimersByTimeAsync(1);
    buttons().find((button) => button.textContent === "Remove from project")!.click();
    expect(menu.open).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(moveChatToProjectMock).toHaveBeenCalledWith("a", "pin", null);
    await openSidebarMenu(container);
    buttons().find((button) => button.textContent === "Move to project…")!.click();
    container.querySelector<HTMLButtonElement>('[role="dialog"] button')!.click();
    await vi.advanceTimersByTimeAsync(1);
    expect(moveChatToProjectMock).toHaveBeenCalledWith("a", "pin", "p1");
    dispose();
  });

  it("opens projects deliberately from the first menu item and marks their row active", async () => {
    vi.useFakeTimers();
    fetchChatProjectsMock.mockResolvedValue({ items: [{ id: "p1", name: "Work", createdAt: 1, updatedAt: 1 }] });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const row = getByRole(container, "button", { name: "Work" });
      expect(row.getAttribute("aria-current")).toBeNull();
      expect(row.querySelector('a[href="/p/p1"]')).toBeNull();
      container.querySelector<HTMLElement>('[aria-label="Project menu"]')!.click();
      await vi.advanceTimersByTimeAsync(1);
      const open = getByRole(document.body, "link", { name: "Open" });
      expect(Array.from(open.parentElement!.querySelectorAll("a, button")).map((item) => item.textContent?.trim())).toEqual(["Open", "Rename…", "Delete…"]);
      expect(open.getAttribute("href")).toBe("/p/p1");
      open.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      expect(container.querySelector("details[open]")).not.toBeNull();
      open.addEventListener("click", (event) => event.preventDefault());
      open.click();
      await vi.advanceTimersByTimeAsync(1);
      expect(container.querySelector("details[open]")).toBeNull();
      setPathname("/p/p1");
      expect(row.getAttribute("aria-current")).toBe("page");
    } finally { dispose(); }
  });

  it("keeps one menu open and dismisses it when its row moves or the drawer closes", async () => {
    vi.useFakeTimers();
    fetchChatProjectsMock.mockResolvedValue({ items: [{ id: "p1", name: "Work", createdAt: 1, updatedAt: 1 }] });
    fetchAgentSessionsMock.mockResolvedValue({ items: [{ agentId: "a", sessionId: "one", firstUserMessage: "Chat", lastActivity: 1 }] });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const [collapsed, setCollapsed] = createSignal(false);
    const dispose = render(() => <AgentSidebar collapsed={collapsed} />, container);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const project = container.querySelector<HTMLElement>('[aria-label="Project menu"]')!;
      const chat = container.querySelector<HTMLElement>('[aria-label="Session menu"]')!;
      project.click();
      await vi.advanceTimersByTimeAsync(1);
      chat.click();
      await vi.advanceTimersByTimeAsync(1);
      expect(container.querySelectorAll("details[open]")).toHaveLength(1);
      expect(project.parentElement!.hasAttribute("open")).toBe(false);
      // A scroll elsewhere (the chat feed following a streaming run) leaves the menu alone.
      const feed = document.body.appendChild(document.createElement("div"));
      feed.dispatchEvent(new Event("scroll"));
      feed.remove();
      await vi.advanceTimersByTimeAsync(1);
      expect(container.querySelectorAll("details[open]")).toHaveLength(1);
      container.querySelector(".sessions-list")!.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(1);
      expect(container.querySelector("details[open]")).toBeNull();
      project.click();
      await vi.advanceTimersByTimeAsync(1);
      window.dispatchEvent(new Event("resize"));
      await vi.advanceTimersByTimeAsync(1);
      expect(container.querySelector("details[open]")).toBeNull();
      project.click();
      await vi.advanceTimersByTimeAsync(1);
      setCollapsed(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(container.querySelector("details[open]")).toBeNull();
    } finally { dispose(); }
  });

  it("focuses menu actions when opened and returns to the trigger on Escape", async () => {
    vi.useFakeTimers();
    fetchChatProjectsMock.mockResolvedValue({ items: [{ id: "p1", name: "Work", createdAt: 1, updatedAt: 1 }] });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const trigger = container.querySelector<HTMLElement>('[aria-label="Project menu"]')!;
      trigger.focus();
      trigger.click();
      await vi.advanceTimersByTimeAsync(1);
      expect(document.activeElement).toBe(getByRole(document.body, "link", { name: "Open" }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(document.activeElement).toBe(trigger);
      expect(container.querySelector("details[open]")).toBeNull();
    } finally { dispose(); }
  });

  it("defers hidden mount and resumes both lists on visibility", async () => {
    vi.useFakeTimers();
    setVisibility("hidden");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchAgentSessionsMock).not.toHaveBeenCalled();
      expect(fetchChatProjectsMock).not.toHaveBeenCalled();
      setVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchAgentSessionsMock).toHaveBeenCalledTimes(1);
      expect(fetchChatProjectsMock).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("pauses both lists while hidden and preserves visible polling and wake events", async () => {
    vi.useFakeTimers();
    setVisibility("visible");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const sessions = fetchAgentSessionsMock.mock.calls.length;
      const projects = fetchChatProjectsMock.mock.calls.length;
      setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(9000);
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("chat-projects-changed"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchAgentSessionsMock).toHaveBeenCalledTimes(sessions);
      expect(fetchChatProjectsMock).toHaveBeenCalledTimes(projects);
      setVisibility("visible");
      await vi.advanceTimersByTimeAsync(9000);
      expect(fetchAgentSessionsMock).toHaveBeenCalledTimes(sessions + 3);
      expect(fetchChatProjectsMock).toHaveBeenCalledTimes(projects + 3);
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchAgentSessionsMock).toHaveBeenCalledTimes(sessions + 4);
      expect(fetchChatProjectsMock).toHaveBeenCalledTimes(projects + 4);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchAgentSessionsMock).toHaveBeenCalledTimes(sessions + 5);
      expect(fetchChatProjectsMock).toHaveBeenCalledTimes(projects + 5);
    } finally {
      dispose();
    }
  });

  it.each(["create", "rename", "move", "delete"])("gates project refresh after %s completes hidden and refreshes visible mutations", async (mutation) => {
    vi.useFakeTimers();
    setVisibility("visible");
    fetchChatProjectsMock.mockResolvedValue({ items: [{ id: "p1", name: "Work", createdAt: 1, updatedAt: 1 }] });
    fetchAgentSessionsMock.mockResolvedValue({ items: [{ agentId: "a", sessionId: "s1", lastActivity: 1, firstUserMessage: "Chat", projectId: null }] });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    const click = (text: string, selector = "button") => {
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).find((item) => item.textContent?.trim() === text);
      expect(button).toBeDefined();
      button!.click();
    };
    const startMutation = async () => {
      if (mutation === "create") {
        container.querySelector<HTMLButtonElement>('[aria-label="New project"]')!.click();
      } else {
        await openSidebarMenu(container, mutation === "move" ? "Session menu" : "Project menu");
        click(mutation === "rename" ? "Rename…" : mutation === "delete" ? "Delete…" : "Move to project…", ".session-action");
      }
      if (mutation === "create" || mutation === "rename") {
        const input = container.querySelector<HTMLInputElement>('[role="dialog"] input')!;
        input.value = "Updated project";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      click(mutation === "create" ? "Create" : mutation === "rename" ? "Rename" : mutation === "delete" ? "Delete project" : "Work", '[role="dialog"] button, [role="alertdialog"] button');
    };
    try {
      await vi.advanceTimersByTimeAsync(0);
      let finishMutation!: () => void;
      if (mutation === "create") {
        createChatProjectMock.mockImplementationOnce(() => new Promise((resolve) => { finishMutation = () => resolve({ id: "created" }); }));
      } else {
        const mock = mutation === "rename" ? renameChatProjectMock : mutation === "delete" ? deleteChatProjectMock : moveChatToProjectMock;
        mock.mockImplementationOnce(() => new Promise<void>((resolve) => { finishMutation = resolve; }));
      }
      await startMutation();
      expect(finishMutation).toBeDefined();
      const baseline = fetchChatProjectsMock.mock.calls.length;
      setVisibility("hidden");
      finishMutation();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchChatProjectsMock).toHaveBeenCalledTimes(baseline);
      setVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchChatProjectsMock).toHaveBeenCalledTimes(baseline + 1);
      const visibleBaseline = fetchChatProjectsMock.mock.calls.length;
      await startMutation();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchChatProjectsMock.mock.calls.length).toBeGreaterThan(visibleBaseline);
      expect(container.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    } finally {
      dispose();
    }
  });

  it("stops both lists after a handled sessions 401", async () => {
    vi.useFakeTimers();
    setVisibility("visible");
    fetchAgentSessionsMock.mockRejectedValueOnce(new UnauthenticatedError());
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(navigateMock).toHaveBeenCalledWith("/login");
      const sessions = fetchAgentSessionsMock.mock.calls.length;
      const projects = fetchChatProjectsMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(9000);
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("chat-projects-changed"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchAgentSessionsMock).toHaveBeenCalledTimes(sessions);
      expect(fetchChatProjectsMock).toHaveBeenCalledTimes(projects);
    } finally {
      dispose();
    }
  });

  it("removes polling and every refresh listener on disposal", async () => {
    vi.useFakeTimers();
    setVisibility("visible");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const sessions = fetchAgentSessionsMock.mock.calls.length;
      const projects = fetchChatProjectsMock.mock.calls.length;
      dispose();
      await vi.advanceTimersByTimeAsync(9000);
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("chat-projects-changed"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchAgentSessionsMock).toHaveBeenCalledTimes(sessions);
      expect(fetchChatProjectsMock).toHaveBeenCalledTimes(projects);
    } finally {
      dispose();
    }
  });

  it("keeps refreshing chats when project requests hang or fail", async () => {
    vi.useFakeTimers();
    fetchChatProjectsMock.mockImplementationOnce(() => new Promise(() => {}));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    await vi.advanceTimersByTimeAsync(1);
    fetchChatProjectsMock.mockRejectedValueOnce(new Error("offline"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchAgentSessionsMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')!.textContent).toContain("Unable to load projects");
    dispose();
  });

  it("orders pinned above recent with recency groups and live unpin", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const session = (sessionId: string, lastActivity: number, pinned: number | null) => ({
      agentId: "alpha", sessionId, createdAt: lastActivity, lastActivity,
      messageCount: 1, firstUserMessage: sessionId, isMain: false, pinned,
    });
    const items = [session("Recent chat", now, null), session("Pinned today", now - 1000, now), session("Pinned old", now - 10 * 86400000, now)];
    fetchAgentSessionsMock.mockResolvedValue({ items });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    await vi.advanceTimersByTimeAsync(1);
    const labels = () => Array.from(container.querySelectorAll(".session-title-text")).map((node) => node.textContent);
    expect(labels()).toEqual(["Pinned today", "Pinned old", "Recent chat"]);
    const sections = container.querySelectorAll(".sessions-section:not([aria-label=Projects])");
    expect(sections[0].getAttribute("aria-label")).toBe("Pinned");
    expect(sections[1].getAttribute("aria-label")).toBe("Recent");
    expect(sections[0].querySelectorAll(".sessions-group")).toHaveLength(2);
    expect(sections[1].textContent).not.toContain("Pinned today");
    await openSidebarMenu(container);
    const unpin = Array.from(document.querySelectorAll<HTMLButtonElement>(".session-action")).find((button) => button.textContent?.trim() === "Unpin")!;
    fetchAgentSessionsMock.mockResolvedValue({ items: items.map((item) => ({ ...item, pinned: null })) });
    unpin.click();
    await vi.advanceTimersByTimeAsync(1);
    expect(pinAgentSessionMock).toHaveBeenCalledWith("alpha", "Pinned today", false);
    expect(container.querySelector('[aria-label="Pinned"]')).toBeNull();
    expect(labels()).toEqual(["Recent chat", "Pinned today", "Pinned old"]);
    fetchAgentSessionsMock.mockResolvedValue({ items });
    await vi.advanceTimersByTimeAsync(3000);
    expect(labels()).toEqual(["Pinned today", "Pinned old", "Recent chat"]);
    dispose();
  });

  it("keeps the session menu open and focused across an equivalent poll", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 12));
    const item = {
      agentId: "alpha", sessionId: "stable", createdAt: Date.now(), lastActivity: Date.now(),
      messageCount: 1, firstUserMessage: "Stable chat", isMain: false, pinned: null,
    };
    fetchAgentSessionsMock.mockResolvedValue({ items: [item] });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    await vi.advanceTimersByTimeAsync(1);
    const menu = container.querySelector<HTMLDetailsElement>("details")!;
    await openSidebarMenu(container);
    const action = getByRole(document.body, "button", { name: "Pin" });
    action.focus();
    fetchAgentSessionsMock.mockResolvedValue({ items: [{ ...item }] });
    await vi.advanceTimersByTimeAsync(3000);
    expect(container.querySelector("details")).toBe(menu);
    expect(menu.open).toBe(true);
    expect(document.activeElement).toBe(action);
    await vi.advanceTimersByTimeAsync(60000);
    const row = container.querySelector<HTMLButtonElement>(".session-row")!;
    expect(document.getElementById(row.getAttribute("aria-describedby")!)?.textContent).toContain("1m");
    expect(container.querySelector("details")).toBe(menu);
    expect(menu.open).toBe(true);
    expect(document.activeElement).toBe(action);
    action.click();
    await vi.advanceTimersByTimeAsync(1);
    expect(pinAgentSessionMock).toHaveBeenCalledWith("alpha", "stable", true);
    dispose();
  });

  it("reports pin failure, clears the error on retry, and polls during a hanging pin", async () => {
    vi.useFakeTimers();
    const item = {
      agentId: "alpha", sessionId: "failure", createdAt: Date.now(), lastActivity: Date.now(),
      messageCount: 1, firstUserMessage: "Original chat", isMain: false, pinned: null,
    };
    fetchAgentSessionsMock.mockResolvedValue({ items: [item] });
    pinAgentSessionMock.mockRejectedValueOnce(new Error("Gateway unavailable"));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(() => <AgentSidebar collapsed={() => false} />, container);
    await vi.advanceTimersByTimeAsync(1);
    await openSidebarMenu(container);
    getByRole(document.body, "button", { name: "Pin" }).click();
    await vi.advanceTimersByTimeAsync(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Failed to update session pin");
    let finishPin: (() => void) | undefined;
    pinAgentSessionMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finishPin = resolve; }));
    await openSidebarMenu(container);
    getByRole(document.body, "button", { name: "Pin" }).click();
    await vi.advanceTimersByTimeAsync(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    fetchAgentSessionsMock.mockResolvedValue({ items: [{ ...item, title: "Updated while pin waits" }] });
    await vi.advanceTimersByTimeAsync(3000);
    expect(container.querySelector(".session-title-text")?.textContent).toBe("Updated while pin waits");
    expect(fetchAgentSessionsMock).toHaveBeenCalledTimes(2);
    finishPin!();
    await vi.advanceTimersByTimeAsync(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    dispose();
  });

  it("hides component nav links when capabilities disable them", () => {
    setCapabilitiesForTests({ extensions: {} });
    const container = document.createElement("div");
    document.body.appendChild(container);

    const dispose = render(
      () => <NavRail showUnread={false} />,
      container
    );

    expect(container.querySelector('a[href="/projects"]')).toBeNull();
    expect(queryByRole(container, "link", { name: "Teams" })).toBeNull();
    expect(getByRole(container, "link", { name: "Agents" })).toBeTruthy();

    dispose();
  });

  it("keeps Teams out of the rail in multi-user mode", () => {
    setCapabilitiesForTests({
      multiUser: true,
      extensions: {},
    });
    const container = document.createElement("div");
    document.body.appendChild(container);

    const dispose = render(
      () => <NavRail showUnread={false} />,
      container
    );

    expect(queryByRole(container, "link", { name: "Teams" })).toBeNull();

    dispose();
  });

  it("navigates to /login and stops polling on 401 from fetchAgentSessions", async () => {
    vi.useFakeTimers();
    fetchAgentSessionsMock.mockRejectedValue(new UnauthenticatedError());

    const container = document.createElement("div");
    document.body.appendChild(container);
    const [collapsed] = createSignal(false);

    const dispose = render(
      () => (
        <AgentSidebar
          collapsed={collapsed}
        />
      ),
      container
    );

    // Let the initial createEffect fetch settle (microtasks + async rejection)
    await vi.advanceTimersByTimeAsync(50);

    expect(navigateMock).toHaveBeenCalledWith("/login");

    navigateMock.mockClear();

    // Advance past several poll intervals — polling must be stopped, no further navigations
    await vi.advanceTimersByTimeAsync(15000);

    expect(navigateMock).not.toHaveBeenCalled();

    dispose();
    vi.useRealTimers();
  });

  it("shows Connect tools on agent chat routes and opens the prompt", async () => {
    setCapabilitiesForTests({
      multiUser: true,
      user: { id: "u1", role: "user" },
      extensions: { projects: true },
    } as never);
    setPathname("/chat/scribe");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const [collapsed] = createSignal(false);
    const dispose = render(
      () => <AgentSidebar collapsed={collapsed} />,
      container
    );
    const button = await vi.waitFor(() => getByRole(container, "button", { name: "Connect tools" }));
    expect(within(container).queryByText("Restart tour")).toBeNull();
    button.click();
    expect(connectPromptRequest()?.agentId).toBe("scribe");
    clearConnectPromptRequest();
    dispose();
  });

  it("hides Connect tools when no extension is starred as top", async () => {
    fetchTopExtensionsMock.mockResolvedValueOnce({ extensions: [], mcp: [] });
    setCapabilitiesForTests({
      multiUser: true,
      user: { id: "u1", role: "user" },
      extensions: { projects: true },
    } as never);
    setPathname("/chat/scribe");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const [collapsed] = createSignal(false);
    const dispose = render(
      () => <AgentSidebar collapsed={collapsed} />,
      container
    );
    await vi.waitFor(() => expect(fetchTopExtensionsMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(within(container).queryByText("Restart tour")).toBeNull();
    expect(queryByRole(container, "button", { name: "Connect tools" })).toBeNull();
    dispose();
  });

  it("hides Connect tools outside agent chat routes", () => {
    setCapabilitiesForTests({
      multiUser: true,
      user: { id: "u1", role: "user" },
      extensions: { projects: true },
    } as never);
    localStorage.removeItem("mage:collapsed-chat-projects");
    fetchChatProjectsMock.mockReset();
    fetchChatProjectsMock.mockResolvedValue({ items: [] });
    moveChatToProjectMock.mockReset();
    moveChatToProjectMock.mockResolvedValue(undefined);
    setPathname("/projects");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const [collapsed] = createSignal(false);
    const dispose = render(
      () => <AgentSidebar collapsed={collapsed} />,
      container
    );
    expect(within(container).queryByText("Restart tour")).toBeNull();
    expect(queryByRole(container, "button", { name: "Connect tools" })).toBeNull();
    dispose();
  });

  it("shows Archive menu item for non-main session and calls archiveAgentSession", async () => {
    vi.useFakeTimers();
    fetchAgentSessionsMock.mockResolvedValueOnce({
      items: [
        {
          agentId: "alpha",
          sessionId: "s1",
          createdAt: Date.now(),
          lastActivity: Date.now(),
          messageCount: 1,
          firstUserMessage: "Regular chat",
          isMain: false,
          pinned: null,
        },
      ],
    }).mockResolvedValue({ items: [] });
    setPathname("/chat/alpha");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(
      () => <AgentSidebar collapsed={() => false} />,
      container
    );
    await vi.advanceTimersByTimeAsync(1);
    await openSidebarMenu(container);
    const actions = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".session-action"));
    expect(actions().find((btn) => btn.textContent?.includes("Archive"))).toBeTruthy();
    actions().find((btn) => btn.textContent?.includes("Archive"))!.click();
    await vi.advanceTimersByTimeAsync(1);
    expect(archiveAgentSessionMock).toHaveBeenCalledWith("alpha", "s1", true);
    expect(container.querySelector(".session-title-text")).toBeNull();
    dispose();
  });

  it("hides Archive menu item for main session", async () => {
    vi.useFakeTimers();
    fetchAgentSessionsMock.mockResolvedValue({
      items: [
        {
          agentId: "alpha",
          sessionId: "main",
          createdAt: Date.now(),
          lastActivity: Date.now(),
          messageCount: 5,
          firstUserMessage: "Main chat",
          isMain: true,
          pinned: null,
        },
      ],
    });
    setPathname("/chat/alpha");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(
      () => <AgentSidebar collapsed={() => false} />,
      container
    );
    await vi.advanceTimersByTimeAsync(1);
    await openSidebarMenu(container);
    const actions = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".session-action"));
    expect(actions().find((btn) => btn.textContent?.includes("Archive"))).toBeFalsy();
    dispose();
  });

  it("shows separator before Delete", async () => {
    vi.useFakeTimers();
    fetchAgentSessionsMock.mockResolvedValue({
      items: [
        {
          agentId: "alpha",
          sessionId: "s1",
          createdAt: Date.now(),
          lastActivity: Date.now(),
          messageCount: 1,
          firstUserMessage: "Test chat",
          isMain: false,
          pinned: null,
        },
      ],
    });
    setPathname("/chat/alpha");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(
      () => <AgentSidebar collapsed={() => false} />,
      container
    );
    await vi.advanceTimersByTimeAsync(1);
    await openSidebarMenu(container);
    expect(document.querySelector("hr.session-menu-separator")).toBeTruthy();
    dispose();
  });

  it("opens the single-user settings menu with the sidebar hidden", async () => {
    vi.useFakeTimers();
    fetchAgentSessionsMock.mockResolvedValue({ items: [] });
    setPathname("/chat/alpha");
    setCapabilitiesForTests({ multiUser: false });
    const container = document.createElement("div");
    document.body.appendChild(container);
    setSidebarCollapsedPersistent(true);
    const dispose = render(() => <LeftNavShell />, container);
    await vi.advanceTimersByTimeAsync(1);
    getByRole(container, "button", { name: "Settings" }).click();
    const menu = getByRole(container, "menu");
    expect(getByRole(menu, "menuitem", { name: "Archive" }).getAttribute("href")).toBe("/archive");
    expect(getByRole(menu, "menuitem", { name: "Settings" }).getAttribute("href")).toBe("/settings");
    expect(queryByRole(menu, "menuitem", { name: "Sign out" })).toBeNull();
    dispose();
    setSidebarCollapsedPersistent(false);
    container.remove();
  });

  it("closes session menu on outside click", async () => {
    vi.useFakeTimers();
    fetchAgentSessionsMock.mockResolvedValue({
      items: [
        {
          agentId: "alpha",
          sessionId: "s1",
          createdAt: Date.now(),
          lastActivity: Date.now(),
          messageCount: 3,
          firstUserMessage: "Test chat",
          isMain: false,
          pinned: null,
        },
      ],
    });
    setPathname("/chat/alpha");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(
      () => <AgentSidebar collapsed={() => false} />,
      container
    );
    await vi.advanceTimersByTimeAsync(1);
    const menu = container.querySelector<HTMLDetailsElement>("details.session-actions");
    expect(menu).toBeTruthy();
    expect(menu!.open).toBe(false);
    // Open menu
    await openSidebarMenu(container);
    expect(menu!.open).toBe(true);
    // Click outside (on document.body which doesn't contain the menu)
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(menu!.open).toBe(false);
    dispose();
  });

  it("closes session menu on Escape key", async () => {
    vi.useFakeTimers();
    fetchAgentSessionsMock.mockResolvedValue({
      items: [
        {
          agentId: "alpha",
          sessionId: "s1",
          createdAt: Date.now(),
          lastActivity: Date.now(),
          messageCount: 3,
          firstUserMessage: "Test chat",
          isMain: false,
          pinned: null,
        },
      ],
    });
    setPathname("/chat/alpha");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(
      () => <AgentSidebar collapsed={() => false} />,
      container
    );
    await vi.advanceTimersByTimeAsync(1);
    const menu = container.querySelector<HTMLDetailsElement>("details.session-actions");
    expect(menu).toBeTruthy();
    // Open menu
    await openSidebarMenu(container);
    expect(menu!.open).toBe(true);
    // Press Escape
    const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    document.dispatchEvent(escapeEvent);
    await vi.advanceTimersByTimeAsync(0);
    expect(menu!.open).toBe(false);
    dispose();
  });

  it("shows toast on successful archive", async () => {
    vi.useFakeTimers();
    fetchAgentSessionsMock.mockResolvedValue({
      items: [
        {
          agentId: "alpha",
          sessionId: "s1",
          createdAt: Date.now(),
          lastActivity: Date.now(),
          messageCount: 3,
          firstUserMessage: "Archive me",
          isMain: false,
          pinned: null,
        },
      ],
    });
    setPathname("/chat/alpha");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(
      () => <AgentSidebar collapsed={() => false} />,
      container
    );
    await vi.advanceTimersByTimeAsync(1);
    await openSidebarMenu(container);
    const archiveButton = Array.from(document.querySelectorAll<HTMLButtonElement>(".session-action")).find(
      (btn) => btn.textContent?.includes("Archive")
    );
    expect(archiveButton).toBeTruthy();
    archiveButton!.click();
    await vi.advanceTimersByTimeAsync(1);
    expect(showToastMock).toHaveBeenCalledWith("Chat archived", "success");
    dispose();
  });
});
