// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/dom";
import { Suspense, createEffect, createResource, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { Route, Router, useNavigate } from "@solidjs/router";
import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../lib/capabilities";
import { SetupGate, useSetup } from "./SetupGate";

let resolveModels: (models: []) => void;
vi.mock("./api", () => ({
  readSetup: async () => ({ version: 1, wizardExited: true, skipped: [], firstChat: null, completed: true }),
  readModels: () => new Promise((resolve) => { resolveModels = resolve; }),
  saveSetup: vi.fn(),
}));
vi.mock("./MissingItems", () => ({ MissingItems: () => null }));

let dispose: (() => void) | undefined;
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
