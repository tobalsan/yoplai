// @vitest-environment jsdom
import { fireEvent, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { CopyButton } from "./CopyButton";

it.each([["Copied", true], ["Copy failed", false]] as const)(
  "shows %s for two seconds while preserving the accessible Copy name",
  async (feedback, success) => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.append(root);
    const dispose = render(() => <CopyButton label="Copy reply" copy={() =>
      success ? Promise.resolve(true) : Promise.reject(new Error("Clipboard unavailable"))
    } />, root);
    try {
      const button = within(root).getByRole("button", { name: "Copy reply" });
      expect(button.getAttribute("data-tip")).toBe("Copy reply");
      expect(button.hasAttribute("title")).toBe(false);
      fireEvent.click(button);
      await vi.advanceTimersByTimeAsync(0);
      expect(button.getAttribute("data-tip")).toBe(feedback);
      expect(button.hasAttribute("data-tip-active")).toBe(true);
      expect(within(button).getByRole("status").textContent).toBe(feedback);
      expect(button.getAttribute("aria-label")).toBe("Copy reply");
      await vi.advanceTimersByTimeAsync(1999);
      expect(button.getAttribute("data-tip")).toBe(feedback);
      await vi.advanceTimersByTimeAsync(1);
      expect(button.getAttribute("data-tip")).toBe("Copy reply");
      expect(button.hasAttribute("data-tip-active")).toBe(false);
      expect(within(button).getByRole("status").textContent).toBe("");
    } finally {
      dispose();
      root.remove();
      vi.useRealTimers();
    }
  },
);
