// Refreshes vitest.durations.json, the input of the balanced shard split (vitest.sequencer.ts), from Vitest JSON
// reports, one per shard or one for a whole run: pnpm exec vitest run --shard=i/n --reporter=json --outputFile=<file>
// Durations should come from a CI runner: a fast local machine ranks subprocess-heavy files lower than CI does.
// Usage: node scripts/update-test-durations.mjs <report.json> [more-report.json ...]
import fs from "node:fs";
import path from "node:path";

const tablePath = path.resolve(import.meta.dirname, "../vitest.durations.json");
const table = JSON.parse(fs.readFileSync(tablePath, "utf8"));
const root = process.cwd();
const updated = new Set();
for (const report of process.argv.slice(2)) {
  const { testResults } = JSON.parse(fs.readFileSync(report, "utf8"));
  for (const file of testResults) {
    // A failed file stopped early, so its duration would understate the work.
    if (file.status !== "passed") continue;
    const name = path.relative(root, file.name);
    table.files[name] = Math.max(1, Math.round(file.endTime - file.startTime));
    updated.add(name);
  }
}
const durations = Object.values(table.files).sort((a, b) => a - b);
table.medianMs = durations[Math.floor(durations.length / 2)];
table.files = Object.fromEntries(Object.entries(table.files).sort(([a], [b]) => a.localeCompare(b)));
fs.writeFileSync(tablePath, JSON.stringify(table, null, 2) + "\n");
console.log(`${updated.size} files updated, ${Object.keys(table.files).length} in ${path.relative(root, tablePath)}, median ${table.medianMs} ms`);
