import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { withLegacyEnv, type AgentConfig, type GatewayConfig } from "@mage/shared";
import { resolveAgentEnv, resolveWorkspaceDir } from "../config/index.js";
import { buildOnecliEnv, type OnecliEnv } from "../config/onecli.js";

const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE"] as const satisfies readonly (keyof OnecliEnv)[];

export function durableExtensionEnv(agent: AgentConfig, config: GatewayConfig) {
  const env = resolveAgentEnv(agent, config);
  for (const key of proxyKeys) delete env[key];
  return env;
}

export function durableReportEnv(agentId: string, origin?: { owner: string; ref: string }): Record<string, string | undefined> {
  return withLegacyEnv({
    MAGE_CONVERSATION_AGENT_ID: origin ? agentId : undefined,
    MAGE_CONVERSATION_OWNER_ID: origin?.owner,
    MAGE_CONVERSATION_REF: origin?.ref,
  });
}

export function durableShellEnv(agent: AgentConfig, config: GatewayConfig, origin?: { owner: string; ref: string }) {
  const proxy = buildOnecliEnv(config, agent.id);
  const shellEnv: NodeJS.ProcessEnv = durableExtensionEnv(agent, config);
  for (const key of proxyKeys) shellEnv[key] = proxy?.[key];
  Object.assign(shellEnv, durableReportEnv(agent.id, origin));
  return withLegacyEnv(shellEnv);
}

export function durableExecutionEnv(agent: AgentConfig, config: GatewayConfig, origin?: { owner: string; ref: string }) {
  return new NodeExecutionEnv({
    cwd: resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace),
    shellEnv: durableShellEnv(agent, config, origin),
  });
}
