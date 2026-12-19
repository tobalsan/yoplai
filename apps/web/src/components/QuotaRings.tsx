import { Icon } from "./ui/Icon";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { fetchModelQuota, modelQuotaSavedSetting, QuotaForbiddenError, type ModelQuota } from "../api/model-quota";
import { capabilities } from "../lib/capabilities";
import { withBase } from "../lib/path";
import { isSuperadmin } from "../lib/roles";
import { quotaRings, type QuotaAlert, type QuotaRingModel, type QuotaRow } from "../lib/quota-ring";
import "./QuotaRings.css";

const POLL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;
const HOVER_DELAY_MS = 300;
// Lets the pointer cross the gap from a ring to its card (WCAG 1.4.13 hoverable content).
const LEAVE_GRACE_MS = 150;
// Provider marks drawn monochrome in the ring colour: simple-icons Claude and OpenAI,
// and the OpenCode, Grok and Antigravity marks from their runtime extensions.
type LogoMark = { viewBox: string; paths: { d: string; opacity?: number }[] };
const LOGOS: Record<string, LogoMark> = {
  anthropic: { viewBox: "0 0 24 24", paths: [{ d: "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z" }] },
  "openai-codex": { viewBox: "0 0 24 24", paths: [{ d: "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" }] },
  "opencode-go": { viewBox: "0 0 240 300", paths: [
    { d: "M180 60H60V240H180V60ZM240 300H0V0H240V300Z" },
    { d: "M180 240H60V120H180V240Z", opacity: 0.45 },
  ] },
  grok: { viewBox: "0 0 1024 1024", paths: [{ d: "M395.479 633.828L735.91 381.105C752.599 368.715 776.454 373.548 784.406 392.792C826.26 494.285 807.561 616.253 724.288 699.996C641.016 783.739 525.151 802.104 419.247 760.277L303.556 814.143C469.49 928.202 670.987 899.995 796.901 773.282C896.776 672.843 927.708 535.937 898.785 412.476L899.047 412.739C857.105 231.37 909.358 158.874 1016.4 10.6326C1018.93 7.11771 1021.47 3.60279 1024 0L883.144 141.651V141.212L395.392 633.916" }, { d: "M325.226 695.251C206.128 580.84 226.662 403.776 328.285 301.668C403.431 226.097 526.549 195.254 634.026 240.596L749.454 186.994C728.657 171.88 702.007 155.623 671.424 144.2C533.19 86.9942 367.693 115.465 255.323 228.382C147.234 337.081 113.244 504.215 171.613 646.833C215.216 753.423 143.739 828.818 71.7385 904.916C46.2237 931.893 20.6216 958.87 0 987.429L325.139 695.339" }] },
  antigravity: { viewBox: "22 22 136 136", paths: [{ d: "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z" }] },
};

function Logo(props: { provider: string }) {
  return (
    <Show when={LOGOS[props.provider]} fallback={<Icon name="gauge" class="quota-ring-logo" aria-hidden="true" />}>
      {(mark) => (
        <svg class="quota-ring-logo" viewBox={mark().viewBox} aria-hidden="true">
          <For each={mark().paths}>{(path) => <path d={path.d} opacity={path.opacity} />}</For>
        </svg>
      )}
    </Show>
  );
}

// Solid creates SVG children of a component in the SVG namespace only when wrapped in <g>.
function Arc(props: { radius: number; width: number; percent: number | null; tone: string }) {
  return (
    <g>
      <circle class="quota-ring-track" cx="16" cy="16" r={props.radius} stroke-width={props.width} pathLength="100" />
      <Show when={props.percent !== null && props.percent > 0}>
        <circle class="quota-ring-fill" classList={{ [`quota-tone-${props.tone}`]: true }} cx="16" cy="16" r={props.radius}
          stroke-width={props.width} pathLength="100" stroke-dasharray={`${Math.min(props.percent!, 100)} 100`} />
      </Show>
    </g>
  );
}

