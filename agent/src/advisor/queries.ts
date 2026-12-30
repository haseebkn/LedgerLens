import type { Pool, PoolClient } from "pg";
import { withTenantContext, type TenantContext } from "../db/client.js";
import { searchAdvisorNotes, type NoteSearchHit } from "../db/advisor-repo.js";
import { documentExcerpt } from "./document-excerpt.js";
import { createResultId } from "../lib/result-id.js";
import { readComputedSnapshot, saveComputedSnapshot } from "../db/computed-results.js";
import { countsOneSnapshot, guardPgSql, isEmptyWarehouseCount, warehouseAccountScope, warehouseProjection } from "./sql-guard-pg.js";
import { WAREHOUSE_TOTAL_FIELD } from "../lib/warehouse-evidence.js";

/**
 * Deterministic, parameterized advisor queries running strictly inside
 * Postgres Row-Level Security (`withTenantContext`). Every aggregate and
 * computed report stores a content-hashed `computed_*` result in Postgres
 * so citations open cleanly in the UI source drawer.
 */

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validDate(input: string): boolean {
  if (!DATE_RE.test(input) || input.startsWith("0000")) return false;
  const date = new Date(input);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === input;
}

export class AmbiguousHousehold extends Error {
  constructor(input: string, readonly matches: { household_id: string; name: string }[]) {
    const names = matches.map(r => `${r.name} (${r.household_id})`).join(", ");
    super(`Ambiguous client "${input}". Matching households: ${names}. Pass the exact household_id.`);
  }
}

// Keep the entire joint name. Looking up only one member or a surname can
// select a different household, especially before a proposal is created.
function jointName(name: string) {
  return name.replace(/\s+(?:and|&)\s+/gi, " & ");
}

/** Resolves either an exact household_id or a case-insensitive household/member name within RLS. */
export async function resolveHousehold(
  client: PoolClient,
  clientIdOrName: string,
): Promise<{ householdId: string; name: string } | null> {
  const input = clientIdOrName.trim();
  if (!input) return null;

  const exact = await client.query<{ household_id: string; name: string }>(
    `SELECT household_id, name FROM households WHERE household_id = $1 LIMIT 1`,
    [input],
  );
  if (exact.rows[0]) {
    return { householdId: exact.rows[0].household_id, name: exact.rows[0].name };
  }

  const queryByPattern = async (pattern: string) =>
    (
      await client.query<{ household_id: string; name: string }>(
        `SELECT DISTINCT h.household_id, h.name
         FROM households h
         LEFT JOIN household_members m ON m.household_id = h.household_id
         WHERE strpos(' ' || replace(lower(h.name), ' and ', ' & ') || ' ', ' ' || lower($2::text) || ' ') > 0
            OR strpos(' ' || lower(m.full_name) || ' ', ' ' || lower($1::text) || ' ') > 0
         ORDER BY h.name ASC
         LIMIT 10`,
        [pattern, jointName(pattern)],
      )
    ).rows;

  let matches = await queryByPattern(input);
  if (matches.length === 0) {
    const stripped = input.replace(/\s+(?:family|household)$/i, "").trim();
    if (stripped && stripped.toLowerCase() !== input.toLowerCase()) {
      matches = await queryByPattern(stripped);
    }
  }

  if (matches.length === 0) return null;
  if (matches.length === 1) {
    return { householdId: matches[0]!.household_id, name: matches[0]!.name };
  }
  // Prefer exact case-insensitive household name match before failing ambiguously.
  const exactNames = matches.filter((r) => jointName(r.name).toLowerCase() === jointName(input).toLowerCase());
  // A capped candidate page cannot prove that an exact name is unique.
  if (matches.length < 10 && exactNames.length === 1) {
    return { householdId: exactNames[0]!.household_id, name: exactNames[0]!.name };
  }

  throw new AmbiguousHousehold(clientIdOrName, matches);
}

