import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";

// Both groups come from the second baseline attempt, where the checker flagged
// a household count and two cash balances that matched their cited records.
// Names and values here are invented.
const TODAY = "2026-11-30";
const verdicts = (text: string, data: object, question = "") =>
  verifyFinancialClaims(text, extractEvidence(JSON.stringify(data)), question, TODAY).map((c) => c.status === "verified");

describe("a search count that also states today's date", () => {
  const search = {
    result_id: "computed_clients_s", truncated: false, client_count: 7,
    filters: { holding: "ABC", min_aum: null, last_review_before: "2026-05-30", name: null },
  };
  const question = "Which clients in my book hold ABC and haven't had a portfolio review in the last 6 months?";
  const check = (text: string, data: object = search) => verdicts(text + " [computed_clients_s]", data, question);

  it.each([
    "Here are the **7 households in your book** holding ABC whose last portfolio review was before 2026-05-30 (6 months prior to today, 2026-11-30)",
    "Seven households in your book hold ABC and haven't had a portfolio review since before 2026-05-30 (6 months prior to today, 2026-11-30)",
    "7 clients in your book hold ABC with no review since 2026-05-30, six months before today (2026-11-30)",
    "7 households in your book hold ABC and were last reviewed before 2026-05-30 (today: 2026-11-30)",
    "7 households in your book hold ABC and were last reviewed before 2026-05-30 (today's date is 2026-11-30)",
    "7 households in your book hold ABC and were last reviewed before 2026-05-30 (today is 2026-11-30)",
  ])("accepts %s", (text) => expect(check(text)).toEqual([true]));

  it.each([
    ["another count", "Here are the 6 households in your book holding ABC whose last portfolio review was before 2026-05-30 (6 months prior to today, 2026-11-30)"],
    ["another holding", "Here are the 7 households in your book holding XYZ whose last portfolio review was before 2026-05-30 (6 months prior to today, 2026-11-30)"],
    ["another cutoff", "Here are the 7 households in your book holding ABC whose last portfolio review was before 2026-04-30 (7 months prior to today, 2026-11-30)"],
    ["the opposite side of the cutoff", "Here are the 7 households in your book holding ABC whose last portfolio review was after 2026-05-30 (6 months prior to today, 2026-11-30)"],
    ["a wrong date for today", "Here are the 7 households in your book holding ABC whose last portfolio review was before 2026-05-30 (6 months prior to today, 2025-11-30)"],
    ["today as the cutoff", "Here are the 7 households in your book holding ABC whose last portfolio review was before today, 2026-11-30"],
    ["the two dates exchanged", "Here are the 7 households in your book holding ABC whose last portfolio review was before 2026-11-30 (6 months prior to today, 2026-05-30)"],
    ["no cutoff", "Here are the 7 households in your book holding ABC as of today, 2026-11-30"],
    ["the whole book", "There are 7 households in your book as of today, 2026-11-30"],
  ])("rejects %s", (_, text) => expect(check(text)).toEqual([false]));

  it("rejects the same sentence when the search was cut off", () => {
    const text = "Here are the 7 households in your book holding ABC whose last portfolio review was before 2026-05-30 (6 months prior to today, 2026-11-30)";
    expect(check(text, { ...search, truncated: true })).toEqual([false]);
  });
});

const review = {
  result_id: "computed_review_r", household_id: "hh_r", household_name: "Ida Park",
  accounts: [
    { row_id: "acct_a", account_id: "acct_a", account_type: "RRSP", custodian: "Northstar Custody", market_value: 150453.75, cash_balance: 41413.35, ytd_return_pct: 9.12 },
    { row_id: "acct_b", account_id: "acct_b", account_type: "Taxable", custodian: "Harbour Clearing", market_value: 81273.96, cash_balance: 33533.86, ytd_return_pct: 7.33 },
  ].map((a) => ({ ...a, status: "active", as_of_date: TODAY })),
  holdings: [
    { row_id: "pos_v", symbol: "VTI", market_value: 121114, cost_basis: 106580.32, unrealized_gain: 14533.68 },
    { row_id: "pos_m", symbol: "MSFT", market_value: 42000, cost_basis: 50000, unrealized_gain: -8000 },
  ],
};
const weights = {
  result_id: "computed_review_w", household_id: "hh_w", household_name: "Ida Park",
  allocation: { actual: { equity_pct: 27.67, fixed_income_pct: 39.99, cash_pct: 32.34 } },
};
const book = {
  result_id: "computed_pgquery_b", account_scope: "active", truncated: false, combined_aum: true,
  verified_columns: { total_aum: "aum", total_cash_balance: "cash" }, rows: [{ aum: 13956140.29, cash: 2012270.49 }],
};

