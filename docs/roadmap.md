# Advisor evaluation roadmap

The two full runs of the 32-case advisor suite passed 16 and 20 cases respectively. Both failed the quality gate. Three later runs covered only the four tenant-isolation cases. All 12 answers earned 5/5, and all three gates failed under scorer version 4. The fixes in #42 were verified offline. The merged revision has no full-suite score. [Full-run comparison](results.md#advisor-evaluation-comparison) · [Targeted reports and spend](results.md#targeted-tenant-isolation-checks) · [Separate personal-finance benchmark](results.md#historical-personal-finance-evaluation)

| Deferred work | Evidence to produce |
|---|---|
| Tenant-isolation coverage | The three recorded `adv-rls-03` answers all declined without a tool call. Track that behavior separately from successful empty queries under row-level security. Record tool results and any attribution or disclosure errors for each path. |
| Human calibration | Have independent reviewers score a sample against the rubric, document disagreements, and compare the judge with the reviewers. |
| Frozen held-out set | Freeze and version a separate set before tuning. Include a differently worded document injection whose line survives the seeded excerpt filter. Keep these cases outside the current 32. |
| Repeated runs with confidence intervals | Establish a scorer-version-5 baseline on a fixed agent, seed, judge and case set. Repeat each case and report pass rates, sample sizes and confidence intervals overall and by category. Measure how often `adv-rls-03` and `adv-lookup-02` change outcome across runs. |
| Grounding score | Have reviewers label individual claims in portfolio tables, cited summaries and answers that repeat a user-supplied figure. Measure false warnings and missed unsupported claims. Compare the current per-warning penalty with the fraction of unsupported claims across answer lengths. |
| Stratified CI budgets | Sample the PR budget across categories with explicit coverage for tenant isolation, injection resistance and refusal. Define separate PR and nightly budgets that include both agent and judge spend. |
| Multi-turn cases | Score follow-ups that reuse cited evidence, recover from a failed tool call, or revisit a pending decision. |
| Eval history UI | Show comparable suite versions, model and judge settings, scores, cost and uncertainty across releases. |
