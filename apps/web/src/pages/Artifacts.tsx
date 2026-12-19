import { A, useLocation, useNavigate } from "@solidjs/router";
import { THIS_COMPUTER_GATEWAY } from "@mage/shared/types";
import { For, Match, Show, Switch, createComputed, createMemo, createSignal, on } from "solid-js";
import { ArtifactPreview } from "../components/ArtifactPreview";
import { ArtifactSource, artifactFileHref, artifactSourceHref } from "../components/ArtifactSource";
import { artifactTypes } from "../components/ArtifactsSidebar";
import { ArtifactListRow } from "../components/chat/ArtifactRow";
import { artifactDate, artifactMetadata, groupArtifacts } from "../components/chat/artifactLabels";
import { Button } from "../components/ui/Button";
import { Icon } from "../components/ui/Icon";
import { Tooltip } from "../components/ui/Tooltip";
import { useArtifactsList, type LocatedArtifact } from "../lib/artifacts-list";
import { artifactsHref, artifactsScope } from "../lib/artifacts-scope";
import { missingGatewayText, type GatewaySelection } from "../lib/gateway-choice";
import { useSectionGateways } from "../lib/section-gateway";
import { useIsPhone } from "../lib/viewport";
import "../components/Artifacts.css";
import "../components/chat/styles/artifacts-panel.css";

