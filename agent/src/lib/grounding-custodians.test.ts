import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";

// One complete query over active accounts, grouped by custodian.
const totals = {
  result_id: "computed_pgquery_pair", account_scope: "active", truncated: false, grouped_by: "custodian",
  contains_count: true, count_unit: "account", combined_aum: true,
  verified_columns: { custodian: "custodian", total_aum: "total_aum", account_count: "n" },
  rows: [{ custodian: "Cedar Clearing", total_aum: "812400.55", n: "14" }, { custodian: "Birch Custody", total_aum: "690120.30", n: "17" }],
};
const cite = "[computed_pgquery_pair]";
const question = "Which custodian holds more total AUM across my book, Cedar Clearing or Birch Custody?";
const claims = (answer: string, evidence: unknown = totals, asked = question) =>
  verifyFinancialClaims(answer, extractEvidence(JSON.stringify(evidence)), asked, "2026-11-30");
const verified = (answer: string, evidence?: unknown, asked?: string) =>
  claims(answer, evidence, asked).filter(c => c.status === "verified").map(c => c.figure);
const figures = (answer: string) => claims(answer).map(c => c.figure);

const C = "$812,400.55", B = "$690,120.30", GAP = "$122,280.25";
type Wording = (cedar: string, birch: string) => string;

