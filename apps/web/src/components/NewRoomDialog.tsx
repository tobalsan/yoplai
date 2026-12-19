import { Icon } from "./ui/Icon";
import { createMemo, createResource, createSignal, createUniqueId, For, Show } from "solid-js";
import { fetchGatewayCapabilities, fetchGatewayList } from "../api/gateway";
import { createRoom, roomAgentLabel, type RoomRef } from "../api/rooms";
import type { Agent } from "../api/types";
import { createBorrowableRoomAgents, gatewayAgents } from "../lib/room-agents";
import { isSingleUser, useRequester } from "../lib/requester";
import { createScrollReveal } from "../lib/scroll-reveal";
import { RoomAgentAvatar, RoomFaces } from "./rooms/RoomAgentAvatar";
import { Button } from "./ui/Button";
import { Modal } from "./ui/Modal";
import "./NewRoomDialog.css";

export function NewRoomDialog(props: {
  agents: Agent[];
  onClose: () => void;
  onCreate: (room: RoomRef) => void;
}) {
  const [name, setName] = createSignal("");
  const [selectedGateway, setSelectedGateway] = createSignal<string>();
  const [selectedAgents, setSelectedAgents] = createSignal<string[]>([]);
  const [query, setQuery] = createSignal("");
  const picksReveal = createScrollReveal();
  const nameId = createUniqueId();
  const formId = createUniqueId();
  const whereId = createUniqueId();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const [gateways, { refetch }] = createResource(async () => {
    try {
      const links = await fetchGatewayList(AbortSignal.timeout(10_000));
      const names = links.state === "ready" ? links.names : [];
      const modes = await Promise.all(names.map(async (gateway) => {
        try {
          return (await fetchGatewayCapabilities(gateway, AbortSignal.timeout(10_000))).multiUser;
        } catch { return undefined; }
      }));
      const preferred = names.find((_, index) => modes[index] === true);
      return { names, modes: new Map(names.map((name, index) => [name, modes[index]])), preferred: preferred ?? (modes.includes(undefined) ? undefined : "") };
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load linked gateways.");
      return undefined;
    }
  });
  const gateway = () => selectedGateway() ?? gateways()?.preferred;
  const localRequester = useRequester(() => undefined);
  const localSingleUser = () => isSingleUser(localRequester());
  const singleUser = () => {
    const destination = gateway();
    return destination === "" ? localSingleUser() : destination !== undefined && gateways()?.modes.get(destination) === false;
  };
  const borrowed = createBorrowableRoomAgents(() => gateway() ?? false);
  const availableAgents = createMemo(() => [...gatewayAgents(gateway() || undefined, props.agents), ...borrowed()]);
  const shownAgents = () => {
    const needle = query().trim().toLowerCase();
    return availableAgents().filter((agent) => !needle || `${roomAgentLabel(agent)} ${agent.role ?? ""}`.toLowerCase().includes(needle));
  };
  const chosen = () => availableAgents().filter((agent) => selectedAgents().includes(agent.id));
  const chosenText = () => {
    const names = chosen().map((agent) => agent.name);
    return names.length <= 2 ? names.join(" and ") : `${names[0]}, ${names[1]} and ${names.length - 2} more`;
  };
  const places = () => [
    { value: "", icon: "laptop" as const, title: "This Mac", note: "Only you" },
    ...(gateways()?.names ?? []).map((value) => ({ value, icon: "server" as const, title: value, note: gateways()?.modes.get(value) === true ? "You can share it" : undefined })),
  ];
  function choose(value: string) {
    setSelectedGateway(value);
    setSelectedAgents([]);
    setQuery("");
  }
  function moveChoice(event: KeyboardEvent & { currentTarget: HTMLElement }) {
    const step = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const items = places();
    const current = items.findIndex((item) => item.value === gateway());
    const next = items[(Math.max(current, 0) + step + items.length) % items.length];
    choose(next.value);
    queueMicrotask(() => event.currentTarget.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  }
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (saving() || gateway() === undefined || !name().trim()) return;
    setSaving(true);
    setError("");
    try {
      const destination = gateway() || undefined;
      const room = await createRoom(destination, name().trim(), selectedAgents());
      props.onCreate({ id: room.id, gateway: destination });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not create room.");
    } finally {
      setSaving(false);
    }
  }
  return <Modal title="New room" class="new-room-modal" closeButton onClose={props.onClose} dismissible={!saving()} error={error()} footer={<>
    <span class="nr-later">{singleUser() ? "Write instructions next." : "Share and write instructions next."}</span>
    <Button disabled={saving()} onClick={props.onClose}>Cancel</Button>
    <Button type="submit" form={formId} variant="primary" loading={saving()} disabled={saving() || gateway() === undefined || !name().trim()}>Create room</Button>
  </>}>
    <form id={formId} class="nr" onSubmit={submit}>
      <div class="nr-field">
        <label class="nr-lbl" for={nameId}>Name</label>
        <span class="nr-name"><span class="nr-hash" aria-hidden="true">#</span>
          <input id={nameId} required maxLength={200} placeholder="Tax return 2026" value={name()} onInput={(event) => setName(event.currentTarget.value)} />
        </span>
      </div>
      <Show when={gateways.loading}><p role="status" class="nr-help">Checking gateways…</p></Show>
      <Show when={!gateways.loading && !gateways()}>
        <Button onClick={() => { setError(""); void refetch(); }}>Retry</Button>
      </Show>
      <Show when={gateways()?.names.length}>
        <div class="nr-field">
          <span class="nr-lbl" id={whereId}>Where it lives</span>
          <div class="nr-where" role="radiogroup" aria-labelledby={whereId} onKeyDown={moveChoice}>
            <For each={places()}>{(place) => <button type="button" role="radio" class="nr-wo"
              aria-checked={gateway() === place.value} tabIndex={gateway() === place.value || (gateway() === undefined && place.value === "") ? 0 : -1}
              onClick={() => choose(place.value)}>
              <Icon name={place.icon} aria-hidden="true" />
              <span><b>{place.title}</b><Show when={place.note}><span>{place.note}</span></Show></span>
            </button>}</For>
          </div>
          <p class="nr-help">{gateway() === undefined ? "Choose a gateway. " : ""}This gateway stores the room. You can add agents from linked gateways.</p>
        </div>
      </Show>
      <Show when={gateway() !== undefined}>
        <div class="nr-field">
          <span class="nr-lbl">Agents</span>
          <label class="nr-search"><Icon name="search" aria-hidden="true" />
            <input type="search" aria-label="Search agents" placeholder="Search agents" value={query()} onInput={(event) => setQuery(event.currentTarget.value)} />
          </label>
          <div class="nr-picks" classList={{ scrolling: picksReveal.scrolling() }} onScroll={picksReveal.onScroll}>
            <For each={shownAgents()} fallback={<p class="nr-empty">No agents available.</p>}>{(agent) => {
              const checked = () => selectedAgents().includes(agent.id);
              return <button type="button" role="checkbox" class="nr-pk" aria-checked={checked()} aria-label={roomAgentLabel(agent)}
                onClick={() => setSelectedAgents((ids) => checked() ? ids.filter((entry) => entry !== agent.id) : [...ids, agent.id])}>
                <RoomAgentAvatar agent={agent} size={28} />
                <span class="nr-copy"><span class="nr-nm">{roomAgentLabel(agent)}</span><Show when={agent.role}><span class="nr-desc">{agent.role}</span></Show></span>
                <span class="nr-cb" aria-hidden="true"><Icon name="check" /></span>
              </button>;
            }}</For>
          </div>
          <Show when={chosen().length}>
            <div class="nr-sel">
              <RoomFaces><For each={chosen().slice(0, 5)}>{(agent) => <RoomAgentAvatar agent={agent} size={22} />}</For></RoomFaces>
              <span>{chosenText()}</span>
            </div>
          </Show>
        </div>
      </Show>
    </form>
  </Modal>;
}
