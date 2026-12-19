import cronstrue from "cronstrue";
import type { ScheduleJob } from "../api/schedules";

const use24Hour = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12 === false;

/** Plain-language recurrence, e.g. "Every day at 05:45" or "Monday and Thursday at 07:30". */
export function describeSchedule(schedule: ScheduleJob["schedule"]): string {
  if (schedule.runAt) {
    const when = new Date(schedule.runAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    return `Once, ${when}`;
  }
  const cron = schedule.cron ?? "";
  let text: string;
  try {
    text = cronstrue.toString(cron, { use24HourTimeFormat: use24Hour, throwExceptionOnParseError: true });
  } catch {
    return cron;
  }
  // cronstrue leads with the time ("At 07:30, only on Monday"); lead with the days instead.
  const match = /^At ([^,]+)(?:, (.+))?$/.exec(text);
  if (!match) return text;
  const [, time, days] = match;
  if (!days) return `Every day at ${time}`;
  const rest = days.replace(/^only on /, "");
  return `${rest.charAt(0).toUpperCase()}${rest.slice(1)} at ${time}`;
}

export function jobSummary(job: ScheduleJob): string | undefined {
  if (job.payload.message) return job.payload.message;
  if (job.payload.script) return `Runs ${job.payload.script}`;
  return undefined;
}

export function elapsedTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function scheduleDeleteDescription(job: ScheduleJob, agentName: string, singleUser: boolean) {
  const recurrence = describeSchedule(job.schedule).replace(/^./, (c) => c.toLowerCase());
  const warning = !singleUser && (job.credentialMode ?? "team") === "team" ? " It's a Team job, so this removes it for everyone." : "";
  return `${agentName} will stop running it ${recurrence}.${warning} This can't be undone. To stop it temporarily, switch it off instead.`;
}
