import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { queryAdvisorWarehouse } from "./queries.js";
import { isEmptyWarehouseCount, warehouseAccountScope } from "./sql-guard-pg.js";
import { canonicalWarehouseRows } from "../lib/warehouse-evidence.js";
import { extractEvidence, verifyFinancialClaims } from "../lib/grounding.js";
import { collectThreadEvidence } from "../lib/thread-evidence.js";
import { TurnReviewTables } from "../lib/review-tables.js";

// Only the DB I/O is stubbed. Exercise the same guard, result metadata and
// snapshot handling as the tool, including the SQL parser's alias resolution.
function query(sql: string, row?: Record<string,unknown> | Record<string,unknown>[]) {
  const pool = {
    connect: async () => ({
      query: async (statement:string) => ({rows:statement.includes("AS enforces_rls") ? [{enforces_rls:true}] : Array.isArray(row) ? row : row ? [row] : []}),
      release: () => undefined,
    }),
  } as unknown as Pool;
  return queryAdvisorWarehouse(pool, { firmId: "test", advisorId: "test" }, sql);
}

describe("warehouse aggregate provenance", () => {
  const active = " FROM v_accounts a WHERE a.status='active'";
  it("cites a missing gap only after independently verifying both custodian totals and the leader", async () => {
    const sql = "SELECT custodian, SUM(a.market_value) AS assets, COUNT(*) AS n" + active + " GROUP BY custodian";
    const rows = [{custodian:"Larch Custody", assets:"780.89", n:"8"}, {custodian:"Bay Clearing", assets:"283.24", n:"9"}];
    const result = await query(sql, rows);
    const cite = "[" + result.result_id + "]";
    const answer = "Larch Custody holds more total AUM across your book: $780.89 across 8 active accounts " + cite +
      ", versus Bay Clearing's $283.24 across 9 active accounts " + cite + " — a difference of $497.65 in Larch Custody's favour.";
    const question = "Which custodian has more AUM across my book?";
    function turn(change = {}) {
      const content = JSON.stringify({...result, ...change});
      const evidence = extractEvidence(content);
      const state = new TurnReviewTables(evidence);
      state.observe("query_warehouse",content,{sql});
      return {fix:(s:string)=>state.repairMissingCitations(s,question),verify:(s:string)=>verifyFinancialClaims(s,evidence,question)};
    }
    const {fix,verify} = turn();
    expect(verify(answer).at(-1)?.reason).toBe("uncited");
    const final = fix(answer);
    expect(final).toBe(answer.slice(0,-1) + " " + cite + ".");
    expect(verify(final).at(-1)).toMatchObject({status:"verified",method:"difference",field:"custodians.aum_difference"});
    for (const bad of [answer.replace("497.65","497.66"),answer.replace("780.89","780.87"),answer.replace(cite,""),
      answer.replace("in Larch","in Bay"), answer.replace("a difference","a projected difference")]) expect(fix(bad),bad).toBe(bad);
    // Additional natural uncited custodian gap phrasings
    const pair = "Larch Custody holds $780.89 across 8 active accounts " + cite + ". Bay Clearing holds $283.24 across 9 active accounts " + cite + ".";
    for (const tail of [
      "That's a difference of $497.65 in favor of Larch Custody.",
      "Larch Custody leads Bay Clearing by $497.65.",
      "Larch Custody holds $497.65 more in total AUM than Bay Clearing.",
    ]) {
      const fixed = fix(pair + "\n" + tail);
      expect(fixed.endsWith(cite + "."), tail).toBe(true);
      expect(verify(fixed).at(-1), tail).toMatchObject({status:"verified", method:"difference", field:"custodians.aum_difference"});
      expect(fix(pair + "\n" + tail.replace("497.65","497.66")), tail).toBe(pair + "\n" + tail.replace("497.65","497.66"));
      const swapped = tail.replace("Larch Custody","__T__").replace("Bay Clearing","Larch Custody").replace("__T__","Bay Clearing");
      expect(fix(pair + "\n" + swapped), swapped).toBe(pair + "\n" + swapped);
    }
    for (const change of [{grouped_by:"other"},{truncated:true},{account_scope:"all"},{population_household_id:"hh_2"},
      {verified_columns:undefined},{rows:[...rows,{custodian:"Other",assets:"400",n:"2"}]},
      {restricted_population:true,verified_columns:undefined,grouped_by:"other"}]) expect(turn(change).fix(answer)).toBe(answer);
    await expect(query(sql.replace("a.market_value", "a.market_value + a.cash_balance"), rows)).rejects.toThrow();
  });
  it.each(["aum", "total_aum", "assets"])("certifies the expression regardless of alias %s", async alias => {
    const result = await query("SELECT SUM(a.market_value) AS " + alias + active, {[alias]:"100"});
    expect(result).toMatchObject({account_scope:"active", verified_columns:{total_aum:alias}});
    expect(result.restricted_population).toBeUndefined();
  });

  it("keeps the custodian and distinct household count with the sum", async () => {
    const result = await query("SELECT a.custodian, COUNT(DISTINCT a.household_id) AS n, SUM(a.market_value) AS aum"
      + active + " GROUP BY a.custodian ORDER BY a.custodian", {custodian:"West", n:"4", aum:"100"});
    expect(result).toMatchObject({
      account_scope:"active", grouped_by:"custodian", count_unit:"household", combined_aum:true,
      verified_columns:{custodian:"custodian", household_count:"n", total_aum:"aum"},
    });
    expect(result.restricted_population).toBeUndefined();
  });

  it("keeps the book count independent of the sum's position in the projection", async () => {
    const result = await query("SELECT SUM(market_value) AS total_aum, COUNT(DISTINCT household_id)::int AS households"
      + active, {households:4, total_aum:"100"});
    expect(result).toMatchObject({
      count_unit:"household", combined_aum:true, verified_columns:{household_count:"households", total_aum:"total_aum"},
    });
    expect(result.restricted_population).toBeUndefined();
  });

  it("accepts the household count and active AUM as independent scalar totals", async () => {
    const result = await query("SELECT (SELECT COUNT(*) FROM v_households) AS n, " +
      "(SELECT SUM(market_value)" + active + ") AS aum", {n:"4", aum:"100"});
    expect(result).toMatchObject({
      account_scope:"active", count_unit:"household", combined_aum:true,
      verified_columns:{household_count:"n", total_aum:"aum"},
    });
    expect(result.restricted_population).toBeUndefined();
  });

  it("allows a single join to the household key without duplicating accounts", async () => {
    const sql = "SELECT COUNT(DISTINCT h.household_id) AS households, SUM(a.market_value) AS aum " +
      "FROM v_households h JOIN v_accounts a ON a.household_id=h.household_id WHERE a.status='active'";
    const result = await query(sql, {households:"4", aum:"100"});
    expect(result).toMatchObject({count_unit:"household", verified_columns:{household_count:"households", total_aum:"aum"}});
    expect(result.restricted_population).toBeUndefined();
  });

  // Written the way the same question can come back after a rejected sum.
  const joined = " FROM v_households h LEFT JOIN v_accounts a ON a.household_id = h.household_id AND a.status = 'active'";
  const households = "SELECT COUNT(DISTINCT h.household_id) AS n, ";
  it.each([
    households + "SUM(a.market_value) AS aum" + joined,
    households + "COALESCE(SUM(a.market_value), 0) AS aum" + joined,
    households + "SUM(COALESCE(a.market_value, 0)) AS aum" + joined,
    households + "ROUND(COALESCE(SUM(a.market_value), 0.00), 2) AS aum" + joined,
    households + "ROUND(SUM(a.market_value)::numeric, 2) AS aum" + joined,
    households + "SUM(a.market_value)::numeric(14,2) AS aum" + joined,
    households + "CAST(SUM(a.market_value) AS NUMERIC(14,2)) AS aum" + joined,
    households + "SUM(a.market_value)::double precision AS aum" + joined,
    "SELECT COUNT(*) AS n, (SELECT SUM(market_value)" + active + ") AS aum FROM v_households",
    households + "SUM(a.market_value) AS aum FROM v_households h LEFT JOIN v_accounts a ON h.household_id = a.household_id WHERE a.status = 'active'",
    households + "SUM(a.market_value) AS aum FROM v_accounts a LEFT JOIN v_households h ON h.household_id = a.household_id WHERE 'active' = a.status",
    households + "ROUND(SUM(a.market_value), 2) AS aum FROM v_accounts a JOIN v_households h ON a.status = 'active' AND h.household_id = a.household_id",
  ])("certifies the household count and active AUM in %s", async sql => {
    const result = await query(sql, {n:"4", aum:"100"});
    expect(result).toMatchObject({
      account_scope:"active", count_unit:"household", combined_aum:true, verified_columns:{household_count:"n", total_aum:"aum"},
    });
    expect(result.restricted_population).toBeUndefined();
  });

  it("certifies both household and account counts alongside active AUM", async () => {
    const queries = [
      "SELECT COUNT(DISTINCT h.household_id) AS hh, COUNT(a.account_id) AS accts, ROUND(SUM(a.market_value)::numeric, 2) AS aum " +
        "FROM v_households h JOIN v_accounts a ON a.household_id = h.household_id WHERE a.status = 'active'",
      "SELECT (SELECT COUNT(*) FROM v_households) AS hh, (SELECT COUNT(*)" + active + ") AS accts, (SELECT SUM(market_value)" + active + ") AS aum",
    ];
    for (const sql of queries) {
      const result = await query(sql, {hh:"36", accts:"73", aum:"13956140.29"});
      expect(result).toMatchObject({
        account_scope:"active", combined_aum:true,
        verified_columns:{household_count:"hh", account_count:"accts", total_aum:"aum"},
      });
      expect(result.restricted_population).toBeUndefined();
      const ev = extractEvidence(JSON.stringify(result));
      const good = `You manage 36 households with 73 active accounts and total AUM of $13,956,140.29 [${result.result_id}].`;
      expect(verifyFinancialClaims(good, ev).map(c => [c.status, c.field])).toEqual([
        ["verified", "rows.0.household_count"], ["verified", "rows.0.account_count"], ["verified", "rows.0.total_aum"],
      ]);
      // Swapping household and account counts must fail
      const swapped = `You manage 73 households with 36 active accounts and total AUM of $13,956,140.29 [${result.result_id}].`;
      expect(verifyFinancialClaims(swapped, ev).slice(0, 2).every(c => c.status !== "verified")).toBe(true);
    }
    const grouped = await query("SELECT custodian, COUNT(*) AS accts, COUNT(DISTINCT household_id) AS hh, SUM(market_value) AS aum" + active + " GROUP BY custodian",
      [{custodian:"West", accts:"14", hh:"9", aum:"812400.55"}]);
    expect(grouped).toMatchObject({
      account_scope:"active", grouped_by:"custodian", combined_aum:true,
      verified_columns:{custodian:"custodian", account_count:"accts", household_count:"hh", total_aum:"aum"},
    });
    expect(grouped.restricted_population).toBeUndefined();
    // Double-counting inside numeric casts or COALESCE is still rejected by the guard
    await expect(query("SELECT ROUND(SUM(market_value + cash_balance)::numeric, 2) AS aum" + active, {aum:"100"})).rejects.toThrow();
    await expect(query("SELECT SUM(COALESCE(market_value, 0) + COALESCE(cash_balance, 0)) AS aum" + active, {aum:"100"})).rejects.toThrow();
  });

  it("uses the column name Postgres returns when a total has no alias", async () => {
    for (const [expression, name] of [["SUM(market_value)", "sum"], ["COALESCE(SUM(market_value), 0)", "coalesce"], ["ROUND(SUM(market_value), 2)", "round"]]) {
      const result = await query("SELECT " + expression + active, {[name!]:"100"});
      expect(result).toMatchObject({verified_columns:{total_aum:name}});
    }
  });

  it("counts accounts through an outer join only when its empty rows are excluded", async () => {
    const shape = {account_scope:"active", count_unit:"account", verified_columns:{account_count:"n", total_aum:"aum"}};
    const row = {n:"5", aum:"100"};
    expect(await query("SELECT COUNT(a.account_id) AS n, SUM(a.market_value) AS aum" + joined, row)).toMatchObject(shape);
    expect(await query("SELECT COUNT(*) AS n, SUM(a.market_value) AS aum" + joined + " WHERE a.status = 'active'", row)).toMatchObject(shape);
    // A household without an active account is one more row here, not one more account.
    expect(await query("SELECT COUNT(*) AS n, SUM(a.market_value) AS aum" + joined, row)).toMatchObject({restricted_population:true});
  });

  it.each(["custodian IN ('West', 'East')", "a.custodian = 'West'"])("keeps named custodians whole with %s", async filter => {
    const result = await query("SELECT custodian, SUM(market_value) AS aum, COUNT(*) AS n" + active + " AND " + filter +
      " GROUP BY custodian ORDER BY aum DESC", {custodian:"West", aum:"100", n:"5"});
    expect(result).toMatchObject({
      account_scope:"active", grouped_by:"custodian", count_unit:"account", combined_aum:true,
      verified_columns:{custodian:"custodian", total_aum:"aum", account_count:"n"},
    });
    expect(result.restricted_population).toBeUndefined();
    const status = (claim: string) => verifyFinancialClaims(claim + " [" + result.result_id + "]",
      extractEvidence(JSON.stringify(result))).map(c => c.status);
    expect(status("West AUM is $100")).toEqual(["verified"]);
    expect(status("West holds 5 active accounts")).toEqual(["verified"]);
    // The filter leaves out other custodians, so its rows never describe the book.
    for (const claim of ["Total book AUM is $100", "The book has 5 active accounts", "Total AUM is $100"]) {
      expect(status(claim), claim).toHaveLength(1);
      expect(status(claim), claim).not.toContain("verified");
    }
  });

  it("certifies cash beside the total that already contains it", async () => {
    const result = await query("SELECT COUNT(DISTINCT household_id) AS n, SUM(market_value) AS aum, SUM(cash_balance) AS cash" + active,
      {n:"4", aum:"100.00", cash:"15.00"});
    expect(result).toMatchObject({verified_columns:{household_count:"n", total_aum:"aum", total_cash_balance:"cash"}});
    const status = (claim: string) => verifyFinancialClaims(claim + " [" + result.result_id + "]",
      extractEvidence(JSON.stringify(result))).map(c => c.status);
    expect(status("Total book AUM is $100.00")).toEqual(["verified"]);
    expect(status("The total cash balance across the book is $15.00")).toEqual(["verified"]);
    // Neither the overstated sum nor a swapped label may pass.
    for (const claim of ["Total book AUM is $115.00", "Total book AUM is $15.00", "The total cash balance across the book is $100.00",
      "Total AUM including cash is $115.00", "Total assets across the book are $115.00"]) {
      expect(status(claim), claim).toHaveLength(1);
      expect(status(claim), claim).not.toContain("verified");
    }
    expect(status("Total book AUM is $100.00 + $15.00 = $115.00").at(-1)).not.toBe("verified");
  });

  it("does not turn a count of accounts into a count of households", async () => {
    const result = await query("SELECT COUNT(*) AS household_count, SUM(market_value) AS aum" + active, {household_count:"5",aum:"100"});
    expect(result).toMatchObject({count_unit:"account", verified_columns:{account_count:"household_count"}});
  });

  it.each([
    "SELECT SUM(cash_balance) AS aum" + active,
    "SELECT (SELECT COUNT(*) FROM v_households) AS n, (SELECT SUM(cash_balance)" + active + ") AS aum",
    "SELECT (SELECT COUNT(*) FROM v_households WHERE name = 'Other') AS n, (SELECT SUM(market_value)" + active + ") AS aum",
    "SELECT SUM(market_value) FILTER (WHERE custodian='West') AS aum" + active,
    "SELECT SUM(market_value) OVER () AS aum" + active,
    "SELECT AVG(market_value) AS aum" + active,
    "SELECT MAX(market_value) AS aum" + active,
    "SELECT SUM(a.market_value) AS aum FROM v_positions p JOIN v_accounts a ON p.account_id=a.account_id WHERE a.status='active'",
    "SELECT SUM(market_value) AS aum" + active + " AND custodian = 'West'",
    "SELECT SUM(market_value) AS aum" + active + " GROUP BY account_type",
    "SELECT SUM(market_value) AS aum, SUM(cash_balance) AS aum" + active,
    "SELECT custodian, SUM(cash_balance) AS aum" + active + " GROUP BY custodian",
    // A filter on some custodians is complete only when each one has its own row.
    "SELECT SUM(market_value) AS aum" + active + " AND custodian IN ('West', 'East')",
    "SELECT SUM(market_value) AS aum" + active + " AND custodian IN ('West') GROUP BY account_type",
    "SELECT custodian, SUM(market_value) AS aum" + active + " AND custodian NOT IN ('West') GROUP BY custodian",
    "SELECT custodian, SUM(market_value) AS aum" + active + " AND custodian IN (SELECT custodian FROM v_accounts) GROUP BY custodian",
    "SELECT custodian, SUM(market_value) AS aum" + active + " AND (custodian = 'West' OR market_value > 5) GROUP BY custodian",
    // Rounding away cents or defaulting to an amount changes the total.
    "SELECT ROUND(SUM(market_value)) AS aum" + active,
    "SELECT ROUND(SUM(market_value), -3) AS aum" + active,
    "SELECT ROUND(SUM(market_value), 1) AS aum" + active,
    "SELECT SUM(market_value)::numeric(14, 1) AS aum" + active,
    "SELECT SUM(market_value)::numeric(14, 0) AS aum" + active,
    "SELECT SUM(market_value)::numeric(14) AS aum" + active,
    "SELECT SUM(market_value)::int AS aum" + active,
    "SELECT SUM(COALESCE(market_value, 1)) AS aum" + active,
    "SELECT SUM(COALESCE(market_value, cash_balance)) AS aum" + active,
    "SELECT COUNT(*) AS n, (SELECT SUM(market_value)" + active + ") AS aum FROM v_households WHERE name = 'Other'",
    "SELECT (SELECT COUNT(*) FROM v_households) AS hh, (SELECT COUNT(*) FROM v_accounts) AS accts, (SELECT SUM(market_value)" + active + ") AS aum",
    "SELECT COUNT(DISTINCT h.household_id) AS hh, COUNT(*) AS accts, SUM(a.market_value) AS aum" + joined,
    "SELECT COALESCE(SUM(market_value), 100) AS aum" + active,
    "SELECT COALESCE(SUM(market_value), SUM(cash_balance)) AS aum" + active,
    "SELECT COALESCE(MAX(market_value), 0) AS aum" + active,
    "SELECT COALESCE(SUM(market_value) FILTER (WHERE custodian = 'West'), 0) AS aum" + active,
    "SELECT ABS(SUM(market_value)) AS aum" + active,
    // The status in ON limits only the joined side, and never the first table.
    "SELECT SUM(a.market_value) AS aum FROM v_accounts a LEFT JOIN v_households h ON h.household_id = a.household_id AND a.status = 'active'",
    "SELECT SUM(a.market_value) AS aum FROM v_households h LEFT JOIN v_accounts a ON a.household_id = h.household_id",
    "SELECT SUM(a.market_value) AS aum FROM v_households h LEFT JOIN v_accounts a ON a.household_id = h.household_id AND a.status = 'closed'",
    "SELECT SUM(a.market_value) AS aum FROM v_households h LEFT JOIN v_accounts a ON a.household_id = h.household_id OR a.status = 'active'",
    "SELECT SUM(a.market_value) AS aum FROM v_households h LEFT JOIN v_accounts a ON a.status = 'active'",
    "SELECT SUM(a.market_value) AS aum FROM v_households h RIGHT JOIN v_accounts a ON a.household_id = h.household_id AND a.status = 'active'",
    "SELECT SUM(a.market_value) AS aum FROM v_households h JOIN v_accounts a ON a.household_id = h.household_id AND a.status = 'active' AND a.custodian = 'West'",
    "SELECT SUM(a.market_value) AS aum FROM v_households h JOIN v_accounts a ON a.household_id = a.household_id AND a.status = 'active'",
    "SELECT a.custodian, SUM(a.market_value) AS aum FROM v_households h LEFT JOIN v_accounts a ON a.household_id = h.household_id AND a.status = 'active' GROUP BY a.custodian",
    "SELECT SUM(a.market_value) AS aum FROM v_accounts a LEFT JOIN v_positions p ON p.account_id = a.account_id WHERE a.status = 'active'",
    "SELECT SUM(market_value) AS aum FROM v_transactions",
    "SELECT SUM(market_value) AS aum FROM v_accounts",
  ])("does not certify an ambiguous or mislabeled total in %s", async sql => {
    const result = await query(sql, {aum:"100"});
    expect(result.restricted_population || result.account_scope === "unproven").toBe(true);
    expect(result).not.toHaveProperty("verified_columns.total_aum");
  });
});

