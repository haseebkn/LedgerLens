import { useEffect, useState } from "react";
import { formatDurationMs, formatToolName, formatUsd } from "../lib/format.js";
import { apiFetch, errorMessage } from "../lib/api.js";

interface AggregateMetrics {
  turns: number;
  abortRate?: number | null;
  citationWarningRate?: number | null;
  p50FirstTokenMs?: number | null;
  p95FirstTokenMs?: number | null;
  meanIterations: number | null;
  repairRate: number | null;
  errorRate: number | null;
  totalCostUsd: number | null;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
  cacheHitRate: number | null;
  toolCallDistribution: { name: string; count: number }[];
  turnsPerDay: { day: string; count: number }[];
}

function rate(value?: number | null) {
  if (value == null || !Number.isFinite(value) || value < 0 || value > 1) return "Unavailable";
  if (value > 0 && value < 0.001) return "<0.1%";
  if (value < 1 && value > 0.999) return ">99.9%";
  return Number((value * 100).toFixed(1)) + "%";
}

function latency(value?: number | null) {
  return value != null && Number.isFinite(value) && value >= 0 ? formatDurationMs(value) : "Unavailable";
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

export function MetricsView({ advisorMode = false }: { advisorMode?: boolean }) {
  const [metrics, setMetrics] = useState<AggregateMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [request, setRequest] = useState(0);

  function refresh() {
    setError(null);
    setMetrics(null);
    setRequest((previous) => previous + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    apiFetch("/api/metrics", { signal: controller.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(await errorMessage(r, "Metrics are unavailable right now."));
        return r.json() as Promise<AggregateMetrics>;
      })
      .then((result) => { if (!controller.signal.aborted) setMetrics(result); })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Metrics are unavailable right now.");
      });
    return () => controller.abort();
  }, [request]);

  if (error) return (
    <div className="empty-state">
      <p role="alert">{error}</p>
      <button type="button" className="link-button" onClick={refresh}>Retry</button>
    </div>
  );
  if (!metrics) return <p className="empty-state">Loading metrics…</p>;

  if (metrics.turns === 0) {
    if (advisorMode) return (
      <div className="empty-state">
        <p role="status">No advisor turns recorded in the last 30 days. Complete a chat turn to see its metrics here.</p>
        <button type="button" className="link-button" onClick={refresh}>Refresh</button>
      </div>
    );
    return (
      <p className="empty-state">
        No agent turns recorded yet. Chat with the agent, then run <code>dbt build</code> to pick up
        the new trace files.
      </p>
    );
  }

  const maxToolCount = Math.max(1, ...metrics.toolCallDistribution.map((t) => t.count));

  return (
    <div className="metrics-view">
      {advisorMode && (
        <section className="panel-section" aria-label="Advisor reliability">
          <h3>Advisor reliability</h3>
          <p className="stat-sub">Last 30 days across {metrics.turns} recorded {metrics.turns === 1 ? "turn" : "turns"}. Citation warnings flag turns for review. First-token times cover observed responses only.</p>
          <div className="stat-grid">
            <StatCard label="Client aborted" value={rate(metrics.abortRate)} />
            <StatCard label="Citation warnings" value={rate(metrics.citationWarningRate)} />
            <StatCard label="Median first token" value={latency(metrics.p50FirstTokenMs)} />
            <StatCard label="p95 first token" value={latency(metrics.p95FirstTokenMs)} />
          </div>
          <button type="button" className="link-button" onClick={refresh}>Refresh</button>
        </section>
      )}
      <div className="stat-grid">
        <StatCard label="Turns" value={String(metrics.turns)} />
        <StatCard label="Mean iterations" value={metrics.meanIterations != null && Number.isFinite(metrics.meanIterations) ? metrics.meanIterations.toFixed(1) : "Unavailable"} />
        <StatCard label="Error rate" value={rate(metrics.errorRate)} />
        <StatCard label="Repair rate" value={rate(metrics.repairRate)} />
        <StatCard label="Cache hit rate" value={rate(metrics.cacheHitRate)} />
        <StatCard label="Total cost" value={metrics.totalCostUsd != null && Number.isFinite(metrics.totalCostUsd) ? formatUsd(metrics.totalCostUsd) : "Unavailable"} />
        <StatCard label="p50 latency" value={latency(metrics.p50DurationMs)} />
        <StatCard label="p95 latency" value={latency(metrics.p95DurationMs)} />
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
        <h3>Turns per day{advisorMode && " (UTC)"}</h3>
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
    </div>
  );
}
