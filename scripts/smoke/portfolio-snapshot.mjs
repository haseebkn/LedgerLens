import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { portfolioQuestions, portfolioTurn } from "../../agent/dist/advisor/portfolio.js";
import { getAdvisorRowById, preparePortfolioReview } from "../../agent/dist/advisor/queries.js";
import { resolveAdvisorSession } from "../../agent/dist/advisor/tenant.js";

const file = new URL("../../web/portfolio/snapshot.json", import.meta.url);

// Called only by the loopback smoke harness. Publish a small projection, never
// raw tool payloads, transcripts, SQL parameters, tokens or stored trace events.
export async function snapshot(pool, write) {
  const session = await resolveAdvisorSession(pool, process.env.DEMO_SUBJECT, undefined, "cognito");
  assert.ok(session?.isSynthetic && session.advisorId === "adv_sarah" && session.firmId === "firm_atlantic_wealth");
  const results = [];
  for (const question of portfolioQuestions) {
    const events = [];
    for await (const event of portfolioTurn(pool, session, question, "offline")) events.push(event);
    assert.equal(events.at(-1).type, "done");
    assert.equal(events.at(-1).iterations, 0);
    const { rowId } = events.find(e => e.type === "citation");
    const answer = events.filter(e => e.type === "text_delta").map(e => e.text).join("");
    assert.ok(answer.includes("[" + rowId + "]"));
    const source = await getAdvisorRowById(pool, session, rowId);
    assert.ok(source?.kind === "computed" && source.rows.length);
    results.push({ question, rowId, answer, source });
  }
  const [lookup, review] = results;
  const rows = lookup.source.rows;
  assert.equal(lookup.source.summary.truncated, false);
  assert.equal(lookup.source.summary.client_count, rows.length);
  assert.ok(rows.every(r => r.holding_symbol === "MSFT" && lookup.answer.includes(r.name)));
  const detail = await preparePortfolioReview(pool, session, "hh_priya_nair");
  assert.equal(detail.result_id, review.rowId);
  assert.equal(detail.total_aum, review.source.summary.total_aum);
  assert.deepEqual(detail.holdings, review.source.rows);
  const priya = rows.find(r => r.household_id === detail.household_id);
  assert.equal(priya.total_aum, detail.total_aum);
  assert.equal(priya.holding_value, detail.holdings.find(r => r.symbol === "MSFT").market_value);
  assert.ok([...rows, ...detail.accounts].every(r => r.as_of_date === priya.as_of_date));
  const data = {
    asOf: priya.as_of_date,
    lookup: {
      question: lookup.question, id: lookup.rowId,
      rows: rows.map(r => ({ name: r.name, value: r.holding_value, shares: r.holding_shares, assets: r.total_aum })),
    },
    review: {
      question: review.question, id: review.rowId, name: detail.household_name, assets: detail.total_aum,
      accounts: detail.accounts.map(a => ({ type: a.account_type, custodian: a.custodian,
        value: a.market_value, cash: a.cash_balance })),
      allocation: ["equity", "fixed_income", "cash"].map(key => ({
        group: key, value: detail.allocation.actual[key + "_value"],
        actual: detail.allocation.actual[key + "_pct"], target: detail.allocation.target[key + "_pct"],
        drift: detail.allocation.drift_pct[key],
      })),
      rows: review.source.rows.map(r => ({ symbol: r.symbol, group: r.asset_class,
        shares: r.shares, value: r.market_value, basis: r.cost_basis, weight: r.weight_pct, gain: r.unrealized_gain })),
    },
  };
  if (write) writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  else assert.deepEqual(data, JSON.parse(readFileSync(file, "utf8")), "Refresh the static demo with npm run refresh:portfolio");
  console.log(write ? "Updated the synthetic portfolio snapshot." : "Verified the static demo against both guided queries.");
}
