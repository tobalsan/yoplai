import { configDefaults, defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import solid from "vite-plugin-solid";
import { BalancedSequencer } from "./vitest.sequencer.js";

const sharedSrc = fileURLToPath(
  new URL("./packages/shared/src/index.ts", import.meta.url)
);
const sharedSrcDir = fileURLToPath(
  new URL("./packages/shared/src/", import.meta.url)
);
const setupFile = fileURLToPath(new URL("./vitest.setup.ts", import.meta.url));
const globalSetupFile = fileURLToPath(new URL("./vitest.global-setup.ts", import.meta.url));

// Extension source directories (for vitest to use src/ instead of dist/)
const extSrc = (name: string, file = "index.ts") =>
  fileURLToPath(new URL(`./packages/extensions/${name}/src/${file}`, import.meta.url));

export default defineConfig({
  plugins: [solid({ hot: false })],
  resolve: {
    alias: [
      { find: /^solid-js\/web$/, replacement: "solid-js/web/dist/web.js" },
      { find: /^solid-js\/store$/, replacement: "solid-js/store/dist/store.js" },
      { find: /^solid-js$/, replacement: "solid-js/dist/solid.js" },
      {
        find: /^@yoplai\/shared\/(.+)$/,
        replacement: `${sharedSrcDir}$1.ts`,
      },
      { find: "@yoplai/shared", replacement: sharedSrc },
      // Extension aliases — keep vitest using src/ to avoid dist/ singleton splits
      { find: "@yoplai/extension-human-chat", replacement: extSrc("human-chat") },
      { find: "@yoplai/extension-heartbeat", replacement: extSrc("heartbeat") },
      { find: "@yoplai/extension-scheduler", replacement: extSrc("scheduler") },
      { find: "@yoplai/extension-langfuse", replacement: extSrc("langfuse") },
      { find: "@yoplai/extension-discord", replacement: extSrc("discord") },
      { find: "@yoplai/extension-slack", replacement: extSrc("slack") },
      { find: "@yoplai/extension-mattermost", replacement: extSrc("mattermost") },
      { find: "@yoplai/extension-telegram", replacement: extSrc("telegram") },
      { find: "@yoplai/extension-irc", replacement: extSrc("irc") },
      { find: "@yoplai/extension-threadit", replacement: extSrc("threadit") },
      { find: "@yoplai/extension-webhooks", replacement: extSrc("webhooks") },
      { find: /^@yoplai\/extension-multi-user\/isolation$/, replacement: extSrc("multi-user", "isolation.ts") },
      { find: /^@yoplai\/extension-multi-user\/middleware$/, replacement: extSrc("multi-user", "middleware.ts") },
      { find: /^@yoplai\/extension-multi-user\/runtime-state$/, replacement: extSrc("multi-user", "runtime-state.ts") },
      { find: "@yoplai/extension-multi-user", replacement: extSrc("multi-user") },
      { find: /^@yoplai\/extension-projects\/profiles\/resolver$/, replacement: extSrc("projects", "profiles/resolver.ts") },
      { find: "@yoplai/extension-projects", replacement: extSrc("projects") },
      { find: "@yoplai/extension-board", replacement: extSrc("board") },
      { find: "@yoplai/extension-subagents", replacement: extSrc("subagents") },
    ],
  },
  test: {
    globals: true,
    environment: "node",
    include: ["**/*.test.ts", "**/*.test.tsx"],
    // The desktop package script writes a gateway copy and the app bundle here.
    exclude: [...configDefaults.exclude, "apps/desktop/build/**", "apps/desktop/release/**"],
    globalSetup: [globalSetupFile],
    setupFiles: [setupFile],
    fileParallelism: true,
    // 2-vCPU CI runners thrash when 4 workers run heavy gateway-boot files together.
    maxWorkers: process.env.CI ? 2 : 4,
    minWorkers: 1,
    testTimeout: 15_000,
    environmentMatchGlobs: [["apps/web/src/**/*.test.tsx", "jsdom"]],
    // `--shard` splits files by measured duration (vitest.durations.json) instead of by path hash.
    sequence: { sequencer: BalancedSequencer },
    deps: {
      inline: ["solid-js", "solid-js/web", "@solidjs/router"],
    },
  },
});
