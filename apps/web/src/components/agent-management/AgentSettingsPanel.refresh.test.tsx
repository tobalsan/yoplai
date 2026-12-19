// @vitest-environment jsdom
import { findByText, fireEvent, getByRole, waitFor } from "@testing-library/dom";
import { For } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { Model } from "../../desktop-setup/api";
import { AgentSettingsPanel } from "./AgentSettingsPanel";

const row = (name: string): Model => ({
  provider: "opencode", model: "opencode/big-pickle", name, source: "opencode", runtime: "opencode",
  credentialType: "oauth", default: true, ready: false, free: false,
});
vi.mock("../../desktop-setup/SetupGate", () => ({ useOptionalSetup: () => ({ models: () => [row("App list")] }) }));
// Stand-in field: shows the list the panel passes and lets the test fire a model access change.
vi.mock("./ModelField", async (importOriginal) => ({
  ...await importOriginal<typeof import("./ModelField")>(),
  ModelField: (props: { label?: string; models: Model[]; onAccessChanged?: () => unknown }) => <section aria-label={props.label ?? "Model"}>
    <For each={props.models}>{(model) => <span>{model.name}</span>}</For>
    <button type="button" onClick={() => void props.onAccessChanged?.()}>Access changed</button>
  </section>,
}));

it("keeps its own last answer, not the app's list, while it reads again", async () => {
  const reads: Array<() => void> = [];
  let answer = "Agent list";
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/agent-management/models") {
      await new Promise<void>((resolve) => { reads.push(resolve); });
      return Response.json({ models: [row(answer)] });
    }
    if (path === "/api/agents/fixture/settings") return Response.json({
      canEditAgent: true, name: "Fixture", model: { provider: "opencode", model: "opencode/big-pickle", source: "opencode", runtime: "opencode" },
      skills: { global: [], agent: [], user: [] },
    });
    return new Response(null, { status: 404 });
  });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <AgentSettingsPanel agent={{ id: "fixture", name: "Fixture", sdk: "opencode" }}
    onDirty={() => {}} onSaving={() => {}} onAgentChanged={() => {}} />, root);
  const field = () => getByRole(root, "region", { name: "Model" });
  try {
    // Before its first answer, the form names the model from the app's list.
    await findByText(root, "App list");
    reads[0]();
    await waitFor(() => expect(field().textContent).toContain("Agent list"));
    answer = "Agent list, read again";
    fireEvent.click(getByRole(field(), "button", { name: "Access changed" }));
    await waitFor(() => expect(reads.length).toBe(2));
    expect(field().textContent).toContain("Agent list");
    expect(field().textContent).not.toContain("App list");
    reads[1]();
    await waitFor(() => expect(field().textContent).toContain("Agent list, read again"));
  } finally {
    reads.forEach((resolve) => resolve());
    dispose();
    root.remove();
    vi.unstubAllGlobals();
  }
});
