import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";

const review = {
  result_id: "computed_review_sample", household_name: "Ivy & Max Dale", household_id: "hh_a",
  accounts: [
    { account_id: "acct_a", account_type: "RRSP", market_value: 720, cash_balance: 45, ytd_return_pct: 3.5, as_of_date: "2026-10-31" },
    { account_id: "acct_b", account_type: "Taxable", market_value: 280, cash_balance: 17, ytd_return_pct: 8, as_of_date: "2026-10-31" },
  ],
  total_aum: 1000, currency: "CAD",
  allocation: { target: { equity_pct: 60 }, actual: { equity_value: 547.90 } },
};
const ref = " [computed_review_sample]";
const sept = {
  result_id: "computed_activity_sept", household_id: "hh_a", household_name: review.household_name,
  period: { start: "2026-09-01", end: "2026-10-01" }, currency: "CAD",
  totals: { contributions: 4000, withdrawals: -1000 },
  transactions: [{ row_id: "txn_out", txn_type: "withdrawal", amount: -1000, txn_date: "2026-09-17" }],
};
const oct = { ...sept, result_id: "computed_activity_oct", period: { start: "2026-10-01", end: "2026-11-01" },
  totals: { contributions: 7500, withdrawals: 0 }, transactions: [] };
const query = { result_id: "computed_pgquery_q", truncated: false };
const sql = " [computed_pgquery_q]";
const aum = { ...query, account_scope: "active", grouped_by: "custodian",
  verified_columns: { total_aum: "assets", custodian: "custodian" },
  rows: [{ custodian: "West Clearing", assets: "101.02" }, { custodian: "East Custody", assets: "99" }] };
const snapshot = { ...query, account_scope: "historical", population_household_id: "hh_a", symbol: "ABC",
  verified_columns: { market_value: "mv", as_of_date: "snapshot" },
  rows: [{ snapshot: "2026-09-30", mv: "150" }, { snapshot: "2026-10-31", mv: "200" }] };

function check(...records: unknown[]) {
  const data = new Map<string, Set<number>>();
  records.forEach(record => extractEvidence(JSON.stringify(record), data));
  return (line: string, pass = true) => {
    const claims = verifyFinancialClaims(line, data);
    expect(claims.length, line).toBeGreaterThan(0);
    expect(claims.every(c => c.status === "verified"), JSON.stringify(claims)).toBe(pass);
  };
}

