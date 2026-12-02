import { expect, it } from "vitest";
import { subagentGist } from "./subagent-gist";

it("keeps the first sentence or line and reads Markdown as plain text", () => {
  expect(subagentGist({ status: "done", text: "- Read **[report.md](/a(b))** and _draft_ with `a_b`! Try again." }))
    .toBe("Read report.md and draft with a_b!");
  expect(subagentGist({ status: "interrupted", text: "Waiting for the survey\r\nThe gate is still open." }))
    .toBe("Waiting for the survey");
  expect(subagentGist({ status: "error", text: "Only four crates? Check the rest." })).toBe("Only four crates?");
});

it("keeps labels and removes formatting whose Markdown spans multiple lines", () => {
  expect(subagentGist({ status: "done", text: "Read [report.md][report].\n\n[report]: /path" })).toBe("Read report.md.");
  expect(subagentGist({ status: "done", text: "**First line\nsecond line**" })).toBe("First line");
});

it("uses the complete error as the gist and limits its length", () => {
  expect(subagentGist({ status: "error", text: "Partial report.", error: "The gate jammed.\n\nCheck the latch." }))
    .toBe("The gate jammed. Check the latch.");
  expect(subagentGist({ status: "done", text: "a".repeat(300) })).toBe("a".repeat(200));
});
