import { expect, it } from "vitest";
import { artifactsHref, artifactsScope } from "./artifacts-scope";

it("keeps qualified rooms and agents in the URL and resets filters independently of the gateway", () => {
  expect(artifactsScope("?gateway=east&type=room-file&room=r%2F1&roomGateway=east"))
    .toEqual({ gateway: "east", type: "room-file", source: { kind: "room", id: "r/1", gateway: "east" } });
  expect(artifactsHref({ type: "file", source: { kind: "agent", id: "sage@east" } }))
    .toBe("/artifacts?type=file&agent=sage%40east");
  expect(artifactsHref({ gateway: "east" })).toBe("/artifacts?gateway=east");
  expect(artifactsScope("?type=dashboard&agent=&roomGateway=east")).toEqual({});
});
