import pkg from "node-sql-parser";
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
  "v_meeting_notes",
  "v_emails",
  "v_calendar_events",
  "v_tasks",
  "v_proposals",
  "v_audit_log",
]);

const BANNED_PG_PATTERN =
  /\b(pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|pg_sleep|dblink|lo_import|lo_export|copy|set_config|current_setting|pg_catalog|information_schema)\w*/i;

const DEFAULT_ROW_LIMIT = 200;
const MAX_ROW_LIMIT = 1000;

export interface PgGuardResult {
  ok: boolean;
  sql?: string;
  reason?: string;
}

type AstNode = Record<string, unknown>;
function isNode(value: unknown): value is AstNode {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

export function guardPgSql(sqlInput: string): PgGuardResult {
  const sql = sqlInput.trim().replace(/;+\s*$/g, "");
  if (!sql) return { ok: false, reason: "SQL query cannot be empty." };

  if (BANNED_PG_PATTERN.test(blankStringLiterals(sql))) {
    return {
      ok: false,
      reason: "Query references a disallowed Postgres function or system catalog. Query allowlisted views only.",
    };
  }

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

  const finalSql = hasExplicitLimit(stmt as unknown as AstNode) ? sql : `${sql}\nLIMIT ${DEFAULT_ROW_LIMIT}`;
  return { ok: true, sql: finalSql };
}

function columnName(node: unknown): string | undefined {
  if (!isNode(node) || node.type !== "column_ref") return undefined;
  const column = node.column;
  if (typeof column === "string") return column.toLowerCase();
  if (isNode(column) && isNode(column.expr) && typeof column.expr.value === "string") return column.expr.value.toLowerCase();
  return undefined;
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
