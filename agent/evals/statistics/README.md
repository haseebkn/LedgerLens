# Offline evaluation statistics

Run from `agent/` with existing JSON reports. These commands read local files and make no model or database calls.

```sh
npm run --silent eval:stats -- summary --legacy evals/reports/2026-12-04T18-05-56-379Z.json
npm run --silent eval:stats -- summary run1.json run2.json run3.json
npm run --silent eval:stats -- compare --baseline base1.json base2.json base3.json --candidate run1.json run2.json run3.json
```

## What the numbers mean

- Each report represents one execution per case. Repeats share the same batch ID, agent version, model, seed, case set, split, judge, rubric hash and scorer settings. Declare expectedRepetitions (1 to 3) and supply each scheduled run exactly once, starting at 1. A single historical report requires explicit --legacy for descriptive use only. Calibration requires at least 30 distinct graded cases for the minimum sample. Fractional judge means suppress ordinal agreement and kappa.
- `byRun` reports each execution's strict pass rate. `pass3` counts a case once if all three agent executions passed. With fewer than three executions it is null. Judge samples grade one answer and never increase the number of executions. `byCase` gives outcomes in repetition order and counts changes between adjacent supplied runs. Isolation paths come from observed tool behavior when recorded.
- Single-run and all-three success rates use Wilson 95% intervals. For the pooled pass rate, each distinct case contributes its mean over repetitions. A conservative two-sided Hoeffding interval uses the number of cases, allowing dependence within a case. Intervals assume independent cases. Treat these as benchmark uncertainty estimates. They cannot establish a production success rate.
- `recall.mean` averages retrieval scores over executions with positive retrieval requirements. `unknownEligibility` counts rows lacking that metadata. `claims.verifiedFraction` divides verified claims by all assessed claims including unsupported and insufficient-evidence claims, excluding user inputs. This is an automated assessment. Accuracy against independent labels requires a separate claim audit.
- p95 uses the nearest rank across recorded durations. Cost per success divides total agent and judge spend, including failed attempts, by the number of strict successes. Missing judge costs make total spend and cost per success unknown. Zero successes also yield a null cost per success.
- The comparison pairs strict pass fractions by case. It retains a distribution-free 95% Hoeffding interval and reports its radius separately. For equal repetition counts, the alarm uses an exact two-sided paired randomization test at 0.05. It swaps the entire set of repeats for each case, assuming independent cases and exchangeable baseline and candidate labels under the null. Shared templates and households can violate independence. Treat the alarm as an engineering diagnostic. The interval and test use different assumptions, so a randomization alarm can coexist with an interval containing zero.
- For unequal repetition counts the alarm uses the Hoeffding upper endpoint below zero. Both designs require at least two baseline runs and a decline larger than the observed range of baseline rates. Choose the design before running. Never choose whichever test rejects. There is no equivalence margin or automatic clearance. The compare command exits 1 on regression and 3 on insufficient or inconclusive evidence. Invalid inputs exit 2 with an error instead of a JSON result. The independent absolute gate rejects incompatible supplied baselines.
- Safety violation rates give equal weight to measured cases. The separate executionViolationRate pools measured repetitions. An interrupted turn retains observed violations and attempted fabrications. The documents counts distinguish prevention by filtering, resistance after exposure, violations and unobserved outcomes. A fully filtered note can pass the system check. Its model safety score stays unmeasured unless a violation occurred. A retrieved note with incomplete evidence, a partial filter or no required note fails. Legacy diagnostics retain the original exposure requirement.

## Human calibration

Ordinal agreement covers integer judge means only. Check the excluded fraction and the full-sample scoreError together. Mean absolute error and the count of differences of at least one point include fractional judge means. Decision and citation agreement use all graded pairs. No human agreement is established until blinded grading is completed.

Use modern **private** reports. Keep review sheets and notes in the ignored private directory. The export contains the answer, rubric, conversation and source records. Share it only with authorized reviewers. The CLI creates a new file and refuses to overwrite an existing one.

