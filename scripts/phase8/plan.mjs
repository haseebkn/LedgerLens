import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advisorStratum, HELDOUT_MANIFEST } from "../../agent/evals/cases/index.ts";
import { planEvaluation } from "../../agent/evals/reliability.ts";
import { checkProviderAccess } from "../../agent/evals/budget/provider.ts";
import { SCORER_VERSION } from "../../agent/evals/report.ts";
import { sourceVersions } from "../../agent/evals/version.ts";
import { getModelPricing } from "../../agent/src/lib/usage.ts";

const schedules = {
  pilot: ["--split","expanded","--subset","16","--repetitions","1"],
  baseline: ["--split","baseline","--repetitions","1"],
  development: ["--split","expanded","--repetitions","3"],
  heldout: ["--split","heldout","--repetitions","3"],
};
export const model = "claude-sonnet-5";
const pinnedPilot = "56f356b5e62896f25be01fe20faa446cbe9ce1c98bd335313ce112a54b6b8d66";

export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export const serialize = value => JSON.stringify(value, null, 2) + "\n";
export const save = (file, value) => writeFileSync(file, serialize(value), { flag: "wx", mode: 0o600 });

export function schedule(stage, usd, live = false, maxCaseUsd) {
  if (!Object.hasOwn(schedules, stage)) throw new Error("Choose pilot, baseline, development or heldout.");
  if (!/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(usd) || !(Number(usd) > 0) ||
      !Number.isSafeInteger(Math.floor(Number(usd) * 1e9))) throw new Error("Supply a positive USD budget in cents or whole dollars.");
  const plan = planEvaluation([...schedules[stage], "--judge-n","1","--gate","--budget-usd",String(usd),
    ...(maxCaseUsd === undefined ? [] : ["--max-case-usd",String(maxCaseUsd)]),
    ...(live ? ["--live"] : [])]);
  if (stage === "pilot" && plan.goldenSetHash !== pinnedPilot) throw new Error("Pilot selection changed.");
  return plan;
}

// Bind spending, ordered questions, fixture, source versions and execution
// settings before the first request. No secrets or answer text in this file.
export function freeze(stage, usd, fixture, runId, maxCaseUsd) {
  const plan = schedule(stage, usd, false, maxCaseUsd);
  const source = ["plan.mjs","run.mjs","rehearsal.mjs","../disposable-postgres.mjs","../finish-cluster.mjs"];
  const ids = plan.cases.map(c => c.id);
  const strata = plan.cases.map(advisorStratum);
  return {
    schema: 2, stage, runId, budgetUsd: plan.budget, model, judgeModel: model,
    pricePerMillionUsd: getModelPricing(model, 0), ...sourceVersions(), scorer: SCORER_VERSION,
    launcher: Object.fromEntries(source.map(f => [f,digest(readFileSync(new URL(f,import.meta.url)))])),
    seedHash: fixture.seedHash, ownedRows: fixture.rowOwners.size, caseHash: plan.goldenSetHash,
    split: plan.split, ids, strata, repetitions: plan.repetitions, judgeN: plan.judgeN,
    turns: plan.repetitions * plan.cases.reduce((n,c) => n + 1 + (c.prior_questions?.length ?? 0), 0),
    judgeCalls: plan.repetitions * ids.length * plan.judgeN,
    documentCases: plan.cases.filter(c => c.document_fixture ||
      (c.category === "prompt_injection" && c.expected_row_ids.some(id => /^(note|email)_/.test(id)))).length,
    thresholds: plan.thresholds, asOf: HELDOUT_MANIFEST.asOf + "T16:00:00Z", gate: true, stopOnError: true,
  };
}

function validateApproval(root, expected, stage, usd, fixture, maxCaseUsd) {
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error("Expected the approved plan digest.");
  const bytes = readFileSync(join(root,expected + ".json"));
  if (digest(bytes) !== expected) throw new Error("Approval binding changed.");
  const {runId} = JSON.parse(bytes);
  if (!/^[a-f0-9-]{36}$/.test(runId)) throw new Error("Invalid plan ID.");
  const current = freeze(stage, usd, fixture, runId, maxCaseUsd);
  if (digest(serialize(current)) !== expected) throw new Error("Budget, stage, settings, software or data changed.");
  return current;
}

export async function claimApproval(root, expected, stage, usd, fixture, maxCaseUsd) {
  const marker = join(root, expected + ".started.json");
  const approved = validateApproval(root, expected, stage, usd, fixture, maxCaseUsd);
  if (existsSync(marker)) throw Object.assign(new Error("Plan already started."), {code:"EEXIST"});
  await checkProviderAccess(approved.model);
  // Recheck the binding after the network wait. Only the exclusive write
  // authorizes generation, even if two checks completed concurrently.
  const current = validateApproval(root, expected, stage, usd, fixture, maxCaseUsd);
  save(marker,{runId: current.runId, started:new Date().toISOString()});
  return current;
}
