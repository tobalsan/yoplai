import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js";
import type { Schedule } from "@mage/shared/types";
import { MODES, unconfirmedOwnerTitle } from "../../lib/schedule-actions";
import { describeSchedule } from "../../lib/schedule-format";
import { Button } from "../ui/Button";
import { TextAreaField, TextField } from "../ui/Field";
import { Select } from "../ui/Select";
import type { createAgentJobs } from "./agent-jobs";

const repeats = [
  { value: "day", label: "Every day" },
  { value: "weekday", label: "Every weekday" },
  { value: "week", label: "Every week" },
  { value: "month", label: "Every month" },
  { value: "once", label: "Once" },
  { value: "custom", label: "Custom" },
];
const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
  .map((label, index) => ({ label, value: String((index + 1) % 7) }));
const monthDays = Array.from({ length: 28 }, (_, index) => ({ label: String(index + 1), value: String(index + 1) }));

export function NewJobForm(props: {
  agentName: string;
  state: ReturnType<typeof createAgentJobs>;
  onCancel: () => void;
  onCreated: (id: string) => void;
}) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = new Date();
  const [name, setName] = createSignal("");
  const [prompt, setPrompt] = createSignal("");
  const [repeat, setRepeat] = createSignal("day");
  const [day, setDay] = createSignal("1");
  const [monthDay, setMonthDay] = createSignal("1");
  const [date, setDate] = createSignal([
    today.getFullYear(), String(today.getMonth() + 1).padStart(2, "0"), String(today.getDate()).padStart(2, "0"),
  ].join("-"));
  const [time, setTime] = createSignal("09:00");
  const [cron, setCron] = createSignal("");
  const [mode, setMode] = createSignal<"owner" | "team">(props.state.actions.canOwn() ? "owner" : "team");
  const [now, setNow] = createSignal(Date.now());
  const [error, setError] = createSignal<string>();
  let nameInput!: HTMLInputElement;
  let disposed = false;
  onMount(() => nameInput.focus());
  createEffect(() => props.state.setDirty(!!(name() || prompt())));
  onCleanup(() => {
    disposed = true;
    props.state.setDirty(false);
  });

  const schedule = createMemo<Schedule | undefined>(() => {
    if (repeat() === "custom") return cron().trim() ? { cron: cron().trim(), tz } : undefined;
    if (!time()) return;
    if (repeat() === "once") {
      const at = Date.parse(`${date()}T${time()}`);
      if (Number.isFinite(at)) return { runAt: new Date(at).toISOString() };
      return;
    }
    const [hour, minute] = time().split(":").map(Number);
    const datePattern = repeat() === "month" ? monthDay() : "*";
    const dayPattern = repeat() === "week" ? day() : repeat() === "weekday" ? "1-5" : "*";
    return { cron: `${minute} ${hour} ${datePattern} * ${dayPattern}`, tz };
  });
  const isPast = () => {
    const runAt = schedule()?.runAt;
    return runAt !== undefined && Date.parse(runAt) <= now();
  };
  createEffect(() => {
    if (repeat() !== "once") return;
    setNow(Date.now());
    const clock = setInterval(() => setNow(Date.now()), 1_000);
    onCleanup(() => clearInterval(clock));
  });
  const valid = () => !!(name().trim() && prompt().trim() && schedule()) && !isPast();
  const preview = createMemo(() => {
    const value = schedule();
    if (!value) return;
    const label = describeSchedule(value);
    if (repeat() === "custom" && label === value.cron) return "No preview for this schedule. It is checked when you save.";
    return value.tz ? `${label} (${value.tz})` : label;
  });
  const ownerAllowed = props.state.actions.canOwn;
  const modeOptions = () => MODES.map(({ mode, label, title }) => ({
    value: mode, label, title,
    disabled: mode === "owner" && !ownerAllowed(),
    detail: mode === "owner" && !ownerAllowed() ? unconfirmedOwnerTitle : undefined,
  }));

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    setNow(Date.now());
    const value = schedule();
    if (!value || !valid() || props.state.creating()) return;
    setError(undefined);
    const result = await props.state.create({
      name: name().trim(),
      payload: { message: prompt().trim() },
      schedule: value,
      ...(props.state.actions.singleUser() ? {} : { credentialMode: ownerAllowed() ? mode() : "team" }),
    });
    if (disposed || !result) return;
    if ("error" in result) setError(result.error);
    else props.onCreated(result.job.id);
  }

  return <form class="jobs-panel-form" onSubmit={(event) => void submit(event)}>
    <TextField ref={nameInput} label="Name" value={name()} onInput={(event) => setName(event.currentTarget.value)} required />
    <TextAreaField label="Prompt" rows={3} value={prompt()} onInput={(event) => setPrompt(event.currentTarget.value)}
      placeholder={`What should ${props.agentName} do on each run?`} required />
    <div class="ui-field">
      <span class="ui-field__label">Repeat</span>
      <Select label="Repeat" value={repeat()} options={repeats} onChange={setRepeat} />
    </div>
    <Show when={repeat() === "week"}>
      <div class="ui-field">
        <span class="ui-field__label">Day</span>
        <Select label="Day" value={day()} options={days} onChange={setDay} />
      </div>
    </Show>
    <Show when={repeat() === "month"}>
      <div class="ui-field">
        <span class="ui-field__label">Day of month</span>
        <Select label="Day of month" value={monthDay()} options={monthDays} onChange={setMonthDay} />
      </div>
    </Show>
    <Show when={repeat() === "once"}>
      <TextField label="Date" type="date" value={date()} onInput={(event) => setDate(event.currentTarget.value)} required />
    </Show>
    <Show when={repeat() === "custom"} fallback={
      <TextField label="Time" type="time" value={time()} onInput={(event) => setTime(event.currentTarget.value)} required />
    }>
      <TextField label="Cron" classList={{ "jobs-panel-cron": true }} value={cron()} placeholder="0 7 * * 1,4"
        onInput={(event) => setCron(event.currentTarget.value)} required />
    </Show>
    <Show when={preview()}>
      <div class="jobs-panel-preview">
        {preview()}
        <Show when={isPast()}><div class="jobs-panel-form-error">Pick a time in the future.</div></Show>
      </div>
    </Show>
    <Show when={!props.state.actions.singleUser()}>
      <div class="ui-field">
        <span class="ui-field__label">Runs with</span>
        <Select label="Runs with" value={ownerAllowed() ? mode() : "team"} options={modeOptions()}
          onChange={(value) => setMode(value === "owner" ? "owner" : "team")} />
        <Show when={!ownerAllowed()}><span class="jobs-panel-form-hint">{unconfirmedOwnerTitle}</span></Show>
      </div>
    </Show>
    <p class="jobs-panel-form-hint">For scripts, delivery or a different model, ask {props.agentName} in chat.</p>
    <Show when={error()}>{(message) => <p role="alert" class="jobs-panel-form-error">{message()}</p>}</Show>
    <div class="jobs-panel-form-footer">
      <Button onClick={props.onCancel}>Cancel</Button>
      <Button variant="primary" type="submit" disabled={!valid() || props.state.creating()}
        loading={props.state.creating()} loadingLabel="Creating…">Create job</Button>
    </div>
  </form>;
}
