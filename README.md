# LedgerLens · Advisor copilot

[![CI](https://github.com/haseebkn/LedgerLens/actions/workflows/ci.yml/badge.svg)](https://github.com/haseebkn/LedgerLens/actions/workflows/ci.yml)

LedgerLens helps a wealth advisor find households, prepare a portfolio review across custodians, and turn meeting notes or emails into changes they can review. Answers link to source records and computed tables. CRM edits, follow-up drafts and tasks require an advisor decision recorded in an append-only audit log.

## Try the portfolio

**[Run the live queries](https://diet428vkdg66.cloudfront.net/live/)** · Select **Try the demo** to use a shared synthetic advisor login. Choose either question and open its source to check the result against PostgreSQL. If the shared quota is exhausted, the saved demo remains available.

**[Open the interactive LedgerLens demo](https://diet428vkdg66.cloudfront.net/)** · No sign-in required. Explore Priya Nair’s portfolio, find households holding MSFT and open each answer’s source table. Both answers use saved results from synthetic PostgreSQL records.

Run `npm run build:portfolio` with Node.js 22 and open `dist/portfolio/index.html` in a browser. The build uses only Node built-ins. The single HTML file includes both saved answers, the household filter, the allocation chart and the source tables. It works without a network connection, database, API key or AWS account.

The [static demo guide](docs/portfolio-deployment.md#standalone-demo) explains how to verify the saved results against a fresh synthetic database. For live queries and authentication, use the full app below.

## Run the advisor demo

Set `ANTHROPIC_API_KEY` in your shell, then run the following command with Docker Compose. On systems with Make, `make demo` starts the same stack.

```sh
docker compose -f docker-compose.advisor.yml up --build
```

Open [localhost:8080](http://localhost:8080). The local demo signs in as a synthetic advisor and loads a Postgres book with two advisors, 60 households, and 12 months of position snapshots. Only the owning advisor can see a household. A named volume keeps reviewed proposals and conversations across restarts. Stop it with `docker compose -f docker-compose.advisor.yml down`.

For a no-key run using the same scripted model as CI, follow the [seeded walkthrough](docs/walkthrough.md). It includes the exact prompts, sample documents, and expected audit entries.

### Try an advisor workflow

1. In Chat, ask “Which of my households hold MSFT?” Then ask “Prepare a portfolio review for Priya Nair.” Open a citation to inspect the holdings or the table behind a total.
2. In Proposals, choose meeting transcript, identify Priya Nair, and enter “Priya confirmed that her mailing address is now 12 Water St.” You can also upload a synthetic `.eml` file. Review the extracted changes and their source.
3. Edit the proposed address if needed and approve it. Inspect the decision in the audit log and ask for Priya’s profile again. Rejecting a proposal leaves her profile as it was. Approved follow-up emails are stored as drafts.
4. Reopen a conversation and ask a follow-up about the preceding review. Recent computed tables stay available across agent restarts for one hour, up to 500 per advisor.

The underlying Plaid, Alpaca and calendar pipeline is optional. For the original personal-finance demo and its synthetic DuckDB warehouse, use `make demo-personal` or `docker compose up --build`. Stop either demo before starting the other on port 8080.

### Test the advisor workflows in Chromium

From the repository root, start the browser test stack on port 8080. The CI override supplies a scripted model, and the separate Compose project gives the tests their own synthetic Postgres book. Stop any other LedgerLens demo using that port first.

```sh
npm ci
npm exec --workspace web -- playwright install --with-deps chromium
docker compose -p ledgerlens-advisor-e2e -f docker-compose.advisor.yml -f docker-compose.ci.yml up --build -d --wait --wait-timeout 300 web
npm run test:e2e --workspace web
docker compose -p ledgerlens-advisor-e2e -f docker-compose.advisor.yml -f docker-compose.ci.yml down --volumes
```

Playwright opens the running demo at `http://127.0.0.1:8080`. Six tests cover cited portfolio reviews and follow-ups, Back/Forward and reload, streamed text and Stop, an approval from chat, transcript and email intake, and mobile keyboard and accessibility checks. The final command removes the browser test book.

## Phase 5 latency

On the 20-stream scripted advisor lookup, Phase 5 showed **no measurable change: differences were within runner variance (baseline round medians 203–325 ms)**. The range refers to time to first token. [Benchmark results and all five rounds](docs/results.md)

## How the advisor workspace runs

The React workspace sends chat turns to a Hono service. The model can call nine advisor tools. Reads use tenant-scoped Postgres transactions. A note or email can generate a pending proposal. Approving a proposal applies the change and writes its audit entry in one transaction. Rejecting it records the decision and leaves the client record unchanged. The browser can reopen the source document afterward.

Model calls have explicit timeout and retry budgets, a priced fallback, and a turn deadline. The Node server drains active streams at shutdown. Pino records a structured summary per turn, the Metrics view reads advisor-scoped Postgres data, and an optional OTLP receiver can collect model and tool spans. [Agent service](agent/README.md) · [Web workspace](web/README.md)

## Evaluation and release limits

The [financial reliability benchmark](docs/financial-reliability.md) includes 45 development cases and 25 frozen held-out cases. The latest 32-case run of the updated agent and evidence-aware judge passed 23 and failed the quality gate. [Current status](docs/roadmap.md)

The live **advisor** suite passed **16/32 (50%)** on its first run and **20/32 (62.5%)** on its one rerun. **Both failed the quality gate.** Prompt-injection cases improved from 3/5 to 5/5. Mean grounding fell from 0.78125 to 0.7578125 against a 0.95 minimum. The rerun also failed a tenant-isolation case when the answer attributed the signed-in advisor’s households to the requested advisor. All 36 returned row IDs belonged to the signed-in advisor. Combined agent and judge spend was US$0.921953 on the first run and US$0.9254198 on the rerun. Each revision was evaluated once, with three case definitions corrected for the rerun and no confidence interval. [Results, costs and case changes](docs/results.md#advisor-evaluation-comparison)

The archived 34-case **personal-finance** evaluation reported 100% tool-choice accuracy, 100% mean recall and a mean judge score of 4.86/5. One low-scoring case has a documented manual adjudication. [Personal-finance report and adjudication](docs/results.md#historical-personal-finance-evaluation) · [Advisor evaluation roadmap](docs/roadmap.md)

## Portfolio deployment

The [public static site](https://diet428vkdg66.cloudfront.net/) serves a single HTML file through CloudFront from a private S3 bucket. The [static hosting guide](infra/static-site/README.md) covers cache updates, verification and costs.

The [live installation](infra/live/README.md) uses Lambda, Cognito, SSM, CloudWatch and Neon Free. A project budget and automatic usage cutoff target less than US$1 per month. The shared login cannot upload documents, read saved conversations or approve changes.

To rehearse the guided deployment offline, set `PG_BIN` to a PostgreSQL 16 installation with pgvector and run `npm run test:portfolio`. This builds the agent and creates and removes a temporary database. Live identity checks, a rollback rehearsal and a fresh evaluation of the free-form agent remain open. [Operator deployment checklist](docs/deploy-checklist.md) · [AWS configuration](infra/aws/README.md)

## Optional personal-finance pipeline

Use `make demo-personal` to start the synthetic personal-finance stack. It models Plaid-style transactions, Alpaca positions and calendar events in DuckDB. The four personal-finance tools support semantic search, guarded SQL, portfolio snapshots and spend summaries. The local advisor demo uses a separate seeded book. [Recorded personal-finance walkthrough](https://github.com/user-attachments/assets/cc8d7947-8761-4341-998c-68d1bab9fa99) · [Airflow ingestion](orchestration/README.md) · [Audit findings](docs/AUDIT.md)

## Development checks

From the repository root, use `npm ci`, `npm run typecheck`, `npm test`, `npm run lint --workspace web` and `npm run build`. The complete agent suite needs a synthetic DuckDB fixture. CI builds it with dbt, runs Postgres/pgvector integration tests, checks Airflow imports and Terraform, and runs container smoke and Chromium tests. The 20-stream comparison is a separate manual workflow. [CI configuration](.github/workflows/ci.yml) · [Manual benchmark](.github/workflows/stream-benchmark.yml)
