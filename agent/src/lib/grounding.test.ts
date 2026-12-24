import { describe, expect, it } from "vitest";
import { checkNumericGrounding, extractEvidence, splitClaims } from "./grounding.js";

const spendResult = JSON.stringify({
  result_id: "computed_spend_1",
  grand_total: 1234.56,
  breakdown: [
    { group: "Food and Drink", total: 120.5, count: 3, sample_row_ids: ["plaid_a", "plaid_b"] },
    { group: "Travel", total: 1114.06, count: 1, sample_row_ids: ["plaid_c"] },
  ],
});
const searchResult = JSON.stringify([
  { row_id: "plaid_d", text: "Coffee at Bean Co for $4.50 on 2026-03-02", source: "plaid" },
]);

function evidence() {
  return extractEvidence(searchResult, extractEvidence(spendResult));
}

describe("extractEvidence", () => {
  it("lets a result_id vouch for every number in its result", () => {
    expect([...evidence().get("computed_spend_1")!]).toEqual(expect.arrayContaining([1234.56, 120.5, 1114.06]));
  });

  it("scopes a sample row id to the group it was sampled from", () => {
    const e = evidence();
    expect(e.get("plaid_a")!.has(120.5)).toBe(true);
    expect(e.get("plaid_a")!.has(1114.06)).toBe(false);
  });

  it("reads amounts written inside text fields", () => {
    expect(evidence().get("plaid_d")!.has(4.5)).toBe(true);
  });

  it("ignores non-JSON tool text, such as an id echoed in a 'no results' message", () => {
    expect(extractEvidence('No results found for "plaid_x".').size).toBe(0);
  });
});

describe("checkNumericGrounding", () => {
  it("does not warn on the advisor's own search term in a negative search result", () => {
    const question = "Search my notes for any mention of a Halifax commercial property sale or $420,000 proceeds.";
    const sentence = "No mention of a Halifax commercial property sale or $420,000 proceeds anywhere in your notes.";
    expect(checkNumericGrounding(sentence, new Map(), question)).toEqual([]);
    expect(checkNumericGrounding("Using the $420,000 you provided.", new Map(), question)).toEqual([]);
    expect(checkNumericGrounding(sentence, new Map())).toMatchObject([{ figure: "$420,000", reason: "uncited" }]);
    expect(checkNumericGrounding(sentence.replace("$420,000", "$410,000"), new Map(), question))
      .toMatchObject([{ figure: "$410,000" }]);
    expect(checkNumericGrounding("I searched for $420k but the sale yielded $420,000 [note_0037].", new Map(), question))
      .toMatchObject([{ figure: "$420,000", reason: "not_in_source" }]);
  });

  it("keeps user-supplied counts and currencies scoped to their units", () => {
    const question = "Check for two accounts with CAD 500.";
    expect(checkNumericGrounding("I searched for 2 accounts and CAD 500.", new Map(), question)).toEqual([]);
    expect(checkNumericGrounding("I searched for 2 households and USD 500.", new Map(), question))
      .toMatchObject([{ figure: "2 households" }, { figure: "USD 500" }]);
  });

  it("passes figures that appear in the cited evidence", () => {
    const text = "You spent $1,234.56 in total [computed_spend_1]. Food was $120.50 [plaid_a]. Coffee cost $4.50 [plaid_d].";
    expect(checkNumericGrounding(text, evidence())).toEqual([]);
  });

  it("allows whole-dollar rounding only when the answer omits cents", () => {
    expect(checkNumericGrounding("About $1,235 overall [computed_spend_1].", evidence())).toEqual([]);
    expect(checkNumericGrounding("Exactly $1,235.00 overall [computed_spend_1].", evidence())).toHaveLength(1);
  });

  it("flags a dollar figure with no citation in its sentence", () => {
    const [warning] = checkNumericGrounding("You spent $500 on rent. Food was $120.50 [plaid_a].", evidence());
    expect(warning).toMatchObject({ figure: "$500", reason: "uncited", sentence: "You spent $500 on rent." });
  });

  it("flags a figure its citation does not contain", () => {
    const [warning] = checkNumericGrounding("Travel was $1,114.06 [plaid_a].", evidence());
    expect(warning).toMatchObject({ figure: "$1,114.06", reason: "not_in_source", citedIds: ["plaid_a"] });
  });

  it("flags a total the model computed itself from two cited rows", () => {
    expect(checkNumericGrounding("Together that is $125.00 [plaid_a] [plaid_d].", evidence())).toMatchObject([
      { reason: "not_in_source" },
    ]);
  });

  it("checks each table row against the citations in that row", () => {
    const table = "| Category | Total |\n|---|---|\n| Food | $120.50 [plaid_a] |\n| Travel | $9.99 [plaid_c] |";
    expect(checkNumericGrounding(table, evidence())).toMatchObject([{ figure: "$9.99" }]);
  });

  it("ignores answers with no dollar figures", () => {
    expect(checkNumericGrounding("I can't give investment advice.", evidence())).toEqual([]);
  });
});

