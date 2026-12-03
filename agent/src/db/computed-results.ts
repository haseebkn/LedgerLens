import type { PoolClient } from "pg";
import type { ComputedResult } from "../lib/result-store.js";
import type { TenantContext } from "./client.js";

type Snapshot = Omit<ComputedResult, "createdAt" | "resultId">;
const LIVE_SNAPSHOT = "saved_at > now() - interval '1 hour'";

// Called in an existing app-role transaction. Serialize only this advisor's
// cache writes so simultaneous streams cannot exceed the 500-result quota.
export async function saveComputedSnapshot(client: PoolClient, ctx: TenantContext, resultId: string, snapshot: Snapshot) {
  const tenant = [ctx.firmId, ctx.advisorId];
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", tenant);
  await client.query(
    `INSERT INTO advisor_computed_results (firm_id, advisor_id, result_id, snapshot)
     VALUES ($1, $2, $3, $4::json)
     ON CONFLICT (firm_id, advisor_id, result_id)
     DO UPDATE SET snapshot = EXCLUDED.snapshot, saved_at = clock_timestamp()`,
    [...tenant, resultId, JSON.stringify(snapshot)],
  );
  await client.query(
    `DELETE FROM advisor_computed_results
     WHERE firm_id = $1 AND advisor_id = $2 AND (
       NOT (${LIVE_SNAPSHOT}) OR result_id IN (
         SELECT result_id FROM advisor_computed_results
         WHERE firm_id = $1 AND advisor_id = $2
         ORDER BY saved_at DESC, result_id OFFSET 500
       )
     )`,
    tenant,
  );
}

export async function readComputedSnapshot(client: PoolClient, ctx: TenantContext, resultId: string) {
  const result = await client.query<{ snapshot: Snapshot }>(
    `SELECT snapshot FROM advisor_computed_results
     WHERE firm_id = $1 AND advisor_id = $2 AND result_id = $3
       AND ${LIVE_SNAPSHOT}`,
    [ctx.firmId, ctx.advisorId, resultId],
  );
  return result.rows[0]?.snapshot;
}

/** Check a thread's earlier aggregate citations in one tenant-scoped lookup. */
export async function liveComputedResultIds(client: PoolClient, ctx: TenantContext, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const result = await client.query<{ result_id: string }>(
    `SELECT result_id FROM advisor_computed_results
     WHERE firm_id = $1 AND advisor_id = $2 AND result_id = ANY($3::text[])
       AND ${LIVE_SNAPSHOT}`,
    [ctx.firmId, ctx.advisorId, ids],
  );
  return new Set(result.rows.map((row) => row.result_id));
}