export function Artifacts() {
  const location = useLocation();
  const navigate = useNavigate();
  const phone = useIsPhone();
  const list = useArtifactsList();
  const preferences = useSectionGateways();
  const scope = createMemo(() => artifactsScope(location.search));
  const gateway = createMemo(() => scope().gateway);
  const [visit, setVisit] = createSignal<ReturnType<typeof list.load>>();
  const [query, setQuery] = createSignal("");
  const [picked, setPicked] = createSignal<string>();
  const [unavailable, setUnavailable] = createSignal(new Set<string>());
  let search: HTMLInputElement | undefined;
  let opener: HTMLButtonElement | undefined;

  createComputed(on(gateway, (name) => {
    preferences.remember("artifacts", name);
    setPicked(undefined);
    setVisit(list.load(name));
  }));

  const results = createMemo(() => list.read(gateway()));
  const visible = createMemo(() => list.filter(results().items, scope(), query()).items);
  const selected = createMemo(() => visible().find((row) => row.key === picked()) ?? (phone() ? undefined : visible()[0]));
  const showingPhonePreview = () => phone() && !!selected();
  const empty = () => results().complete && !results().items.length;
  const grouped = createMemo(() => {
    const now = new Date();
    return { now, groups: [...groupArtifacts(visible(), (row) => row.item.createdAt, now)] };
  });
  const missing = createMemo<Extract<GatewaySelection, { state: "missing" }> | undefined>(() => {
    const directory = list.directory();
    const name = gateway();
    if (name === THIS_COMPUTER_GATEWAY) return;
    if (directory.state === "failed") return { state: "missing", gateway: name ?? "", reason: "failed" };
    if (!name) return;
    if (directory.state === "unavailable") return { state: "missing", gateway: name, reason: "unavailable" };
    if (directory.state === "ready" && !directory.names.includes(name)) return { state: "missing", gateway: name, reason: "unknown" };
  });
  const retrying = () => results().failed.some((host) => host.retrying);
  const clearFilters = () => {
    setQuery("");
    navigate(artifactsHref({ gateway: gateway() }), { scroll: false });
    search?.focus();
  };
  const recordAvailability = (row: LocatedArtifact, missing: boolean) => setUnavailable((previous) => {
    if (previous.has(row.key) === missing) return previous;
    const next = new Set(previous);
    if (missing) next.add(row.key);
    else next.delete(row.key);
    return next;
  });
  const rowActions = (row: LocatedArtifact) => {
    const source = () => list.describe(row);
    const room = row.item.kind === "room-file";
    const show = room ? "Show in room" : "Show in chat";
    return <>
      <Tooltip label={show}><A class="artifact-action" href={artifactSourceHref(row)}
        aria-label={room ? `Show in ${source().label}` : `Show in ${source().label}'s chat`}>
        <Icon name="message-square-text" aria-hidden="true" />
      </A></Tooltip>
      <Show when={artifactFileHref(row)}>{(href) => <Show when={!unavailable().has(row.key)} fallback={
        <button type="button" class="artifact-action" disabled aria-disabled="true" aria-label={`Download ${row.item.title}`}>
          <Icon name="download" aria-hidden="true" />
        </button>
      }><Tooltip label="Download">
        <a class="artifact-action" aria-label={`Download ${row.item.title}`} href={href()} download="">
          <Icon name="download" aria-hidden="true" />
        </a>
      </Tooltip></Show>}</Show>
    </>;
  };

  return <main class="global-artifacts">
    <div class="global-artifacts-list artifacts-list" hidden={showingPhonePreview()}>
      <Show when={!empty()}>
        <div class="global-artifacts-controls">
          <div class="artifacts-search">
            <Icon name="search" aria-hidden="true" />
            <input ref={search} type="search" aria-label="Search all artifacts" placeholder="Search artifacts"
              autocomplete="off" value={query()} onInput={(event) => setQuery(event.currentTarget.value)} />
            <Show when={query()}><button type="button" class="artifact-action" aria-label="Clear search field"
              onClick={() => { setQuery(""); search?.focus(); }}><Icon name="x" aria-hidden="true" /></button></Show>
          </div>
          <Show when={phone()}><div class="global-artifacts-chips" aria-label="Artifact types" role="group">
            <For each={artifactTypes}>{(type) => <button type="button" aria-pressed={scope().type === type.value}
              onClick={() => navigate(artifactsHref({ ...scope(), type: type.value }), { scroll: false })}>{type.label}</button>}</For>
          </div></Show>
        </div>
      </Show>
      <Show when={missing()}>{(problem) => <div class="global-artifacts-notice" role="alert">
        <span>{missingGatewayText(problem())}</span>
        <Show when={problem().reason === "failed"}><Button onClick={() => list.readNames(true)}>Retry</Button></Show>
      </div>}</Show>
      <Show when={results().failed.length > 0}><div class="global-artifacts-notice" role="alert">
        <span>Couldn't reach {results().failed.map((host) => host.gateway ?? "This computer").join(", ")}</span>
        <Button disabled={retrying()} loading={retrying()} loadingLabel="Retrying…"
          onClick={() => { for (const host of results().failed) void visit()?.refresh(host.gateway); }}>Retry</Button>
      </div></Show>
      <Switch>
        <Match when={results().loading && !results().items.length}>
          <div role="status" aria-label="Loading artifacts">
            <For each={[1, 2, 3, 4, 5]}>{() => <div class="artifact-row artifact-skeleton" aria-hidden="true">
              <div class="artifact-tile" /><div class="artifact-row-copy"><span /><span /></div>
            </div>}</For>
          </div>
        </Match>
        <Match when={empty()}>
          <div class="artifact-empty" role="status">Files, app views and room files will show up here.</div>
        </Match>
        <Match when={results().items.length && !visible().length}>
          <div class="artifact-empty" role="status">
            <div>{query().trim() ? `No artifacts match "${query().trim()}"` : "No artifacts match these filters"}</div>
            <button type="button" onClick={clearFilters}>Clear filters</button>
          </div>
        </Match>
        <Match when={true}>
          <For each={grouped().groups}>{([group, rows]) => <section class="artifact-group" aria-label={group}>
            <h3>{group}</h3>
            <ul><For each={rows}>{(row) =>
              <ArtifactListRow item={row.item} fileHref={artifactFileHref(row)} selected={selected()?.key === row.key}
                label={`Preview ${row.item.title}`} time={artifactDate(row.item.createdAt, grouped().now).row}
                subtitle={<><ArtifactSource row={row} source={list.describe(row)} />
                  <Show when={row.item.kind !== "room-file"}> · {artifactMetadata(row.item, undefined, false)}</Show></>}
                onOpen={(button) => { opener = button; setPicked(row.key); }} actions={rowActions(row)} />
            }</For></ul>
          </section>}</For>
        </Match>
      </Switch>
    </div>
    <Show when={!phone() || showingPhonePreview()}>
      <section class="global-artifacts-preview" aria-label="Artifact preview">
        <Show when={selected()} fallback={<div class="artifact-empty artifact-preview-empty">Pick an artifact to preview it.</div>}>
          {(row) => <ArtifactPreview row={row()} describe={list.describe} phone={phone()} missing={unavailable().has(row().key)}
            onAvailability={recordAvailability} onBack={() => { setPicked(undefined); queueMicrotask(() => opener?.focus()); }} />}
        </Show>
      </section>
    </Show>
  </main>;
}
