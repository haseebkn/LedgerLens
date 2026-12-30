import { describe, expect, it } from "vitest";
import { checkNumericGrounding, claimWarnings, extractEvidence, verifyFinancialClaims } from "./grounding.js";

function evidence(result: unknown) {
  return extractEvidence(JSON.stringify(result));
}

it("does not credit grouped totals to a repeated foreign key in either result order", () => {
  const rows = [
    { result_id:"computed_one",rows:[{household_id:"hh_link",account_id:"acct_link",total:80}] },
    { result_id:"computed_two",rows:[{household_id:"hh_link",account_id:"acct_link",total:120}] },
  ];
  for (const order of [rows,[...rows].reverse()]) {
    const data = evidence(order);
    for (const id of ["computed_one","computed_two","acct_link","hh_link"]) {
      const claims = verifyFinancialClaims("Total: $80 [" + id + "]", data);
      expect(claims).toHaveLength(1);
      expect(claims[0]!.status === "verified", id).toBe(id === "computed_one");
    }
  }
});

it("counts unique account IDs only on complete warehouse pages", () => {
  const rows = ["acct_a","acct_a","acct_b"].map(account_id => ({account_id}));
  for (const truncated of [true,false]) {
    const data = evidence({result_id:"computed_a",count_unit:"account",rows,truncated});
    for (const n of [2,3]) {
      const claims = verifyFinancialClaims(n + " accounts [computed_a]",data);
      expect(claims).toHaveLength(1);
      expect(claims[0]!.status === "verified").toBe(!truncated && n === 2);
    }
  }
});

it("binds same-month comparisons to two explicit years and compatible currencies", () => {
  const activity = (year: number, currency: string) => ({
    result_id: "computed_m" + year, household_id: "hh_a", currency,
    period: { start: year + "-02-01", end: year + "-03-01", end_inclusive: false },
    totals: { contributions: year === 2026 ? 200 : 120, withdrawals: 0 },
  });
  const compare = (label: string, currency = "CAD") => verifyFinancialClaims(
    label + " [computed_m2026][computed_m2025]",
    evidence([activity(2026,"CAD"),activity(2025,currency)]),
  )[0]!;
  const dated = "FEB 2026 net flows were $80 higher than February 2025";
  expect(compare(dated)).toMatchObject({status:"verified",method:"difference"});
  expect(compare(dated,"USD").status).not.toBe("verified");
  expect(compare("Feb net flows were $80 higher than February").status).not.toBe("verified");
  for (const period of ["Q1","first quarter","YTD","year-to-date","March"]) {
    const claim = verifyFinancialClaims(period + " contributions were $200 [computed_m2026]", evidence(activity(2026,"CAD")));
    expect(claim).toHaveLength(1);
    expect(claim[0]!.status).not.toBe("verified");
  }
});

it("does not credit malformed grouped percentages or ambiguous half steps", () => {
  const check = (value: number, label: string) => verifyFinancialClaims(
    "Return was " + label + " [acct_test]", evidence({row_id:"acct_test",ytd_return_pct:value}),
  );
  expect(check(7,"1,07%").some(c => c.status === "verified")).toBe(false);
  expect(check(7.49,"7%")[0]?.status).toBe("verified");
  expect(check(7.5,"7%")[0]?.status).toBe("unsupported");
  expect(check(0.01,"0%")[0]?.status).toBe("unsupported");
});

const review = {
  result_id: "computed_review_demo",
  household_name: "Rivera household",
  currency: "CAD",
  accounts: [
    { row_id: "acct_1", custodian: "North", market_value: 750, cash_balance: 80, ytd_return_pct: 10 },
    { row_id: "acct_2", custodian: "South", market_value: 250, cash_balance: 20, ytd_return_pct: -2 },
  ],
  allocation: {
    actual: { equity_value: 600, fixed_income_value: 200, cash_value: 200 },
    target: { equity_pct: 70, fixed_income_pct: 20, cash_pct: 10 },
  },
  holdings: [{ symbol: "ABC", market_value: 200, weight_pct: 20 }],
  cash_flows_12m: { contributions: 500, withdrawals: -100 },
};
const data = evidence(review);
const cite = " [computed_review_demo]";
const check = (text: string) => verifyFinancialClaims(text + cite, data)[0]!;