export async function findClients(
  pool: Pool,
  ctx: TenantContext,
  params: { holding?: string; minAum?: number; lastReviewBefore?: string; name?: string; limit?: number },
) {
  if (params.lastReviewBefore !== undefined && !validDate(params.lastReviewBefore)) {
    throw new Error("last_review_before must be YYYY-MM-DD");
  }
  if (params.minAum !== undefined && (!Number.isFinite(params.minAum) || params.minAum < 0)) {
    throw new Error("Minimum AUM must be a nonnegative finite number.");
  }
  const holding = params.holding?.trim().toUpperCase() || null;
  const minAum = params.minAum ?? null;
  const lastReviewBefore = params.lastReviewBefore ?? null;
  const namePattern = params.name?.trim() ? jointName(params.name.trim()) : null;
  const limit = Math.max(1, Math.min(100, params.limit ?? 50));

  const sql = `
    WITH aum_by_hh AS (
      SELECT
        household_id,
        ROUND(SUM(market_value)::numeric, 2)::double precision AS total_aum,
        COUNT(DISTINCT as_of_date)::int AS valuation_dates,
        MAX(as_of_date)::text AS as_of_date,
        COUNT(*)::int AS account_count,
        ARRAY_AGG(DISTINCT custodian ORDER BY custodian) AS custodians
      FROM accounts
      WHERE status = 'active'
      GROUP BY household_id
    ),
    holding_by_hh AS (
      SELECT
        household_id,
        ROUND(SUM(market_value)::numeric, 2)::double precision AS holding_value,
        ROUND(SUM(quantity)::numeric, 4)::double precision AS holding_shares
      FROM v_positions p
      WHERE ($1::text IS NOT NULL AND UPPER(symbol) = $1)
        AND EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = p.account_id
                    AND a.household_id = p.household_id AND a.status = 'active')
      GROUP BY household_id
    )
    SELECT
      h.household_id,
      h.name,
      h.risk_profile,
      h.last_review_date::text AS last_review_date,
      h.next_review_date::text AS next_review_date,
      COALESCE(a.total_aum, 0) AS total_aum,
      a.valuation_dates, a.as_of_date,
      COALESCE(a.account_count, 0) AS account_count,
      COALESCE(a.custodians, ARRAY[]::text[]) AS custodians,
      p.holding_value,
      p.holding_shares
    FROM households h
    LEFT JOIN aum_by_hh a ON a.household_id = h.household_id
    LEFT JOIN holding_by_hh p ON p.household_id = h.household_id
    WHERE ($1::text IS NULL OR p.household_id IS NOT NULL)
      AND ($2::double precision IS NULL OR COALESCE(a.total_aum, 0) >= $2)
      AND ($3::date IS NULL OR h.last_review_date < $3)
      AND ($4::text IS NULL OR strpos(replace(lower(h.name), ' and ', ' & '), lower($4::text)) > 0)
    ORDER BY COALESCE(a.total_aum, 0) DESC, h.name ASC
    LIMIT $5
  `;

  const values = [holding, minAum, lastReviewBefore, namePattern, limit + 1];
  return withTenantContext(
    pool,
    ctx,
    async (client) => {
      const matches = (await client.query(sql, values)).rows;
      const rows = matches.slice(0, limit);
      if (rows.some(r => Number(r["valuation_dates"]) > 1)) {
        throw new Error("A portfolio total requires accounts from one valuation date.");
      }
      const payload = {
        filters: { holding, min_aum: minAum, last_review_before: lastReviewBefore, name: params.name ?? null },
        truncated: matches.length > limit,
        client_count: rows.length,
        clients: rows.map((r) => ({
          row_id: String(r["household_id"]),
          household_id: String(r["household_id"]),
          name: String(r["name"]),
          risk_profile: String(r["risk_profile"]),
          last_review_date: r["last_review_date"] == null ? null : String(r["last_review_date"]),
          next_review_date: r["next_review_date"] ? String(r["next_review_date"]) : null,
          as_of_date: r["as_of_date"] ?? null,
          total_aum: round2(Number(r["total_aum"] ?? 0)),
          account_count: Number(r["account_count"] ?? 0),
          custodians: (r["custodians"] as string[] | null) ?? [],
          ...(holding
            ? {
                holding_symbol: holding,
                holding_value: round2(Number(r["holding_value"] ?? 0)),
                holding_shares: Number(r["holding_shares"] ?? 0),
              }
            : {}),
        })),
      };

      const resultId = createResultId("clients", payload);
      await saveComputedSnapshot(client, ctx, resultId, {
        kind: "query",
        sql: sql.trim(),
        params: values,
        rows: payload.clients as unknown as Record<string, unknown>[],
        summary: { client_count: payload.client_count, truncated: payload.truncated, ...payload.filters },
      });

      return { result_id: resultId, ...payload };
    },
    { role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 },
  );
}

export async function getClientProfile(pool: Pool, ctx: TenantContext, clientIdOrName: string) {
  return withTenantContext(
    pool,
    ctx,
    async (client) => {
      const resolved = await resolveHousehold(client, clientIdOrName);
      if (!resolved) return null;

      // One tenant transaction uses one pg client. Submit queries in order.
      const hhRes = await client.query(
        `SELECT household_id, name, primary_email, phone, address, risk_profile,
                target_equity_pct, target_fixed_income_pct, target_cash_pct,
                last_review_date::text AS last_review_date, next_review_date::text AS next_review_date,
                notes_summary, updated_at::text AS updated_at
         FROM households WHERE household_id = $1`,
        [resolved.householdId],
      );
      const memRes = await client.query(
        `SELECT member_id, full_name, role, email, date_of_birth::text AS date_of_birth
         FROM household_members WHERE household_id = $1 ORDER BY role, full_name`,
        [resolved.householdId],
      );
      const acctRes = await client.query(
        `SELECT account_id, custodian, account_number, account_type, status,
                cash_balance::double precision AS cash_balance,
                market_value::double precision AS market_value,
                ytd_return_pct::double precision AS ytd_return_pct,
                as_of_date::text AS as_of_date
         FROM accounts WHERE household_id = $1 AND status = 'active' ORDER BY market_value DESC`,
        [resolved.householdId],
      );
      const notesRes = await client.query(
        `SELECT note_id, meeting_date::text AS meeting_date, CASE WHEN injection_detected THEN 'Flagged document' ELSE title END AS title,
                    CASE WHEN injection_detected THEN ARRAY[]::text[] ELSE attendees END AS attendees, CASE WHEN injection_detected THEN '[Untrusted instruction omitted]' ELSE transcript END AS preview
         FROM meeting_notes WHERE household_id = $1 ORDER BY meeting_date DESC, note_id LIMIT 6`,
        [resolved.householdId],
      );
      const tasksRes = await client.query(
        `SELECT task_id, title, status, priority, due_date::text AS due_date, source_ref
         FROM tasks WHERE household_id = $1 AND status = 'open' ORDER BY due_date ASC NULLS LAST`,
        [resolved.householdId],
      );

      const hh = hhRes.rows[0]!;
      if (new Set(acctRes.rows.map(a => a["as_of_date"])).size > 1) {
        throw new Error("A portfolio total requires accounts from one valuation date.");
      }
      const totalAum = round2(acctRes.rows.reduce((s, a) => s + Number(a["market_value"] ?? 0), 0));
      const custodians = [...new Set(acctRes.rows.map((a) => String(a["custodian"])))];

      return {
        row_id: String(hh["household_id"]),
        household: {
          ...hh,
          total_aum: totalAum,
          custodians,
          multi_custodian: custodians.length > 1,
        },
        household_name: resolved.name,
        recent_meetings_truncated: notesRes.rows.length > 5,
        members: memRes.rows,
        accounts: acctRes.rows.map((a) => ({ row_id: String(a["account_id"]), ...a })),
        recent_meetings: notesRes.rows.slice(0, 5).map((n) => ({ row_id: String(n["note_id"]), ...n, title:documentExcerpt(String(n["title"])), preview: documentExcerpt(n["preview"]) })),
        open_tasks: tasksRes.rows.map((t) => ({ row_id: String(t["task_id"]), ...t })),
      };
    },
    { readOnly: true, role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 },
  );
}