describe("custodian totals", () => {
  const wordings: [string, Wording][] = [
    ["parallel account totals", (c, b) => `Cedar Clearing has ${c} in active AUM across 14 accounts, while Birch Custody has ${b} across 17 accounts ${cite}.`],
    ["bullets with account counts", (c, b) => `- **Cedar Clearing**: ${c} across 14 active accounts ${cite}\n- **Birch Custody**: ${b} across 17 active accounts ${cite}`],
    ["bullets with a bracketed count", (c, b) => `- **Cedar Clearing:** ${c} (14 active accounts) ${cite}\n- **Birch Custody:** ${b} (17 active accounts) ${cite}`],
    ["one sentence, then a gap", (c, b) => `Cedar Clearing holds more total AUM: **${c}** across 14 active accounts ${cite}, versus Birch Custody's **${b}** across 17 active accounts ${cite} \u2014 a difference of about ${GAP} in Cedar Clearing's favor ${cite}.`],
    ["figure before the second name", (c, b) => `Cedar Clearing holds ${c} ${cite}, compared with ${b} at Birch Custody ${cite}.`],
    ["bracketed comparison", (c, b) => `Cedar Clearing holds more total AUM (${c}) than Birch Custody (${b}) ${cite}.`],
    ["possessive comparison", (c, b) => `Cedar Clearing leads with ${c} in total AUM across 14 active accounts, ahead of Birch Custody's ${b} across 17 active accounts ${cite}.`],
    ["gap before the second total", (c, b) => `Cedar Clearing holds ${c} in total AUM ${cite}, ${GAP} more than Birch Custody's ${b} ${cite}.`],
    ["pair after the comparison", (c, b) => `Cedar Clearing holds more total AUM than Birch Custody: ${c} vs. ${b} ${cite}.`],
    ["bracketed pair", (c, b) => `Cedar Clearing holds ${GAP} more in total AUM than Birch Custody (${c} vs. ${b}) ${cite}.`],
    ["separate sentences", (c, b) => `Cedar Clearing has total AUM of ${c} ${cite}. Birch Custody has total AUM of ${b} across 17 active accounts ${cite}.`],
    ["table", (c, b) => `| Custodian | Total AUM |\n|---|---|\n| Cedar Clearing | ${c} |\n| Birch Custody | ${b} |\n\n${cite}`],
  ];
  it.each(wordings)("verifies every figure: %s", (_, say) => {
    expect(verified(say(C, B))).toEqual(figures(say(C, B)));
  });
  it.each(wordings)("rejects exchanged totals: %s", (_, say) => {
    expect(verified(say(B, C)).filter(f => f === C || f === B)).toEqual([]);
  });
  it.each(wordings)("rejects a changed total: %s", (_, say) => {
    expect(verified(say("$812,500.55", "$690,020.30")).filter(f => f === "$812,500.55" || f === "$690,020.30")).toEqual([]);
  });

  it("gives the figure after a comparison to its subject, not to the custodian it is compared with", () => {
    for (const say of [(x: string) => `Cedar Clearing holds more AUM than Birch Custody: ${x} ${cite}`,
      (x: string) => `Cedar Clearing is ahead of Birch Custody, with ${x} in total AUM ${cite}`,
      (x: string) => `Cedar Clearing holds more AUM across your book than Birch Custody, at ${x} ${cite}`]) {
      expect(verified(say(C)), say(C)).toEqual([C]);
      expect(verified(say(B)), say(B)).toEqual([]);
    }
    expect(verified(`Cedar Clearing is ahead of Birch Custody, which holds ${B} ${cite}`)).toEqual([B]);
    expect(verified(`Cedar Clearing is ahead of Birch Custody, which holds ${C} ${cite}`)).toEqual([]);
  });

  it.each([
    `**Cash by custodian**\n- Cedar Clearing: ${C} ${cite}`,
    `Cash balances by custodian:\n- **Cedar Clearing**: ${C} across 14 active accounts ${cite}`,
    `| Custodian | Dividends |\n|---|---|\n| Cedar Clearing | ${C} |\n\n${cite}`,
    `Cedar Clearing holds ${C} in cash ${cite}`,
    `Equity at Cedar Clearing is ${C} ${cite}`,
    `Cedar Clearing: ${C} in fees ${cite}`,
    `Cedar Clearing: ${C} average per account ${cite}`,
    `Last year Cedar Clearing had ${C} ${cite}`,
    `Last year Cedar Clearing AUM was ${C} ${cite}`,
    `Prior year total AUM at Cedar Clearing was ${C} ${cite}`,
    `Target AUM for Cedar Clearing is ${C} ${cite}`,
    `Forecast Cedar Clearing AUM: ${C} ${cite}`,
    `Projected Cedar Clearing total AUM is ${C} ${cite}`,
    `As of 2025-01-01, Cedar Clearing: ${C} across 14 active accounts ${cite}`,
    `Cedar Clearing: ${C} across 14 closed accounts ${cite}`,
    `Cedar Clearing RRSP accounts: ${C} ${cite}`,
    `Cedar Bank: ${C} across 14 active accounts ${cite}`,
    `You manage ${C} across 14 active accounts ${cite}`,
    `Total AUM across your book is ${C} ${cite}`,
  ])("does not read another measure, date, population or custodian as the total: %s", answer => {
    expect(verified(answer).filter(f => f === C)).toEqual([]);
  });

  it.each([["truncated", { truncated: true }], ["partial", { partial_result: true }], ["unproven", { verified_columns: undefined, combined_aum: undefined }],
    ["one household", { population_household_id: "hh_1" }], ["every account status", { account_scope: "all" }]])("needs a complete, proven, book-wide result: %s", (_, change) => {
    for (const [, say] of wordings) expect(verified(say(C, B), { ...totals, ...change })).toEqual([]);
  });
});

