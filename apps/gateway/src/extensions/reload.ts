import type { GatewayConfig } from "@yoplai/shared";
import { loadConfig, reloadConfig, setLoadedConfig } from "../config/index.js";
import { resolveStartupConfig } from "../config/validate.js";
import { reconcileExternal, withExtensionMutation } from "./registry.js";

/** Read and publish the config under the extension mutation lock. Roll back a supplied write if reload fails. */
export async function reloadAfterExtensionWrite(
  verify?: () => Promise<void>,
  write?: () => Promise<(() => Promise<void>) | undefined>,
): Promise<GatewayConfig> {
  return withExtensionMutation(async () => {
    const previous = verify || write ? loadConfig() : undefined;
    const rollback = await write?.();
    try {
      const reloaded = await resolveStartupConfig(reloadConfig());
      setLoadedConfig(reloaded);
      await verify?.();
      try {
        await reconcileExternal(reloaded);
      } catch (error) {
        if (write) throw error;
        console.warn(
          `[extensions] runtime reconcile after enable failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      return reloaded;
    } catch (error) {
      try {
        if (rollback) {
          await rollback();
          reloadConfig();
        }
      } finally {
        if (previous) setLoadedConfig(previous);
      }
      throw error;
    }
  }, true);
}
