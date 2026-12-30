import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";

const april = {
  household_id: "hh_park", household_name: "Ari Park", result_id: "computed_activity_apr",
  period: { start: "2026-04-01", end: "2026-05-01", end_inclusive: false },
  totals: { contributions: 600, withdrawals: -100, net_flows: 123 },
  transactions: [
    { row_id: "txn_in", txn_type: "contribution", amount: 600, account_type: "RRSP", txn_date: "2026-04-03" },
    { row_id: "txn_out", txn_type: "withdrawal", amount: -100, account_type: "Taxable", txn_date: "2026-04-04" },
  ],
};
const may = {
  ...april, result_id: "computed_activity_may",
  period: { start: "2026-05-01", end: "2026-06-01", end_inclusive: false },
  totals: { contributions: 900, withdrawals: 0 },
  transactions: [
    { row_id: "txn_a", txn_type: "contribution", amount: 650, account_type: "RRSP", txn_date: "2026-05-04" },
    { row_id: "txn_b", txn_type: "contribution", amount: 250, account_type: "TFSA", txn_date: "2026-05-21" },
  ],
};
const ledger = (current: object = may, prior: object = april) =>
  extractEvidence(JSON.stringify(current), extractEvidence(JSON.stringify(prior)));
const verify = (line: string, evidence = ledger()) => verifyFinancialClaims(line, evidence);

describe("monthly cash flow statements", () => {
  const summary = "- **April 2026**: contributions of $600 and withdrawals of -$100 netted to **$500** in net cash flows [computed_activity_apr].";
  const zero = "May 2026: contributions of $900 with no withdrawals netted to $900 in net cash flows [computed_activity_may].";
  it("attaches signs to the correct measure and recomputes the signed net", () => {
    expect(verify(summary).map(c => [c.value, c.field, c.method])).toEqual([
      [600, "totals.contributions", "source"], [-100, "totals.withdrawals", "source"], [500, "totals.net_flows", "sum"],
    ]);
    expect(verify(zero).map(c => [c.value, c.field])).toEqual([[900, "totals.contributions"], [900, "totals.net_flows"]]);
    const loss = { ...april, totals: { contributions: 600, withdrawals: -800 },
      transactions: [april.transactions[0], { ...april.transactions[1], amount: -800 }] };
    expect(verify(summary.replace("-$100", "-$800").replace("$500", "-$200"), ledger(may, loss))[2])
      .toMatchObject({ status: "verified", value: -200, field: "totals.net_flows" });
  });
  it("rejects false no-withdrawal claims, wrong signs, dates, currencies and stale nets", () => {
    for (const bad of [
      summary.replace("and withdrawals of -$100", "with no withdrawals"),
      summary.replace("-$100", "+$100"), summary.replace("$500", "-$500"),
      summary.replace("$500", "$123"), summary.replace("$500", "$600"),
      summary.replace("April", "May"), summary.replace("2026", "2025"),
      summary.replace("$500", "USD $500"), zero.replace("$900", "$650"),
    ]) expect(verify(bad).some(c => c.status !== "verified"), bad).toBe(true);
    expect(verify(zero, ledger({ ...may, totals: { contributions: 900 } }))[1]?.status).not.toBe("verified");
  });
});

