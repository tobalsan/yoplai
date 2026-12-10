import { it } from "vitest";
import { runCatalogRuntimeFixture } from "../test-utils/catalog-runtime.js";

// Each mode boots a real gateway process. The modes are spread over release-catalog-reconcile.test.ts and
// release-catalog-runtime-agents.test.ts so a CI shard, which cannot split a file, does not wait on all of them.
it.each(["success", "prefix", "restart", "status-race", "start", "stop", "config", "reload", "restore", "write-race"])("reconciles catalog changes through the HTTP app: %s", (mode) => runCatalogRuntimeFixture(mode), 20_000);
