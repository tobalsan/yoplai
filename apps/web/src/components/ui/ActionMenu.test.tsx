// @vitest-environment jsdom
import { fireEvent, getByRole } from "@testing-library/dom";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { ActionMenu } from "./ActionMenu";

it("describes a disabled action without activating it", () => {
  const onSelect = vi.fn();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const dispose = render(() => <ActionMenu label="More for Digest" class="" trigger="More"
    items={[{ label: "Delete", disabled: true, reason: "Only the owner can change this job", onSelect }]} />, container);
  try {
    fireEvent.click(getByRole(container, "button", { name: "More for Digest" }));
    const item = getByRole(container, "menuitem", { name: "Delete" });
    fireEvent.click(item);
    expect(onSelect).not.toHaveBeenCalled();
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.title).toBe("Only the owner can change this job");
  } finally {
    dispose();
    container.remove();
  }
});