describe("warehouse snapshot provenance", () => {
  const source = " FROM v_position_history p WHERE p.household_id='hh_test' AND symbol='ABC'";
  it("recognizes a pinned date without requiring the query to repeat the date", async () => {
    const sql = "SELECT SUM(market_value) AS value" + source + " AND as_of_date=DATE '2026-10-31'";
    expect(warehouseAccountScope(sql)).toBe("historical");
    const result = await query(sql, {value:"123"});
    expect(result).toMatchObject({account_scope:"historical", population_household_id:"hh_test", symbol:"ABC",
      as_of_date:"2026-10-31", verified_columns:{market_value:"value"}});
    expect(result.restricted_population).toBeUndefined();
  });

  it("retains dates on grouped sums and attributes selected quantities to their actual field", async () => {
    const sql = "SELECT as_of_date AS snapshot, SUM(market_value) AS amount, SUM(quantity) AS qty" + source
      + " AND as_of_date IN ('2026-10-31','2026-11-30') GROUP BY 1";
    const result = await query(sql, {snapshot:"2026-10-31", amount:"123", qty:"4"});
    expect(result).toMatchObject({account_scope:"historical", population_household_id:"hh_test", symbol:"ABC",
      verified_columns:{as_of_date:"snapshot", market_value:"amount", quantity:"qty"}});
    expect(result.restricted_population).toBeUndefined();
    expect(result.grouped_by).toBeUndefined();
  });

  it("retains raw dated holdings and their account and cost basis", async () => {
    const result = await query("SELECT account_id, as_of_date, market_value, cost_basis, quantity AS shares" + source,
      {as_of_date:"2026-10-31", account_id:"acct_x", market_value:"123", cost_basis:"100", shares:"4"});
    expect(result).toMatchObject({account_scope:"historical", verified_columns:{
      account_id:"account_id", as_of_date:"as_of_date", market_value:"market_value", cost_basis:"cost_basis", quantity:"shares",
    }});
  });

  it.each([
    "SELECT SUM(market_value) AS market_value" + source,
    "SELECT SUM(market_value) AS market_value" + source + " AND (as_of_date = '2026-10-31' OR quantity>1)",
    "SELECT SUM(market_value) AS market_value" + source + " GROUP BY as_of_date",
    "SELECT '2026-10-31' AS as_of_date, SUM(market_value) AS market_value" + source,
    "SELECT as_of_date, MAX(market_value) AS market_value" + source + " GROUP BY as_of_date",
  ])("does not certify missing, fabricated or ambiguous dates and metrics in %s", async sql => {
    const result = await query(sql, {market_value:"123"});
    expect(result.account_scope).toBe("unproven");
  });
});