function RingButton(props: { ring: QuotaRingModel; pinned: boolean; onRef: (el: HTMLButtonElement) => void;
  onPointerEnter: (e: PointerEvent) => void; onPointerLeave: (e: PointerEvent) => void; onFocus: (e: FocusEvent & { currentTarget: HTMLButtonElement }) => void;
  onBlur: (e: FocusEvent) => void; onClick: () => void }) {
  return (
    <button ref={props.onRef} type="button" class="nav-rail-button quota-ring" data-state={props.ring.state}
      classList={{ "quota-ring--double": props.ring.innerPercent !== null }}
      aria-haspopup="dialog" aria-expanded={props.pinned} aria-label={props.ring.ariaLabel}
      onPointerEnter={props.onPointerEnter} onPointerLeave={props.onPointerLeave} onFocus={props.onFocus} onBlur={props.onBlur} onClick={props.onClick}>
      <svg class="quota-ring-svg" viewBox="0 0 32 32" aria-hidden="true">
        <Arc radius={14.5} width={2.5} percent={props.ring.mainPercent} tone={props.ring.mainTone} />
        <Show when={props.ring.innerPercent !== null}>
          <Arc radius={10.6} width={1.75} percent={props.ring.innerPercent} tone={props.ring.innerTone} />
        </Show>
      </svg>
      <Logo provider={props.ring.provider} />
      <Show when={props.ring.state === "error"}><span class="quota-ring-err" aria-hidden="true"><Icon name="exclamation-mark" size={8} /></span></Show>
    </button>
  );
}

/** A login's windows, plus its note and alert. */
function Usage(props: { rows: QuotaRow[]; note: string | null; alert: QuotaAlert | null }) {
  return <>
    <For each={props.rows}>{(row) => (
      <div class="quota-card-win">
        <div class="quota-card-line">
          <span>{row.label}</span>
          <span class="quota-card-pct">{row.valueText}</span>
        </div>
        <div class="quota-card-bar">
          <i classList={{ [`quota-fill-${row.tone}`]: true }} style={{ width: `${Math.min(row.percent, 100)}%` }} />
        </div>
        <div class="quota-card-reset">{row.resetText}</div>
      </div>
    )}</For>
    <Show when={props.note}>{(note) => <p class="quota-card-note">{note()}</p>}</Show>
    <Show when={props.alert}>{(alert) => <p class="quota-card-alert" classList={{ [`quota-card-alert--${alert().tone}`]: true }}><Show when={alert().lead} fallback={alert().text}><strong>{alert().lead}</strong>{alert().text.slice(alert().lead!.length)}</Show></p>}</Show>
  </>;
}

function Card(props: { ring: QuotaRingModel; pinned: boolean; top: number; onPointerEnter: () => void; onPointerLeave: () => void; ref: (el: HTMLDivElement) => void; linkRef: (el: HTMLAnchorElement) => void }) {
  return (
    <div ref={props.ref} class="quota-card" role="dialog" aria-label={`${props.ring.providerName} usage`} onPointerEnter={props.onPointerEnter} onPointerLeave={props.onPointerLeave} style={{ top: `${props.top}px` }}>
      <h2 class="quota-card-head">
        {props.ring.providerName}<Show when={props.ring.plan}><span> · {props.ring.plan}</span></Show>
      </h2>
      <Show when={props.ring.sections} fallback={<Usage rows={props.ring.rows} note={props.ring.note} alert={props.ring.alert} />}>{(sections) => (
        <For each={sections()}>{(section) => (
          <section class="quota-card-section" aria-label={section.title}>
            <h3 class="quota-card-section-head">{section.title}</h3>
            <Usage rows={section.rows} note={section.note} alert={section.alert} />
          </section>
        )}</For>
      )}</Show>
      <div class="quota-card-foot">
        <span>{props.ring.updated}</span>
        <Show when={props.pinned}><a ref={props.linkRef} href={withBase("/settings/quota")}>Quota page <Icon name="arrow-right" size={14} aria-hidden="true" /></a></Show>
      </div>
    </div>
  );
}

