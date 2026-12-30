// SQL output names are chosen by the caller. Only columns whose meanings
// were proved from the SELECT expression may serve as portfolio totals.
export const WAREHOUSE_TOTAL_FIELD = /(?:^|\.)(?:aum|total_aum|portfolio_total|portfolio_value|total_market_value|total_portfolio_value|total_assets|total|grand_total)(?:_usd|_cad)?$/i;

export function canonicalWarehouseRows(result: Record<string, unknown>): unknown {
  const {rows, verified_columns: columns} = result;
  if (!Array.isArray(rows) || !String(result.result_id).startsWith("computed_pgquery_")) return rows;
  return rows.map((row: unknown) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return {};
    const values = row as Record<string, unknown>;
    if (columns && typeof columns === "object" && !Array.isArray(columns)) {
      return Object.fromEntries(Object.entries(columns).flatMap(([field, alias]) =>
        typeof alias === "string" && Object.hasOwn(values, alias) ? [[field, values[alias]]] : []));
    }
    // Includes older compacted thread evidence with no projection metadata.
    return Object.fromEntries(Object.entries(values).filter(([key]) => !WAREHOUSE_TOTAL_FIELD.test(key)));
  });
}

// A raw month-end read can be rolled up only across distinct accounts of
// the same household and symbol. A date is its own bucket, never an operand
// in another date's sum. Warehouse market_value is NUMERIC(14,2), without
// a currency code. Unknown units or extra record fields invalidate proof.
export function historicalMarketTotals(result: Record<string, unknown>) {
  type Total = {as_of_date: string; market_value: number};
  const none: Total[] = [];
  if (result.account_scope !== "historical" || result.restricted_population || result.grouped_by ||
      result.truncated !== false || result.partial_result || result.has_more || result.rows_truncated ||
      result.account_id || result.currency || result.currency_code || result.unit ||
      typeof result.symbol !== "string" || !result.symbol ||
      typeof result.population_household_id !== "string" || !result.population_household_id ||
      !String(result.result_id).startsWith("computed_pgquery_")) return none;
  const columns = result.verified_columns;
  if (!columns || typeof columns !== "object" || !("market_value" in columns) || !("account_id" in columns)) return none;
  const aliases = new Set(Object.values(columns));
  if (aliases.size !== Object.keys(columns).length || !Array.isArray(result.rows) ||
      result.rows.some(r => !r || typeof r !== "object" || Object.keys(r).length !== aliases.size ||
        Object.keys(r).some(k => !aliases.has(k)))) return none;
  const rows = canonicalWarehouseRows(result);
  if (!Array.isArray(rows)) return none;
  const dates = new Map<string, {accounts: Set<string>; cents: number}>();
  for (const row of rows) {
    const date = row.as_of_date ?? result.as_of_date;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date ||
        (result.as_of_date && result.as_of_date !== date) ||
        (row.symbol !== undefined && row.symbol !== result.symbol) ||
        (row.household_id !== undefined && row.household_id !== result.population_household_id) ||
        typeof row.account_id !== "string" || !/^acct_[\w-]+$/.test(row.account_id) ||
        !/^-?\d+(?:\.\d{1,2})?$/.test(String(row.market_value))) return none;
    const bucket = dates.get(date) ?? {accounts:new Set<string>(), cents:0};
    if (bucket.accounts.has(row.account_id)) return none;
    bucket.accounts.add(row.account_id);
    const cents = Math.round(Number(row.market_value) * 100);
    if (!Number.isSafeInteger(cents)) return none;
    bucket.cents += cents;
    if (!Number.isSafeInteger(bucket.cents)) return none;
    dates.set(date, bucket);
  }
  return [...dates].map(([as_of_date, group]) => ({as_of_date, market_value:group.cents / 100}));
}
