import { execFileSync } from "node:child_process";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { FeedWindow } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { crashFixture, enableDurable, json, send } from "../src/test-utils/durable-crash.js";

const image = "yoplai-agent:durable-env-test";
const feed = "/api/agents/pilot/feed";
const marker = "agents/pilot/crash-marker.txt";

function docker(...args: string[]) {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 }).trim();
}

function workspaceContainers(workspace: string, all = false) {
  const rows = docker("ps", ...(all ? ["-a"] : []), "--no-trunc", "--filter", `ancestor=${image}`,
    "--format", "{{.Names}}\t{{.Mounts}}");
  return rows.split("\n").flatMap((row) => {
    const [name, mounts] = row.split("\t");
    return mounts?.split(",").includes(workspace) ? [name] : [];
  });
}

function containersNamed(name: string) {
  return docker("ps", "-aq", "--filter", `name=^${name}$`);
}

it("reaps a killed gateway's container and resumes an interrupted bash write once", async () => {
  const fixture = await crashFixture();
  const workspace = join(await realpath(fixture.home), "agents", "pilot");
  try {
    const original = await fixture.start("sandbox-tool");
    await enableDurable(original);
    expect((await send(original, "Record the basil seedlings.", "sandbox-crash")).status).toBe(202);
    const originalName = await vi.waitFor(async () => {
      expect(await fixture.read(marker)).toBe("Recorded seedlings.\n");
      const containers = workspaceContainers(workspace);
      expect(containers).toHaveLength(1);
      return containers[0];
    }, { timeout: 10_000 });
    expect((await json<FeedWindow>(await original.request(feed))).live?.toolCalls).toContainEqual(
      expect.objectContaining({ id: "sandbox-record", name: "bash", status: "running" }),
    );
    expect(containersNamed(originalName)).not.toBe("");

    expect(await original.kill()).toEqual([null, "SIGKILL"]);
    // Gateway startup also cleans orphans, so check even stopped containers before restarting.
    await vi.waitFor(() => expect(containersNamed(originalName)).toBe(""), { timeout: 5000 });

    const recovered = await fixture.start("sandbox-resume");
    // Wait for startup recovery before fetching any agent route that could wake it.
    const [resumed, inspected] = await vi.waitFor(async () => {
      const requests = (await fixture.read("model-sandbox-resume.jsonl")).trim().split("\n");
      expect(requests).toHaveLength(2);
      return requests.map((line) => JSON.parse(line) as unknown);
    }, { timeout: 10_000 });
    expect(resumed).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "assistant", content: [expect.objectContaining({
        type: "toolCall", name: "bash", id: "sandbox-record",
        arguments: { command: "test -e /.dockerenv && printf 'Partial receipt: basil seedlings.\\n' && sleep 2 && printf 'Recorded seedlings.\\n' >> /workspace/crash-marker.txt && sleep 60" },
      })] }),
      expect.objectContaining({ role: "toolResult", toolName: "bash", toolCallId: "sandbox-record", isError: true,
        content: expect.arrayContaining([
          { type: "text", text: expect.stringContaining("Partial receipt: basil seedlings.") },
          { type: "text", text: expect.stringContaining("may have partially run") },
        ]),
      }),
    ]));
    expect(inspected).toContainEqual(expect.objectContaining({
      role: "toolResult", toolName: "bash", toolCallId: "sandbox-inspect", isError: false,
      content: [{ type: "text", text: "Recorded seedlings.\n" }],
    }));
    const replacement = workspaceContainers(workspace);
    expect(replacement).toHaveLength(1);
    expect(replacement[0]).not.toBe(originalName);
    expect(await fixture.read(marker)).toBe("Recorded seedlings.\n");
    await vi.waitFor(async () => {
      const window = await json<FeedWindow>(await recovered.request(feed));
      expect(window.live).toBeNull();
      expect(window.items.at(-1)).toMatchObject({ role: "assistant", text: "The greenhouse is accounted for." });
      expect(window.items).toContainEqual(expect.objectContaining({
        role: "failure", kind: "tool_interrupted",
        text: "A tool was interrupted by a restart and may have partly run. Check its effects.",
      }));
    }, { timeout: 5000 });
  } finally {
    await fixture.close();
    for (const name of workspaceContainers(workspace, true)) {
      try { docker("rm", "-f", name); } catch { /* The container may have already exited. */ }
    }
  }
}, 60_000);