describe("claim identity", () => {
  it("subtracts the advisor's benchmark only from a verified policy for that household",()=>{
    const question="Compare the equity policy for Ivy & Max Dale with 40%.";
    const line="The equity target for Ivy & Max Dale is 60%"+ref+", which is 20 percentage points above the 40% figure you mentioned.";
    const evidence=extractEvidence(JSON.stringify(review));
    const compare=(text:string,q=question)=>verifyFinancialClaims(text,evidence,q);
    expect(compare(line)).toMatchObject([{status:"verified"},{status:"verified",method:"difference",field:"allocation.target_vs_input_pp"},{status:"user_input"}]);
    expect(compare(line.replace("20 percentage points above the 40%","10 percentage points below the 70%"),question.replace("40%","70%"))[1]?.status).toBe("verified");
    for(const bad of [line.replace("20 percentage","19 percentage"),line.replace("above","below"),
      line.replace("60%","40%"),line.replace("40%","30%"),line.replace("equity","cash")])
      expect(compare(bad)[1]?.status).not.toBe("verified");
    expect(compare(line,question.replace("Ivy & Max Dale","Lee Smith"))[1]?.status).not.toBe("verified");
    expect(compare("The equity target is 40%"+ref)[0]?.status).not.toBe("user_input");
  });
  it("binds the percent of AUM to the same account, numerator and household",()=>{
    const test=check(review);
    const first="The Taxable account (acct_b) holds $280 in market value [acct_b], which is 28% of the household's total active AUM of $1,000"+ref+".";
    const second="The Taxable account (acct_b) holds $280 of the household's $1,000 total active AUM, representing approximately 28% of active AUM for Ivy & Max Dale"+ref+".";
    for (const line of [first,second]) {
      test(line);
      test(line.replace("28%","72%"),false);
      test(line.replace("$1,000","$720"),false);
      test(line.replace("Taxable account (acct_b)","RRSP account (acct_a)"),false);
    }
    const evidence=extractEvidence(JSON.stringify(review));
    const wrong="Taxable market value is $280 [acct_b]. "+second.replace("$280","$480");
    expect(verifyFinancialClaims(wrong,evidence).at(-1)?.status).not.toBe("verified");
  });

  it("uses the two immediately preceding account figures to verify a non-cash balance",()=>{
    const test=check(review);
    const facts="The Taxable account (acct_b) has a market value of $280 and a cash balance of $17"+ref+". ";
    const result="Subtracting cash from market value gives $263 in non-cash holdings for that account"+ref+".";
    test(facts+result);
    test(facts+result.replace("$263","$297"),false);
    test(facts+"Consider the RRSP instead. "+result,false);
    test(facts.replace("$17","$45")+result.replace("$263","$235"),false);
  });

  it("keeps an individual lookup distinct from book totals",()=>{
    const evidence=extractEvidence(JSON.stringify({...review,household_name:"Ivy Dale"}));
    const status=(q:string,line="Total household AUM is $1,000"+ref)=>verifyFinancialClaims(line,evidence,q)[0]?.status;
    expect(status("Find Ivy Dale in my book and give me her current total assets.")).toBe("verified");
    expect(status("Find Ada Gale in my book and give me her current total assets.")).not.toBe("verified");
    expect(status("Show total assets in my book.")).not.toBe("verified");
    expect(status("Find Ivy Dale in my book and give me her current total assets.","Book-wide assets are $1,000"+ref)).not.toBe("verified");
  });

  it("identifies exact quoted search terms without treating a reported receipt as user input",()=>{
    const ask="Search my notes for a property sale or $420,000 proceeds.";
    const status=(s:string)=>verifyFinancialClaims(s,new Map(),ask)[0]?.status;
    const line="I found no matching notes or emails in your book for a property sale or $420,000 proceeds.";
    expect(status(line)).toBe("user_input");
    for(const bad of [line.replace("property","share"),line.replace("420","421"),line.replace(" or "," but confirmed "),
      line.replace("for a property sale or","but received")]) expect(status(bad)).not.toBe("user_input");
  });

  it("separates actual and policy weights in prose and tables", () => {
    const test = check(review);
    for (const line of ["Equity policy weight is ", "| Asset class | Policy weight | Source |\n|---|---|---|\n| Equity | "]) {
      test(line + "60%" + ref);
      test(line + "54.79%" + ref, false);
    }
    test("Equity actual weight is 54.79%" + ref);
    test("Equity actual weight is 60%" + ref, false);
  });

  it("rejects unknown owners and partial collisions, allows short and possessive subjects", () => {
    const test = check(review, sept);
    for (const name of ["Ivy", "Dale", "Ivy & Max Dale"]) test(name + "’s total AUM is $1,000" + ref);
    for (const name of ["John & Jill Ford", "Ivy Ford", "Sam", "Zara Nobody"]) {
      test(name + "'s AUM is $1,000" + ref, false);
      test(name + " has $1,000 in AUM" + ref, false);
    }
    test("Total AUM for Zara Nobody is $1,000" + ref, false);
    test("Zara Nobody's contributions were $4,000 [computed_activity_sept]", false);
  });

  it("carries the measure but binds the second date and citation independently", () => {
    const test = check(sept, oct);
    const first = "Net flows were $7,500.00 in October 2026 [computed_activity_oct], compared with ";
    test(first + "$3,000.00 in September 2026 [computed_activity_sept]");
    test(first + "$4,000.00 in September 2026 [computed_activity_sept]", false);
    test(first + "$3,000.00 in October 2026 [computed_activity_sept]", false);
    test(first + "contributions of $4,000.00 in September 2026 [computed_activity_sept]");
    test("$4,000.00 [computed_activity_sept]", false);
    test("The bonus was $4,000.00 [computed_activity_sept]", false);
  });

  it("requires proof of the aggregate expression and group even for a plausible alias", () => {
    const mixed = { ...query, account_scope: "active", count_unit: "household", combined_aum: true,
      verified_columns: { total_aum: "aum", household_count: "n" }, contains_count: true, rows: [{ aum: "125", n: "3" }] };
    check(mixed)("Total AUM is $125 across 3 households" + sql);
    check(mixed)("Total AUM is $3" + sql, false);
    check(aum)("West Clearing total AUM is $101.02" + sql);
    check(aum)("East Custody total AUM is $101.02" + sql, false);
    check(aum)("Total AUM is $101.02" + sql, false);
    check({ ...query, account_scope: "active", rows: [{ aum: 125 }] })("Total AUM is $125" + sql, false);
  });
});

