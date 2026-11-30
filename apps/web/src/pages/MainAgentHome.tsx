import { createResource, createEffect, createSignal, Show } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { fetchMainAgentOptions, saveMainAgentPreference } from "../api/main-agent";
import { fetchLastAgentFocus } from "../api/agent-focus";
import { getDurableMode } from "../api/durable-mode";
import { startNewChat } from "../api/chat";
import { AgentCatalog } from "./AgentCatalog";
import { MainAgentPicker } from "../components/MainAgentPicker";
import { Button } from "../components/ui/Button";

export function MainAgentHome() {
  const navigate = useNavigate();
  const [closed, setClosed] = createSignal(false);
  const [error, setError] = createSignal("");
  // Unknown until read; Durable mode keeps the main area empty while resolving.
  const [durable, setDurable] = createSignal<boolean>();
  const [options, { refetch }] = createResource(async () => {
    setError("");
    const enabled = await getDurableMode().then((mode) => mode.enabled, () => false);
    setDurable(enabled);
    if (enabled) {
      const last = await fetchLastAgentFocus().catch(() => null);
      if (last) return { resume: last };
    }
    try {
      const state = await fetchMainAgentOptions();
      if (state.agents.length === 1) {
        await saveMainAgentPreference({ mainAgentId: state.agents[0].id });
        state.preference = { mainAgentId: state.agents[0].id, accessible: true, pickerDismissedAt: null };
      }
      return { state };
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not load your main agent. Try again.");
      return {};
    }
  });
  const mainAgentId = () => {
    const preference = options()?.state?.preference;
    return preference?.accessible ? preference.mainAgentId : null;
  };
  createEffect(() => {
    const resume = options()?.resume;
    if (resume) {
      const query = resume.thread ? "?" + new URLSearchParams({ thread: resume.thread }) : "";
      navigate(`/chat/${encodeURIComponent(resume.agentId)}${query}`, { replace: true });
      return;
    }
    const id = mainAgentId();
    if (id) {
      startNewChat(id);
      navigate(`/chat/${encodeURIComponent(id)}`, { replace: true, state: { mainAgentHome: true } });
    }
  });
  const redirecting = () => !!options()?.resume || !!mainAgentId();
  return <Show when={!options.loading} fallback={<Show when={durable() === false}><div class="main-agent-home-loading" role="status">Opening your home…</div></Show>}>
    <Show when={!(durable() && redirecting())}>
      <Show when={error()}><div class="main-agent-home-error" role="alert"><p>{error()}</p><Button onClick={() => void refetch()}>Retry</Button></div></Show>
      <AgentCatalog />
      <Show when={!closed() && options()?.state?.agents.length && !options()?.state?.preference.accessible}>
        <MainAgentPicker agents={options()!.state!.agents} onPick={(agent) => {
          startNewChat(agent.id);
          navigate(`/chat/${encodeURIComponent(agent.id)}`, { replace: true, state: { mainAgentHome: true } });
        }} onClose={() => setClosed(true)} />
      </Show>
    </Show>
    <style>{`.main-agent-home-loading { padding: 24px; color: var(--text-secondary); font-size: 14px; } .main-agent-home-error { margin: 24px 24px 0; padding: 16px; border-radius: 8px; background: var(--bg-raised); color: var(--tone-error); font-size: 14px; display: flex; align-items: center; justify-content: space-between; gap: 16px; }`}</style>
  </Show>;
}
