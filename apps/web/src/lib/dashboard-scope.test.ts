import { expect, it } from "vitest";
import { dashboardHref, dashboardScope } from "./dashboard-scope";

it("round-trips the dashboard category and gateway through the URL", () => {
  expect(dashboardScope("")).toEqual({ kind: "all" });
  expect(dashboardScope("?gateway=")).toEqual({ kind: "all" });
  const local = dashboardScope("?view=shared&gateway=_local");
  expect(local).toEqual({ kind: "local" });
  expect(dashboardHref("owned", local)).toBe("/dashboards?gateway=_local");
  const remote = dashboardScope("?gateway=Mac-Studio");
  expect(remote).toEqual({ kind: "linked", name: "Mac-Studio" });
  expect(dashboardHref("shared", remote)).toBe("/dashboards?view=shared&gateway=Mac-Studio");
  expect(dashboardHref("shared", dashboardScope(""))).toBe("/dashboards?view=shared");
  expect(dashboardHref("owned", dashboardScope(""))).toBe("/dashboards");
});
