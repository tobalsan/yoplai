import fs from "node:fs";
import path from "node:path";
import { WebhookLastCallSchema, type WebhookLastCall } from "@mage/shared";
import { z } from "zod";
import { webhookSecretKey } from "./secrets.js";

const recordsSchema = z.record(WebhookLastCallSchema.extend({ requestId: z.string().optional() }));
type CallRecord = z.infer<typeof recordsSchema>[string];

export function createWebhookCallStore(dataDir: string, warn: (message: string) => void) {
  const file = path.join(dataDir, "webhook-calls.json");
  const temporary = `${file}.tmp`;
  const records = new Map<string, CallRecord>();
  try {
    const saved = recordsSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    for (const [key, record] of Object.entries(saved)) {
      records.set(key, record.outcome === "running" ? { at: record.at } : record);
    }
  } catch {
    warn("[webhooks] Could not read webhook-calls.json; starting with no last calls");
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(records)), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch {
      warn("[webhooks] Could not save webhook-calls.json");
    }
  }

  return {
    recordCall(agentId: string, name: string, record: CallRecord) {
      const key = webhookSecretKey(agentId, name);
      const previous = records.get(key);
      if (previous && previous.at > record.at) return;
      records.set(key, record);
      save();
    },
    settleCall(agentId: string, name: string, requestId: string, outcome: NonNullable<WebhookLastCall["outcome"]>, reason?: WebhookLastCall["reason"]) {
      const key = webhookSecretKey(agentId, name);
      const record = records.get(key);
      if (record?.requestId !== requestId) return;
      records.set(key, { at: record.at, outcome, ...(reason && { reason }) });
      save();
    },
    readCall(agentId: string, name: string): WebhookLastCall | undefined {
      const record = records.get(webhookSecretKey(agentId, name));
      if (!record) return undefined;
      const { at, outcome, reason } = record;
      return { at, ...(outcome && { outcome }), ...(reason && { reason }) };
    },
    forgetCall(agentId: string, name: string) {
      if (records.delete(webhookSecretKey(agentId, name))) save();
    },
  };
}

const stores = new Map<string, ReturnType<typeof createWebhookCallStore>>();

export function startWebhookCallStore(dataDir: string, warn: (message: string) => void) {
  const store = createWebhookCallStore(dataDir, warn);
  stores.set(dataDir, store);
  return store;
}

export function getWebhookCallStore(dataDir: string) {
  return stores.get(dataDir);
}

export function stopWebhookCallStore(dataDir: string) {
  stores.delete(dataDir);
}
