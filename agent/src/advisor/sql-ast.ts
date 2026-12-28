/** Helpers over the untyped syntax tree returned by node-sql-parser. */
export type AstNode = Record<string, unknown>;

export function isNode(value: unknown): value is AstNode {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const items = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

/** The name of a table, alias, qualifier or function, whichever way the parser wrapped it. */
export function label(value: unknown): string | undefined {
  if (typeof value === "string") return value.toLowerCase();
  if (isNode(value)) return label(Array.isArray(value.name) ? value.name.at(-1) : value.value ?? value.name);
}

export function columnName(node: unknown): string | undefined {
  if (!isNode(node) || node.type !== "column_ref") return undefined;
  const column = node.column;
  if (typeof column === "string") return column.toLowerCase();
  if (isNode(column) && isNode(column.expr) && typeof column.expr.value === "string") return column.expr.value.toLowerCase();
  return undefined;
}

/** The name Postgres gives an unaliased column. A cast keeps the name of what it converts. */
export function outputName(expr: unknown): string | undefined {
  if (!isNode(expr)) return;
  return expr.type === "cast" ? outputName(expr.expr) : columnName(expr) ?? label(expr.name);
}
