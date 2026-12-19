// @vitest-environment jsdom
import { fireEvent, getByRole, queryByRole } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, it } from "vitest";
import { Tooltip } from "./Tooltip";

let dispose: () => void;
afterEach(() => { dispose?.(); document.body.innerHTML = ""; });

function pointer(target: HTMLElement, event: string, pointerType: string) {
  fireEvent(target, Object.assign(new Event(event), { pointerType }));
}

it("shows the label immediately on hover and hides it on leave", () => {
  dispose = render(() => <Tooltip label="Search"><button>Search</button></Tooltip>, document.body);
  const trigger = getByRole(document.body, "button", { name: "Search" });
  pointer(trigger, "pointerover", "mouse");
  expect(getByRole(document.body, "tooltip").textContent).toBe("Search");
  pointer(trigger, "pointerout", "mouse");
  expect(queryByRole(document.body, "tooltip")).toBeNull();
});

it("shows keyboard details, swaps to pointer hover and dismisses on blur or click", () => {
  dispose = render(() => <>
    <Tooltip label="Search" detail="Find a session" warning="Local only" shortcut="⌘K">
      <button>Search</button>
    </Tooltip>
    <Tooltip label="Agents"><button>Agents</button></Tooltip>
  </>, document.body);
  const search = getByRole(document.body, "button", { name: "Search" });
  const agents = getByRole(document.body, "button", { name: "Agents" });
  search.focus();
  expect(getByRole(document.body, "tooltip").textContent).toBe("SearchFind a sessionLocal only⌘K");
  pointer(agents, "pointerover", "mouse");
  expect(getByRole(document.body, "tooltip").textContent).toBe("Agents");
  search.blur();
  expect(getByRole(document.body, "tooltip").textContent).toBe("Agents");
  fireEvent.blur(agents);
  expect(queryByRole(document.body, "tooltip")).toBeNull();
  pointer(search, "pointerover", "mouse");
  expect(getByRole(document.body, "tooltip").textContent).toContain("Search");
  fireEvent.click(search);
  expect(queryByRole(document.body, "tooltip")).toBeNull();
});

it("suppresses touch and disabled triggers and swaps immediately to the next trigger", () => {
  const [disabled, setDisabled] = createSignal(false);
  dispose = render(() => <>
    <Tooltip label="Chats" disabled={disabled}><button>Chats</button></Tooltip>
    <Tooltip label="Agents"><button>Agents</button></Tooltip>
  </>, document.body);
  const chats = getByRole(document.body, "button", { name: "Chats" });
  const agents = getByRole(document.body, "button", { name: "Agents" });
  pointer(chats, "pointerover", "touch");
  expect(queryByRole(document.body, "tooltip")).toBeNull();
  pointer(chats, "pointerover", "mouse");
  expect(getByRole(document.body, "tooltip").textContent).toBe("Chats");
  setDisabled(true);
  expect(queryByRole(document.body, "tooltip")).toBeNull();
  pointer(chats, "pointerout", "mouse");
  pointer(chats, "pointerover", "mouse");
  expect(queryByRole(document.body, "tooltip")).toBeNull();
  setDisabled(false);
  expect(queryByRole(document.body, "tooltip")).toBeNull();
  pointer(chats, "pointerout", "mouse");
  pointer(chats, "pointerover", "mouse");
  expect(getByRole(document.body, "tooltip").textContent).toBe("Chats");
  pointer(chats, "pointerout", "mouse");
  pointer(agents, "pointerover", "pen");
  expect(getByRole(document.body, "tooltip").textContent).toBe("Agents");
});