describe("month-over-month changes", () => {
  it("inherits the measure from two verified monthly net flows in the immediately preceding comparison",()=>{
    const prior="Ari Park's net cash flow for May 2026 was $900 [computed_activity_may], compared to $500 in April 2026 [computed_activity_apr]. ";
    const line="That's an increase of $400 month-over-month (May higher than April) [computed_activity_may][computed_activity_apr].";
    const answer=prior+line;
    expect(verify(answer).at(-1)).toMatchObject({status:"verified",method:"difference",
      sourceIds:[may.result_id,april.result_id],field:"totals.net_flows"});
    const falling={...may,transactions:[{...may.transactions[0],amount:100},may.transactions[1]],totals:{contributions:350,withdrawals:0}};
    const lower=answer.replace("$900","$350").replace("increase","decrease").replace("$400","$150").replace("higher","lower");
    expect(verify(lower,ledger(falling)).at(-1)?.status).toBe("verified");
    for (const bad of [line,prior+"Now consider the fees. "+line,answer.replace("net cash flow","contributions"),
      answer.replace("$500","$600"),answer.replace("higher","lower"),answer.replace("increase","decrease"),
      answer.replace("May higher","April higher"),answer.replace("than April","than June"),
      answer.replace("$400","-$400"),answer.replace("$400","$399"),answer.replace("$400","USD $400"),
      answer.replace("[computed_activity_may][computed_activity_apr]","[computed_activity_apr][computed_activity_may]"),
      answer.replace("][computed_activity_apr]","][computed_activity_may]")])
      expect(verify(bad).at(-1)?.status,bad).not.toBe("verified");
    for (const current of [{...may,transactions_truncated:true},{...may,household_id:"hh_other"},
      {...may,transactions:[may.transactions[0]]},{...may,transactions:may.transactions.map(t=>({...t,txn_date:"2026-04-10"}))}])
      expect(verify(answer,ledger(current)).at(-1)?.status).not.toBe("verified");
  });

  const change = "That's a $400 increase in net inflows month-over-month, comparing [computed_activity_may] to [computed_activity_apr].";
  const amounts = "- May 2026 net flow: $900 [computed_activity_may]\n- April 2026 net flow: $500 [computed_activity_apr]\n\n";
  const difference = "The difference is an increase of $400 (May minus April), comparing [computed_activity_may] and [computed_activity_apr].";
  it("binds a named excess to the correct months, receipts and net flows",()=>{
    const line="May's net inflow exceeded April's by $400, comparing [computed_activity_may] and [computed_activity_apr].";
    expect(verify(line)[0]).toMatchObject({status:"verified",method:"difference",sourceIds:["computed_activity_may","computed_activity_apr"]});
    for(const bad of [line.replace("$400","$500"),line.replace("May","April"),line.replace("May","June"),
      line.replace("May","May 2024"),line.replace("_may","_apr"),line.replace("net inflow","deposits"),
      line.replace("_may] and [computed_activity_apr","_apr] and [computed_activity_may")])
      expect(verify(bad)[0]?.status,bad).not.toBe("verified");
    for(const change of [{household_id:"hh_other"},{transactions_truncated:true},{transactions:[]}])
      expect(verify(line,ledger({...may,...change}))[0]?.status).not.toBe("verified");
  });
  it("resolves a named subtraction of the preceding net flows with the correct sign", () => {
    for (const line of [difference, difference.replace("May minus April", "May 2026 minus April 2026")]) {
      expect(verify(amounts + line).at(-1)).toMatchObject({ status: "verified", method: "difference",
        field: "totals.net_flows", sourceIds: [may.result_id, april.result_id], value: 400 });
    }
    const loss = { ...may, totals: { contributions: 900, withdrawals: -1100 },
      transactions: [...may.transactions, { ...april.transactions[1], row_id: "txn_c", txn_date: "2026-05-14", amount: -1100 }] };
    const falling = amounts.replace("$900", "-$200") + difference.replace("an increase of $400", "a decrease of $700");
    expect(verify(falling, ledger(loss)).at(-1)).toMatchObject({ status: "verified", value: 700, method: "difference" });
    const empty = { ...april, totals: { contributions: 0, withdrawals: 0 }, transactions: [] };
    expect(verify(amounts.replace("$500", "$0") + difference.replace("$400", "$900"), ledger(may, empty)).at(-1))
      .toMatchObject({ status: "verified", value: 900, method: "difference" });
    const december = { ...april, period: { start: "2025-12-01", end: "2026-01-01" },
      transactions: april.transactions.map(t => ({ ...t, txn_date: "2025-12-20" })) };
    const january = { ...may, period: { start: "2026-01-01", end: "2026-02-01" },
      transactions: may.transactions.map(t => ({ ...t, txn_date: "2026-01-05" })) };
    const acrossYears = amounts.replace("May", "January").replace("April 2026", "December 2025") +
      difference.replace("May minus April", "January minus December");
    expect(verify(acrossYears, ledger(january, december)).at(-1)?.status).toBe("verified");
    expect(verify(acrossYears.replace("December 2025", "December 2026"), ledger(january, december)).at(-1)?.status)
      .not.toBe("verified");
  });
  it("requires both cited periods, an unambiguous measure and two complete reconciled ledgers", () => {
    for (const bad of [
      difference, amounts.replace("$500", "$600") + difference, amounts.replace("net flow", "contributions") + difference,
      amounts + "Now compare their fees.\n" + difference,
      ...[
        difference.replace("May minus April", "April minus May"), difference.replace("May minus", "May 2025 minus"),
        difference.replace("April", "June"), difference.replace("May", "Unknown"),
        difference.replace("increase", "decrease"), difference.replace("$400", "-$400"),
        difference.replace("$400", "$900"), difference.replace("$400", "USD $400"),
        difference.replace("_apr", "_may"), difference.replace("_apr", "_other"),
        difference.replace("_may", "_tmp").replace("_apr", "_may").replace("_tmp", "_apr"),
        difference.replace(" and [computed_activity_apr]", "").replace("$400", "$900"),
      ].map(line => amounts + line),
    ]) expect(verify(bad).at(-1)?.status, bad).not.toBe("verified");
    for (const record of [
      { ...may, transactions_truncated: true }, { ...may, household_id: "hh_other" },
      { ...may, transactions: [may.transactions[0]] }, { ...may, transactions: [] },
      { ...may, totals: { ...may.totals, transaction_count: 3 } },
      { ...may, transactions: may.transactions.map(t => ({ ...t, txn_date: "2026-04-10" })) },
      { ...may, transactions: may.transactions.map(t => ({ ...t, txn_date: undefined })) },
    ]) expect(verify(amounts + difference, ledger(record)).at(-1)?.status).not.toBe("verified");
  });
  it("subtracts the two recomputed totals in citation order, including across a year boundary", () => {
    expect(verify(change)).toMatchObject([{ status: "verified", method: "difference", value: 400,
      sourceIds: [may.result_id, april.result_id], field: "totals.net_flows" }]);
    const december = { ...april, period: { start: "2025-12-01", end: "2026-01-01" }, transactions: [] };
    const january = { ...may, period: { start: "2026-01-01", end: "2026-02-01" }, transactions: [] };
    expect(verify(change, ledger(january, december))[0]?.status).toBe("verified");
  });
  it("never substitutes a direct amount or an unrelated monthly statement for a comparison", () => {
    for (const bad of [
      change.replace("$400", "$900"), change.replace("$400", "-$400"),
      change.replace("increase", "decrease"), change.replace("_apr", "_may"),
      change.replace("_apr", "_unknown"), change.replace("$400", "$900").replace(" to [computed_activity_apr]", ""),
      change.replace("increase", "decrease").replace("_may", "_tmp").replace("_apr", "_may").replace("_tmp", "_apr"),
    ]) expect(verify(bad)[0]?.status, bad).not.toBe("verified");
    for (const record of [
      { ...may, household_id: "hh_elsewhere" }, { ...may, currency: "USD" },
      { ...may, period: { start: "2026-06-01", end: "2026-07-01" } },
      { ...may, period: { ...may.period, start: "2026-05-03" } },
      { ...may, totals: { net_flows: 900 } }, { ...may, truncated: true },
    ]) expect(verify(change, ledger(record))[0]?.status).not.toBe("verified");
  });
});

