// @vitest-environment jsdom
import { createComputed, createRoot, createSignal } from "solid-js";
import { beforeEach, describe, expect, it } from "vitest";
import { createAppViews, viewKey, type AppViewCall } from "./appViews";
import { load, save } from "./appViewStorage";

const drawing = { server: "fixture", tool: "draw", resourceUri: "ui://drawing" };
const call = (id: string, ref = true): AppViewCall => ({
  id, timestamp: 1, view: drawing, result: ref ? { view: { ...drawing, recordId: id } } : undefined,
});
const fileView = { server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer" };
const fileCall = (id: string, filename: string): AppViewCall => ({
  id, timestamp: 1, view: fileView,
  result: { view: { ...fileView, recordId: id, file: { fileId: id, filename, mimeType: "text/markdown", size: 957 } } },
});

describe("app views", () => {
  beforeEach(() => sessionStorage.clear());

  it("restores available tabs in saved order, drops missing keys and chooses the saved active tab", () => {
    createRoot((dispose) => {
      const views = createAppViews(() => "session", () => [fileCall("a", "a.md"), fileCall("b", "b.md")]);
      views.restore({ tabs: [
        { key: "yoplai\nui://yoplai/file-viewer\nb.md" },
        { key: "missing" },
        { key: "yoplai\nui://yoplai/file-viewer\na.md" },
        { key: "yoplai\nui://yoplai/file-viewer\nb.md" },
      ], active: "yoplai\nui://yoplai/file-viewer\na.md" });
      expect(views.tabs().map((tab) => tab.key)).toEqual([
        "yoplai\nui://yoplai/file-viewer\nb.md",
        "yoplai\nui://yoplai/file-viewer\na.md",
      ]);
      expect(views.activeKey()).toBe("yoplai\nui://yoplai/file-viewer\na.md");
      expect(views.panel()?.latest.id).toBe("a");
      dispose();
    });
  });

  it("restores a standalone dashboard without history and converts it when the view arrives", () => {
    createRoot((dispose) => {
      const [calls, setCalls] = createSignal<AppViewCall[]>([]);
      const [scope, setScope] = createSignal("maple:chat");
      const views = createAppViews(() => "session", calls, scope);
      views.restore({ tabs: [{ key: "yoplai\nui://yoplai/dashboard\ngarden", frame: { id: "garden", title: "Garden" } }], active: "missing" });
      expect(views.frame()).toEqual({ kind: "dashboard", id: "garden", title: "Garden" });
      expect(views.activeKey()).toBe("yoplai\nui://yoplai/dashboard\ngarden");
      const view = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard", key: "garden" };
      setCalls([{ id: "garden-result", timestamp: 1, result: { view: { ...view, recordId: "garden-record" } } }]);
      expect(views.frame()).toBeUndefined();
      expect(views.panel()?.latest.id).toBe("garden-result");
      setScope("maple:other-chat");
      expect(views.tabs()).toEqual([]);
      dispose();
    });
  });

  it("keeps a remote dashboard separate from a local one with the same ID, saves its gateway, and restores it", () => {
    createRoot((dispose) => {
      const views = createAppViews(() => "session", () => [], undefined, { agentId: () => "maple@east", ready: () => true });
      views.openFrame({ kind: "dashboard", id: "garden", title: "Dashboard" });
      views.openFrame({ kind: "dashboard", id: "garden", title: "Dashboard", gateway: "east", query: "week=3" });
      expect(views.tabs().map((tab) => tab.key)).toEqual([
        "yoplai\nui://yoplai/dashboard\ngarden",
        "yoplai\nui://yoplai/dashboard\neast\ngarden",
      ]);
      const saved = load("maple@east", "session");
      expect(saved?.tabs.map((tab) => tab.frame)).toEqual([
        { id: "garden", title: "Dashboard" },
        { id: "garden", title: "Dashboard", gateway: "east", query: "week=3" },
      ]);
      const restored = createAppViews(() => "session", () => []);
      restored.restore(saved!);
      expect(restored.tabs().map((tab) => ("frame" in tab ? tab.frame : undefined))).toEqual([
        { kind: "dashboard", id: "garden", title: "Dashboard" },
        { kind: "dashboard", id: "garden", title: "Dashboard", gateway: "east", query: "week=3" },
      ]);
      dispose();
    });
  });

  it("turns an explicit remote dashboard into the captured view of the same dashboard and keeps one tab", () => {
    createRoot((dispose) => {
      const [calls, setCalls] = createSignal<AppViewCall[]>([]);
      const views = createAppViews(() => "session", calls, undefined, undefined, () => "east");
      views.openFrame({ kind: "dashboard", id: "garden", title: "Garden", gateway: "east" });
      const key = "yoplai\nui://yoplai/dashboard\neast\ngarden";
      expect(views.tabs().map((tab) => tab.key)).toEqual([key]);
      const view = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard", key: "garden" };
      setCalls([{ id: "garden-result", timestamp: 1, result: { view: { ...view, recordId: "garden-record" } } }]);
      expect(views.frame()).toBeUndefined();
      expect(views.tabs().map((tab) => tab.key)).toEqual([key]);
      expect(views.panel()?.latest.id).toBe("garden-result");
      views.open(key);
      expect(views.tabs()).toHaveLength(1);
      setCalls([
        { id: "garden-result", timestamp: 1, result: { view: { ...view, recordId: "garden-record" } } },
        { id: "garden-update", timestamp: 2, result: { view: { ...view, recordId: "garden-record-2" } } },
      ]);
      expect(views.tabs()).toHaveLength(1);
      expect(views.panel()?.latest.id).toBe("garden-update");
      dispose();
    });
  });

  it("keeps a captured local dashboard separate from a remote one with the same ID", () => {
    createRoot((dispose) => {
      const view = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard", key: "garden" };
      const calls = [{ id: "r", timestamp: 1, result: { view: { ...view, recordId: "x" } } }];
      const remote = createAppViews(() => "session", () => calls, undefined, undefined, () => "east");
      const local = createAppViews(() => "session", () => calls);
      remote.open("yoplai\nui://yoplai/dashboard\neast\ngarden");
      local.open("yoplai\nui://yoplai/dashboard\ngarden");
      expect(remote.panel()?.key).toBe("yoplai\nui://yoplai/dashboard\neast\ngarden");
      expect(local.panel()?.key).toBe("yoplai\nui://yoplai/dashboard\ngarden");
      dispose();
    });
  });

  it("merges saved tabs around a pre-open dashboard, keeps its active key and appends other open tabs", () => {
    createRoot((dispose) => {
      const [calls, setCalls] = createSignal([fileCall("a", "a.md"), fileCall("b", "b.md"), fileCall("c", "c.md")]);
      const views = createAppViews(() => "session", calls);
      const a = "yoplai\nui://yoplai/file-viewer\na.md";
      const b = "yoplai\nui://yoplai/file-viewer\nb.md";
      const c = "yoplai\nui://yoplai/file-viewer\nc.md";
      const garden = "yoplai\nui://yoplai/dashboard\ngarden";
      views.open(c);
      views.open(a);
      views.openFrame({ kind: "dashboard", id: "garden", title: "Linked garden" });
      setCalls([fileCall("b", "b.md"), fileCall("c", "c.md")]);
      views.restore({ tabs: [{ key: a }, { key: garden, frame: { id: "garden", title: "Old garden" } }, { key: b }, { key: a }], active: b });
      expect(views.tabs().map((tab) => tab.key)).toEqual([a, garden, b, c]);
      expect(views.activeKey()).toBe(garden);
      expect(views.frame()?.title).toBe("Linked garden");
      dispose();
    });
  });

  it("saves opened views under the concrete agent and session", () => {
    createRoot((dispose) => {
      const views = createAppViews(() => "morning", () => [fileCall("a", "a.md")], undefined, { agentId: () => "maple", ready: () => true });
      views.open("yoplai\nui://yoplai/file-viewer\na.md");
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: "yoplai\nui://yoplai/file-viewer\na.md" }], active: "yoplai\nui://yoplai/file-viewer\na.md" });
      expect(load("birch", "morning")).toBeUndefined();
      expect(load("maple", "evening")).toBeUndefined();
      dispose();
    });
  });

  it("saves dashboard links without view data", () => {
    createRoot((dispose) => {
      const views = createAppViews(() => "morning", () => [], undefined, { agentId: () => "maple", ready: () => true });
      views.openFrame({ kind: "dashboard", id: "garden", title: "Garden" });
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: "yoplai\nui://yoplai/dashboard\ngarden", frame: { id: "garden", title: "Garden" } }], active: "yoplai\nui://yoplai/dashboard\ngarden" });
      dispose();
    });
  });

  it("saves activation of another open tab, including opening it again", () => {
    createRoot((dispose) => {
      const views = createAppViews(() => "morning", () => [fileCall("a", "a.md"), fileCall("b", "b.md")], undefined, { agentId: () => "maple", ready: () => true });
      const a = "yoplai\nui://yoplai/file-viewer\na.md";
      const b = "yoplai\nui://yoplai/file-viewer\nb.md";
      views.open(a);
      views.open(b);
      views.activate(a);
      expect(load("maple", "morning")?.active).toBe(a);
      views.open(b);
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: a }, { key: b }], active: b });
      dispose();
    });
  });

  it("saves the user's reordered tabs while keeping the same active tab", () => {
    createRoot((dispose) => {
      const views = createAppViews(() => "morning", () => [fileCall("a", "a.md"), fileCall("b", "b.md")], undefined, { agentId: () => "maple", ready: () => true });
      const a = "yoplai\nui://yoplai/file-viewer\na.md";
      const b = "yoplai\nui://yoplai/file-viewer\nb.md";
      views.open(a);
      views.open(b);
      views.move(b, 0);
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: b }, { key: a }], active: b });
      dispose();
    });
  });

  it("saves closed tabs and removes the saved entry when the user closes the last tab", () => {
    createRoot((dispose) => {
      const views = createAppViews(() => "morning", () => [fileCall("a", "a.md"), fileCall("b", "b.md")], undefined, { agentId: () => "maple", ready: () => true });
      const a = "yoplai\nui://yoplai/file-viewer\na.md";
      const b = "yoplai\nui://yoplai/file-viewer\nb.md";
      views.open(a);
      views.open(b);
      views.closeTab(b);
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: a }], active: a });
      views.closeTab(a);
      expect(load("maple", "morning")).toBeUndefined();
      expect(sessionStorage.getItem("mage.chat-panel-tabs.v1:maple:morning")).toBeNull();
      dispose();
    });
  });

  it("saves the restored state after missing history tabs are dropped", () => {
    createRoot((dispose) => {
      save("maple", "morning", { tabs: [{ key: "missing" }, { key: "yoplai\nui://yoplai/file-viewer\na.md" }], active: "missing" });
      const views = createAppViews(() => "morning", () => [fileCall("a", "a.md")], undefined, { agentId: () => "maple", ready: () => true });
      views.restore(load("maple", "morning"));
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: "yoplai\nui://yoplai/file-viewer\na.md" }], active: "yoplai\nui://yoplai/file-viewer\na.md" });
      views.restore({ tabs: [{ key: "missing" }] });
      expect(views.tabs()).toHaveLength(1);
      dispose();
    });
  });

  it("holds frame and restored-tab writes until the mount finishes restoring", () => {
    createRoot((dispose) => {
      const a = "yoplai\nui://yoplai/file-viewer\na.md";
      const garden = "yoplai\nui://yoplai/dashboard\ngarden";
      save("maple", "morning", { tabs: [{ key: a }], active: a });
      const [ready, setReady] = createSignal(false);
      const views = createAppViews(() => "morning", () => [fileCall("a", "a.md")], undefined, { agentId: () => "maple", ready });
      views.openFrame({ kind: "dashboard", id: "garden", title: "Garden" });
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: a }], active: a });
      views.restore(load("maple", "morning"));
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: a }], active: a });
      setReady(true);
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: a }, { key: garden, frame: { id: "garden", title: "Garden" } }], active: garden });
      dispose();
    });
  });

  it.each([false, true])("saves a fresh-chat dashboard only after the concrete session and restore step are ready (%s)", (initialReady) => {
    createRoot((dispose) => {
      const [session, setSession] = createSignal<string>();
      const [ready, setReady] = createSignal(initialReady);
      const views = createAppViews(session, () => [], undefined, { agentId: () => "maple", ready });
      views.openFrame({ kind: "dashboard", id: "garden", title: "Garden" });
      expect(sessionStorage.length).toBe(0);
      setSession("morning");
      if (!initialReady) expect(load("maple", "morning")).toBeUndefined();
      setReady(true);
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: "yoplai\nui://yoplai/dashboard\ngarden", frame: { id: "garden", title: "Garden" } }], active: "yoplai\nui://yoplai/dashboard\ngarden" });
      dispose();
    });
  });

  it("keeps saved chats intact through programmatic resets and discards held writes from the chat left", () => {
    createRoot((dispose) => {
      const [session, setSession] = createSignal("morning");
      const [scope, setScope] = createSignal("maple:morning");
      const [ready, setReady] = createSignal(true);
      const views = createAppViews(session, () => [fileCall("a", "a.md")], scope, { agentId: () => "maple", ready });
      const a = "yoplai\nui://yoplai/file-viewer\na.md";
      views.open(a);
      views.close();
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: a }], active: a });
      views.open(a);
      setScope("maple:evening");
      expect(views.tabs()).toEqual([]);
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: a }], active: a });
      save("maple", "evening", { tabs: [{ key: "evening-sketch" }] });
      setReady(false);
      views.openFrame({ kind: "dashboard", id: "garden", title: "Garden" });
      setSession("evening");
      setReady(true);
      expect(load("maple", "evening")).toEqual({ tabs: [{ key: "evening-sketch" }] });
      setSession("morning");
      expect(views.tabs()).toEqual([]);
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: a }], active: a });
      dispose();
      expect(load("maple", "morning")).toEqual({ tabs: [{ key: a }], active: a });
    });
  });

  it("updates an inactive tab while retaining its latest call through empty and older reconnect snapshots", () => {
    createRoot((dispose) => {
      const [calls, setCalls] = createSignal([fileCall("a-first", "a.md"), fileCall("a-newest", "a.md"), fileCall("b", "b.md")]);
      const views = createAppViews(() => "session", calls);
      const a = "yoplai\nui://yoplai/file-viewer\na.md";
      const b = "yoplai\nui://yoplai/file-viewer\nb.md";
      views.open(a);
      views.open(b);
      setCalls([]);
      setCalls([fileCall("a-first", "a.md"), fileCall("a-older", "a.md")]);
      views.activate(a);
      expect(views.panel()?.latest.id).toBe("a-newest");
      views.activate(b);
      setCalls([fileCall("a-first", "a.md"), fileCall("a-newest", "a.md"), fileCall("a-update", "a.md")]);
      expect(views.activeKey()).toBe(b);
      views.activate(a);
      expect(views.panel()?.latest.id).toBe("a-update");
      views.open(a);
      expect(views.panel()?.latest.id).toBe("a-update");
      expect(views.tabs()).toHaveLength(2);
      dispose();
    });
  });
  it("resolves and reports delivered files from inactive tabs after history leaves the projection", () => {
    createRoot((dispose) => {
      const [calls, setCalls] = createSignal([fileCall("a", "a.md"), fileCall("b", "b.md")]);
      const views = createAppViews(() => "session", calls);
      const a = "yoplai\nui://yoplai/file-viewer\na.md";
      const b = "yoplai\nui://yoplai/file-viewer\nb.md";
      views.open(a);
      views.open(b);
      setCalls([]);
      expect(views.fileOf("a")).toEqual({ fileId: "a", filename: "a.md", mimeType: "text/markdown", size: 957 });
      views.reportShown(a, "a");
      views.reportShown(b, "b");
      expect(views.shownCallOf(a)).toBe("a");
      expect(views.shownCallOf(b)).toBe("b");
      expect(views.hidesFileCard("a")).toBe(true);
      expect(views.hidesFileCard("b")).toBe(true);
      expect(views.activeKey()).toBe(b);
      dispose();
    });
  });
  it("reorders tabs without switching the active view and closes to the neighbour in the new order", () => {
    createRoot((dispose) => {
      const views = createAppViews(() => "session", () => [fileCall("a", "a.md"), fileCall("b", "b.md"), fileCall("c", "c.md")]);
      const a = "yoplai\nui://yoplai/file-viewer\na.md";
      const b = "yoplai\nui://yoplai/file-viewer\nb.md";
      const c = "yoplai\nui://yoplai/file-viewer\nc.md";
      views.open(a);
      views.open(b);
      views.open(c);
      views.activate(b);
      views.move(b, 0);
      expect(views.tabs().map((tab) => tab.key)).toEqual([b, a, c]);
      expect(views.activeKey()).toBe(b);
      expect(views.panel()?.latest.id).toBe("b");
      views.closeTab(b);
      expect(views.activeKey()).toBe(a);
      views.closeTab(c);
      expect(views.activeKey()).toBe(a);
      dispose();
    });
  });
  it("closes an active tab to its right neighbour, then left neighbour, then closes the panel", () => {
    createRoot((dispose) => {
      const views = createAppViews(() => "session", () => [fileCall("a", "a.md"), fileCall("b", "b.md"), fileCall("c", "c.md")]);
      const a = "yoplai\nui://yoplai/file-viewer\na.md";
      const b = "yoplai\nui://yoplai/file-viewer\nb.md";
      const c = "yoplai\nui://yoplai/file-viewer\nc.md";
      views.open(a);
      views.open(b);
      views.open(c);
      views.activate(b);
      views.closeTab(b);
      expect(views.tabs().map((tab) => tab.key)).toEqual([a, c]);
      expect(views.activeKey()).toBe(c);
      views.closeTab(c);
      expect(views.activeKey()).toBe(a);
      expect(views.panel()?.latest.id).toBe("a");
      views.closeTab(a);
      expect(views.tabs()).toEqual([]);
      expect(views.activeKey()).toBeUndefined();
      expect(views.panel()).toBeUndefined();
      dispose();
    });
  });
  it("clears shown files when the agent/chat scope changes even with the same resolved session id", () => {
    createRoot((dispose) => {
      const [scope, setScope] = createSignal("agent-a:chat");
      const views = createAppViews(() => "same-session-id", () => [fileCall("file", "report.md")], scope);
      views.reportShown("yoplai\nui://yoplai/file-viewer\nreport.md", "file");
      expect(views.hidesFileCard("file")).toBe(true);
      setScope("agent-b:chat");
      expect(views.hidesFileCard("file")).toBe(false);
      dispose();
    });
  });
  it("keeps a dashboard opened from a fresh chat through the first message, then clears on chat switches", () => {
    createRoot((dispose) => {
      const [session, setSession] = createSignal<string | undefined>(undefined);
      const [scope, setScope] = createSignal("agent-a:fresh");
      const [calls, setCalls] = createSignal<AppViewCall[]>([fileCall("notes", "notes.md")]);
      const views = createAppViews(session, calls, scope);
      views.open("yoplai\nui://yoplai/file-viewer\nnotes.md");
      views.openFrame({ kind: "dashboard", id: "garden", title: "Dashboard" });
      expect(views.frame()).toEqual({ kind: "dashboard", id: "garden", title: "Dashboard" });
      expect(views.tabs().map((tab) => tab.key)).toEqual(["yoplai\nui://yoplai/file-viewer\nnotes.md", "yoplai\nui://yoplai/dashboard\ngarden"]);
      setSession("first-session");
      expect(views.frame()?.id).toBe("garden");
      expect(views.tabs()).toHaveLength(2);
      const ref = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard", key: "garden" };
      setCalls([{ id: "created", timestamp: 1, view: ref, result: { view: { ...ref, recordId: "record-1" } } }]);
      expect(views.frame()).toBeUndefined();
      expect(views.panel()?.latest.id).toBe("created");
      views.openFrame({ kind: "dashboard", id: "garden", title: "Dashboard" });
      expect(views.tabs()).toHaveLength(2);
      expect(views.panel()?.latest.id).toBe("created");
      setCalls((current) => [...current, { id: "updated", timestamp: 2, view: ref, result: { view: { ...ref, recordId: "record-2" } } }]);
      expect(views.panel()?.latest.id).toBe("updated");
      setScope("agent-a:another-chat");
      expect(views.panel()).toBeUndefined();
      expect(views.frame()).toBeUndefined();
      expect(views.tabs()).toEqual([]);
      views.openFrame({ kind: "dashboard", id: "garden", title: "Dashboard" });
      setScope("agent-b:fresh");
      expect(views.frame()).toBeUndefined();
      dispose();
    });
  });
  it("updates the same dashboard key while keeping other dashboards in their own views", () => {
    createRoot((dispose) => {
      const dashboard = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
      const dashboardCall = (id: string, key: string): AppViewCall => ({ id, timestamp: 1, view: dashboard, result: { view: { ...dashboard, recordId: id, key } } });
      const [calls, setCalls] = createSignal([dashboardCall("first", "garden"), dashboardCall("other", "weather")]);
      const views = createAppViews(() => "session", calls);
      expect(viewKey(calls()[0].result!.view!)).toBe("yoplai\nui://yoplai/dashboard\ngarden");
      views.open("yoplai\nui://yoplai/dashboard\ngarden");
      setCalls((current) => [...current, dashboardCall("revised", "garden")]);
      expect(views.panel()?.latest.id).toBe("revised");
      expect([views.roleOf("first"), views.roleOf("other"), views.roleOf("revised")]).toEqual(["link", "host", "panel-card"]);
      expect(views.viewOf("other")?.latest.id).toBe("other");
      dispose();
    });
  });
  it("separates filenames and reuses an exact filename without changing non-file keys", () => {
    createRoot((dispose) => {
      const a = fileCall("a-v1", "a.md");
      const b = fileCall("b-v1", "b.md");
      const aAgain = fileCall("a-v2", "a.md");
      const views = createAppViews(() => "session", () => [a, b, aAgain]);
      expect(viewKey(a.result!.view!)).toBe("yoplai\nui://yoplai/file-viewer\na.md");
      expect(viewKey(b.result!.view!)).toBe("yoplai\nui://yoplai/file-viewer\nb.md");
      expect(viewKey(drawing)).toBe("fixture\nui://drawing");
      expect([views.roleOf("a-v1"), views.roleOf("b-v1"), views.roleOf("a-v2")]).toEqual(["link", "host", "host"]);
      expect(views.viewOf("a-v1")?.latest.id).toBe("a-v2");
      views.open("yoplai\nui://yoplai/file-viewer\nb.md");
      expect(views.panel()?.latest.id).toBe("b-v1");
      expect(views.roleOf("a-v2")).toBe("host");
      dispose();
    });
  });
  it("moves the inline host to the updated call and shows the panel card there while the panel is open", () => {
    createRoot((dispose) => {
      const [calls, setCalls] = createSignal([call("old")]);
      const views = createAppViews(() => "session", calls);
      expect(views.roleOf("old")).toBe("host");
      setCalls([call("old"), call("new")]);
      expect([views.roleOf("old"), views.roleOf("new")]).toEqual(["link", "host"]);
      views.open("fixture\nui://drawing");
      expect([views.roleOf("old"), views.roleOf("new")]).toEqual(["link", "panel-card"]);
      dispose();
    });
  });
  it("hides only the delivered file and restores superseded or failed view cards", () => {
    createRoot((dispose) => {
      const first = fileCall("a-v1", "a.md");
      const [calls, setCalls] = createSignal([first]);
      const views = createAppViews(() => "session", calls);
      const key = "yoplai\nui://yoplai/file-viewer\na.md";
      expect(views.hidesFileCard("a-v1")).toBe(false);
      expect(views.shownFileOf(key)).toBeUndefined();
      expect(views.fileOf("a-v1")).toEqual({ fileId: "a-v1", filename: "a.md", mimeType: "text/markdown", size: 957 });
      views.reportShown(key, "a-v1");
      expect(views.hidesFileCard("a-v1")).toBe(true);
      expect(views.shownFileOf(key)?.fileId).toBe("a-v1");
      setCalls([first, fileCall("a-v2", "a.md")]);
      expect(views.hidesFileCard("a-v1")).toBe(true);
      expect(views.hidesFileCard("a-v2")).toBe(false);
      views.reportShown(key, "a-v2");
      expect(views.hidesFileCard("a-v1")).toBe(false);
      expect(views.hidesFileCard("a-v2")).toBe(true);
      expect(views.shownFileOf(key)?.fileId).toBe("a-v2");
      expect(views.hidesFileCard("unknown")).toBe(false);
      views.reportShown(key, undefined);
      expect(views.hidesFileCard("a-v2")).toBe(false);
      expect(views.shownFileOf(key)).toBeUndefined();
      dispose();
    });
  });
  it("resets shown files on a session change even when call ids are reused", () => {
    createRoot((dispose) => {
      const [session, setSession] = createSignal("one");
      const views = createAppViews(session, () => [fileCall("report", "report.md")]);
      const key = "yoplai\nui://yoplai/file-viewer\nreport.md";
      views.reportShown(key, "report");
      expect(views.hidesFileCard("report")).toBe(true);
      setSession("two");
      expect(views.hidesFileCard("report")).toBe(false);
      expect(views.shownFileOf(key)).toBeUndefined();
      setSession("one");
      expect(views.hidesFileCard("report")).toBe(false);
      dispose();
    });
  });
  it("retains shown metadata and the panel's current file through empty or stale history", () => {
    createRoot((dispose) => {
      const first = fileCall("a-v1", "a.md");
      const second = fileCall("a-v2", "a.md");
      const [calls, setCalls] = createSignal([first, second]);
      const views = createAppViews(() => "session", calls);
      const key = "yoplai\nui://yoplai/file-viewer\na.md";
      views.open(key);
      views.reportShown(key, "a-v1");
      setCalls([]);
      expect(views.fileOf("a-v1")?.fileId).toBe("a-v1");
      expect(views.fileOf("a-v2")?.fileId).toBe("a-v2");
      expect(views.hidesFileCard("a-v1")).toBe(true);
      views.reportShown(key, "a-v2");
      expect(views.hidesFileCard("a-v1")).toBe(false);
      expect(views.hidesFileCard("a-v2")).toBe(true);
      setCalls([first]);
      expect(views.shownFileOf(key)?.fileId).toBe("a-v2");
      expect(views.fileOf("a-v2")?.fileId).toBe("a-v2");
      views.reportShown(key, "a-v2");
      expect(views.hidesFileCard("a-v2")).toBe(true);
      views.close();
      expect(views.fileOf("a-v2")?.fileId).toBe("a-v2");
      dispose();
    });
  });
  it("keeps the shown file when it is restored after leaving the projection", () => {
    createRoot((dispose) => {
      const [calls, setCalls] = createSignal([fileCall("a-v1", "a.md")]);
      const views = createAppViews(() => "session", calls);
      const key = "yoplai\nui://yoplai/file-viewer\na.md";
      views.reportShown(key, "a-v1");
      setCalls([fileCall("a-v2", "a.md")]);
      views.reportShown(key, "a-v1");
      expect(views.shownFileOf(key)?.filename).toBe("a.md");
      expect(views.hidesFileCard("a-v1")).toBe(true);
      dispose();
    });
  });
  it("deduplicates captured history/live sends while pending and failed sends stay outside file views", () => {
    createRoot((dispose) => {
      const pending = { id: "pending", timestamp: 1, view: fileView };
      const failed = { id: "failed", timestamp: 1, view: fileView, result: {} };
      const views = createAppViews(() => "session", () => [
        { ...fileCall("a-v1", "a.md"), history: true },
        { ...pending, id: "a-v1" },
        fileCall("b-v1", "b.md"),
        pending, failed,
        fileCall("a-v2", "a.md"),
        { ...pending, id: "a-v2" },
      ]);
      expect(views.isLiveDuplicate("a-v1")).toBe(true);
      expect(views.viewOf("a-v1")?.calls.map((item) => item.id)).toEqual(["a-v1", "a-v2"]);
      expect([views.roleOf("pending"), views.roleOf("failed")]).toEqual(["none", "none"]);
      expect(views.fileOf("a-v1")?.fileId).toBe("a-v1");
      views.open("yoplai\nui://yoplai/file-viewer");
      expect(views.panel()).toBeUndefined();
      const aKey = "yoplai\nui://yoplai/file-viewer\na.md";
      const bKey = "yoplai\nui://yoplai/file-viewer\nb.md";
      views.reportShown(aKey, "a-v1");
      views.reportShown(bKey, "b-v1");
      expect(views.hidesFileCard("a-v1")).toBe(true);
      expect(views.hidesFileCard("b-v1")).toBe(true);
      views.reportShown(aKey, "a-v2");
      expect(views.hidesFileCard("a-v1")).toBe(false);
      expect(views.hidesFileCard("a-v2")).toBe(true);
      expect(views.hidesFileCard("b-v1")).toBe(true);
      views.reportShown(aKey, undefined);
      expect(views.hidesFileCard("a-v2")).toBe(false);
      expect(views.hidesFileCard("b-v1")).toBe(true);
      dispose();
    });
  });
  it("does not restore a panel when returning to a previous session", () => {
    createRoot((dispose) => {
      const [session, setSession] = createSignal("one");
      const views = createAppViews(session, () => [call("a"), fileCall("notes", "notes.md")]);
      views.open("yoplai\nui://yoplai/file-viewer\nnotes.md");
      views.open("fixture\nui://drawing");
      expect(views.panel()?.latest.id).toBe("a");
      expect(views.tabs()).toHaveLength(2);
      setSession("two");
      expect(views.panel()).toBeUndefined();
      expect(views.tabs()).toEqual([]);
      expect(views.activeKey()).toBeUndefined();
      setSession("one");
      expect(views.panel()).toBeUndefined();
      expect(views.roleOf("a")).toBe("host");
      dispose();
    });
  });
  it("keeps an open panel on its newest call through empty and stale projections, then resets with the session", () => {
    createRoot((dispose) => {
      const [session, setSession] = createSignal("one");
      const [calls, setCalls] = createSignal([call("a"), call("b")]);
      const views = createAppViews(session, calls);
      views.open("fixture\nui://drawing");
      expect(views.roleOf("a")).toBe("link");
      expect(views.roleOf("b")).toBe("panel-card");
      expect(views.panel()?.latest.id).toBe("b");
      setCalls([]);
      expect(views.panel()?.latest.id).toBe("b");
      setCalls([call("a")]);
      expect(views.panel()?.latest.id).toBe("b");
      setCalls([call("a"), call("b"), call("c")]);
      expect(views.panel()?.latest.id).toBe("c");
      setSession("two");
      expect(views.panel()).toBeUndefined();
      dispose();
    });
  });
  it("hosts the newest successful call and links earlier calls to its latest data", () => {
    createRoot((dispose) => {
      const views = createAppViews(() => "session", () => [call("a"), call("b"), call("c")]);
      expect(viewKey(drawing)).toBe("fixture\nui://drawing");
      expect([views.roleOf("a"), views.roleOf("b"), views.roleOf("c")]).toEqual(["link", "link", "host"]);
      expect(views.viewOf("a")?.latest.id).toBe("c");
      dispose();
    });
  });
  it("moves the inline host on pagination while panel subscribers keep the latest data", () => {
    createRoot((dispose) => {
      const [calls, setCalls] = createSignal([call("b")]);
      const views = createAppViews(() => "session", calls);
      const delivered: string[] = [];
      createComputed(() => {
        const latest = views.panel()?.latest.id;
        if (latest) delivered.push(latest);
      });
      views.open("fixture\nui://drawing");
      expect(delivered.at(-1)).toBe("b");
      setCalls([call("a"), call("b")]);
      expect(views.roleOf("a")).toBe("link");
      expect(views.roleOf("b")).toBe("panel-card");
      expect(delivered.at(-1)).toBe("b");
      setCalls([call("a"), call("b"), call("c")]);
      expect(delivered.at(-1)).toBe("c");
      setCalls([call("a"), call("b")]);
      expect(views.panel()?.latest.id).toBe("c");
      views.close();
      expect(views.roleOf("a")).toBe("link");
      expect(views.roleOf("b")).toBe("host");
      expect(views.panel()).toBeUndefined();
      dispose();
    });
  });
  it("does not replace the panel's latest call with an unseen stale call at the same timestamp", () => {
    createRoot((dispose) => {
      const [calls, setCalls] = createSignal([call("a"), call("c")]);
      const views = createAppViews(() => "session", calls);
      views.open("fixture\nui://drawing");
      expect(views.panel()?.latest.id).toBe("c");
      setCalls([call("a"), call("b")]);
      expect(views.panel()?.latest.id).toBe("c");
      setCalls([call("a"), call("b"), call("c"), call("d")]);
      expect(views.panel()?.latest.id).toBe("d");
      dispose();
    });
  });
  it("deduplicates history/live calls and keeps failed or pending calls from becoming a host", () => {
    createRoot((dispose) => {
      const failed = { ...call("failed", false), result: {} };
      const other = { ...call("other"), result: { view: { ...drawing, resourceUri: "ui://other", recordId: "other" } } };
      const views = createAppViews(() => "session", () => [failed, call("a"), other, call("a"), call("pending", false)]);
      expect(views.viewOf("a")?.calls.map((item) => item.id)).toEqual(["failed", "a", "pending"]);
      expect([views.roleOf("failed"), views.roleOf("a"), views.roleOf("pending"), views.roleOf("other")]).toEqual(["link", "host", "link", "host"]);
      expect(views.viewOf("pending")?.latest.id).toBe("a");
      expect(views.roleOf("unknown")).toBe("none");
      dispose();
    });
  });
  it("opens interleaved apps in separate tabs and activates an existing tab without duplicating it", () => {
    createRoot((dispose) => {
      const other = (id: string): AppViewCall => ({
        ...call(id),
        view: { ...drawing, server: "other" },
        result: { view: { ...drawing, server: "other", recordId: id } },
      });
      const views = createAppViews(() => "session", () => [call("a"), other("x"), call("b"), other("y")]);
      expect([views.roleOf("a"), views.roleOf("x"), views.roleOf("b"), views.roleOf("y")]).toEqual(["link", "link", "host", "host"]);
      expect(views.viewOf("a")?.latest.id).toBe("b");
      expect(views.viewOf("x")?.latest.id).toBe("y");
      views.open("fixture\nui://drawing");
      expect(views.roleOf("b")).toBe("panel-card");
      expect(views.roleOf("y")).toBe("host");
      views.open("other\nui://drawing");
      expect(views.panel()?.key).toBe("other\nui://drawing");
      expect(views.tabs().map((tab) => tab.key)).toEqual(["fixture\nui://drawing", "other\nui://drawing"]);
      expect(views.activeKey()).toBe("other\nui://drawing");
      expect(views.roleOf("b")).toBe("panel-card");
      expect(views.roleOf("y")).toBe("panel-card");
      views.open("fixture\nui://drawing");
      expect(views.tabs()).toHaveLength(2);
      expect(views.activeKey()).toBe("fixture\nui://drawing");
      expect(views.panel()?.latest.id).toBe("b");
      views.close();
      expect(views.panel()).toBeUndefined();
      expect(views.tabs()).toEqual([]);
      expect(views.roleOf("y")).toBe("host");
      dispose();
    });
  });
  it("waits for the first captured result and prefers captured duplicate data over a pending copy", () => {
    createRoot((dispose) => {
      const failed = { ...call("failed", false), result: {} };
      const [calls, setCalls] = createSignal([failed, call("pending", false)]);
      const views = createAppViews(() => "session", calls);
      expect(views.roleOf("failed")).toBe("none");
      expect(views.roleOf("pending")).toBe("none");
      views.open("fixture\nui://drawing");
      expect(views.panel()).toBeUndefined();
      setCalls([failed, call("second"), call("second", false), call("pending", false), { ...call("late-failure", false), result: {} }]);
      expect(views.roleOf("second")).toBe("host");
      expect(views.viewOf("second")?.calls.map((item) => item.id)).toEqual(["failed", "second", "pending", "late-failure"]);
      expect(views.viewOf("pending")?.latest.id).toBe("second");
      setCalls([failed, call("second", false), call("second"), call("third")]);
      expect(views.roleOf("second")).toBe("link");
      expect(views.roleOf("third")).toBe("host");
      expect(views.viewOf("second")?.latest.id).toBe("third");
      dispose();
    });
  });
});

