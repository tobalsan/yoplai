import { defineConfig } from "vitest/config";
import base from "./vitest.config.js";

export default defineConfig({
  ...base,
  test: { ...base.test, include: ["apps/gateway/test/durable-env.sandbox.ts", "apps/gateway/test/durable-crash.sandbox.ts"], fileParallelism: false },
});
