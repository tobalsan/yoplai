import { describe, expect, it } from "vitest";
import { formatProgressLine } from "./progress.js";

const claude = (...content: object[]) => ({ type: "assistant", message: { content } });
const pi = (...content: object[]) => ({ type: "message_end", message: { role: "assistant", content } });
const text = (value: string) => ({ type: "text", text: value });
const claudeTool = (name: string, input: object) => claude({ type: "tool_use", name, input });
const piTool = (name: string, arguments_: object) => pi({ type: "toolCall", name, arguments: arguments_ });
const command = (value: string) => ({ type: "item.started", item: { type: "command_execution", command: value } });

describe("formatProgressLine", () => {
  it.each([
    [claude(text('~~~js\nunsafe()\n~~~\n| A | B |\nA | B\n{"debug":1}\n[trace]\n42\n## Checking   the draft')), { kind: "text", text: "Checking the draft" }],
    [pi({ type: "toolCall", name: "bash", arguments: { command: "git status" } }, text("- Comparing prices")), { kind: "text", text: "Comparing prices" }],
    [{ type: "item.completed", item: { type: "agent_message", text: "Checking sources" } }, { kind: "text", text: "Checking sources" }],
    [{ type: "event_msg", payload: { type: "agent_message", message: "Checking sources" } }, { kind: "text", text: "Checking sources" }],
    [claudeTool("Read", { file_path: "/docs/pricing.md" }), { kind: "tool", text: "Reading pricing.md" }],
    [claudeTool("WebSearch", { query: "sample pricing" }), { kind: "tool", text: 'Searching "sample pricing"' }],
    [claudeTool("WebFetch", { url: "https://example.test/secret?token=hidden" }), { kind: "tool", text: "Fetching example.test" }],
    [claudeTool("Bash", { command: "curl --header secret" }), { kind: "tool", text: "Running curl" }],
    [claudeTool("Custom", { secret: "hidden" }), { kind: "tool", text: "Using Custom" }],
    [piTool("read", { path: "docs/pricing.md" }), { kind: "tool", text: "Reading pricing.md" }],
    [piTool("grep", { pattern: "sample" }), { kind: "tool", text: 'Searching "sample"' }],
    [piTool("bash", { command: "npm test" }), { kind: "tool", text: "Running npm test" }],
    [piTool("custom", { secret: "hidden" }), { kind: "tool", text: "Using custom" }],
    [command("/bin/zsh -lc 'git status --porcelain'"), { kind: "tool", text: "Running git status" }],
    [command('sh -c "printf \'single\' https://example.test"'), { kind: "tool", text: "Running printf" }],
    [command("bash -lc 'TOKEN=hidden curl https://example.test'"), { kind: "tool", text: "Running curl" }],
    [command('TOKEN="first invented secret" git status'), { kind: "tool", text: "Running git status" }],
    [command("TOKEN=$(echo first invented secret) git status"), { kind: "tool", text: "Running command" }],
    [command("curl https://example.test"), { kind: "tool", text: "Running curl" }],
    [pi(text("word ".repeat(30))), { kind: "text", text: "word ".repeat(23) + "word…" }],
    [{ type: "turn_end", message: { role: "assistant", content: [text("Duplicate")] } }, null],
    [{ type: "message_end", message: { role: "toolResult", content: [text("Hidden")] } }, null],
    [{ type: "result", result: "Hidden" }, null],
    [{ type: "stderr", text: "Hidden" }, null],
    [{ type: "user", message: { content: [{ type: "tool_result", content: "Hidden" }] } }, null],
    [{ type: "item.completed", item: { type: "command_execution", aggregated_output: "Hidden" } }, null],
    [{ type: "agent_end", messages: [] }, null],
    [{ type: "message_update", message: { role: "assistant", content: [text("Delta")] } }, null],
  ])("formats %j", (event, expected) => {
    expect(formatProgressLine(event)).toEqual(expected);
  });
});
