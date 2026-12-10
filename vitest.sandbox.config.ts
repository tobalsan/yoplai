import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import base from "./vitest.config.js";

const sandboxGlobalSetup = fileURLToPath(new URL("./vitest.sandbox.global-setup.ts", import.meta.url));

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["apps/gateway/test/durable-env.sandbox.ts", "apps/gateway/test/durable-crash.sandbox.ts"],
    fileParallelism: false,
    globalSetup: [sandboxGlobalSetup],
  },
});
