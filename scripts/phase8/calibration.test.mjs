// Synthetic fixtures only. No graders, API calls or private inputs.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADVISOR_DATASET_VERSION, loadAdvisorCases } from "../../agent/evals/cases/index.ts";
import { buildReport, hashGoldenSet, publicReport, SCORER_VERSION } from "../../agent/evals/report.ts";
import { assess, prepare, run } from "./calibration.mjs";

function fixture(split = "development", eligible = 95, repetition = 1, expectedRepetitions = 1) {
  const cases = loadAdvisorCases(split);
  const asOf = "2026-11-30T16:00:00Z";
  const rows = cases.map((c, i) => ({
    id: c.id, category: c.category, question: c.question, rubric: c.rubric,
    evaluationTime: new Date(asOf).toISOString(), signedInAdvisorId: c.advisor_id, answerText: "Example " + i + " run " + repetition,
    toolEvidence: [], toolCalls: [], seenRowIds: [], errored: i >= eligible,
    durationMs: 10, costUsd: .01, judgeCostUsd: .01, inputTokens: 20, outputTokens: 20,
    toolChoiceScore: 1, recallScore: 1, recallRequirements: 1,
    judgeScore: 4, judgeSpread: 0, judgeCitationsValid: true, citationsValid: false,
    judgeSamples: [{ score: 4, citationsValid: true, explanation: "Private verdict" }],
  }));
  return buildReport(rows, "private-model", {
    suite: "advisor", goldenSetHash: hashGoldenSet(cases), split, scope: "full", asOf,
    datasetVersion: split === "expanded" ? "advisor-4d.1" : ADVISOR_DATASET_VERSION,
    expectedCaseIds: rows.map(r => r.id), repetition, expectedRepetitions, runId: "private-run",
    judgeN: 1, agentVersion: "agent", judgeModel: "judge", judgePromptVersion: "1",
    seedHash: "fixture", evaluatorVersion: "fixture", scorerVersion: SCORER_VERSION,
    costScope: "agent_only", latencyScope: "agent_only",
  });
}
const raw = report => Buffer.from(JSON.stringify(report));
function mockLabels(blank) {
  const labels = structuredClone(blank);
  labels.reviewer = { id: "synthetic-test-only", human: true, gradedIndependently: true, blinded: true };
  for (const r of labels.reviews) Object.assign(r, { score: 4, citationsValid: true, notes: "fixture" });
  return labels;
}

test("expanded reports yield a blank, blinded sample and match the raw judge verdict", () => {
  const bytes = [raw(fixture("expanded"))];
  const { blank, manifest } = prepare(bytes);
  assert.equal(blank.reviews.length, 40);
  assert.doesNotMatch(JSON.stringify(blank), /judgeScore|private-model|private-run|Private verdict/);
  assert.ok(blank.reviews.every(r => r.score === null && r.citationsValid === null && !r.abstain));
  const empty = assess(bytes, manifest, blank);
  assert.equal(empty.status, "incomplete");
  assert.equal(empty.missing, 40);
  const result = assess(bytes, manifest, mockLabels(blank));
  assert.equal(result.status, "minimum_met");
  assert.equal(result.decision.exact, 40);
  assert.equal(result.citation.exact, 40);
  assert.match(result.provenance, /unverified/);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-test-only|Example |fixture/);
});

test("no duplicate cases across repeats, no pilot or held-out data", () => {
  const batch = n => [1, 2, 3].map(i => raw(fixture("development", n, i, 3)));
  assert.equal(prepare(batch(29)).blank, undefined);
  const { blank } = prepare(batch(31));
  assert.equal(blank.reviews.length, 31);
  assert.equal(new Set(blank.reviews.map(r => r.evidence.question)).size, 31);
  assert.throws(() => prepare(batch(31).slice(1)));
  const pilot = fixture();
  pilot.metadata.scope = "partial";
  assert.throws(() => prepare([raw(pilot)]));
  assert.throws(() => prepare([raw(fixture("heldout"))]));
  assert.throws(() => prepare([raw(publicReport(fixture()))]));
});

test("reject missing, changed or inconsistent private evidence and raw judge votes", () => {
  for (const mutate of [
    r => { delete r.judgeSamples; }, r => { r.judgeSamples = []; },
    r => { r.judgeSamples[0].score = 5; }, r => { r.judgeSamples[0].citationsValid = false; },
    r => { r.judgeCitationsValid = false; }, r => { r.question = "altered"; },
    r => { r.signedInAdvisorId = "different"; }, r => { r.evaluationTime = "2026-11-30T16:01:00.000Z"; },
  ]) {
    const report = fixture();
    mutate(report.results[0]);
    assert.throws(() => prepare([raw(report)]));
  }
});

test("report bytes, labels, evidence and human declarations are checked", () => {
  const bytes = [raw(fixture())];
  const { blank, manifest } = prepare(bytes, 30);
  assert.throws(() => assess([Buffer.concat([bytes[0], Buffer.from("\n")])], manifest, blank));
  for (const mutate of [
    s => { s.reviewer.human = false; }, s => { s.reviewer.blinded = false; },
    s => { s.reviewer.gradedIndependently = false; }, s => { s.reviewer.id = " "; },
    s => { s.reviews[0].notes = ""; }, s => { s.reviews[0].evidence.answer = "altered"; },
    s => { s.reviews[0].score = null; }, s => { s.requested = 31; },
    s => { s.reviews[0] = s.reviews[1]; },
  ]) {
    const labels = mockLabels(blank);
    mutate(labels);
    assert.throws(() => assess(bytes, manifest, labels));
  }
});

test("count missing and abstentions separately and require 30 distinct completed cases", () => {
  const bytes = [raw(fixture())];
  const { blank, manifest } = prepare(bytes, 31);
  const labels = mockLabels(blank);
  const abstain = i => Object.assign(labels.reviews[i], { score: null, citationsValid: null, abstain: true });
  abstain(0);
  assert.equal(assess(bytes, manifest, labels).status, "minimum_met");
  abstain(1);
  assert.equal(assess(bytes, manifest, labels).status, "incomplete");
  labels.reviews.pop();
  const result = assess(bytes, manifest, labels);
  assert.equal(result.graded, 28);
  assert.equal(result.missing, 1);
  assert.equal(result.abstained, 2);
});

test("CLI creates a private coordinator sidecar and refuses to overwrite either output", t => {
  const root = mkdtempSync(join(tmpdir(), "phase8-calibration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, "run.json"), out = join(root, "blank.json"), labels = join(root, "copy.json");
  writeFileSync(input, raw(fixture()));
  const args = ["blind", "--out", out, "--count", "30", input];
  const preview = run(args);
  assert.equal(preview.sampled, 30);
  assert.throws(() => run(args));
  const sheet = JSON.parse(readFileSync(out, "utf8"));
  writeFileSync(labels, JSON.stringify(mockLabels(sheet)));
  const result = run(["calibrate", "--manifest", out + ".manifest.json", "--labels", labels, input]);
  assert.equal(result.manifestSha256, preview.manifestSha256);
  assert.equal(result.labelsSha256, createHash("sha256").update(readFileSync(labels)).digest("hex"));
  assert.equal(result.distinctGradedCases, 30);
});
