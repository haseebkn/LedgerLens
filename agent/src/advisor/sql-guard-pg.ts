import pkg from "node-sql-parser";
import { countsAssetsTwice } from "./double-count.js";
import { columnName, isNode, items, label, outputName, type AstNode } from "./sql-ast.js";
const { Parser } = pkg;

/**
 * Repair-guidance SQL guard for Postgres advisor mode (`query_warehouse`).
 * The real security boundary is Postgres itself: read-only role `ledgerlens_ro`,
 * `BEGIN TRANSACTION READ ONLY`, `statement_timeout`, and `security_invoker`
 * views enforcing Row-Level Security.
 */

const parser = new Parser();
const PARSE_OPTS = { database: "Postgresql" } as const;

export const ALLOWED_ADVISOR_VIEWS = new Set([
  "v_households",
  "v_household_members",
  "v_accounts",
  "v_positions",
  "v_position_history",
  "v_transactions",
  "v_calendar_events",
  "v_tasks",
]);

const BANNED_PG_PATTERN =
  /\b(pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|pg_sleep|dblink|lo_import|lo_export|copy|set_config|current_setting|pg_catalog|information_schema)\w*/i;

const DOUBLE_COUNT_REASON =
  "This adds the same money twice. An account's market_value already includes its cash_balance and its positions. " +
  "For AUM or account value use market_value from v_accounts on its own, for example SUM(market_value) with " +
  "status = 'active'. If cash is also needed, return cash_balance in a separate column.";

const DEFAULT_ROW_LIMIT = 200;
const MAX_ROW_LIMIT = 1000;

export interface PgGuardResult {
  ok: boolean;
  sql?: string;
  reason?: string;
}

function blankStringLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "''");
}

function inspectAst(value: unknown, outerCtes: ReadonlySet<string> = new Set()): string | undefined {
  if (Array.isArray(value)) {
    for (const child of value) {
      const reason = inspectAst(child, outerCtes);
      if (reason) return reason;
    }
    return;
  }
  if (!isNode(value)) return;

  const ctes = new Set(outerCtes);
  if (value.type === "select") {
    if (Array.isArray(value.with)) {
      for (const cte of value.with) {
        if (!isNode(cte) || !isNode(cte.name) || typeof cte.name.value !== "string") {
          return "Could not determine a CTE name.";
        }
        if (cte.recursive) return "Recursive CTEs are not permitted; use a bounded SELECT.";
        const reason = inspectAst(cte.stmt, ctes);
        if (reason) return reason;
        ctes.add(cte.name.value.toLowerCase());
      }
    }
    if (Array.isArray(value.from)) {
      for (const ref of value.from) {
        if (!isNode(ref)) return "Could not determine a referenced table.";
        if (typeof ref.table === "string") {
          const table = ref.table.toLowerCase();
          const schema = typeof ref.db === "string" ? ref.db.toLowerCase() : null;
          if (schema && schema !== "public") {
            return `Schema "${schema}" is not permitted. Query allowlisted views: ${[...ALLOWED_ADVISOR_VIEWS].join(", ")}.`;
          }
          if (!ctes.has(table) && !ALLOWED_ADVISOR_VIEWS.has(table)) {
            return `Table or view "${ref.table}" is not in the allowlist. Available views: ${[...ALLOWED_ADVISOR_VIEWS].join(", ")}.`;
          }
        } else if (!isNode(ref.expr) || !isNode(ref.expr.ast)) {
          return "Table functions in FROM are not permitted; query allowlisted views only.";
        }
      }
    }
    if (isNode(value.limit) && Array.isArray(value.limit.value)) {
      for (const bound of value.limit.value) {
        if (!isNode(bound) || bound.type !== "number" || !Number.isSafeInteger(bound.value) || Number(bound.value) < 0) {
          return "LIMIT and OFFSET must be non-negative integer literals.";
        }
        if (Number(bound.value) > MAX_ROW_LIMIT) {
          return `LIMIT ${bound.value} exceeds the maximum of ${MAX_ROW_LIMIT} rows.`;
        }
      }
    }
  }
  for (const [key, child] of Object.entries(value)) {
    if (value.type === "select" && key === "with") continue;
    const reason = inspectAst(child, ctes);
    if (reason) return reason;
  }
}

