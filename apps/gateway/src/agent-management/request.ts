import { desktopEnabled } from "../desktop/guard.js";
import { getGatewayListener } from "../relay/state.js";
import { resolveSkillActor } from "../skills/context.js";
import { agentManagementPolicy } from "./policy.js";
import { readAgentManagementMode } from "./mode.js";
import { cliRuntimeAllowed, readCliRuntimesMode } from "./cli-runtimes.js";

export async function agentManagementRequest(multiUser: boolean, userId?: string) {
  const actor = await resolveSkillActor(userId);
  return {
    actor,
    multiUser,
    /** Whether this account may pick and use CLI runtimes (always true on a single-user gateway). */
    cliRuntimes: !multiUser || cliRuntimeAllowed(readCliRuntimesMode().mode, actor?.role),
    ...agentManagementPolicy({
      value: readAgentManagementMode().value,
      multiUser,
      desktop: desktopEnabled(),
      listenerAddress: getGatewayListener()?.address,
      actor,
    }),
  };
}
