import { expect, test } from "vitest";
import { artifactDate } from "./artifactLabels";

test("the current week takes precedence when it crosses a month", () => {
  const now = new Date(2026, 11, 2, 20);
  expect(artifactDate(new Date(2026, 10, 30, 10).getTime(), now)).toEqual({
    group: "This week", row: "Mon", toolbar: "Monday",
  });
  expect(artifactDate(new Date(2026, 11, 2, 19, 53).getTime(), now)).toEqual({
    group: "Today", row: "7:53 PM", toolbar: "Today, 7:53 PM",
  });
  expect(artifactDate(new Date(2025, 11, 1).getTime(), now)).toEqual({
    group: "December 2025", row: "Dec 1, 2025", toolbar: "Dec 1, 2025",
  });
});