/** Usage rings for the subscription logins the gateway tracks, shown at the foot of the nav rail. */
export function QuotaRings() {
  const permitted = () => !capabilities.multiUser || isSuperadmin(capabilities.user?.role);
  const [quota, setQuota] = createSignal<ModelQuota>();
  const [open, setOpen] = createSignal<{ key: string; pinned: boolean }>();
  const [top, setTop] = createSignal(0);
  const buttons = new Map<string, HTMLButtonElement>();
  let card: HTMLDivElement | undefined;
  let link: HTMLAnchorElement | undefined;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;

  const rings = () => {
    const data = quota();
    // Turned off in Settings → General: no rings, even for readings already captured.
    return data?.pollingEnabled ? quotaRings(data.logins, data.generatedAt, data.display ?? "used") : [];
  };
  const ringFor = (key: string) => rings().find((ring) => ring.key === key);
  // Keyed by string so a refresh updates rings in place and keeps keyboard focus on a ring.
  const keys = createMemo(() => rings().map((ring) => ring.key), [], { equals: (a, b) => a.length === b.length && a.every((k, i) => k === b[i]) });
  const openRing = () => (open() ? ringFor(open()!.key) : undefined);

  createEffect(() => {
    const saved = modelQuotaSavedSetting();
    if (!permitted()) { setQuota(undefined); return; }
    // A just-saved "off" hides the rings now, without waiting for the refetch below.
    if (saved.pollingEnabled === false) setQuota((data) => (data ? { ...data, pollingEnabled: false } : data));
    // A just-saved used/left choice flips the rings now, too.
    if (saved.display) setQuota((data) => (data ? { ...data, display: saved.display } : data));
    let controller: AbortController | undefined;
    let disposed = false;
    const refresh = async () => {
      if (controller || document.visibilityState === "hidden") return;
      const request = new AbortController();
      controller = request;
      const deadline = setTimeout(() => request.abort(), REQUEST_TIMEOUT_MS);
      try {
        const next = await fetchModelQuota(request.signal);
        if (!disposed) setQuota(next);
      } catch (error) {
        // Keep the last good reading on a transient failure; a 403 means permission is gone.
        if (!disposed && error instanceof QuotaForbiddenError) setQuota(undefined);
      } finally {
        clearTimeout(deadline);
        if (controller === request) controller = undefined;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    const onVisible = () => void refresh();
    document.addEventListener("visibilitychange", onVisible);
    onCleanup(() => {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      controller?.abort();
    });
  });

  const close = () => { clearTimeout(hoverTimer); setOpen(undefined); };
  const show = (key: string, pinned: boolean) => setOpen({ key, pinned });
  onCleanup(() => clearTimeout(hoverTimer));

  // Align the card with the ring's bottom unless the card would extend past the rail.
  createEffect(() => {
    const current = open();
    if (!current || !card) return;
    const button = buttons.get(current.key);
    const rail = button?.closest(".nav-rail");
    if (!button || !rail) return;
    const buttonBounds = button.getBoundingClientRect();
    const railBounds = rail.getBoundingClientRect();
    const height = card.offsetHeight;
    const alignedTop = buttonBounds.bottom - railBounds.top - height;
    setTop(Math.max(8, Math.min(railBounds.height - height - 8, alignedTop)));
  });
  createEffect(() => { if (open()?.pinned) queueMicrotask(() => link?.focus({ preventScroll: true })); });

  createEffect(() => {
    if (!open()) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const key = open()?.key;
      if (key) buttons.get(key)?.focus();
      close();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!open()?.pinned || !(target instanceof Node)) return;
      if (card?.contains(target) || [...buttons.values()].some((button) => button.contains(target))) return;
      close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointerDown);
    onCleanup(() => { document.removeEventListener("keydown", onKey); document.removeEventListener("pointerdown", onPointerDown); });
  });
  // A ring that disappears from the data must not leave its card behind.
  createEffect(() => { if (open() && !openRing()) close(); });

  return (
    <Show when={permitted() && rings().length > 0}>
      <div class="quota-rings" role="group" aria-label="Usage limits">
        <For each={keys()}>{(key) => (
          <RingButton ring={ringFor(key)!} pinned={open()?.key === key && open()!.pinned}
            onRef={(el) => buttons.set(key, el)}
            onPointerEnter={(event) => {
              if (event.pointerType === "touch" || open()?.pinned) return;
              clearTimeout(hoverTimer);
              hoverTimer = setTimeout(() => show(key, false), open() ? 0 : HOVER_DELAY_MS);
            }}
            onPointerLeave={(event) => {
              clearTimeout(hoverTimer);
              // Moving to a neighbouring ring keeps the card open so the next one shows at once.
              const next = event.relatedTarget;
              if (open()?.pinned || (next instanceof Element && next.closest(".quota-ring"))) return;
              hoverTimer = setTimeout(close, LEAVE_GRACE_MS);
            }}
            onFocus={(event) => { if (!open()?.pinned && event.currentTarget.matches(":focus-visible")) show(key, false); }}
            onBlur={(event) => { if (!open()?.pinned && !card?.contains(event.relatedTarget as Node | null)) close(); }}
            onClick={() => {
              clearTimeout(hoverTimer);
              if (open()?.pinned && open()?.key === key) close(); else show(key, true);
            }} />
        )}</For>
      </div>
      <Show when={openRing()}>{(ring) => (
        <Card ring={ring()} pinned={open()!.pinned} top={top()}
          onPointerEnter={() => clearTimeout(hoverTimer)}
          onPointerLeave={() => { clearTimeout(hoverTimer); if (!open()?.pinned) hoverTimer = setTimeout(close, LEAVE_GRACE_MS); }} ref={(el) => { card = el; }} linkRef={(el) => { link = el; }} />
      )}</Show>
    </Show>
  );
}
