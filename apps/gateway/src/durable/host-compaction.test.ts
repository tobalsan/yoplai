import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai-durable/models";
import { AgentDoc, Harness, type EntryId } from "@earendil-works/pi-durable";
import { AgentConfigSchema } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { writeTestV3Config } from "../test-utils/v3-config.js";

it("keeps exact-name and unset model tool filters and preserves removals on object filters", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-prune-tools-"));
  vi.stubEnv("YOPLAI_HOME", home);
  const open = vi.spyOn(Harness, "open");
  try {
    const model = { provider: "faux", model: "fixture" };
    await writeTestV3Config(home, { agents: [{ id: "pilot", model }] });
    vi.resetModules();
    const { ExtensionRuntime } = await import("../extensions/runtime.js");
    const { OpsMetrics } = await import("../server/ops-metrics.js");
    const { DurableHost } = await import("./host.js");
    const agent = AgentConfigSchema.parse({ id: "pilot", name: "Pilot", workspace: home, model });
    const host = await DurableHost.open(home, agent, new ExtensionRuntime(), new OpsMetrics(), { createModels: () => createModels() });
    try {
      const store: Harness = await open.mock.results[0]!.value;
      const make = () => store.createConversation({ ownership: { kind: "ownerless" } }, context);
      const exact = await make();
      const unset = await make();
      const loaded = await make();
      await store.commit(async (tx) => {
        (await tx.doc(AgentDoc, exact.id)).modelTools = ["read", "record_shipment"];
        (await tx.doc(AgentDoc, loaded.id)).modelTools = { remove: ["write"], add: ["record_shipment"] };
      }, context);

      for (const conversation of [exact, unset, loaded]) {
        await host.pruneLoadedTools(1 as EntryId, {
          conversationId: conversation.id, entries: conversation.entries.bind(conversation),
        }, context);
      }
      expect((await store.snapshot(AgentDoc, exact.id, context))?.modelTools).toEqual(["read", "record_shipment"]);
      expect((await store.snapshot(AgentDoc, unset.id, context))?.modelTools).toBeUndefined();
      expect((await store.snapshot(AgentDoc, loaded.id, context))?.modelTools).toEqual({ remove: ["write"], add: [] });
    } finally {
      await host.close();
    }
  } finally {
    open.mockRestore();
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  }
});