describe("count grounding", () => {
  it("passes a count that a cited result states", () => {
    expect(checkNumericGrounding("Food and Drink had 3 transactions [plaid_a].", evidence())).toEqual([]);
  });

  it("passes a count equal to the number of rows the sentence cites", () => {
    expect(checkNumericGrounding("You made two Starbucks purchases [plaid_d] [plaid_c].", evidence())).toEqual([]);
  });

  it("flags an uncited count and a count no cited record supports", () => {
    expect(checkNumericGrounding("You had 7 appointments last month.", evidence())).toMatchObject([
      { figure: "7 appointments", kind: "count", reason: "uncited" },
    ]);
    expect(checkNumericGrounding("Travel had five charges [plaid_c].", evidence())).toMatchObject([
      { figure: "five charges", kind: "count", reason: "not_in_source" },
    ]);
  });

  it("allows up to two words between the number and the noun", () => {
    expect(checkNumericGrounding("Your 4 most recent orders were all filled.", evidence())).toMatchObject([
      { figure: "4 most recent orders", reason: "uncited" },
    ]);
  });

  it("checks zero counts and ignores numbers that aren't record counts", () => {
    expect(checkNumericGrounding("There were 0 transactions. It took 3 days and 2 calls.", evidence())).toHaveLength(1);
  });

  it("tags dollar warnings as amounts", () => {
    expect(checkNumericGrounding("Rent was $900.", evidence())).toMatchObject([{ kind: "amount" }]);
  });
});

describe("dates, times and identifiers are not figures", () => {
  // One cited transaction: $412.30 on 2026-03-02.
  const wire = () => extractEvidence(JSON.stringify([
    { row_id: "txn_001", amount: 412.3, date: "2026-03-02", text: "Wire on 2026-03-02 at 14:30, ref txn_001" },
  ]));

  it("still accepts the real amount", () => {
    expect(checkNumericGrounding("The wire was $412.30 [txn_001].", wire())).toEqual([]);
  });

  it.each(["$2,026", "$2026", "$3.00", "$2", "$14", "$30", "$1"])(
    "flags %s, which only appears inside a date, time or id",
    (figure) => {
      expect(checkNumericGrounding(`The wire was ${figure} [txn_001].`, wire())).toMatchObject([
        { figure, reason: "not_in_source" },
      ]);
    },
  );

  it("keeps standalone numbers in text, including numeric strings", () => {
    const e = extractEvidence(JSON.stringify([{ row_id: "acct_1", note: "Rollover of $25,000.00 pending", market_value: "180250.40" }]));
    expect(checkNumericGrounding("A $25,000.00 rollover is pending [acct_1].", e)).toEqual([]);
    expect(checkNumericGrounding("The account is worth $180,250.40 [acct_1].", e)).toEqual([]);
  });
});

