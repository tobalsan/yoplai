import type { RoomReportScope } from "./types.js";

export function parseSubagentReportTarget(ref: string): "main" | { threadId: string } | RoomReportScope | undefined {
  if (ref === "main") return ref;
  const thread = /^thread:(\S+)$/.exec(ref);
  if (thread) return { threadId: thread[1] };
  const room = /^room:([^/\s]+)(?:\/thread:([^/\s]+))?$/.exec(ref);
  if (room) return { roomId: room[1], ...(room[2] && { threadId: room[2] }) };
}
