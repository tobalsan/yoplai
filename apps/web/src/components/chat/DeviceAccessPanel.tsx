import { A } from "@solidjs/router";
import { createEffect, createSignal, createUniqueId, For, on, onCleanup, Show } from "solid-js";
import type { DeviceLink, DeviceMode } from "../../api/device";
import { isDesktopWindow } from "../../lib/desktop-window";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Switch } from "../ui/Switch";
import type { createDeviceAccess } from "./deviceAccess";
import "./DeviceAccessPanel.css";

declare global {
  interface Window {
    mageDesktopFolder?: { choose(): Promise<string | null> };
  }
}

export const DEVICE_ACCESS_LABEL = "Access to this Mac";
const MODES = [
  { id: "ask", label: "Ask every time" },
  { id: "workspace", label: "Trust one folder" },
  { id: "full", label: "Full access" },
] as const;

export function deviceLinkStatus(link: DeviceLink | null | undefined) {
  if (link === undefined) return;
  if (link?.connected) return "Connected";
  if (link?.status === "unauthorized") return "Refused";
  if (link?.status === "replaced") return "Replaced";
  return link ? "Offline" : "Unknown";
}

export function deviceLinkMessage(
  status: ReturnType<typeof deviceLinkStatus>, agentName: string,
): string | undefined {
  switch (status) {
    case "Offline": return `${agentName} can't reach this Mac now`;
    case "Refused": return "Device link refused by the remote";
    case "Replaced": return "Device link replaced by another device of the same account";
    case "Unknown": return "The page cannot read this device link";
  }
}