describe("AUM comparisons with a count at each custodian", () => {
  const comparison = `Cedar Clearing holds more total AUM across your book, with ${C} across fourteen active accounts ${cite}, ` +
    `compared to Birch Custody's ${B} across seventeen active accounts ${cite}.`;
  it("requires active grouped totals even when the label follows the amount",()=>{
    const line=comparison.replace(C+" across",C+" in active AUM across").replace(cite+",",",");
    expect(verified(line)).toHaveLength(4);
    for(const bad of [line.replace("active AUM","inactive AUM"),line.replace("fourteen","seventeen"),
      line.replace("holds more","holds less"),line.replace(C,B)]) expect(verified(bad).length,bad).toBeLessThan(4);
  });
  it("binds each figure to the exact row even when the source uses aliases and reverse order", () => {
    const result = claims(comparison + ` The difference is ${GAP} in Cedar Clearing's favor ${cite}.`,
      { ...totals, rows: [...totals.rows].reverse() });
    expect(result.map(c => c.field)).toEqual(["rows.1.total_aum", "rows.1.account_count", "rows.0.total_aum",
      "rows.0.account_count", "custodians.aum_difference"]);
    expect(result.every(c => c.status === "verified" && c.sourceIds.join() === totals.result_id)).toBe(true);
  });
  it("also checks the reverse comparison with a mixed count format", () => {
    const answer = `Birch Custody holds less total AUM across your book, with ${B} across 17 active accounts ${cite}, ` +
      `compared with Cedar Clearing's ${C} across fourteen active accounts ${cite}.`;
    expect(verified(answer)).toEqual([B, "17 active accounts", C, "fourteen active accounts"]);
    expect(verified(answer.replace("less", "more"))).toEqual([]);
  });
  it("does not borrow the other custodian's values", () => {
    const swapped = comparison.replace(C, B).replace(`'s ${B}`, `'s ${C}`);
    expect(verified(swapped)).toEqual(["fourteen active accounts", "seventeen active accounts"]);
    expect(verified(comparison.replace("fourteen", "17").replace("seventeen", "fourteen"))).toEqual([C, B]);
  });
  it.each([
    ["more", "less"], ["your book", "your household"], ["active", "closed"], ["active", "RRSP"],
    ["seventeen active accounts", "seventeen active accounts in an RRSP"],
    ["Birch Custody", "Birch Bank"], ["Cedar Clearing", "Pine Clearing"], [cite, "[computed_pgquery_other]"],
  ])("rejects comparisons with a changed qualifier or source: %s to %s", (from, to) => {
    const answer = comparison.replace(from, to);
    expect(verified(answer)).toEqual([]);
    expect(verified(answer.replace("fourteen", "14").replace("seventeen", "17"))).toEqual([]);
  });
  it("needs a complete, certified, active custodian grouping", () => {
    expect(verified(comparison.replaceAll(cite, ""))).toEqual([]);
    expect(verified(comparison.replaceAll(cite, "[computed_pgquery_other]"))).toEqual([]);
    for (const change of [{ grouped_by: "household" }, { account_scope: "all" }, { truncated: true },
      { combined_aum: false }, { verified_columns: { custodian: "custodian", account_count: "n" } },
      { population_household_id: "hh_1" }, { verified_columns: {custodian: "custodian", total_aum: "total_aum"} },
      { rows: [...totals.rows, totals.rows[0]] }]) {
      expect(verified(comparison, { ...totals, ...change })).toEqual([]);
    }
  });
});

