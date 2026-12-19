// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { fireEvent, getByRole, queryByRole, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import type { ModelQuota, QuotaLogin } from "../api/model-quota";
import { QuotaRings } from "./QuotaRings";
import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../lib/capabilities";

const NOW = 1_800_000_000;
const login = (over: Partial<QuotaLogin>): QuotaLogin => ({
  provider: "anthropic", accountRef: "host", source: "headers", updatedAt: NOW - 120, stale: false, error: null,
  fiveHour: { usedPercent: 38, resetAt: NOW + 6480 }, monthly: null, weekly: { usedPercent: 46, resetAt: NOW + 3 * 86400 },
  weeklyPace: 0.9, fiveHourState: "ok", ...over,
});
const quota = (logins: QuotaLogin[]): ModelQuota => ({ generatedAt: NOW, pollingEnabled: true, logins });
const claude = login({});
const chatgpt = login({ provider: "openai-codex", accountRef: "h", plan: "Plus", fiveHour: { usedPercent: 12, resetAt: NOW + 3600 } });

let dispose: (() => void) | undefined;
let fetchMock: MockInstance<typeof fetch>;
const respond = (...responses: (Response | Error)[]) => {
  const queue = [...responses];
  fetchMock.mockImplementation(async () => {
    const next = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (next instanceof Error) throw next;
    return next.clone();
  });
};
const ok = (logins: QuotaLogin[]) => Response.json(quota(logins));
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
const mount = async () => {
  dispose = render(() => <QuotaRings />, document.body);
  await flush();
};
const rings = () => within(document.body).queryAllByRole("button");

beforeEach(() => {
  window.matchMedia = () => ({ matches: false }) as MediaQueryList;
  setCapabilitiesForTests({});
  fetchMock = vi.spyOn(globalThis, "fetch");
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetCapabilitiesForTests();
});

