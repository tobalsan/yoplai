import { expect, it } from "vitest";
import { splitActivityText } from "./index.js";

it("holds an unfinished activity line and the blank line before it", () => {
  for (const suffix of ["»", "» ", "» Reading"]) {
    expect(splitActivityText("Already sent\n\n" + suffix, { toolFollows: false, streaming: true }))
      .toEqual([{ type: "text", text: "Already sent\n" }]);
  }
});

it("recognizes complete column-zero markers outside fences and preserves malformed text", () => {
  const ordinary = [
    "  » Indented quote",
    "```md",
    "» Backtick example",
    "```",
    "~~~",
    "» Tilde example",
    "~~~",
    "» ",
    "» " + "x".repeat(101),
    "» Contains ``` a fence",
  ].join("\n");
  expect(splitActivityText(ordinary + "\n\n» Vérifiant les poires…\n\nNext.", { toolFollows: true }))
    .toEqual([
      { type: "text", text: ordinary + "\n" },
      { type: "activity", text: "Vérifiant les poires" },
      { type: "text", text: "\nNext." },
    ]);
});

it("holds prose after a pending label and restores the orphan's original words and punctuation", () => {
  const text = "Opening.\n\n» Checking the tray...\nAnswer.";
  expect(splitActivityText(text, { toolFollows: false, streaming: true })).toEqual([
    { type: "text", text: "Opening.\n" },
    { type: "activity", text: "Checking the tray" },
  ]);
  expect(splitActivityText(text, { toolFollows: false })).toEqual([
    { type: "text", text: "Opening.\n\nChecking the tray...\nAnswer." },
  ]);
});
