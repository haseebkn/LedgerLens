# LedgerLens agent service

The Hono service streams Claude answers, resolves cited evidence, handles advisor approvals, and reports turn metrics. Follow the [root quickstart](../README.md#run-advisor-mode-locally) to seed and run Advisor Mode.

## Data and tools

| Mode | Data source | Tools |
|---|---|---|
| Advisor | Postgres and pgvector with advisor-scoped rows | Client lookup, activity, hybrid note search, portfolio review, guarded SQL, and pending CRM, draft, and task proposals |
| Personal finance | Read-only DuckDB with optional Python retrieval or in-process retrieval | `search_context`, `query_warehouse`, `get_portfolio_snapshot`, `summarize_spend` |

The SQL tools populate column guidance from allowed warehouse relations. The catalog is cached for five minutes. The spend tool accepts inclusive `start` and exclusive `end` dates. Omit either bound to use the corresponding edge of Plaid transaction coverage.

## API

- `GET /api/health` checks liveness. `GET /api/ready` checks the configured warehouse and retrieval dependencies.
- `POST /api/chat` streams the [shared event contract](src/streaming-types.ts). Advisor clients pass `thread_id` and the server loads prior complete turns. Personal-finance clients can pass recent complete pairs as `history`.
- `GET /api/threads`, `POST /api/threads`, and `GET /api/threads/:id` list, create, and reload saved Advisor Mode conversations.
- `GET /api/rows/:rowId` opens a cited record. Personal-finance computed result IDs resolve while their in-process cache entry remains available.
- `POST /api/ingest`, `GET /api/proposals`, proposal decision endpoints, and `GET /api/audit-log` support advisor review.
- `GET /api/metrics?days=7` serves one-, seven-, or thirty-day turn aggregates. `GET /api/traces/:id` returns a turn summary.

Chat accepts up to 8,000 characters per question and a 128 KiB JSON body. The model receives up to 20 complete prior turns within a 64,000-character context allowance. The SDK aborts its stream when the browser disconnects. A native database query already in progress runs until it finishes or reaches its database timeout.

## Reliability and telemetry

Configuration is in [`.env.example`](.env.example). `AGENT_MODEL` and any fallback must have a pricing entry in [`usage.ts`](src/lib/usage.ts). The default Anthropic request timeout is 20 seconds with two SDK retries. The agent turn has a 90-second deadline. The fallback defaults to `claude-haiku-5-5`. Set `AGENT_FALLBACK_MODEL=` to disable switching. The request can switch models when overload persists before text arrives. Each completed call is priced using its own model.

Pino writes JSON at `LOG_LEVEL`. Chat completion records carry route, trace ID, authenticated subject, status, duration, and estimated cost. `LOG_LEVEL=debug` adds periodic memory and event-loop statistics to the Node service. For load tests use the local fake-model stack and run `node scripts/smoke/load.mjs` from the root.

Advisor Mode writes compact, tenant-scoped summaries to `agent_turns` for successful, failed, and disconnected chat turns. The summaries store token and tool metadata. Personal-finance mode writes JSON landing-zone traces asynchronously and reads historical metrics from the dbt trace mart.

Enable optional OTLP/HTTP JSON export with `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`. For an authenticated receiver, set `OTEL_EXPORTER_OTLP_TRACES_HEADERS` or `OTEL_EXPORTER_OTLP_HEADERS` using comma-separated `name=value` pairs with URL-encoded values. Configure your receiver or collector for a 30-day retention policy. Exported spans contain allowlisted model, tool, token, and timing metadata. Questions, answers, advisor names, amounts from records, tool payloads, and exception text are excluded from export.

## Checks

Run `npm test`, `npm run typecheck`, and `npm run build` from the repository root. CI uses synthetic DuckDB and Postgres fixtures. The [eval guide](evals/README.md) documents model-based evaluation and its cost.
