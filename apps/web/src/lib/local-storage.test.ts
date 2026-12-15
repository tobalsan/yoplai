// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readMigratedLocal } from "./local-storage";

// Every renamed key that persists browser state, with the legacy spelling it
// must adopt on upgrade. Parameterised keys are listed with a concrete id.
const RENAMED_KEYS: Array<[newKey: string, legacyKey: string]> = [
  ["mage-theme", "yoplai-theme"],
  ["mage:context-panel:mode", "yoplai:context-panel:mode"],
  ["mage:recent-project-views", "yoplai:recent-project-views"],
  ["mage:projects:expanded-columns", "yoplai:projects:expanded-columns"],
  ["mage:projects:create-form", "yoplai:projects:create-form"],
  ["mage:projects:delete-success", "yoplai:projects:delete-success"],
  ["mage:sidebar-collapsed", "yoplai:sidebar-collapsed"],
  ["mage:right-panel-collapsed", "yoplai:right-panel-collapsed"],
  ["mage:zen-mode", "yoplai:zen-mode"],
  ["mage:sessionKey:agent-1", "yoplai:sessionKey:agent-1"],
  ["mage:project:PRO-1:center-view", "yoplai:project:PRO-1:center-view"],
];

describe("readMigratedLocal", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it.each(RENAMED_KEYS)(
    "adopts the legacy value of %s",
    (newKey, legacyKey) => {
      localStorage.setItem(legacyKey, "stored-value");

      expect(readMigratedLocal(newKey)).toBe("stored-value");
      expect(localStorage.getItem(newKey)).toBe("stored-value");
      expect(localStorage.getItem(legacyKey)).toBeNull();
    }
  );

  it.each(RENAMED_KEYS)(
    "never clobbers an existing value of %s",
    (newKey, legacyKey) => {
      localStorage.setItem(newKey, "current");
      localStorage.setItem(legacyKey, "legacy");

      expect(readMigratedLocal(newKey)).toBe("current");
      expect(localStorage.getItem(newKey)).toBe("current");
    }
  );

  it("keeps parameterised keys scoped to their own id", () => {
    localStorage.setItem("yoplai:sessionKey:agent-a", "session-a");
    localStorage.setItem(
      "yoplai:project:PRO-2:center-view",
      '{"tab":"changes"}'
    );

    expect(readMigratedLocal("mage:sessionKey:agent-b")).toBeNull();
    expect(readMigratedLocal("mage:project:PRO-1:center-view")).toBeNull();
    expect(readMigratedLocal("mage:sessionKey:agent-a")).toBe("session-a");
    expect(readMigratedLocal("mage:project:PRO-2:center-view")).toBe(
      '{"tab":"changes"}'
    );
  });

  it("preserves an empty string stored under the new key", () => {
    localStorage.setItem("mage:context-panel:mode", "");
    localStorage.setItem("yoplai:context-panel:mode", "agents");

    expect(readMigratedLocal("mage:context-panel:mode")).toBe("");
  });

  it("stays inert without a browser window", () => {
    localStorage.setItem("yoplai:zen-mode", "true");
    vi.stubGlobal("window", undefined);
    try {
      expect(readMigratedLocal("mage:zen-mode")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(localStorage.getItem("mage:zen-mode")).toBeNull();
  });

  it("ignores an AIHub theme value", () => {
    localStorage.setItem("aihub-theme", "dark");
    expect(readMigratedLocal("mage-theme")).toBeNull();
    expect(localStorage.getItem("mage-theme")).toBeNull();
  });

  it("returns null for an unbranded key with no legacy spelling", () => {
    expect(readMigratedLocal("lead-session:lastViewed:PRO-1")).toBeNull();
    localStorage.setItem("lead-session:lastViewed:PRO-1", "S01");
    expect(readMigratedLocal("lead-session:lastViewed:PRO-1")).toBe("S01");
  });
});
