import { it } from "vitest";
import { runCatalogRuntimeFixture } from "../test-utils/catalog-runtime.js";

// Catalog-installed CLI runtimes; see release-catalog-runtime.test.ts for the reconciliation modes.
it("publishes an unconfigured catalog runtime to the Device picker until removal", () => runCatalogRuntimeFixture("runtime-default"), 30_000);

it("installs a CLI runtime from onboarding, hides it without uninstalling, and agrees with the catalog page", () => runCatalogRuntimeFixture("onboarding-runtime"), 30_000);

it("reads bounded runtime status and lets only a superadmin save or clear the binary path", () => runCatalogRuntimeFixture("runtime-settings", 25_000), 30_000);

it("rolls back runtime id conflicts without affecting the installed extension", () => runCatalogRuntimeFixture("runtime-conflicts"), 30_000);

it("streams a web turn, writes one answer to history and resumes the native session after restart", () => runCatalogRuntimeFixture(["runtime-chat", "runtime-restart"]), 40_000);

it("logs an invalid runtime agent at startup and refuses only that agent's turns", () => runCatalogRuntimeFixture("runtime-invalid"), 30_000);

it.each(["runtime-update", "runtime-remove"])("keeps the active runtime for queue and Stop across %s", (mode) => runCatalogRuntimeFixture(mode), 30_000);

it("shows branded extension errors through the chat callback, including deferred desktop turns", () => runCatalogRuntimeFixture("runtime-failures"), 30_000);

it("reports a rejected delivery to a late handle and accepts the next turn", () => runCatalogRuntimeFixture("runtime-queue-failure"), 30_000);
