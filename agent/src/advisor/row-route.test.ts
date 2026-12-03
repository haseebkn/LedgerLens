import type { Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../index.js";
import { clearComputedResults, rememberComputedResult } from "../lib/result-store.js";
import { UsageLimiter } from "../lib/usage-limits.js";
import { findClients } from "./queries.js";

const owner = { firmId: "firm_demo", advisorId: "adv_sarah" };
const household = {
  household_id: "hh_example",
  name: "Example Family",
  risk_profile: "balanced",
  last_review_date: "2026-04-01",
  total_aum: 1250,
  account_count: 1,
  custodians: ["Example Custody"],
};

// Only the Postgres transport and token verifier are substituted. Tool execution,
// tenant resolution, the computed-result store and HTTP routing run normally.
function advisorPool(snapshots = new Map<string, unknown>()): Pool {
  const client = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("pg_catalog.pg_roles")) return { rows: [{ enforces_rls: true }] };
      const key = JSON.stringify(params.slice(0, 3));
      if (sql.includes("INSERT INTO advisor_computed_results")) {
        snapshots.set(key, JSON.parse(String(params[3])));
        return { rows: [] };
      }
      if (sql.includes("SELECT snapshot FROM advisor_computed_results")) {
        return { rows: snapshots.has(key) ? [{ snapshot: snapshots.get(key) }] : [] };
      }
      if (sql.includes("WITH aum_by_hh")) return { rows: [household] };
      if (sql.includes("FROM households WHERE household_id") && params[0] === household.household_id) {
        return { rows: [household] };
      }
      return { rows: [] };
    },
    release() {},
  };
  return {
    async connect() { return client; },
    async query(_sql: string, [subject]: string[]) {
      if (subject !== owner.advisorId && subject !== "adv_marcus") return { rows: [] };
      return { rows: [{ firm_id: owner.firmId, advisor_id: subject }] };
    },
  } as unknown as Pool;
}

function rowApp(pool?: Pool) {
  return createApp({
    authMode: "cognito",
    verify: async (token) => ({ sub: token }),
    limiter: new UsageLimiter({ turnsPerHour: 10, userTokensPerDay: 1000, globalTokensPerDay: 1000 }),
    advisorPool: pool,
  });
}

function openRow(app: ReturnType<typeof rowApp>, rowId: string, subject = owner.advisorId) {
  return app.request(`/api/rows/${rowId}`, { headers: { Authorization: `Bearer ${subject}` } });
}

afterEach(clearComputedResults);

describe("source drawer HTTP route", () => {
  it("opens a findClients snapshot from another pool only for the owning advisor", async () => {
    const snapshots = new Map<string, unknown>();
    const found = await findClients(advisorPool(snapshots), owner, {});
    clearComputedResults();
    const app = rowApp(advisorPool(snapshots));

    const result = await openRow(app, found.result_id);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      kind: "computed", rowId: found.result_id, rows: found.clients, summary: { client_count: 1 },
    });
    expect((await openRow(app, found.result_id, "adv_marcus")).status).toBe(404);
  });

  it("opens an ordinary advisor household citation", async () => {
    const response = await openRow(rowApp(advisorPool()), household.household_id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      kind: "source", source: "household", rowId: household.household_id, payload: { name: household.name },
    });
  });

  it("keeps personal results available only in personal mode, including when an advisor session is missing", async () => {
    const id = "computed_query_personal";
    rememberComputedResult({ resultId: id, kind: "query", sql: "SELECT 1 AS n", rows: [{ n: 1 }] });
    const app = rowApp(advisorPool());

    expect((await openRow(app, id, "unmapped-user")).status).toBe(403);
    expect((await openRow(app, id)).status).toBe(404);
    const personal = await openRow(rowApp(), id);
    expect(personal.status).toBe(200);
    expect(await personal.json()).toMatchObject({ kind: "computed", rowId: id, rows: [{ n: 1 }] });
  });
});
