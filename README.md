# LedgerLens

[![CI](https://github.com/haseebkn/LedgerLens/actions/workflows/ci.yml/badge.svg)](https://github.com/haseebkn/LedgerLens/actions/workflows/ci.yml)

LedgerLens is an advisor copilot for finding client records, preparing portfolio reviews, and proposing follow-up actions. The React workspace streams answers with inspectable citations. CRM changes, draft follow-ups, and tasks go through an advisor approval step. Decisions are written to an append-only audit log.

| What you can try | What supports it |
|---|---|
| Ask which clients hold MSFT, then open a cited record | Tenant-scoped Postgres queries and hybrid note search with pgvector |
| Upload a meeting transcript or an `.eml` file | Structured extraction, suspicious-content quarantine, and pending proposals |
| Approve a task and inspect the decision | Server-side approval and an append-only audit trail |
| Reopen a conversation or inspect a slow turn | Saved threads, live Postgres metrics, and optional OTLP traces |

The advisor demo uses a deterministic synthetic firm with **2 advisors, 60 households, and 121 accounts**. The 32-case advisor eval suite covers client lookup, portfolio review, notes, proposals, tenant isolation, prompt injection, refusal, and missing data.

## Run Advisor Mode locally

Requirements are Node.js 22.12 or later, Python 3.11, Docker, and an Anthropic API key.

```powershell
git clone https://github.com/haseebkn/LedgerLens.git
cd LedgerLens
npm ci

docker run -d --rm --name ledgerlens-postgres -e POSTGRES_PASSWORD=ledgerlens-demo -e POSTGRES_DB=ledgerlens -p 127.0.0.1:5432:5432 -v ledgerlens-pgdata:/var/lib/postgresql/data pgvector/pgvector:pg16
docker exec ledgerlens-postgres pg_isready -U postgres -d ledgerlens

$env:DATABASE_URL = "postgres://postgres:ledgerlens-demo@127.0.0.1:5432/ledgerlens"
python scripts/seed/generate_advisor_book.py --out .demo/advisor_book/book.json
npm run db:seed --workspace agent
Copy-Item agent/.env.example agent/.env
```

Set the following in `agent/.env` and add your `ANTHROPIC_API_KEY`. The database credentials above are for the local synthetic demo.

```dotenv
DATABASE_URL=postgres://postgres:ledgerlens-demo@127.0.0.1:5432/ledgerlens
RETRIEVAL_MODE=local
DB_APP_ROLE=ledgerlens_app
DB_RO_ROLE=ledgerlens_ro
```

Run `npm run dev:agent` and `npm run dev:web` in two terminals. Open [the local workspace](http://localhost:5173), select **New conversation**, and ask “Which clients hold MSFT?” or “Prepare a portfolio review for Priya Nair.”

## Serving architecture

```mermaid
flowchart TD
    UI["React workspace"] -->|"HTTP and SSE"| API["Hono agent service"]
    API -->|"Model requests"| Claude["Anthropic Claude"]
    API -->|"Tenant-scoped tools and writes"| PG["Postgres + pgvector"]
    API -->|"Allowlisted trace metadata"| OTLP["OTLP receiver"]
    PG --> Records["Client records, proposals, audit log, threads, and metrics"]
```

- **Advisor access.** The app binds queries and writes to the signed-in advisor. Postgres row-level security also scopes the advisor's tools, thread history, and metrics. Structured tools and read-only SQL can look up evidence. The approval transaction applies proposed changes and records their audit entry.
- **Reliability.** Model requests have explicit time and retry limits. Exhausted overload retries can switch to a priced fallback model before the failed request has streamed text. The workspace labels the switch. A Node service shutdown drains existing streams before closing its database connections.
- **Observability.** The Metrics tab refreshes tenant-scoped latency, time to first token, cache hit rate, citation warnings, errors, aborts, and estimated model cost. Optional OTLP export sends model, token, tool, and timing metadata. Collector retention and configuration are documented in the [agent guide](agent/README.md).

Terraform describes a CloudFront/S3 frontend, Cognito sign-in, and a Lambda response-streaming API with SHA-based deploys and rollback. CloudWatch alarms cover estimated chat spend and turn errors. Live AWS provisioning is deferred. [AWS guide](infra/aws/README.md)

## Testing and evaluation

```bash
npm test
npm run typecheck
npm run build
```

CI builds a synthetic DuckDB fixture for the Node tests, checks advisor isolation on Postgres with pgvector, and runs Playwright with a fake model against the seeded advisor app. The browser suite exercises progressive streaming, Stop, citation drill-down, tab and reload persistence, and approval-to-audit. The container workflow also tests 20 concurrent streams using the fake model.

The archived August 26, 2026 personal-finance run reported **100% tool-choice accuracy**, **4.86/5 mean judge score**, and **$0.4771 estimated agent usage** across 34 cases. The cost covers agent calls. The run used a small project-specific suite, and one judge false negative was manually adjudicated. The advisor suite has a separate scope. Its frozen held-out split and repeated-run results are pending. [Historical report](agent/evals/reports/2026-08-26T01-34-34-845Z.md) · [Evaluation protocol](agent/evals/README.md) · [Audit and limitations](docs/AUDIT.md)

## Optional personal-finance ingestion

`make demo` runs the separate synthetic DuckDB, retrieval, and web stack with an Anthropic API key. Open [the local demo](http://localhost:8080). The seed contains Plaid-style transactions, Alpaca-style orders, and calendar events.

The optional [extractors](extract/), [dbt models](transform/), [Chroma retrieval service](vector_prep/), and [Airflow pipeline](orchestration/README.md) support a local personal-finance workflow. Provider credentials belong in the repo root `.env` using [the template](.env.example). The Node service reads `agent/.env`.

```bash
python -m pip install -r requirements.txt
python extract/run_extraction.py
dbt build --project-dir transform --profiles-dir transform
python vector_prep/embed_context.py
```

[Agent service](agent/README.md) · [Web workspace](web/README.md) · [Reviewer guide](docs/PORTFOLIO.md)
