import type { ArtifactItem } from "@mage/shared/types";
import { formatFileSize } from "../../lib/attachments";

export function artifactDate(createdAt: number, now: Date) {
  const date = new Date(createdAt);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const monday = new Date(today);
  monday.setDate(today.getDate() - (today.getDay() + 6) % 7);
  const format = (options: Intl.DateTimeFormatOptions) => date.toLocaleString("en-US", options);
  if (date >= today && date < tomorrow) {
    const time = format({ hour: "numeric", minute: "2-digit" });
    return { group: "Today", row: time, toolbar: `Today, ${time}` };
  }
  if (date >= monday && date < today) {
    return { group: "This week", row: format({ weekday: "short" }), toolbar: format({ weekday: "long" }) };
  }
  const year = date.getFullYear() === now.getFullYear() ? undefined : "numeric";
  const month = format({ month: "long", year });
  const label = format({ month: "short", day: "numeric", year });
  return { group: !year && date.getMonth() === now.getMonth() ? `Earlier in ${month}` : month, row: label, toolbar: label };
}

export function artifactMetadata(item: ArtifactItem, date?: string, includeThread = true) {
  const fields = item.kind === "app" ? ["App view", item.server] : [
    (item.filename.match(/\.([^.]+)$/)?.[1] || item.mimeType.split("/")[1]?.split(";")[0] || "FILE").toUpperCase(),
    formatFileSize(item.size),
  ];
  return [...fields, date, includeThread && item.kind !== "room-file" && item.threadTitle].filter(Boolean).join(" · ");
}

export function groupArtifacts<T>(items: readonly T[], createdAt: (item: T) => number, now: Date) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const { group } = artifactDate(createdAt(item), now);
    const rows = groups.get(group) ?? [];
    rows.push(item);
    groups.set(group, rows);
  }
  return groups;
}
