import { queryRowsParams } from "./duckdb.js";

export interface AggregateMetrics {
  turns: number;
  meanIterations: number;
  repairRate: number;
  errorRate: number;
  totalCostUsd: number;
  p50DurationMs: number;
  p95DurationMs: number;
  cacheHitRate: number;
  abortRate: number;
  citationWarningRate: number;
  p50FirstTokenMs: number | null;
  p95FirstTokenMs: number | null;
  toolCallDistribution: { name: string; count: number }[];
  turnsPerDay: { day: string; count: number }[];
}

export async function getMetrics(days?: number): Promise<AggregateMetrics> {
  const range = "($1::INTEGER IS NULL OR extracted_at >= current_timestamp - $1::INTEGER * INTERVAL '1 day')";
  const params = [days ?? null];
  const [aggregateRows, toolDistRows, perDayRows] = await Promise.all([
    queryRowsParams(`
      SELECT
        COUNT(*) AS turns,
        COALESCE(AVG(iterations), 0) AS mean_iterations,
        COALESCE(AVG(CASE WHEN repaired THEN 1.0 ELSE 0.0 END), 0) AS repair_rate,
        COALESCE(AVG(CASE WHEN errored THEN 1.0 ELSE 0.0 END), 0) AS error_rate,
        COALESCE(AVG(CASE WHEN to_json(t)->>'stop_reason' = 'client_aborted' THEN 1.0 ELSE 0.0 END), 0) AS abort_rate,
        COALESCE(AVG(CASE WHEN TRY_CAST(to_json(t)->>'citation_warnings' AS INTEGER) > 0 THEN 1.0 ELSE 0.0 END), 0) AS citation_warning_rate,
        PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY TRY_CAST(to_json(t)->>'time_to_first_token_ms' AS INTEGER)) AS p50_first_token_ms,
        PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY TRY_CAST(to_json(t)->>'time_to_first_token_ms' AS INTEGER)) AS p95_first_token_ms,
        COALESCE(SUM(cost_usd), 0) AS total_cost_usd,
        COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY total_duration_ms), 0) AS p50_duration_ms,
        COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY total_duration_ms), 0) AS p95_duration_ms,
        COALESCE(
          SUM(cache_read_input_tokens)::DOUBLE
            / NULLIF(SUM(cache_read_input_tokens + cache_creation_input_tokens + input_tokens), 0),
          0
        ) AS cache_hit_rate
      FROM main_analytics.fct_agent_traces AS t
      WHERE ${range}
    `, params),
    queryRowsParams(`
      SELECT tc->>'$.name' AS name, COUNT(*) AS count
      FROM main_analytics.fct_agent_traces, UNNEST(json_transform(tool_calls_json, '["JSON"]')) AS t(tc)
      WHERE ${range}
      GROUP BY name
      ORDER BY count DESC
    `, params),
    queryRowsParams(`
      SELECT CAST(extracted_at AS DATE)::VARCHAR AS day, COUNT(*) AS count
      FROM main_analytics.fct_agent_traces
      WHERE ${range}
      GROUP BY day
      ORDER BY day DESC
    `, params),
  ]);

  const agg = aggregateRows[0] ?? {};

  return {
    turns: Number(agg["turns"] ?? 0),
    meanIterations: Number(agg["mean_iterations"] ?? 0),
    repairRate: Number(agg["repair_rate"] ?? 0),
    errorRate: Number(agg["error_rate"] ?? 0),
    abortRate: Number(agg["abort_rate"] ?? 0),
    citationWarningRate: Number(agg["citation_warning_rate"] ?? 0),
    p50FirstTokenMs: agg["p50_first_token_ms"] == null ? null : Number(agg["p50_first_token_ms"]),
    p95FirstTokenMs: agg["p95_first_token_ms"] == null ? null : Number(agg["p95_first_token_ms"]),
    totalCostUsd: Number(agg["total_cost_usd"] ?? 0),
    p50DurationMs: Number(agg["p50_duration_ms"] ?? 0),
    p95DurationMs: Number(agg["p95_duration_ms"] ?? 0),
    cacheHitRate: Number(agg["cache_hit_rate"] ?? 0),
    toolCallDistribution: toolDistRows.map((r) => ({ name: String(r["name"]), count: Number(r["count"]) })),
    turnsPerDay: perDayRows.map((r) => ({ day: String(r["day"]), count: Number(r["count"]) })),
  };
}

export async function getTraceById(traceId: string): Promise<Record<string, unknown> | null> {
  const rows = await queryRowsParams(
    `SELECT * FROM main_analytics.fct_agent_traces WHERE trace_id = $1`,
    [traceId]
  );
  return rows[0] ?? null;
}
