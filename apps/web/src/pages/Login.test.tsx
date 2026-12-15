// @vitest-environment jsdom
import { MemoryRouter, Route } from "@solidjs/router";
import { getByRole, getByText } from "@testing-library/dom";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { loadCapabilities, resetCapabilitiesForTests } from "../lib/capabilities";
import LoginPage from "./Login";

vi.mock("../auth/client", () => ({
  useSession: () => () => ({ data: null }),
  signIn: {},
  signUp: {},
}));

afterEach(() => {
  resetCapabilitiesForTests();
  vi.unstubAllGlobals();
});

it("uses the current platform name for sign-in text and the logo's accessible name", async () => {
  const snapshot = { version: 2, extensions: {}, agents: [], multiUser: true };
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...snapshot, branding: { name: "  Acme  ", logo: "/api/branding/logo" } }))
    .mockResolvedValueOnce(Response.json(snapshot));
  vi.stubGlobal("fetch", fetch);
  await loadCapabilities();

  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => (
    <MemoryRouter><Route path="/" component={LoginPage} /></MemoryRouter>
  ), root);
  try {
    expect(getByText(root, "Acme", { normalizer: (text) => text })).toBeTruthy();
    expect(getByRole(root, "img", { name: "Acme" }).getAttribute("alt")).toBe("Acme");

    await loadCapabilities();
    expect(getByText(root, "Yoplai")).toBeTruthy();
  } finally {
    dispose();
    root.remove();
  }
});
