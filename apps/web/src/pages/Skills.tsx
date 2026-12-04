import { For, Show, createEffect, createMemo, createResource, createSignal, on, onCleanup, onMount } from "solid-js";
import { A, useLocation, useNavigate, useParams } from "@solidjs/router";
import { isPiSdk } from "@yoplai/shared/types";
import { fetchSkills, fetchSkill, uploadSkill, fetchSkillRecipients, saveSkillShares, deleteSkill, skillPath, skillsPath, skillsCategory, SkillRequestError, type SkillRow, type SkillShare } from "../api/skills";
import type { GatewayName } from "../api/gateway";
import { missingGatewayText, useGatewayChoice } from "../lib/gateway-choice";
import { useRequester } from "../lib/requester";
import { showToast } from "../lib/toast";
import { Button } from "../components/ui/Button";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { DashboardAccessDialog } from "../components/DashboardAccessDialog";
import { SkillImportDialog } from "../components/SkillImportDialog";
import { SkillVersionsDialog } from "../components/SkillVersionsDialog";
import { renderMarkdown } from "../lib/markdown";
import { fetchMainAgentOptions } from "../api/main-agent";
import { fetchAgents } from "../api/agents";
import { startNewChat } from "../api/chat";
import type { Agent } from "../api/types";
import { Modal } from "../components/ui/Modal";
import { findSkillAgent, groupAgentSkills, useSkillsSidebarState, type SkillAddAction } from "../lib/skills-sidebar";
import { SkillAgentAvatar } from "../components/SkillAgentAvatar";
import { createSkillAddMenu } from "../components/SkillAddMenu";
import { useSectionGateways } from "../lib/section-gateway";

// Show YAML front matter as a code block, not as Markdown headings.
const skillMarkdown = (text: string) => text.replace(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/, (_match, yaml: string) => "```yaml\n" + yaml + "\n```\n\n");

const CREATE_SKILL_PROMPT = "Help me create a skill. Let's start with you interviewing me to understand what the skill should do.";

/**
 * Skills of the local gateway, or of one linked gateway that the page names in `?gateway=`. A skill ID is opaque and
 * belongs to its gateway. The view below mounts again for each gateway and skill, so every dialog, draft, and attempt
 * belongs to one visit. A gateway that is not configured makes no call and never means Local.
 */
export function Skills() {
  const params = useParams<{ id?: string }>();
  const choice = useGatewayChoice();
  const sidebar = useSkillsSidebarState();
  const gateways = useSectionGateways();
  createEffect(() => gateways.remember("skills", choice.chosen()));
  createEffect(() => sidebar.publishGatewayNames(choice.names()));
  // The router keeps %3A etc. encoded, so the page decodes the ID once. A malformed escape makes no request at all.
  const decoded = createMemo<{ id?: string; malformed?: true }>(() => {
    if (!params.id) return {};
    try { return { id: decodeURIComponent(params.id) }; } catch { return { malformed: true }; }
  });
  const skillId = () => decoded().id;
  const visitKey = createMemo(() => (choice.ready() && !decoded().malformed ? JSON.stringify([choice.gateway() ?? null, skillId() ?? null]) : undefined));
  const missing = () => { const selection = choice.selection(); return selection.state === "missing" ? selection : undefined; };
  const location = useLocation();
  let page!: HTMLElement;
  createEffect(on(() => location.search, () => {
    const scroller = page.closest<HTMLElement>(".left-nav-main") ?? page;
    scroller.scrollTop = 0;
  }, { defer: true }));
  return <main ref={page} class="skills-page" classList={{ "skills-page--list": !params.id }}><div class="skills-shell">
    <Show when={missing()}>{(selection) => <p class="skills-notice skills-notice--error" role="alert">
      {missingGatewayText(selection())}
      <Show when={selection().reason === "failed"}>{" "}<button class="skills-link-button" onClick={choice.retry}>Retry</button></Show>
    </p>}</Show>
    <Show when={decoded().malformed}><p class="skills-notice skills-notice--error" role="alert">The skill address is not valid.</p></Show>
    <Show when={choice.selection().state === "loading"}><p class="skills-notice" role="status">Loading linked gateways…</p></Show>
    <Show when={visitKey()} keyed>{(_visit) => <SkillsView gateway={choice.gateway()} id={skillId() || undefined} />}</Show>
  </div><style>{SKILLS_STYLES}</style></main>;
}

