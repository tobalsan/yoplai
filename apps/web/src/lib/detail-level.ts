import { createSignal } from "solid-js";
import { capabilities } from "./capabilities";
import { isSuperadmin } from "./roles";

type DetailLevel = "simple" | "full";
const storageKey = "yoplai:detail-level";

function parseDetailLevel(value: string | null): DetailLevel {
  return value === "full" ? "full" : "simple";
}

function readDetailLevel(): DetailLevel {
  try { return parseDetailLevel(window.localStorage.getItem(storageKey)); }
  catch { return "simple"; }
}

const [storedLevel, setStoredLevel] = createSignal(readDetailLevel());

export function canUseFullView(): boolean {
  return !capabilities.multiUser || isSuperadmin(capabilities.user?.role);
}

export function detailLevel(): DetailLevel {
  return storedLevel() === "full" && canUseFullView() ? "full" : "simple";
}

export function setDetailLevel(level: DetailLevel) {
  setStoredLevel(level);
  try { window.localStorage.setItem(storageKey, level); } catch { /* The current tab keeps the choice. */ }
}

function onStorage(event: StorageEvent) {
  if (event.key !== storageKey && event.key !== null) return;
  if (event.storageArea && event.storageArea !== window.localStorage) return;
  // Another tab may have written a newer choice while this event was queued.
  setStoredLevel(readDetailLevel());
}

if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
import.meta.hot?.dispose(() => window.removeEventListener("storage", onStorage));
