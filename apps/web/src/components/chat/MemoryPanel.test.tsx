import { fireEvent, getByRole, getByText, queryByRole } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentMemory } from "@mage/shared/types";
import { dropMemoryTopic } from "../../api/durable";
import { MemoryPanel } from "./MemoryPanel";

type Topic = AgentMemory["topics"][number];
const inspection: Topic = { id: "t_1", kind: "open", title: "Lantern inspection", note: "Check the glass.", refs: [], updatedAt: 1 };
const repair: Topic = { ...inspection, id: "t_2", title: "Roof repair" };
const button = (name: string) => getByRole(document.body, "button", { name });
const queryButton = (name: string) => queryByRole(document.body, "button", { name });
let dispose: (() => void) | undefined;

function mountPanel(dropTopic = vi.fn(async (_id: string, _title: string) => {})) {
  const [topics, setTopics] = createSignal<Topic[] | undefined>([inspection, repair]);
  const data = (): AgentMemory | undefined => {
    const loaded = topics();
    return loaded && { topics: loaded, plan: { goals: [], nextSteps: [], updatedAt: null }, gauge: { inputTokens: 0, ceilingTokens: null } };
  };
  dispose = render(() => <MemoryPanel agentName="Pilot" loading={false} retry={() => {}}
    jump={() => {}} openThread={() => {}} dropTopic={dropTopic} data={data()} />,
  document.body);
  return { setTopics, dropTopic };
}

afterEach(() => {
  dispose?.();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it("focuses Mark done and restores circle focus on Escape, outside click, or re-click", async () => {
  const { dropTopic } = mountPanel();
  const circle = button("Mark done: Lantern inspection");
  for (const cancel of [
    () => fireEvent.keyDown(button("Mark done"), { key: "Escape" }),
    () => fireEvent.click(document.body),
    () => fireEvent.click(circle),
    () => fireEvent.click(button("Cancel")),
  ]) {
    fireEvent.click(circle);
    await Promise.resolve();
    expect(document.activeElement).toBe(button("Mark done"));
    cancel();
    await Promise.resolve();
    expect(queryButton("Mark done")).toBeNull();
    expect(document.activeElement).toBe(circle);
  }
  expect(dropTopic).not.toHaveBeenCalled();
});

it("keeps the completed row through the feedback, then updates the count and focuses the next loop", async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const { setTopics, dropTopic } = mountPanel(vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })));
  fireEvent.click(button("Mark done: Lantern inspection"));
  fireEvent.click(button("Mark done"));
  expect(dropTopic).toHaveBeenCalledWith("t_1", "Lantern inspection");
  expect(button("Mark done").getAttribute("aria-busy")).toBe("true");
  setTopics([repair]);
  finish();
  await Promise.resolve();
  setTopics(undefined);
  expect(getByText(document.body, "Lantern inspection")).toBeTruthy();
  setTopics([repair]);
  await vi.runAllTimersAsync();
  expect(queryByRole(document.body, "button", { name: /^Lantern inspection/ })).toBeNull();
  expect(getByText(document.body, "Open loops").textContent).toBe("Open loops 1");
  expect(document.activeElement).toBe(button("Mark done: Roof repair"));
  setTopics([inspection, repair]);
  expect(queryButton("Mark done: Lantern inspection")).toBeNull();
});

it("restores the row and offers a retry when marking done fails", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Agent not found" }, { status: 404 })));
  mountPanel(vi.fn((id, title) => dropMemoryTopic("pilot", id, title)));
  fireEvent.click(button("Mark done: Lantern inspection"));
  fireEvent.click(button("Mark done"));
  const status = await vi.waitFor(() => getByRole(document.body, "status"));
  expect(status.textContent).toBe("Couldn't mark this done. Try again");
  expect(getByText(document.body, "Open loops").textContent).toBe("Open loops 2");
  expect(document.activeElement).toBe(button("Mark done: Lantern inspection"));
  fireEvent.click(button("Try again"));
  await Promise.resolve();
  expect(document.activeElement).toBe(button("Mark done"));
});

