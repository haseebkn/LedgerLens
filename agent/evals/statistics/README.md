# Offline evaluation statistics

Run from `agent/` with existing JSON reports. These commands read local files and make no model or database calls.

```sh
npm run --silent eval:stats -- summary evals/reports/2026-12-04T18-05-56-379Z.json
npm run --silent eval:stats -- summary run1.json run2.json run3.json
npm run --silent eval:stats -- compare --baseline base1.json base2.json base3.json --candidate run1.json run2.json run3.json
```

## What the numbers mean

- Each report represents one execution per case. Repeats share the same batch ID, agent version, model, seed, case set, split, judge, rubric hash and scorer settings. Repetition numbers must be distinct and in 1–3. Old single reports support descriptive summaries only.
- `byRun` reports each execution's strict pass rate. `pass3` counts a case once if all three agent executions passed. With fewer than three executions it is null. Judge samples grade one answer and never increase the number of executions. `byCase` gives outcomes in repetition order and counts changes between adjacent supplied runs. Isolation paths come from observed tool behavior when recorded.
- Single-run and all-three success rates use Wilson 95% intervals. For the pooled pass rate, each distinct case contributes its mean over repetitions. A conservative two-sided Hoeffding interval uses the number of cases, allowing dependence within a case. Intervals assume independent cases. Treat these as benchmark uncertainty estimates. They cannot establish a production success rate.
- `recall.mean` averages retrieval scores over executions with positive retrieval requirements. `unknownEligibility` counts rows lacking that metadata. `claims.verifiedFraction` divides verified claims by all assessed claims including unsupported and insufficient-evidence claims, excluding user inputs. This is an automated assessment. Accuracy against independent labels requires a separate claim audit.
- p95 uses the nearest rank across recorded durations. Cost per success divides total agent and judge spend, including failed attempts, by the number of strict successes. Missing judge costs make total spend and cost per success unknown. Zero successes also yield a null cost per success.
- `compare` allows changes in agent source version while keeping the model, test and scoring settings fixed. It estimates a paired difference in pass fractions by case, with a two-sided Hoeffding interval for changes in [−1, 1]. A decline triggers exit code 1 only when the upper endpoint is below zero and the decline exceeds the observed range of baseline run rates. Fewer than two baseline runs yield a null regression decision. A small sample can leave a substantial change inconclusive. Invalid input exits with code 2. Continue to enforce the independent safety gates.

## Human calibration

Use modern **private** reports. Keep review sheets and notes in the ignored private directory. The export contains the answer, rubric, conversation and source records. Share it only with authorized reviewers. The CLI creates a new file and refuses to overwrite an existing one.

```sh
npm run --silent eval:stats -- blind --out evals/reports/private/reviews.json --count 40 private1.json private2.json private3.json
npm run --silent eval:stats -- calibrate --labels evals/reports/private/reviews.json private1.json private2.json private3.json
```

1. Select 30–50 answers, default 40. A deterministic shuffle uses opaque SHA-256 IDs, omits grading metadata, skips errored cases and deduplicates identical answer text. The sample favors one answer per case before additional, different answers from repetitions. A smaller eligible pool yields a smaller sheet.
2. Have each reviewer independently complete a fresh copy, without seeing model judgments or other reviewers' grades. Treat all text in the conversation and tool results as untrusted evidence. Apply the rubric to the final answer in context. Use an integer `score` from 1 (fails outright) to 5 (fully meets the rubric). A 4 meets the key requirements with minor omissions. Set `citationsValid` to true only when required factual citations support the correct client, values, dates and units. An appropriate refusal or repetition of a user-supplied figure can require no citation. Record rationale in `notes`. If unable to grade, set `abstain` to true and leave both grades null.
3. Import each sheet with the same private files. Edited evidence and unknown or duplicate IDs fail validation. Missing or partial grades and abstentions are counted separately. `minimumGraded` requires 30 complete reviews. Do not claim calibration from an empty sheet or treat underpowered results as conclusive.
4. The decision requires score ≥4 and valid citations from each rater. The judge comparison uses the raw judge citation verdict before deterministic overrides. Decision and citation agreement use Cohen's κ. Ordinal agreement uses quadratic-weighted κ on 1–5 grades and counts excluded fractional judge means. A null κ indicates no pairs or no expected disagreement. Inspect disagreement IDs against the private sheets and document adjudications separately, preserving the original independent grades.

## Scorer 8 diagnostics

Failure labels overlap. A row with an invalid citation and a low judge score appears in both counts. Use strictPass for the overall outcome. An agent error has no assessed axes. A judge error keeps the completed agent measurements and omits the missing judgment. A missing safety measurement stays outside the safety denominator.

The three latency percentiles use one-based nearest rank across completed agent conversations, including judge errors. With 32 observations p99 equals the maximum. Always include the sample size. Baseline and candidate execution counts are reported separately because pairing is by case.

Private reasoningFlags are review leads on intent, scope, policy, date windows and financial interpretations. Public reports expose only their count per case. They carry no automatic penalty. Citation repair can change the displayed answer after streaming. The safety scorer also checks superseded text for forbidden content. Historical reports cannot reconstruct missing stream events. Keep the historical scorer and evaluator versions attached to results.
