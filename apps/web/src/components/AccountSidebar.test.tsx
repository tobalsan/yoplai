// @vitest-environment jsdom
import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { waitFor, within } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../lib/capabilities";
import { AccountSidebar } from "./AccountSidebar";

afterEach(() => {
  vi.unstubAllGlobals();
  resetCapabilitiesForTests();
});

it.each([
  { multiUser: false, relay: false, gateways: [], paths: ["/account/settings"] },
  { multiUser: false, relay: true, gateways: [], paths: ["/account/settings", "/remote-gateways"] },
  { multiUser: false, relay: true, gateways: ["North & West", "Backup"], paths: ["/account/settings", "/account/connections?gateway=North%20%26%20West", "/remote-gateways"] },
  { multiUser: false, relay: false, gateways: ["North"], paths: ["/account/settings", "/account/connections?gateway=North"] },
  { multiUser: false, relay: true, gateways: null, paths: ["/account/settings", "/remote-gateways"] },
  { multiUser: true, relay: true, gateways: [], paths: ["/account/settings", "/account/connections", "/account/gateway-links"] },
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
    <Route path="*" component={() => <AccountSidebar collapsed={() => false} isCurrentSection={true} pendingLocation={pending} />} />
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
