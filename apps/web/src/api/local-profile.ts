import { createEffect, createSignal } from "solid-js";
import type { LocalProfile } from "@yoplai/shared/local-profile";
import { capabilities, capabilitiesFailed, capabilitiesReady } from "../lib/capabilities";
import { API_BASE, apiFetch } from "./core";

const [profile, setProfile] = createSignal<LocalProfile>();
const [profileLoadFailed, setProfileLoadFailed] = createSignal(false);
let reading: Promise<void> | undefined;
let writing = Promise.resolve();

async function requestProfile(suffix = "", init?: RequestInit): Promise<LocalProfile> {
  const response = await apiFetch(`${API_BASE}/me/profile${suffix}`, { signal: AbortSignal.timeout(15_000), ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined) as { error?: string } | undefined;
    throw new Error(body?.error || "Could not save your profile. Try again.");
  }
  return response.json();
}

function loadLocalProfile() {
  setProfileLoadFailed(false);
  reading ??= requestProfile().then((data) => {
    if (!profile()) setProfile(data);
  }).catch(() => {
    if (!profile()) setProfileLoadFailed(true);
  }).finally(() => { reading = undefined; });
  return reading;
}

export function useLocalProfile() {
  createEffect(() => {
    if (capabilitiesReady() && !capabilitiesFailed() && !capabilities.multiUser && !profile()) {
      void loadLocalProfile();
    }
  });
  return profile;
}

function mutateProfile(suffix: string, init: RequestInit) {
  // A slow response from another field or the photo must not overwrite a newer profile.
  const next = writing.then(() => requestProfile(suffix, init)).then(setProfile);
  writing = next.then(() => undefined, () => undefined);
  return next;
}

export function saveLocalProfile(change: { name?: string; email?: string }) {
  return mutateProfile("", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
}

export function saveLocalPhoto(file?: File) {
  return file
    ? mutateProfile("/photo", { method: "PUT", headers: { "Content-Type": file.type }, body: file })
    : mutateProfile("/photo", { method: "DELETE" });
}

export { loadLocalProfile, profileLoadFailed };

export function resetLocalProfileForTests() {
  setProfile(undefined);
  setProfileLoadFailed(false);
  reading = undefined;
  writing = Promise.resolve();
}
