import { Icon } from "../ui/Icon";
import { For, createEffect, createSignal, createUniqueId, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import { ribbonColors, ribbonMoods, ribbonShapes, type RibbonAvatar } from "@mage/shared/ribbon-avatar";
import { drawRibbonAvatar, moodNames, palettes, ribbonAvatarUrl, shapeNames, surpriseRibbonAvatar, type RibbonState } from "../../lib/ribbon-avatar";
import { Button } from "../ui/Button";
import "./ribbon-avatar.css";

const states = { idle: "Idle", working: "Working", asleep: "Asleep" } as const;

export function RibbonAvatarDialog(props: {
  value: RibbonAvatar | null;
  defaultAvatar: RibbonAvatar;
  onClose: () => void;
  onSave: (choice: RibbonAvatar | null) => void;
}) {
  const [draft, setDraft] = createSignal(props.value);
  const [state, setState] = createSignal<RibbonState>("idle");
  const choice = () => draft() ?? props.defaultAvatar;
  const titleId = createUniqueId();
  let dialog!: HTMLDialogElement;
  let preview!: HTMLDivElement;
  onMount(() => {
    dialog.showModal();
    const badge = preview.attachShadow({ mode: "open" });
    createEffect(() => { badge.innerHTML = drawRibbonAvatar(choice(), { state: state(), tile: true }); });
    onCleanup(() => dialog.close());
  });
  const select = <K extends keyof RibbonAvatar>(key: K, value: RibbonAvatar[K]) => setDraft({ ...choice(), [key]: value });
  const track = (event: PointerEvent) => {
    if (event.pointerType === "touch" || state() === "asleep") return;
    const rect = preview.getBoundingClientRect();
    const clamp = (n: number) => Math.max(-1, Math.min(1, n));
    preview.style.setProperty("--x", `${clamp((event.clientX - rect.x - rect.width / 2) / 290) * 9}px`);
    preview.style.setProperty("--y", `${clamp((event.clientY - rect.y - rect.height / 2) / 260) * 6}px`);
  };
  const center = () => { preview.style.removeProperty("--x"); preview.style.removeProperty("--y"); };
  return <Portal>
    <dialog class="ribbon-dialog" ref={dialog} aria-labelledby={titleId}
      onPointerMove={track} onPointerLeave={center}
      onCancel={(event) => { event.preventDefault(); props.onClose(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          props.onClose();
        }
      }}>
      <header class="ribbon-dialog-header">
        <h2 id={titleId}>Customize avatar</h2>
        <Button variant="ghost" aria-label="Close avatar editor" onClick={props.onClose} autofocus>
          <Icon name="x" aria-hidden="true" />
        </Button>
      </header>
      <div class="ribbon-dialog-body">
        <div class="ribbon-stage">
          <div class="ribbon-stage-art" role="img" aria-label={`${palettes[choice().color][0]} ${shapeNames[choice().shape]}, ${moodNames[choice().mood].toLowerCase()}`} ref={preview} />
          <div class="ribbon-states" role="group" aria-label="Preview motion">
            <For each={Object.keys(states) as RibbonState[]}>{(key) =>
              <Button variant="ghost" aria-pressed={state() === key} onClick={() => { center(); setState(key); }}>{states[key]}</Button>
            }</For>
          </div>
          <div class="ribbon-small" aria-hidden="true">
            <For each={[20, 32, 48]}>{(size) =>
              <img src={ribbonAvatarUrl(choice(), { state: state() })} width={size} height={size} alt="" />
            }</For>
          </div>
        </div>
        <div class="ribbon-controls">
          <fieldset>
            <legend>Shape</legend>
            <div class="ribbon-tiles">
              <For each={ribbonShapes}>{(shape) => <label class="ribbon-option">
                <input type="radio" name={`${titleId}-shape`} checked={choice().shape === shape} onChange={() => select("shape", shape)} />
                <span><img src={ribbonAvatarUrl({ ...choice(), shape }, { still: true, tile: true })} alt="" />{shapeNames[shape]}</span>
              </label>}</For>
            </div>
          </fieldset>
          <fieldset>
            <legend>Mood</legend>
            <div class="ribbon-tiles">
              <For each={ribbonMoods}>{(mood) => <label class="ribbon-option">
                <input type="radio" name={`${titleId}-mood`} checked={choice().mood === mood} onChange={() => select("mood", mood)} />
                <span><img src={ribbonAvatarUrl({ ...choice(), mood }, { still: true, tile: true })} alt="" />{moodNames[mood]}</span>
              </label>}</For>
            </div>
          </fieldset>
          <fieldset>
            <legend>Color <span>{palettes[choice().color][0]}</span></legend>
            <div class="ribbon-swatches">
              <For each={ribbonColors}>{(color) => {
                const [name, light, , dark] = palettes[color];
                return <label class="ribbon-option" title={name}>
                  <input type="radio" name={`${titleId}-color`} aria-label={name} checked={choice().color === color} onChange={() => select("color", color)} />
                  <span style={{ "--ribbon-light": `#${light}`, "--ribbon-dark": `#${dark}` }} />
                </label>;
              }}</For>
            </div>
          </fieldset>
        </div>
      </div>
      <footer class="ribbon-dialog-footer">
        <div>
          <Button variant="ghost" onClick={() => setDraft(surpriseRibbonAvatar(choice()))}>
            <Icon name="shuffle" aria-hidden="true" /> Surprise me
          </Button>
          <Button variant="ghost" onClick={() => setDraft(null)}>Use default</Button>
        </div>
        <div>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => props.onSave(draft())}>Save avatar</Button>
        </div>
      </footer>
    </dialog>
  </Portal>;
}
