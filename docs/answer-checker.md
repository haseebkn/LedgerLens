# Evidence for financial answers

The checker evaluates each recognized amount, percentage, percentage-point gap, credit score and record count against evidence from the conversation. It records the supporting fields and source IDs when it can verify a claim. Missing evidence and contradictory values both prevent full credit.

## Missing citations in advisor replies

After auditing the original draft and rendering portfolio tables, the [agent loop](../agent/src/agent-loop.ts) can insert sources into a completed first-turn reply. An invalid draft citation or interrupted answer disables these insertions. Each repair requires a single successful tool call, with one exception for counts confirmed by two matching records.

- For a current allocation table, all three asset classes must appear exactly once. The actual weights, targets and signed drift must match the review. The agent recomputes the actual weights and drift and adds a Source column only if all nine cells verify.
- For a heading listing policy weights, all three labelled percentages must match the current target. Adding the source cannot change any claim in the following list.
- For a count of households matching a quoted name, the name must match the profile query and appear in the request. The checker must confirm the count from every distinct household ID. A full ten-row page cannot establish the total. The advisor still needs to choose a household.
- An active account count and custodian count must agree with the distinct accounts and custodians. A review immediately after a profile can supply these counts only when both records agree on the household, accounts, valuation dates, balances and policy targets.
- A repeated holding weight, allocation or signed drift must match the same verified field earlier in the reply. A cash total must reconcile with every cited account or repeat an earlier verified balance that also agrees with the cash allocation.
- An offer to follow up on expected proceeds can repeat a verified amount from the same meeting note. The note must support the expectation and show no conflicting amount or receipt.
- When a turn checks `get_client_activity` for the same household and a meeting recap quotes a contribution or withdrawal citing only the note, the agent appends the verified activity ID only if the complete single-month ledger confirms the exact amount, period, direction and named account types. Calling `get_client_activity` for the same household keeps profile and review repairs active.
- A custodian difference requires two verified active AUM totals in the same complete warehouse result. The amount must agree to the cent and the answer must identify the correct leader.