describe("deterministic financial claims", () => {
  it("ignores echoed inputs, raw envelopes, proposed edits and incomplete list sizes", () => {
    const partial = evidence({ result_id: "computed_partial", query: "$20", sql: "SELECT '$21'",
      raw_payload: { amount: 22 }, after: { amount: 23 }, input: { filter: "$24" },
      has_more: true, accounts: [{ account_id: "acct_a", market_value: 25 }] });
    for (const text of ["$20", "$21", "$22", "$23", "$24", "1 account"]) {
      expect(verifyFinancialClaims(text + " [computed_partial].", partial)[0]?.status)
        .toBe(text === "1 account" ? "insufficient_evidence" : "unsupported");
    }
    expect(verifyFinancialClaims("$25 [acct_a].", partial)[0]?.status).toBe("verified");
  });
  it("retains provenance and projects just the warnings for streaming", () => {
    const answer = "Total AUM: CAD 1,000 [computed_review_demo]. Loss: $45. Return: 7% [acct_1].";
    const claims = verifyFinancialClaims(answer, data);
    expect(claims).toMatchObject([
      { figure: "CAD 1,000", value: 1000, unit: "CAD", kind: "amount", status: "verified",
        sourceIds: ["computed_review_demo"], field: "total_aum", method: "sum" },
      { figure: "$45", value: -45, status: "insufficient_evidence", reason: "uncited", sourceIds: [] },
      { figure: "7%", kind: "percentage", status: "unsupported", citedIds: ["acct_1"] },
    ]);
    expect(claimWarnings(claims)).toEqual(checkNumericGrounding(answer, data));
    expect(claimWarnings(claims).map(w => w.reason)).toEqual(["uncited", "not_in_source"]);
  });

  it("keeps advisor input distinct from evidence for record claims", () => {
    const question = "Search my notes for any mention of a Halifax commercial property sale or $420,000 proceeds.";
    const answer = "No mention of a Halifax commercial property sale or $420,000 proceeds anywhere in your notes.";
    expect(verifyFinancialClaims(answer, new Map(), question)).toMatchObject([
      { status: "user_input", method: "user_input", sourceIds: [] },
    ]);
    expect(verifyFinancialClaims("The proceeds were $420k.", new Map(), question)[0]?.status).toBe("insufficient_evidence");
  });

  it("does not change currency, infer the dollar country, or swap money and percentages", () => {
    expect(check("CAD 750").status).toBe("verified");
    expect(check("$750 CAD").status).toBe("verified");
    expect(check("USD 750").status).toBe("unsupported");
    expect(check("750%").status).not.toBe("verified");
    expect(check("$7").status).not.toBe("verified");
    const unknown = evidence({ row_id: "acct_1", market_value: 750 });
    expect(verifyFinancialClaims("750 CAD [acct_1]", unknown)[0]).toMatchObject({
      status: "insufficient_evidence", reason: "unknown_currency",
    });
    const mixed = evidence({ result_id: "computed_fx", rows: [
      { amount: 25, currency: "CAD" }, { amount: 25, currency: "USD" },
    ] });
    expect(verifyFinancialClaims("$25 [computed_fx]", mixed)[0]).toMatchObject({
      status: "insufficient_evidence", reason: "ambiguous_currency",
    });
  });

  it("never mistakes an empty set of matching records for a zero financial figure", () => {
    const zero = evidence({ row_id: "acct_zero", amount: 0, ytd_return_pct: 0 });
    for (const figure of ["$0", "0%", "0 pp"]) {
      expect(verifyFinancialClaims(figure + " [acct_1]", data)[0]?.status).not.toBe("verified");
    }
    expect(verifyFinancialClaims("$0 and 0% [acct_zero]", zero).map(c => c.status)).toEqual(["verified", "verified"]);
  });

  it("keeps multiple adjacent citations local to their own clauses", () => {
    expect(checkNumericGrounding("$250 [acct_1] and $750 [acct_2].", data)).toMatchObject([
      { figure: "$250", citedIds: ["acct_1"] }, { figure: "$750", citedIds: ["acct_2"] },
    ]);
    expect(checkNumericGrounding("$750 [acct_1] and $250 [acct_2].", data)).toEqual([]);
  });

  it.each(["Withdrawals were $100", "Withdrawals: -$100", "Outflows of $100"])(
    "preserves negative direction in %s", text => {
      expect(check(text)).toMatchObject({ status: "verified", value: -100 });
    },
  );

  it("rejects the opposite sign and conflicting direction even when magnitudes match", () => {
    for (const text of ["Withdrawals: +$100", "Loss: $500", "Contributions: -$500", "Equity overweight by 10 pp", "Equity overweight by -10 pp"]) {
      expect(check(text).status).not.toBe("verified");
    }
    expect(verifyFinancialClaims("Return: +2% [acct_2]", data)[0]?.status).toBe("unsupported");
    expect(verifyFinancialClaims("Return: −2% [acct_2]", data)[0]?.status).toBe("verified");
  });

  it("separates allocation, target and drift and checks the direction of a gap", () => {
    expect(check("Actual equity is 60%")).toMatchObject({ status: "verified", method: "allocation" });
    expect(check("Equity target: 70%").status).toBe("verified");
    expect(check("Equity target: 60%").status).toBe("unsupported");
    for (const text of ["Equity: -10 pp", "Equity: -10 pts", "Equity is 10 percentage points below target"]) {
      expect(check(text)).toMatchObject({ kind: "percentage_point", value: -10, status: "verified", method: "difference" });
    }
    expect(check("Equity drift: -10%").status).not.toBe("verified");
    expect(check("Cash underweight by 10 pp").status).not.toBe("verified");
  });

  it("uses a named denominator instead of the stored share of total assets", () => {
    expect(check("ABC is 20% of the portfolio").status).toBe("verified");
    expect(check("ABC is 20% of the household's equity+fixed holdings").status).toBe("unsupported");
    expect(check("ABC is 25% of the household's equity+fixed holdings")).toMatchObject({
      status: "verified", method: "allocation",
    });
    expect(check("ABC is 25% of AUM").status).toBe("unsupported");
    expect(check("ABC is 20% of equity").status).toBe("insufficient_evidence");
  });

  it("recomputes totals and weighted returns even if stale copies equal an individual account", () => {
    const stale = evidence({ ...review, total_aum: 750, weighted_ytd_return_pct: 10 });
    const result = (text: string) => verifyFinancialClaims(text + cite, stale)[0]!;
    expect(result("Total AUM: $750").status).toBe("unsupported");
    expect(result("Weighted YTD return: 10%").status).toBe("unsupported");
    expect(result("Weighted YTD return: 7%")).toMatchObject({ status: "verified", method: "weighted_return" });
    expect(result("Total cash balance: $100")).toMatchObject({ status: "verified", method: "sum" });
    expect(result("Net flows: $400")).toMatchObject({ status: "verified", method: "sum" });
    expect(result("North total AUM: $750").status).toBe("verified");
    expect(result("South total AUM: $750").status).toBe("unsupported");
  });

  it.each([
    { accounts: [{ market_value: 0, ytd_return_pct: 7 }] },
    { accounts: [{ market_value: 500, ytd_return_pct: 7 }, { market_value: 500 }] },
    { accounts: [{ market_value: 500, ytd_return_pct: 7, currency: "CAD" }, { market_value: 500, ytd_return_pct: 7, currency: "USD" }] },
    { accounts: [review.accounts[0], review.accounts[0]] },
    { accounts: [review.accounts[0], { market_value: 250, ytd_return_pct: -2 }] },
    { accounts: [{ ...review.accounts[0], household_id: "hh_a" }, { ...review.accounts[1], household_id: "hh_b" }] },
    { accounts: [{ ...review.accounts[0], currency: "USD" }, { ...review.accounts[1], currency: "USD" }] },
    { accounts: [{ ...review.accounts[0], as_of_date: "2026-01-01" }, { ...review.accounts[1], as_of_date: "2026-02-01" }] },
    { accounts: review.accounts, truncated: true },
    { accounts: review.accounts, account_count: 3 },
  ])("does not infer a weighted return from incomplete or incompatible inputs %#", override => {
    const incomplete = evidence({ ...review, ...override, weighted_ytd_return_pct: 7 });
    expect(verifyFinancialClaims("Weighted YTD return: 7%" + cite, incomplete)[0]?.status).toBe("insufficient_evidence");
  });

  it("keeps each household and cited source separate even for a single grouped result", () => {
    const clients = evidence({ result_id: "computed_clients", clients: [
      { row_id: "hh_a", name: "Rivera", total_aum: 1250, account_count: 2 },
      { row_id: "hh_b", name: "Singh", total_aum: 350, account_count: 4 },
    ] });
    const result = (sentence: string) => verifyFinancialClaims(sentence, clients)[0]!;
    expect(result("Rivera has $350 [computed_clients]").status).toBe("unsupported");
    expect(result("Rivera has $350 [hh_b]").status).not.toBe("verified");
    expect(result("Singh has 2 accounts [computed_clients]").status).toBe("unsupported");
    expect(result("Singh has 4 accounts [computed_clients]").status).toBe("verified");
    expect(result("1 Rivera household [hh_b]").status).not.toBe("verified");
    expect(result("1 Rivera household [hh_a]").status).toBe("verified");
    expect(result("2 households [hh_a] [hh_b]")).toMatchObject({
      status: "verified", method: "count_rows", sourceIds: ["hh_a", "hh_b"],
    });
  });

  it("compares named periods only for the same household, metric and currency", () => {
    const monthly = (month: number, amount: number, household = "hh_a") => ({
      result_id: "computed_activity_" + month, household_id: household,
      period: { start: "2026-" + month + "-01", end: "2026-" + (month + 1) + "-01" },
      totals: { contributions: amount, withdrawals: -1000 },
    });
    const compare = (direction: string, household?: string) => verifyFinancialClaims(
      "November's net investment was $4,500 " + direction + " than October's [computed_activity_10][computed_activity_11].",
      evidence([monthly(10, 4000), monthly(11, 8500, household)]),
    )[0]!;
    expect(compare("higher")).toMatchObject({ status: "verified", method: "difference", sourceIds: ["computed_activity_11", "computed_activity_10"] });
    expect(compare("lower").status).toBe("unsupported");
    expect(compare("higher", "hh_b").status).toBe("insufficient_evidence");
  });

  it("checks table and list citations while retaining explicit row overrides", () => {
    const table = "| North | $750 |\n| South | $250 [acct_1] |";
    for (const answer of [
      "**Accounts**" + cite + "\n\n" + table,
      "The accounts are listed here" + cite + ":\n\n" + table,
      table + "\n\nAll figures per" + cite + ".",
    ]) {
      expect(checkNumericGrounding(answer, data)).toMatchObject([{ figure: "$250", citedIds: ["acct_1"] }]);
    }
  });
});