function hasExplicitLimit(stmt: AstNode): boolean {
  let last = stmt;
  while (isNode(last._next)) last = last._next;
  const limit = last.limit;
  if (!isNode(limit) || !Array.isArray(limit.value) || limit.value.length === 0) return false;
  return !(limit.seperator === "offset" && limit.value.length === 1);
}

export function guardPgSql(sqlInput: string, probeNextRow = false): PgGuardResult {
  const sql = sqlInput.trim().replace(/;+\s*$/g, "");
  if (!sql) return { ok: false, reason: "SQL query cannot be empty." };

  if (BANNED_PG_PATTERN.test(blankStringLiterals(sql))) {
    return {
      ok: false,
      reason: "Query references a disallowed Postgres function or system catalog. Query allowlisted views only.",
    };
  }

  // Limit warehouse SQL to plain reporting expressions. Free-text documents
  // are available only through dedicated tools that apply quarantine first.
  const code = blankStringLiterals(sql);
  if (/["$\\;]|--|\/\*|\*\/|\b(?:insert|update|delete|merge|into|call|do|execute|recursive|operator)\b/i.test(code)
      || /[^\x20-\x7e\t\n\r]/.test(code) || /\w\s*\.\s*\w+\s*\(/.test(code)) {
    return {ok:false,reason:"Use plain, unqualified reporting expressions in a single read-only SELECT."};
  }
  const allowedCalls = new Set([
    "count","sum","avg","min","max","round","abs","floor","ceil","ceiling","coalesce","nullif",
    "date_trunc","date_part","extract","now","lower","upper","length","trim","cast","numeric","decimal",
    "row_number","rank","dense_rank","lag","lead","greatest","least",
    "as","in","exists","from","using","filter","over","select","where","on","and","or","not","when","by","distinct"
  ]);
  for (const match of code.matchAll(/\b([a-z_]\w*)\s*\(/gi)) {
    if (!allowedCalls.has(match[1]!.toLowerCase()))
      return {ok:false,reason:"Only approved reporting functions are permitted."};
  }
  if (/\bv_(?:meeting_notes|emails|proposals|audit_log)\b/i.test(code))
    return {ok:false,reason:"Use dedicated document or workflow tools for untrusted text."};

  let statements;
  try {
    statements = parser.astify(sql, PARSE_OPTS);
  } catch (e) {
    return { ok: false, reason: `SQL failed to parse: ${(e as Error).message.split("\n")[0]}` };
  }

  const list = Array.isArray(statements) ? statements : [statements];
  if (list.length !== 1) return { ok: false, reason: "Only a single SELECT statement is permitted." };

  const stmt = list[0]!;
  if (stmt.type !== "select") {
    return { ok: false, reason: `Only read-only SELECT queries are permitted (got "${stmt.type}").` };
  }

  const astReason = inspectAst(stmt);
  if (astReason) return { ok: false, reason: astReason };

  const tableRefs = parser.tableList(sql, PARSE_OPTS).map((entry) => {
    const parts = entry.split("::");
    return (parts[2] ?? entry).toLowerCase();
  });
  const allowedRefs = tableRefs.filter((t) => ALLOWED_ADVISOR_VIEWS.has(t));
  if (allowedRefs.length === 0) {
    return {
      ok: false,
      reason: `Query must reference an allowlisted view: ${[...ALLOWED_ADVISOR_VIEWS].join(", ")}.`,
    };
  }

  // This is the one rule about meaning rather than access. The sum below runs
  // without an error and returns a wrong total that looks properly sourced.
  if (countsAssetsTwice(stmt as unknown as AstNode)) {
    return { ok: false, reason: DOUBLE_COUNT_REASON };
  }

  const finalSql = hasExplicitLimit(stmt as unknown as AstNode) ? sql : `${sql}\nLIMIT ${DEFAULT_ROW_LIMIT + Number(probeNextRow)}`;
  return { ok: true, sql: finalSql };
}

/** `as_of_date = <value>` inside an AND-only WHERE clause; OR, ranges and column-to-column tests do not count. */
function pinsDate(where: unknown, column: string): boolean {
  if (!isNode(where) || where.type !== "binary_expr") return false;
  const operator = String(where.operator).toUpperCase();
  if (operator === "AND") return pinsDate(where.left, column) || pinsDate(where.right, column);
  if (operator !== "=") return false;
  const isColumn = (node: unknown) => isNode(node) && node.type === "column_ref";
  return (columnName(where.left) === column && !isColumn(where.right))
    || (columnName(where.right) === column && !isColumn(where.left));
}

/**
 * Whether every row a query counts comes from a single snapshot date, so a
 * count over a snapshot view (v_position_history repeats each position once
 * per month end) is a count of positions rather than position-months: the
 * WHERE clause pins `column` to one value, or the query groups by it (by
 * name or by its position in the select list).
 */
export function countsOneSnapshot(sql: string, column = "as_of_date"): boolean {
  let statements;
  try {
    statements = parser.astify(sql, PARSE_OPTS);
  } catch {
    return false;
  }
  const stmt = (Array.isArray(statements) ? statements[0] : statements) as unknown;
  if (!isNode(stmt) || stmt.type !== "select") return false;
  if (pinsDate(stmt.where, column)) return true;
  const groupBy = isNode(stmt.groupby) ? stmt.groupby.columns : stmt.groupby;
  const selected = Array.isArray(stmt.columns) ? stmt.columns : [];
  return Array.isArray(groupBy) && groupBy.some((item) => {
    if (columnName(item) === column) return true;
    if (isNode(item) && item.type === "number" && Number.isInteger(item.value)) {
      const target = selected[Number(item.value) - 1];
      return isNode(target) && columnName(target.expr) === column;
    }
    return false;
  });
}

function selectStatement(sql: string): AstNode | undefined {
  try {
    const parsed = parser.astify(sql, PARSE_OPTS);
    if (Array.isArray(parsed) && parsed.length !== 1) return;
    const stmt: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
    if (isNode(stmt) && stmt.type === "select") return stmt;
  } catch {
    // A query must be parseable to contribute evidence.
  }
}

function uncastCount(expression: unknown): unknown {
  // An integer cast preserves COUNT on successful execution.
  if (isNode(expression) && expression.type === "cast" && isNode(expression.expr) &&
      expression.expr.name === "COUNT" && Array.isArray(expression.target) &&
      /^(INT|INTEGER|BIGINT)$/.test(expression.target[0]?.dataType)) return expression.expr;
  return expression;
}

function scalarCount(stmt: AstNode): string | undefined {
  if (stmt.with || stmt._next || stmt.having || stmt.groupby || stmt.window ||
      (isNode(stmt.limit) && Array.isArray(stmt.limit.value) && stmt.limit.value.length) ||
      !Array.isArray(stmt.from) || stmt.from.length !== 1 ||
      !ALLOWED_ADVISOR_VIEWS.has(String(stmt.from[0].table).toLowerCase()) ||
      !Array.isArray(stmt.columns) || stmt.columns.length !== 1) return;
  const item = stmt.columns[0];
  const expr = uncastCount(item.expr);
  if (!isNode(expr) || expr.type !== "aggr_func" || expr.name !== "COUNT" ||
      expr.filter || expr.over || !isNode(expr.args) || !isNode(expr.args.expr)) return;
  const arg = expr.args.expr;
  // These IDs are non-null on the visible views. COUNT(nullable_column)
  // can return zero for a nonempty result.
  if (arg.type !== "star" &&
      !/^(?:household|member|account|position|transaction|event|task)_id$/.test(columnName(arg) ?? "")) return;
  return String(item.as ?? "count").toLowerCase();
}

/** Empty-result evidence for both tool choice and the numeric checker. */
export function isEmptyWarehouseCount(sql: string, row: unknown): boolean {
  if (!isNode(row) || Object.keys(row).length !== 1 ||
      (blankStringLiterals(sql).match(/\bselect\b/gi) ?? []).length !== 1) return false;
  const stmt = selectStatement(sql);
  const key = stmt && scalarCount(stmt);
  return !!key && Object.hasOwn(row, key) && (row[key] === 0 || row[key] === "0");
}

export interface WarehouseProjection {
  account_scope: "active" | "historical";
  /** Canonical meaning -> actual result key. SQL aliases never supply meaning. */
  verified_columns: Record<string, string>;
  grouped_by?: "custodian";
  count_unit?: "account" | "household" | "position";
  combined_aum?: true;
  population_household_id?: string;
  symbol?: string;
  as_of_date?: string;
  account_id?: string;
}

/** The column and text of `column = 'text'`, written in either order. */
function textTest(node: AstNode): [string, string] | undefined {
  if (node.operator !== "=") return;
  const [col, value] = columnName(node.left) ? [node.left, node.right] : [node.right, node.left];
  const key = columnName(col);
  if (key && isNode(value) && value.type === "single_quote_string" && typeof value.value === "string") return [key, value.value];
}

interface HouseholdJoin {
  /** The ON clause itself keeps only active accounts. */
  active?: boolean;
  /** A household with no such account still returns a row of nulls. */
  unmatched?: boolean;
}

// A many-to-one join to the household primary key is safe. Even an inner
// join to positions can multiply each account's value once per holding.
function householdJoin(from: AstNode[], base: AstNode): HouseholdJoin | undefined {
  if (from.length === 1) return {};
  const household = from.find(ref => String(ref.table).toLowerCase() === "v_households");
  const join = from[1];
  if (!household || from.length !== 2 || !join) return;
  const accounts = String(base.table).toLowerCase() === "v_accounts";
  const left = accounts && join.join === "LEFT JOIN";
  if (join.join !== "INNER JOIN" && !left) return;
  let keys = 0;
  let active = false;
  function conditions(node: unknown): boolean {
    if (!isNode(node)) return false;
    if (node.operator === "AND") return conditions(node.left) && conditions(node.right);
    const [column, text] = textTest(node) ?? [];
    if (accounts && column === "status" && text === "active") return active = true;
    const sides = [node.left, node.right];
    if (node.operator !== "=" || !sides.every(side => columnName(side) === "household_id")) return false;
    const owners = sides.map(side => (side as AstNode).table);
    keys++;
    return owners.includes(base.as ?? base.table) && owners.includes(household!.as ?? household!.table);
  }
  if (!conditions(join.on) || keys !== 1) return;
  // A LEFT JOIN keeps every row of its first table, whatever ON requires.
  if (left && active && join !== base) return;
  return { active, unmatched: left && join === base };
}

function exactNumericCast(target: unknown): boolean {
  if (!Array.isArray(target) || target.length !== 1) return false;
  const type = target[0] as { dataType?: string; length?: number | null; scale?: number | null };
  if (!/^(?:NUMERIC|DECIMAL|DOUBLE PRECISION|FLOAT8)$/i.test(String(type?.dataType ?? ""))) return false;
  return type.length == null ? type.scale == null : Number(type.scale) >= 2;
}

/** Money columns are NUMERIC(14,2) and add up exactly, so a zero default,
 * exact numeric cast or rounding to cents returns the sum itself. Coarser
 * rounding or integer truncation does not. */
function exactSum(expression: unknown): AstNode | undefined {
  if (!isNode(expression)) return;
  if (expression.type === "cast") return exactNumericCast(expression.target) ? exactSum(expression.expr) : undefined;
  if (expression.type === "aggr_func") return expression.name === "SUM" ? expression : undefined;
  if (expression.type !== "function" || !isNode(expression.args)) return;
  const [value, option, ...rest] = items(expression.args.value);
  if (rest.length || !isNode(option) || option.type !== "number") return;
  const wrapper = label(expression.name);
  const exact = wrapper === "coalesce" ? Number(option.value) === 0 : wrapper === "round" && Number(option.value) >= 2;
  return exact ? exactSum(value) : undefined;
}

function sumOperand(node: unknown): string | undefined {
  if (!isNode(node)) return;
  const col = columnName(node);
  if (col) return col;
  if (node.type === "cast") return exactNumericCast(node.target) ? sumOperand(node.expr) : undefined;
  if (node.type === "function" && label(node.name) === "coalesce" && isNode(node.args)) {
    const [value, fallback, ...rest] = items(node.args.value);
    if (!rest.length && isNode(fallback) && fallback.type === "number" && Number(fallback.value) === 0) {
      return sumOperand(value);
    }
  }
}

const DATE_LITERAL = /^\d{4}-\d{2}-\d{2}$/;
function snapshotDate(value: unknown): string | undefined {
  if (isNode(value) && ["date", "single_quote_string"].includes(String(value.type)) &&
      typeof value.value === "string" && DATE_LITERAL.test(value.value)) return value.value;
  return undefined;
}

/** Prove full active populations and dated positions from the parsed query.
 * Only recognized conjuncts may narrow the scope. A per-date projection is
 * required when dates can vary, even when GROUP BY already includes the date.
 */
export function warehouseProjection(sql: string): WarehouseProjection | undefined {
  if (!/\bv_(?:accounts|position_history)\b/i.test(sql)) return;
  const stmt = selectStatement(sql);
  if (!stmt) return;
  const selectCount = (blankStringLiterals(sql).match(/\bselect\b/gi) ?? []).length;
  if (selectCount === 1) return directProjection(stmt);
  // SELECT COUNT(*) AS household_count, (SELECT SUM(market_value) FROM v_accounts WHERE status='active') AS total_aum FROM v_households
  if (selectCount === 2 && !stmt.with && !stmt._next && !stmt.where && !stmt.groupby && !stmt.having && !stmt.window &&
      !(isNode(stmt.limit) && Array.isArray(stmt.limit.value) && stmt.limit.value.length) &&
      Array.isArray(stmt.from) && stmt.from.length === 1 &&
      String(stmt.from[0].table).toLowerCase() === "v_households" &&
      Array.isArray(stmt.columns) && stmt.columns.length === 2) {
    const fields: Record<string, string> = {};
    for (const item of stmt.columns) {
      const sub = item.expr?.ast;
      if (isNode(sub)) {
        const alias = String(item.as ?? "").toLowerCase();
        if (!/^[a-z_]\w{0,62}$/.test(alias) || Object.values(fields).includes(alias)) return;
        const sum = directProjection(sub);
        if (!sum?.verified_columns.total_aum || Object.keys(sum.verified_columns).length !== 1 ||
            sum.population_household_id || sum.grouped_by || fields.total_aum) return;
        fields.total_aum = alias;
      } else {
        const expr = uncastCount(item.expr);
        if (!isNode(expr) || expr.type !== "aggr_func" || expr.name !== "COUNT" ||
            expr.filter || expr.over || !isNode(expr.args) || !isNode(expr.args.expr)) return;
        const arg = expr.args.expr;
        if (arg.type !== "star" && columnName(arg) !== "household_id") return;
        const alias = String(item.as ?? "count").toLowerCase();
        if (!/^[a-z_]\w{0,62}$/.test(alias) || Object.values(fields).includes(alias) || fields.household_count) return;
        fields.household_count = alias;
      }
    }
    if (fields.total_aum && fields.household_count) {
      return { account_scope: "active", verified_columns: fields, count_unit: "household", combined_aum: true };
    }
    return;
  }
  // Independent scalar subqueries preserve each population: all households,
  // active account count, and the sum of all active account values, in any order.
  if (selectCount < 3 || selectCount > 4 || stmt.from || stmt.with || stmt._next || stmt.where ||
      stmt.groupby || stmt.having || !Array.isArray(stmt.columns) ||
      stmt.columns.length < 2 || stmt.columns.length > 3 || selectCount !== stmt.columns.length + 1) return;
  const fields: Record<string, string> = {};
  const countUnits: ("household" | "account")[] = [];
  for (const item of stmt.columns) {
    const sub = item.expr?.ast;
    const alias = String(item.as ?? "").toLowerCase();
    if (!isNode(sub) || !/^[a-z_]\w{0,62}$/.test(alias) || Object.values(fields).includes(alias)) return;
    if (scalarCount(sub) && !sub.where && Array.isArray(sub.from) &&
        String(sub.from[0].table).toLowerCase() === "v_households") {
      if (fields.household_count) return;
      fields.household_count = alias;
      countUnits.push("household");
    } else {
      const sum = directProjection(sub);
      if (!sum || sum.population_household_id || sum.grouped_by || sum.account_scope !== "active") return;
      const keys = Object.keys(sum.verified_columns);
      if (keys.length !== 1) return;
      const key = keys[0]!;
      if (!["total_aum", "account_count", "household_count"].includes(key) || Object.hasOwn(fields, key)) return;
      fields[key] = alias;
      if (key === "account_count") countUnits.push("account");
      if (key === "household_count") countUnits.push("household");
    }
  }
  if (fields.total_aum && countUnits.length > 0) {
    return {
      account_scope: "active", verified_columns: fields,
      ...(countUnits.length === 1 ? { count_unit: countUnits[0] } : {}),
      combined_aum: true,
    };
  }
}

function directProjection(stmt: AstNode): WarehouseProjection | undefined {
  if (!Array.isArray(stmt.from) || !Array.isArray(stmt.columns) ||
      stmt.with || stmt._next || stmt.having || stmt.window ||
      (isNode(stmt.distinct) && stmt.distinct.type)) return;
  const from = stmt.from as AstNode[];
  const base = from.find(ref => /^v_(accounts|position_history)$/i.test(String(ref.table)));
  const join = base && householdJoin(from, base);
  if (!join) return;
  const historical = String(base.table).toLowerCase() === "v_position_history";
  const fields: Record<string, string> = {};
  const proof: WarehouseProjection = {
    account_scope: historical ? "historical" : "active", verified_columns: fields,
  };

  let active = false;
  let someCustodians = false;
  function filters(node: unknown): boolean {
    if (!isNode(node) || node.type !== "binary_expr") return false;
    if (node.operator === "AND") return filters(node.left) && filters(node.right);
    const [col, value] = columnName(node.left) ? [node.left, node.right] : [node.right, node.left];
    const key = columnName(col);
    if (!isNode(value)) return false;
    if (historical && key === "as_of_date") {
      if (node.operator === "=" && !proof.as_of_date) {
        proof.as_of_date = snapshotDate(value);
        return !!proof.as_of_date;
      }
      // A list or range is not itself a single-date certificate.
      if (node.operator === "IN" || node.operator === "BETWEEN") {
        return value.type === "expr_list" && Array.isArray(value.value) && value.value.every(snapshotDate);
      }
      return ["<", ">", "<=", ">="].includes(String(node.operator)) && !!snapshotDate(value);
    }
    if (!historical && key === "custodian" && node.operator === "IN" && value.type === "expr_list") {
      return someCustodians = items(value.value).every(name => isNode(name) && name.type === "single_quote_string");
    }
    const literal = textTest(node)?.[1];
    if (literal === undefined) return false;
    if (key === "status" && !historical && literal === "active") active = true;
    else if (key === "custodian" && !historical) someCustodians = true;
    else if (key === "household_id" && !proof.population_household_id && /^hh_[\w-]+$/.test(literal))
      proof.population_household_id = literal;
    else if (historical && key === "symbol" && !proof.symbol && /^[\w.-]+$/.test(literal)) proof.symbol = literal;
    else if (historical && key === "account_id" && !proof.account_id && /^acct_[\w-]+$/.test(literal)) proof.account_id = literal;
    else return false;
    return true;
  }
  if ((stmt.where && !filters(stmt.where)) || (!historical && !active && !join.active)) return;
  // Only WHERE removes the empty row of a household without an active account.
  const emptyRows = join.unmatched && !active;

  const selected = stmt.columns as AstNode[];
  const group = isNode(stmt.groupby) ? stmt.groupby.columns : stmt.groupby ?? [];
  if (!Array.isArray(group)) return;
  const groups = new Set<string>();
  for (const item of group) {
    const expr = isNode(item) && item.type === "number" ? selected[Number(item.value)-1]?.expr : item;
    const key = columnName(expr);
    if (!key || (historical ? !/^(as_of_date|household_id|account_id|symbol|name)$/.test(key) : key !== "custodian")) return;
    groups.add(key);
  }
  // Each named custodian's own row is complete. Without the grouping, the
  // same filter would leave one partial total that reads like the whole book.
  if (groups.has("custodian") ? emptyRows : someCustodians) return;

  const aliases = new Set<string>();
  const countUnits: ("account" | "household" | "position")[] = [];
  let aggregate = false;
  for (const item of selected) {
    const expr = !historical && exactSum(item.expr) || uncastCount(item.expr);
    if (!isNode(expr)) return;
    const direct = columnName(expr);
    const alias = String(item.as ?? outputName(item.expr)).toLowerCase();
    // Postgres truncates identifiers at 63 bytes. Never certify a collision.
    if (!/^[a-z_]\w{0,62}$/.test(alias) || aliases.has(alias)) return;
    aliases.add(alias);
    let key: string;
    if (direct) {
      if (!historical && direct !== "custodian") return;
      if (!/^(custodian|as_of_date|household_id|account_id|position_id|symbol|market_value|cost_basis|market_price|quantity|name)$/.test(direct)) return;
      key = direct === "name" ? "household_name" : direct;
    } else {
      if (expr.type !== "aggr_func" || expr.filter || expr.over || !isNode(expr.args)) return;
      aggregate = true;
      const operand = expr.name === "SUM" && !historical ? sumOperand(expr.args.expr) : columnName(expr.args.expr);
      if (expr.name === "SUM" && !expr.args.distinct && operand) {
        if (historical ? !/^(market_value|cost_basis|quantity)$/.test(operand) : !/^(market_value|cash_balance)$/.test(operand)) return;
        key = historical ? operand : operand === "cash_balance" ? "total_cash_balance" : "total_aum";
      } else if (expr.name === "COUNT") {
        let unit: "account" | "household" | "position";
        if (isNode(expr.args.expr) && expr.args.expr.type === "star") {
          if (emptyRows) return;
          unit = historical ? "position" : "account";
        } else if (!historical && expr.args.distinct && operand === "household_id") unit = "household";
        else if (!historical && operand === "account_id") unit = "account";
        else return;
        key = unit + "_count";
        countUnits.push(unit);
      } else return;
    }
    if (Object.hasOwn(fields, key)) return;
    fields[key] = alias;
  }
  if (countUnits.length === 1) proof.count_unit = countUnits[0];
  if (!historical) {
    if (!aggregate || groups.has("custodian") !== !!fields.custodian) return;
    // Cash is certified beside the total that contains it, never as a total.
    if (fields.total_cash_balance && !fields.total_aum) return;
    if (fields.custodian) proof.grouped_by = "custodian";
    if (fields.total_aum && countUnits.length > 0) proof.combined_aum = true;
  } else {
    if (!proof.as_of_date && (!fields.as_of_date || (aggregate && !groups.has("as_of_date")))) return;
    for (const key of groups) {
      if (!fields[key === "name" ? "household_name" : key]) return;
    }
    // Do not silently treat a subset of positions as the entire snapshot.
    if (countUnits.length > 0 && (proof.symbol || proof.account_id || [...groups].some(k => k !== "as_of_date"))) return;
    if (aggregate && fields.quantity && !(fields.symbol || proof.symbol)) return;
  }
  return proof;
}

/** Date-qualified position history is never current portfolio evidence. */
export function warehouseAccountScope(sql: string) {
  if (/\bv_position_history\b/i.test(sql)) return warehouseProjection(sql)?.account_scope ?? "unproven";
  if (!/\bv_(?:accounts|positions)\b/i.test(sql)) return undefined;
  if ((sql.match(/\bselect\b/gi) ?? []).length !== 1) return "unproven";
  const parsed = parser.astify(sql, PARSE_OPTS);
  const stmt: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!isNode(stmt) || !Array.isArray(stmt.from) || stmt.with || stmt._next) return "unproven";
  const from = stmt.from as AstNode[];
  const account = from.find(x => String(x.table).toLowerCase() === "v_accounts");
  if (!account) return "unproven";
  const alias = account.as ?? account.table;
  function required(expr: unknown, predicate:(a:AstNode,b:AstNode)=>boolean): boolean {
    if (!isNode(expr) || expr.type !== "binary_expr") return false;
    if (expr.operator === "AND") return required(expr.left,predicate) || required(expr.right,predicate);
    return expr.operator === "=" && isNode(expr.left) && isNode(expr.right) &&
      (predicate(expr.left,expr.right) || predicate(expr.right,expr.left));
  }
  if (!required(stmt.where,(col,value)=>columnName(col)==="status" &&
      (col.table===alias || (from.length===1 && !col.table)) &&
      value.type==="single_quote_string" && value.value==="active")) return "unproven";
  if (from.length===1) return "active";
  const positions=from.find(x=>String(x.table).toLowerCase()==="v_positions");
  if (positions && from.length===2 && from[1]!.join==="INNER JOIN" &&
      required(from[1]!.on,(a,b)=>columnName(a)==="account_id" && columnName(b)==="account_id" &&
        a.table===alias && b.table===(positions.as ?? positions.table))) return "active";
  return "unproven";
}
