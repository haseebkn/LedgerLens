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

  it("ignores zero counts and numbers that aren't record counts", () => {
    expect(checkNumericGrounding("There were 0 transactions. It took 3 days and 2 calls.", evidence())).toEqual([]);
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
    expect(checkNumericGrounding("The Nairs hold $3 [hh_nair].", profile())).toMatchObject([{ figure: "$3", reason: "not_in_source" }]);
  });
});

describe("splitClaims", () => {
  it("keeps a trailing citation with its sentence and does not split on decimals", () => {
    expect(splitClaims("It was $4.50. [plaid_d] Next sentence.")).toEqual(["It was $4.50. [plaid_d] Next sentence."]);
  });
});
