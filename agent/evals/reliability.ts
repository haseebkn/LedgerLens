import { sourceVersions } from "./version.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { hasModelPricing } from "../src/lib/usage.js";
import { installEvalBudget } from "./budget/index.js";
import { ADVISOR_DATASET_VERSION, advisorStratum, HELDOUT_MANIFEST, loadAdvisorCases, selectAdvisorSubset } from "./cases/index.js";
import { loadBook, localDatabase, prepareDocument, withIsolatedBook } from "./isolated-book.js";
import { buildReport, DEFAULT_THRESHOLDS, evaluateGate, hashGoldenSet, publicReport, SCORER_VERSION } from "./report.js";
import { summarizeRuns } from "./statistics/index.js";
import { loadGoldenSet, type CaseResult, type EvalReport, type GoldenCase } from "./types.js";

const BASELINE_HASH = "d41a6bb581d8635efc732cdf7462afdda298018db775dda3cf9832fbc7c25a21";
const AS_OF = HELDOUT_MANIFEST.asOf + "T16:00:00Z";

function positive(text: string | undefined, name: string) {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!/^\d+(?:\.\d+)?$/.test(text) || !Number.isFinite(value) || value <= 0) {
    throw new Error(`--${name} requires a positive number`);
  }
  return value;
}

export function planEvaluation(args: string[]) {
  const { values } = parseArgs({ args, options: {
    split: { type: "string", default: "baseline" }, repetitions: { type: "string" },
    "judge-n": { type: "string", default: "1" }, subset: { type: "string" },
    "budget-usd": { type: "string" }, "max-p95-ms": { type: "string" }, "max-case-usd": { type: "string" },
    live: { type: "boolean" }, gate: { type: "boolean" }, "check-book": { type: "boolean" },
  } });
  const split = values.split;
  if (split !== "baseline" && split !== "development" && split !== "expanded" && split !== "heldout") {
    throw new Error("Choose --split baseline, development, expanded or heldout.");
  }
  const budget = positive(values["budget-usd"], "budget-usd");
  if (values.live && !budget) throw new Error("--live requires an explicit --budget-usd for the entire batch.");
  if (values.live && !values.gate) throw new Error("Reliability runs require --gate.");
  const subset = positive(values.subset, "subset");
  if (subset && split !== "development" && split !== "expanded") throw new Error("Only development cases may be sampled.");
  const repetitions = positive(values.repetitions, "repetitions") ?? (split === "baseline" || subset ? 1 : 3);
  if (repetitions !== 1 && repetitions !== 3) throw new Error("Use one or three agent repetitions.");
  const judgeN = positive(values["judge-n"], "judge-n")!;
  if (judgeN !== 1 && judgeN !== 3) throw new Error("Use one or three judge samples per answer.");
  const full = split === "baseline" ? loadGoldenSet(join(import.meta.dirname, "advisor-golden.jsonl")) : loadAdvisorCases(split);
  const cases = subset ? selectAdvisorSubset(full, subset) : full;
  const goldenSetHash = hashGoldenSet(cases);
  if (split === "baseline" && goldenSetHash !== BASELINE_HASH) throw new Error("The original 32 cases changed.");
  return {
    split, cases, goldenSetHash, repetitions, judgeN, budget, live: !!values.live,
    gate: !!values.gate, checkBook: !!values["check-book"], partial: cases.length !== full.length,
    thresholds: { ...DEFAULT_THRESHOLDS, maxP95Ms: positive(values["max-p95-ms"], "max-p95-ms"),
      maxCaseUsd: positive(values["max-case-usd"], "max-case-usd") },
  } as const;
}


function save(directory: string, name: string, data: unknown) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, name + ".json"), JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

type Plan = ReturnType<typeof planEvaluation>;
type Meter = ReturnType<typeof installEvalBudget>["snapshot"];

