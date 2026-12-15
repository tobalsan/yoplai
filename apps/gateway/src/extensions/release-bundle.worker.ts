import { parentPort, workerData } from "node:worker_threads";

const { indexPath, key } = workerData as { indexPath: string; key: string };
const { importExternalExtension } = import.meta.url.endsWith(".ts")
  ? await (await import("tsx/esm/api")).tsImport("@mage/shared", import.meta.url) as typeof import("@mage/shared")
  : await import("@mage/shared");
const extension = await importExternalExtension(indexPath, key);
parentPort!.postMessage(extension.id);
