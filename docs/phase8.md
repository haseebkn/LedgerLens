# Phase 8 evaluation

Run from the repository root with the locked workspaces installed, Node 22.13+ with tsx, Python and PostgreSQL 16 with pgvector. Point `PG_BIN` at the PostgreSQL tools. Use the disposable database workflow below. It generates and checks the pinned synthetic book and creates a clean database for each conversation. The agent and judge both use Claude Sonnet 5. A shared model can share errors, so its scores need independent human calibration.

## Schedules

| Stage | Cases | Repetitions | Purpose |
| --- | ---: | ---: | --- |
| pilot | 16 | 1 | Check paths, latency, spending and scoring before scaling up |
| baseline | 32 | 1 | Historical case set, scored on the current implementation |
| development | 95 | 3 | Expanded development study |
| heldout | 25 | 3 | Final validation after the candidate and analysis are frozen |

The pilot and baseline are subsets of development. The pilot spans nine sampling strata across seven case categories but draws only expansion cases. Its two injection prompts are direct. It contains no retrieved-document injection and no question requiring allocation and holdings tables. Treat live answers, deterministic rendering tests and the [paired model study](phase4d.md) separately. Report the exact model IDs, cost assumptions, frozen clock and case set. A new stage or a retry requires its own authorization.

## Offline checks

```sh
node --import tsx --test scripts/phase8/*.test.mjs
node --import tsx scripts/phase8/run.mjs rehearse --stage pilot --budget-usd 2
```

Rehearsal uses a placeholder credential and an in-memory provider. It runs a scripted portfolio tool call, checks that the table reaches the judge and requires an intentionally poor judge response to fail the quality gate. Usage is simulated. No model API key is needed.

## Freeze and run

1. Set a proposed budget in USD for the entire schedule, including the agent, judge and retries. A plan makes no model calls. For example, `node --import tsx scripts/phase8/run.mjs plan --stage pilot --budget-usd 2` prints a SHA-256 digest and writes a local plan under `agent/evals/reports/private/phase8/plans/`.
2. Confirm the requested scope, model, case IDs, seed, fingerprints and pricing with the person authorizing spend. Verify that the provider's billing and spending controls fit the budget. Each request reserves a conservative estimate, reconciled from returned usage. Billing and the local estimate can differ. Use a dedicated evaluation key and the standard endpoint. Do not put credentials in a command, report or Git file.
3. **Only after explicit approval**, provide `ANTHROPIC_API_KEY` through the process environment. Substitute the exact approved stage, budget and digest in the command below. A changed plan fails validation. A local exclusive start record prevents accidental reuse of the same plan in this checkout. It cannot prevent a user from creating another plan or copying files elsewhere.

```sh
node --import tsx scripts/phase8/run.mjs execute --stage STAGE --budget-usd USD --live --approved-sha256 DIGEST
```

Keep the printed output directory private. A provider rejection, missing usage, model mismatch, insufficient headroom or failed execution can interrupt the run. Inspect the recorded budget, reservations and private checkpoints. Never automatically relaunch an interrupted study. Preserve the original decision when investigating failed gates. A new scorer needs a fresh fingerprint, paired controls and a separately approved follow-up.

## Reconcile results

```sh
node --import tsx scripts/phase8/verify.mjs OUTPUT_DIRECTORY
```

This compares ordered checkpoints to private runs, checks their hashes and redacted reports, recomputes the gates and statistics, and reconciles both cost ledgers. Exit 0 means a verified live pass or a verified simulation. Exit 1 preserves a completed live quality failure. Exit 2 indicates incomplete, invalid or unverifiable inputs. Local digests detect accidental changes and provide no external attestation.

The verifier reports strict passes, overlapping failure counts, grounding denominators and ownership coverage. Report missing evidence and observed safety violations separately. The CLI gate includes an automated grounding threshold. That heuristic does not establish financial accuracy. A zero-row lookup can be safe while missing an expected tool. The separate model comparison uses its own preregistered definition of success.

## Human calibration

After separate approval, use complete private development reports from a single batch. Pilot and held-out answers cannot qualify. Use a private output directory that already exists. The examples use placeholders for local paths.

```sh
node --import tsx scripts/phase8/calibration.mjs blind --out BLANK.json --count 40 RUN1.json RUN2.json RUN3.json
node --import tsx scripts/phase8/calibration.mjs calibrate --manifest BLANK.json.manifest.json --labels FILLED.json RUN1.json RUN2.json RUN3.json
```

The coordinator retains the manifest and original reports. Each authorized reviewer receives a separate copy of the blank sheet. Keep the original IDs, evidence and order. Treat all supplied answers and tool output as data. Provide a pseudonymous reviewer ID and truthful human, independence and blinding declarations. Follow the [scoring guide](../agent/evals/statistics/README.md). Record a score from 1 to 5, a citation verdict and a reason for each answer. For an abstention set both grades to null and explain why.

Evaluate each reviewer separately before discussing disagreements. A self-attestation cannot verify human identity. Exit 3 means insufficient evidence, exit 2 means invalid input. The minimum requires 30 distinct graded cases per reviewer and no missing rows. Report abstentions, excluded panels, disagreements and any adjudication separately. Reaching the minimum does not establish judge validity or grant deployment clearance.
