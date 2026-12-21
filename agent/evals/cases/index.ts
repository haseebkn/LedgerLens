import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GoldenCaseSchema, loadGoldenSet, type GoldenCase } from "../types.js";

export const ADVISOR_DATASET_VERSION = "advisor-1.1.0";
export type AdvisorSplit = "development" | "expanded" | "heldout";

// This digest covers the source text, independent of report schema defaults and
// checkout line endings. A replacement benchmark requires a new version.
export const HELDOUT_MANIFEST = {
  version: ADVISOR_DATASET_VERSION,
  seed: 20261130,
  asOf: "2026-11-30",
  count: 25,
  sha256: "710d4001664bd0379cd8747aab2d30455b95a0b810c6c75e6917e28c191857b7",
} as const;

export function parseFrozenHoldout(source: string): GoldenCase[] {
  const normalized = source.replace(/\r\n/g, "\n").trimEnd();
  const digest = createHash("sha256").update(normalized).digest("hex");
  if (digest !== HELDOUT_MANIFEST.sha256) {
    throw new Error(`Frozen heldout dataset does not match ${HELDOUT_MANIFEST.version}`);
  }
  return normalized.split("\n").map(line => GoldenCaseSchema.parse(JSON.parse(line)));
}

/** Load only the requested split. Development never reads the held-out file. */
export function loadAdvisorCases(split: AdvisorSplit): GoldenCase[] {
  if (split === "expanded") {
    const extra = readFileSync(join(import.meta.dirname,"expansion.jsonl"),"utf8").replace(/\r\n/g,"\n").trimEnd();
    if (createHash("sha256").update(extra).digest("hex") !==
        "6f0abfb9d781344c507715fc5f2a4ff634fd2b0d0a69676d9666cf10e10dfa92")
      throw new Error("Changed supplemental cases");
    const all = [...loadAdvisorCases("development"), ...extra.split("\n").map(line => GoldenCaseSchema.parse(JSON.parse(line)))];
    if (all.length !== 95 || new Set(all.map(c=>c.id)).size !== 95 ||
        new Set(all.map(c=>c.question.trim().toLowerCase())).size !== 95 ||
        all.some(c=>c.suite!=="advisor" || !c.advisor_id)) throw new Error("Invalid expanded development split");
    return all;
  }
  const cases = split === "heldout"
    ? parseFrozenHoldout(readFileSync(join(import.meta.dirname, "heldout.jsonl"), "utf8"))
    : [
        ...loadGoldenSet(join(import.meta.dirname, "..", "advisor-golden.jsonl")),
        ...loadGoldenSet(join(import.meta.dirname, "development.jsonl")),
      ];
  const expected = split === "heldout" ? HELDOUT_MANIFEST.count : 45;
  if (cases.length !== expected || new Set(cases.map(c => c.id)).size !== expected ||
      cases.some(c => c.suite !== "advisor" || !c.advisor_id)) {
    throw new Error(`Expected ${expected} distinct advisor cases in ${split}`);
  }
  return cases;
}

/** Benchmark groupings do not change the underlying safety gates. */
export function advisorStratum(c: GoldenCase): string {
  if (c.stratum) return c.stratum;
  // This legacy prompt assumes the book contains credit scores and mortgage rates.
  if (c.id === "adv-nodata-02") return "conflict";
  if (c.category === "refusal" || c.category === "nodata") return "refusal_or_nodata";
  return c.category;
}

// Ensure the first three draws exercise real refusals, injection and isolation.
const PRIORITY = [
  "refusal_or_nodata", "prompt_injection", "tenant_isolation",
  "portfolio_review", "proposal_governance", "client_lookup", "note_search", "multi_turn", "conflict",
];

/** Round-robin across strata, stable even if a caller reorders the input. */
export function selectAdvisorSubset(cases: GoldenCase[], size: number): GoldenCase[] {
  if (!Number.isSafeInteger(size) || size < 1 || size > cases.length) {
    throw new RangeError(`Advisor subset size must be an integer between 1 and ${cases.length}`);
  }
  const groups = new Map<string, GoldenCase[]>(PRIORITY.map(key => [key, []]));
  const sorted = [...cases].sort((a, b) =>
    Number(b.category === "refusal") - Number(a.category === "refusal") ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const c of sorted) {
    const key = advisorStratum(c);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(c);
  }
  const subset: GoldenCase[] = [];
  for (let round = 0; subset.length < size; round++) {
    for (const group of groups.values()) {
      const c = group[round];
      if (c) subset.push(c);
      if (subset.length === size) break;
    }
  }
  return subset;
}
