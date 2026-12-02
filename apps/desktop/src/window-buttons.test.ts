import { describe, expect, it } from "vitest";
import { windowButtonPosition } from "./window-buttons.js";

describe("windowButtonPosition", () => {
  it("centres the 14 pt buttons in the 48 px toolbar at any zoom", () => {
    expect(windowButtonPosition(1)).toEqual({ x: 17, y: 17 });
    expect(windowButtonPosition(0.5)).toEqual({ x: 17, y: 5 });
    expect(windowButtonPosition(1.5)).toEqual({ x: 17, y: 29 });
  });

  it("never moves the buttons above the window edge", () => {
    expect(windowButtonPosition(0.25)).toEqual({ x: 17, y: 0 });
    expect(windowButtonPosition(Number.NaN)).toEqual({ x: 17, y: 17 });
  });
});
