# LedgerLens reviewer guide

LedgerLens is an advisor copilot built with React, TypeScript, Postgres, and a tool-using Claude agent. Answers cite the records they used. Proposed CRM updates, drafts, and tasks wait for an advisor decision, which the app records in an append-only audit log.

| Area | Evidence |
|---|---|
| Advisor workflows | [Structured tools](../agent/src/tools/advisor-tools.ts), [proposals and audit](../agent/src/advisor/proposals.ts), [document ingestion](../agent/src/advisor/ingest.ts) |
| Reliability and isolation | [Streaming loop](../agent/src/agent-loop.ts), [Postgres migration and policies](../agent/src/db/migrations/001_advisor_schema.sql), [citation checks](../agent/src/lib/citations.ts) |
| Evaluation | [Advisor suite and scoring](../agent/evals/README.md), [historical personal-finance report](../agent/evals/reports/2026-08-26T01-34-34-845Z.md), [audit](AUDIT.md) |
| Observability | [Tenant-scoped metrics](../agent/src/db/agent-turns.ts), [OTLP export](../agent/src/lib/telemetry.ts), [AWS deployment design](../infra/aws/README.md) |

## Five-minute walkthrough

1. Ask which clients hold MSFT. Open a citation and inspect the underlying record.
2. Prepare a portfolio review for Priya Nair. Compare the holdings across her two custodians with the suggested review points.
3. Upload a short transcript and approve a proposed task. Show its entry in the audit log.
4. Reload the saved conversation, then open Metrics to see the turn's cost, latency, and time-to-first-token aggregates.
5. Open Evals and discuss one observed failure. The historical report retains a judge false negative alongside a manual adjudication.

The historical 34-case results describe the personal-finance suite. The advisor suite uses synthetic Postgres data and includes separate grounding and safety checks. The evaluation protocol documents the scoring denominators, model usage estimates, and gates.

Follow the [local quickstart](../README.md#run-advisor-mode-locally) to run the advisor demo. The [CI workflow](../.github/workflows/ci.yml) exercises the seeded workflows with a fake model.