describe("R5 evidence boundaries",()=>{
  const status=(text:string,data:object)=>verifyFinancialClaims(text+" [computed_r]", evidence({result_id:"computed_r",...data})).map(c=>c.status);
  it("does not generalize a household count to the book",()=>{
    expect(status("The book has 3 accounts",{count_unit:"account",rows:[{household_id:"hh_a",n:3},{household_id:"hh_b",n:2}]})).not.toContain("verified");
    expect(verifyFinancialClaims("The book has 5 accounts [computed_pgquery_book]",evidence({result_id:"computed_pgquery_book",truncated:false,count_unit:"account",rows:[{n:5}]}))[0]?.status).toBe("verified");
  });
  it("resolves lower-case symbols and rejects unknown tickers",()=>{
    const data={holdings:[{symbol:"ABC",market_value:200},{symbol:"DEF",market_value:750}]};
    expect(status("abc market value is $200",data)).toEqual(["verified"]);
    for(const s of ["XYZ market value is $200","abc market value is $750"]) expect(status(s,data)).not.toContain("verified");
  });
  it("never supports a portfolio total using narrative or proposed amounts",()=>{
    const profile={row_id:"hh_1",household:{household_id:"hh_1",total_aum:999,notes_summary:"Discussed $888"},
      accounts:[{account_id:"acct_a",market_value:100,status:"active"},{account_id:"acct_b",market_value:900,status:"closed"}]};
    for(const amount of [999,888,1000]) expect(verifyFinancialClaims("Portfolio value is $"+amount+" [hh_1]",evidence(profile))[0]?.status).not.toBe("verified");
    expect(verifyFinancialClaims("Portfolio value is $100 [hh_1]",evidence(profile))[0]?.status).toBe("verified");
    for(const data of [{open_tasks:[{title:"Wire $999"}]},{rows:[{after_json:{total_aum:999}}]}])
      expect(status("Portfolio value is $999",data)).not.toContain("verified");
  });
  it("checks zero counts and fractional shares",()=>{
    const data={withdrawal_count:2,holdings:[{symbol:"ABC",shares:0.39990000000000003}]};
    expect(status("0.3999 shares of ABC",data)).toEqual(["verified"]);
    expect(status("0 withdrawals",{withdrawal_count:0})).toEqual(["verified"]);
    for(const text of ["0 withdrawals","99.5 shares of ABC","0.4000 shares of ABC"]){
      const result=status(text,data);
      expect(result).toHaveLength(1);
      expect(result).not.toContain("verified");
    }
  });
  it("keeps year and direction for each comparison operand",()=>{
    const results=[2026,2025].map(y=>({result_id:"computed_m"+y,household_id:"hh_a",currency:"CAD",
      period:{start:y+"-02-01",end:y+"-03-01",end_inclusive:false},totals:{contributions:y===2026?200:120,withdrawals:0}}));
    const compare=(pair:string)=>verifyFinancialClaims("February 2026 net flows were $80 higher than February 2025 ("+pair+") [computed_m2026][computed_m2025]", evidence(results)).map(c=>c.status);
    expect(compare("$200 vs. $120")).toEqual(["verified","verified","verified"]);
    expect(compare("$120 vs. $200")).toEqual(["verified","unsupported","unsupported"]);
  });
  it("separates labels and direction from adjacent figures",()=>{
    expect(status("Net flows were $400 net of withdrawals",{totals:{contributions:500,withdrawals:-100}})).toEqual(["verified"]);
    expect(status("Unrealized gain: -$50",{unrealized_gain:-50})).toEqual(["verified"]);
    expect(status("Market value of $200 with a cost basis of $150",{market_value:200,cost_basis:150})).toEqual(["verified","verified"]);
  });
});