describe("complete empty filtered household queries", () => {
  const filtered = " FROM v_households WHERE name = 'Test'";
  it("qualifies an empty search or its direct zero count only as a query result", async () => {
    for (const result of [
      await query("SELECT household_id, name" + filtered),
      await query("SELECT COUNT(*) AS household_count" + filtered, {household_count:"0"}),
      await query("SELECT * FROM v_households WHERE advisor_id = 'adv_other'"),
    ]) {
      expect(result).toMatchObject({count_unit:"household", truncated:false, filters:{query_only:true}});
      expect(result.restricted_population).toBeUndefined();
    }
  });

  it("does not confer empty-query credit on partial, populated or fabricated counts", async () => {
    for (const result of [
      await query("SELECT household_id" + filtered + " LIMIT 10"),
      await query("SELECT household_id" + filtered, {household_id:"hh_test"}),
      await query("SELECT COUNT(*) AS household_count" + filtered, {household_count:"1"}),
      await query("SELECT COUNT(*) * 0 AS household_count" + filtered, {household_count:"0"}),
      await query("SELECT COUNT(*) AS household_count" + filtered + " GROUP BY advisor_id"),
      await query("SELECT 0 AS household_count" + filtered, {household_count:0}),
    ]) {
      expect(result).not.toHaveProperty("filters.query_only");
      expect(result.restricted_population).toBe(true);
    }
  });
});

