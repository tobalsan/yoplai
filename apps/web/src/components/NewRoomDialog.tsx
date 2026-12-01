import { createResource, createSignal, For, Show } from "solid-js";
import { fetchGatewayCapabilities, fetchGatewayList, rawAgentId } from "../api/gateway";
import { createRoom, type RoomRef } from "../api/rooms";
import type { Agent } from "../api/types";
import { Button } from "./ui/Button";
import { Modal } from "./ui/Modal";

export function NewRoomDialog(props: {
  agents: Agent[];
  onClose: () => void;
  onCreate: (room: RoomRef) => void;
}) {
  const [name, setName] = createSignal("");
  const [selectedGateway, setSelectedGateway] = createSignal<string>();
  const [selectedAgents, setSelectedAgents] = createSignal<string[]>([]);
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
      return { names, preferred: preferred ?? (modes.includes(undefined) ? undefined : "") };
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load linked gateways.");
      return undefined;
    }
  });
  const gateway = () => selectedGateway() ?? gateways()?.preferred;
  const availableAgents = () => props.agents.filter((agent) => (agent.gateway ?? "") === gateway());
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
  return <Modal title="New room" onClose={props.onClose} dismissible={!saving()} error={error()}>
    <form class="new-room-form" onSubmit={submit}>
      <label>Name <input required maxLength={200} value={name()} onInput={(event) => setName(event.currentTarget.value)} /></label>
      <Show when={gateways.loading}><p role="status">Checking gateways…</p></Show>
      <Show when={!gateways.loading && !gateways()}>
        <Button onClick={() => { setError(""); void refetch(); }}>Retry</Button>
      </Show>
      <Show when={gateways()?.names.length}>
        <label>Where it lives
          <select value={gateway() ?? "__choose_room_gateway__"} onChange={(event) => {
            setSelectedGateway(event.currentTarget.value);
            setSelectedAgents([]);
          }}>
            <Show when={gateways()?.preferred === undefined}><option value="__choose_room_gateway__" disabled>Choose a gateway</option></Show>
            <option value="">This Mac</option>
            <For each={gateways()?.names}>{(name) => <option value={name}>{name}</option>}</For>
          </select>
        </label>
      </Show>
      <Show when={gateway() !== undefined}>
        <fieldset>
          <legend>Agents (optional)</legend>
          <For each={availableAgents()} fallback={<p>No agents available.</p>}>{(agent) => {
            const id = rawAgentId(agent.id, agent.gateway);
            return <label class="new-room-agent">
              <input type="checkbox" checked={selectedAgents().includes(id)} onChange={(event) => {
                const checked = event.currentTarget.checked;
                setSelectedAgents((ids) => checked ? [...ids, id] : ids.filter((entry) => entry !== id));
              }} /> {agent.name}
            </label>;
          }}</For>
        </fieldset>
      </Show>
      <div class="new-room-actions">
        <Button disabled={saving()} onClick={props.onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={saving()} disabled={saving() || gateway() === undefined || !name().trim()}>Create room</Button>
      </div>
    </form>
  </Modal>;
}
