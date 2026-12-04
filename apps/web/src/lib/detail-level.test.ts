// @vitest-environment jsdom
import { expect, it } from "vitest";
import { setCapabilitiesForTests } from "./capabilities";

it("stores the conversation detail, follows other tabs and respects the local role", async () => {
  setCapabilitiesForTests({ multiUser: false });
  const { canUseFullView, detailLevel, setDetailLevel } = await import("./detail-level");
  expect(detailLevel()).toBe("simple");

  setDetailLevel("full");
  expect(localStorage.getItem("yoplai:detail-level")).toBe("full");
  expect(detailLevel()).toBe("full");

  const notify = (key: string | null, newValue: string | null, storageArea = window.localStorage) =>
    window.dispatchEvent(new StorageEvent("storage", { key, newValue, storageArea }));
  localStorage.setItem("yoplai:detail-level", "invalid");
  notify("yoplai-theme", "light");
  notify("yoplai:detail-level", "simple", window.sessionStorage);
  expect(detailLevel()).toBe("full");
  notify("yoplai:detail-level", "invalid");
  expect(detailLevel()).toBe("simple");
  localStorage.setItem("yoplai:detail-level", "full");
  notify("yoplai:detail-level", "full");
  expect(detailLevel()).toBe("full");
  notify("yoplai:detail-level", "simple");
  expect(detailLevel()).toBe("full");

  setCapabilitiesForTests({ multiUser: true, user: { id: "reader", role: "user" } });
  expect(canUseFullView()).toBe(false);
  expect(detailLevel()).toBe("simple");
  expect(localStorage.getItem("yoplai:detail-level")).toBe("full");
  setCapabilitiesForTests({ multiUser: true, user: { id: "owner", role: ["user", "superadmin"] } });
  expect(detailLevel()).toBe("full");

  localStorage.clear();
  notify(null, null);
  expect(detailLevel()).toBe("simple");
});
