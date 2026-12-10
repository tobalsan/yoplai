import fs from "node:fs";
import path from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Test file durations in milliseconds, measured on a 2-vCPU CI runner. Refresh them with
 * `node scripts/update-test-durations.mjs <vitest-json-report...>`; a file missing from the table counts as the median.
 */
const table = JSON.parse(fs.readFileSync(new URL("./vitest.durations.json", import.meta.url), "utf8")) as {
  medianMs: number;
  files: Record<string, number>;
};

/**
 * Splits test files into shards of equal measured duration instead of Vitest's hash-based split, which handed one
 * shard 884 s of tests and another 416 s. Longest-processing-time packing: each file in turn joins the lightest shard.
 * Only `--shard` triggers it; a plain `vitest run` just gets the slow files first.
 */
export class BalancedSequencer extends BaseSequencer {
  private relativePath(spec: TestSpecification): string {
    return path.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
  }

  private duration(spec: TestSpecification): number {
    return table.files[this.relativePath(spec)] ?? table.medianMs;
  }

  private failed(spec: TestSpecification): number {
    return this.ctx.cache.getFileTestResults(`${spec.project.name}:${this.relativePath(spec)}`)?.failed ? 1 : 0;
  }

  private byDuration(a: TestSpecification, b: TestSpecification): number {
    const diff = this.duration(b) - this.duration(a);
    if (diff !== 0) return diff;
    const pa = this.relativePath(a);
    const pb = this.relativePath(b);
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  }

  private byWeight(a: TestSpecification, b: TestSpecification): number {
    return this.failed(b) - this.failed(a) || this.byDuration(a, b);
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const shards = Array.from({ length: count }, () => ({ total: 0, files: [] as TestSpecification[] }));
    for (const spec of [...files].sort((a, b) => this.byDuration(a, b))) {
      const lightest = shards.reduce((lightest, shard) => (shard.total < lightest.total ? shard : lightest));
      lightest.total += this.duration(spec);
      lightest.files.push(spec);
    }
    return shards[index - 1].files;
  }

  /** Slow files first, so a long file does not start last and extend the shard on its own. */
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) => this.byWeight(a, b));
  }
}