it("opens two same-named captures from different sessions and omits them from saved tabs", () => {
  createRoot((dispose) => {
    const [session, setSession] = createSignal("durable-main");
    const views = createAppViews(session, () => [], undefined, { agentId: () => "pif", ready: () => true });
    views.openFrame({ kind: "dashboard", id: "garden", title: "Garden" });
    const main = {
      kind: "file" as const, id: "record-main", recordId: "record-main", agentId: "pif",
      sessionId: "durable-main", toolCallId: "call-main", createdAt: 1, title: "report.csv",
      fileId: "file-main", filename: "report.csv", mimeType: "text/csv", size: 15,
    };
    const thread = { ...main, id: "record-thread", recordId: "record-thread", sessionId: "thread:x", toolCallId: "call-thread", fileId: "file-thread" };
    views.openCaptured(main);
    const mainKey = views.activeKey();
    views.openCaptured(thread);
    expect(views.activeKey()).not.toBe(mainKey);
    views.openCaptured(main);
    expect(views.activeKey()).toBe(mainKey);
    expect(views.tabs()).toHaveLength(3);
    const restored = createAppViews(session, () => []);
    restored.restore(load("pif", "durable-main"));
    expect(restored.tabs()).toHaveLength(1);
    expect(restored.frame()?.id).toBe("garden");
    setSession("thread:x");
    expect(views.tabs()).toEqual([]);
    dispose();
  });
});
