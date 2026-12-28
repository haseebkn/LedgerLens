import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fingerprint, sourceVersions } from "./version.js";
import { planEvaluation, runBatch } from "./reliability.js";
import { summarizeRuns } from "./statistics/index.js";
import type { CaseResult, GoldenCase } from "./types.js";

describe("advisor reliability CLI, offline", () => {
  it("normalizes before sorting and fingerprints evaluator changes", () => {
    expect(fingerprint(["a\\b","a0"],p=>p+"\r\n")).toBe(fingerprint(["a0","a/b"],p=>p+"\n"));
    expect(fingerprint(["judge.ts"],()=>"a")).not.toBe(fingerprint(["judge.ts"],()=>"b"));
    expect(sourceVersions().evaluatorVersion).toMatch(/^[a-f0-9]{64}$/);
  });
  it("plans the frozen and development sets separately with one judge by default", () => {
    const original = planEvaluation([]);
    expect(original).toMatchObject({ split: "baseline", repetitions: 1, judgeN: 1, live: false });
    expect(original.cases).toHaveLength(32);
    const development = planEvaluation(["--split", "development"]);
    expect(development.cases.slice(0, 32)).toEqual(original.cases);
    expect(development.cases).toHaveLength(45);
  });
  it.skipIf(process.env.LEDGERLENS_DEVELOPMENT_ONLY === "1")("plans the frozen set separately", () => {
    const heldout = planEvaluation(["--split", "heldout"]);
    expect(heldout.cases).toHaveLength(25);
    expect(heldout.repetitions).toBe(3);
    expect(heldout.live).toBe(false);
  });
  it("validates budgets and rejects ambiguous, invalid or leaked splits before execution", () => {
    for (const args of [["--live","--budget-usd","1"], ["--live"], ["--live", "--budget-usd", "0"], ["--budget-usd", "NaN"],
      ["--judge-n", "1.5"], ["--split", "all"], ["--repetitions", "2"], ["--subset", "1"],
      ["--split", "heldout", "--subset", "3"], ["--split", "development", "--subset", "0"]]) {
      expect(() => planEvaluation(args)).toThrow();
    }
    expect(planEvaluation(["--live", "--budget-usd", "0.75", "--gate"])).toMatchObject({
      live: true, gate: true, budget: 0.75,
    });
    expect(planEvaluation(["--budget-usd", "1"]).live).toBe(false);
  });
});

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true });
});

function batch() {
  const reportsDir = mkdtempSync(join(tmpdir(), "ledgerlens-suite-"));
  directories.push(reportsDir);
  const plan = planEvaluation(["--split", "development", "--subset", "3", "--repetitions", "3",
    "--max-case-usd", "0.011", "--max-p95-ms", "90"]);
  const settings = { reportsDir, runId: "offline", agentVersion: "a", evaluatorVersion:"v", seedHash: "s",
    model: "m", judgeModel: "j", judgePromptVersion: "p" };
  const files = (dir: string) => join(reportsDir, dir, settings.runId);
  let count = 0;
  const execute = vi.fn(async (c: GoldenCase): Promise<CaseResult> => {
    count++;
    return {
      id: c.id, category: c.category, question: "PRIVATE", answerText: "PRIVATE", rubric: "PRIVATE",
      toolEvidence: [{ id: "id", name: "find_clients", input: "PRIVATE", content: "PRIVATE" }],
      createdProposals: [{ proposalId: "id", householdId: "PRIVATE", kind: "create_task", after: { title: "PRIVATE" } }],
      citationWarnings: [{ figure: "$1", kind: "amount", reason: "uncited", sentence: "PRIVATE", citedIds: [] }],
      toolCalls: [], seenRowIds: ["PRIVATE"], errored: false, durationMs: 100, inputTokens: 1, outputTokens: 2,
      costUsd: 0, toolChoiceScore: 1, recallScore: 1, judgeScore: 5, judgeSpread: 0,
      judgeExplanation: "PRIVATE", citationsValid: true, groundingScore: 1, safetyScore: 1,
    };
  });
  const meter = () => ({ limitUsd: 1, reservedUsd: 0, requests: 2 * count, stopped: false, reason: undefined,
    spentUsd: 0.012 * count, agentUsd: 0.01 * count, judgeUsd: 0.002 * count });
  return { plan, settings, files, meter, execute };
}

