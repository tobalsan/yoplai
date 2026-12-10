// Refreshes vitest.durations.json, the input of the balanced shard split (vitest.sequencer.ts), from Vitest JSON
// reports, one per shard or one for a whole run: pnpm exec vitest run --shard=i/n --reporter=json --outputFile=<file>
// Durations should come from a CI runner: a fast local machine ranks subprocess-heavy files lower than CI does.
// Usage: node scripts/update-test-durations.mjs [--root <checkout root the reports came from>] <report.json> [more-report.json ...]
// A report from another machine or checkout needs --root, for instance /home/runner/work/yoplai/yoplai on GitHub Actions.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** The checkout root of the reports and the report files; the root defaults to the current directory. */
export function parseArgs(argv) {
  const options = { root: process.cwd(), reports: [] };
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] !== "--root") {
      options.reports.push(argv[index]);
      continue;
    }
    options.root = argv[++index];
    if (!options.root) throw new Error("--root needs the checkout root the reports came from.");
  }
  return options;
}

/** The table key of a report file, as vitest.sequencer.ts derives it: relative to the checkout root, `/` separated. */
function durationKey(report, file, root) {
  const key = path.relative(root, file.name.replaceAll("\\", "/")).replaceAll("\\", "/");
  if (!key || key === ".." || key.startsWith("../") || path.isAbsolute(key)) {
    throw new Error(
      `${file.name} (${report}) lies outside the checkout root ${path.resolve(root)}. Pass --root with the checkout root the reports came from.`
    );
  }
  return key;
}

/**
 * A new table with the passed files of the reports, keyed like the sequencer does. It throws before changing anything
 * when a report file lies outside the root, since such a key would never match a test of this checkout.
 */
export function importReports(table, reports, root = process.cwd()) {
  const files = { ...table.files };
  let updated = 0;
  for (const { report, testResults } of reports) {
    for (const file of testResults) {
      // A failed file stopped early, so its duration would understate the work.
      if (file.status !== "passed") continue;
      files[durationKey(report, file, root)] = Math.max(1, Math.round(file.endTime - file.startTime));
      updated++;
    }
  }
  const durations = Object.values(files).sort((a, b) => a - b);
  // Code point order, unlike localeCompare, gives the same table on every machine (the CI runner may have no locale).
  const byKey = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    updated,
    table: {
      ...table,
      medianMs: durations[Math.floor(durations.length / 2)],
      files: Object.fromEntries(Object.entries(files).sort(byKey)),
    },
  };
}

function main(argv) {
  const { root, reports } = parseArgs(argv);
  const tablePath = path.resolve(import.meta.dirname, "../vitest.durations.json");
  const table = JSON.parse(fs.readFileSync(tablePath, "utf8"));
  const loaded = reports.map((report) => ({ report, ...JSON.parse(fs.readFileSync(report, "utf8")) }));
  const { updated, table: next } = importReports(table, loaded, root);
  fs.writeFileSync(tablePath, JSON.stringify(next, null, 2) + "\n");
  console.log(`${updated} files updated, ${Object.keys(next.files).length} in ${path.relative(process.cwd(), tablePath)}, median ${next.medianMs} ms`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