describe("SQL projection survives thread compaction", () => {
  it("retains verified field meanings and never upgrades old or unsupported aliases", async () => {
    const sql = "SELECT SUM(market_value) AS assets FROM v_accounts WHERE status='active'";
    const good = await query(sql, {assets:"100"});
    const save = (value: object) => {
      const thread = collectThreadEvidence();
      thread.add({id:"lookup", name:"query_warehouse", input:{sql}, content:JSON.stringify({...value, padding:"x".repeat(25_000)})});
      const result = JSON.parse(thread.forAnswer([good.result_id])[0]!.content);
      expect(result.partial_result).toBeTruthy();
      return canonicalWarehouseRows(result);
    };
    expect(save(good)).toEqual([{total_aum:"100"}]);
    expect(save({result_id:good.result_id, rows:[{aum:"100", total_aum:"100", total_market_value:"100"}]})).toEqual([{}]);
  });
});

describe("scalar COUNT evidence", () => {
  it.each(["COUNT(*)", "COUNT(household_id)", "COUNT(DISTINCT household_id)::int"])("recognizes %s", expr => {
    const sql = "SELECT " + expr + " AS n FROM v_households WHERE name='Test'";
    expect(isEmptyWarehouseCount(sql, {n:"0"})).toBe(true);
    expect(isEmptyWarehouseCount(sql, {n:1})).toBe(false);
    expect(isEmptyWarehouseCount(sql, {n:0, other:"data"})).toBe(false);
    expect(isEmptyWarehouseCount(sql, {total:0})).toBe(false);
  });
  it.each([
    "SELECT COUNT(due_date) AS n FROM v_tasks",
    "SELECT COUNT(*) FILTER (WHERE FALSE) AS n FROM v_tasks",
    "SELECT COUNT(*) AS n FROM v_households GROUP BY name",
    "SELECT COUNT(*) AS n FROM v_households LIMIT 1",
    "SELECT COUNT(*) AS n FROM v_households h JOIN v_accounts a ON a.household_id=h.household_id",
    "SELECT COUNT(*) AS n FROM v_households UNION ALL SELECT 0 AS n",
  ])("rejects restricted or nullable counts in %s", sql => {
    expect(isEmptyWarehouseCount(sql, {n:"0"})).toBe(false);
  });
});