it("keeps dates and complete custodian counts while removing stale nested AUM from saved history",async()=>{
  const {collectThreadEvidence}=await import("./thread-evidence.js");
  const saved=collectThreadEvidence();
  saved.add({id:"q",name:"get_client_profile",input:{},content:JSON.stringify({
    row_id:"hh_1",household:{household_id:"hh_1",total_aum:999},padding:"x".repeat(26000),
    custodians:["Alpha","Beta"],accounts:[{account_id:"acct_a",market_value:100,as_of_date:"2026-01-01"}]})});
  const data=extractEvidence(saved.forAnswer(["hh_1"])[0]!.content);
  for(const [text,expected] of [["AUM as of 2026-01-01 was $100",true],["AUM was $999",false],["2 custodians",true]] as const){
    const claim=verifyFinancialClaims(text+" [hh_1]",data)[0]!;
    expect(claim.status==="verified").toBe(expected);
  }
});
it("does not certify a 110 percent split against total AUM",()=>{
  const data=evidence({result_id:"computed_r",total_aum:100,allocation:{actual:{equity_value:60,fixed_income_value:40,cash_value:10,equity_pct:60}}});
  expect(verifyFinancialClaims("Actual equity is 60% [computed_r]",data)[0]?.status).not.toBe("verified");
});