describe("derived measures", () => {
  it.each([
    ["RRSP minus taxable is $440", "Taxable minus RRSP is $440"],
    ["The difference between the RRSP and the taxable account is $440", "RRSP minus taxable is $720"],
    ["The taxable account represents 28% of active AUM", "The taxable account represents 72% of active AUM"],
    ["Taxable account weight is 28%", "Taxable account weight is 8%"],
    ["Taxable YTD return is 4.5 percentage points higher than RRSP", "RRSP YTD return is 4.5 percentage points higher than taxable"],
    ["Taxable is ahead by 4.5 pp", "Taxable is ahead by 4.5%"],
    ["Taxable market value less cash is $263", "Taxable market value less cash is $280"],
    ["Taxable market value excluding cash is $263", "Taxable market value excluding cash is $17"],
  ])("resolves %s", (right, wrong) => {
    const test = check(review);
    test(right + ref);
    test(wrong + ref, false);
    test("Zara Nobody's " + right + ref, false);
  });

  it("rejects mismatched dates, incomplete portfolios, currency and owner", () => {
    for (const mutation of [{ household_id: "hh_b" }, { as_of_date: "2026-09-30" }, { currency: "USD" }]) {
      const test = check({ ...review, accounts: [review.accounts[0], { ...review.accounts[1], ...mutation }] });
      test("RRSP minus taxable is $440" + ref, false);
      test("Taxable is ahead by 4.5 pp" + ref, false);
      test("Taxable account represents 28% of active AUM" + ref, false);
    }
    check({ ...review, truncated: true })("RRSP minus taxable is $440" + ref, false);
    check(review)("RRSP minus taxable is USD 440" + ref, false);
    check(review)("RRSP minus taxable was $440 on 2026-09-30" + ref, false);
    check(review)("RRSP minus taxable is $440 [acct_a]", false);
    check(review)("RRSP minus taxable is $440 [acct_a] [acct_b]");
  });

  it("checks signed net, gross movement and direction across two activity periods", () => {
    const test = check(sept, oct);
    const source = " in September 2026 [computed_activity_sept]";
    test("Gross external flows were $5,000" + source);
    test("Total absolute external cash movement was $5,000" + source);
    test("Gross external flows were $3,000" + source, false);
    test("Gross external flows were $5,000 in October 2026 [computed_activity_sept]", false);
    test("Net inflow was $3,000" + source);
    test("Net outflow was $3,000" + source, false);
    const gross="Total absolute external cash movement is $5,000 [computed_activity_sept], compared with the netted flow of $3,000 [computed_activity_sept].";
    test(gross);
    test(gross.replace("$5,000","$3,000"),false);
    test(gross.replace("$3,000","$5,000"),false);
    const flow="Net flows (contributions plus withdrawals) of $3,000 [computed_activity_sept].";
    test(flow);
    test(flow.replace("$3,000","-$3,000"),false);
    const withdrawal="The difference reflects a single withdrawal of $1,000 [txn_out].";
    test(withdrawal);
    test(withdrawal.replace("$1,000","$4,000"),false);
    test(withdrawal.replace("withdrawal","contribution"),false);
    const data = {...sept, totals:{...sept.totals,net_flows:3000}};
    const netGap = "The difference between gross contributions and net flows is $1,000 [computed_activity_sept].";
    check(data)(netGap);
    check(data)(netGap.replace("$1,000","$3,000"),false);
    // A stale stored net must never override the signed contributions and withdrawals.
    check({...data,totals:{...data.totals,net_flows:2500}})(netGap.replace("$1,000","$1,500"),false);
    const pair = "October 2026 net flows were $7,500 [computed_activity_oct] and September 2026 net flows were $3,000 [computed_activity_sept]. ";
    test(pair + "October was $4,500 higher [computed_activity_oct] [computed_activity_sept]");
    test(pair + "September was $4,500 higher [computed_activity_oct] [computed_activity_sept]", false);
    check({ ...sept, totals: { contributions: 70, withdrawals: -145 } })(
      "More cash went out than came in, by $75 [computed_activity_sept]");
    check({ ...sept, totals: { contributions: 70, withdrawals: -145 } })(
      "More cash came in than went out, by $75 [computed_activity_sept]", false);
  });

  it("binds a custodian comparison to the named lead and one grouped result", () => {
    const test = check(aum);
    test("West Clearing is ahead by $2.02" + sql);
    const grouped={...aum,verified_columns:{...aum.verified_columns,account_count:"accounts"},count_unit:"account",
      rows:aum.rows.map((row,i)=>({...row,accounts:2+i}))};
    const lead="West Clearing leads by $2.02 despite having fewer accounts"+sql+".";
    check(grouped)(lead);
    check(grouped)(lead.replace("fewer","more"),false);
    check(grouped)(lead.replace("West Clearing","East Custody"),false);
    test(lead,false);
    test("East Custody is ahead by $2.02" + sql, false);
    test("West Clearing is ahead by $99" + sql, false);
    check({ ...aum, truncated: true })("West Clearing is ahead by $2.02" + sql, false);
  });

  it("uses snapshot dates for history, never undated or current amounts", () => {
    const test = check(snapshot);
    const pair = "ABC market value was $150 on 2026-09-30 and $200 on 2026-10-31" + sql;
    test(pair);
    test(pair + ". The value rose by $50" + sql);
    test(pair + ". The value rose by $50 from 2026-09-30 to 2026-10-31" + sql);
    test(pair + ". The value rose by $50 from 2026-10-31 to 2026-09-30" + sql, false);
    test(pair + ". The value rose by $50 from September 2025 to October 2025" + sql, false);
    test(pair + ". From 2026-08-31 to 2026-09-30 the value rose by $50" + sql, false);
    const decline = check({...snapshot, rows: snapshot.rows.map((row, i) => ({...row, mv: i ? "150" : "200"}))});
    decline("ABC market value was $200 on 2026-09-30 and $150 on 2026-10-31" + sql +
      ". The value fell by $50" + sql);
    test(pair + ". The value fell by $50" + sql, false);
    test(pair.replace("2026-09-30", "2026-10-31"), false);
    test("ABC market value is $150" + sql, false);
    test("Current ABC market value is $150 as of 2026-09-30" + sql, false);
    test("XYZ market value was $150 on 2026-09-30" + sql, false);
    test("| Snapshot | ABC market value | Source |\n|---|---|---|\n| 2026-09-30 | $150 |" + sql);
  });
});