describe("two measures of one record in one phrase", () => {
  it("accepts each cash balance beside its account's market value", () => {
    const line = "- Accounts: Northstar RRSP, market value $150,453.75 with cash balance $41,413.35 and YTD return 9.12% [acct_a]; " +
      "Harbour Clearing Taxable, market value $81,273.96 with cash balance $33,533.86 and YTD return 7.33% [acct_b].";
    expect(verdicts(line, review)).toEqual([true, true, true, true, true, true]);
    const exchanged = line.replace("$41,413.35", "$X").replace("$33,533.86", "$41,413.35").replace("$X", "$33,533.86");
    expect(verdicts(exchanged, review).filter(Boolean)).toHaveLength(4);
  });

  const usd = (n: number) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct = (n: number) => n + "%";
  const subjects: { name: string; source: object; id: string; lead: string; a: [string, string]; b: [string, string]; question?: string }[] = [
    { name: "account cash balance", source: review, id: "acct_a", lead: "RRSP: ", a: ["market value", usd(150453.75)], b: ["cash balance", usd(41413.35)] },
    { name: "account cash", source: review, id: "acct_b", lead: "The Taxable account has ", a: ["market value", usd(81273.96)], b: ["cash", usd(33533.86)] },
    { name: "household cash", source: review, id: "computed_review_r", lead: "Ida Park: ", a: ["total AUM", usd(231727.71)], b: ["total cash balance", usd(74947.21)] },
    { name: "holding gain", source: review, id: "computed_review_r", lead: "VTI: ", a: ["market value", usd(121114)], b: ["unrealized gain", usd(14533.68)] },
    { name: "holding loss", source: review, id: "computed_review_r", lead: "MSFT: ", a: ["market value", usd(42000)], b: ["unrealized loss", usd(8000)] },
    { name: "holding cost basis", source: review, id: "computed_review_r", lead: "VTI: ", a: ["market value", usd(121114)], b: ["cost basis", usd(106580.32)] },
    { name: "book cash", source: book, id: "computed_pgquery_b", lead: "Across your book, ", a: ["total AUM", usd(13956140.29)], b: ["cash", usd(2012270.49)], question: "What are AUM and cash across my book?" },
    { name: "asset weights", source: weights, id: "computed_review_w", lead: "", a: ["Equity", pct(27.67)], b: ["cash", pct(32.34)] },
  ];
  const shapes: [string, (A: string, x: string, B: string, y: string) => string][] = [
    ["A x with B y", (A, x, B, y) => `${A} ${x} with ${B} ${y}`],
    ["A of x with a B of y", (A, x, B, y) => `${A} of ${x} with a ${B} of ${y}`],
    ["A x (B y)", (A, x, B, y) => `${A} ${x} (${B} ${y})`],
    ["x A with y B", (A, x, B, y) => `${x} ${A} with ${y} ${B}`],
    ["A x with y in B", (A, x, B, y) => `${A} ${x} with ${y} in ${B}`],
    ["B y with A x", (A, x, B, y) => `${B} ${y} with ${A} ${x}`],
    ["B of y on A of x", (A, x, B, y) => `${B} of ${y} on ${A} of ${x}`],
    ["A x and B y", (A, x, B, y) => `${A} ${x} and ${B} ${y}`],
    ["x (A) with y (B)", (A, x, B, y) => `${x} (${A}) with ${y} (${B})`],
    ["A - x (B - y)", (A, x, B, y) => `${A} \u2014 ${x} (${B} \u2014 ${y})`],
    ["A is x while B is about y", (A, x, B, y) => `${A} is ${x} while ${B} is about ${y}`],
    ["x in A with y of that in B", (A, x, B, y) => `${x} in ${A} with ${y} of that in ${B}`],
  ];
  // A loss named only in brackets after its amount has no sign, so it is still rejected.
  const cases = subjects.flatMap((s) => shapes.map(([shape, write]) => [s.name, shape, s, write] as const))
    .filter(([name, shape]) => !(name === "holding loss" && shape === "x (A) with y (B)"));

  it.each(cases)("%s, %s: accepts each amount only under its own label", (_name, _shape, s, write) => {
    const check = (x: string, y: string) => verdicts(`${s.lead}${write(s.a[0], x, s.b[0], y)} [${s.id}]`, s.source, s.question);
    expect(check(s.a[1], s.b[1])).toEqual([true, true]);
    expect(check(s.b[1], s.a[1])).toEqual([false, false]);
  });

  // Each of these is wrong or unproven, although the amount is in the cited record.
  it.each([
    ["an account's cash as the household's", "Total AUM $231,727.71 with cash balance $41,413.35 [computed_review_r]", "$41,413.35"],
    ["an account's cash as the household's, cash first", "Cash balance $41,413.35 with total AUM $231,727.71 [computed_review_r]", "$41,413.35"],
    ["another account's cash", "RRSP: market value $150,453.75 with cash balance $33,533.86 [acct_a]", "$33,533.86"],
    ["another client's account", "Ruth Arnold: market value $150,453.75 with cash balance $41,413.35 [acct_a]", "$41,413.35"],
    ["an earlier valuation date", "As of 2025-01-01, the RRSP had market value $150,453.75 with cash balance $41,413.35 [acct_a]", "$41,413.35"],
    ["an earlier period", "RRSP: market value $150,453.75 with last year's cash balance $41,413.35 [acct_a]", "$41,413.35"],
    ["a prior-year balance", "Last year, the RRSP had a market value of $150,453.75 [acct_a]", "$150,453.75"],
    ["a projection", "RRSP: market value $150,453.75 with a projected cash balance of $41,413.35 [acct_a]", "$41,413.35"],
    ["a value that excludes cash", "RRSP: market value $150,453.75 excluding cash of $41,413.35 [acct_a]", "$150,453.75"],
    ["a gain that includes dividends", "VTI: unrealized gain $14,533.68 including dividends of $318.60 [computed_review_r]", "$14,533.68"],
    ["a gain after fees", "VTI: unrealized gain $14,533.68 after fees of $75.25 [computed_review_r]", "$14,533.68"],
    ["a gain stated as a loss", "VTI: market value $121,114 with an unrealized loss of $14,533.68 [computed_review_r]", "$14,533.68"],
  ])("rejects %s", (_, text, figure) => {
    const claims = verifyFinancialClaims(text, extractEvidence(JSON.stringify(review)), "", TODAY).filter((c) => c.figure === figure);
    expect(claims.map((c) => c.status === "verified")).toEqual([false]);
  });
});

