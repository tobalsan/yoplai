import { batch, createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import {
  fetchDeviceLinks, fetchDeviceSettings, fetchFullBackground, saveDeviceSettings, saveFullBackground,
  type DeviceLink, type DeviceMode, type DeviceSettings,
} from "../../api/device";

const saveMessage = (error: unknown) => error instanceof Error ? error.message : "The settings did not save.";

export function createDeviceAccess(options: {
  agentId: () => string;
  gateway: () => string | undefined;
  chat: () => string;
  draft: () => boolean;
  refreshKey: () => number;
}) {
  const [settings, setSettings] = createSignal<DeviceSettings>();
  const [link, setLink] = createSignal<DeviceLink | null>();
  const [readFailed, setReadFailed] = createSignal(false);
  const [writeError, setWriteError] = createSignal<string>();
  const [staleFolder, setStaleFolder] = createSignal<string>();
  const [editingFolder, setEditingFolder] = createSignal(false);
  const [fullBackground, setBackground] = createSignal<boolean>();
  const [jobsError, setJobsError] = createSignal<string>();
  const [jobsSaving, setJobsSaving] = createSignal(false);
  let request = 0;
  let latestWrite = 0;
  let generation = 0;
  let jobsRequest = 0;

  const apply = (value: DeviceSettings) => batch(() => {
    const previous = settings();
    if (previous?.mode !== value.mode || previous?.workspaceFolder !== value.workspaceFolder) setEditingFolder(false);
    if (value.mode !== "ask" || value.workspaceFolder !== staleFolder()) setStaleFolder(undefined);
    setSettings(value);
    setReadFailed(false);
  });

  const readJobs = () => {
    if (jobsSaving()) return;
    const id = ++jobsRequest;
    void fetchFullBackground(options.agentId()).then(
      (value) => { if (id === jobsRequest) setBackground(value); },
      () => { if (id === jobsRequest) setBackground(undefined); },
    );
  };

  const read = () => {
    const gateway = options.gateway();
    if (!gateway) return;
    const id = ++request;
    const current = () => id === request;
    void fetchDeviceLinks().then(
      (links) => { if (current()) setLink(links.find((item) => item.name === gateway) ?? null); },
      () => { if (current()) setLink(null); },
    );
    void fetchDeviceSettings(options.agentId(), options.chat()).then(
      (value) => { if (current()) apply(value); },
      () => { if (current()) batch(() => { setSettings(undefined); setReadFailed(true); }); },
    );
    readJobs();
  };

  createEffect(on([options.agentId, options.gateway], () => {
    jobsRequest++;
    batch(() => {
      setBackground(undefined);
      setJobsError(undefined);
      setJobsSaving(false);
      setLink(undefined);
    });
  }));
  createEffect(on([options.agentId, options.gateway, options.chat, options.draft], () => {
    request++;
    generation++;
    batch(() => {
      setSettings(undefined);
      setReadFailed(false);
      setWriteError(undefined);
      setStaleFolder(undefined);
      setEditingFolder(false);
    });
    read();
  }));
  createEffect(on(options.refreshKey, read, { defer: true }));
  onMount(() => {
    const onVisible = () => { if (document.visibilityState === "visible") read(); };
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", onVisible);
    onCleanup(() => {
      request++;
      generation++;
      jobsRequest++;
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", onVisible);
    });
  });

  const change = async (body: { workspaceFolder?: string | null; full?: boolean }, choosingSavedFolder = false) => {
    if (options.draft() || !options.gateway() || !settings()) return;
    const id = ++request;
    latestWrite = id;
    const scope = generation;
    // Refreshes can supersede a permission snapshot, while the latest write still owns its feedback.
    const latest = () => id === latestWrite && scope === generation;
    setWriteError(undefined);
    try {
      const value = await saveDeviceSettings(options.agentId(), options.chat(), body);
      if (latest()) batch(() => {
        setEditingFolder(false);
        setStaleFolder(choosingSavedFolder && value.mode === "ask" ? value.workspaceFolder ?? undefined : undefined);
        if (id === request) apply(value);
      });
    } catch (error) {
      if (latest()) batch(() => {
        setEditingFolder(false);
        setStaleFolder(undefined);
        setWriteError(saveMessage(error));
      });
    }
    // A read begun during a PUT may have captured the state before that PUT.
    if (scope === generation) read();
  };

  const correctingFolder = () => !!staleFolder() && settings()?.mode === "ask" && settings()?.workspaceFolder === staleFolder();
  const selectedMode = () => settings() && (editingFolder() || correctingFolder() ? "workspace" : settings()?.mode);
  const choose = (mode: DeviceMode) => {
    const value = settings();
    if (!value || options.draft()) return;
    if (mode === "workspace") {
      if (selectedMode() === "workspace") return;
      if (value.workspaceFolder) return change({ full: false }, true);
      setWriteError(undefined);
      setEditingFolder(true);
      return;
    }
    return change(mode === "full" ? { full: true } : { workspaceFolder: null, full: false });
  };

  const setFolder = (path: string) => {
    const trimmed = path.trim();
    if (trimmed && selectedMode() === "workspace") return change({ workspaceFolder: trimmed, full: false });
  };

  const setFullBackground = async (value: boolean) => {
    if (!options.gateway() || fullBackground() === undefined || jobsSaving()) return;
    const id = ++jobsRequest;
    setJobsSaving(true);
    setJobsError(undefined);
    try {
      const confirmed = await saveFullBackground(options.agentId(), value);
      if (id === jobsRequest) setBackground(confirmed);
    } catch (error) {
      if (id === jobsRequest) setJobsError(saveMessage(error));
    } finally {
      if (id === jobsRequest) {
        setJobsSaving(false);
        readJobs();
      }
    }
  };

  return {
    settings, link, readFailed, selectedMode, fullBackground, jobsError, jobsSaving,
    saveError: () => writeError() ?? (correctingFolder() ? "This folder no longer exists. Choose another one." : undefined),
    read, choose, setFolder, setFullBackground,
    scope: () => generation,
    removeFolder: () => change({ workspaceFolder: null }),
  };
}
