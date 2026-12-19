import { createEffect, createMemo, For, Match, onCleanup, Show, Switch } from "solid-js";
import type { AgentArtifact } from "../../api/artifacts";
import { Icon } from "../ui/Icon";
import { ArtifactRow } from "./ArtifactRow";
import { artifactDate } from "./artifactLabels";
import type { createArtifactList } from "./artifactList";
import "./styles/artifacts-panel.css";

export function ArtifactsPanel(props: {
  agentName: string;
  list: ReturnType<typeof createArtifactList>;
  query: string;
  setQuery: (query: string) => void;
  onOpen: (item: AgentArtifact) => void;
  onShowInChat: (item: AgentArtifact) => void;
}) {
  const { list } = props;
  let scroll!: HTMLDivElement;
  let search: HTMLInputElement | undefined;
  const grouped = createMemo(() => {
    const now = new Date();
    const groups = new Map<string, AgentArtifact[]>();
    for (const item of list.items()) {
      const date = artifactDate(item.createdAt, now);
      const group = groups.get(date.group) ?? [];
      group.push(item);
      groups.set(date.group, group);
    }
    return { groups, now };
  });
  const clear = () => { props.setQuery(""); search?.focus(); };
  const observe = (target: HTMLDivElement) => {
    createEffect(() => {
      if (list.loading() || typeof IntersectionObserver === "undefined") return;
      const observer = new IntersectionObserver(([entry]) => {
        if (entry?.isIntersecting) void list.loadMore();
      }, { root: scroll });
      observer.observe(target);
      onCleanup(() => observer.disconnect());
    });
  };

  return <div class="artifacts-list" ref={scroll}>
    <Show when={list.agentTotal() > 0}>
      <div class="artifacts-search">
        <Icon name="search" aria-hidden="true" />
        <input ref={search} type="search" aria-label={`Search ${props.agentName}'s artifacts`}
          placeholder={`Search ${list.agentTotal()} artifacts`} autocomplete="off"
          value={props.query} onInput={(event) => props.setQuery(event.currentTarget.value)} />
        <Show when={props.query}>
          <button type="button" class="artifact-action" aria-label="Clear search field" onClick={clear}><Icon name="x" aria-hidden="true" /></button>
        </Show>
      </div>
    </Show>
    <Switch>
      <Match when={list.error()}>
        <div class="artifact-empty" role="status">Couldn't load artifacts <button type="button" onClick={() => void list.refresh()}>Try again</button></div>
      </Match>
      <Match when={list.loading() && !list.items().length}>
        <div role="status" aria-label="Loading artifacts">
          <For each={[1, 2, 3, 4, 5]}>{() => <div class="artifact-row artifact-skeleton" aria-hidden="true">
            <div class="artifact-tile" /><div class="artifact-row-copy"><span /><span /></div>
          </div>}</For>
        </div>
      </Match>
      <Match when={!list.items().length}>
        <div class="artifact-empty" role="status">
          <Show when={props.query.trim()} fallback={`Files and app views ${props.agentName} shares will show up here.`}>
            <div>No artifacts match "{props.query.trim()}"</div>
            <button type="button" onClick={clear}>Clear search</button>
          </Show>
        </div>
      </Match>
      <Match when={true}>
        <For each={[...grouped().groups.keys()]}>{(group) => <section class="artifact-group" aria-label={group}>
          <h3>{group}</h3>
          <ul><For each={grouped().groups.get(group)}>{(item) =>
            <ArtifactRow item={item} time={artifactDate(item.createdAt, grouped().now).row} agentName={props.agentName}
              onOpen={() => props.onOpen(item)} onShowInChat={() => props.onShowInChat(item)} />
          }</For></ul>
        </section>}</For>
        <Show when={list.hasMore()}>
          {typeof IntersectionObserver === "undefined"
            ? <button type="button" disabled={list.loading()} onClick={() => void list.loadMore()}>Load more</button>
            : <div ref={observe} class="artifact-sentinel" />}
        </Show>
      </Match>
    </Switch>
  </div>;
}