describe("QuotaRings", () => {
  it("shows the group name and the Antigravity mark for an Antigravity ring", async () => {
    respond(ok([login({ provider: "antigravity", accountRef: "gemini", plan: "Gemini", source: "agy-usage" })]));
    await mount();
    const [ring] = rings();
    expect(ring!.getAttribute("aria-label")).toBe("Antigravity: Gemini 5-hour window 38% used, weekly 46% used");
    expect(ring!.querySelector("svg.lucide-gauge")).toBeNull();
    expect(ring!.querySelector("svg.quota-ring-logo path")?.namespaceURI).toBe("http://www.w3.org/2000/svg");
  });

  it("shows one Antigravity ring for both model groups, with a section per group in its card", async () => {
    vi.useFakeTimers();
    respond(ok([
      login({ provider: "antigravity", accountRef: "gemini", plan: "Gemini", source: "agy-usage", fiveHour: { usedPercent: 10, resetAt: NOW + 3600 }, weekly: { usedPercent: 20, resetAt: NOW + 3 * 86400 } }),
      login({ provider: "antigravity", accountRef: "claude-gpt", plan: "Claude/GPT", source: "agy-usage", fiveHour: { usedPercent: 0, resetAt: 0 }, weekly: { usedPercent: 0, resetAt: 0 } }),
      claude,
    ]));
    await mount();
    expect(rings().map((ring) => ring.getAttribute("aria-label"))).toEqual([
      "Claude: 5-hour window 38% used, weekly 46% used",
      "Antigravity: Gemini 5-hour window 10% used, weekly 20% used; Claude/GPT 5-hour window 0% used, weekly 0% used",
    ]);
    fireEvent.click(rings()[1]!);
    const card = getByRole(document.body, "dialog", { name: "Antigravity usage" });
    expect(getByRole(card, "heading", { level: 2 }).textContent).toBe("Antigravity");
    expect(within(card).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Gemini", "Claude/GPT"]);
    const gemini = within(getByRole(card, "region", { name: "Gemini" }));
    expect(gemini.getByText("10% used")).toBeTruthy();
    expect(gemini.getByText("Resets in 1h 0m")).toBeTruthy();
    const other = within(getByRole(card, "region", { name: "Claude/GPT" }));
    expect(other.getAllByText("0% used")).toHaveLength(2);
    expect(other.getAllByText("No reset scheduled")).toHaveLength(2);
  });

  it("draws the provider mark for OpenCode Go and Grok, and the generic gauge for an unknown provider", async () => {
    respond(ok([
      login({ provider: "opencode-go", accountRef: "k", source: "opencode-go-usage" }),
      login({ provider: "grok", accountRef: "g", source: "grok-billing" }),
      login({ provider: "someday", accountRef: "s" }),
    ]));
    await mount();
    const marks = Object.fromEntries(rings().map((ring) => [ring.getAttribute("aria-label")!.split(":")[0], ring]));
    expect(marks["OpenCode Go"]!.querySelectorAll("svg.quota-ring-logo path")).toHaveLength(2);
    expect(marks["Grok"]!.querySelectorAll("svg.quota-ring-logo path")).toHaveLength(2);
    expect(marks["someday"]!.querySelector("svg.lucide-gauge")).not.toBeNull();
  });

  it("shows no rings when usage limits are turned off, even with readings", async () => {
    respond(Response.json({ ...quota([claude]), pollingEnabled: false }));
    await mount();
    expect(queryByRole(document.body, "group", { name: "Usage limits" })).toBeNull();
  });

  it("refetches at once after the usage limits setting changes", async () => {
    respond(Response.json({ ...quota([claude]), pollingEnabled: false }), Response.json({ pollingEnabled: true }), ok([claude]));
    await mount();
    expect(rings()).toHaveLength(0);
    const { setModelQuotaEnabled } = await import("../api/model-quota");
    expect(await setModelQuotaEnabled(true)).toBe(true);
    await flush();
    expect(rings()).toHaveLength(1);
  });

  it("hides the rings at once after turning usage limits off, even if the refetch fails", async () => {
    respond(ok([claude]), Response.json({ pollingEnabled: false }), new Error("offline"));
    await mount();
    expect(rings()).toHaveLength(1);
    const { setModelQuotaEnabled } = await import("../api/model-quota");
    expect(await setModelQuotaEnabled(false)).toBe(false);
    await flush();
    expect(rings()).toHaveLength(0);
  });

  it("shows usage left when the gateway is set to, and flips at once after the setting changes", async () => {
    vi.useFakeTimers();
    respond(Response.json({ ...quota([claude]), display: "left" }), Response.json({ pollingEnabled: true, display: "used" }), new Error("offline"));
    await mount();
    const ring = rings()[0]!;
    expect(ring.getAttribute("aria-label")).toBe("Claude: 5-hour window 62% left, weekly 54% left");
    fireEvent.pointerEnter(ring, { pointerType: "mouse" });
    await vi.advanceTimersByTimeAsync(300);
    const card = within(getByRole(document.body, "dialog", { name: "Claude usage" }));
    expect(card.getByText("62% left")).toBeTruthy();
    expect((card.getByText("62% left").closest(".quota-card-win")!.querySelector(".quota-card-bar i") as HTMLElement).style.width).toBe("62%");
    const { saveModelQuotaSettings } = await import("../api/model-quota");
    expect(await saveModelQuotaSettings({ display: "used" })).toEqual({ pollingEnabled: true, display: "used" });
    await flush();
    expect(ring.getAttribute("aria-label")).toBe("Claude: 5-hour window 38% used, weekly 46% used");
  });

  it("renders one ring per login, Claude before ChatGPT, in a labelled group", async () => {
    respond(ok([chatgpt, claude]));
    await mount();
    const group = getByRole(document.body, "group", { name: "Usage limits" });
    expect(within(group).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Claude: 5-hour window 38% used, weekly 46% used",
      "ChatGPT Plus: 5-hour window 12% used, weekly 46% used",
    ]);
  });

  it("draws the arc from the used percentage", async () => {
    respond(ok([claude]));
    await mount();
    const arc = document.querySelector("circle.quota-ring-fill");
    expect(arc?.getAttribute("stroke-dasharray")).toBe("38 100");
    expect(arc?.namespaceURI).toBe("http://www.w3.org/2000/svg");
  });

  it("renders nothing and sends no request for a non-superadmin in multi-user mode", async () => {
    setCapabilitiesForTests({ multiUser: true, user: { id: "u", role: "user" } } as never);
    respond(ok([claude]));
    await mount();
    expect(rings()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches for a multi-user superadmin", async () => {
    setCapabilitiesForTests({ multiUser: true, user: { id: "u", role: "superadmin" } } as never);
    respond(ok([claude]));
    await mount();
    expect(rings()).toHaveLength(1);
  });

  it("renders nothing without logins, after a single fetch", async () => {
    respond(ok([]));
    await mount();
    expect(queryByRole(document.body, "group")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps rings on a transient failure and clears them on 403", async () => {
    vi.useFakeTimers();
    respond(ok([claude]), new Error("offline"), new Response("{}", { status: 500 }), new Response("{}", { status: 403 }));
    await mount();
    expect(rings()).toHaveLength(1);
    for (const expected of [1, 1, 0]) {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(rings()).toHaveLength(expected);
    }
  });

  it("draws no fill for a passed reset on a fresh reading and for a login without windows", async () => {
    respond(ok([
      login({ fiveHourState: "unknown", fiveHour: { usedPercent: 50, resetAt: NOW - 10 } }),
      login({ provider: "openai-codex", accountRef: "x", fiveHour: null, weekly: null, fiveHourState: "unknown" }),
    ]));
    await mount();
    expect(document.querySelectorAll("circle.quota-ring-fill")).toHaveLength(0);
    expect([...document.querySelectorAll("button")].map((b) => b.dataset.state)).toEqual(["stale", "stale"]);
  });

  it("keeps the same ring button, and its focus, across a refresh", async () => {
    vi.useFakeTimers();
    respond(ok([claude]), ok([login({ fiveHour: { usedPercent: 50, resetAt: NOW + 6480 } })]));
    await mount();
    const ring = rings()[0]!;
    ring.focus();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rings()[0]).toBe(ring);
    expect(document.activeElement).toBe(ring);
    expect(ring.getAttribute("aria-label")).toBe("Claude: 5-hour window 50% used, weekly 46% used");
  });

  describe("card", () => {
    it("aligns with the active ring's bottom and stays within the rail at either edge", async () => {
      respond(ok([claude, chatgpt]));
      const rail = document.createElement("nav");
      rail.className = "nav-rail";
      document.body.append(rail);
      vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 48, 56, 400));
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(120);
      dispose = render(() => <QuotaRings />, rail);
      await flush();
      const claudeRing = getByRole(rail, "button", { name: /^Claude:/ });
      const chatgptRing = getByRole(rail, "button", { name: /^ChatGPT Plus:/ });
      const claudeBounds = vi.spyOn(claudeRing, "getBoundingClientRect").mockReturnValue(new DOMRect(9, 250, 38, 38));
      vi.spyOn(chatgptRing, "getBoundingClientRect").mockReturnValue(new DOMRect(6, 300, 44, 44));
      const cardTop = (name: string) => getByRole(rail, "dialog", { name }).style.top;

      fireEvent.click(claudeRing);
      expect(cardTop("Claude usage")).toBe("120px");
      fireEvent.click(chatgptRing);
      expect(cardTop("ChatGPT usage")).toBe("176px");

      claudeBounds.mockReturnValue(new DOMRect(9, 52, 38, 38));
      fireEvent.click(claudeRing);
      expect(cardTop("Claude usage")).toBe("8px");

      claudeBounds.mockReturnValue(new DOMRect(9, 410, 38, 38));
      fireEvent.click(claudeRing);
      fireEvent.click(claudeRing);
      expect(cardTop("Claude usage")).toBe("272px");
    });

    it("opens after a 300 ms hover and closes on leave", async () => {
      vi.useFakeTimers();
      respond(ok([claude]));
      await mount();
      const ring = rings()[0]!;
      fireEvent.pointerEnter(ring, { pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(299);
      expect(queryByRole(document.body, "dialog")).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      const card = within(getByRole(document.body, "dialog", { name: "Claude usage" }));
      expect(card.getByText("38% used")).toBeTruthy();
      expect(card.getByText("Resets in 1h 48m")).toBeTruthy();
      expect(card.queryByRole("link")).toBeNull();
      fireEvent.pointerLeave(ring);
      await vi.advanceTimersByTimeAsync(150);
      expect(queryByRole(document.body, "dialog")).toBeNull();
    });

    it("stays open while the pointer crosses from the ring onto the card", async () => {
      vi.useFakeTimers();
      respond(ok([claude]));
      await mount();
      const ring = rings()[0]!;
      fireEvent.pointerEnter(ring, { pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(300);
      fireEvent.pointerLeave(ring);
      await vi.advanceTimersByTimeAsync(100);
      const card = getByRole(document.body, "dialog");
      fireEvent.pointerEnter(card, { pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(queryByRole(document.body, "dialog")).toBeTruthy();
      fireEvent.pointerLeave(card);
      await vi.advanceTimersByTimeAsync(150);
      expect(queryByRole(document.body, "dialog")).toBeNull();
    });

    it("does not preview on touch", async () => {
      vi.useFakeTimers();
      respond(ok([claude]));
      await mount();
      fireEvent.pointerEnter(rings()[0]!, { pointerType: "touch" });
      await vi.advanceTimersByTimeAsync(500);
      expect(queryByRole(document.body, "dialog")).toBeNull();
    });

    it("pins on click with a Quota page link, then closes on Escape returning focus", async () => {
      respond(ok([claude]));
      await mount();
      const ring = rings()[0]!;
      fireEvent.click(ring);
      await flush();
      expect(ring.getAttribute("aria-expanded")).toBe("true");
      const link = within(getByRole(document.body, "dialog")).getByRole("link", { name: /Quota page/ });
      expect(link.getAttribute("href")).toBe("/settings/quota");
      expect(document.activeElement).toBe(link);
      fireEvent.keyDown(document, { key: "Escape" });
      expect(queryByRole(document.body, "dialog")).toBeNull();
      expect(ring.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(ring);
    });

    it("closes a pinned card on an outside click", async () => {
      respond(ok([claude]));
      await mount();
      fireEvent.click(rings()[0]!);
      await flush();
      fireEvent.pointerDown(document.body);
      expect(queryByRole(document.body, "dialog")).toBeNull();
    });
  });
});