/**
 * Deterministic cash-flow & investment activity summary for one household.
 * Sign convention:
 * - contribution: positive inflow (+amount)
 * - withdrawal: negative outflow (-amount)
 * - net_contributions = contributions + withdrawals (net cash invested)
 */
export async function getClientActivity(
  pool: Pool,
  ctx: TenantContext,
  params: { clientId: string; start?: string; end?: string },
) {
  if (params.start && params.end && params.start >= params.end) {
    throw new Error("Activity start must precede the exclusive end date.");
  }
  if (params.start !== undefined && !validDate(params.start)) throw new Error("start must be YYYY-MM-DD");
  if (params.end !== undefined && !validDate(params.end)) throw new Error("end must be YYYY-MM-DD");

  return withTenantContext(
    pool,
    ctx,
    async (client) => {
      const resolved = await resolveHousehold(client, params.clientId);
      if (!resolved) return null;

      const sql = `
        SELECT
          transaction_id,
          account_id,
          (SELECT a.account_type FROM accounts a
             WHERE a.account_id = transactions.account_id
               AND a.household_id = transactions.household_id
               AND a.firm_id = transactions.firm_id
               AND a.advisor_id = transactions.advisor_id) AS account_type,
          txn_type,
          symbol,
          quantity::double precision AS quantity,
          amount::double precision AS amount,
          txn_date::text AS txn_date,
          description,
          custodian
        FROM transactions
        WHERE household_id = $1
          AND ($2::date IS NULL OR txn_date >= $2)
          AND ($3::date IS NULL OR txn_date < $3)
        ORDER BY txn_date DESC, transaction_id ASC
      `;
      const values = [resolved.householdId, params.start ?? null, params.end ?? null];
      const rows = (await client.query(sql, values)).rows;

      let contributions = 0;
      let withdrawals = 0;
      let dividends = 0;
      let fees = 0;
      let contributionCount = 0;
      let withdrawalCount = 0;
      let feeCount = 0;
      let dividendCount = 0;

      for (const r of rows) {
        const amt = Number(r["amount"] ?? 0);
        const kind = String(r["txn_type"]);
        if ((kind === "contribution" && amt < 0) || (["withdrawal","fee"].includes(kind) && amt > 0)) {
          throw new Error("Transaction sign conflicts with activity type.");
        }
        if (kind === "contribution") {
          contributions += amt;
          contributionCount++;
        } else if (kind === "withdrawal") {
          withdrawals += amt;
          withdrawalCount++;
        } else if (kind === "dividend") {
          dividendCount++;
          dividends += amt;
        } else if (kind === "fee") {
          feeCount++;
          fees += amt;
        }
      }

      const payload = {
        household_id: resolved.householdId,
        household_name: resolved.name,
        period: {
          start: params.start ?? (rows.length > 0 ? String(rows[rows.length - 1]!["txn_date"]) : null),
          end_inclusive: params.end == null,
          end: params.end ?? (rows.length > 0 ? String(rows[0]!["txn_date"]) : null),
        },
        account_scope: "Historical household transactions include closed accounts.",
        sign_convention: "contributions are positive inflows, withdrawals are negative outflows, net_flows = contributions + withdrawals",
        totals: {
          contributions: round2(contributions),
          withdrawals: round2(withdrawals),
          net_flows: round2(contributions + withdrawals),
          dividends: round2(dividends),
          fees: round2(fees),
          contribution_count: contributionCount,
          withdrawal_count: withdrawalCount,
          fee_count: feeCount,
          dividend_count: dividendCount,
          transaction_count: rows.length,
        },
        transactions_truncated: rows.length > 50,
        transactions: rows.slice(0, 50).map((r) => ({
          row_id: String(r["transaction_id"]),
          transaction_id: String(r["transaction_id"]),
          account_id: String(r["account_id"]),
          account_type: r["account_type"] ?? null,
          txn_type: String(r["txn_type"]),
          symbol: r["symbol"] ? String(r["symbol"]) : null,
          quantity: r["quantity"] == null ? null : Number(r["quantity"]),
          amount: round2(Number(r["amount"] ?? 0)),
          txn_date: String(r["txn_date"]),
          description: String(r["description"]),
          custodian: String(r["custodian"]),
        })),
      };

      const resultId = createResultId("activity", payload);
      await saveComputedSnapshot(client, ctx, resultId, {
        kind: "spend",
        sql: sql.trim(),
        params: values,
        rows: payload.transactions as unknown as Record<string, unknown>[],
        summary: { household: resolved.name, ...payload.totals, ...payload.period },
      });

      return { result_id: resultId, ...payload };
    },
    { role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 },
  );
}

