/** Arithmetic is only defined for the structured portfolio tool schemas.
 * Never add an arbitrary collection of numbers from nearby citations. */
type Row = Record<string, unknown>;
export interface Calculation {
  method: "sum" | "weighted_return" | "allocation" | "difference";
  value: number;
  currency?: string;
  symbol?: string;
  custodian?: string;
}

export function scalarNumber(value: unknown): number | null {
  if (typeof value === "string" && /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(value.trim())) {
    value = Number(value.replaceAll(",", ""));
  }
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function currencyOf(record: Row): string | undefined {
  const code = record.currency ?? record.currency_code ?? record.iso_currency_code;
  return typeof code === "string" ? code.toUpperCase() : undefined;
}

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Activity tool windows are inclusive at the start and exclusive at the end. */
export function activityMonth(row: Row): string | undefined {
  const { period } = row;
  if (!isRow(period) || period.end_inclusive === true || typeof period.start !== "string" || !/^\d{4}-(?:0[1-9]|1[0-2])-01$/.test(period.start)) return;
  const date = new Date(period.start);
  const month = date.toLocaleString("en", { month: "long", timeZone: "UTC" });
  date.setUTCMonth(date.getUTCMonth() + 1);
  if (date.toISOString().slice(0, 10) === period.end) return month;
}

// Older tool payloads omit status when already filtered by the query.
export function activeAccounts(value: unknown) {
  return Array.isArray(value)
    ? value.filter(row => !isRow(row) || !("status" in row) || row.status === "active")
    : value;
}

// Recompute only from complete, compatible inputs. A null entry prevents a
// displayed aggregate from passing as its own proof when its inputs are invalid.
export function recalculatePortfolio(record: Row, currency?: string): Map<string, Calculation | null> {
  const results = new Map<string, Calculation | null>();
  const { allocation } = record;
  const accounts = activeAccounts(record.accounts);
  let aum = scalarNumber(record.total_aum);
  if (Array.isArray(accounts)) {
    results.set("total_cash_balance", null);
    results.set("total_aum", null);
    results.set("weighted_ytd_return_pct", null);
    aum = null;
    const rows = accounts.filter(isRow);
    const ids = rows.map(a => a.account_id ?? a.row_id);
    const household = record.household_id ?? record.client_id;
    const owners = new Set(rows.map(a => a.household_id ?? a.client_id ?? household));
    const ownerName = record.household_name ?? record.client_name;
    const names = new Set(rows.map(a => a.household_name ?? a.client_name ?? ownerName));
    const dates = new Set(rows.map(a => a.as_of_date ?? record.as_of_date));
    const currencies = new Set(rows.map(a => currencyOf(a) ?? currency));
    const count = scalarNumber(record.account_count);
    const complete = rows.length > 0 && !record.truncated && !record.has_more && !record.accounts_truncated && !record.partial_result
      && (count === null || count === accounts.length) && rows.length === accounts.length
      && ids.every(id => typeof id === "string" && id.trim().length > 0) && new Set(ids).size === rows.length
      && owners.size === 1 && (!household || owners.has(household)) && names.size === 1 && (!ownerName || names.has(ownerName))
      && dates.size === 1 && (!record.as_of_date || dates.has(record.as_of_date))
      && currencies.size === 1 && (!currency || currencies.has(currency));
    if (complete) {
      const code = currencyOf(rows[0]!) ?? currency;
      currency = code;
      const markets = rows.map(a => scalarNumber(a.market_value));
      const returns = rows.map(a => scalarNumber(a.ytd_return_pct));
      const cash = rows.map(a => scalarNumber(a.cash_balance));
      if (cash.every(v => v !== null)) {
        results.set("total_cash_balance", { method: "sum", value: round2(cash.reduce((s, v) => s + v, 0)), currency: code });
      }
      if (markets.every(v => v !== null) && markets.every(v => v >= 0)) {
        aum = round2(markets.reduce((s, v) => s + v, 0));
        results.set("total_aum", { method: "sum", value: aum, currency: code });
        const groups = new Map<string, { total: number; count: number }>();
        rows.forEach(({ custodian }, i) => {
          if (typeof custodian !== "string") return;
          const group = groups.get(custodian) ?? { total: 0, count: 0 };
          group.total += markets[i]!;
          group.count++;
          groups.set(custodian, group);
        });
        let index = 0;
        for (const [custodian, { total, count }] of groups) {
          const prefix = "custodians." + index++;
          results.set(prefix + ".total_aum", { method: "sum", value: round2(total), currency: code, custodian });
          results.set(prefix + ".account_count", { method: "sum", value: count, custodian });
        }
        if (aum > 0 && returns.every(v => v !== null)) {
          const weighted = markets.reduce((s, v, i) => s + v * returns[i]!, 0);
          results.set("weighted_ytd_return_pct", { method: "weighted_return", value: round2(weighted / aum) });
        }
      }
    }
  }

  const invalidClassification = Array.isArray(record.holdings) && record.holdings.some(h =>
    isRow(h) && "asset_class" in h && !["equity","fixed_income","cash"].includes(String(h.asset_class)));
  const invalidBase = (Array.isArray(accounts) || record.total_aum !== undefined) && (aum === null || aum <= 0);
  if (isRow(allocation) && isRow(allocation.actual)) {
    const assets = ["equity", "fixed_income", "cash"];
    const actualValues = allocation.actual;
    const amounts = assets.map(asset => scalarNumber(actualValues[asset + "_value"]));
    const inconsistent = aum !== null && amounts.every(v => v !== null) &&
      Math.abs(round2(amounts.reduce((sum,n) => sum+n,0)) - aum) > 0.011;
    for (const asset of assets) {
      const pct = asset + "_pct";
      if (invalidBase || inconsistent || invalidClassification) {
        results.set("allocation.actual." + pct, null);
        results.set("allocation.drift_pct." + asset, null);
        continue;
      }
      const amount = scalarNumber(allocation.actual[asset + "_value"]);
      let actual = scalarNumber(allocation.actual[pct]);
      if (amount === null && aum !== null) {
        results.set("allocation.actual." + pct, null);
        actual = null;
      }
      if (amount !== null && aum !== null && aum > 0) {
        actual = round2(100 * amount / aum);
        results.set("allocation.actual." + pct, { method: "allocation", value: actual });
      }
      const target = isRow(allocation.target) ? scalarNumber(allocation.target[pct]) : null;
      if (actual !== null && target !== null) {
        results.set("allocation.drift_pct." + asset, { method: "difference", value: round2(actual - target) });
      } else {
        results.set("allocation.drift_pct." + asset, null);
      }
    }
  }
  if (Array.isArray(record.holdings)) {
    const actual = isRow(allocation) && isRow(allocation.actual) ? allocation.actual : {};
    const equity = scalarNumber(actual.equity_value);
    const fixed = scalarNumber(actual.fixed_income_value);
    record.holdings.forEach((holding, i) => {
      if (!isRow(holding) || typeof holding.symbol !== "string") return;
      const value = scalarNumber(holding.market_value);
      const symbol = holding.symbol;
      const prefix = "holdings." + i + ".";
      const basis = scalarNumber(holding.cost_basis);
      if ("cost_basis" in holding || "market_value" in holding) {
        results.set(prefix + "unrealized_gain", value !== null && basis !== null
          ? {method:"difference", value:round2(value-basis), symbol, currency:currencyOf(holding) ?? currency}
          : null);
      }
      const invalidClass = "asset_class" in holding &&
        !["equity", "fixed_income", "cash"].includes(String(holding.asset_class));
      if (invalidClass || invalidBase || (currencyOf(holding) ?? currency) !== currency || value === null) {
        results.set(prefix + "weight_pct", null);
        results.set(prefix + "equity_fixed_weight_pct", null);
        return;
      }
      if (aum !== null && aum > 0) {
        results.set(prefix + "weight_pct", { method: "allocation", value: round2(100 * value / aum), symbol });
      }
      // A holding's share of invested assets is distinct from its AUM weight.
      if (equity !== null && fixed !== null && equity + fixed > 0 &&
        (!holding.asset_class || holding.asset_class === "equity" || holding.asset_class === "fixed_income")) {
        results.set(prefix + "equity_fixed_weight_pct", {
          method: "allocation", value: round2(100 * value / (equity + fixed)), symbol,
        });
      }
    });
  }
  for (const key of ["cash_flows_12m", "totals"]) {
    const flows = record[key];
    if (!isRow(flows)) continue;
    const { contributions, withdrawals } = flows;
    const incoming = scalarNumber(contributions);
    const outgoing = scalarNumber(withdrawals);
    if ("contributions" in flows || "withdrawals" in flows) results.set(key + ".net_flows", null);
    if (incoming !== null && outgoing !== null && outgoing <= 0 && incoming >= 0) {
      results.set(key + ".net_flows", { method: "sum", value: round2(incoming + outgoing), currency });
    }
  }
  return results;
}

// Only current, complete portfolio reviews support account-to-account
// subtraction. Keep cents exact and bind both operands to one valuation day.
export function reviewMarketValues(record: Row, calculated = recalculatePortfolio(record, currencyOf(record))) {
  const { accounts, household_id, result_id } = record;
  if (typeof result_id !== "string" || !/^computed_review_[\w]+$/.test(result_id) ||
      typeof household_id !== "string" || !/^hh_[\w-]+$/.test(household_id) ||
      !Array.isArray(accounts) || accounts.length < 1 || record.error ||
      (record.account_count !== undefined && record.account_count !== accounts.length)) return null;
  const total = calculated.get("total_aum");
  if (!total || total.method !== "sum" || total.value !== record.total_aum ||
      (total.currency !== undefined && !["CAD", "USD"].includes(total.currency))) return null;
  const cents = new Map<string, number>();
  let sum = 0;
  for (const row of accounts) {
    if (!isRow(row) || ("status" in row && row.status !== "active") ||
        typeof row.account_id !== "string" || !/^acct_[\w-]+$/.test(row.account_id) ||
        (row.row_id !== undefined && row.row_id !== row.account_id) ||
        cents.has(row.account_id) || typeof row.market_value !== "number" ||
        typeof row.as_of_date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(row.as_of_date) ||
        !Number.isFinite(Date.parse(row.as_of_date)) ||
        new Date(row.as_of_date).toISOString().slice(0, 10) !== row.as_of_date) return null;
    const amount = Math.round(row.market_value * 100);
    if (!Number.isSafeInteger(amount) || amount / 100 !== row.market_value) return null;
    cents.set(row.account_id, amount);
    sum += amount;
  }
  return Number.isSafeInteger(sum) && sum / 100 === total.value ? cents : null;
}

export function accountMarketDifference(record: Row, leftId: string, rightId: string): number | null {
  const amounts = reviewMarketValues(record);
  const left = amounts?.get(leftId), right = amounts?.get(rightId);
  if (leftId === rightId || left === undefined || right === undefined) return null;
  return (left - right) / 100;
}
