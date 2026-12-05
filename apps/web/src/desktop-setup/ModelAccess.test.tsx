// @vitest-environment jsdom
import { fireEvent, getByRole, queryAllByRole, waitFor, within } from "@testing-library/dom";
import { Suspense } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { ModelAccess } from "./ModelAccess";
import { readAccess, readModels, request } from "./api";

vi.mock("./api", async (load) => ({
  ...await load<typeof import("./api")>(),
  readAccess: vi.fn(),
  readModels: vi.fn(),
  request: vi.fn(),
}));

it("keeps provider rows in the same order when Pi becomes ready", async () => {
  let enabled = false;
  vi.mocked(readAccess).mockImplementation(async () => ({
    external: [
      { source: "codex", detected: true, enabled: false, denied: false },
      { source: "pi", detected: true, enabled, denied: false },
    ],
    owned: [], attempts: [], apiKeyProviders: [],
  }));
  vi.mocked(readModels).mockImplementation(async () => enabled ? [{
    provider: "anthropic", model: "claude-haiku", name: "Claude Haiku", source: "pi", credentialType: "oauth", default: true, ready: false, free: false,
  }] : []);
  vi.mocked(request).mockImplementation(async () => { enabled = true; return { enabled }; });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <ModelAccess onContinue={() => undefined} />, root);
  const order = () => queryAllByRole(root, "region").map((row) => row.getAttribute("aria-label"));
  const expected = ["Codex CLI", "Pi CLI", "ChatGPT subscription", "Claude subscription", "API key"];
  try {
    await waitFor(() => expect(order()).toEqual(expected));
    const pi = () => within(getByRole(root, "region", { name: "Pi CLI" }));
    expect(pi().queryByText("Ready")).toBeNull();
    fireEvent.click(pi().getByRole("switch", { name: "Pi CLI", checked: false }));
    await waitFor(() => expect(pi().getByText("Ready")).toBeTruthy());
    expect(order()).toEqual(expected);
  } finally {
    dispose();
    root.remove();
    vi.resetAllMocks();
  }
});

it("does not mark a Claude Code login ready when only its runtime has models", async () => {
  vi.mocked(readAccess).mockResolvedValue({
    external: [{ source: "claude-code", detected: true, enabled: false, denied: false }],
    owned: [], attempts: [], apiKeyProviders: [],
  });
  vi.mocked(readModels).mockResolvedValue([{
    provider: "claude-code", model: "willow", name: "Willow CLI", source: "claude-code", runtime: "claude-code",
    credentialType: "oauth", default: true, ready: false, free: false,
  }]);
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <ModelAccess onContinue={() => undefined} />, root);
  try {
    await waitFor(() => {
      const row = within(getByRole(root, "region", { name: "Claude Code" }));
      expect(row.getByRole("switch", { name: "Claude Code", checked: false })).toBeTruthy();
      expect(row.queryByText("Ready")).toBeNull();
    });
  } finally {
    dispose();
    root.remove();
    vi.resetAllMocks();
  }
});

it("shows a loading line on the first read and keeps the rows while it reads again", async () => {
  let finishModels!: (models: []) => void;
  vi.mocked(readAccess).mockResolvedValue({
    external: [{ source: "codex", detected: true, enabled: false, denied: false }],
    owned: [], attempts: [], apiKeyProviders: [],
  });
  vi.mocked(readModels).mockImplementation(() => new Promise((resolve) => { finishModels = resolve; }));
  vi.mocked(request).mockResolvedValue({ enabled: true });
  const root = document.body.appendChild(document.createElement("div"));
  // The setup route sits in a Suspense with no fallback: a suspending read would blank the window.
  const dispose = render(() => <Suspense><p>Choose a model provider</p><ModelAccess onContinue={() => undefined} /></Suspense>, root);
  try {
    await waitFor(() => expect(getByRole(root, "status").textContent).toBe("Looking for models"));
    expect(root.textContent).toContain("Choose a model provider");
    finishModels([]);
    const codex = await waitFor(() => getByRole(root, "switch", { name: "Codex CLI" }));
    fireEvent.click(codex);
    await waitFor(() => expect(readModels).toHaveBeenCalledTimes(2));
    expect(root.textContent).toContain("Choose a model provider");
    expect(getByRole(root, "region", { name: "Codex CLI" })).toBeTruthy();
    finishModels([]);
  } finally {
    dispose();
    root.remove();
    vi.resetAllMocks();
  }
});
