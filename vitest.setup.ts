import { registerOAuthProvider } from "./packages/shared/src/oauth/providers.js";
import { googleProvider, zendeskProvider } from "./packages/shared/src/oauth/__tests__/providers.fixture.js";

// Tests isolate config via HOME (vitest.global-setup.ts gives the run an empty one).
// Yoplai variables inherited from the shell, as when the suite runs inside a Yoplai
// agent, would point tests at the real user config, gateway ports and desktop mode.
// The deprecated AIHUB_ names outrank the home directory too (packages/shared/src/config-path.ts),
// so a test writing settings.json would overwrite a real legacy installation.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("YOPLAI_") || name.startsWith("AIHUB_")) delete process.env[name];
}

// Providers now ship with extensions; tests exercising the OAuth flow use fixtures.
registerOAuthProvider(googleProvider);
registerOAuthProvider(zendeskProvider);

// Set by Vitest's jsdom environment (the web tests).
const dom = (globalThis as { jsdom?: { window: Window } }).jsdom;

if (dom) {
  // Node 25 and later define their own localStorage and sessionStorage, and Vitest
  // keeps globals that already exist. jsdom only accepts its own Storage objects.
  for (const name of ["localStorage", "sessionStorage"] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, value: dom.window[name] });
  }

  // jsdom pages live at http://localhost:3000, where a developer's running Yoplai
  // listens. A web test that does not stub WebSocket gets one that never connects.
  class InertWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;
    readyState = 0;
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose = null;
    constructor(readonly url: string | URL) {
      super();
    }
    send(): void {}
    close(): void {
      this.readyState = 3;
    }
  }
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: InertWebSocket });

  // Lazy Solid routes compile on demand in Vitest; under parallel shard load a
  // first dynamic import can exceed Testing Library's 1000 ms default.
  const { configure } = await import("@testing-library/dom");
  configure({ asyncUtilTimeout: 5_000 });
}

const hasUsableLocalStorage =
  typeof globalThis.localStorage !== "undefined" &&
  typeof globalThis.localStorage.getItem === "function" &&
  typeof globalThis.localStorage.setItem === "function";

if (!hasUsableLocalStorage) {
  const store = new Map<string, string>();

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return store.size;
      },
      clear() {
        store.clear();
      },
      getItem(key: string) {
        return store.get(key) ?? null;
      },
      key(index: number) {
        return Array.from(store.keys())[index] ?? null;
      },
      removeItem(key: string) {
        store.delete(key);
      },
      setItem(key: string, value: string) {
        store.set(key, String(value));
      },
    },
  });
}
