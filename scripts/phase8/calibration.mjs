// Offline only. Keep the manifest with the coordinator. Give each reviewer
// a separate copy of the blank sheet, never the private run reports.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { ADVISOR_DATASET_VERSION, HELDOUT_MANIFEST, loadAdvisorCases } from "../../agent/evals/cases/index.ts";
import { hashGoldenSet } from "../../agent/evals/report.ts";
import { blindReviews, calibrate } from "../../agent/evals/statistics/calibration.ts";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const json = value => JSON.stringify(value, null, 2) + "\n";
class InputError extends Error {}
function requireInput(ok, message) {
  if (!ok) throw new InputError(message);
}

// Bind the complete private reports (including judge decisions) separately
// from the evidence IDs in the blinded sheet.
export function prepare(bytes, count = 40) {
  requireInput(Number.isInteger(count) && count >= 30 && count <= 50, "Request 30 to 50 answers.");
  requireInput(bytes.length >= 1 && bytes.length <= 3, "Supply all scheduled private runs.");
  const reports = bytes.map(raw => JSON.parse(raw));
  const split = reports[0].metadata?.split;
  requireInput(["expanded", "development"].includes(split), "Use a full development or expanded batch.");
  const cases = loadAdvisorCases(split);
  const byId = new Map(cases.map(c => [c.id, c]));
  const golden = hashGoldenSet(cases);
  const eligible = new Set();
  for (const { metadata: m, results } of reports) {
    requireInput(m.suite === "advisor" && m.split === split && m.scope === "full" &&
      m.datasetVersion === (split === "expanded" ? "advisor-4d.1" : ADVISOR_DATASET_VERSION) &&
      m.goldenSetHash === golden && results.length === cases.length &&
      m.asOf === HELDOUT_MANIFEST.asOf + "T16:00:00Z", "Report does not match the full frozen development split.");
    for (const row of results) {
      const c = byId.get(row.id);
      requireInput(c && row.question === c.question && row.rubric === c.rubric &&
        row.category === c.category && row.signedInAdvisorId === c.advisor_id && row.evaluationTime === new Date(m.asOf).toISOString(),
        "Private evidence does not match the benchmark.");
      if (row.errored) continue;
      const panel = row.judgeSamples;
      requireInput(Array.isArray(panel) && panel.length === m.judgeN &&
        panel.every(s => s && !("error" in s) && typeof s.citationsValid === "boolean") &&
        row.judgeCitationsValid === panel.every(s => s.citationsValid),
        "Missing or inconsistent raw judge panel.");
      eligible.add(row.id);
    }
  }
  // blindReviews validates every repetition, score, spread and aggregate. It
  // selects distinct cases first, so never request more than that population.
  const sample = blindReviews(reports, Math.max(30, Math.min(count, eligible.size)));
  if (eligible.size < 30) return { eligible: eligible.size };
  const blank = { ...sample, reviewer: { id: "", human: false, gradedIndependently: false, blinded: false } };
  const manifest = { version: 1, count, reportSha256: bytes.map(sha).sort(), blankSha256: sha(json(blank)) };
  return { eligible: eligible.size, reports, blank, manifest };
}

export function assess(bytes, manifest, labels) {
  const original = prepare(bytes, manifest.count);
  requireInput(original.manifest && isDeepStrictEqual(original.manifest, manifest),
    "Report bytes or original sheet binding changed.");
  const { reviewer, ...sheet } = labels;
  requireInput(sheet.requested === original.blank.requested, "Changed sample size.");
  const metrics = calibrate(original.reports, sheet);
  const submitted = metrics.graded + metrics.abstained > 0;
  if (submitted) {
    requireInput(typeof reviewer?.id === "string" && reviewer.id.trim() && reviewer.human === true &&
      reviewer.gradedIndependently === true && reviewer.blinded === true,
      "Require a reviewer ID and self-attestation of independent blinded human grading.");
    requireInput(sheet.reviews.every(r => (!r.abstain && r.score === null) || r.notes.trim()),
      "Include a reason for each grade or abstention.");
  }
  return {
    status: metrics.minimumGraded && metrics.missing === 0 ? "minimum_met" : "incomplete",
    provenance: submitted ? "self-attested human, identity unverified" : "no grades",
    ...metrics,
  };
}

export function run([command, ...args]) {
  const exporting = command === "blind";
  requireInput(exporting || command === "calibrate", "Choose blind or calibrate.");
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: exporting ? { out: { type: "string" }, count: { type: "string", default: "40" } }
      : { manifest: { type: "string" }, labels: { type: "string" } },
  });
  const bytes = positionals.map(p => readFileSync(p));
  if (exporting) {
    const { out } = values;
    requireInput(out && !existsSync(out) && !existsSync(out + ".manifest.json"),
      "Provide --out with a new private file path.");
    // Keep in-repository answer sheets in the ignored reports directory.
    const root = realpathSync(join(import.meta.dirname, "../.."));
    const dir = relative(root, realpathSync(dirname(out)));
    const privateDir = join("agent", "evals", "reports", "private");
    requireInput(isAbsolute(dir) || dir === ".." || dir.startsWith(".." + sep) ||
      dir === privateDir || dir.startsWith(privateDir + sep), "Use agent/evals/reports/private/ or an external private folder.");
    const { blank, manifest, eligible } = prepare(bytes, Number(values.count));
    if (!blank) return { status: "incomplete", eligible, minimum: 30 };
    const options = { flag: "wx", mode: 0o600 };
    writeFileSync(out + ".manifest.json", json(manifest), options);
    writeFileSync(out, json(blank), options);
    return { status: "blank", eligible, sampled: blank.reviews.length, manifestSha256: sha(json(manifest)) };
  }
  requireInput(values.manifest && values.labels, "Provide the original --manifest and a separate --labels copy.");
  const manifest = readFileSync(values.manifest), labels = readFileSync(values.labels);
  return { ...assess(bytes, JSON.parse(manifest), JSON.parse(labels)),
    manifestSha256: sha(manifest), labelsSha256: sha(labels) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = run(process.argv.slice(2));
    console.log(json(result).trimEnd());
    if (result.status === "incomplete") process.exitCode = 3;
  } catch (error) {
    // JSON syntax and schema errors can include private answers.
    console.error(error instanceof InputError ? error.message : "Invalid Phase 8 inputs or private file access.");
    process.exitCode = 2;
  }
}
