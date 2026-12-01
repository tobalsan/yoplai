import { expect, it } from "vitest";
import { gatewayInitials } from "./gateway-initials";

it.each([
  ["Mac-Studio", "MS"],
  ["MacStudio", "MS"],
  ["studio", "ST"],
  ["home server_box.lab", "HSB"],
  ["myMacStudioPro", "MMS"],
  ["x", "X"],
  ["--Mac--", "MA"],
])("shortens %s to %s", (gateway, initials) => {
  expect(gatewayInitials(gateway)).toBe(initials);
});
