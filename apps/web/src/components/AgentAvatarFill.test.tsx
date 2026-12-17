// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { fireEvent } from "@testing-library/dom";
import { render } from "solid-js/web";
import { within } from "@testing-library/dom";
import { AgentAvatarFill } from "./AgentAvatarFill";
import { ribbonAvatarUrl } from "../lib/ribbon-avatar";
import { defaultAvatarUrl } from "../lib/default-avatar.fixture";

let dispose: () => void;
afterEach(() => { dispose?.(); document.body.replaceChildren(); });

/** The avatar image has an empty alt text, so it has the presentation role. */
const avatarImage = (root: HTMLElement) => within(root).queryByRole("presentation");

function mount(avatar: string | undefined, agentId: string) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  dispose = render(() => <AgentAvatarFill avatar={avatar} agentId={agentId} />, root);
  return root;
}

describe("AgentAvatarFill", () => {
  it("shows the default image of the agent when the avatar is empty", () => {
    expect(avatarImage(mount(undefined, "alpha"))?.getAttribute("src")).toBe(defaultAvatarUrl("alpha"));
  });

  it("uses the full remote ID for the default image", () => {
    expect(avatarImage(mount("", "scribe@east"))?.getAttribute("src")).toBe(defaultAvatarUrl("scribe@east"));
  });

  it("shows a set image", () => {
    expect(avatarImage(mount("/api/agents/alpha/avatar", "alpha"))?.getAttribute("src")).toBe("/api/agents/alpha/avatar");
  });

  it("shows an inline image of a linked gateway", () => {
    const avatar = "data:image/png;base64,iVBORw0KGgo=";
    expect(avatarImage(mount(avatar, "iris@ridge"))?.getAttribute("src")).toBe(avatar);
  });

  it("renders a saved choice instead of the default for a linked agent", () => {
    const root = mount("ribbon:v1:round:happy:coral", "iris@ridge");
    expect(avatarImage(root)?.getAttribute("src")).toBe(ribbonAvatarUrl({ shape: "round", mood: "happy", color: "coral" }, { agentId: "iris@ridge" }));
  });

  it("falls back to the default image when the avatar image fails to load", () => {
    const root = mount("/api/rooms/orchard/agent-avatar?agent=iris%40ridge&v=1", "iris@ridge");
    const image = avatarImage(root)!;
    expect(image.getAttribute("src")).toBe("/api/rooms/orchard/agent-avatar?agent=iris%40ridge&v=1");
    fireEvent.error(image);
    expect(avatarImage(root)?.getAttribute("src")).toBe(defaultAvatarUrl("iris@ridge"));
  });

  it("shows an emoji as text with no image", () => {
    const root = mount("🦊", "alpha");
    expect(root.textContent).toBe("🦊");
    expect(avatarImage(root)).toBeNull();
  });
});