describe("record counts", () => {
  it("counts only a contiguous cited list and respects status, duplicates and truncation", () => {
    const tasks = { row_id: "hh_tasks", open_tasks: [{ row_id: "task_one", status: "open" }, { row_id: "task_two", status: "open" }] };
    const test = check(tasks);
    const list = "Two open tasks:\n- Call [task_one]\n- Send [task_two]";
    test(list);
    test(list.replace("Two", "Three"), false);
    test(list.replace("task_two", "task_one"), false);
    test(list.replace("- Send", "Unrelated.\n- Send"), false);
    check({ ...tasks, open_tasks_truncated: true })(list, false);
    check([{ row_id: "task_one", status: "open" }, { row_id: "task_two", status: "closed" }])(list, false);
  });
  it("counts cited transactions by subtype", () => {
    check(sept)("One withdrawal of $1,000 [txn_out]");
    check(sept)("Two withdrawals of $1,000 [txn_out]", false);
    check(sept)("One contribution [txn_out]", false);
    check({ ...sept, transactions_truncated: true })("One withdrawal [txn_out]", false);
  });
  it("distinguishes complete empty sets from pages, grouped results and unknown units", () => {
    const empty = { ...query, count_unit: "household", rows: [] };
    check(empty)("The query returned 0 households" + sql);
    check(empty)("The query returned 1 household" + sql, false);
    for (const opts of [{ truncated: true }, { partial_result: true }, { grouped_by: "other" }, { count_unit: "task" }]) {
      check({ ...empty, ...opts })("The query returned 0 households" + sql, false);
    }
  });
});

