// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findByRole, queryByRole, waitFor } from "@testing-library/dom";
import { render } from "solid-js/web";
import App from "./App";
import { resetCapabilitiesForTests } from "./lib/capabilities";

let root: HTMLDivElement;
let dispose: (() => void) | undefined;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.origin).pathname;
    if (path === "/api/capabilities") return Response.json({ multiUser: false, extensions: {}, agents: [], apps: { available: false }, version: 2, relayLink: { available: true } });
    if (path === "/api/relay/link/metadata") {
      return Response.json({
        gateways: [{ name: "work", remote: "https://remote.example.test", kind: "browser", account: "alice@example.test", deviceLabel: "Work laptop", linkId: "link-1", expiresAt: null, keyState: "active", connection: "connected" }],
      });
    }
    return Response.json([]);
  }));
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  root.remove();
  resetCapabilitiesForTests();
  vi.unstubAllGlobals();
});

it("shows the linked gateways of a local gateway at /remote-gateways, with the gear current and no link entry in its menu", async () => {
  history.replaceState({}, "", "/remote-gateways");
  dispose = render(() => <App />, root);
  expect(await findByRole(root, "heading", { name: "Linked gateways" })).toBeTruthy();
  await waitFor(() => expect(location.pathname).toBe("/settings/linked-gateways"));
  expect(await findByRole(root, "button", { name: "Disconnect work" })).toBeTruthy();
  const gear = await findByRole(root, "button", { name: "Settings" });
  expect(gear.getAttribute("aria-current")).toBe("page");
  gear.click();
  const menu = await findByRole(root, "menu");
  expect(queryByRole(menu, "menuitem", { name: "Link gateway" })).toBeNull();
  expect(queryByRole(root, "complementary")).toBeNull();
});