/** Checkpoint each answer privately. An interrupted trial must never look like a completed repetition. */
export async function runBatch(plan: Plan, settings: {
  reportsDir: string; runId: string; agentVersion: string; evaluatorVersion: string; seedHash: string;
  model: string; judgeModel: string; judgePromptVersion: string; stopOnError?: boolean;
}, execute: (c: GoldenCase) => Promise<CaseResult>, snapshot: Meter) {
  const { reportsDir, runId, model, agentVersion, seedHash, judgeModel, judgePromptVersion } = settings;
  const privateDir = join(reportsDir, "private", runId);
  const publicDir = join(reportsDir, "reliability", runId);
  const reports: EvalReport[] = [];
  const gates = [];
  try {
    for (let repetition = 1; repetition <= plan.repetitions; repetition++) {
      const results: CaseResult[] = [];
      for (const [index, c] of plan.cases.entries()) {
        const before = snapshot();
        const result = await execute(c);
        const after = snapshot();
        // Include all billed requests, including retries and judge failures, without per-call rounding.
        result.costUsd = after.agentUsd - before.agentUsd;
        result.judgeCostUsd = after.judgeUsd - before.judgeUsd;
        result.stratum = advisorStratum(c);
        save(join(privateDir, "checkpoints"), `${repetition}-${index + 1}`, result);
        const invalidMeter = after.stopped || after.reservedUsd > 0 || after.requests === before.requests ||
          (!result.errored && (result.costUsd <= 0 || result.judgeCostUsd <= 0));
        if (settings.stopOnError && (invalidMeter || result.errored)) {
          // Redacted codes, so a stop can be diagnosed without the private reply.
          const judgeRejections = (result.judgeSamples ?? []).flatMap(s => "error" in s ? s.rejections ?? [] : []);
          const interrupted = { complete: false, schedule: "incomplete", expected: plan.repetitions,
            recorded: reports.length, stoppedAt: { repetition, index: index + 1, stage: invalidMeter ? "meter" : result.errorStage,
              ...(judgeRejections.length && { judgeRejections }) },
            gates, budget: after, thresholds: plan.thresholds, overall: null };
          save(publicDir, "summary", interrupted);
          if (!invalidMeter) return interrupted;
        }
        if (invalidMeter) {
          throw new Error(after.reason ?? "Incomplete or unmetered case. See the private checkpoint.");
        }
        results.push(result);
      }
      const report = buildReport(results, model, {
        runId, repetition, expectedRepetitions: plan.repetitions, agentVersion, evaluatorVersion: settings.evaluatorVersion, seedHash, judgeModel, judgePromptVersion, suite: "advisor",
        split: plan.split, datasetVersion: plan.split === "expanded" ? "advisor-4d.1" : ADVISOR_DATASET_VERSION, asOf: AS_OF,
        expectedCaseIds: plan.cases.map(c => c.id),
        goldenSetHash: plan.goldenSetHash, scorerVersion: SCORER_VERSION, judgeN: plan.judgeN,
        scope: plan.partial ? "partial" : "full", costScope: "agent_only", latencyScope: "agent_only",
      });
      save(privateDir, "run-" + repetition, report);
      save(publicDir, "run-" + repetition, publicReport(report));
      reports.push(report);
      gates.push(evaluateGate(report, plan.thresholds));
      if (results.some(r => r.errored)) break;
    }
    if (reports.length !== plan.repetitions) {
      const incomplete = {complete:false, schedule:"incomplete", expected:plan.repetitions,
        recorded:reports.length, gates, budget:snapshot(), thresholds:plan.thresholds, overall:null};
      save(publicDir,"summary",incomplete);
      return incomplete;
    }
    const summary = { ...summarizeRuns(reports), gates, budget: snapshot(), thresholds: plan.thresholds,
      complete: reports.length === plan.repetitions && !reports.some(report => report.results.some(r => r.errored)) };
    save(publicDir, "summary", summary);
    return summary;
  } finally {
    save(publicDir, "budget", snapshot());
  }
}

async function main() {
  const plan = planEvaluation(process.argv.slice(2));
  const details = {
    split: plan.split, cases: plan.cases.length, repetitions: plan.repetitions,
    agentTurns: plan.cases.reduce((n, c) => n + 1 + (c.prior_questions?.length ?? 0), 0) * plan.repetitions,
    judgeCalls: plan.cases.length * plan.repetitions * plan.judgeN,
    caseHash: plan.goldenSetHash, live: plan.live, budget: plan.budget, asOf: AS_OF,
  };
  console.log(JSON.stringify(details));
  if (!plan.live && !plan.checkBook) return;
  const fixture = loadBook(process.env.ADVISOR_BOOK_PATH ?? join(import.meta.dirname, "../../.demo/advisor_book/book.json"));
  console.log(JSON.stringify({ seedHash: fixture.seedHash, ownedRows: fixture.rowOwners.size }));
  if (!plan.live) return;
  const summary = await executeEvaluation(plan, fixture, join(import.meta.dirname, "reports"), randomUUID());
  console.log(JSON.stringify({ overall: summary.overall, gates: summary.gates }));
  if (!summary.complete || summary.gates.some(g => !g.passed)) process.exitCode = 1;
}