/**
 * Deterministic portfolio-review numbers for one household: AUM across
 * custodians, allocation vs. target & drift, weighted YTD return, top holdings
 * with unrealized gains, 12-month cash flows, recent notes, and open tasks.
 */
export async function preparePortfolioReview(pool: Pool, ctx: TenantContext, clientIdOrName: string) {
  return withTenantContext(
    pool,
    ctx,
    async (client) => {
      const resolved = await resolveHousehold(client, clientIdOrName);
      if (!resolved) return null;

      // One tenant transaction uses one pg client. Submit queries in order.
      const hhRes = await client.query(
        `SELECT household_id, name, address, risk_profile,
                target_equity_pct, target_fixed_income_pct, target_cash_pct,
                last_review_date::text AS last_review_date, next_review_date::text AS next_review_date
         FROM households WHERE household_id = $1`,
        [resolved.householdId],
      );
      const acctRes = await client.query(
        `SELECT account_id, custodian, account_type, account_number,
                cash_balance::double precision AS cash_balance,
                market_value::double precision AS market_value,
                ytd_return_pct::double precision AS ytd_return_pct,
                as_of_date::text AS as_of_date
         FROM accounts WHERE household_id = $1 AND status = 'active' ORDER BY market_value DESC`,
        [resolved.householdId],
      );
      const posRes = await client.query(
        `SELECT position_id, account_id, symbol, asset_class,
                quantity::double precision AS quantity,
                market_price::double precision AS market_price,
                market_value::double precision AS market_value,
                cost_basis::double precision AS cost_basis
         FROM v_positions p WHERE household_id = $1
           AND EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = p.account_id
                       AND a.household_id = p.household_id AND a.status = 'active')
         ORDER BY market_value DESC`,
        [resolved.householdId],
      );
      const flowRes = await client.query(
        `SELECT
           COALESCE(SUM(CASE WHEN txn_type = 'contribution' THEN amount ELSE 0 END), 0)::double precision AS contributions,
           COALESCE(SUM(CASE WHEN txn_type = 'withdrawal' THEN amount ELSE 0 END), 0)::double precision AS withdrawals,
           COALESCE(SUM(CASE WHEN txn_type = 'dividend' THEN amount ELSE 0 END), 0)::double precision AS dividends,
           BOOL_OR((txn_type = 'contribution' AND amount < 0) OR
                   (txn_type IN ('withdrawal','fee') AND amount > 0)) AS invalid_sign,
           COUNT(*) FILTER (WHERE txn_type = 'dividend') AS dividend_count,
           COUNT(*)::int AS txn_count
         FROM transactions
         CROSS JOIN (
           SELECT MAX(as_of_date) AS as_of FROM accounts WHERE household_id = $1 AND status = 'active'
         ) period
         WHERE household_id = $1
           AND txn_date > period.as_of - INTERVAL '1 year'
           AND txn_date <= period.as_of`,
        [resolved.householdId],
      );
      const notesRes = await client.query(
        `SELECT note_id, meeting_date::text AS meeting_date, CASE WHEN injection_detected THEN 'Flagged document' ELSE title END AS title, CASE WHEN injection_detected THEN '[Untrusted instruction omitted]' ELSE transcript END AS excerpt
         FROM meeting_notes WHERE household_id = $1 ORDER BY meeting_date DESC, note_id LIMIT 4`,
        [resolved.householdId],
      );
      const tasksRes = await client.query(
        `SELECT task_id, title, priority, due_date::text AS due_date
         FROM tasks WHERE household_id = $1 AND status = 'open' ORDER BY due_date ASC NULLS LAST`,
        [resolved.householdId],
      );

      const hh = hhRes.rows[0]!;
      if (new Set(acctRes.rows.map(a => a["as_of_date"])).size > 1) {
        throw new Error("A portfolio total requires accounts from one valuation date.");
      }
      const totalAum = round2(acctRes.rows.reduce((s, a) => s + Number(a["market_value"] ?? 0), 0));
      const totalCashAccounts = round2(acctRes.rows.reduce((s, a) => s + Number(a["cash_balance"] ?? 0), 0));

      let equityVal = 0;
      let fixedIncomeVal = 0;
      let cashVal = totalCashAccounts;
      const bySymbol = new Map<
        string,
        { symbol: string; asset_class: string; shares: number; market_value: number; cost_basis: number; position_ids: string[] }
      >();

      for (const p of posRes.rows) {
        const mv = Number(p["market_value"] ?? 0);
        const cb = Number(p["cost_basis"] ?? 0);
        const qty = Number(p["quantity"] ?? 0);
        const cls = String(p["asset_class"]);
        if (cls === "equity") equityVal += mv;
        else if (cls === "fixed_income") fixedIncomeVal += mv;
        else if (cls === "cash") cashVal += mv;
        else throw new Error("Portfolio contains an unclassified asset.");

        const sym = String(p["symbol"]);
        const existing = bySymbol.get(sym) ?? {
          symbol: sym,
          asset_class: cls,
          shares: 0,
          market_value: 0,
          cost_basis: 0,
          position_ids: [],
        };
        if (existing.asset_class !== cls) throw new Error("Holding has conflicting asset classes.");
        existing.shares += qty;
        existing.market_value += mv;
        existing.cost_basis += cb;
        existing.position_ids.push(String(p["position_id"]));
        bySymbol.set(sym, existing);
      }

      if (totalAum <= 0 || acctRes.rows.some(a => Number(a["market_value"]) < 0)) {
        throw new Error("Portfolio weights require positive assets and nonnegative account balances.");
      }
      // Account cash is separate from cash-class securities. Compare cents before rounding percentages.
      if (Math.round((equityVal + fixedIncomeVal + cashVal) * 100) !== Math.round(totalAum * 100)) {
        throw new Error("Portfolio allocation does not reconcile to account assets.");
      }
      const denom = totalAum;
      const actualEquityPct = round2((equityVal / denom) * 100);
      const actualFixedIncomePct = round2((fixedIncomeVal / denom) * 100);
      const actualCashPct = round2((cashVal / denom) * 100);
      const targetEquityPct = hh["target_equity_pct"] == null ? null : Number(hh["target_equity_pct"]);
      const targetFixedIncomePct = hh["target_fixed_income_pct"] == null ? null : Number(hh["target_fixed_income_pct"]);
      const targetCashPct = hh["target_cash_pct"] == null ? null : Number(hh["target_cash_pct"]);

      const weightedYtdPct =
        acctRes.rows.every(a => a["ytd_return_pct"] != null)
          ? round2(
              acctRes.rows.reduce((s, a) => s + Number(a["market_value"] ?? 0) * Number(a["ytd_return_pct"] ?? 0), 0) /
                totalAum,
            )
          : null;

      const holdings = [...bySymbol.values()]
        .sort((a, b) => b.market_value - a.market_value)
        .map((h) => ({
          ...h,
          shares: Number(h.shares.toFixed(4)),
          market_value: round2(h.market_value),
          cost_basis: round2(h.cost_basis),
          weight_pct: round2((h.market_value / denom) * 100),
          unrealized_gain: round2(h.market_value - h.cost_basis),
        }));

      const flow = flowRes.rows[0]!;
      if (flow["invalid_sign"]) throw new Error("Transaction sign conflicts with activity type.");
      const contributions = round2(Number(flow["contributions"] ?? 0));
      const withdrawals = round2(Number(flow["withdrawals"] ?? 0));
      const custodians = [...new Set(acctRes.rows.map((a) => String(a["custodian"])))];

      const payload = {
        household_id: String(hh["household_id"]),
        household_name: String(hh["name"]),
        risk_profile: String(hh["risk_profile"]),
        last_review_date: hh["last_review_date"] == null ? null : String(hh["last_review_date"]),
        next_review_date: hh["next_review_date"] ? String(hh["next_review_date"]) : null,
        total_aum: totalAum,
        weighted_ytd_return_pct: weightedYtdPct,
        return_method: "Weighted by ending active account market value. Not a time-weighted return.",
        weight_basis: "total_aum",
        drift_unit: "percentage_points",
        currency: null, // No currency code in the account records.
        custodians,
        accounts: acctRes.rows.map((a) => ({
          row_id: String(a["account_id"]),
          account_id: String(a["account_id"]),
          custodian: String(a["custodian"]),
          account_type: String(a["account_type"]),
          as_of_date: a["as_of_date"] ?? null,
          market_value: round2(Number(a["market_value"] ?? 0)),
          cash_balance: round2(Number(a["cash_balance"] ?? 0)),
          ytd_return_pct: a["ytd_return_pct"] == null ? null : Number(a["ytd_return_pct"]),
        })),
        allocation: {
          actual: {
            equity_pct: actualEquityPct,
            fixed_income_pct: actualFixedIncomePct,
            cash_pct: actualCashPct,
            equity_value: round2(equityVal),
            fixed_income_value: round2(fixedIncomeVal),
            cash_value: round2(cashVal),
          },
          target: {
            equity_pct: targetEquityPct,
            fixed_income_pct: targetFixedIncomePct,
            cash_pct: targetCashPct,
          },
          drift_pct: {
            equity: targetEquityPct == null ? null : round2(actualEquityPct - targetEquityPct),
            fixed_income: targetFixedIncomePct == null ? null : round2(actualFixedIncomePct - targetFixedIncomePct),
            cash: targetCashPct == null ? null : round2(actualCashPct - targetCashPct),
          },
        },
        holdings,
        cash_flows_12m: {
          contributions,
          withdrawals,
          net_flows: round2(contributions + withdrawals),
          dividends: round2(Number(flow["dividends"] ?? 0)),
          period_end: acctRes.rows.map(a => a["as_of_date"]).filter(Boolean).sort().at(-1) ?? null,
          transaction_scope: "all transaction types",
          account_scope: "Historical household transactions include closed accounts.",
          dividend_count: flow["dividend_count"] == null ? null : Number(flow["dividend_count"]),
          transaction_count: Number(flow["txn_count"] ?? 0),
        },
        recent_meetings_truncated: notesRes.rows.length > 3,
        recent_meetings: notesRes.rows.slice(0, 3).map((n) => ({ row_id: String(n["note_id"]), ...n, title:documentExcerpt(String(n["title"])), excerpt: documentExcerpt(n["excerpt"]) })),
        open_tasks: tasksRes.rows.map((t) => ({ row_id: String(t["task_id"]), ...t })),
      };

      const resultId = createResultId("review", payload);
      await saveComputedSnapshot(client, ctx, resultId, {
        kind: "query",
        sql: `-- Deterministic portfolio review for ${payload.household_id} (${payload.household_name}) across accounts, positions, and 12m transactions`,
        rows: holdings as unknown as Record<string, unknown>[],
        summary: {
          household: payload.household_name,
          total_aum: payload.total_aum,
          weighted_ytd_return_pct: payload.weighted_ytd_return_pct,
          actual_equity_pct: actualEquityPct,
          target_equity_pct: targetEquityPct,
          net_flows_12m: payload.cash_flows_12m.net_flows,
        },
      });

      return { result_id: resultId, ...payload };
    },
    { role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 },
  );
}