The [insertion check](../agent/src/lib/answer-citations.ts) runs the financial checker on the proposed reply. It requires every newly cited figure to verify against its intended source and preserves the figures and all other claim decisions. The original citation audit remains separate. See the regression tests for [tables and lookups](../agent/src/lib/answer-citations.test.ts), [prose](../agent/src/lib/prose-citations.test.ts) and [warehouse results](../agent/src/advisor/warehouse-evidence.test.ts), and the [offline replay](financial-reliability.md#missing-citation-replay).

## Reading a claim

- When one clause states two figures, each label names the figure it touches. An account's cash balance cannot be verified as its market value, or the other way round.
- A policy weight means the target for that asset class. The actual weight and the signed gap are different measures. Table headings and row labels can identify a measure.
- In prose, an underweight asset can still have a positive actual weight. Each parenthesized comparison belongs to the named asset. A claim about the largest gap requires all three recomputed drifts and a unique largest magnitude. A signed drift still needs the right direction.
- A list of custodians can describe a household total when the full set agrees with the active accounts. A separately named custodian keeps its own scope. A scheduled review date can appear alongside a different valuation date when both agree with the review.
- A named owner constrains the cited record. A unique short form or possessive can identify a household. An explicit unknown or ambiguous subject cannot inherit the last client's balance.
- A comparison can carry the previous measure into a second clause. Each figure keeps its own date and local citations. For example, two months of net flows must both use net flows, even when the second amount equals a different cell in the activity report.
- Counts can come from an explicit aggregate or from distinct, eligible records cited in the sentence or in the immediately following list. An open task needs open status. A withdrawal needs the correct transaction type. A truncated page cannot prove the population size. An empty complete search establishes zero for that search only.
- Dollar amounts can use digits or English integer words. A credit score is a distinct unit and cannot be supported by a dollar amount. An explicit repeated search term can be attributed to the user without certifying a search result.
- A cited meeting quote must agree with the meeting date when stated. A named beneficiary's expense requires support in the cited text. Mention in a note confers no ownership of client accounts.
- A meeting recap needs ledger evidence for transaction amounts. A verified meeting-date bullet header does not conflict with a separately stated ledger period when the cited note confirms that date. A sum across multiple named account types (such as RRSP and TFSA) requires one complete, reconciled single-month activity result with matching transactions in every named account type. In a net flow breakdown, an individual contribution and withdrawal must reconcile to the same statement. A monthly total alone cannot prove a single withdrawal.
- Prior-year, target, forecast and projected labels prevent verifying a current balance or custodian total. A comma-separated account count immediately after a verified custodian total keeps that custodian's scope unless the clause widens to the whole book. A `Difference` row in a two-custodian AUM table checks the exact gap and any stated direction.
- A pending proposal receipt establishes that a proposal exists. Its proposed payload cannot prove any financial amount.

## Derived values

[claim-arithmetic.ts](../agent/src/lib/claim-arithmetic.ts) chooses an operation and named fields before comparing the result with the answer. It never tries arbitrary subsets of numbers. [grounding.ts](../agent/src/lib/grounding.ts) binds citations, ownership, dates and units and records how the figure was verified.

| Measure | Required evidence |
|---|---|
| Account sum or difference | Two distinct accounts in one complete review on a common date. A subtraction must respect the requested order. |
| Non-cash value | Market value less cash balance in the same account. |
| Account share | Account market value divided by positive total active AUM from that review. A single account alone cannot establish the denominator. |
| Return gap | Two comparable YTD returns, expressed in percentage points or equivalent basis points. Directional wording must agree with the sign. |
| Gross external movement | Contributions plus the absolute value of withdrawals for one activity window, or all distinct reconciled external movements from that statement. |
| Net-flow change | Two identified periods for the same household. A withdrawal is negative. |
| Custodian gap | Two custodian totals from one grouped result. A named leader must be the larger. A difference that names no side can match in either order. |
| Month-end change | Two verified observations from the same position series, ordered by date. |

For an equation, the question may supply the operation and labels. The checker verifies each operand and the result. A number supplied by the user cannot substitute for a missing source. Some concise, rounded or paraphrased answers remain unsupported. A failed check should be inspected at the individual claim level.

## Warehouse evidence

[sql-guard-pg.ts](../agent/src/advisor/sql-guard-pg.ts) inspects the parsed query. [queries.ts](../agent/src/advisor/queries.ts) records canonical column meanings separately from caller-selected aliases. [warehouse-evidence.ts](../agent/src/lib/warehouse-evidence.ts) consumes these mappings.

AUM needs a proven sum of active account market values. Exact numeric casts, zero-default `COALESCE`, rounding to cents, grouping by custodian and accompanying household or account counts can preserve this meaning. Cash, averages, maxima, truncating casts and joins that can repeat accounts cannot establish AUM. A cash total is certified only beside the AUM that contains it. Unrecognized expressions remain unsupported even if a column is named AUM.

An account's `market_value` is the whole account, including its cash and positions. Adding either one to it is valid SQL that overstates assets, so Postgres cannot catch it. [double-count.ts](../agent/src/advisor/double-count.ts) follows each amount through aliases, subqueries and unions and refuses a query that adds the same money twice. The refusal explains which column to use. Subtracting cash, adding cash to positions and selecting both amounts side by side stay available.

Position history requires a proved household and position scope and a snapshot date in the result or predicate. The answer must give the date. A history row never establishes a current value. A raw roll-up requires complete, distinct account rows for each date. The read-only tenant context resolves household names for verified nonempty position results.

## Regression checks

The paired tests in [grounding-development.test.ts](../agent/src/lib/grounding-development.test.ts) and [grounding-cited.test.ts](../agent/src/lib/grounding-cited.test.ts) change one label, value, date, unit, direction, owner or operand at a time. [warehouse-evidence.test.ts](../agent/src/advisor/warehouse-evidence.test.ts) tests projection shapes. [rls.integration.test.ts](../agent/src/db/rls.integration.test.ts) executes representative queries under PostgreSQL roles. The existing 216 financial claim controls remain independent of the new tests.
