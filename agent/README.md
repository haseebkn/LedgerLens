# Agent service

The Hono service streams the model’s answer, resolves citations and records tool use. It serves both workspaces through the same chat route. Start with the [advisor demo](../README.md#run-the-advisor-demo).

| Workspace | Evidence | Actions |
|---|---|---|
| Advisor | Advisor-scoped Postgres records, full-text and pgvector note search, multi-custodian positions and computed tables | Find clients, prepare reviews, run guarded SQL and propose CRM edits, email drafts or tasks |
| Personal finance | Read-only DuckDB warehouse with local or HTTP retrieval | Search context, query the warehouse, inspect a portfolio snapshot and summarize spending |

## HTTP API

- `POST /api/chat` returns server-sent events. Advisor conversations send a `thread_id`. The server loads saved turns and their evidence, renews the active turn’s lease, and saves the completed answer. Personal-finance requests can supply recent history. [Stream event types](src/streaming-types.ts)
- `GET /api/threads`, `POST /api/threads` and `GET /api/threads/:id` list, create and open advisor conversations. `GET /api/rows/:rowId` opens source records and saved computed tables. Advisor snapshots expire after one hour and are capped at 500 per advisor.
- `POST /api/ingest` accepts meeting notes or email. Extraction runs outside the database transaction. `GET /api/proposals`, the approve/reject endpoints, and `GET /api/audit-log` support the review process. Approval changes the record and appends the audit entry in one transaction.
- `GET /api/metrics?days=7` and `GET /api/traces/:id` serve advisor-scoped aggregates and turn summaries from Postgres. The personal-finance mode reads its dbt trace mart. `GET /api/health` and `GET /api/ready` expose liveness and dependency readiness.

## Reliability and telemetry

`AGENT_MODEL` and the optional fallback need entries in the [pricing table](src/lib/usage.ts). Defaults are a 20-second Anthropic request timeout, two SDK retries, and a 90-second turn deadline. A qualifying overload before the failed request emits text can switch to a priced fallback. Set `AGENT_FALLBACK_MODEL=` to disable fallback. The spend tool infers missing date bounds in its aggregation. The SQL tools cache allowed warehouse column descriptions for five minutes.

The Node service sends SSE heartbeats and drains active streams on shutdown. A browser disconnect cancels the active SDK stream, DuckDB query, Postgres tool statement or outstanding retrieval request. Postgres uses a separate control connection for cancellation and keeps the tool transaction leased until cancellation settles. Allow database connection headroom for that operation.

Pino writes structured turn records with a trace ID, route, user ID, duration, estimated cost and error indicator. Advisor summaries live in `agent_turns`. Personal-finance trace files feed the dbt warehouse. For OTLP/HTTP JSON, set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, or a base `OTEL_EXPORTER_OTLP_ENDPOINT`. With neither set, export is inactive. Optional headers use `OTEL_EXPORTER_OTLP_TRACES_HEADERS` or `OTEL_EXPORTER_OTLP_HEADERS`. Exported model and tool spans omit message text and tool payloads. Configure retention at the collector. [Configuration](src/config.ts) · [Benchmark and profiling](../docs/results.md)

## Development

From the repository root, install dependencies with `npm ci`. Run `npm run dev:agent` for hot reload. The full advisor Compose stack supplies the database, migrations and seed. Run `npm run typecheck --workspace agent`, `npm test --workspace agent` and `npm run build --workspace agent` for agent checks. The complete local test suite needs a synthetic DuckDB warehouse. CI also runs a separate Postgres/pgvector integration job. Live evaluations require separately budgeted model access. [Evaluation guide](evals/README.md) · [CI fixture setup](../.github/workflows/ci.yml)
