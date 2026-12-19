import { fireEvent, getByRole } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { Switch } from "./Switch";

it("requests a change and displays only the caller's checked value", () => {
  const change = vi.fn();
  const [checked, setChecked] = createSignal(false);
  const [disabled, setDisabled] = createSignal(false);
  const root = document.createElement("div");
  document.body.append(root);

  const dispose = render(() => <Switch aria-label="Run jobs" checked={checked()} disabled={disabled()} onChange={change} />, root);
  try {
    const control = getByRole(root, "switch", { name: "Run jobs" });
    fireEvent.click(control);
    expect(change).toHaveBeenLastCalledWith(true);
    expect(control.getAttribute("aria-checked")).toBe("false");
    setChecked(true);
    expect(control.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(control);
    expect(change).toHaveBeenLastCalledWith(false);
    setDisabled(true);
    (control as HTMLButtonElement).click();
    expect(change).toHaveBeenCalledTimes(2);
  } finally { dispose(); root.remove(); }
});