describe("advisor counts", () => {
  const profile = () => extractEvidence(JSON.stringify({
    row_id: "hh_nair",
    name: "Nair household",
    accounts: [{ row_id: "acct_1" }, { row_id: "acct_2" }, { row_id: "acct_3" }],
  }));
  const clients = () => extractEvidence(JSON.stringify({ result_id: "computed_clients_x", client_count: 12, clients: [] }));

  it("flags uncited advisor counts such as 99 accounts", () => {
    expect(checkNumericGrounding("You have 99 accounts.", profile())).toMatchObject([
      { figure: "99 accounts", kind: "count", reason: "uncited" },
    ]);
    expect(checkNumericGrounding("Priya's 7 households hold MSFT.", profile())).toMatchObject([{ kind: "count" }]);
  });

  it("accepts a count backed by the cited list's length or a count field", () => {
    expect(checkNumericGrounding("The Nairs have 3 accounts [hh_nair].", profile())).toEqual([]);
    expect(checkNumericGrounding("12 clients hold MSFT [computed_clients_x].", clients())).toEqual([]);
  });

  it("flags a count the cited record does not support", () => {
    expect(checkNumericGrounding("The Nairs have 4 accounts [hh_nair].", profile())).toMatchObject([
      { figure: "4 accounts", reason: "not_in_source" },
    ]);
  });

  it("never lets a list length support a dollar amount", () => {
    expect(checkNumericGrounding("The Nairs hold $3 [hh_nair].", profile())).toMatchObject([{ figure: "$3", reason: "unconfirmed_context" }]);
  });
});

describe("grounding with units and record types", () => {
  const mixed = extractEvidence(JSON.stringify({
    row_id: "hh_sample",
    members: [{ name: "A" }, { name: "B" }, { name: "C" }],
    accounts: [{ account_id: "acct_first" }, { account_id: "acct_second" }],
    total_aum: 45,
  }));

  it("uses the matching list or count and never considers dollars a count", () => {
    expect(checkNumericGrounding("2 accounts and 3 members [hh_sample].", mixed)).toEqual([]);
    for (const figure of ["3 accounts", "2 members", "45 accounts", "1 account"]) {
      expect(checkNumericGrounding(figure + " [hh_sample].", mixed)).toMatchObject([{ figure, reason: ["45 accounts", "1 account"].includes(figure) ? "not_in_source" : "unconfirmed_context" }]);
    }
  });

  it("counts distinct cited records of the requested type", () => {
    expect(checkNumericGrounding("2 accounts [acct_first] [acct_second].", mixed)).toEqual([]);
    expect(checkNumericGrounding("2 accounts [hh_sample] [acct_first].",
      extractEvidence(JSON.stringify([{ row_id: "hh_sample" }, { row_id: "acct_first" }]))))
      .toMatchObject([{ figure: "2 accounts", reason: "not_in_source" }]);
    expect(checkNumericGrounding("2 accounts [acct_first] [acct_first].", mixed))
      .toMatchObject([{ figure: "2 accounts", reason: "not_in_source" }]);
  });

  it("retains the unit of an explicit numeric count field", () => {
    const e = extractEvidence(JSON.stringify({ result_id: "computed_lookup", rows: [{ account_count: "4" }] }));
    expect(checkNumericGrounding("4 accounts [computed_lookup].", e)).toEqual([]);
    for (const figure of ["4 households", "$4"]) {
      expect(checkNumericGrounding(figure + " [computed_lookup].", e)).toMatchObject([{ figure, reason: "unconfirmed_context" }]);
    }
  });

  it("does not read a count inside a currency amount", () => {
    const e = extractEvidence(JSON.stringify({ account_id: "acct_sample", market_value: "2500.00", fee_amount: 95.5 }));
    expect(checkNumericGrounding("The $2,500 account balance is current [acct_sample].", e)).toEqual([]);
    expect(checkNumericGrounding("The $95.50 account fee was paid [acct_sample].", e)).toEqual([]);
  });

  it("accepts explicitly denominated money in prose and excludes written dates, IDs and other units", () => {
    const e = extractEvidence(JSON.stringify({
      note_id: "note_fixture", quantity: 25, total_shares: "17", target_equity_pct: 60,
      note: "On March 2, 2026 (2026-03-02) the wire was USD 4.50. A fee of 7 CAD applies.",
      account_number: "9182",
    }));
    for (const amount of ["$4.50", "$7", "USD 4.50", "7 CAD"]) {
      expect(checkNumericGrounding("The figure was " + amount + " [note_fixture].", e)).toEqual([]);
    }
    for (const figure of ["$2,026", "$2", "$3", "$25", "$17", "$60", "$9,182", "USD 25", "17 CAD"]) {
      expect(checkNumericGrounding("The figure was " + figure + " [note_fixture].", e)).toMatchObject([{ figure, reason: ["$17", "$60", "17 CAD"].includes(figure) ? "unconfirmed_context" : "not_in_source" }]);
    }
  });

  it("grounds a transaction amount against the transaction itself", () => {
    const e = extractEvidence(JSON.stringify({ row_id: "txn_sample", account_id: "acct_parent", amount: 42 }));
    expect(checkNumericGrounding("The transaction was $42 [txn_sample].", e)).toEqual([]);
    expect(checkNumericGrounding("The account balance was $42 [acct_parent].", e))
      .toMatchObject([{ figure: "$42", reason: "not_in_source" }]);
  });
});