function SkillsView(props: { gateway?: GatewayName; id?: string }) {
  // One view is one visit: the gateway and the skill are fixed for its life. The requester of that gateway decides
  // what the page offers, and the gateway itself decides what it allows.
  const gateway = props.gateway;
  const skillId = props.id;
  const requester = useRequester(() => gateway);
  const multiUser = () => requester().multiUser;
  let disposed = false;
  onCleanup(() => { disposed = true; });
  const params = { id: skillId };
  const navigate = useNavigate();
  const location = useLocation();
  const sidebar = useSkillsSidebarState();
  const category = createMemo(() => skillsCategory(new URLSearchParams(location.search)));
  const view = () => category().view;
  const agentId = () => { const selected = category(); return selected.view === "agents" ? selected.agent : undefined; };
  const selectedAgent = () => findSkillAgent(agentGroups(), agentId(), gateway);
  const agentName = () => selectedAgent()?.name ?? agentId();
  const title = () => agentName() ? `${agentName()}’s skills` : view() === "shared" ? "Shared with me" : view() === "agents" ? "Agent skills" : "Your skills";
  const description = () => view() === "shared"
    ? "Skills other people shared with you. Turn one on for an agent in that agent’s chat settings."
    : view() === "agents"
      ? agentName() ? `Skills installed in ${agentName()}’s workspace. Only ${agentName()} uses them.` : "Skills that live in an agent’s own workspace. Pick an agent in the sidebar to see only theirs."
      : "Turn your skills on for an agent in the settings of that agent’s chat.";
  const [skills, { refetch: refetchList }] = createResource(() => !params.id, () => fetchSkills(gateway));
  const [detail, { refetch: refetchDetail }] = createResource(() => params.id, (id) => fetchSkill(id, gateway));
  // `.latest` keeps background refetches from suspending the route and blanking the page.
  const listData = () => skills.error ? undefined : skills.latest;
  const detailData = () => detail.error ? undefined : detail.latest;
  const agentGroups = createMemo(() => groupAgentSkills(listData()?.agent ?? []));
  const [agents] = createResource(
    () => agentGroups().length > 0 || detailData()?.kind === "agent",
    () => fetchAgents().catch(() => undefined),
  );
  createEffect(() => {
    const groups = listData();
    if (groups) sidebar.publishList(gateway, groups);
  });
  createEffect(() => {
    const skill = detailData();
    if (skill) sidebar.publishDetail(gateway, skill);
  });
  createEffect(() => {
    const directory = agents.latest;
    if (directory) sidebar.publishAgents(directory);
  });
  if (skillId) onCleanup(() => sidebar.clearDetail(gateway, skillId));
  const refetch = () => Promise.all([refetchList(), refetchDetail()]);
  // A read that failed because the peer has no alias gets the upgrade message. Other read failures keep the generic text.
  const readFailure = () => {
    const failure = detail.error ?? skills.error;
    return failure instanceof SkillRequestError && failure.code === "remote_skill_route_unsupported" ? failure.message : undefined;
  };
  // After an uncertain write the remote may hold the change although the answer failed. Every control stays off until a
  // read of the same gateway works, so no later write starts from an old list.
  const [unknown, setUnknown] = createSignal(false);
  const settle = async () => {
    try { await refetch(); } catch { /* The error state of the resources tells the result. */ }
    if (!disposed) setUnknown(Boolean(skills.error || detail.error));
  };
  // Reads the shares of one skill from its own gateway. The share dialog uses it to recover after a failed save.
  const reloadShares = async (id: string): Promise<SkillShare[]> => {
    const list = await fetchSkills(gateway);
    const row = [...list.mine, ...list.sharedWithMe].find((item) => item.id === id);
    if (!row) throw new Error("The skill is not in the list.");
    if (!disposed) void refetch().catch(() => undefined);
    return row.shares ?? [];
  };
  const retry = async () => {
    if (busy()) return;
    setBusy("read");
    await settle();
    if (!disposed) setBusy(undefined);
  };
  onMount(() => {
    let refreshing = false;
    const refresh = () => {
      if (refreshing || disposed || unknown()) return;
      refreshing = true;
      void refetch().catch(() => undefined).finally(() => { refreshing = false; });
    };
    const timer = window.setInterval(refresh, 4_000);
    window.addEventListener("focus", refresh);
    onCleanup(() => { window.clearInterval(timer); window.removeEventListener("focus", refresh); });
  });
  const [search, setSearch] = createSignal("");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal<string>();
  const [openActions, setOpenActions] = createSignal<string>();
  const [replacement, setReplacement] = createSignal<{ id: string; files: File[]; folder: boolean }>();
  const [replaceTarget, setReplaceTarget] = createSignal<string>();
  const [choosingReplacement, setChoosingReplacement] = createSignal<SkillRow>();
  const [managing, setManaging] = createSignal<SkillRow>();
  const [importing, setImporting] = createSignal(false);
  const [versions, setVersions] = createSignal<SkillRow>();
  const [deleting, setDeleting] = createSignal<SkillRow>();
  const [createAgents, setCreateAgents] = createSignal<Agent[]>();
  let zipInput: HTMLInputElement | undefined;
  onMount(() => {
    const closeMenus = (event: Event) => {
      const target = event.target as Element;
      if (openActions() && !target.closest?.(".skill-actions")) setOpenActions(undefined);
    };
    document.addEventListener("pointerdown", closeMenus);
    onCleanup(() => document.removeEventListener("pointerdown", closeMenus));
  });
  let folderInput: HTMLInputElement | undefined;
  const rows = (items: SkillRow[] | undefined) => (items ?? []).filter((row) => `${row.name} ${row.description} ${row.ownerName ?? ""} ${row.agentName ?? ""}`.toLowerCase().includes(search().toLowerCase()));
  const upload = async (files: File[], folder: boolean, id?: string) => {
    if (!files.length || busy() || unknown()) return;
    setBusy("upload"); setError("");
    let failed = false;
    try {
      const skill = await uploadSkill(files, folder, id, gateway);
      if (disposed) return;
      setReplacement(undefined);
      showToast(id ? `Skill "${skill.name}" replaced.` : `Skill "${skill.name}" added.`, "success");
      await refetch();
    } catch (cause) {
      if (disposed) return;
      if (cause instanceof SkillRequestError && cause.code === "skill_exists" && cause.skillId) { setReplacement({ id: cause.skillId, files, folder }); setBusy(undefined); return; }
      failed = true;
      const message = cause instanceof Error ? cause.message : "Unable to upload skill.";
      showToast(`Upload failed: ${message}`, "error");
      if (replacement()) setError(message);
    }
    // An aborted or failed upload may still have changed the remote, so the list is read again first.
    if (failed && !disposed) await settle();
    if (!disposed) setBusy(undefined);
  };
  const selected = (event: Event, folder: boolean) => {
    const input = event.currentTarget as HTMLInputElement;
    void upload(Array.from(input.files ?? []), folder, replaceTarget());
    input.value = ""; setReplaceTarget(undefined);
  };
  const createChat = (agentId: string) => {
    startNewChat(agentId);
    navigate(`/chat/${encodeURIComponent(agentId)}`, { state: { draftMessage: CREATE_SKILL_PROMPT } });
  };
  const createSkill = async () => {
    // The chat shortcut starts a local agent. It never applies to a linked gateway.
    if (gateway !== undefined || busy() || unknown()) return;
    setBusy("create"); setError("");
    try {
      const options = await fetchMainAgentOptions();
      if (disposed) return;
      const agents = options.agents.filter((agent) => isPiSdk(agent.sdk));
      if (options.preference.accessible && agents.some((agent) => agent.id === options.preference.mainAgentId)) createChat(options.preference.mainAgentId!);
      else setCreateAgents(agents);
    } catch (cause) { if (!disposed) setError(cause instanceof Error ? cause.message : "Unable to load agents."); }
    finally { if (!disposed) setBusy(undefined); }
  };
  const uploadItems = [
    { label: "Upload zip", icon: "fa-regular fa-file-zipper", run: () => { setReplaceTarget(undefined); zipInput?.click(); } },
    { label: "Upload folder", icon: "fa-regular fa-folder-open", run: () => { setReplaceTarget(undefined); folderInput?.click(); } },
  ];
  const importItem = { label: "Import from Claude or ChatGPT", icon: "fa-solid fa-arrow-right-to-bracket", run: () => setImporting(true) };
  const addItems = gateway === undefined
    ? [...uploadItems, { label: "Create skill", icon: "fa-regular fa-comments", run: () => void createSkill() }, importItem]
    : [...uploadItems, importItem];
  const addAction = (): SkillAddAction | undefined => skillId ? undefined : {
    items: addItems,
    disabled: !!busy() || unknown() || !listData(),
    busy: busy() === "upload" || busy() === "create",
  };
  sidebar.publishVisit(() => ({ gateway, multiUser: multiUser(), add: addAction() }));
  const addMenu = createSkillAddMenu(addAction);
  const owner = (row: SkillRow) => row.kind === "builtin" ? "Built-in" : row.kind === "default" ? "Default" : row.kind === "agent" ? `${row.agentName} workspace` : row.canManage ? "" : row.ownerName;
  const skillRow = (row: SkillRow, byAgent: boolean) => <li class="skill-row">
    <div class="skill-copy"><Show when={!params.id}><A href={skillPath(row.id, gateway)}>{row.name}</A></Show><p title={row.description}>{row.description}</p><Show when={!byAgent}><div class="skill-meta"><Show when={owner(row)}><span>{owner(row)}</span></Show><Show when={row.canManage && row.shares?.length}><span class="skill-pill">Shared</span></Show><Show when={row.mode === "read" && row.kind === "user"}><span>Can view</span></Show><Show when={row.mode === "write" && !row.canManage}><span>Can edit</span></Show><Show when={row.disabledByAdmin}><span class="skill-pill skill-pill--warn">Disabled by admin</span></Show></div></Show></div>
    <Show when={row.kind !== "agent" && row.locked}><span class="skill-locked" aria-label="Always on"><i class="fa-solid fa-lock" aria-hidden="true" /> Always on</span></Show>
    <Show when={row.kind === "user" && (row.canWrite || row.canManage)}><details class="skill-actions" open={openActions() === row.id} onClick={(event) => { if ((event.target as HTMLElement).closest("button")) setOpenActions(undefined); }}><summary role="button" aria-label={`Actions for ${row.name}`} aria-expanded={openActions() === row.id} onClick={(event) => { event.preventDefault(); setOpenActions(openActions() === row.id ? undefined : row.id); }}><i class="fa-solid fa-ellipsis" aria-hidden="true" /></summary><div class="skill-action-menu">
    <Show when={row.canManage && multiUser()}><button aria-label={`Share ${row.name}`} disabled={unknown()} onClick={() => setManaging(row)}><i class="fa-solid fa-user-plus" aria-hidden="true" />Share</button></Show>
    <Show when={row.canWrite && row.kind === "user"}><button aria-label={`Update ${row.name}`} disabled={unknown()} onClick={() => setChoosingReplacement(row)}><i class="fa-solid fa-arrow-up-from-bracket" aria-hidden="true" />Update</button></Show>
    <Show when={row.canWrite && row.kind === "user"}><button aria-label={`Versions of ${row.name}`} disabled={unknown()} onClick={() => setVersions(row)}><i class="fa-solid fa-clock-rotate-left" aria-hidden="true" />Versions</button></Show>
    <Show when={row.canManage}><button aria-label={`Delete ${row.name}`} disabled={unknown()} onClick={() => { setError(""); setDeleting(row); }}><i class="fa-regular fa-trash-can" aria-hidden="true" />Delete</button></Show>
    </div></details></Show>
  </li>;
  const skillList = (items: SkillRow[], byAgent = false) =>
    <ul class="skills-list"><For each={items}>{(row) => skillRow(row, byAgent)}</For></ul>;
  const emptyList = (message: string) => <p class="skills-empty">{search() ? `No skills match "${search()}".` : message}</p>;
  const categoryRows = createMemo(() => {
    const list = listData();
    if (view() === "yours") return rows(list?.mine);
    if (view() === "shared") return rows(list?.sharedWithMe);
    return rows(agentId() ? selectedAgent()?.rows : list?.agent);
  });
  const visibleAgentGroups = createMemo(() => groupAgentSkills(categoryRows()));
  const emptyCategory = () => {
    if (view() === "shared") return "No skills shared with you yet.";
    if (view() === "agents") return agentId() ? "No skills in this workspace." : "No agent workspace skills.";
    return "No skills yet. Use Add skill to upload, create or import one.";
  };
  const formatSize = (size: number) => size < 1024 ? `${size} bytes` : `${(size / 1024).toFixed(1)} KB`;
  return <>
    <Show when={params.id}><A class="skills-back" href={skillsPath(gateway)}><i class="fa-solid fa-arrow-left" aria-hidden="true" /> All skills</A></Show>
    <header class="skills-header"><div><h1>{params.id ? detailData()?.name ?? "Skill" : title()}</h1><Show when={!params.id}><p>{description()}</p></Show></div>
    <Show when={!params.id}>
    <div class="skills-add-control"><Button variant="primary" icon="fa-solid fa-plus" onClick={addMenu.toggle}
      disabled={addMenu.disabled()} aria-haspopup="menu" aria-busy={addMenu.busy()} aria-expanded={!!addMenu.anchor()}>Add skill</Button>
      {addMenu.menu()}
    </div></Show></header>
    <input ref={zipInput} aria-label="Skill zip file" type="file" accept=".zip" hidden onChange={(event) => selected(event, false)} />
    <input ref={(element) => { folderInput = element; element.setAttribute("webkitdirectory", ""); }} aria-label="Skill folder files" type="file" multiple hidden onChange={(event) => selected(event, true)} />
    <Show when={replacement()}>{(item) => <ConfirmDialog title="Replace existing skill" description="Replace the content of your skill? Sharing and enable settings will be kept, and the current content saved in version history." confirmLabel="Replace" error={error()} onCancel={() => setReplacement(undefined)} onConfirm={() => upload(item().files, item().folder, item().id)} />}</Show>
    <Show when={choosingReplacement()}>{(row) => <Modal title={`Update ${row().name}`} onClose={() => setChoosingReplacement(undefined)}><p class="skill-dialog-intro">Upload a new version with the same skill name. Sharing and enable settings stay the same, and the current content goes to version history.</p><div class="skill-dialog-choices"><Button icon="fa-regular fa-file-zipper" onClick={() => { setReplaceTarget(row().id); setChoosingReplacement(undefined); zipInput?.click(); }}>Update from zip</Button><Button icon="fa-regular fa-folder-open" onClick={() => { setReplaceTarget(row().id); setChoosingReplacement(undefined); folderInput?.click(); }}>Update from folder</Button></div></Modal>}</Show>
    <Show when={managing()}>{(row) => <DashboardAccessDialog dashboard={{ id: row().id, title: row().name, shares: row().shares }} gateway={gateway} loadRecipients={() => fetchSkillRecipients(gateway)} saveShares={(id, shares) => saveSkillShares(id, shares, gateway)} reload={() => reloadShares(row().id)} platformReadOnly note="People with access can turn this skill on for their own agents. Editors can change its content. Only you can share or delete it." onClose={() => setManaging(undefined)} onSaved={async () => { await refetch(); }} />}</Show>
    <Show when={importing()}><SkillImportDialog gateway={gateway} onClose={() => setImporting(false)} /></Show>
    <Show when={createAgents()}>{(agents) => <Modal title="Create skill: choose an agent" onClose={() => setCreateAgents(undefined)} footer={<Button onClick={() => setCreateAgents(undefined)}>Cancel</Button>}><p>Who do you want to create this skill with?</p><For each={agents()} fallback={<p>No agents with skill support are available. Ask your operator for an agent that supports skills, or upload or import a skill instead.</p>}>{(agent) => <Button onClick={() => createChat(agent.id)}>{agent.name}</Button>}</For></Modal>}</Show>
    <Show when={versions()}>{(row) => <SkillVersionsDialog skill={row()} gateway={gateway} onClose={() => setVersions(undefined)} onRestored={async () => { await refetch(); }} />}</Show>
    <Show when={deleting()}>{(row) => <ConfirmDialog title="Delete skill" description={`Delete ${row().name}, its saved versions and all shares? This cannot be undone.`} confirmLabel="Delete" danger error={error()} onCancel={() => setDeleting(undefined)} onConfirm={async () => {
      // The open confirmation obeys the unknown state of the page. After a failed delete and a failed read, no click repeats the delete.
      if (unknown()) { setError("The skill list could not be read after the error. Use Retry before you delete again."); return; }
      let failed = false;
      try { await deleteSkill(row().id, gateway); if (disposed) return; setDeleting(undefined); if (params.id) navigate(skillsPath(gateway)); else await refetch(); }
      catch (cause) { failed = true; if (!disposed) setError(cause instanceof Error ? cause.message : "Unable to delete skill."); }
      // The remote can delete before its answer fails. Read the same gateway before another write.
      if (failed && !disposed) await settle();
    }} />}</Show>
    <Show when={!params.id}><label class="skills-search"><i class="fa-solid fa-magnifying-glass" aria-hidden="true" /><input type="search" aria-label="Search skills" placeholder="Search skills" value={search()} onInput={(event) => setSearch(event.currentTarget.value)} /></label></Show>
    <Show when={skills.error || detail.error || error() || unknown()}><p class="skills-notice skills-notice--error" role="alert">{error() || readFailure() || "Unable to load skills."} <button class="skills-link-button" disabled={!!busy()} onClick={() => void retry()}>Retry</button></p></Show>
    <Show when={skills.state === "pending" || detail.state === "pending"}><p class="skills-notice" role="status">Loading skills…</p></Show>
    <Show when={params.id ? detailData() : undefined}>{(row) => <><section class="skills-section" aria-label="Skill">{skillList([row()])}</section>
      <section class="skills-section"><header class="skills-section-header"><h2>Instructions</h2><p>The SKILL.md file the agent reads.</p></header><div aria-label="Skill instructions" class="skill-instructions" innerHTML={renderMarkdown(skillMarkdown(row().skillMd), { stripFrontmatter: false })} /></section>
      <section class="skills-section"><header class="skills-section-header"><h2>Files</h2><span class="skills-count">{row().files.length}</span></header><ul class="skills-list skills-files"><For each={row().files}>{(file) => <li><i class="fa-regular fa-file-lines" aria-hidden="true" /><span class="skills-file-path">{file.path}</span><small>{formatSize(file.size)}</small></li>}</For></ul></section></>}</Show>
    <Show when={!params.id && listData()}><section class="skills-category" aria-label={title()}>
      <Show when={categoryRows().length} fallback={emptyList(emptyCategory())}>
        <Show when={view() === "agents" && !agentId()} fallback={skillList(categoryRows(), view() === "agents")}>
          <For each={visibleAgentGroups()}>{(agent) => <section class="skills-workspace">
            <h2><SkillAgentAvatar id={agent.id} gateway={gateway} />{agent.name} · {agent.rows.length}</h2>
            {skillList(agent.rows, true)}
          </section>}</For>
        </Show>
      </Show>
    </section></Show>
  </>;
}

