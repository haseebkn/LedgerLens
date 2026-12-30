# Advisor evaluation roadmap

**[Phase 8 is complete. The candidate failed validation.](phase8-results.md)** The [scorer 45 baseline](financial-reliability.md#scorer-45) passed. The larger study recorded 218 strict successes in 285 development conversations and 55 in 75 final conversations. None of the six repetitions met the grounding minimum. Keep deployment on hold.

The first two live full runs passed 16/32 and 20/32 under early scorers. Both failed their gates. Each of the three subsequent four-case tenant checks scored 5/5 from the judge and failed the scorer-v4 gate. The two corrections in #42 were verified offline. [Historical results](results.md#advisor-evaluation-comparison) · [Targeted tenant checks](results.md#targeted-tenant-isolation-checks)

## Financial reliability and evaluation

| Phase | Implemented | Evidence still needed |
|---|---|---|
| 4A.1 · Audit | Historical replay and independent AI review are maintained privately. | Complete independent human adjudication of ambiguous claims and source attribution. |
| 4A.2 · Financial claims | The application and evaluator share one verifier for money, counts, percentages and percentage points. Private reports retain each decision, source and method. Both the proportional score and historical warning penalty are available. | Check the new citation instructions against fresh answers. Recheck precision and misses outside the archive used to develop the verifier. |
| 4A.3 · Judge | A blinded human review of 40 distinct answers found six one-point quality differences. The raw judge and reviewer accepted all 40. | Assess rejection accuracy separately. The sample contained no negative decisions. |
| 4A.4 · Baseline | A budgeted runner pins the original 32 cases, synthetic fixture, clock and model settings. It saves private evidence and publishes only metrics in the new workflow. | Check whether the 32-case gate passes consistently. The two scorer 35 runs disagreed. Each further run needs explicit spend approval. |
| 4B · Measurement | Three repetitions each on 95 development and 25 final cases, independent grading, review of disagreements, locked performance limits and verified results. | Address the recorded failures. Future validation requires fresh unseen cases. |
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

## Phase 9 production hardening

**Complete for the guided portfolio on 2026-12-30.** The live installation uses the shared distribution and a project-specific budget.

The [live guided app](https://diet428vkdg66.cloudfront.net/live/) and the [saved demo](https://diet428vkdg66.cloudfront.net/) share a CloudFront Free distribution. The live app reads synthetic records from Neon through a signed Lambda origin. The saved HTML runs offline with `npm run build:portfolio`. See the [current deployment and recovery guide](../infra/live/README.md) for the project budget, cutoff and release procedure. The Terraform profile below remains a separate option.

The [guided portfolio](portfolio-deployment.md) targets less than US$1 in monthly AWS charges. The default Terraform profile checks the AWS Free account plan and starts closed. It uses an external Neon Free database with migration 015, a restricted SQL login, Cognito, SSM and a Lambda outside a customer VPC. Two predefined questions use the advisor queries without an AI provider. The full private advisor application retains chat, extraction and shared usage limits. Local tests exercise the guided workflow, independent pools, concurrent admissions, retries, incomplete turns, tenant isolation and an upgrade with existing data.

The release workflow checks the AWS account, reported monthly spending, alarm configuration and deployment limits before uploading. It stages versioned web assets and restores both the Lambda alias and frontend on failure. Offline rehearsals cover interrupted releases, recovery on a clean runner and two locally signed advisor identities with separate PostgreSQL results. The guided login has direct grants with no private role membership. A read-only operator check verifies mappings and book isolation before opening traffic. The release smoke test exercises both questions and reconciles the review total with its citation.

Hosted verification covered both guided questions and citations in Chrome, denial of anonymous chat, disjoint results for two Cognito identities, blocked cross-advisor access, denial of unsigned Lambda access, automatic API shutdown and restoration of the previous alias and frontend.

The confirmed SNS email subscription matched the recipient of all three budget notifications. A controlled CloudWatch outage alarm test produced one published message, one delivery and zero failures. The alarm returned to OK automatically. Both demos and the API health endpoint returned HTTP 200. Keep the free-form agent private while the [Phase 8 validation failures](phase8-results.md) remain unresolved.

## Later work

The baseline and human calibration are available. A future reviewer study should use the same fixed answers and known errors across reviewers. Preserve real failures separately from planted errors. Define hypotheses, power and paired analysis before running the study. Keep hosted observability, evaluation history UI, AWS rollout and the public demonstration separate from this measurement work.