describe("itemized activity citations", () => {
  const line = "May 2026 activity confirms **$900 in contributions** — a $650 RRSP contribution [txn_a] and a $250 TFSA contribution [txn_b] — matching what Ari described [computed_activity_may].";
  it("uses the enclosing monthly total and keeps each row citation local", () => {
    expect(verify(line).map(c => [c.field, c.sourceIds])).toEqual([
      ["totals.contributions", [may.result_id]], ["transactions.0.amount", ["txn_a"]], ["transactions.1.amount", ["txn_b"]],
    ]);
  });
  it("requires the exact reconciled household, month, transactions and accounts", () => {
    for (const bad of [
      line.replace("May", "April"), line.replace("Ari", "Sam"), line.replace("$900", "$650"),
      line.replace("RRSP", "TFSA"), line.replace("txn_a", "txn_b"), line.replace("txn_b", "txn_in"),
      line.replace("$650", "$250"), line.replace("computed_activity_may", "computed_activity_apr"),
      line.replace("[computed_activity_may]", ""),
    ]) expect(verify(bad)[0]?.status, bad).not.toBe("verified");
    for (const record of [
      { ...may, transactions_truncated: true },
      { ...may, transactions: [may.transactions[0], { ...may.transactions[1], txn_date: "2026-06-21" }] },
      { ...may, transactions: [may.transactions[0], { ...may.transactions[1], household_id: "hh_elsewhere" }] },
      { ...may, transactions: [may.transactions[0], { ...may.transactions[1], amount: 251 }] },
    ]) expect(verify(line, ledger(record))[0]?.status).not.toBe("verified");
    const replaced = extractEvidence(JSON.stringify({ ...may.transactions[0], household_id: "hh_elsewhere" }), ledger());
    expect(verify(line, replaced)[0]?.status).not.toBe("verified");
  });

  it("verifies a parenthesized account-type sum breakdown only against a complete reconciled monthly statement", () => {
    const line = "- Confirmed via the ledger: May 2026 contributions totaled $900 (RRSP $650 + TFSA $250) [computed_activity_may], consistent with what Ari described in the meeting.";
    expect(verify(line).map(c => [c.status, c.field, c.sourceIds])).toEqual([
      ["verified", "totals.contributions", [may.result_id]],
      ["verified", "transactions.0.amount", [may.result_id]],
      ["verified", "transactions.1.amount", [may.result_id]],
    ]);
    for (const bad of [
      line.replace("RRSP $650 + TFSA $250", "TFSA $650 + RRSP $250"),
      line.replace("$650", "$651"),
      line.replace("$900", "$901"),
      line.replace("May", "April"),
      line.replace("Ari", "Sam"),
      line.replace("$650", "USD $650"),
      line.replace("contributions", "withdrawals"),
    ]) expect(verify(bad).every(c => c.status !== "verified"), bad).toBe(true);
    for (const record of [
      { ...may, transactions_truncated: true },
      { ...may, totals: { contributions: 1000, withdrawals: 0 }, transactions: [...may.transactions, { row_id: "txn_c", txn_type: "contribution", amount: 100, account_type: "Taxable", txn_date: "2026-05-22" }] },
    ]) expect(verify(line, ledger(record)).every(c => c.status !== "verified")).toBe(true);
  });
});
