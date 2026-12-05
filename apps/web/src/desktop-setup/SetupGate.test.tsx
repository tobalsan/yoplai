// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/dom";
import { Suspense, createEffect, createResource, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { Route, Router, useNavigate } from "@solidjs/router";
import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../lib/capabilities";
import { releaseCatalogChanged } from "../api/release-catalog";
import { SetupGate, useSetup } from "./SetupGate";

let resolveModels: (models: []) => void;
const readModels = vi.hoisted(() => vi.fn());
vi.mock("./api", () => ({
  readSetup: async () => ({ version: 1, wizardExited: true, skipped: [], firstChat: null, completed: true }),
  readModels,
  saveSetup: vi.fn(),
}));
vi.mock("./MissingItems", () => ({ MissingItems: () => null }));

let dispose: (() => void) | undefined;
beforeEach(() => {
  readModels.mockReset();
  readModels.mockImplementation(() => new Promise((resolve) => { resolveModels = resolve; }));
});
afterEach(() => { dispose?.(); dispose = undefined; document.body.innerHTML = ""; resetCapabilitiesForTests(); });

it("does not leave the page on its fallback when it reads models during a navigation", async () => {
  setCapabilitiesForTests({ desktopSetup: true, multiUser: false });
  let resolvePage!: (value: string) => void;
  const Frame = (props: { children?: JSX.Element }) =>
    <SetupGate><Suspense fallback={<p>Loading…</p>}>{props.children}</Suspense></SetupGate>;
  const Home = () => {
    const navigate = useNavigate();
    createEffect(() => navigate("/chat", { replace: true }));
    return null;
  };
  const Chat = () => {
    const [page] = createResource(() => new Promise<string>((resolve) => { resolvePage = resolve; }));
    return <p>{page()} {useSetup().models()?.length}</p>;
  };
  history.replaceState({}, "", "/");
  const root = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <Router root={Frame}><Route path="/" component={Home} /><Route path="/chat" component={Chat} /></Router>, root);

  // Models settle while the route transition still waits on the chat's own read.
  await waitFor(() => expect(resolvePage).toBeDefined());
  resolveModels([]);
  await new Promise((resolve) => setTimeout(resolve));
  resolvePage("chat");

  await waitFor(() => expect(root.textContent).toBe("chat 0"));
});

it("reads the models again when a local catalog install changes them", async () => {
  setCapabilitiesForTests({ desktopSetup: true, multiUser: false });
  const Page = () => <p>{useSetup().models()?.map((model) => model.model).join(",")}</p>;
  history.replaceState({}, "", "/");
  const root = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <Router root={(props) => <SetupGate>{props.children}</SetupGate>}><Route path="/" component={Page} /></Router>, root);
  await waitFor(() => expect(readModels).toHaveBeenCalledTimes(1));
  resolveModels([]);

  // Another gateway's catalog does not touch this device's models.
  window.dispatchEvent(new CustomEvent(releaseCatalogChanged, { detail: "remote" }));
  await new Promise((resolve) => setTimeout(resolve));
  expect(readModels).toHaveBeenCalledTimes(1);

  readModels.mockResolvedValueOnce([{ provider: "codex", model: "default", runtime: "codex", source: "codex" }]);
  window.dispatchEvent(new CustomEvent(releaseCatalogChanged, { detail: undefined }));
  await waitFor(() => expect(root.textContent).toBe("default"));
  expect(readModels).toHaveBeenCalledTimes(2);
});
