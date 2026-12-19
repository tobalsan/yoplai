import { expect, it } from "vitest";
import { render } from "solid-js/web";
import { Icon } from "./Icon";

it("draws a 16 px outline and preserves accessibility attributes", () => {
  const container = document.createElement("div");
  const dispose = render(() => <>
    <Icon name="users" role="img" aria-label="Team" />
    <Icon name="users" aria-hidden="true" />
  </>, container);

  try {
    const [labelled, decorative] = container.querySelectorAll("svg");
    expect(labelled?.getAttribute("width")).toBe("16");
    expect(labelled?.getAttribute("height")).toBe("16");
    expect(labelled?.getAttribute("stroke-width")).toBe("1.75");
    expect(labelled?.getAttribute("role")).toBe("img");
    expect(labelled?.getAttribute("aria-label")).toBe("Team");
    expect(decorative?.getAttribute("aria-hidden")).toBe("true");
  } finally {
    dispose();
  }
});