export function DeviceAccessPanel(props: {
  device: ReturnType<typeof createDeviceAccess>;
  agentName: string;
  gateway: string;
  draft: boolean;
  scope: string;
}) {
  const { device } = props;
  const [path, setPath] = createSignal("");
  const [focused, setFocused] = createSignal<DeviceMode>();
  const [pickerError, setPickerError] = createSignal<string>();
  const [choosing, setChoosing] = createSignal(false);
  const id = createUniqueId();
  const radios = new Map<DeviceMode, HTMLButtonElement>();
  const picker = isDesktopWindow() ? window.mageDesktopFolder : undefined;
  const status = () => deviceLinkStatus(device.link());
  const message = () => deviceLinkMessage(status(), props.agentName);
  const folder = () => device.settings()?.workspaceFolder ?? "";
  const canSave = () => !!path().trim() && (path().trim() !== folder() || device.settings()?.mode !== "workspace");
  const jobsLabel = () => `${props.agentName}'s scheduled jobs get full access`;
  let input: HTMLInputElement | undefined;
  let mounted = true;
  onCleanup(() => { mounted = false; });

  createEffect(on([folder, device.selectedMode], ([saved]) => {
    setPath(saved);
    setPickerError(undefined);
  }));

  const pick = (mode: DeviceMode) => {
    const needsFolder = mode === "workspace" && !folder() && device.selectedMode() !== "workspace";
    void device.choose(mode);
    if (needsFolder) input?.focus();
  };
  const save = () => {
    if (canSave()) {
      setPickerError(undefined);
      void device.setFolder(path());
    }
  };
  const chooseFolder = async () => {
    if (!picker) return save();
    const scope = device.scope();
    const current = () => mounted && scope === device.scope() && !props.draft && device.selectedMode() === "workspace";
    setPickerError(undefined);
    setChoosing(true);
    try {
      const chosen = await picker.choose();
      if (chosen && current()) await device.setFolder(chosen);
    } catch {
      if (current()) setPickerError("The folder picker did not open.");
    } finally {
      if (mounted) setChoosing(false);
    }
  };

  const onRadioKey = (event: KeyboardEvent, mode: DeviceMode) => {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) pick(mode);
      return;
    }
    const direction = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1
      : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (!direction) return;
    event.preventDefault();
    const index = MODES.findIndex((item) => item.id === mode);
    radios.get(MODES[(index + direction + MODES.length) % MODES.length].id)?.focus();
  };

  return <div class="device-access">
    <div class="device-access-link">
      <Icon name="laptop" aria-hidden="true" />
      <span><b>{device.link()?.deviceName?.replace(/\.local$/i, "").trim() || "This Mac"}</b> · linked to {props.gateway}</span>
      <Show when={status()}>{(state) => <span class="device-access-status" classList={{ connected: state() === "Connected" }}>
        <Icon name={state() === "Connected" ? "check" : "circle-alert"} aria-hidden="true" />{state()}
      </span>}</Show>
    </div>
    <Show when={message()}>{(reason) => <p class="device-access-link-note">
      {reason()}{status() === "Offline" ? ". Your choice applies when it reconnects." : <>. <A href="/settings/linked-gateways">Open Linked gateways</A></>}
    </p>}</Show>
    <Show when={!props.draft} fallback={<p class="device-access-draft">This new thread starts at Ask every time. Send its first message to change its access.</p>}>
      <h3>What {props.agentName} can do on this Mac</h3>
      <Show when={!device.readFailed()} fallback={<div class="device-access-load-error">
        <p role="alert">The access settings did not load.</p>
        <Button size="sm" onClick={device.read}>Try again</Button>
      </div>}>
        <div class="device-access-options" role="radiogroup" aria-label={DEVICE_ACCESS_LABEL}
          onFocusOut={(event) => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocused(undefined);
          }}>
          <For each={MODES}>{(mode) => {
            const selected = () => device.selectedMode() === mode.id;
            return <div class="device-access-card" classList={{ selected: selected(), risky: mode.id === "full" }}>
              <button type="button" class="device-access-radio" role="radio" aria-label={mode.label}
                ref={(element) => { radios.set(mode.id, element); }}
                aria-checked={selected()} aria-describedby={id + "-" + mode.id} disabled={!device.settings()}
                tabIndex={(focused() ?? device.selectedMode() ?? "ask") === mode.id ? 0 : -1}
                onFocus={() => setFocused(mode.id)} onClick={() => pick(mode.id)} onKeyDown={(event) => onRadioKey(event, mode.id)}>
                <span class="device-access-dot" aria-hidden="true" />
                <span>{mode.label}</span>
                <span class="device-access-description" id={id + "-" + mode.id}>{mode.id === "ask" ? <>{props.agentName} asks before it writes or runs anything here.</>
                  : mode.id === "workspace" ? "File changes inside the folder go through. Commands still ask."
                  : <>Everything goes through without asking, <b>commands too</b>.</>}</span>
              </button>
              <Show when={mode.id === "workspace" && selected()}>
                <div class="device-access-folder">
                  <input ref={input} aria-label="Trusted folder" placeholder="/Users/you/project"
                    value={path()} onInput={(event) => setPath(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || event.isComposing) return;
                      event.preventDefault();
                      save();
                    }} />
                  <Button size="sm" disabled={picker ? choosing() : !canSave()} onClick={() => void chooseFolder()}>{picker ? "Choose…" : "Save"}</Button>
                </div>
              </Show>
              <Show when={mode.id === "full" && selected() && folder()}>
                <div class="device-access-folder">
                  <span class="device-access-start">Commands start in <code title={folder()}>{folder()}</code></span>
                  <Button size="sm" onClick={() => void device.removeFolder()}>Remove folder</Button>
                </div>
              </Show>
            </div>;
          }}</For>
        </div>
      </Show>
      <Show when={device.saveError() || pickerError()}>{(error) => <p class="device-access-error" role="alert">{error()}</p>}</Show>
      <p class="device-access-scope">{props.scope}</p>
    </Show>
    <h3>Scheduled jobs</h3>
    <div class="device-access-jobs">
      <Switch aria-label={jobsLabel()} checked={device.fullBackground() ?? false}
        disabled={device.fullBackground() === undefined} busy={device.jobsSaving()} onChange={(value) => void device.setFullBackground(value)} />
      <div><b>{jobsLabel()}</b><p>Off: a job that needs your OK is refused, since nobody is there to answer.</p></div>
    </div>
    <Show when={device.jobsError()}>{(error) => <p class="device-access-error" role="alert">{error()}</p>}</Show>
  </div>;
}
