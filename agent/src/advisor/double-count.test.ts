import { describe, expect, it } from "vitest";
import { guardPgSql } from "./sql-guard-pg.js";

const A = "FROM v_accounts WHERE status = 'active'";
const JOINED = "FROM v_accounts a JOIN v_positions p ON p.account_id = a.account_id WHERE a.status = 'active'";
const HELD = "WITH p AS (SELECT account_id, SUM(market_value) AS held FROM v_positions GROUP BY account_id)";
const WITH_HELD = "FROM v_accounts a JOIN p ON p.account_id = a.account_id";

describe("account value is never added to the cash and positions it already includes", () => {
  it.each([
    // The four statements that overstated AUM in the interrupted baseline runs.
    "SELECT COUNT(DISTINCT h.household_id) AS household_count, SUM(a.market_value + a.cash_balance) AS total_aum FROM v_households h JOIN v_accounts a ON a.household_id = h.household_id WHERE a.status = 'active'",
    "SELECT COUNT(DISTINCT h.household_id) AS household_count, COALESCE(SUM(a.market_value) + SUM(a.cash_balance), 0) AS total_aum FROM v_households h LEFT JOIN v_accounts a ON a.household_id = h.household_id AND a.status = 'active'",
    "SELECT custodian, SUM(market_value + cash_balance) AS total_aum, COUNT(*) AS account_count FROM v_accounts WHERE status = 'active' AND custodian IN ('Harbour Clearing', 'Northstar Custody') GROUP BY custodian ORDER BY total_aum DESC",
    // Order, casts, rounding, scaling, signs and nested functions.
    `SELECT cash_balance + market_value AS v ${A}`,
    `SELECT SUM(cash_balance)::numeric + SUM(market_value)::numeric AS v ${A}`,
    `SELECT ROUND((SUM(market_value) + SUM(cash_balance)) / 1000000.0, 2) AS millions ${A}`,
    `SELECT CAST(market_value AS numeric) + COALESCE(cash_balance, 0) AS v ${A}`,
    `SELECT market_value - (-1 * cash_balance) AS v ${A}`,
    `SELECT market_value - -cash_balance AS v ${A}`,
    `SELECT AVG(market_value + NULLIF(cash_balance, 0)) AS v ${A}`,
    `SELECT SUM(market_value) FILTER (WHERE status = 'active') + SUM(cash_balance) FILTER (WHERE status = 'active') AS v FROM v_accounts`,
    `SELECT SUM(market_value + cash_balance) OVER (PARTITION BY custodian) AS v ${A}`,
    "SELECT SUM(CASE WHEN status = 'active' THEN market_value + cash_balance ELSE 0 END) AS v FROM v_accounts",
    "SELECT SUM(CASE WHEN status = 'active' THEN market_value ELSE 0 END) + SUM(CASE WHEN status = 'active' THEN cash_balance ELSE 0 END) AS v FROM v_accounts",
    // A wrong total also distorts a filter, a ranking or a denominator.
    `SELECT account_id ${A} AND market_value + cash_balance > 1000000`,
    `SELECT account_id ${A} ORDER BY market_value + cash_balance DESC`,
    `SELECT household_id ${A} GROUP BY household_id HAVING SUM(market_value) + SUM(cash_balance) > 1000000`,
    `SELECT 100 * SUM(cash_balance) / (SUM(market_value) + SUM(cash_balance)) AS cash_pct ${A}`,
    "SELECT h.name FROM v_households h WHERE EXISTS (SELECT 1 FROM v_accounts a WHERE a.household_id = h.household_id AND a.market_value + a.cash_balance > 1000000)",
    "SELECT name FROM v_households WHERE household_id IN (SELECT household_id FROM v_accounts GROUP BY household_id HAVING SUM(market_value + cash_balance) > 1000000)",
    // Through subqueries, CTEs and stacked rows, under names that hide the source.
    `SELECT (SELECT SUM(market_value) ${A}) + (SELECT SUM(cash_balance) ${A}) AS v FROM v_households LIMIT 1`,
    `SELECT t.x + t.y AS v FROM (SELECT SUM(market_value) AS x, SUM(cash_balance) AS y ${A}) t`,
    `WITH t AS (SELECT household_id, SUM(market_value) AS invested, SUM(cash_balance) AS idle ${A} GROUP BY household_id) SELECT household_id, invested + idle AS v FROM t`,
    `WITH t AS (SELECT * ${A}), u AS (SELECT t.* FROM t) SELECT SUM(u.market_value + u.cash_balance) AS v FROM u`,
    `SELECT x.market_value + x.cash_balance AS v FROM (SELECT market_value::float8, cash_balance::float8 ${A}) x`,
    `SELECT SUM(v) AS total FROM (SELECT market_value AS v ${A} UNION ALL SELECT cash_balance ${A}) t`,
    `SELECT h.name, (SELECT SUM(a.market_value) + SUM(a.cash_balance) FROM v_accounts a WHERE a.household_id = h.household_id) AS v FROM v_households h`,
    // Position values are part of the account value as well.
    `SELECT SUM(a.market_value) + SUM(p.market_value) AS v ${JOINED}`,
    `${HELD} SELECT a.market_value + p.held AS v ${WITH_HELD}`,
  ])("rejects %s", sql => {
    const result = guardPgSql(sql);
    expect(result.ok).toBe(false);
    // The model gets one chance to correct the query, so say how.
    expect(result.reason).toContain("already includes its cash_balance");
    expect(result.reason).toContain("SUM(market_value)");
  });

  it.each([
    `SELECT SUM(market_value) AS total_aum ${A}`,
    `SELECT SUM(market_value) AS total_aum, SUM(cash_balance) AS total_cash ${A}`,
    `SELECT custodian, SUM(market_value) AS total_aum, SUM(cash_balance) AS cash ${A} GROUP BY custodian`,
    `SELECT account_id, market_value, cash_balance ${A} ORDER BY market_value DESC, cash_balance DESC`,
    // Securities, cash share and other ordinary combinations.
    `SELECT market_value - cash_balance AS securities ${A}`,
    `SELECT SUM(market_value) - SUM(cash_balance) AS securities ${A}`,
    `SELECT 100.0 * cash_balance / NULLIF(market_value, 0) AS cash_pct ${A}`,
    `SELECT market_value - cash_balance + cash_balance AS v ${A}`,
    `SELECT market_value * 0.1 * 3 - market_value * 0.3 + cash_balance AS v ${A}`,
    `SELECT GREATEST(market_value, cash_balance) AS v, COALESCE(market_value, cash_balance) AS w ${A}`,
    `SELECT CASE WHEN account_type = 'TFSA' THEN market_value ELSE cash_balance END AS v ${A}`,
    `SELECT account_id ${A} AND cash_balance > 5000 AND market_value > 100000`,
    `SELECT account_id ${A} AND cash_balance > 0.5 * market_value`,
    `SELECT COUNT(market_value) + COUNT(cash_balance) AS n ${A}`,
    `SELECT MAX(market_value) - MIN(market_value) AS range ${A}`,
    // Positions exclude cash, so adding the two rebuilds the account value.
    `SELECT SUM(p.market_value) + MAX(a.cash_balance) AS v ${JOINED} GROUP BY a.account_id`,
    `${HELD} SELECT a.cash_balance + p.held AS rebuilt ${WITH_HELD}`,
    `${HELD} SELECT a.market_value - a.cash_balance - p.held AS unexplained ${WITH_HELD}`,
    `${HELD} SELECT a.cash_balance + p.held - a.market_value AS unexplained ${WITH_HELD}`,
    `${HELD} SELECT 100 * p.held / a.market_value AS invested_pct ${WITH_HELD}`,
    // Stacked rows that stay labelled are a listing, not a sum.
    `SELECT 'value' AS kind, SUM(market_value) AS v ${A} UNION ALL SELECT 'cash', SUM(cash_balance) ${A}`,
    `SELECT kind, SUM(v) AS v FROM (SELECT 'value' AS kind, market_value AS v ${A} UNION ALL SELECT 'cash', cash_balance ${A}) t GROUP BY kind`,
    `SELECT SUM(v) AS securities FROM (SELECT market_value AS v ${A} UNION ALL SELECT -cash_balance ${A}) t`,
    // Same words with another meaning.
    "SELECT SUM(amount) + 0 AS market_value FROM v_transactions",
    "SELECT t.market_value + t.cash_balance AS v FROM (SELECT amount AS market_value, quantity AS cash_balance FROM v_transactions) t",
    "SELECT name FROM v_households WHERE notes_summary = 'market_value + cash_balance'",
    // Listings written by the agent in the saved runs.
    "SELECT a.account_id, a.account_type, a.custodian, a.status, a.market_value, a.cash_balance, a.as_of_date FROM v_accounts a JOIN v_households h ON h.household_id = a.household_id WHERE h.name ILIKE '%Example%' ORDER BY a.status",
  ])("allows %s", sql => {
    expect(guardPgSql(sql)).toMatchObject({ ok: true });
  });

  it("keeps the access rules ahead of it and leaves the accepted statement unchanged", () => {
    expect(guardPgSql("SELECT market_value + cash_balance FROM accounts").reason).toContain("not in the allowlist");
    const sql = `SELECT SUM(market_value) AS total_aum ${A} LIMIT 1`;
    expect(guardPgSql(sql)).toEqual({ ok: true, sql });
  });
});