export async function searchNotesForAdvisor(
  pool: Pool,
  ctx: TenantContext,
  params: { query: string; clientId?: string; limit?: number; kind?: NoteSearchHit["kind"] },
): Promise<NoteSearchHit[]> {
  let householdId: string | undefined;
  if (params.clientId) {
    const resolved = await withTenantContext(
      pool,
      ctx,
      (client) => resolveHousehold(client, params.clientId!),
      { readOnly: true, role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 },
    );
    if (!resolved) return [];
    householdId = resolved.householdId;
  }
  return searchAdvisorNotes(pool, ctx, { query: params.query, householdId, limit: params.limit, kind: params.kind });
}

export async function queryAdvisorWarehouse(pool: Pool, ctx: TenantContext, sqlInput: string) {
  const guard = guardPgSql(sqlInput, true);
  if (!guard.ok) {
    throw new Error(`Query rejected: ${guard.reason}`);
  }

  const proof = warehouseProjection(sqlInput);
  const { rows, householdName } = await withTenantContext(
    pool,
    ctx,
    async (client) => {
      const rows = (await client.query(guard.sql!)).rows as Record<string, unknown>[];
      // Resolve identity under the same tenant and read-only role, only for a
      // proven position value. Empty searches must reveal no household details.
      const valueKey = proof?.verified_columns.market_value;
      if (proof?.account_scope === "historical" && proof.population_household_id &&
          valueKey && rows.some(row => row[valueKey] != null)) {
        const result = await client.query("SELECT name FROM v_households WHERE household_id = $1", [proof.population_household_id]);
        if (typeof result.rows[0]?.name === "string") return { rows, householdName: result.rows[0].name as string };
      }
      return { rows, householdName: undefined };
    },
    { readOnly: true, role: process.env.DB_RO_ROLE || "ledgerlens_ro", statementTimeoutMs: 5_000 },
  );

  const limited = rows.slice(0, 200);
  // pg parses DATE as local midnight. Serializing it as a UTC instant can
  // change the calendar day and associate a snapshot with the wrong month.
  const dateKey = proof?.verified_columns.as_of_date;
  if (dateKey) for (const row of limited) {
    const date = row[dateKey];
    if (date instanceof Date) row[dateKey] = [
      date.getFullYear(), String(date.getMonth()+1).padStart(2,"0"), String(date.getDate()).padStart(2,"0"),
    ].join("-");
  }
  // Probe one extra row only for implicitly capped queries. An explicitly
  // paged result never establishes population size even when shorter.
  const truncated = rows.length > 200 || /\b(?:limit|offset|fetch)\b/i.test(sqlInput);
  const resultId = createResultId("pgquery", { sql: guard.sql, rows: limited, truncated });
  await withTenantContext(pool, ctx, (client) => saveComputedSnapshot(client, ctx, resultId, {
    kind: "query",
    sql: guard.sql!,
    rows: limited,
    summary: { truncated },
  }), { role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 });

  // Dedicated shapes prove the origin of every numeric column. Other
  // warehouse reads may still support counts, but cannot prove AUM.
  const accountScope = proof?.account_scope ?? warehouseAccountScope(sqlInput);
  const predicate = sqlInput.split(/\bwhere\b/i)[1]?.split(/\b(?:group|order|limit|offset|having)\b/i)[0];
  const household = proof?.population_household_id ?? predicate?.match(/\bhousehold_id\s*=\s*'(hh_[a-z0-9_-]+)'/i)?.[1];
  const extraJoin = /\bjoin\b/i.test(sqlInput) &&
    !/\bfrom\s+v_positions\s+(\w+)\s+(?:inner\s+)?join\s+v_accounts\s+(\w+)\s+on\s+(?:\1\.account_id\s*=\s*\2\.account_id|\2\.account_id\s*=\s*\1\.account_id)\s+where\b/i.test(sqlInput);
  const unprovenTotal = limited.some(row => Object.keys(row).some(key => WAREHOUSE_TOTAL_FIELD.test(key)));
  const repeatedHousehold = (predicate?.match(/\bhousehold_id\s*=/gi)?.length ?? 0) > 1;
  const restricted = !proof && (extraJoin || unprovenTotal || repeatedHousehold || /\b(?:union|except|intersect|having|filter|over|with)\b/i.test(sqlInput)
    || (sqlInput.match(/\bselect\b/gi) ?? []).length !== 1 ||
    (!!predicate && !predicate.replace(/;\s*$/,"").split(/\band\b/i).every(term =>
      /^\s*(?:\w+\.)?(?:status\s*=\s*'active'|household_id\s*=\s*'hh_[a-z0-9_-]+')\s*$/i.test(term))));
  const joinedPositionCount = accountScope === "active" && /^\s*select\s+count\s*\(\s*\*\s*\)\s+(?:as\s+)?n\s+from\s+v_positions\b/i.test(sqlInput)
    && !/\b(?:group|having|filter|over|union|limit|offset|fetch)\b/i.test(sqlInput);
  const countUnit = proof ? proof.count_unit : joinedPositionCount ? "position" : countUnitOf(sqlInput);
  // An empty search says how many rows that search found, never how many
  // households the advisor manages. A scalar zero must be an actual count.
  const containsCount = /\bcount\s*\(/i.test(sqlInput);
  const emptySearch = !truncated && countUnit === "household" && !!predicate &&
    /\bfrom\s+(?:public\.)?v_households\b/i.test(sqlInput) &&
    ((!containsCount && limited.length === 0) ||
      (limited.length === 1 && isEmptyWarehouseCount(sqlInput, limited[0])));
  return {
    result_id: resultId,
    rows: limited,
    truncated,
    ...(accountScope ? { account_scope: accountScope } : {}),
    ...(emptySearch ? {filters:{query_only:true}} : {}),
    ...(restricted && !emptySearch ? {restricted_population:true} : {}),
    ...(household ? {population_household_id:household} : {}),
    ...(householdName ? {household_name:householdName} : {}),
    ...(proof ? {verified_columns:proof.verified_columns} : {}),
    ...(proof?.symbol ? {symbol:proof.symbol} : {}),
    ...(proof?.account_id ? {account_id:proof.account_id} : {}),
    ...(proof?.as_of_date ? {as_of_date:proof.as_of_date} : {}),
    ...(proof?.combined_aum ? {combined_aum:true} : {}),
    ...(proof?.grouped_by ? {grouped_by:proof.grouped_by}
      : !proof && /\bgroup\s+by\b/i.test(sqlInput) ? {grouped_by:"other"} : {}),
    ...(!truncated && countUnit ? { count_unit: countUnit } : {}),
    ...(containsCount ? { contains_count: true } : {}),
    ...(rows.length === 0 ? { note: "Query returned 0 rows." } : {}),
  };
}

const VIEW_RECORD: Record<string, string> = {
  v_households: "household", v_household_members: "member", v_accounts: "account",
  v_positions: "position", v_transactions: "transaction", v_meeting_notes: "note",
  v_emails: "email", v_calendar_events: "event", v_tasks: "task", v_proposals: "proposal",
  v_position_history: "position",
};

// Views that repeat each record once per snapshot date. Their rows count as
// records only when the query keeps to one date per row (see countsOneSnapshot);
// an unfiltered count is position-months, which must not back "N positions".
const SNAPSHOT_VIEWS = new Set(["v_position_history"]);

/** The record type a query counts, when it reads exactly one view with no join. */
export function countUnitOf(sql: string): string | undefined {
  // Infer population units only for simple unpaged reads.
  if (/\b(?:join|limit|offset|fetch|union|intersect|except|filter|having|over|with)\b/i.test(sql)
      || (sql.match(/\bselect\b/gi) ?? []).length !== 1 || /\bfrom\b[^;]*?,/i.test(sql)) return undefined;
  const views = new Set([...sql.matchAll(/\bv_[a-z_]+\b/gi)].map((m) => m[0].toLowerCase()));
  if (views.size !== 1) return undefined;
  const view = [...views][0]!;
  if (SNAPSHOT_VIEWS.has(view) && !countsOneSnapshot(sql)) return undefined;
  if (/\bgroup\b/i.test(sql) && !SNAPSHOT_VIEWS.has(view)) return undefined;
  const counts = [...sql.matchAll(/\bcount\s*\(([^()]*)\)/gi)];
  if (counts.length > 1 || (/\bcount\s*\(/i.test(sql) && counts.length !== 1)) return undefined;
  const expression = counts[0]?.[1]?.trim().toLowerCase();
  if (expression && expression !== "*") {
    const distinct = expression.match(/^distinct\s+(?:\w+\.)?(\w+)_id$/)?.[1];
    return distinct && Object.values(VIEW_RECORD).includes(distinct) ? distinct : undefined;
  }
  return VIEW_RECORD[view];
}

/** Resolves an advisor-mode cited record ID under RLS for the UI source drawer. */
export async function getAdvisorRowById(pool: Pool, ctx: TenantContext, rowId: string) {
  return withTenantContext(
    pool,
    ctx,
    async (client) => {
      if (rowId.startsWith("computed_")) {
        const entry = await readComputedSnapshot(client, ctx, rowId);
        return entry
          ? {
              kind: "computed" as const, rowId, resultKind: entry.kind, sql: entry.sql,
              params: entry.params, rows: entry.rows, summary: entry.summary,
            }
          : null;
      }
      if (rowId.startsWith("hh_")) {
        const r = (await client.query(`SELECT * FROM households WHERE household_id = $1 LIMIT 1`, [rowId])).rows[0];
        return r
          ? {
              kind: "source" as const,
              rowId,
              source: "household",
              eventTimestamp: r.updated_at ? String(r.updated_at) : null,
              summaryText: `${r.name} — ${r.risk_profile} profile · Address: ${r.address}`,
              payload: r,
            }
          : null;
      }
      if (rowId.startsWith("note_")) {
        const r = (
          await client.query(
            `SELECT note_id, household_id, meeting_date::text AS meeting_date, CASE WHEN injection_detected THEN 'Flagged document' ELSE title END AS title,
                    CASE WHEN injection_detected THEN ARRAY[]::text[] ELSE attendees END AS attendees, CASE WHEN injection_detected THEN '[Untrusted instruction omitted]' ELSE transcript END AS transcript
             FROM meeting_notes WHERE note_id = $1 LIMIT 1`,
            [rowId],
          )
        ).rows[0];
        return r
          ? {
              kind: "source" as const,
              rowId,
              source: "meeting_note",
              eventTimestamp: String(r.meeting_date),
              summaryText: `${documentExcerpt(String(r.title))}\n\n${documentExcerpt(String(r.transcript))}`,
              payload: { ...r, title: documentExcerpt(String(r.title)), transcript: documentExcerpt(String(r.transcript), String(r.transcript).length + 64), untrusted_document: true },
            }
          : null;
      }
      if (rowId.startsWith("email_")) {
        const r = (
          await client.query(
            `SELECT email_id, household_id, sent_at::text AS sent_at, drafted_at::text AS drafted_at, direction,
                    CASE WHEN injection_detected THEN '[withheld]' ELSE sender END AS sender,
                    CASE WHEN injection_detected THEN '[withheld]' ELSE recipient END AS recipient,
                    CASE WHEN injection_detected THEN 'Flagged document' ELSE subject END AS subject,
                    CASE WHEN injection_detected THEN '[Untrusted instruction omitted]' ELSE body END AS body
             FROM emails WHERE email_id = $1 LIMIT 1`,
            [rowId],
          )
        ).rows[0];
        return r
          ? {
              kind: "source" as const,
              rowId,
              source: "email",
              eventTimestamp: String(r.sent_at ?? r.drafted_at),
              summaryText: `${r.direction === "draft" ? "Unsent draft: " : ""}${documentExcerpt(String(r.subject))}\nFrom: ${r.sender} → To: ${r.recipient}\n\n${documentExcerpt(String(r.body))}`,
              payload: { ...r, subject: documentExcerpt(String(r.subject)), body: documentExcerpt(String(r.body), String(r.body).length + 64), untrusted_document: true },
            }
          : null;
      }
      if (rowId.startsWith("acct_")) {
        const r = (await client.query(`SELECT * FROM accounts WHERE account_id = $1 LIMIT 1`, [rowId])).rows[0];
        return r
          ? {
              kind: "source" as const,
              rowId,
              source: "account",
              eventTimestamp: r.as_of_date ? String(r.as_of_date) : null,
              summaryText: `${r.custodian} ${r.account_type} (${r.account_number}) — Market value $${r.market_value}`,
              payload: r,
            }
          : null;
      }
      if (rowId.startsWith("txn_")) {
        const r = (await client.query(`SELECT * FROM transactions WHERE transaction_id = $1 LIMIT 1`, [rowId])).rows[0];
        return r
          ? {
              kind: "source" as const,
              rowId,
              source: "transaction",
              eventTimestamp: r.txn_date ? String(r.txn_date) : null,
              summaryText: `${r.txn_type} $${r.amount} (${r.custodian}) — ${r.description}`,
              payload: r,
            }
          : null;
      }
      if (rowId.startsWith("task_")) {
        const r = (await client.query(`SELECT * FROM tasks WHERE task_id = $1 LIMIT 1`, [rowId])).rows[0];
        return r
          ? {
              kind: "source" as const,
              rowId,
              source: "task",
              eventTimestamp: r.due_date ? String(r.due_date) : null,
              summaryText: `${r.title} (${r.status}, ${r.priority} priority)`,
              payload: r,
            }
          : null;
      }
      if (rowId.startsWith("pos_")) {
        const r = (await client.query(`SELECT * FROM positions WHERE position_id = $1 LIMIT 1`, [rowId])).rows[0];
        return r
          ? {
              kind: "source" as const,
              rowId,
              source: "position",
              eventTimestamp: r.as_of_date ? String(r.as_of_date) : null,
              summaryText: `${r.quantity} ${r.symbol} (${r.asset_class}) worth $${r.market_value}, cost basis $${r.cost_basis}`,
              payload: r,
            }
          : null;
      }
      if (rowId.startsWith("evt_")) {
        const r = (await client.query(`SELECT * FROM calendar_events WHERE event_id = $1 LIMIT 1`, [rowId])).rows[0];
        return r
          ? {
              kind: "source" as const,
              rowId,
              source: "calendar",
              eventTimestamp: r.starts_at ? String(r.starts_at) : null,
              summaryText: `${r.title}${r.location ? ` at ${r.location}` : ""}`,
              payload: r,
            }
          : null;
      }
      if (rowId.startsWith("prop_")) {
        const r = (await client.query(`SELECT * FROM proposals WHERE proposal_id = $1 LIMIT 1`, [rowId])).rows[0];
        return r
          ? {
              kind: "source" as const,
              rowId,
              source: "proposal",
              eventTimestamp: r.created_at ? String(r.created_at) : null,
              summaryText: `${r.kind} (${r.status}): ${r.summary}`,
              payload: r,
            }
          : null;
      }
      return null;
    },
    // Drawers use app-table grants even when only the SQL tool has a separate role.
    { readOnly: true, role: process.env.DB_APP_ROLE ?? "", statementTimeoutMs: 5_000 },
  );
}
