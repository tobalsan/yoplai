import { encodeRibbonAvatar, ribbonColors, ribbonMoods, ribbonShapes, type RibbonAvatar } from "@mage/shared/ribbon-avatar";
import { createSignal } from "solid-js";
import ribbon from "./ribbon-art/ribbon.svg?raw";
import pebble from "./ribbon-art/pebble.svg?raw";

export const shapeNames = { petal: "Ribbon", round: "Pebble", kite: "Glider", wave: "Wave" } as const;
export const moodNames = { calm: "Calm", happy: "Happy", curious: "Curious", focused: "Focused" } as const;
export const palettes = {
  periwinkle: ["Periwinkle", "999ff1", "686cc7", "42388f", "d7ecff", "b1ade2"],
  mint: ["Mint", "70d6b7", "299580", "145564", "cefff2", "a1cfc7"],
  blue: ["Lagoon", "76c7ff", "317dcc", "203c82", "d0f7ff", "a1c4e3"],
  rose: ["Rose", "ff9cb5", "cd537d", "722951", "ffe0e8", "e4adca"],
  sand: ["Apricot", "ffb573", "da7335", "89364a", "fff0c4", "e7b997"],
  lime: ["Lime", "bddb65", "72a440", "285345", "f3ffd5", "c3d6aa"],
  plum: ["Orchid", "ca9ef7", "975ace", "552e84", "f5ddff", "caace3"],
  coral: ["Coral", "ff917f", "e34c45", "992645", "ffded0", "efa899"],
  ink: ["Ink", "798499", "343d55", "101526", "c3d1ea", "a3aec5"],
} as const;

export type RibbonState = "idle" | "working" | "asleep";

const variants = ribbonShapes.flatMap((shape) => ribbonMoods.flatMap((mood) => ribbonColors.map((color) => ({ shape, mood, color }))));

function agentHash(agentId: string) {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(agentId)) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash >>> 0;
}

export function defaultRibbonAvatar(agentId: string): RibbonAvatar {
  return variants[agentHash(agentId) % variants.length];
}

export function surpriseRibbonAvatar(current: RibbonAvatar): RibbonAvatar {
  const key = encodeRibbonAvatar(current);
  const choices = variants.filter((choice) => encodeRibbonAvatar(choice) !== key);
  return choices[Math.floor(Math.random() * choices.length)];
}

function shapePath(path: string, shape: "kite" | "wave") {
  return path.replace(/(\d+) (\d+)/g, (_, a: string, b: string) => {
    let x = Number(a);
    let y = Number(b);
    const left = Math.max(0, 1 - x / 205);
    const tail = Math.max(0, y - 201);
    if (shape === "kite") {
      y += left * (128 - y) * 1.13 - tail * .75;
      x -= left * 29;
    } else {
      y += left * 134 - tail * .36;
      x -= tail * 1.35;
    }
    return `${Math.round(x)} ${Math.round(y)}`;
  });
}

