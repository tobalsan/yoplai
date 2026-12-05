// @vitest-environment jsdom
import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { waitFor, within } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../lib/capabilities";
import { AccountTeamsProvider } from "../lib/account-teams";
import { AccountSidebar } from "./AccountSidebar";

afterEach(() => {
  vi.unstubAllGlobals();
  resetCapabilitiesForTests();
});

it.each([
  { multiUser: false, relay: false, gateways: [], paths: ["/account/settings", "/account/local-clis"] },
  { multiUser: false, relay: true, gateways: [], paths: ["/account/settings", "/account/local-clis", "/remote-gateways"] },
  { multiUser: false, relay: true, gateways: ["North & West", "Backup"], paths: ["/account/settings", "/account/local-clis", "/account/connections?gateway=North%20%26%20West", "/remote-gateways"] },
  { multiUser: false, relay: false, gateways: ["North"], paths: ["/account/settings", "/account/local-clis", "/account/connections?gateway=North"] },
  { multiUser: false, relay: true, gateways: null, paths: ["/account/settings", "/account/local-clis", "/remote-gateways"] },
  { multiUser: true, relay: true, gateways: [], paths: ["/account/settings", "/account/teams", "/account/connections", "/account/gateway-links"] },
])("lists accessible account pages for $multiUser / $relay / $gateways", async ({ multiUser, relay, gateways, paths }) => {
  setCapabilitiesForTests({ multiUser, relayLink: { available: relay } });
  const response = Promise.withResolvers<Response>();
  const fetch = vi.fn(() => response.promise);
  vi.stubGlobal("fetch", fetch);
  const history = createMemoryHistory();
  history.set({ value: "/account/settings" });
  const [pending, setPending] = createSignal<{ pathname: string; search: string }>();
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <MemoryRouter history={history}>
    <Route path="*" component={() => <AccountTeamsProvider><AccountSidebar collapsed={() => false} isCurrentSection={true} pendingLocation={pending} /></AccountTeamsProvider>} />
  </MemoryRouter>, root);
  try {
    const nav = within(within(root).getByRole("navigation", { name: "Account settings" }));
    const general = nav.getByRole("link", { name: "General" });
    expect(general.getAttribute("aria-current")).toBe("page");
    response.resolve(gateways === null ? new Response(null, { status: 500 }) : Response.json({ gateways: gateways.map((name) => ({ name })) }));
    await waitFor(() => expect(nav.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(paths));
    expect(nav.queryByRole("img")).toBeNull();
    expect(nav.queryByRole("combobox")).toBeNull();
    expect(nav.queryByRole("button")).toBeNull();
    if (paths[1]) {
      const target = new URL(paths[1], location.origin);
      setPending({ pathname: target.pathname, search: target.search });
      expect(general.getAttribute("aria-current")).toBeNull();
      expect(nav.getAllByRole("link")[1].getAttribute("aria-current")).toBe("page");
    }
  } finally {
    dispose();
    root.remove();
  }
});

it("waits for a multi-user capability without asking for teams on General", async () => {
  setCapabilitiesForTests({ relayLink: { available: true } });
  const slow = Promise.withResolvers<Response>();
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/relay/gateways") {
      return Response.json({ gateways: [{ name: "slow" }, { name: "single" }, { name: "multi" }] });
    }
    if (path === "/api/relay/gateways/slow/api/capabilities") return slow.promise;
    if (path === "/api/relay/gateways/single/api/capabilities") return Response.json({ multiUser: false });
    if (path === "/api/relay/gateways/multi/api/capabilities") return Response.json({ multiUser: true });
    throw new Error(`Unexpected request ${path}`);
  });
  vi.stubGlobal("fetch", fetch);
  const history = createMemoryHistory();
  history.set({ value: "/account/settings" });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <MemoryRouter history={history}>
    <Route path="*" component={() => <AccountTeamsProvider>
      <AccountSidebar collapsed={() => false} isCurrentSection={true} />
    </AccountTeamsProvider>} />
  </MemoryRouter>, root);
  try {
    const nav = within(within(root).getByRole("navigation", { name: "Account settings" }));
    expect(nav.queryByRole("link", { name: "Your teams" })).toBeNull();
    const item = await nav.findByRole("link", { name: "Your teams" });
    expect(within(item).queryByRole("img")).toBeNull();
    expect(fetch.mock.calls.map(([path]) => path)).not.toContain("/api/relay/gateways/multi/api/me/teams");
    slow.resolve(new Response(null, { status: 504 }));
    expect(nav.getByRole("link", { name: "Your teams" })).toBe(item);
  } finally {
    dispose();
    root.remove();
  }
});