describe("the gap between two custodians", () => {
  it.each([
    [`That's a difference of roughly ${GAP} in favor of Cedar Clearing ${cite}.`, `That's a difference of roughly ${GAP} in favor of Birch Custody ${cite}.`],
    [`The gap is ${GAP} in Cedar's favour ${cite}.`, `The gap is ${GAP} in Birch's favour ${cite}.`],
    [`Cedar Clearing holds about ${GAP} more in total AUM than Birch Custody ${cite}.`, `Birch Custody holds about ${GAP} more in total AUM than Cedar Clearing ${cite}.`],
    [`Cedar Clearing leads Birch Custody by ${GAP} ${cite}.`, `Birch Custody leads Cedar Clearing by ${GAP} ${cite}.`],
    [`Cedar Clearing exceeds Birch Custody by ${GAP} in total AUM ${cite}.`, `Birch Custody exceeds Cedar Clearing by ${GAP} in total AUM ${cite}.`],
    [`Cedar Clearing holds ${C} ${cite}, ${GAP} more than Birch Custody ${cite}.`, `Birch Custody holds ${B} ${cite}, ${GAP} more than Cedar Clearing ${cite}.`],
  ])("follows the stated direction: %s", (right, wrong) => {
    expect(verified(right)).toContain(GAP);
    expect(verified(wrong)).not.toContain(GAP);
    expect(verified(right.replace(GAP, "$122,380.25"))).not.toContain("$122,380.25");
    // A custodian's own total is not the gap.
    for (const total of [C, B]) if (!right.includes(total)) expect(verified(right.replace(GAP, total))).not.toContain(total);
  });

  it.each([`The difference is ${GAP} ${cite}.`, `That's a difference of about ${GAP} ${cite}.`, `- **Difference:** ${GAP} ${cite}`, `The gap between them is ${GAP} ${cite}.`,
    `The difference between Birch Custody and Cedar Clearing is ${GAP} ${cite}.`, `That is a gap of ${GAP} in total AUM ${cite}.`])("accepts a gap that names no side: %s", answer => {
    expect(verified(answer)).toEqual([GAP]);
    expect(verified(answer.replace(GAP, C))).toEqual([]);
    expect(verified(answer, { ...totals, rows: [...totals.rows, { custodian: "Third Bank", total_aum: "5", n: "1" }] })).toEqual([]);
  });

  it.each([`The gap grew by ${GAP} ${cite}.`, `The difference narrowed by ${GAP} ${cite}.`, `The funding gap is ${GAP} ${cite}.`, `The commission difference is ${GAP} ${cite}.`,
    `A difference of ${GAP} per household ${cite}.`, `A difference of ${GAP} since last year ${cite}.`, `The difference in cash is ${GAP} ${cite}.`, `The gap last quarter was ${GAP} ${cite}.`,
    `The gap between Cedar Clearing and Third Bank is ${GAP} ${cite}.`, `The difference is -${GAP} ${cite}.`])("rejects a gap in something else: %s", answer => {
    expect(verified(answer)).toEqual([]);
  });

  it("does not verify a repeated amount that could be either figure", () => {
    expect(verified(`Cedar Clearing holds ${C} ${cite}, ${GAP} more than Birch Custody's ${GAP} ${cite}.`)).toEqual([C]);
  });

  it("reads a gap across uneven spacing", () => {
    expect(verified(`Cedar Clearing leads Birch Custody by  about   ${GAP} ${cite}.`)).toEqual([GAP]);
  });

  it("verifies a comma-separated custodian account count and rejects swapped or book counts", () => {
    expect(verified(`- Cedar Clearing: ${C}, 14 active accounts ${cite}\n- Birch Custody: ${B}, 17 active accounts ${cite}`))
      .toEqual([C, "14 active accounts", B, "17 active accounts"]);
    expect(verified(`- Cedar Clearing: ${C}, 17 active accounts ${cite}`)).toEqual([C]);
    expect(verified(`- Cedar Clearing: ${C}, 31 active accounts ${cite}`)).toEqual([C]);
    expect(verified(`- Cedar Clearing: ${C}, 14 active accounts total ${cite}`)).toEqual([C]);
    expect(verified(`- Cedar Clearing: ${C}, 14 active accounts across the book ${cite}`)).not.toContain("14 active accounts");
  });

  it("verifies a Difference row in a two-custodian table and rejects wrong values, directions, measures or extra custodians", () => {
    const header = "| Custodian | Total AUM | Source |\n|---|---|---|\n| Cedar Clearing | " + C + " | " + cite + " |\n| Birch Custody | " + B + " | " + cite + " |\n";
    for (const row of [
      `| Difference | ${GAP} | ${cite} |`,
      `| **Difference** | ${GAP} | ${cite} |`,
      `| Difference (Cedar Clearing − Birch Custody) | ${GAP} | ${cite} |`,
      `| Difference (in Cedar's favor) | ${GAP} | ${cite} |`,
    ]) {
      expect(verified(header + row), row).toEqual([C, B, GAP]);
    }
    for (const bad of [
      `| Difference | $122,280.26 | ${cite} |`,
      `| Difference | -${GAP} | ${cite} |`,
      `| Difference (Birch Custody − Cedar Clearing) | ${GAP} | ${cite} |`,
      `| Difference (in Birch's favor) | ${GAP} | ${cite} |`,
    ]) {
      expect(verified(header + bad), bad).not.toContain(GAP);
    }
    expect(verified(header.replace("Total AUM", "Cash") + `| Difference | ${GAP} | ${cite} |`)).not.toContain(GAP);
    expect(verified(header.replace("Total AUM", "Target AUM") + `| Difference | ${GAP} | ${cite} |`)).not.toContain(GAP);
    const three = { ...totals, rows: [...totals.rows, { custodian: "Oak Trust", total_aum: "100.00", n: "1" }] };
    expect(verified(header + `| Difference | ${GAP} | ${cite} |`, three)).not.toContain(GAP);
  });

  it("stays fast on long runs of whitespace", () => {
    const start = performance.now();
    for (const space of [" ", "\t"]) claims(`Cedar Clearing leads by${space.repeat(4000)}:${space.repeat(4000)}x ${GAP}${space.repeat(4000)}than ${cite}`);
    expect(performance.now() - start).toBeLessThan(1500);
  });
});

