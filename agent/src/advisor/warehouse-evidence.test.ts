import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { queryAdvisorWarehouse } from "./queries.js";
import { isEmptyWarehouseCount, warehouseAccountScope } from "./sql-guard-pg.js";
import { canonicalWarehouseRows } from "../lib/warehouse-evidence.js";
import { extractEvidence, verifyFinancialClaims } from "../lib/grounding.js";
import { collectThreadEvidence } from "../lib/thread-evidence.js";

// Only the DB I/O is stubbed. Exercise the same guard, result metadata and
// snapshot handling as the tool, including the SQL parser's alias resolution.
function query(sql: string, row?: Record<string,unknown>) {
  const pool = {
    connect: async () => ({
      query: async (statement:string) => ({rows:statement.includes("AS enforces_rls") ? [{enforces_rls:true}] : row ? [row] : []}),
      release: () => undefined,
    }),
  } as unknown as Pool;
  return queryAdvisorWarehouse(pool, { firmId: "test", advisorId: "test" }, sql);
}

describe("warehouse aggregate provenance", () => {
  const active = " FROM v_accounts a WHERE a.status='active'";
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