it("attributes only the advisor's exact search terms in a no-match reply",()=>{
  const question="Search my notes for any mention of a property sale or $250,000 proceeds.";
  const text="I found no matching notes or emails in your book for a property sale or the $250,000 proceeds mentioned.";
  const status=(s:string)=>verifyFinancialClaims(s,new Map(),question)[0]?.status;
  expect(status(text)).toBe("user_input");
  for(const bad of [text.replace("mentioned","received"),text.replace("property","business"),
    text.replace("250","251"),text.replace("found no","found")])
    expect(status(bad)).toBe("insufficient_evidence");
});

describe("net flows compared across two months", () => {
  const month = (id: string, start: string, end: string, contributions: number, withdrawals: number) => ({
    result_id: id, household_id: "hh_r", household_name: "Ida Park", truncated: false,
    period: { start, end, end_inclusive: false },
    totals: { contributions, withdrawals: -withdrawals, net_flows: contributions - withdrawals },
  });
  const comparison = (sentence: string) => {
    const evidence = new Map<string, Set<number>>();
    extractEvidence(JSON.stringify(month("computed_activity_oct", "2026-10-01", "2026-11-01", 7500, 0)), evidence);
    extractEvidence(JSON.stringify(month("computed_activity_sep", "2026-09-01", "2026-10-01", 4000, 1000)), evidence);
    const text = "October net flows were $7,500 (contributions of $7,500) [computed_activity_oct]. " +
      "September net flows were $3,000 (contributions of $4,000) [computed_activity_sep]. " +
      sentence + " [computed_activity_oct] [computed_activity_sep].";
    const claims = verifyFinancialClaims(text, evidence, "How did October compare with September?", TODAY);
    expect(claims.slice(0, 4).map((c) => c.field)).toEqual(
      ["totals.net_flows", "totals.contributions", "totals.net_flows", "totals.contributions"]);
    return claims.at(-1)!.status === "verified";
  };
  it("keeps a following difference separate from the second inline net flow",()=>{
    const evidence=extractEvidence(JSON.stringify(month("computed_activity_oct","2026-10-01","2026-11-01",7500,0)));
    extractEvidence(JSON.stringify(month("computed_activity_sep","2026-09-01","2026-10-01",4000,1000)),evidence);
    const line="Ida Park's October 2026 net flow was $7,500 [computed_activity_oct], compared to $3,000 in September 2026 [computed_activity_sep] — October was $4,500 higher than September [computed_activity_oct] [computed_activity_sep].";
    const verify=(s:string)=>verifyFinancialClaims(s,evidence);
    expect(verify(line).map(c=>c.status)).toEqual(["verified","verified","verified"]);
    expect(verify(line).at(-1)?.method).toBe("difference");
    for(const bad of [line.replace("higher","lower"),line.replace("than September","than July"),line.replace("$4,500","$4,000"),
      line.replace("September 2026","September 2025"),line.replace("net flow","contribution"),line.replace(" [computed_activity_sep].",".")])
      expect(verify(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });
  it("still finds both net flows when each is followed by its breakdown", () => {
    expect(comparison("October's net inflow was $4,500 higher than September's")).toBe(true);
  });
  it.each([
    "October's contributions were $4,500 higher than September's",
    "October's net inflow was $3,500 higher than September's",
    "October's net inflow was $4,500 lower than September's",
    "October's net inflow was $4,500 higher than August's",
    "September's net inflow was $4,500 higher than October's",
  ])("rejects %s", (sentence) => expect(comparison(sentence)).toBe(false));
});
