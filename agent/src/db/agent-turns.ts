import type { Pool } from "pg";
import { TENANT_FILTER, withTenantContext, type TenantContext } from "./client.js";
import type { TraceRecord } from "../lib/trace-writer.js";
import type { AggregateMetrics } from "../lib/metrics.js";

const columns = `trace_id, created_at, stop_reason, iterations, repaired, errored,
  citation_warnings, input_tokens, output_tokens, cache_creation_input_tokens,
  cache_read_input_tokens, cost_usd, total_duration_ms, time_to_first_token_ms, tool_calls_json`;

export async function recordAgentTurn(pool: Pool, tenant: TenantContext, trace: TraceRecord): Promise<void> {
  await withTenantContext(pool, tenant, async (client) => {
    await client.query(`INSERT INTO agent_turns (
      trace_id, firm_id, advisor_id, stop_reason, iterations, repaired, errored,
      citation_warnings, input_tokens, output_tokens, cache_creation_input_tokens,
      cache_read_input_tokens, cost_usd, total_duration_ms, time_to_first_token_ms, tool_calls_json
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
    ON CONFLICT (trace_id) DO NOTHING`, [
      trace.trace_id, tenant.firmId, tenant.advisorId, trace.stop_reason, trace.iterations,
      trace.repaired, trace.errored, trace.citation_warnings, trace.input_tokens, trace.output_tokens,
      trace.cache_creation_input_tokens, trace.cache_read_input_tokens, trace.cost_usd,
      trace.total_duration_ms, trace.time_to_first_token_ms, JSON.stringify(trace.tool_calls),
    ]);
  }, { statementTimeoutMs: 2_000 });
}

export function getAdvisorTrace(pool: Pool, tenant: TenantContext, traceId: string) {
  return withTenantContext(pool, tenant, async (client) => {
    const { rows } = await client.query(`SELECT ${columns} FROM agent_turns WHERE trace_id = $1 AND ${TENANT_FILTER}`, [traceId]);
    return rows[0] ?? null;
  }, { statementTimeoutMs: 2_000 });
}

type AdvisorMetrics = {
  [K in keyof AggregateMetrics]: K extends "turns" | "turnsPerDay" | "toolCallDistribution"
    ? AggregateMetrics[K] : AggregateMetrics[K] | null;
} & {
  abortRate: number | null;
  citationWarningRate: number | null;
  p50FirstTokenMs: number | null;
  p95FirstTokenMs: number | null;
};

export function getAdvisorMetrics(pool: Pool, tenant: TenantContext, days: number): Promise<AdvisorMetrics> {
  return withTenantContext(pool, tenant, async (client) => {
    const { rows } = await client.query<AdvisorMetrics>(`
      WITH recent AS (
        SELECT * FROM agent_turns WHERE ${TENANT_FILTER} AND created_at >= now() - ($1::int * interval '1 day')
      ), tools AS (
        SELECT entry->>'name' AS name, count(*)::int AS count
        FROM recent CROSS JOIN LATERAL jsonb_array_elements(tool_calls_json) AS calls(entry)
        GROUP BY 1
      ), daily AS (
        SELECT (created_at AT TIME ZONE 'UTC')::date::text AS day, count(*)::int AS count
        FROM recent GROUP BY 1
      )
      SELECT count(*)::int AS turns,
        avg(iterations)::float8 AS "meanIterations",
        avg(repaired::int)::float8 AS "repairRate",
        avg(errored::int)::float8 AS "errorRate",
        avg((stop_reason = 'client_aborted')::int)::float8 AS "abortRate",
        avg((citation_warnings > 0)::int)::float8 AS "citationWarningRate",
        sum(cost_usd)::float8 AS "totalCostUsd",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY total_duration_ms) AS "p50DurationMs",
        percentile_cont(0.95) WITHIN GROUP (ORDER BY total_duration_ms) AS "p95DurationMs",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY time_to_first_token_ms) AS "p50FirstTokenMs",
        percentile_cont(0.95) WITHIN GROUP (ORDER BY time_to_first_token_ms) AS "p95FirstTokenMs",
        sum(cache_read_input_tokens)::float8 / nullif(sum(
          input_tokens + cache_creation_input_tokens + cache_read_input_tokens), 0) AS "cacheHitRate",
        coalesce((SELECT jsonb_agg(tools ORDER BY count DESC, name) FROM tools), '[]'::jsonb) AS "toolCallDistribution",
        coalesce((SELECT jsonb_agg(daily ORDER BY day DESC) FROM daily), '[]'::jsonb) AS "turnsPerDay"
      FROM recent`, [days]);
    return rows[0]!;
  }, { statementTimeoutMs: 2_000 });
}