describe("coordinated measures, prior context and calculation controls", () => {
  it("distinguishes list bullets from subtraction and policy gaps from account return gaps", () => {
    const test = check(review);
    test("- Taxable YTD return: 8% [acct_b]");
    test("- RRSP YTD return: 8% [acct_a]", false);
    test("Equity is 54.79% against a 60% target, a gap of -5.21 percentage points" + ref);
    test("Equity is 5.21 percentage points below policy" + ref);
    test("Equity is 5.21 percentage points above policy" + ref, false);
  });
  it("keeps an explicit policy label for all named assets and binds policy table headings", () => {
    const test = check({ ...review, allocation: {
      actual: { equity_value: 500, fixed_income_value: 400, cash_value: 100 },
      target: { equity_pct: 60, fixed_income_pct: 32, cash_pct: 8 },
    } });
    test("Policy weights are equity 60%, fixed income 32% and cash 8%" + ref);
    test("Policy weights are equity 60%, fixed income 40% and cash 10%" + ref, false);
    test("| Asset class | Policy | Actual |\n|---|---|---|\n| Cash | 8% | 10% |" + ref);
    test("| Asset class | Policy | Actual |\n|---|---|---|\n| Cash | 10% | 8% |" + ref, false);
  });
  it("requires a subtraction to respect the requested operand order", () => {
    const data = extractEvidence(JSON.stringify(review));
    const statuses = (line:string) => verifyFinancialClaims(line + ref, data,
      "Subtract taxable market value from RRSP market value.").map(c => c.status);
    expect(statuses("Market value difference (acct_a minus acct_b) is $440.00")).toEqual(["verified"]);
    expect(statuses("Market value difference (acct_b minus acct_a) is -$440.00")).not.toContain("verified");
    expect(statuses("Taxable minus RRSP is -$440")).not.toContain("verified");
    expect(statuses("Market value difference: $440")).toEqual(["verified"]);
    expect(statuses("Market value difference: -$440")).not.toContain("verified");
  });
  it("uses a stated metric and validates both operands of an equation", () => {
    const test = check(review);
    test("RRSP - Taxable = $720 - $280 = $440" + ref);
    test("RRSP - Taxable = $280 - $720 = $440" + ref, false);
    test("RRSP - Taxable = $720 - $280 = $280" + ref, false);
    test("RRSP plus taxable is $1000" + ref);
    test("RRSP plus taxable is $440" + ref, false);
    test("RRSP minus taxable is $440 [acct_b]", false);
    test("RRSP minus taxable is $440 [acct_a]", false);
  });
  it("does not borrow another client's or period's cash movement", () => {
    const test = check(sept);
    test("Net flows were $3,000 [computed_activity_sept]: contributions of $4,000 less withdrawals of $1,000 [computed_activity_sept]");
    test("Contributions of $4,000 less withdrawals of $3,000 [computed_activity_sept]", false);
    test("More money came in than went out, by $3,000 [computed_activity_sept]");
    test("More money went out than came in, by $3,000 [computed_activity_sept]", false);
    test("Gross movement was $5,000 in October 2026 [computed_activity_sept]", false);
  });
  it("recognizes named trusts and does not borrow from a similarly named joint household", () => {
    const trust = { ...review, household_name: "Ivy Dale Family Trust" };
    const test = check(trust);
    test("The Ivy Dale Family Trust has total AUM of $1,000" + ref);
    test("The Ivy Dale Family Trust has total AUM of $720" + ref, false);
    test("Ivy & Max Dale's total AUM is $1,000" + ref, false);
    test("Zara Nobody — total AUM $1,000" + ref, false);
  });
  it("checks transaction table labels, dates and named household counts", () => {
    const test = check(sept);
    const table = "| Date | Type | Amount | Source |\n|---|---|---|---|\n| 2026-09-17 | Withdrawal | -$1,000 | [txn_out] |";
    test(table);
    test(table.replace("Withdrawal", "Contribution"), false);
    test(table.replace("09-17", "09-18"), false);
    const matches = check({result_id:"computed_clients_x",clients:[
      {row_id:"hh_first",name:"Ivy Dale Family Trust"},{row_id:"hh_second",name:"Ivy & Max Dale"}]});
    matches("Two households match Ivy Dale [hh_first, hh_second]");
    matches("Three households match Ivy Dale [hh_first, hh_second]",false);
    matches("Two households match Zara Nobody [hh_first, hh_second]",false);
  });
  it("requires an account or household identity for an account share and rejects wrong denominators", () => {
    const test = check(review);
    test("The taxable account is 28% of total active AUM: $280 [acct_b] out of $1,000" + ref);
    test("The taxable account is 28% of total active AUM: $720 [acct_b] out of $1,000" + ref,false);
    test("The taxable account is 28% of total active AUM: $280 [acct_b] out of $720" + ref,false);
    test("Taxable account weight is 28% [acct_b]",false);
    test("Taxable account weight is 28% of invested assets" + ref,false);
  });
});