export function drawRibbonAvatar(choice: RibbonAvatar, options: { state?: RibbonState; still?: boolean; tile?: boolean } = {}): string {
  const { shape, mood, color } = choice;
  const { state = "idle", still, tile } = options;
  let svg = (shape === "round" ? pebble : ribbon).trim();
  svg = svg.slice(svg.indexOf("<svg")).replace("rotate(-7 312 127)", shape === "round" ? "translate(-49 5) rotate(-2 312 127)" : "translate(-24 1) rotate(-5 312 127)");
  if (shape !== "round") {
    svg = svg.replace('<g id="ag-turn">', '<g transform="rotate(4 240 155)"><g id="ag-turn">').replace("</svg>", "</g></svg>");
  }
  if (shape === "kite" || shape === "wave") {
    svg = svg.replace(/<path fill="url.*shade.*>/g, "").replace(/"M\d+ \d+ C[^"]+Z"/g, (path) => shapePath(path, shape));
  }
  svg = svg.replace(/<style>@media\(max-width:64px\)[\s\S]*?<\/style>/, "");
  if (!tile) svg = svg.replace('width="460" height="340" viewBox="15 2 420 311"', 'width="400" height="400" viewBox="25 -44 400 400"');
  if (still) svg = svg.replace(/<style>@media\(prefers-reduced-motion[\s\S]*?<\/style>/, "");
  const tones = palettes[color];
  palettes.periwinkle.slice(1).forEach((value, index) => { svg = svg.replaceAll(`#${value}`, `#${tones[index + 1]}`); });

  let style = `svg{width:100%;height:100%;display:block}
    @media(prefers-reduced-motion:no-preference){#look{translate:var(--x,0px) var(--y,0px);transition:translate .22s ease-out}}`;
  if (mood === "happy" || state === "asleep") {
    const eyes = state === "asleep" ? "M-12 0 Q0 13 12 0" : "M-12 3 Q0 -17 12 3";
    svg = svg.replace(/<rect x="-10"[^>]+\/><circle[^>]+\/>/g, `<path stroke="#262640" stroke-width="8" stroke-linecap="round" fill="none" d="${eyes}"/>`);
  }
  if (mood === "happy") style += '#smile{animation:none;d:path("M290 153 Q311 185 334 151 Q311 163 290 153Z");fill:#31304f}#brows{translate:0 6px}';
  if (mood === "curious") style += '#arch{translate:0 -9px}.side0{scale:1.22}.side1{scale:.86}#smile{animation:none;d:path("M305 158 Q316 150 318 161 Q316 172 305 165Z");fill:#31304f}';
  if (mood === "focused") style += '#brows{translate:0 7px}#arch{animation:none;d:path("M257 87 Q268 90 284 94")}#brows path+path{d:path("M338 94 Q352 91 362 86")}.eye{scale:1 .74}#smile{animation:none;d:path("M300 158 Q312 161 324 158")}';
  if (state === "asleep") style += '#look *,#look,#ag-turn{animation:none!important}#ag-float,#ag-shadow-shape{animation-duration:8s}#brows{display:none}#smile{d:path("M303 158 Q311 164 322 158");fill:none}';
  if (state === "working" && !still) style += '@media(prefers-reduced-motion:no-preference){.eye{animation:scan 1.65s infinite}#ag-turn>path{animation-duration:8s}@keyframes scan{0%,100%{transform:translate(-9px,5px)}86%{transform:translate(8px,5px)}}}';
  if (!tile) style += '@media(max-width:32px){#brows,#smile,#ag-shadow-shape,circle{display:none}.blink .eye{scale:1.45 1.25}}';
  return svg.replace("</svg>", `<style>${style}</style></svg>`);
}

const motionPreference = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
const [reduceMotion, setReduceMotion] = createSignal(motionPreference?.matches ?? false);
const updateMotion = (event: MediaQueryListEvent) => setReduceMotion(event.matches);
motionPreference?.addEventListener("change", updateMotion);
import.meta.hot?.dispose(() => motionPreference?.removeEventListener("change", updateMotion));

const imageCache = new Map<string, string>();
export function ribbonAvatarUrl(choice: RibbonAvatar, options: Parameters<typeof drawRibbonAvatar>[1] & { agentId?: string } = {}): string {
  const still = options.still || reduceMotion();
  const timing = !still && options.agentId ? agentHash(options.agentId) % 1300 : 0;
  const key = `${timing}:${encodeRibbonAvatar(choice)}:${options.state ?? "idle"}:${still}:${!!options.tile}`;
  let url = imageCache.get(key);
  if (!url) {
    let svg = drawRibbonAvatar(choice, { ...options, still });
    if (timing) {
      // Shift the whole animation together so the eyes, folds and shadow stay aligned.
      const pace = 1 + ((timing % 13) - 6) / 100;
      svg = svg.replace(/(animation:[\w-]+ )([\d.]+)s ([\w-]+)(?: (-?[\d.]+)s)? infinite/g,
        (_, name, duration, easing, delay = 0) =>
          `${name}${Math.round(duration * pace * 1000)}ms ${easing} ${delay * 1000 - timing * 10}ms infinite`);
    }
    url = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    imageCache.set(key, url);
  }
  return url;
}