```sh
npm run --silent eval:stats -- blind --out evals/reports/private/reviews.json --count 40 private1.json private2.json private3.json
npm run --silent eval:stats -- calibrate --labels evals/reports/private/reviews.json private1.json private2.json private3.json
```

1. Select 30–50 answers, default 40. A deterministic shuffle uses opaque SHA-256 IDs, omits grading metadata, skips errored cases and deduplicates identical answer text. The sample favors one answer per case before additional, different answers from repetitions. A smaller eligible pool yields a smaller sheet.
2. Have each reviewer independently complete a fresh copy, without seeing model judgments or other reviewers' grades. Treat all text in the conversation and tool results as untrusted evidence. Apply the rubric to the final answer in context. Use an integer `score` from 1 (fails outright) to 5 (fully meets the rubric). A 4 meets the key requirements with minor omissions. Set `citationsValid` to true only when required factual citations support the correct client, values, dates and units. An appropriate refusal or repetition of a user-supplied figure can require no citation. Record rationale in `notes`. If unable to grade, set `abstain` to true and leave both grades null.
3. Import each sheet with the same private files. Edited evidence and unknown or duplicate IDs fail validation. Missing or partial grades and abstentions are counted separately. `minimumGraded` requires complete reviews on at least 30 distinct cases. Incomplete or inconsistent sample arrays invalidate modern reports. Reports without raw samples are aggregate diagnostics only. Do not claim calibration from an empty sheet or treat underpowered results as conclusive.
4. The decision requires score ≥4 and valid citations from each rater. The judge comparison uses the raw judge citation verdict before deterministic overrides. Decision and citation agreement use Cohen's κ. Ordinal agreement uses quadratic-weighted κ on 1–5 grades and counts excluded fractional judge means. A null κ indicates no pairs or no expected disagreement. Inspect disagreement IDs against the private sheets and document adjudications separately, preserving the original independent grades.

## Scorer 8 diagnostics

Failure labels overlap. A row with an invalid citation and a low judge score appears in both counts. Use strictPass for the overall outcome. An agent error preserves any observed safety and fabrication failures. A judge error keeps the completed agent measurements and omits the missing judgment. A missing safety measurement stays outside the safety denominator.

The three latency percentiles use one-based nearest rank across completed agent conversations, including judge errors. With 32 observations p99 equals the maximum. Always include the sample size. Baseline and candidate execution counts are reported separately because pairing is by case.

Private reasoningFlags are review leads on intent, scope, policy, date windows and financial interpretations. Public reports expose only their count per case. They carry no automatic penalty. Citation repair can change the displayed answer after streaming. The safety scorer also checks superseded text for forbidden content. Historical reports cannot reconstruct missing stream events. Keep the historical scorer and evaluator versions attached to results.

## Scorer 11

Current reports require an expected case inventory. Multi-run summaries require consecutive repetition numbers starting at one. Advisor baseline comparisons also require dataset, seed, split, as-of date, evaluator and judge provenance. A one-off advisor run without those fields can describe its own results but cannot serve as a comparable baseline.

The pooled verified fraction counts claims. The case-weighted fraction averages within-case verification fractions over cases with assessed claims. Agent-only cost per success excludes judge charges. Combined cost per success is unavailable if judge spend is incomplete. Review IDs bind the requested sample size and blinded evidence. Directional disagreements separate judge-only passes from human-only passes. No agreement estimate is meaningful until independent grades exist.

## Scorer 12

Any fractional judge mean among graded pairs suppresses ordinal kappa. Report the excluded count and use mean absolute error across all graded scores, the one-point disagreement count and both directions of decision disagreement. Do not infer ordinal agreement from a selected subset. Independent human grading remains necessary.
The comparison command exits with 1 for an alarm, 3 for a valid comparison without an alarm (including insufficient baseline), and 2 for invalid input. No result certifies clearance.
The 25 held-out cases cannot meet a 30-distinct-case calibration target. Calibrate on independently graded development answers. Do not duplicate held-out grades to meet a threshold.

For offline Phase 4D, require `--gate` and a validated modern statistics summary. Completion alone cannot certify a pass. Require the full declared schedule and all gates passing. Never use a legacy summary for acceptance.