it("matches the entire trailing interval and recomputed end date",()=>{
  const data=evidence({result_id:"computed_r",cash_flows_12m:{contributions:80,withdrawals:-20,period_end:"2026-03-31"}});
  const ok=(s:string)=>verifyFinancialClaims(s+" [computed_r]",data)[0]?.status==="verified";
  expect(ok("Contributions from 2025-04-01 through 2026-03-31 were $80")).toBe(true);
  expect(ok("Contributions from 2025-04-02 through 2026-03-31 were $80")).toBe(false);
  expect(ok("Contributions from 2025-04-01 to 2026-03-31 were $80")).toBe(true);
  expect(ok("Contributions from 2025-04-01 to 2026-04-01 were $80")).toBe(false);
  expect(ok("Net flows through 2026-03-31 were $60")).toBe(true);
  expect(ok("Net flows through 2026-04-01 were $60")).toBe(false);
});

describe("R7 claim attribution",()=>{
  const check=(text:string,data:object)=>verifyFinancialClaims(text+" [computed_r]",evidence({result_id:"computed_r",...data}));
  it("recomputes gains from market value and cost basis",()=>{
    const data={holdings:[{symbol:"ABC",market_value:90,cost_basis:80,unrealized_gain:30}]};
    expect(check("ABC unrealized gain is $30",data)[0]!.status).not.toBe("verified");
    expect(check("ABC unrealized gain is $10",data)[0]!.status).toBe("verified");
  });
  it("does not borrow later citations or confuse currency prefixes",()=>{
    const data={currency:"CAD",total_aum:1000};
    expect(check("AUM is US $1,000",data)[0]!.status).not.toBe("verified");
    expect(check("AUM is CA $1,000",data)[0]!.status).toBe("verified");
    expect(check("AUM is $1,0000",data).some(c=>c.status==="verified")).toBe(false);
    expect(check("AUM is $1,000. $1,000 is available",data)[0]!.status).not.toBe("verified");
  });
  it("accepts only the upper neighbour at a positive midpoint",()=>{
    expect(check("YTD return is 2.5%",{ytd_return_pct:2.55})[0]!.status).not.toBe("verified");
    expect(check("YTD return is 2.6%",{ytd_return_pct:2.55})[0]!.status).toBe("verified");
  });
  it("does not count years, windows or fee transactions as general totals",()=>{
    expect(check("2026 portfolio review and 12 months contributions",{})).toHaveLength(0);
    expect(check("10 fee transactions",{transaction_count:10})[0]!.status).not.toBe("verified");
    expect(check("10 fee transactions",{fee_count:10})[0]!.status).toBe("verified");
  });
});

it("R8 separates signed gains, parenthetical drift and multiword target allocations", () => {
  const input = evidence({result_id:"computed_r", unrealized_gain:9.67, total_aum:100,
    allocation:{actual:{equity_value:60,fixed_income_value:40,cash_value:0,equity_pct:60,fixed_income_pct:40},
      target:{equity_pct:70,fixed_income_pct:30}, drift_pct:{equity:-10,fixed_income:10}}});
  const statuses = (text:string) => verifyFinancialClaims(text+" [computed_r]",input).map(c=>c.status);
  expect(statuses("Unrealized gain/loss: $9.67")).toEqual(["verified"]);
  expect(statuses("Actual equity is 60% (underweight by 10 pp)")).toEqual(["verified","verified"]);
  expect(statuses("Targets 30% fixed income / 70% equity")).toEqual(["verified","verified"]);
  expect(statuses("Targets 70% fixed income / 30% equity")).not.toContain("verified");
  expect(statuses("Unrealized gain/loss: -$9.67")).not.toContain("verified");
  expect(statuses("Actual equity is 60% (overweight by 10 pp)")[1]).not.toBe("verified");
});

it("R8 distinguishes a source preamble from an earlier cited amount", () => {
  const input = evidence(["note_a","email_b"].map(row_id => ({row_id, snippet:"Tuition is $28,000 per year."})));
  const check = (text:string) => verifyFinancialClaims(text,input).at(-1)?.status;
  expect(check("Per call [note_a] and email [email_b]: tuition is $28,000 per year.")).toBe("verified");
  expect(check("Per call [note_a] and email [email_b]: tuition is $29,000 per year.")).not.toBe("verified");
  expect(check("Tuition is $28,000 [note_a] and $28,000 [email_b]: fees are $28,000")).not.toBe("verified");
});