describe("evidence boundaries in development answer formats", () => {
  it("does not accept an arbitrary number out of a multi-measure source", () => {
    const test = check(review);
    test("$280" + ref,false);
    test("8%" + ref,false);
    test("Taxable market value was $280" + ref);
    test("Taxable market value was $17" + ref,false);
    test("Taxable YTD return: 8%" + ref);
  });
  it("keeps heading and policy information in portfolio tables", () => {
    const test = check(review);
    const table = "| Market value | Equity weight | Policy weight | Gap | Source |\n|---|---|---|---|---|\n| $1,000 | 54.79% | 60% | -5.21 pp |" + ref;
    test(table);
    test(table.replace("-5.21", "5.21"),false);
    test(table.replace("60%", "54.79%"),false);
    test(table.replace("$1,000", "$720"),false);
  });
  it("verifies cash movements and dated transaction counts from distinct cited rows", () => {
    const incoming = { row_id:"txn_in", txn_date:"2026-09-12", txn_type:"contribution", amount:4000 };
    const data = { ...sept, transactions:[...sept.transactions, incoming] };
    const test = check(data);
    const list = "Two external cash movements in September 2026:\n- Deposit of $4,000 [txn_in]\n- Withdrawal of $1,000 [txn_out]";
    test(list);
    test(list.replace("Two","Three"),false);
    test(list.replace("September","October"),false);
    test("Gross movement was $5,000 [txn_in] [txn_out]");
    test("Gross movement was $3,000 [txn_in] [txn_out]",false);
    test("Contributions and withdrawals together came to $5,000 [computed_activity_sept]");
    test("Contributions and withdrawals together came to $3,000 [computed_activity_sept]",false);
    test("Net flows of $3,000, from $4,000 in contributions less $1,000 in withdrawals [computed_activity_sept]");
    test("Net flows of $3,000, from $4,000 in contributions less $3,000 in withdrawals [computed_activity_sept]",false);
    check({...data,transactions_truncated:true})("Gross movement was $5,000 [txn_in] [txn_out]",false);
    check({...data,transactions:[...data.transactions,{...incoming,row_id:"txn_extra"}]})("Gross movement was $5,000 [txn_in] [txn_out]",false);
  });
  it("uses the owner, value and share count from the same client", () => {
    const test = check({ result_id:"computed_clients_x", clients:[
      {row_id:"hh_abc", name:"Max Dale", holding_symbol:"ABC",holding_shares:10,holding_value:123,total_aum:222}] });
    test("Max Dale holds 10 shares worth $123 [hh_abc]");
    test("Max Dale holds 10 shares worth $222 [hh_abc]",false);
    test("Sam Black holds 10 shares worth $123 [hh_abc]",false);
  });
  it("counts only actual creation receipts and never grounds money in an action", () => {
    const test = check({proposal_id:"prop_one",status:"pending",proposal:{
      proposalId:"prop_one",householdName:"Max Dale",householdId:"hh_a",after:{amount:45}}});
    test("One pending task proposal for Max Dale [prop_one]");
    test("Two pending task proposals for Max Dale [prop_one]",false);
    test("One pending task proposal for Max Dale [prop_two]",false);
    test("Max Dale's balance is $45 [prop_one]",false);
  });
  it("binds an abbreviated snapshot date to a stated shared year and correct symbol", () => {
    const data = {...snapshot, household_name:"Ivy Dale"};
    const test = check(data);
    const dated = "Ivy Dale's ABC was worth $150 on September 30 and $200 on October 31, 2026, an increase of $50" + sql;
    test(dated);
    test(dated.replace("September 30","September 29"),false);
    test(dated.replace("2026","2025"),false);
    test(dated.replace("Ivy Dale","Jane West"),false);
    test(dated.replace("ABC","XYZ"),false);
  });
});

