import { it } from "vitest";
import { runCatalogRuntimeFixture } from "../test-utils/catalog-runtime.js";

// The other half of the catalog reconciliation modes; see release-catalog-runtime.test.ts.
it.each(["watch-race", "fork-race", "nested-write", "ownership", "rename", "double-rename", "recovery-routes", "bundles", "selection", "owners"])("reconciles catalog changes through the HTTP app: %s", (mode) => runCatalogRuntimeFixture(mode), 20_000);

it("ends a stalled bundle check and permits the next install", () => runCatalogRuntimeFixture("bundle-timeout", 50_000, { YOPLAI_EXTENSION_CHECK_TIMEOUT_MS: "1000" }), 55_000);
