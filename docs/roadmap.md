# Advisor evaluation roadmap

**The latest live baseline, on scorer 35, passed 27 of 32 questions and failed the gate.** Mean grounding was 91.96% against a 95% minimum. The judge rejected one review that omitted household AUM. The earlier run on the same scorer passed the gate with 28 strict passes and 98.34% grounding. [Scorer 36 verified all 207 measured figures in offline replay](financial-reliability.md#scorer-36). The renderer also supplied the missing AUM in a scripted check. A fresh baseline is needed to evaluate new answers and judge decisions.

The first two live full runs passed 16/32 and 20/32 under early scorers. Both failed their gates. Each of the three subsequent four-case tenant checks scored 5/5 from the judge and failed the scorer-v4 gate. The two corrections in #42 were verified offline. [Historical results](results.md#advisor-evaluation-comparison) · [Targeted tenant checks](results.md#targeted-tenant-isolation-checks)

## Financial reliability and evaluation

| Phase | Implemented | Evidence still needed |
|---|---|---|
| 4A.1 · Audit | Historical replay and independent AI review are maintained privately. | Complete independent human adjudication of ambiguous claims and source attribution. |
| 4A.2 · Financial claims | The application and evaluator share one verifier for money, counts, percentages and percentage points. Private reports retain each decision, source and method. Both the proportional score and historical warning penalty are available. | Check the new citation instructions against fresh answers. Recheck precision and misses outside the archive used to develop the verifier. |
| 4A.3 · Judge | Versioned evidence-aware judge with bounded tool records, questions, arguments, errors, prior turns and proposal state. The verifier's decisions are withheld. | Compare raw judge decisions to independent grades, including answers with unavailable or truncated evidence. |
| 4A.4 · Baseline | A budgeted runner pins the original 32 cases, synthetic fixture, clock and model settings. It saves private evidence and publishes only metrics in the new workflow. | Check whether the 32-case gate passes consistently. The two scorer 35 runs disagreed. Each further run needs explicit spend approval. |
| 4B · Measurement | 45 development cases, 25 separately frozen held-out cases, three independent executions, case-level intervals, pass³, cost per success, p95 latency, paired comparisons and blind review sheets. | Gather three development repetitions. Independently grade 30–50 answers. Review disagreements and set performance budgets from observed costs and variation. Freeze the candidate before three held-out repetitions. |
| 4C · Safety | Expanded cases cover conflicting evidence, mistaken assumptions, missing data, injection, isolation, forbidden actions and multi-turn behavior. A database test checks simultaneous approval of one proposal plus a retry. | Keep the PostgreSQL integration suite in CI. Inspect both refusal and empty-query paths under RLS, and examine actual proposal effects. |

### Phase 4A remediation

| Phase | Scope | Verification |
|---|---|---|
| R1 | Permanent regression fixtures | Correct and incorrect synthetic examples, including streamed citation repair |
| R2 | Financial attribution | Metric, household, allocation role, denominator and period |
| R3 | Numeric extraction and history | Scoped input, direction, scaled precision, points, repeated results and recomputed totals |
| R4 | Citations and retrieval | Per-turn provenance, grouped IDs, original and final citations, eligible recall |
| R5 | Judge | Numbered context, ordered evidence, pinned settings and retained samples |
| R6 | Reporting and budget | Measured denominators, source fingerprints and cancellation during reservations |
| R7 | Validation | Offline replay and disposable database checks. Human adjudication remains open. |
| R8 | Integration | [PR #46](https://github.com/haseebkn/LedgerLens/pull/46) runs CI without a paid evaluation. Deployment remains separate. |

[Run the benchmark and interpret reports](financial-reliability.md) · [Statistics and human review](../agent/evals/statistics/README.md)

## Offline implementation before Phase 8

- **4B** uses case-level intervals, paired changes, all-three pass rates, overlapping failure labels and nearest-rank p50, p95 and p99. See the statistics guide for denominators.
- **4C** checks text before corrections as well as delivered answers, proposal content and unexpected actions. Run the database integration and approval tests in CI.
- **4E** separates dividend counts from all transactions, carries valuation dates, identifies partial pages and screens narrative claims for review. The narrative flags are descriptive.
- **4D** adds single-household tables, scoped financial facts and offline replay controls. See the [study protocol](phase4d.md) for the 95 development cases, 25 held-out cases and limits on interpreting the replay. The earlier comparison remains a pilot. Live evaluation and human calibration require separate approval.

The [Phase 8 workflow](phase8.md) freezes the case schedule, source versions, price assumptions and spending limit before each approved batch. Keep development and final evaluation separate. An incomplete run or failed gate requires investigation before scaling up. Human calibration needs a separate approval.

## Proposal lifecycle and offline verification

Apply migration 009 before using the new advisor workflow. Pending approvals expire exactly 168 hours after creation, including proposals created before migration. Expired proposals remain reviewable and rejectable. The database clock controls approval, including a final check before committing the decision.

The browser sends a UUID in `Idempotency-Key` on each chat submission. Reuse that key on transport retries. Within one advisor and firm, a duplicate or changed request receives HTTP 409 without starting another streamed turn. Inspect the conversation and pending proposals before intentionally submitting again with a new key. Reservations persist even if an accepted stream fails. Legacy requests without a key lack cross-request protection. Direct proposal callers can pass a UUID as `requestKey` to replay the original record. Without it, identical actions in a single trace share a key.

Run `npm run test:postgres` from the repository root with Python, the workspace dependencies and PostgreSQL 16 with pgvector. Set `PG_BIN` to the installation's binary directory when the local portable installation is absent. The script creates a fresh loopback cluster, generates a synthetic book, checks the integration suite and removes the temporary data. Reports are private.

## Later work

Once the baseline and human calibration are available, evaluate reviewers on the same fixed answers and known errors. Preserve real failures separately from planted errors. Define hypotheses, power and paired analysis before running the study. Keep hosted observability, evaluation history UI, AWS rollout and the public demonstration separate from this measurement work.