it("treats a 409 as a successful drop and leaves the replacement with the same ID visible", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
  let respond!: (response: Response) => void;
  const fetch = vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; }));
  vi.stubGlobal("fetch", fetch);
  const { setTopics } = mountPanel(vi.fn((id, title) => dropMemoryTopic("pilot", id, title)));
  fireEvent.click(button("Mark done: Lantern inspection"));
  fireEvent.click(button("Mark done"));
  expect(fetch).toHaveBeenCalledWith("/api/agents/pilot/memory/topics/t_1/drop", expect.objectContaining({
    method: "POST", headers: { "Content-Type": "application/json" }, body: '{"title":"Lantern inspection"}',
  }));
  setTopics([{ ...inspection, title: "Order spare glass" }, repair]);
  expect(getByText(document.body, "Open loops").textContent).toBe("Open loops 2");
  respond(Response.json({ error: "Topic changed or gone" }, { status: 409 }));
  await vi.waitFor(() => expect(queryByRole(document.body, "button", { name: /^Lantern inspection/ })).toBeNull());
  expect(document.activeElement).toBe(button("Mark done: Order spare glass"));
  expect(getByText(document.body, "Open loops").textContent).toBe("Open loops 2");
});

it("cancels confirmation when the displayed title is replaced before submission", async () => {
  const { setTopics, dropTopic } = mountPanel();
  fireEvent.click(button("Mark done: Lantern inspection"));
  const stale = button("Mark done");
  setTopics([{ ...inspection, title: "Order spare glass" }, repair]);
  fireEvent.click(stale);
  await Promise.resolve();
  expect(queryButton("Mark done")).toBeNull();
  expect(document.activeElement).toBe(button("Mark done: Order spare glass"));
  expect(dropTopic).not.toHaveBeenCalled();
});

it("shows counts for every group and only offers to mark open loops done", () => {
  const { setTopics } = mountPanel();
  setTopics([inspection, { ...repair, kind: "decision" }, { ...repair, id: "th_1", kind: "digest", title: "Project recap" }]);
  expect(getByText(document.body, "Open loops").textContent).toBe("Open loops 1");
  for (const [group, title] of [["Decisions", "Roof repair"], ["Summaries", "Project recap"]]) {
    const heading = getByText(document.body, group!);
    expect(heading.textContent).toBe(`${group} 1`);
    heading.click();
    expect(getByRole(document.body, "button", { name: new RegExp(`^${title}`) })).toBeTruthy();
    expect(queryButton(`Mark done: ${title}`)).toBeNull();
  }
});

it("starts Decisions and Summaries collapsed and shows the numbered plan with its goals", () => {
  dispose = render(() => <MemoryPanel agentName="Pilot" loading={false} retry={() => {}}
    jump={() => {}} openThread={() => {}} dropTopic={async () => {}}
    data={{
      topics: [
        { ...inspection, id: "decision", kind: "decision", title: "Use brass" },
        { ...repair, id: "digest", kind: "digest", title: "Workshop notes" },
      ],
      plan: { goals: ["Repair the lantern"], nextSteps: ["Order parts", "Fit the glass"], updatedAt: null },
      gauge: { inputTokens: 7, ceilingTokens: 10 },
    }} />, document.body);
  expect(getByText(document.body, "Getting full")).toBeTruthy();
  for (const [name, topic] of [["Decisions 1", "Use brass"], ["Summaries 1", "Workshop notes"]]) {
    const group = button(name);
    expect(group.getAttribute("aria-expanded")).toBe("false");
    expect(queryByRole(document.body, "button", { name: new RegExp(`^${topic}`) })).toBeNull();
    fireEvent.click(group);
    expect(group.getAttribute("aria-expanded")).toBe("true");
    expect(getByRole(document.body, "button", { name: new RegExp(`^${topic}`) })).toBeTruthy();
  }
  expect(button("Plan").getAttribute("aria-expanded")).toBe("true");
  expect(getByText(document.body, "Repair the lantern")).toBeTruthy();
});
