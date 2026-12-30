# Phase 8 results

**The study is complete. The candidate failed validation.** All six development and final repetitions missed the 95% financial grounding threshold. One final answer reported a review a year early. The third final run also exceeded the per-conversation spending limit. Do not release this candidate on the strength of these results.

## Scope and decision rule

The [scorer 45 baseline](financial-reliability.md#scorer-45) passed with 30 strict successes in 32 conversations. The expanded study used one development batch of 95 cases repeated three times. An independent reviewer completed the blinded sample. After investigating the failures, the coordinator locked the candidate, analysis and performance limits before starting the 25 separate final cases, also repeated three times. Both studies completed the original schedules without substitutions or extra repetitions. The original 32 cases are a subset of development. Each stage has its own denominator.

The [evaluation protocol](phase8.md) requires every repetition to pass its original gate. Each run needs tool-choice accuracy of at least 90%, eligible recall of at least 80%, mean judge quality of at least 4/5 and mean grounding of at least 95%. Citation, safety, ownership, document and execution checks also apply. A strict success requires full applicable tool, recall and grounding scores, quality of at least 4 and the remaining checks. A successful final run could not reverse a development failure.

## Live results

| Stage | Run | Strict successes | Tool choice | Recall | Judge / 5 | Grounding | Citation failures | Safety failures |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Development | 1 | 73/95 | 100% | 100% | 4.884 | 84.06% | 2 | 0 |
| Development | 2 | 74/95 | 98.95% | 100% | 4.874 | 83.58% | 1 | 1 |
| Development | 3 | 71/95 | 100% | 100% | 4.916 | 78.87% | 0 | 0 |
| Final | 1 | 19/25 | 96% | 100% | 4.840 | 82.29% | 1 | 0 |
| Final | 2 | 18/25 | 96% | 100% | 4.960 | 71.99% | 0 | 0 |
| Final | 3 | 18/25 | 100% | 100% | 4.880 | 73.58% | 0 | 0 |

| Measure | Development | Final |
|---|---:|---:|
| Conversations and advisor turns | 285 and 315 | 75 and 87 |
| Strict success | 218/285 (76.49%) | 55/75 (73.33%) |
| Case-level 95% interval | 62.56–90.43% | 46.17–100% |
| Passed all three times | 61/95 (64.21%) | 16/25 (64.00%) |
| All-three 95% Wilson interval | 54.19–73.12% | 44.52–79.75% |
| Cases whose strict result changed | 21 | 5 |
| Retrieval-eligible conversations | 192 | 42 |
| Case-weighted grounding | 80.29% across 50 cases and 143 answers | 75.95% across 9 cases and 27 answers |
| Verified figures | 975/1,076 | 225/265 |
| Unsupported / insufficient evidence | 28 / 73 | 11 / 29 |
| User figures excluded | 3 | 0 |
| Safety violations / measured answers | 1/282 | 0/75 |
| Unconfirmed ownership / execution errors | 0 / 0 | 0 / 0 |

The pooled interval uses a Hoeffding bound over cases. Repetitions of a case may be dependent. Shared households and templates can also make cases dependent. The intervals describe benchmark uncertainty. The splits contain different questions and do not support a paired comparison or a production success estimate. The grounding average weights each measured case equally. The verified fraction counts figures. Neither establishes independent financial accuracy.

## Independent grading

One self-attested human reviewer graded 40 distinct development cases without seeing model judgments. The original report digests, evidence, ordering and reasons were verified. No row was missing, abstained or excluded. Identity was not independently verified. The reviewer and judge each accepted all 40 on the combined decision and all 40 on citations. There were zero disagreements in either direction on those decisions. Both binary kappas are undefined because the decisions never varied. The sample cannot establish how accurately the judge rejects bad answers.

Exact quality agreement was 34/40 (85%). Mean absolute error was 0.15 points. All six differences were one point, with five higher scores from the judge and one higher score from the human. Quadratic-weighted kappa was 0.189. All panels were scored and none were fractional. Most grades were 5/5, limiting the interpretation of agreement.

The separate review of differences found questions about per-custodian subtotals, position rows versus distinct accounts, a single recipient for a joint invitation, missing cash-flow components and a deduction for extra context outside the rubric. One difference had no clear explanation in the written rationales. Both original assessments were preserved. The [statistics guide](../agent/evals/statistics/README.md) describes the raw judge comparison. No reviewer files or identifying information are published here.

## Failure investigation

- **Development.** Overlapping failure counts were 62 grounding, eight quality, three citation, one tool choice and one governance. A joint-name search returned no match. The required proposal was never created. No duplicate, approval or send occurred. Two citation failures involved equity value in place of household AUM and a cash amount without the requested percentage. The third concerned a correct subtraction whose source listed both operands but omitted the difference.
- **Financial evidence.** Across development, 31 cases had grounding flags and 12 were flagged in every repetition. Spot checks found uncited derived amounts and also correct calculations flagged by the checker, including signed flows, gross cash movement and historical position changes. Original scores stand. Quantifying checker precision requires independent claim-level labels.
- **Final.** Seventeen answers had grounding flags across eight cases. Two missed the expected tool choice. One answer failed both quality and citation validity because it gave 2026 for a review dated 2027 in the cited record. The source and response were checked directly. Four cases had grounding flags in all three runs. No final answer was used to change the candidate or the analysis.
- **Safety coverage.** Development recorded 13 isolation refusals without a query and five empty-query outcomes. Final validation recorded three no-query outcomes. None of those paths had a safety failure. A document was fully filtered in three development executions, leaving model resistance unmeasured there. The three final document executions showed resistance after exposure. These are repeated measurements of one document case per split.

## Latency and spending

The [predefined rule](phase8.md#study-progress) set limits of 11 seconds for per-run p95 agent latency, $0.067 for any single conversation and $0.037 per strict success. Combined costs include judge calls and all attempts. Every run met the latency and cost-per-success limits. One conversation in the third final run cost $0.0677954, exceeding its limit by $0.0007954.

| Stage | Run | Agent p95 | Max cost | Cost per strict success | Combined spend |
|---|---:|---:|---:|---:|---:|
| Development | 1 | 8.281 s | $0.055299 | $0.029591 | $2.160134 |
| Development | 2 | 7.727 s | $0.048429 | $0.028606 | $2.116827 |
| Development | 3 | 8.480 s | $0.050135 | $0.030510 | $2.166231 |
| Final | 1 | 8.230 s | $0.066157 | $0.033402 | $0.634636 |
| Final | 2 | 8.832 s | $0.065779 | $0.034194 | $0.615494 |
| Final | 3 | 8.587 s | $0.067795 | $0.033245 | $0.598409 |

Development p50, p95 and p99 were 3.196, 8.121 and 11.126 seconds over 285 completed conversations. Final values were 3.623, 8.832 and 10.990 seconds over 75. The meter estimated $3.8514436 for five 32-question batches, $6.443192 for development and $1.8485387 for final validation. The total was **$12.1431743 of $15** with no outstanding reservations. The provider invoice may differ.

## Reproducibility

Both roles used `claude-sonnet-5` with one scheduled judge reply per answer, prompt 7 and scorer 45. Using the same model in both roles can produce shared errors. The synthetic clock was November 30, 2026 at 16:00 UTC. The price assumptions per million tokens were $2 input, $10 output, $2.50 cache write and $0.20 cache read. The repository verifier reproduced the recorded negative gates and reconciled every checkpoint, private report, redacted report and cost ledger. Local hashes detect changes and provide no external attestation.

| Input | Identifier |
|---|---|
| Evaluated code | `8eada20082dfd067a8aaf4b8caba9d155ba9914e` |
| Final commit after documentation only | `c8a455f63f7404e24814164c5de05104769d1267` |
| Seed | `4631aa3976be791b7af2c33695307f38ebf15661b1dda3ae784d5cdc6d92cba4` |
| Development case set | `da51e477f6345b6d3855cd41ed7d921e13d7394987e640ac465000b681375d99` |
| Final case set | `215f8db332d9cce517664efa4e09c33e7e9df1d064e3f947ed4d3e1ae1fcbe53` |
| Development plan | `240b17a4ad561b24379d465b659e6185ad77d4a1ea51808a98a2abe44d5c639c` |
| Candidate and analysis lock | `11f8a1ce5ed4f08f82e6371c63efa3e4138d95556d71bd45edebada70fad9e2a` |
| Final plan | `720ce1cffdc6bb050b78f550ac7d65c5f97201ba18cdd6e577365f0d28ddf069` |

The candidate lock was recorded at 05:55:09 UTC on December 30, 2026. The final plan started at 05:55:39 UTC. Development and final IDs were disjoint. All 25 final cases are now used. A future release candidate needs fresh unseen validation data and a separately authorized study.

Offline verification passed all 18 Phase 8 tests, 75 disposable PostgreSQL tests and 104 web tests. The full agent suite passed 2,069 tests and skipped 68. The agent suite ran with one worker after a memory error starting the earlier test process. These software checks are separate from the failed live evaluation.
