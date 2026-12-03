import { describe, expect, it } from "vitest";
import { roomAgentLabel } from "./rooms";

describe("roomAgentLabel", () => {
  it("names a borrowed agent with its gateway, without the domain", () => {
    expect(roomAgentLabel({ id: "iris@Thinhs-MacBook-Pro.local", name: "Iris", borrowed: true })).toBe("Iris · Thinhs-MacBook-Pro");
  });

  it("keeps a gateway name that has no dot", () => {
    expect(roomAgentLabel({ id: "iris@ridge", name: "Iris", borrowed: true })).toBe("Iris · ridge");
  });

  it("shows only the name when nothing is left of the gateway label", () => {
    expect(roomAgentLabel({ id: "iris@.local", name: "Iris", borrowed: true })).toBe("Iris");
  });

  it("shows a local agent by name", () => {
    expect(roomAgentLabel({ id: "iris", name: "Iris" })).toBe("Iris");
  });
});