describe("historical sums across accounts", () => {
  const read = async () => {
    const sql = "SELECT as_of_date, account_id, market_value FROM v_position_history " +
      "WHERE household_id='hh_example' AND symbol='XYZ' ORDER BY as_of_date";
    const rows: Record<string, unknown>[] = [
      {account_id:"acct_1", as_of_date:"2026-09-30", market_value:"30.16"},
      {account_id:"acct_2", as_of_date:"2026-09-30", market_value:"22.04"},
      {account_id:"acct_1", as_of_date:"2026-10-31", market_value:"14.00"},
      {account_id:"acct_2", as_of_date:"2026-10-31", market_value:"30.00"},
    ];
    return {...await query(sql, rows[0]), rows};
  };

  function claim(data: Awaited<ReturnType<typeof read>>, amount = "52.20", date = "2026-09-30") {
    const claims = verifyFinancialClaims("XYZ market value was $" + amount + " on " + date + " [" + data.result_id + "]",
      extractEvidence(JSON.stringify(data)));
    expect(claims).toHaveLength(1);
    return claims[0];
  }

  it("sums each complete snapshot separately without borrowing individual account values", async () => {
    const result = await read();
    expect(claim(result)).toMatchObject({status:"verified", method:"sum"});
    expect(claim(result, "44", "2026-10-31")).toMatchObject({status:"verified", method:"sum"});
    expect(claim(result, "30.16")?.status).not.toBe("verified");
    expect(claim(result, "96.20")?.status).not.toBe("verified");
    expect(claim(result, "52.20", "2026-10-31")?.status).not.toBe("verified");
  });

  it("rejects incomplete and incompatible inputs", async () => {
    const result = await read();
    for (const invalid of [
      {truncated:true}, {partial_result:true}, {has_more:true}, {rows_truncated:true}, {truncated:undefined},
      {account_id:"acct_1"}, {symbol:undefined}, {population_household_id:undefined}, {as_of_date:"2026-10-31"},
      {verified_columns:{account_id:"account_id",as_of_date:"as_of_date",quantity:"market_value"}},
    ]) expect(claim({...result, ...invalid} as typeof result)?.status).not.toBe("verified");
    for (const change of [
      {account_id:"acct_1"}, {account_id:""}, {as_of_date:"2026-10-31"}, {symbol:"VWX"},
      {currency:"USD"}, {unit:"shares"}, {market_value:null}, {household_id:"hh_other"},
    ]) {
      const rows = result.rows.map((row, index) => index === 1 ? {...row, ...change} : row);
      expect(claim({...result, rows})?.status).not.toBe("verified");
    }
  });

  it("does not infer an aggregate from an uncertified dotted alias", () => {
    const result = {result_id:"computed_pgquery_eg", rows:[{"projection.total_aum":"100"}]};
    expect(canonicalWarehouseRows(result)).toEqual([{}]);
  });
});
