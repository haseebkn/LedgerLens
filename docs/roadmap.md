# Advisor evaluation roadmap

The advisor suite contains 32 cases across eight categories. Its dataset and deterministic checks run in the repository. A live advisor baseline still needs a separately approved model budget and a committed report. The [34-case personal-finance report](results.md#historical-personal-finance-evaluation) covers a different dataset and workflow.

| Deferred work | Evidence to produce |
|---|---|
| Human calibration | Have independent reviewers score a sample against the rubric, document disagreements, and compare the judge with the reviewers. |
| Frozen held-out set | Freeze a separate set before prompt tuning and record its version with each run. |
| Repeated runs with confidence intervals | Run each case repeatedly under a fixed configuration and publish uncertainty for the aggregate and by category. |
| Stratified CI budgets | Sample the PR budget across categories with explicit coverage for tenant isolation, injection resistance and refusal. |
| Multi-turn cases | Score follow-ups that reuse cited evidence, recover from a failed tool call, or revisit a pending decision. |
| Eval history UI | Show comparable suite versions, model and judge settings, scores, cost and uncertainty across releases. |