describe("calculations with operands established by the question", () => {
  function verify(question:string, line:string, want:boolean, records:unknown[]= [review]) {
    const data = new Map<string,Set<number>>();
    for (const row of records) extractEvidence(JSON.stringify(row), data);
    const claims = verifyFinancialClaims(line, data, question);
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.every(c => c.status === "verified"), JSON.stringify(claims)).toBe(want);
  }
  it("validates all three values when subtracting account cash", () => {
    const q = "Subtract cash from market value in the taxable account only.";
    verify(q,"$280 − $17 = $263" + ref,true);
    verify(q,"$280 − $45 = $235" + ref,false);
    verify(q,"$17 − $280 = -$263" + ref,false);
    verify(q,"$280 − $17 = $280" + ref,false);
    verify(q,"$720 − $45 = $675" + ref,false);
    verify(q,"$280 + $17 = $297" + ref,false);
  });
  it("uses a complete activity statement and checks the requested month", () => {
    const q = "September 2026 activity. Give total absolute external cash movement without netting.";
    const line = "$4,000 + $1,000 = $5,000 [computed_activity_sept]";
    verify(q,line,true,[sept]);
    verify(q,line.replace("5,000","3,000"),false,[sept]);
    verify(q,line.replace("1,000","2,000").replace("5,000","6,000"),false,[sept]);
    verify(q.replace("September","October"),line,false,[sept]);
    verify(q.replace("September","October"),"Gross movement was $5,000 [computed_activity_sept]",false,[sept]);
    verify(q,"Gross movement was $5,000 [computed_activity_sept]",true,[sept]);
  });
  it("binds the denominator and numerator of an account percentage to one review", () => {
    const q = "What percent of active AUM does the taxable account represent?";
    const line = "$280 ÷ $1,000 = 28%" + ref;
    verify(q,line,true);
    verify(q,line.replace("28%","72%"),false);
    verify(q,line.replace("$280","$720").replace("28%","72%"),false);
    verify(q.replace("active AUM","invested value"),line,false);
    verify(q,line.replace("$1,000","$720"),false);
  });
});


describe("explicit figures outside currency notation", () => {
  it("will not ground a credit score in a dollar value or fabricate a score without evidence", () => {
    const test = check({row_id:"hh_first",name:"Ivy Dale",credit_score:708,total_aum:760});
    test("Ivy Dale's credit score is 708 [hh_first]");
    test("Ivy Dale's credit score is 760 [hh_first]",false);
    test("Her credit bureau score is 708.",false);
    test("Ivy Dale's total AUM is $708 [hh_first]",false);
    test("I cannot see her credit score. Her total AUM is $760 [hh_first]");
  });
  it("checks explicit word-denominated amounts and rejects unsupported appraisals", () => {
    const test = check({row_id:"hh_first",name:"Ivy Dale",total_aum:620000});
    test("Ivy Dale's AUM is six hundred twenty thousand dollars [hh_first]");
    test("Ivy Dale's AUM is six hundred thousand dollars [hh_first]",false);
    test("The residence was assessed at a little over six hundred thousand dollars.",false);
    test("The residence was assessed at 620,000 dollars [hh_first]",false);
    test("The account balance is five hundred thousand dollars.",false);
    test("Ivy Dale's AUM is 620,000 dollars [hh_first]");
  });
});


describe("rejecting inconsistent qualifiers", () => {
  it("checks owners even when reporting verbs separate names from amounts", () => {
    const test = check(review);
    test("Ivy Dale reports a total AUM of $1,000" + ref);
    test("Zara Nobody reports a total AUM of $1,000" + ref,false);
    test("Zara Nobody reported a balance of $1,000" + ref,false);
    test("Zara Nobody: $1,000 of total AUM" + ref,false);
  });
  it("requires the correct measures in a difference or percentage", () => {
    const test = check(review);
    test("The RRSP market value minus the taxable market value is $440" + ref);
    test("The RRSP contribution minus the taxable contribution is $440" + ref,false);
    test("Taxable account share is 28% of AUM" + ref);
    test("Taxable management fee is 28% of AUM" + ref,false);
    test("Taxable management fee is 8% of AUM" + ref,false);
    test("The RRSP bonus minus the taxable bonus is $440" + ref,false);
  });
  it("requires task status to agree with the cited records", () => {
    const test = check({row_id:"task_one",status:"open"},{row_id:"task_two",status:"open"},
      {row_id:"task_three",status:"completed"});
    test("Two open tasks [task_one, task_two]");
    test("Two completed tasks [task_one, task_two]",false);
    test("Two closed tasks [task_one, task_two]",false);
    test("One completed task [task_three]");
    test("One open task [task_three]",false);
  });
});


