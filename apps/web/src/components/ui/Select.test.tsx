import { fireEvent, getByRole, getByText, queryByRole } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { Select } from "./Select";

it("opens from the keyboard or click and requests the focused option", () => {
  const change = vi.fn();
  const [value, setValue] = createSignal("ask");
  const root = document.createElement("div");
  document.body.append(root);
  const dispose = render(() => <Select label="Device access" value={value()} onChange={change}
    options={[{ value: "ask", label: "Ask" }, { value: "allow", label: "Allow", detail: "For this device" }]} />, root);
  try {
    const trigger = getByRole(root, "button", { name: "Device access" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const first = getByRole(root, "option", { name: "Ask" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowDown" });
    const second = getByRole(root, "option", { name: "Allow" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: "Enter" });
    expect(change).toHaveBeenCalledWith("allow");
    expect(trigger.textContent).toBe("Ask");
    setValue("allow");
    expect(getByText(trigger, "For this device")).toBeTruthy();
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(getByRole(root, "option", { name: "Allow" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(queryByRole(root, "listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally { dispose(); root.remove(); }
});
