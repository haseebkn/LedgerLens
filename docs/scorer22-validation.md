# Judge replies, totals and task titles, scorer 22

**The faults that stopped or spoiled the December baseline attempts are fixed offline.** No live model has run with these changes, so this record supports no accuracy or gate claim. The baseline is still unmeasured.

The comparison uses scorer 21 at `718e607` and scorer 22 on `fix/phase8-judge-totals-proposals`. No question, rubric or gate threshold changed. The case hash is still `d41a6bb581d8635efc732cdf7462afdda298018db775dda3cf9832fbc7c25a21`. Historical results were read only. Paths are relative to the repository. See [Phase 8](phase8.md), [the answer checker](answer-checker.md) and [financial reliability](financial-reliability.md#scorer-22).

## What changed

### Judge replies

Attempt 1 stopped at question 14 of 32 and attempt 2 at question 17. Each time the judge sent two unusable replies to one question. The checkpoints did not keep those replies, so their exact fault cannot be recovered. Six rejected replies saved by earlier judge tests show the likely pattern. Five wrote the rest of the tool call inside the explanation, which left required fields missing. One gave a field the wrong type.

- The judge tool has a strict schema, so a completed reply cannot omit a field or give it the wrong type.
- Each rejected attempt records redacted codes. A stopped batch reports them.
- Surplus tool-call text is dropped only if every verdict is also in its own field and no copy disagrees.
- The reply limit is 2,048 tokens, up from 1,024. A reply that was cut off or refused is rejected even if its fields parse.
- Quote matching ignores differences between styles of hyphen, dash, quotation mark and ellipsis, and ignores invisible characters.

The single retry, the stop-on-error rule and the voting rules are unchanged.

Code is in `agent/evals/scorers/judge.ts`, `judge-safety.ts`, `agent/evals/report.ts` and `reliability.ts`. Tests are in `judge-review.test.ts`, `scorers/judge.test.ts`, `reliability.test.ts` and `scripts/phase8/judge-batch.test.mjs`.

### Book and custodian totals

In `adv-review-04` and `adv-review-05` the agent wrote SQL that added `cash_balance` to `market_value`, which already includes it. The judge gave these answers 5 out of 5. The currency is unspecified.

| Measure | Correct | Reported in December |
|---|---:|---:|
| Total AUM, 73 active accounts in 36 households | 13,956,140.29 | 15,968,410.78 |
| Harbour Clearing, 36 accounts | 7,385,505.89 | 8,380,093.78 |
| Northstar Custody, 37 accounts | 6,570,634.40 | 7,588,317.00 |
| Gap between the custodians | 814,871.49 | 791,776.78 |

- The SQL guard refuses a query that adds the same money twice and explains which column to use.
- The tool description and agent instructions define AUM. The tool description also gives one query for the whole book and one for custodians. **These are the queries that the two questions above need.** A better result on them says little about other questions.
- The judge is told that market value includes cash.
- PostgreSQL tests recompute the totals from the seeded book, and check every certified total and count against the active accounts underneath.

Code is in `agent/src/advisor/double-count.ts`, `sql-ast.ts`, `sql-guard-pg.ts` and `agent/src/tools/advisor-tools.ts`. Tests are in `double-count.test.ts`, `warehouse-evidence.test.ts` and `agent/src/db/rls.integration.test.ts`.

### Task titles

In attempt 2 (`adv-gov-03`) the street address was in the task's summary but not its title. Approving a task saves the title, priority and due date. The address would have been lost.

- `create_task` refuses a task when the summary holds an address, email or phone number that the title lacks. It does the same for an amount, percentage, share count or date that the advisor stated.
- A refusal creates nothing and names what would be lost, so the agent can call the tool again.
- One PostgreSQL test follows a task from the refused title to the row saved on approval.

CRM updates, email drafts and document ingestion are outside this check.

Code is in `agent/src/advisor/task-details.ts` and `advisor-tools.ts`. Tests are in `task-details.test.ts`, `proposals.test.ts`, `agent/evals/rejected-calls.test.ts` and `rls.integration.test.ts`.

### Checker errors

The checker had rejected correct statements in the same answers. These were a count of seven households beside today's date, two cash balances beside market values, and custodian totals. The [four reading rules](financial-reliability.md#scorer-22) fix them. Regression cases were written with exchanged and altered figures as well as correct ones. They are in `agent/src/lib/grounding-measures.test.ts` and `grounding-custodians.test.ts`.

## Results

### Checker before and after

| Set | Correct figures verified | Wrong figures verified |
|---|---:|---:|
| Two measures in one clause, first new set | 165 to 206 of 224 | 48 to 0 |
| Two measures in one clause, second new set | 27 to 40 of 42 | 13 to 0 |
| Custodian answers, 22 wordings used for tuning | 34 to 66 of 70 | 4 to 0 |
| Custodian answers, 14 wordings written afterwards | 26 to 37 of 45 | 3 to 0 |

The last set first scored 34 of 45 with 2 wrong figures verified. Those two were then fixed, so it no longer counts as unseen. The scripts that generated these wordings were temporary. The regression tests keep the cases that matter.

Rechecking 92 saved answers with 513 claims changed 7 verdicts, all of them corrections. The [round 2](../scripts/phase8/blind-round2.mjs) and [round 3](../scripts/phase8/blind-round3.mjs) check sets and the claim controls gave output identical to scorer 21.

### Test runs

| Check | Result |
|---|---|
| `npm run typecheck` | Passed on Windows and Linux |
| `npm run test --workspace agent`, Linux with no network | 1,734 passed, 78 skipped. One test and one suite could not run because the image has no Python. Both pass on Windows. |
| `npm run test --workspace agent`, Windows | 1,712 passed, 12 failed, 66 skipped. Windows Application Control blocks the DuckDB driver. The same nine files fail at `718e607`, and all nine pass on Linux. |
| `npm run test --workspace web` | 104 passed |
| `npm run test:postgres`, Windows | 67 passed. The command exits 1 because one more file needs the blocked driver. Its 6 tests pass on Linux. |
| `node --import tsx --test scripts/phase8/*.test.mjs` | 16 passed |
| `node --import tsx scripts/phase8/run.mjs rehearse --stage pilot --budget-usd 2`, then `verify.mjs` | Both exit 0. All 16 cases completed. The scripted answers fail the gate by design. Actual spend was USD 0. |
| Each of 47 individual fixes removed in turn | A test failed every time |

## Known gaps

Each example below was run through both checkers, with the same result in scorer 21 and scorer 22.

Wrong statements that still verify:

- A current value described as last year's, such as "Last year, the TFSA had a market value of $X".
- One account's cash given as the total, as in "Total AUM $X, cash balance $Y" cited to a household review. Naming the client or writing "total cash balance" prevents this.
- A second figure after a wrong "as of" date, when a comma separates the two. The first figure is flagged.
- An unknown ticker beside a value that belongs to another holding.
- A custodian total described as a target, a prior year or a forecast.
- Two custodians said to hold together what one of them holds.

Correct statements that still fail:

- "As of 2026-11-30, 7 households" and a review cutoff written like "May 30, 2026".
- "$8,000 (unrealized loss)" after a market value and cost basis, and a total written as "$X plus $Y".
- A custodian's account count after a comma, "At Northstar it is $Y", "market value (including cash)", and a "Difference" row in a table.
- A gap between two custodians when the result includes a third.

The task check does not read dates written like "15 March". It cannot see a detail missing from both the title and the summary. It does not check names, custodians or tickers.

A count of distinct households in active accounts is certified as a household count, although it leaves out any household without an active account. Every household in the seeded book has one.

## Before another paid run

1. **Confirm the strict schema with one live judge call.** Offline tests cannot show that the provider accepts it. A rejected schema would stop a run at the first judged question.
2. **Repeat the judge test for prompt 7.** Earlier live results used earlier prompts.
3. **Expect the grounding gate to fail.** It needs a mean of 95%. Attempt 2 had 50.90% over 12 answers. Applying these fixes by hand to otherwise identical answers gives an estimate of about 67%. Most of the remaining misses are figures without their own citation.

Every paid run needs its own approval.