describe("V3 household totals and valuation dates", () => {
  const source = evidence({ result_id:"computed_review_demo", accounts:[
    {account_id:"acct_1",market_value:750,cash_balance:80,as_of_date:"2026-12-04"},
    {account_id:"acct_2",market_value:250,cash_balance:20,as_of_date:"2026-12-04"}],
    allocation:{actual:{equity_value:600,cash_value:100,fixed_income_value:300}} });
  const status = (s:string) => verifyFinancialClaims(s + " [computed_review_demo]",source).map(c=>c.status);
  it("binds total assets, market value and total cash to household aggregates",()=>{
    for(const s of ["Total market value is $750","The household's total assets are $600","Total cash is $80",
      "The portfolio is worth $750","Total assets are $750","Total is $750"]){
      expect(status(s),s).toEqual([expect.stringMatching(/^(unsupported|insufficient_evidence)$/)]);
    }
    for(const s of ["Total market value is $1,000","Portfolio market value is $1,000",
      "Total cash is $100","Total assets are $1,000","acct_1 market value is $750"]){
      expect(status(s),s).toEqual(["verified"]);
    }
  });
  it("enforces written and numeric valuation dates, including the comma",()=>{
    for(const day of ["October 31 2026","December 1, 2026","2026-10-31","February 30, 2026"])
      expect(status("AUM as of "+day+" was $1,000"),day).toEqual([expect.stringMatching(/^(unsupported|insufficient_evidence)$/)]);
    for(const day of ["December 4, 2026","2026-12-04","Dec 4 2026"])
      expect(status("AUM as of "+day+" was $1,000"),day).toEqual(["verified"]);
  });
  it("checks dividend payments against the correct subtype",()=>{
    const input=evidence({result_id:"computed_q",dividend_count:3,transaction_count:6});
    expect(verifyFinancialClaims("3 dividend payments [computed_q]",input).map(c=>c.status)).toEqual(["verified"]);
    expect(verifyFinancialClaims("6 dividend payments [computed_q]",input)[0]?.status).not.toBe("verified");
  });
});

describe("V4 qualifier and account controls",()=>{
  const source=evidence({result_id:"computed_review_qual",accounts:[
    {account_id:"acct_1",account_type:"RRSP",market_value:750,as_of_date:"2026-12-04"},
    {account_id:"acct_2",account_type:"TFSA",market_value:250,as_of_date:"2026-12-04"}]});
  for(const [text,expected] of [
    ["As of October 31, 2026, AUM was $1,000",false],
    ["As of December 4, 2026, AUM was $1,000",true],
    ["On October 31, 2026, AUM was $1,000",false],
    ["In October 2026, AUM was $1,000",false],
    ["Her TFSA account is worth $750",false],["Her TFSA account is worth $250",true],
    ["Her RRSP is worth $750",true],["AUM increased by $1,000",false]
  ] as const) it(text,()=>{
    const claims=verifyFinancialClaims(text+" [computed_review_qual]",source);
    expect(claims).toHaveLength(1);
    expect(claims[0]?.status==="verified").toBe(expected);
  });
  it("distinguishes holding market value from total assets and cost",()=>{
    const e=evidence({result_id:"computed_clients_test",clients:[{household_id:"hh_priya",name:"Priya Nair",
      total_aum:457821,holding_symbol:"MSFT",holding_value:110625,cost_basis:97350}]});
    expect(verifyFinancialClaims("Priya Nair holds $110625 in ZZZZ [computed_clients_test]",e)[0]?.status).not.toBe("verified");
    for(const amount of [457821,97350,110625]){
      const c=verifyFinancialClaims("Priya Nair holds $"+amount+" in MSFT [computed_clients_test]",e);
      expect(c[0]?.status==="verified").toBe(amount===110625);
    }
  });
});
it("separates swapped citations and never reuses a superseded account value",()=>{
  const e=evidence({account_id:"acct_1",market_value:750});
  extractEvidence(JSON.stringify({account_id:"acct_2",market_value:250}),e);
  const separate=verifyFinancialClaims("$250 and $750 [acct_1]; balance was $250 [acct_2]",e);
  expect(separate.map(c=>c.status==="verified")).toEqual([false,true,true]);
  const wrong=verifyFinancialClaims("Balance was $250, as of year-end [acct_1]; balance was $750, as of year-end [acct_2]",e);
  expect(wrong).toHaveLength(2);
  expect(wrong.every(c=>c.status!=="verified")).toBe(true);
  extractEvidence(JSON.stringify({account_id:"acct_1",market_value:800}),e);
  expect(verifyFinancialClaims("Balance was $750 [acct_1]",e)[0]?.status).not.toBe("verified");
  expect(verifyFinancialClaims("Balance was $800 [long-term] per statement [acct_1]",e)[0]?.status).toBe("verified");
});

describe("synthetic account attribution controls", () => {
  for (const type of ["RRSP", "TFSA", "Taxable"]) {
    for (const amount of [275, 2500, 4000]) {
      it("requires matching " + type + " evidence for " + amount, () => {
        const status = (accountType: string | null, txnType: string, claim: string) => {
          const data = evidence({ household_id:"hh_fixture", transactions:[{
            transaction_id:"txn_fixture", row_id:"txn_fixture", account_id:"acct_fixture",
            account_type:accountType, amount, txn_type:txnType, txn_date:"2026-10-18",
          }]});
          const claims = verifyFinancialClaims(type + " " + claim + " $" + amount + " [txn_fixture].", data);
          expect(claims).toHaveLength(1);
          return claims[0]!.status;
        };
        expect(status(type, "contribution", "lump-sum")).toBe("verified");
        expect(status(type, "contribution", "contribution of")).toBe("verified");
        expect(status(type === "RRSP" ? "TFSA" : "RRSP", "contribution", "lump-sum")).not.toBe("verified");
        expect(status(null, "contribution", "lump-sum")).not.toBe("verified");
        expect(status(type, "dividend", "lump-sum")).not.toBe("verified");
        expect(status(type, "contribution", "lump-sum balance")).not.toBe("verified");
      });
    }
  }
});