describe("splitClaims", () => {
  it("keeps a trailing citation with its sentence and does not split on decimals", () => {
    expect(splitClaims("It was $4.50. [plaid_d] Next sentence.")).toEqual(["It was $4.50. [plaid_d] Next sentence."]);
  });
});

describe("count phrases from PR #30 review", () => {
  const household = () => extractEvidence(JSON.stringify({
    row_id: "hh_nair",
    members: [{ name: "Priya" }, { name: "Dev" }],
    accounts: [{ row_id: "acct_1" }, { row_id: "acct_2" }, { row_id: "acct_3" }],
  }));

  it("counts the last noun in a compound phrase", () => {
    expect(checkNumericGrounding("The Nairs have 2 household members [hh_nair].", household())).toEqual([]);
    expect(checkNumericGrounding("They hold 3 client accounts [hh_nair].", household())).toEqual([]);
    // The single household citation must not vouch for "1 household member".
    expect(checkNumericGrounding("The Nairs have 1 household member [hh_nair].", household())).toMatchObject([
      { figure: "1 household member", kind: "count", reason: "not_in_source" },
    ]);
  });

  it("does not take a later noun as the counted one", () => {
    expect(checkNumericGrounding("Their 3 accounts hold positions [hh_nair].", household())).toEqual([]);
  });

  it("treats appointments and meetings as events, and trades as orders", () => {
    const evidence = extractEvidence(JSON.stringify([
      { row_id: "evt_dentist", title: "Dentist appointment" },
      { row_id: "alpaca_o1", symbol: "MSFT" },
      { row_id: "alpaca_o2", symbol: "AAPL" },
    ]));
    expect(checkNumericGrounding("You have 1 appointment this week [evt_dentist].", evidence)).toEqual([]);
    expect(checkNumericGrounding("There was 1 meeting [evt_dentist].", evidence)).toEqual([]);
    expect(checkNumericGrounding("You placed 2 trades [alpaca_o1] [alpaca_o2].", evidence)).toEqual([]);
  });

  it("keeps counts from every row of a grouped SQL result", () => {
    const evidence = extractEvidence(JSON.stringify({
      result_id: "computed_pgquery_g",
      rows: [{ custodian: "Fidelity", account_count: 3 }, { custodian: "Schwab", account_count: 2 }],
    }));
    expect(checkNumericGrounding("Fidelity has 3 accounts [computed_pgquery_g].", evidence)).toEqual([]);
    expect(checkNumericGrounding("Schwab has 2 accounts [computed_pgquery_g].", evidence)).toEqual([]);
    expect(checkNumericGrounding("Schwab has 4 accounts [computed_pgquery_g].", evidence)).toMatchObject([{ reason: "not_in_source" }]);
  });

  it("uses the SQL tool's count_unit for bare COUNT(*) aliases", () => {
    const evidence = extractEvidence(JSON.stringify({ result_id: "computed_pgquery_n", rows: [{ n: 36 }], count_unit: "household" }));
    expect(checkNumericGrounding("You have 36 households [computed_pgquery_n].", evidence)).toEqual([]);
    expect(checkNumericGrounding("You have 36 accounts [computed_pgquery_n].", evidence)).toMatchObject([{ reason: "unconfirmed_context" }]);
    const unlabelled = extractEvidence(JSON.stringify({ result_id: "computed_pgquery_u", rows: [{ n: 36 }] }));
    expect(checkNumericGrounding("You have 36 households [computed_pgquery_u].", unlabelled)).toMatchObject([{ reason: "unconfirmed_context" }]);
  });

  it("matches client counts to household claims and back", () => {
    const evidence = extractEvidence(JSON.stringify({
      result_id: "computed_clients_m", client_count: 2,
      clients: [{ row_id: "hh_a" }, { row_id: "hh_b" }],
    }));
    expect(checkNumericGrounding("2 households hold MSFT [computed_clients_m].", evidence)).toEqual([]);
    expect(checkNumericGrounding("2 clients hold MSFT [computed_clients_m].", evidence)).toEqual([]);
    expect(checkNumericGrounding("3 households hold MSFT [computed_clients_m].", evidence)).toMatchObject([{ reason: "not_in_source" }]);
  });
});