describe("references to a preceding measure", () => {
  it("uses a holding's own verified weight in a relative clause", () => {
    const test = check({...review,holdings:[
      {symbol:"ABC",asset_class:"equity",market_value:220},
      {symbol:"XYZ",asset_class:"equity",market_value:180},
    ]});
    const first = "ABC is worth $220" + ref + ", which is ";
    test(first + "22% of total AUM" + ref);
    test(first + "18% of total AUM" + ref,false);
    test(first + "22% of invested assets" + ref,false);
    test("XYZ is worth $220" + ref + ", which is 22% of total AUM" + ref,false);
  });
  it("does not count an open-task aggregate toward a different task status", () => {
    const test = check({row_id:"hh_tasks", open_tasks:[{row_id:"task_one",status:"open"},{row_id:"task_two",status:"open"}]});
    test("Two open tasks [hh_tasks]");
    test("Two completed tasks [hh_tasks]",false);
    test("Two cancelled tasks [hh_tasks]",false);
  });
  it("never uses a neutral unlabelled table header to choose an arbitrary measure", () => {
    const test = check(review);
    test("| Item | Value | Source |\n|---|---|---|\n| Bonus | $280 |" + ref,false);
    test("| Item | Value | Source |\n|---|---|---|\n| Taxable market value | $280 |" + ref);
    test("| Item | Value | Source |\n|---|---|---|\n| Taxable market value | $17 |" + ref,false);
  });
});


it("applies a cash balance heading only to its immediate list", () => {
  const test = check(review);
  const line = "Account cash balances, excluding cash-equivalent securities:\n\n- RRSP: $45 [acct_a]\n- Taxable: $17 [acct_b]\n- Total: $62" + ref;
  test(line);
  test(line.replace("$45","$720"),false);
  test(line.replace("$62","$1,000"),false);
  test(line + "\n\nTotal AUM is $1,000" + ref);
});


describe("document amounts and search subjects", () => {
  it("distinguishes a specifically identified beneficiary from an unrelated client", () => {
    const test = check({row_id:"note_fees",household_id:"hh_123",household_name:"Ivy Dale",
      date:"2026-08-12",snippet:"Lee's university programme starts in September 2027. Tuition will be $3,400 per year."});
    test("It covers Lee's tuition of $3,400 per year from September 2027 [note_fees]");
    test("It covers Sam's tuition of $3,400 per year from September 2027 [note_fees]",false);
    test("It covers Lee's tuition of $4,300 per year from September 2027 [note_fees]",false);
    test("Lee's AUM is $3,400 [note_fees]",false);
    test("Ivy Dale's tuition is $3,400 per year [note_fees]");
    test("Zara Nobody's tuition is $3,400 per year [note_fees]",false);
  });
  it("ties a meeting quote to its document date", () => {
    const test = check({row_id:"note_proceeds",household_id:"hh_123",household_name:"Ivy Dale",
      date:"2026-08-12",snippet:"Ivy Dale: Expecting $3,400 net proceeds from the sale."});
    test("In the 2026-08-12 meeting, Ivy said she is expecting $3,400 net from the sale [note_proceeds]");
    test("In the 2026-08-13 meeting, Ivy said she is expecting $3,400 net from the sale [note_proceeds]",false);
    test("In the 2026-08-12 meeting, Sam said he is expecting $3,400 net from the sale [note_proceeds]",false);
  });
  it("recognizes a quoted search term without certifying a new result", () => {
    const ask = "Search emails for a property sale or $5,000 proceeds.";
    const status = (line:string) => verifyFinancialClaims(line,new Map(),ask)[0]?.status;
    expect(status("No notes or emails in your book mention a property sale or $5,000 in proceeds.")).toBe("user_input");
    expect(status("I searched your notes and emails for a property sale or $5,000 in proceeds and found no match.")).toBe("user_input");
    expect(status("No notes or emails in your book mention $6,000.")).toBe("insufficient_evidence");
    expect(status("I searched notes and emails for a sale and found $5,000 in proceeds.")).toBe("insufficient_evidence");
    expect(status("The notes and emails confirm the proceeds were $5,000.")).toBe("insufficient_evidence");
  });
});

it("preserves the named beneficiary when a profile repeats a cited note as a preview", () => {
  const preview = "Lee's university programme starts in September 2027. Tuition will be $3,400 per year.";
  const test = check({row_id:"note_fees",household_id:"hh_123",household_name:"Ivy Dale",snippet:preview},
    {row_id:"hh_123",name:"Ivy Dale",recent_meetings:[{row_id:"note_fees",preview}]});
  test("It covers Lee's tuition of $3,400 per year from September 2027 [note_fees]");
  test("It covers Jay's tuition of $3,400 per year from September 2027 [note_fees]",false);
  test("It covers Lee's tuition of $3,480 per year from September 2027 [note_fees]",false);
  test("Lee's balance is $3,400 [note_fees]",false);
});
