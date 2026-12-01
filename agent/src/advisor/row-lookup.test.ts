import { beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { getAdvisorRowById } from "./queries.js";
import { clearComputedResults, rememberComputedResult, type ComputedResult } from "../lib/result-store.js";

// Stub pool: answers a table lookup with one row and records the SQL, so the
// test can see which table each citation type is read from. RLS itself is
// covered by src/db/rls.integration.test.ts against real Postgres.
function stubPool(snapshots: Record<string, Omit<ComputedResult, "createdAt" | "resultId">> = {}) {
  const sql: string[] = [];
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      if (text.includes("pg_catalog.pg_roles")) return { rows: [{ enforces_rls: true }] };
      sql.push(text);
      if (text.includes("SELECT snapshot FROM advisor_computed_results")) {
        const snapshot = snapshots[params.join("/")];
        return { rows: snapshot ? [{ snapshot }] : [] };
      }
      return /FROM (positions|calendar_events)/.test(text)
        ? { rows: [{ symbol: "MSFT", quantity: 10, asset_class: "equity", market_value: 4318.5, cost_basis: 3900, as_of_date: "2026-11-30", title: "Annual review", starts_at: "2026-12-02T15:00:00Z", location: "Office" }] }
        : { rows: [] };
    },
    release: () => {},
  };
  return { pool: { connect: async () => client, query: client.query } as unknown as Pool, sql };
}

const SARAH = { firmId: "firm_1", advisorId: "adv_sarah" };
const MARCUS = { firmId: "firm_1", advisorId: "adv_marcus" };

beforeEach(() => clearComputedResults());

describe("advisor source drawer lookups", () => {
  it("opens a computed result only for the advisor who produced it", async () => {
    const { pool, sql } = stubPool({
      "firm_1/adv_sarah/computed_review_abc": { kind: "query", sql: "SELECT ...", rows: [{ total: 1250 }] },
    });
    expect(await getAdvisorRowById(pool, SARAH, "computed_review_abc")).toMatchObject({
      kind: "computed", rowId: "computed_review_abc", rows: [{ total: 1250 }],
    });
    expect(await getAdvisorRowById(pool, MARCUS, "computed_review_abc")).toBeNull();
    expect(sql).toContain("BEGIN TRANSACTION READ ONLY");
  });

  it("does not serve an unowned (single-user mode) result in advisor mode", async () => {
    rememberComputedResult({ resultId: "computed_query_x", kind: "query", sql: "SELECT 1", rows: [] });
    expect(await getAdvisorRowById(stubPool().pool, SARAH, "computed_query_x")).toBeNull();
  });

  it("keeps identical result ids from two advisors apart", async () => {
    const { pool } = stubPool({
      "firm_1/adv_sarah/computed_pgquery_same": { kind: "query", sql: "a", rows: [{ n: 1 }] },
      "firm_1/adv_marcus/computed_pgquery_same": { kind: "query", sql: "b", rows: [{ n: 2 }] },
    });
    expect(await getAdvisorRowById(pool, SARAH, "computed_pgquery_same")).toMatchObject({ sql: "a" });
    expect(await getAdvisorRowById(pool, MARCUS, "computed_pgquery_same")).toMatchObject({ sql: "b" });
  });

  it("resolves position and calendar event citations", async () => {
    const { pool, sql } = stubPool();
    expect(await getAdvisorRowById(pool, SARAH, "pos_001")).toMatchObject({
      kind: "source", source: "position", summaryText: expect.stringContaining("MSFT"),
    });
    expect(await getAdvisorRowById(pool, SARAH, "evt_001")).toMatchObject({ kind: "source", source: "calendar" });
    expect(sql.some((q) => q.includes("FROM positions WHERE position_id = $1"))).toBe(true);
    expect(sql.some((q) => q.includes("FROM calendar_events WHERE event_id = $1"))).toBe(true);
  });
});