describe("V6 financial controls",()=>{
  const records={result_id:"computed_review_test",household_id:"hh_example",household_name:"Priya Nair",
    accounts:[{account_id:"acct_1",account_type:"RRSP",market_value:750,cash_balance:80,custodian:"North",as_of_date:"2026-12-04"},
              {account_id:"acct_2",account_type:"TFSA",market_value:250,cash_balance:20,custodian:"South",as_of_date:"2026-12-04"}]};
  const checks=(text:string)=>verifyFinancialClaims(text+" [computed_review_test]",evidence(records)).map(x=>x.status==="verified");
  it("binds each figure to its own account and date",()=>{
    for (const text of ["For her TFSA, the market value is $750","Her TFSA as of December 4, 2026 had a market value of $750",
      "acct_999 market value is $750","- As of October 31, 2026, AUM was $1,000",
      "Priya's portfolio, as of October 31, 2026, had AUM of $1,000",
      "Priya Nair's cash balance is $80","Priya Nair has $750"]) expect(checks(text),text).toEqual([false]);
    for(const text of ["Total balance is $1,000 (TFSA $750)","Her RRSP ($750) exceeds her TFSA ($750)","RRSP $750 / TFSA $750"])
      expect(checks(text),text).toEqual([true,false]);
    expect(checks("Total AUM is $1,000 (RRSP: $750, TFSA: $250)")).toEqual([true,true,true]);
    expect(checks("Portfolio cash is $100")).toEqual([true]);
    expect(checks("North total AUM is $750")).toEqual([true]);
  });
  it("does not turn a monthly total into a different month, quarter or YTD figure",()=>{
    const data=evidence({result_id:"computed_m",period:{start:"2026-02-01",end:"2026-03-01",end_inclusive:false},totals:{contributions:200}});
    for (const period of ["In March","For Q1","YTD","In February"]) {
      const result=verifyFinancialClaims(period+", contributions were $200 [computed_m]",data);
      expect(result).toHaveLength(1);
      expect(result[0]?.status==="verified",period).toBe(period==="In February");
    }
  });
  it("keeps profile facts when a partial lookup refreshes the same household",()=>{
    const data=evidence({row_id:"hh_example",household:{target_equity_pct:60},open_tasks:[{task_id:"task_a"}]});
    extractEvidence(JSON.stringify({result_id:"computed_clients_test",clients:[{row_id:"hh_example",household_id:"hh_example",total_aum:850}]}),data);
    for(const text of ["1 open task","Equity target is 60%","AUM is $850"]) {
      const claims=verifyFinancialClaims(text+" [hh_example]",data);
      expect(claims,text).toHaveLength(1);
      expect(claims[0]!.status,text).toBe("verified");
    }
  });
  it("keeps leading dates local to the claim they qualify",()=>{
    const data=evidence({...records,cash_flows_12m:{period_end:"2026-11-30",contributions:500}});
    const text="As of December 4, 2026, AUM was $1,000, and contributions through 2026-11-30 were $500 [computed_review_test]";
    expect(verifyFinancialClaims(text,data).map(c=>c.status)).toEqual(["verified","verified"]);
  });
  it("retains transaction records and custodian totals in compacted history",async()=>{
    const {collectThreadEvidence}=await import("./thread-evidence.js");
    const saved=collectThreadEvidence();
    saved.add({id:"r",name:"prepare_portfolio_review",input:{},content:JSON.stringify({...records,padding:"x".repeat(26000)})});
    saved.add({id:"a",name:"get_client_activity",input:{},content:JSON.stringify({result_id:"computed_activity_test",
      account_scope:"Historical household transactions include closed accounts.",padding:"x".repeat(26000),
      transactions:[{transaction_id:"txn_00022",account_type:"TFSA",txn_type:"contribution",amount:2500}]})});
    const data=new Map<string,Set<number>>();
    for(const item of saved.forAnswer(["computed_review_test","txn_00022"])) extractEvidence(item.content,data);
    for(const text of ["North total AUM is $750 [computed_review_test]","TFSA lump-sum $2,500 [txn_00022]"])
      expect(verifyFinancialClaims(text,data)[0]?.status,text).toBe("verified");
  });
});


