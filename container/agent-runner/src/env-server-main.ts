import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { serveExecutionEnv } from "./env-server.js";

for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "FTP_PROXY"]) {
  for (const name of [key, key.toLowerCase()]) {
    if (process.env[name] === "") delete process.env[name];
  }
}

let deadline: NodeJS.Timeout | undefined;
function finishOnEof() {
  // Some filesystem calls can block in the kernel even after cancellation.
  deadline ??= setTimeout(() => process.exit(1), 2000).unref();
}
process.stdin.once("end", finishOnEof);
process.stdin.once("close", finishOnEof);
process.stdout.once("error", () => process.stdin.destroy());
try {
  await serveExecutionEnv(new NodeExecutionEnv({ cwd: process.cwd() }), process.stdin, process.stdout);
} finally {
  clearTimeout(deadline);
}
