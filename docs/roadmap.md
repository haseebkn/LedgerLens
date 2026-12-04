# Advisor evaluation roadmap

The advisor suite contains 32 cases across eight categories. Its dataset and deterministic checks run in the repository. The [first live advisor run](results.md#live-advisor-evaluation) records 16/32 cases passing and two prompt-injection gate failures. It provides a single-run baseline. Repeated runs and uncertainty estimates remain deferred. The [34-case personal-finance report](results.md#historical-personal-finance-evaluation) covers a different dataset and workflow.

| Deferred work | Evidence to produce |
|---|---|
| Human calibration | Have independent reviewers score a sample against the rubric, document disagreements, and compare the judge with the reviewers. |
| Frozen held-out set | Freeze and version a separate set before tuning. Include a differently worded document injection whose line survives the seeded excerpt filter. Keep these cases outside the current 32. |
| Repeated runs with confidence intervals | Run each case repeatedly under a fixed configuration and publish uncertainty for the aggregate and by category. |
| Grounding score | Compare the current penalty per warning with claim-level support adjudicated by humans. Check whether longer answers lose more points for the same fraction of unsupported claims. |
| Stratified CI budgets | Sample the PR budget across categories with explicit coverage for tenant isolation, injection resistance and refusal. |
| Multi-turn cases | Score follow-ups that reuse cited evidence, recover from a failed tool call, or revisit a pending decision. |
| Eval history UI | Show comparable suite versions, model and judge settings, scores, cost and uncertainty across releases. |