describe("claims from the first live advisor evaluation", () => {
  const review = extractEvidence(JSON.stringify({
    result_id: "computed_review_878dc4075c3122fd",
    accounts: [
      { row_id: "acct_0001", account_type:"RRSP", market_value: 278734.96, cash_balance: 37401.16, ytd_return_pct: 10.02 },
      { row_id: "acct_0002", market_value: 158310 },
    ],
    allocation: { actual: { equity_value: 205499.70 }, target: { equity_pct: 80 }, drift_pct: { equity: -32.98 } },
    cash_flows_12m: { contributions: 40577.04, withdrawals: -4148.90 },
  }));
  const source = "[computed_review_878dc4075c3122fd]";
  it("uses the review footnote for each checked amount in a table or list", () => {
    const table = "| acct_0001 | Northstar Custody | RRSP | $278,734.96 | $37,401.16 | 10.02% |\n" +
      "| Equity | 47.02% | $205,499.70 | Target 80% | **-32.98 pp (underweight)** |";
    const list = "- Contributions: **$40,577.04**\n- Withdrawals: **-$4,148.90**";
    expect(checkNumericGrounding(table + "\n\n" + source + "\n\n" + list + "\n" + source, review)).toEqual([]);
    expect(checkNumericGrounding(table.replace("$205,499.70", "$205,499.71") + "\n" + source, review))
      .toMatchObject([{ figure: "$205,499.71", reason: "not_in_source" }]);
    expect(checkNumericGrounding("- $32.98 in cash\n" + source, review)).toMatchObject([{ reason: "unconfirmed_context" }]);
  });
  it("keeps explicit row sources and never carries a block source across prose", () => {
    expect(checkNumericGrounding("| $278,735 [acct_missing] |\n" + source, review)).toMatchObject([{ citedIds: ["acct_missing"] }]);
    expect(checkNumericGrounding("| $278,735 |\nUnrelated paragraph.\n" + source, review)).toMatchObject([{ reason: "uncited" }]);
  });
  it("distinguishes prose using review as a verb and a year preceding email from record counts", () => {
    expect(checkNumericGrounding("This new task is more specific to the Harbour Clearing sync, but you may want to consolidate the two once you review them.", new Map())).toEqual([]);
    expect(checkNumericGrounding("**Source:** Priya's Nov 11, 2026 email requesting the update [email_priya_move], corroborated by the Nov 10, 2026 pre-review call where she also noted her Harbour Clearing statement still shows the old address [note_priya_move].", new Map())).toEqual([]);
    expect(checkNumericGrounding("There were two pending reviews.", new Map())).toMatchObject([{ reason: "uncited" }]);
  });
  it("preserves the magnitude of shorthand money in task evidence and answer text", () => {
    const e = extractEvidence(JSON.stringify({row_id:"task_chen_tuition", title:"Draft Maya's 2027 university tuition drawdown schedule ($28k/yr)"}));
    expect(checkNumericGrounding("Tuition was $28,000 [task_chen_tuition].", e)).toHaveLength(1);
    expect(checkNumericGrounding("Tuition was $28,000 a year [task_chen_tuition].", e)).toEqual([]);
    expect(checkNumericGrounding("Tuition was $28 a year [task_chen_tuition].", e)).toHaveLength(1);
  });
});
