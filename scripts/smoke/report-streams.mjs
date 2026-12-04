import { readFileSync } from "node:fs";
import { summarize } from "./load.mjs";

const rows = [];
const pooled = {};
for (const revision of ["before", "after"]) {
  const all = [];
  for (let round = 1; round <= 5; round++) {
    const { samples } = JSON.parse(readFileSync(`results/${revision}-${round}.json`, "utf8"));
    if (samples.length !== 20) throw new Error(`Incomplete ${revision} round ${round}`);
    for (const sample of samples) {
      if (typeof sample.error === "string") continue;
      if (!(Number.isFinite(sample.firstTokenMs) && Number.isFinite(sample.totalMs)
        && sample.firstTokenMs >= 0 && sample.totalMs >= sample.firstTokenMs)) {
        throw new Error(`Invalid timing in ${revision} round ${round}`);
      }
    }
    rows.push({ revision, round, summary: summarize(samples) });
    all.push(...samples);
  }
  pooled[revision] = summarize(all);
}

const env = process.env;
const run = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
console.log("# Advisor chat stream benchmark\n");
console.log("GitHub-hosted runner, scripted fake model: measures LedgerLens's own overhead, not Anthropic model latency.\n");
console.log(`Runner: ${env.BENCH_OS}, ${env.BENCH_CPUS} logical CPUs, ${env.BENCH_RAM_KIB} KiB RAM. [Workflow run](${run})\n`);
console.log(`Before: \`${env.BEFORE_SHA}\`. After: \`${env.AFTER_SHA}\`.\n`);
console.log("Both images were built first. Each seeded stack received one discarded 20-stream warm-up. Five measured pairs followed. Before ran first in rounds 1, 3 and 5; after ran first in rounds 2 and 4. The inactive stack was paused. Every request asked which clients hold MSFT through nginx. Each revision used the same scripted model and a 150-turn hourly limit.\n");
console.log("Timings are client-observed milliseconds from request start to the first nonempty text delta and to stream completion. Pooled medians use the midpoint of the two middle observations when needed. P95 uses nearest rank across successful streams. The error denominator includes every attempted stream. Timings in this report are rounded to the nearest millisecond after aggregation. The artifact retains unrounded per-request samples.\n");
function cells(s) {
  return [s.firstTokenMs.median, s.firstTokenMs.p95, s.totalMs.median, s.totalMs.p95]
    .map(value => value === null ? "n/a" : Math.round(value))
    .concat(`${s.failures}/${s.attempts} (${100 * s.errorRate}%)`).join(" | ");
}
const header = "TTFT median (ms) | TTFT p95 (ms) | Total median (ms) | Total p95 (ms) | Errors |";
console.log(`| Revision | ${header}\n|---|---:|---:|---:|---:|---:|`);
for (const [revision, result] of Object.entries(pooled)) console.log(`| ${revision} | ${cells(result)} |`);
console.log(`\n## Round spread\n\n| Round | Revision | ${header}\n|---:|---|---:|---:|---:|---:|---:|`);
const order = readFileSync("results/order.txt", "utf8").trim().split(/\r?\n/);
const measured = new Map(rows.map(row => [`${row.round} ${row.revision}`, row.summary]));
if (new Set(order).size !== rows.length || order.length !== rows.length) throw new Error("Incomplete round order");
for (const entry of order) {
  const summary = measured.get(entry);
  if (!summary) throw new Error(`Unexpected round: ${entry}`);
  const [round, revision] = entry.split(" ");
  console.log(`| ${round} | ${revision} | ${cells(summary)} |`);
}