describe("cited financial tables", () => {
  const data = evidence({result_id:"computed_review_test",holdings:[
    {symbol:"ABCD",market_value:120,cost_basis:100},
    {symbol:"EFGH",market_value:80,cost_basis:100},
  ]});
  const check=(header:string,symbol:string,amount:string,id="computed_review_test")=>{
    const text="| Symbol | "+header+" | Source |\n|---|---|---|\n| "+symbol+" | "+amount+" | "+(id?"["+id+"]":"")+" |";
    const claims=verifyFinancialClaims(text,data);
    expect(claims).toHaveLength(1);
    return claims[0]!.status==="verified";
  };
  it("takes the sign from the value for neutral gain/loss headings",()=>{
    for (const title of ["Gain/Loss","Unrealized Gain / Loss","**Gains/Losses**"]) {
      expect(check(title,"ABCD","+$20"),title).toBe(true);
      expect(check(title,"EFGH","-$20"),title).toBe(true);
      expect(check(title,"ABCD","-$20"),title).toBe(false);
      expect(check(title,"EFGH","+$20"),title).toBe(false);
    }
  });
  it("retains source, field, sign and symbol checks",()=>{
    expect(check("Loss","ABCD","+$20")).toBe(false);
    expect(check("Gain/Loss","ABCD","$120")).toBe(false);
    expect(check("Gain/Loss","ABCD","+$20","")).toBe(false);
    expect(check("Gain/Loss","ABCD","+$20","computed_wrong")).toBe(false);
    expect(check("Gain/Loss","XYZ","+$20")).toBe(false);
    expect(check("Gain/Loss","xyz","+$20")).toBe(false);
    expect(check("Gain/Loss","abcd","+$20")).toBe(true);
    expect(check("Gain/Loss","","+$20")).toBe(false);
  });
});

it("separates a custodian name from an explicit trust account qualifier", () => {
  const data = evidence({result_id:"computed_review_bank",household_id:"hh_local",accounts:[
    {account_id:"acct_r",account_type:"RRSP",custodian:"Shore Trust",market_value:820},
    {account_id:"acct_t",account_type:"Trust",custodian:"Shore Trust",market_value:180},
    {account_id:"acct_f",account_type:"TFSA",custodian:"Valley Capital",market_value:500},
  ]});
  for(const [claim,ok] of [
    ["Shore Trust total AUM is $1,000",true], ["Shore Trust total AUM is $180",false],
    ["Shore Trust total AUM is $1,500",false], ["Shore Trust RRSP balance is $820",true],
    ["Shore Trust Trust account balance is $820",false], ["Trust account at Shore Trust is $180",true],
    ["Trust account at Shore Trust is $820",false], ["Trust balance is $820",false]
  ] as const) {
    const claims=verifyFinancialClaims(claim+" [computed_review_bank]",data);
    expect(claims).toHaveLength(1);
    expect(claims[0]!.status==="verified",claim).toBe(ok);
  }
});

describe("Step 6 independent confirmation", () => {
  const review = { result_id:"computed_review_x", household_id:"hh_one", accounts:[
    {account_id:"acct_one",account_type:"RRSP",market_value:750,as_of_date:"2026-12-04"},
    {account_id:"acct_two",account_type:"TFSA",market_value:250,as_of_date:"2026-12-04"},
  ], cash_flows_12m:{contributions:500,period_end:"2026-11-30"} };
  it.each([
    ["AUM was $1,000, and in her TFSA, the value is $750",false],
    ["AUM was $1,000, and in her RRSP, the value is $750",true],
    ["Contributions were $500, and as of October 31, 2026, AUM was $1,000",false],
    ["Contributions were $500, and as of December 4, 2026, AUM was $1,000",true],
  ] as const)("retains the qualifier after a previous figure in %s",(text,expected)=>{
    const claims = verifyFinancialClaims(text+" [computed_review_x]",evidence(review));
    expect(claims).toHaveLength(2);
    expect(claims[1]!.status === "verified").toBe(expected);
  });
  it.each(["computed_clients_old","hh_one"])("supersedes prior client AUM in %s",source=>{
    const data=evidence({result_id:"computed_clients_old",clients:[
      {household_id:"hh_one",total_aum:1700}
    ]});
    const status=(value:number,id:string)=>verifyFinancialClaims("AUM is $"+value+" ["+id+"]",data)[0]!.status;
    expect(status(1700,source)).toBe("verified");
    extractEvidence(JSON.stringify(review),data);
    expect(status(1700,source)).not.toBe("verified");
    expect(status(1000,"computed_review_x")).toBe("verified");
    const other=evidence({result_id:"computed_clients_both",clients:[
      {household_id:"hh_one",total_aum:1700},{household_id:"hh_two",total_aum:4200}
    ]});
    extractEvidence(JSON.stringify(review),other);
    expect(verifyFinancialClaims("AUM is $4,200 [hh_two]",other)[0]!.status).toBe("verified");
    expect(verifyFinancialClaims("AUM is $1,700 [computed_clients_both]",other)[0]!.status).not.toBe("verified");
  });
});

it("binds slash dates to a transaction's date",()=>{
  const data=evidence({transaction_id:"txn_fixture",txn_type:"contribution",txn_date:"2026-10-18",amount:500});
  for (const day of ["10/18","10/18/2026","10/19","10/18/2025"]) {
    const claim=verifyFinancialClaims("Contribution on "+day+" was $500 [txn_fixture]",data);
    expect(claim[0]!.status==="verified",day).toBe(day==="10/18" || day==="10/18/2026");
  }
});