const SKILLS_STYLES = `
      .skills-page { flex: 1; min-width: 0; overflow: auto; padding: 40px 32px 64px; color: var(--text-primary); }
      .skills-shell { max-width: 960px; margin: 0 auto; }
      .skills-page--list { padding: 36px 40px 64px; }
      .skills-page--list .skills-shell { max-width: 840px; }
      .skills-back { display: inline-flex; align-items: center; gap: 8px; margin-bottom: 16px; font-size: 13px; color: var(--text-secondary); text-decoration: none; }
      .skills-back:hover { color: var(--text-primary); }
      .skills-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; margin-bottom: 24px; }
      .skills-header h1 { margin: 0; font-size: 26px; font-weight: 650; letter-spacing: -0.015em; overflow-wrap: anywhere; }
      .skills-page--list .skills-header h1 { font-size: 24px; font-weight: 700; line-height: 34px; letter-spacing: -0.01em; }
      .skills-header p { margin: 6px 0 0; max-width: 60ch; font-size: 14px; line-height: 1.5; color: var(--text-secondary); }
      .skills-add-control { position: relative; flex-shrink: 0; }
      .skills-add-control .ui-button { height: 36px; gap: 8px; padding: 0 14px; font-size: 13.5px; font-weight: 500; }
      .skill-action-menu { position: absolute; z-index: 10; min-width: 220px; padding: 4px; border: 1px solid var(--border-default); border-radius: 10px; background: var(--bg-overlay, var(--bg-surface)); box-shadow: 0 12px 32px var(--shadow-md); transform-origin: top right; animation: skills-menu-in 140ms cubic-bezier(0.23, 1, 0.32, 1); }
      .skill-action-menu button { display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--text-primary); font: inherit; font-size: 14px; text-align: left; cursor: pointer; }
      .skill-action-menu button i { width: 16px; text-align: center; color: var(--text-tertiary); }
      .skill-action-menu button:hover, .skill-action-menu button:focus-visible { background: var(--bg-raised); outline: none; }
      .skill-action-menu button[aria-label^="Delete"], .skill-action-menu button[aria-label^="Delete"] i { color: var(--color-danger, #dc2626); }
      @keyframes skills-menu-in { from { opacity: 0; transform: scale(0.97); } to { opacity: 1; transform: scale(1); } }
      .skills-search { position: relative; display: block; max-width: 360px; margin-bottom: 20px; }
      .skills-search i { position: absolute; left: 12px; top: 50%; transform: translateY(-50%); font-size: 13px; color: var(--text-tertiary); pointer-events: none; }
      .skills-search input { width: 100%; height: 36px; box-sizing: border-box; padding: 0 12px 0 34px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-input, var(--bg-surface)); color: var(--text-primary); font: inherit; font-size: 14px; }
      .skills-search input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; border-color: transparent; }
      .skills-section { margin-top: 36px; }
      .skills-workspace + .skills-workspace { margin-top: 22px; }
      .skills-workspace h2 { display: flex; align-items: center; gap: 8px; margin: 0 0 10px; font-size: 13px; font-weight: 600; color: var(--text-secondary); }
      .skills-section-header { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 8px; margin-bottom: 12px; }
      .skills-section-header h2 { margin: 0; font-size: 16px; font-weight: 600; }
      .skills-section-header p { flex-basis: 100%; margin: 4px 0 0; font-size: 13px; color: var(--text-secondary); }
      .skills-count { padding: 1px 8px; border-radius: 999px; background: var(--bg-raised); color: var(--text-secondary); font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
      .skills-list { list-style: none; margin: 0; padding: 0; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-surface); }
      .skills-list > li { padding: 14px 16px; border-bottom: 1px solid var(--border-subtle); }
      .skills-list > li:last-child { border-bottom: 0; }
      .skills-list > li:first-child { border-radius: 11px 11px 0 0; }
      .skills-list > li:last-child { border-radius: 0 0 11px 11px; }
      .skills-list > li:only-child { border-radius: 11px; }
      .skills-empty { margin: 0; font-size: 14px; color: var(--text-tertiary); }
      .skill-row { display: flex; align-items: center; gap: 16px; transition: background-color 120ms; }
      .skill-row:hover { background: color-mix(in srgb, var(--bg-raised) 40%, transparent); }
      .skill-copy { flex: 1; min-width: 0; }
      .skill-copy a { font-weight: 600; font-size: 14px; color: var(--text-primary); overflow-wrap: anywhere; text-decoration: none; }
      .skill-copy a:hover { text-decoration: underline; }
      .skill-copy p { margin: 3px 0 0; font-size: 13px; line-height: 1.45; color: var(--text-secondary); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .skill-meta:empty { display: none; }
      .skill-dialog-intro { margin: 0; font-size: 14px; line-height: 1.5; color: var(--text-secondary); }
      .skill-dialog-status { margin: 0; font-size: 13px; color: var(--text-secondary); }
      .skill-dialog-link { border: 0; padding: 0; background: none; color: inherit; font: inherit; text-decoration: underline; cursor: pointer; }
      .skill-dialog-steps { margin: 0; padding: 0; list-style: none; counter-reset: step; display: grid; gap: 10px; font-size: 14px; line-height: 1.45; color: var(--text-secondary); }
      .skill-dialog-steps li { counter-increment: step; display: grid; grid-template-columns: 22px 1fr; column-gap: 10px; align-items: start; }
      .skill-dialog-steps strong { font-weight: 600; color: var(--text-primary); }
      .skill-dialog-steps li::before { content: counter(step); display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: var(--bg-raised); color: var(--text-primary); font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
      .skill-dialog-start, .skill-dialog-choices { display: flex; flex-wrap: wrap; gap: 8px; }
      .skill-dialog-token { display: grid; gap: 14px; padding: 14px; border: 1px solid var(--border-default); border-radius: 10px; background: var(--bg-base); }
      .skill-dialog-notice { display: flex; gap: 8px; align-items: baseline; margin: 0; font-size: 13px; color: var(--text-primary); }
      .skill-dialog-notice i { color: #d97706; }
      .skill-dialog-field { display: grid; gap: 6px; }
      .skill-dialog-field-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; font-size: 13px; font-weight: 500; color: var(--text-secondary); }
      .skill-dialog-inline { display: flex; gap: 8px; }
      .skill-dialog-inline .ui-button, .skill-dialog-field-head .ui-button { flex-shrink: 0; white-space: nowrap; }
      .skill-dialog-field textarea, .skill-dialog-field input { width: 100%; min-width: 0; box-sizing: border-box; padding: 9px 10px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-surface); color: var(--text-primary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.5; resize: vertical; }
      .skill-dialog-field textarea:focus-visible, .skill-dialog-field input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
      .skill-dialog-section { display: grid; gap: 8px; }
      .skill-dialog-section h3 { margin: 0; font-size: 13px; font-weight: 600; color: var(--text-primary); }
      .skill-dialog-list { margin: 0; padding: 0; list-style: none; border: 1px solid var(--border-default); border-radius: 10px; }
      .skill-dialog-list li { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 10px 12px; }
      .skill-dialog-list li + li { border-top: 1px solid var(--border-subtle); }
      .skill-dialog-list li > div { display: grid; gap: 2px; min-width: 0; }
      .skill-dialog-list strong { font-size: 14px; font-weight: 500; color: var(--text-primary); font-variant-numeric: tabular-nums; }
      .skill-dialog-list span { font-size: 12px; color: var(--text-tertiary); }
      .skill-dialog-list .ui-button { flex-shrink: 0; padding: 5px 10px; font-size: 12.5px; }
      .skill-dialog-list .ui-button[aria-label^="Revoke"] { color: var(--color-danger, #dc2626); }
      .skill-dialog-empty { display: grid; justify-items: center; gap: 4px; padding: 24px 16px; border: 1px dashed var(--border-default); border-radius: 10px; text-align: center; }
      .skill-dialog-empty i { margin-bottom: 6px; font-size: 18px; color: var(--text-tertiary); }
      .skill-dialog-empty p { margin: 0; font-size: 14px; font-weight: 500; color: var(--text-primary); }
      .skill-dialog-empty span { font-size: 13px; color: var(--text-secondary); }
      .skill-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-top: 8px; font-size: 12px; color: var(--text-tertiary); }
      .skill-meta > span:not(.skill-pill) + span:not(.skill-pill)::before { content: "·"; margin-right: 10px; }
      .skill-pill { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--border-default); color: var(--text-secondary); }
      .skill-pill--warn { border-color: color-mix(in srgb, #d97706 40%, transparent); background: color-mix(in srgb, #f59e0b 12%, transparent); color: var(--text-primary); }
      .skill-locked { display: inline-flex; align-items: center; gap: 6px; color: var(--text-tertiary); font-size: 12px; white-space: nowrap; }
      .skill-actions { position: relative; }
      .skill-actions summary { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 8px; cursor: pointer; list-style: none; color: var(--text-secondary); }
      .skill-actions summary::-webkit-details-marker { display: none; }
      .skill-actions summary:hover, .skill-actions[open] summary { background: var(--bg-raised); color: var(--text-primary); }
      .skill-action-menu { right: 0; top: calc(100% + 4px); min-width: 180px; }
      .skill-row input[role=switch] { appearance: none; position: relative; flex: none; width: 34px; height: 20px; margin: 0; border: 1px solid var(--border-default); border-radius: 20px; background: var(--bg-raised); cursor: pointer; transition: background-color 150ms, border-color 150ms; }
      .skill-row input[role=switch]::before { content: ''; position: absolute; width: 14px; height: 14px; left: 2px; top: 2px; border-radius: 50%; background: var(--text-tertiary); transition: transform 150ms cubic-bezier(0.23, 1, 0.32, 1), background-color 150ms; }
      .skill-row input[role=switch]:checked { background: var(--accent); border-color: transparent; }
      .skill-row input[role=switch]:checked::before { background: white; transform: translateX(14px); }
      .skill-row input[role=switch]:disabled { opacity: .5; cursor: default; }
      .skills-page button:focus-visible, .skill-actions summary:focus-visible, .skill-row input:focus-visible, .skill-copy a:focus-visible, .skills-back:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
      .skill-instructions { padding: 24px 28px; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-surface); font-size: 14px; line-height: 1.7; overflow-wrap: anywhere; }
      .skill-instructions > * { margin-bottom: 12px; }
      .skill-instructions > :first-child { margin-top: 0; }
      .skill-instructions > :last-child { margin-bottom: 0; }
      .skill-instructions :is(h1, h2, h3, h4, h5, h6) { margin: 28px 0 10px; line-height: 1.3; font-weight: 600; letter-spacing: -0.01em; }
      .skill-instructions h1 { font-size: 22px; }
      .skill-instructions h2 { padding-bottom: 6px; border-bottom: 1px solid var(--border-subtle); font-size: 18px; }
      .skill-instructions h3 { font-size: 16px; }
      .skill-instructions :is(h4, h5, h6) { font-size: 14px; }
      .skill-instructions :is(h1, h2, h3, h4, h5, h6) + :is(h2, h3, h4, h5, h6) { margin-top: 12px; }
      .skill-instructions :is(ul, ol) { padding-left: 24px; }
      .skill-instructions li + li, .skill-instructions li > :is(ul, ol) { margin-top: 4px; }
      .skill-instructions li > p { margin-bottom: 4px; }
      .skill-instructions li::marker { color: var(--text-tertiary); }
      .skill-instructions a { color: var(--accent); text-underline-offset: 2px; }
      .skill-instructions blockquote { padding-left: 14px; border-left: 3px solid var(--border-default); color: var(--text-secondary); }
      .skill-instructions hr { height: 0; margin: 24px 0; border: 0; border-top: 1px solid var(--border-default); }
      .skill-instructions table { border-collapse: collapse; font-size: 13px; }
      .skill-instructions :is(th, td) { padding: 6px 10px; border: 1px solid var(--border-default); text-align: left; }
      .skill-instructions pre { overflow: auto; margin: 4px 0 16px; padding: 12px 14px; background: var(--bg-inset, var(--bg-raised)); border-radius: 8px; font-size: 13px; line-height: 1.55; }
      .skill-instructions pre, .skill-instructions code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      .skill-instructions :not(pre) > code { padding: 1px 5px; border-radius: 4px; background: var(--bg-raised); font-size: 0.9em; }
      .skill-instructions img { max-width: 100%; }
      .skills-files > li { display: flex; align-items: center; gap: 10px; padding: 10px 16px; font-size: 13px; }
      .skills-files i { color: var(--text-tertiary); }
      .skills-file-path { flex: 1; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
      .skills-files small { color: var(--text-tertiary); font-variant-numeric: tabular-nums; white-space: nowrap; }
      .skills-notice { margin: 16px 0 0; padding: 12px 16px; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-surface); color: var(--text-secondary); font-size: 14px; }
      .skills-notice--error { color: var(--text-primary); background: color-mix(in srgb, #ef4444 10%, var(--bg-surface)); }
      .skills-link-button { border: 0; padding: 0; background: none; color: inherit; font: inherit; text-decoration: underline; cursor: pointer; }
      @media (prefers-reduced-motion: reduce) { .skill-action-menu { animation: none; } }
      @media (max-width: 600px) { .skills-page { padding: 64px 16px 48px; } .skills-header { flex-direction: column; gap: 16px; } .skill-row { gap: 10px; } .skills-search { max-width: none; } }
      @media (max-width: 768px) { .skills-page--list { padding: 24px 18px 48px; } }
    `;

