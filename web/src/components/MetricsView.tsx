import { useEffect, useState } from "react";
import { formatDurationMs, formatToolName, formatUsd } from "../lib/format.js";
import { apiFetch, errorMessage } from "../lib/api.js";

interface AggregateMetrics {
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

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="stat-card">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

export function MetricsView() {
  const [days, setDays] = useState(7);
  const [metrics, setMetrics] = useState<AggregateMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await apiFetch(`/api/metrics?days=${days}`, { signal: controller.signal });
        if (!response.ok) throw new Error(await errorMessage(response, "Metrics are unavailable."));
        const result = await response.json() as AggregateMetrics;
        if (!controller.signal.aborted) {
          setMetrics(result);
          setError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "Metrics are unavailable.");
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 15_000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [days]);

  const maxToolCount = Math.max(1, ...(metrics?.toolCallDistribution ?? []).map((tool) => tool.count));

  return (
    <div className="metrics-view">
      <label className="metrics-range">
        Time range
        <select value={days} onChange={(event) => {
          setMetrics(null);
          setError(null);
          setDays(Number(event.target.value));
        }}>
          <option value={1}>Last 24 hours</option>
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
        </select>
      </label>
      {error && <p className="empty-state" role="status">{error}</p>}
      {!metrics && !error && <p className="empty-state" role="status">Loading metrics.</p>}
      {metrics?.turns === 0 && <p className="empty-state" role="status">No turns recorded in this range.</p>}
      {metrics && metrics.turns > 0 && <>
      <div className="stat-grid">
        <StatCard label="Turns" value={String(metrics.turns)} />
        <StatCard label="Mean iterations" value={metrics.meanIterations.toFixed(1)} />
        <StatCard label="Error rate" value={`${(metrics.errorRate * 100).toFixed(0)}%`} />
        <StatCard label="Repair rate" value={`${(metrics.repairRate * 100).toFixed(0)}%`} />
        <StatCard label="Cache hit rate" value={`${(metrics.cacheHitRate * 100).toFixed(0)}%`} />
        <StatCard label="Abort rate" value={`${(metrics.abortRate * 100).toFixed(0)}%`} />
        <StatCard label="Citation warning rate" value={`${(metrics.citationWarningRate * 100).toFixed(0)}%`} />
        <StatCard label="p50 time to first token" value={metrics.p50FirstTokenMs == null ? "-" : formatDurationMs(metrics.p50FirstTokenMs)} />
        <StatCard label="p95 time to first token" value={metrics.p95FirstTokenMs == null ? "-" : formatDurationMs(metrics.p95FirstTokenMs)} />
        <StatCard label="Total cost" value={formatUsd(metrics.totalCostUsd)} />
        <StatCard label="p50 latency" value={formatDurationMs(metrics.p50DurationMs)} />
        <StatCard label="p95 latency" value={formatDurationMs(metrics.p95DurationMs)} />
      </div>

      <section className="panel-section">
        <h3>Tool call distribution</h3>
        {metrics.toolCallDistribution.length === 0 ? (
          <p className="empty-state">No tool calls recorded yet.</p>
        ) : (
          <div className="bar-list">
            {metrics.toolCallDistribution.map((t) => (
              <div key={t.name} className="bar-row">
                <span className="bar-label">{formatToolName(t.name)}</span>
                <div className="bar-track">
                  <div className="bar-fill" style={{ width: `${(t.count / maxToolCount) * 100}%` }} />
                </div>
                <span className="bar-count">{t.count}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="panel-section">
        <h3>Turns per day</h3>
        <div className="bar-list">
          {metrics.turnsPerDay.map((d) => (
            <div key={d.day} className="bar-row">
              <span className="bar-label mono">{d.day}</span>
              <div className="bar-track">
                <div
                  className="bar-fill bar-fill--alt"
                  style={{ width: `${(d.count / Math.max(1, ...metrics.turnsPerDay.map((x) => x.count))) * 100}%` }}
                />
              </div>
              <span className="bar-count">{d.count}</span>
            </div>
          ))}
        </div>
      </section>
      </>}
    </div>
  );
}