// Run with one meter for the whole batch, including retries and the judge.
export async function executeEvaluation(plan: Plan, fixture: ReturnType<typeof loadBook>,
  reportsDir: string, runId: string, stopOnError = false, rehearsal?: typeof fetch) {
  if (plan.live === Boolean(rehearsal) || !plan.gate || !plan.budget) {
    throw new Error("Use a gated, budgeted live plan or a separate scripted rehearsal.");
  }
  const url = localDatabase(process.env.DATABASE_URL ?? "");
  if (!process.env.ANTHROPIC_API_KEY?.trim() || process.env.ANTHROPIC_BASE_URL || process.env.EMBEDDING_API_URL) {
    throw new Error("Requires the standard Anthropic endpoint, evaluation API key and local embeddings.");
  }
  const model = process.env.AGENT_MODEL ?? "claude-sonnet-5";
  const judgeModel = process.env.EVAL_JUDGE_MODEL?.trim();
  if (!judgeModel) throw new Error("Pin EVAL_JUDGE_MODEL explicitly before live evaluation.");
  if (![model, judgeModel].every(hasModelPricing)) throw new Error("Missing agent or judge pricing.");
  Object.assign(process.env, {
    AGENT_MODEL: model, AGENT_FALLBACK_MODEL: "", RETRIEVAL_MODE: "local", USER_TIME_ZONE: "America/St_Johns",
    DB_APP_ROLE: "ledgerlens_app", DB_RO_ROLE: "ledgerlens_ro", LOG_LEVEL: "error",
  });
  const original = globalThis.fetch;
  if (rehearsal) globalThis.fetch = rehearsal;
  const budget = installEvalBudget(plan.budget, { agent: model, judge: judgeModel }, plan.thresholds.maxCaseUsd);
  try {
    // The SDK binds fetch during construction. Both clients must be imported after metering begins.
    const { runEvalCase } = await import("./runner.js");
    const { JUDGE_PROMPT_VERSION, JUDGE_MODEL, judgeWithSpread } = await import("./scorers/judge.js");
    if (JUDGE_MODEL !== judgeModel) throw new Error("Judge model differs from run metadata.");
    const settings = { runId, reportsDir, stopOnError,
      ...sourceVersions(), seedHash: fixture.seedHash, model, judgeModel, judgePromptVersion: JUDGE_PROMPT_VERSION };
    console.log(JSON.stringify({ batch: settings.runId, model, judgeModel }));
    return await withIsolatedBook(url.href, fixture.book, withCase =>
      runBatch(plan, settings, c => {
        budget.beginCase();
        return withCase(async advisorPool => {
          await prepareDocument(advisorPool, fixture.book, c);
          return runEvalCase(c, {
            advisorPool, now: new Date(AS_OF), judgeN: plan.judgeN, firmId: fixture.book.firms[0]!.firm_id,
            rowOwners: fixture.rowOwners,
            judge: rehearsal ? (golden, answer, n, evidence) => judgeWithSpread(golden, answer, n, evidence, "rehearsal") : undefined,
          });
        });
      }, budget.snapshot));
  } catch {
    const reason = budget.snapshot().reason;
    if (reason) throw new Error("Evaluation interrupted. " + reason);
    throw new Error("Evaluation interrupted. Check the budget snapshot, database privileges and private checkpoints.");
  } finally {
    budget.restore();
    globalThis.fetch = original;
    console.log(JSON.stringify({ ...budget.snapshot(), simulated: !!rehearsal }));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    // SQL or provider errors may include records or request bodies.
    console.error(error instanceof Error ? error.message : "Evaluation failed during setup or execution.");
    process.exitCode = 2;
  });
}