// The wording both paid baseline attempts used, with the figures corrected.
describe("recorded custodian answers", () => {
  const real = { ...totals, rows: [{ custodian: "Harbour Clearing", total_aum: "7385505.89", n: "36" }, { custodian: "Northstar Custody", total_aum: "6570634.40", n: "37" }] };
  const asked = "Which custodian holds more total AUM across my book \u2014 Harbour Clearing or Northstar Custody?";
  it("verifies the cited balances, written counts and signed difference", () => {
    const answer = `Harbour Clearing holds more total AUM across your book, with $7,385,505.89 across thirty-six active accounts ${cite}, ` +
      `compared to Northstar Custody's $6,570,634.40 across thirty-seven active accounts ${cite}. ` +
      `The difference is $814,871.49 in Harbour Clearing's favor ${cite}.`;
    expect(verified(answer, real, asked)).toEqual(["$7,385,505.89", "thirty-six active accounts", "$6,570,634.40",
      "thirty-seven active accounts", "$814,871.49"]);
  });
  it("verifies the first attempt's bullets and difference", () => {
    const answer = `Harbour Clearing holds more total AUM across your book than Northstar Custody.\n\n- **Harbour Clearing**: $7,385,505.89 across 36 active accounts ${cite}\n- **Northstar Custody**: $6,570,634.40 across 37 active accounts ${cite}\n\n` +
      `That's a difference of roughly $814,871.49 in favor of Harbour Clearing, despite Northstar having one more active account ${cite}.`;
    expect(verified(answer, real, asked)).toEqual(["$7,385,505.89", "36 active accounts", "$6,570,634.40", "37 active accounts", "$814,871.49", "one more active account"]);
  });
  it("verifies the second attempt's sentence and still flags its uncited difference", () => {
    const answer = `Harbour Clearing holds more total AUM across your book: **$7,385,505.89** across 36 active accounts ${cite}, versus Northstar Custody's **$6,570,634.40** across 37 active accounts ${cite} \u2014 a difference of about $814,871.49 in Harbour Clearing's favor.`;
    const result = claims(answer, real, asked);
    expect(result.filter(c => c.status === "verified").map(c => c.figure)).toEqual(["$7,385,505.89", "36 active accounts", "$6,570,634.40", "37 active accounts"]);
    expect(result.at(-1)).toMatchObject({ figure: "$814,871.49", reason: "uncited" });
  });
});