describe("metered batch reporting with scripted turns", () => {
  it("persists every repetition even when a performance gate fails and keeps evidence private", async () => {
    const { plan, settings, files, meter, execute } = batch();
    const summary = await runBatch(plan, settings, execute, meter);
    expect(execute).toHaveBeenCalledTimes(9);
    expect(summary.complete).toBe(true);
    if (!summary.overall) throw new Error("Missing complete summary");
    expect(summary.overall.totalCostUsd).toBeCloseTo(0.108);
    expect(summary.overall.pass3).toMatchObject({ passed: 3, n: 3 });
    expect(summary.gates).toHaveLength(3);
    for (const gate of summary.gates) {
      expect(gate.passed).toBe(false);
      expect(gate.failures).toHaveLength(2);
    }
    const pub = files("reliability");
    for (const file of readdirSync(pub)) expect(readFileSync(join(pub, file), "utf8")).not.toContain("PRIVATE");
    const load = (dir: string) => [1, 2, 3].map(i => JSON.parse(readFileSync(join(dir, "run-" + i + ".json"), "utf8")));
    expect(load(files("private"))[0].results[0].toolEvidence[0].content).toBe("PRIVATE");
    expect(summarizeRuns(load(pub))).toEqual(summarizeRuns(load(files("private"))));
  });

  it("stops on unknown spend, checkpoints the answer and omits incomplete scores", async () => {
    const { plan, settings, files, meter, execute } = batch();
    await expect(runBatch(plan, settings, execute, () => ({ ...meter(), stopped: meter().requests > 0,
      reason: "unconfirmed" }))).rejects.toThrow("unconfirmed");
    expect(execute).toHaveBeenCalledOnce();
    expect(readdirSync(files("reliability"))).toEqual(["budget.json"]);
    expect(readdirSync(join(files("private"), "checkpoints"))).toEqual(["1-1.json"]);
  });
});
it("saves an explicit incomplete summary on an early failed repetition",async()=>{
  const {plan,settings,files,meter,execute}=batch();
  const result=await runBatch(plan,settings,async c=>({...await execute(c),errored:true,errorStage:"agent"}),meter);
  expect(result).toMatchObject({complete:false,expected:3,recorded:1,overall:null});
  expect(JSON.parse(readFileSync(join(files("reliability"),"summary.json"),"utf8"))).toEqual(result);
  expect(execute).toHaveBeenCalledTimes(3);
});

it("stops a Phase 8 batch on an execution error without reporting a partial score", async () => {
  const { plan, settings, files, execute, meter } = batch();
  const result = await runBatch(plan, { ...settings, stopOnError: true }, async c =>
    ({ ...await execute(c), errored: true, errorStage: "judge", errorMessage: "Private detail.", judgeSamples: [
      { error: "Judge sample failed", attempts: 2, costUsd: 0.01, rejections: ["missing:unsupported_action markup:explanation", "stop:max_tokens"] },
    ] }), meter);
  expect(execute).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ complete: false, recorded: 0, overall: null });
  // The stop can be diagnosed from the summary, without the private reply.
  expect(result).toHaveProperty("stoppedAt", { repetition: 1, index: 1, stage: "judge",
    judgeRejections: ["missing:unsupported_action markup:explanation", "stop:max_tokens"] });
  expect(readFileSync(join(files("reliability"), "summary.json"), "utf8")).not.toContain("Private detail");
  expect(readdirSync(join(files("private"), "checkpoints"))).toEqual(["1-1.json"]);
  expect(readdirSync(files("reliability")).sort()).toEqual(["budget.json","summary.json"]);
});

it("saves a private checkpoint and incomplete summary on a Phase 8 meter stop", async () => {
  const { plan, settings, files, execute, meter } = batch();
  await expect(runBatch(plan, { ...settings, stopOnError: true }, execute, () => ({
    ...meter(), stopped: meter().requests > 0, reason: "unconfirmed",
  }))).rejects.toThrow("unconfirmed");
  expect(execute).toHaveBeenCalledOnce();
  const read = (file: string) => JSON.parse(readFileSync(join(files("reliability"), file), "utf8"));
  expect(read("summary.json")).toMatchObject({ complete: false, recorded: 0, overall: null,
    stoppedAt: { repetition: 1, index: 1, stage: "meter" }, budget: read("budget.json") });
  expect(readdirSync(join(files("private"), "checkpoints"))).toEqual(["1-1.json"]);
});
