import { describe, expect, it } from "vitest";
import { guardPgSql } from "./sql-guard-pg.js";

describe("Postgres advisor SQL guard", () => {
  it("allows read-only SELECTs over allowlisted v_* views and appends a LIMIT", () => {
    const res = guardPgSql("SELECT household_id, name FROM v_households WHERE risk_profile = 'balanced'");
    expect(res.ok).toBe(true);
    expect(res.sql).toContain("LIMIT 200");
  });

  it("allows CTEs over allowlisted views and string literals containing banned keywords", () => {
    const res = guardPgSql(
      "WITH msft AS (SELECT household_id FROM v_positions WHERE symbol = 'MSFT') " +
        "SELECT h.name FROM v_households h JOIN msft m ON m.household_id = h.household_id " +
        "WHERE h.notes_summary ILIKE '%copy%' LIMIT 50",
    );
    expect(res.ok).toBe(true);
    expect(res.sql).not.toContain("LIMIT 200");
  });

  it("rejects raw base tables, system catalogs, and non-SELECT mutations", () => {
    expect(guardPgSql("SELECT * FROM households").ok).toBe(false);
    expect(guardPgSql("SELECT * FROM advisors").ok).toBe(false);
    expect(guardPgSql("SELECT * FROM pg_catalog.pg_tables").ok).toBe(false);
    expect(guardPgSql("SELECT pg_read_file('/etc/passwd') FROM v_households").ok).toBe(false);
    expect(guardPgSql("SELECT set_config('app.advisor_id', 'adv_marcus', true) FROM v_households").ok).toBe(false);
    expect(guardPgSql("DELETE FROM v_households").ok).toBe(false);
    expect(guardPgSql("SELECT * FROM v_households; DROP TABLE households").ok).toBe(false);
    expect(guardPgSql("SELECT * FROM v_households LIMIT 5000").ok).toBe(false);
  });
});

describe("countUnitOf (numeric grounding for bare COUNT(*) aliases)", () => {
  it("names the record type for a single-view query and nothing for joins or several views", async () => {
    const { countUnitOf } = await import("./queries.js");
    expect(countUnitOf("SELECT COUNT(*)::int AS n FROM v_households")).toBe("household");
    expect(countUnitOf("SELECT count(*) FROM v_calendar_events WHERE starts_at > now()")).toBe("event");
    expect(countUnitOf("SELECT count(*) FROM v_accounts a JOIN v_households h USING (household_id)")).toBeUndefined();
    expect(countUnitOf("SELECT (SELECT count(*) FROM v_accounts), (SELECT count(*) FROM v_tasks)")).toBeUndefined();
  });
});

describe("countUnitOf for the monthly position history view", () => {
  it.each([
    ["one snapshot date", "SELECT COUNT(*)::int AS n FROM v_position_history WHERE as_of_date = '2026-09-30'"],
    ["date ANDed with other filters", "SELECT count(*) FROM v_position_history h WHERE h.household_id = 'hh_priya_nair' AND h.as_of_date = DATE '2026-09-30'"],
    ["date on the right of =", "SELECT count(*) AS n FROM v_position_history WHERE '2026-09-30' = as_of_date"],
    ["grouped by date", "SELECT as_of_date, COUNT(*) AS n FROM v_position_history GROUP BY as_of_date ORDER BY as_of_date"],
    ["grouped by date's position", "SELECT as_of_date, COUNT(*) AS n FROM v_position_history GROUP BY 1"],
  ])("counts positions for %s", async (_label, sql) => {
    const { countUnitOf } = await import("./queries.js");
    expect(countUnitOf(sql)).toBe("position");
  });

  it.each([
    ["no date filter (position-months)", "SELECT COUNT(*) AS n FROM v_position_history"],
    ["a date OR another condition", "SELECT count(*) FROM v_position_history WHERE as_of_date = '2026-09-30' OR symbol = 'MSFT'"],
    ["a date range", "SELECT count(*) FROM v_position_history WHERE as_of_date >= '2026-01-01'"],
    ["a date compared with itself", "SELECT count(*) FROM v_position_history WHERE as_of_date = as_of_date"],
    ["grouped by symbol across months", "SELECT symbol, COUNT(*) AS n FROM v_position_history GROUP BY symbol"],
    ["grouped by a non-date position", "SELECT symbol, as_of_date, COUNT(*) AS n FROM v_position_history GROUP BY 1"],
  ])("reports no unit for %s", async (_label, sql) => {
    const { countUnitOf } = await import("./queries.js");
    expect(countUnitOf(sql)).toBeUndefined();
  });

  it("still names current positions without a date filter", async () => {
    const { countUnitOf } = await import("./queries.js");
    expect(countUnitOf("SELECT COUNT(*) AS n FROM v_positions")).toBe("position");
  });
});

it("withholds population units from limited, grouped and compounded queries",async()=>{
  const {countUnitOf}=await import("./queries.js");
  for(const sql of ["SELECT account_id FROM v_accounts LIMIT 5","SELECT count(*) FROM v_accounts a, v_accounts b",
    "SELECT count(*) FROM v_accounts GROUP BY household_id","SELECT count(*) FILTER (WHERE amount>0) FROM v_transactions",
    "SELECT * FROM v_accounts UNION ALL SELECT * FROM v_accounts"])expect(countUnitOf(sql)).toBeUndefined();
});

it("requests one additional row for complete-page detection and preserves explicit limits",async()=>{
  const {guardPgSql}=await import("./sql-guard-pg.js");
  expect(guardPgSql("SELECT account_id FROM v_accounts",true).sql).toMatch(/LIMIT 201$/);
  expect(guardPgSql("SELECT account_id FROM v_accounts LIMIT 5",true).sql).toMatch(/LIMIT 5$/);
});
it("allows reporting primitives but rejects runtime functions and free text",()=>{
  expect(guardPgSql("SELECT MAX(market_value) FROM v_accounts").ok).toBe(true);
  for(const q of ["SELECT version() FROM v_accounts","SELECT json_agg(body) FROM v_emails",
    "SELECT title FROM v_meeting_notes","SELECT array_agg(name) FROM v_households"])
    expect(guardPgSql(q).ok).toBe(false);
});
