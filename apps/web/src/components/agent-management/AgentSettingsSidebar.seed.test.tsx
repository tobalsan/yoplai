// @vitest-environment jsdom
import { findByRole, waitFor } from "@testing-library/dom";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { Model } from "../../desktop-setup/api";
import { AgentSettingsSidebar } from "./AgentSettingsSidebar";

const big: Model = {
  provider: "opencode", model: "opencode/big-pickle", name: "Big Pickle", source: "opencode", runtime: "opencode",
  credentialType: "oauth", default: true, ready: false, free: false,
};
let appModels: Model[] = [big];
vi.mock("../../desktop-setup/SetupGate", () => ({ useOptionalSetup: () => ({ models: () => appModels }) }));

it("names a local agent's model from the app's list while its own read is still running", async () => {
  let finish!: () => void;
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/agent-management/models") {
      await new Promise<void>((resolve) => { finish = resolve; });
      return Response.json({ models: [big] });
    }
    if (path === "/api/agents/fixture/settings") return Response.json({
      canEditAgent: true, name: "Fixture", model: { provider: "opencode", model: "opencode/big-pickle", source: "opencode", runtime: "opencode" },
      skills: { global: [], agent: [], user: [] },
    });
    return new Response(null, { status: 404 });
  });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <AgentSettingsSidebar agent={{ id: "fixture", name: "Fixture", sdk: "opencode" }}
    onClose={() => {}} onDirty={() => {}} onSaving={() => {}} onAgentChanged={() => {}} onSaved={() => {}} />, root);
  try {
    await findByRole(root, "button", { name: /^Model: Big Pickle, OpenCode CLI · Local CLI/ });
    expect(root.textContent).not.toContain("Source not set");
    await waitFor(() => expect(finish).toBeDefined());
    finish();
    await findByRole(root, "button", { name: /^Model: Big Pickle/ });
  } finally {
    dispose();
    root.remove();
    vi.unstubAllGlobals();
  }
});

it("does not name a linked gateway agent's model from the local list", async () => {
  appModels = [big];
  let finish!: () => void;
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.endsWith("/api/agent-management/models")) {
      await new Promise<void>((resolve) => { finish = resolve; });
      return Response.json({ models: [{ ...big, name: "Remote Pickle" }] });
    }
    if (path.endsWith("/api/agents/fixture/settings")) return Response.json({
      canEditAgent: true, name: "Fixture", model: { provider: "opencode", model: "opencode/big-pickle", source: "opencode", runtime: "opencode" },
      skills: { global: [], agent: [], user: [] },
    });
    return new Response(null, { status: 404 });
  });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <AgentSettingsSidebar agent={{ id: "fixture", name: "Fixture", sdk: "opencode", gateway: "east" }}
    onClose={() => {}} onDirty={() => {}} onSaving={() => {}} onAgentChanged={() => {}} onSaved={() => {}} />, root);
  try {
    await waitFor(() => expect(finish).toBeDefined());
    expect(root.textContent).not.toContain("Big Pickle");
    finish();
    await findByRole(root, "button", { name: /^Model: Remote Pickle/ });
  } finally {
    dispose();
    root.remove();
    vi.unstubAllGlobals();
  }
});
