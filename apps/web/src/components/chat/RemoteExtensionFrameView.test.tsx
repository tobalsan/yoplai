// @vitest-environment jsdom
import { findByTitle, getByRole, queryByRole } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteExtensionFrameView } from "./RemoteExtensionFrameView";

const target = { gateway: "east", extensionId: "interview", url: "/x/interview/guide/form-one", key: "one", title: "Project choices" };
const NS = "/api/relay/extension-views";
const handle = "h".repeat(43);
const laterHandle = "j".repeat(43);
const response = (id: string, url = target.url) => new Response(JSON.stringify({
  handle: id, pageUrl: `${NS}/${id}${url}`, gateway: "east", expiresAt: "2030-01-01T00:00:00.000Z",
}), { status: 201 });

const fetchMock = vi.fn();
let container: HTMLDivElement;
let dispose: (() => void) | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  fetchMock.mockReset();
  fetchMock.mockImplementation(() => Promise.resolve(new Response('{"ok":true}')));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mount() {
  const [current, setTarget] = createSignal(target);
  const collapse = vi.fn();
  dispose = render(() => <RemoteExtensionFrameView target={current()} mode="panel" onCollapse={collapse} />, container);
  return { setTarget, collapse };
}

const releases = () => fetchMock.mock.calls.filter(([path]) => path === `${NS}/release`).map(([, init]) => JSON.parse(init.body).handle);

it("shows a prepare error, reloads in the same frame slot, and releases the new view on cleanup", async () => {
  fetchMock.mockResolvedValueOnce(new Response('{"error":"unknown_gateway"}', { status: 404 })).mockResolvedValueOnce(response(handle));
  const { collapse } = mount();
  expect(getByRole(container, "status").textContent).toBe("Loading view…");
  await vi.waitFor(() => expect(getByRole(container, "status").textContent).toContain("The gateway is no longer linked."));
  expect(container.querySelector("iframe")).toBeNull();
  getByRole(container, "button", { name: "Reload" }).click();
  const frame = await findByTitle(container, "Project choices view");
  expect(frame.getAttribute("src")).toBe(`${NS}/${handle}/x/interview/guide/form-one`);
  expect(container.querySelectorAll("iframe")).toHaveLength(1);
  frame.dispatchEvent(new Event("load"));
  expect(queryByRole(container, "status")).toBeNull();
  expect(queryByRole(container, "button", { name: "Annotate" })).toBeNull();
  expect(queryByRole(container, "link", { name: "Open in browser" })).toBeNull();
  getByRole(container, "button", { name: "Collapse" }).click();
  expect(collapse).toHaveBeenCalledOnce();
  dispose?.();
  dispose = undefined;
  expect(releases()).toEqual([handle]);
});

it("releases a superseded prepare that finishes late and reloads on a new key", async () => {
  let finishOld: (value: Response) => void = () => {};
  fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { finishOld = resolve; }));
  fetchMock.mockResolvedValueOnce(response(laterHandle));
  const { setTarget } = mount();
  setTarget({ ...target, key: "two" });
  const frame = await findByTitle(container, "Project choices view");
  finishOld(response(handle));
  await vi.waitFor(() => expect(releases()).toEqual([handle]));
  expect(frame.getAttribute("src")).toBe(`${NS}/${laterHandle}/x/interview/guide/form-one`);
  dispose?.();
  dispose = undefined;
  expect(releases()).toEqual([handle, laterHandle]);
});

it("recovers from a hung prepare with Reload", async () => {
  vi.useFakeTimers();
  fetchMock.mockImplementationOnce((_path, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  })).mockResolvedValueOnce(response(handle));
  mount();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(getByRole(container, "status").textContent).toContain("took too long");
  vi.useRealTimers();
  getByRole(container, "button", { name: "Reload" }).click();
  expect((await findByTitle(container, "Project choices view")).getAttribute("src")).toContain(`/${handle}/`);
});
