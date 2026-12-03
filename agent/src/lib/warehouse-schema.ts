import type { Pool } from "pg";
import { ALLOWED_TABLES } from "./sql-guard.js";
import { ALLOWED_ADVISOR_VIEWS } from "../advisor/sql-guard-pg.js";
import { withTenantContext, type TenantContext } from "../db/client.js";
import { queryRowsParams } from "./duckdb.js";

interface Column extends Record<string, unknown> {
  relation: string;
  column_name: string;
}

function describe(rows: Column[]): string {
  const relations = Map.groupBy(rows, (row) => row.relation);
  return [...relations].map(([relation, columns]) =>
    `${relation} (${columns.map((column) => column.column_name).join(", ")})`).join("; ");
}

const maxAgeMs = 5 * 60_000;
type Cached = { expires: number; description: Promise<string> };
let local: Cached | undefined;
const advisor = new WeakMap<Pool, Cached>();

export function warehouseSchema(context?: { pool: Pool; tenant: TenantContext }): Promise<string> {
  const current = context ? advisor.get(context.pool) : local;
  if (current && current.expires > Date.now()) return current.description;

  const description = context
    ? withTenantContext(context.pool, context.tenant, async (client) => {
        const { rows } = await client.query<Column>(`
          SELECT table_name AS relation, column_name
          FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
          ORDER BY table_name, ordinal_position`, [[...ALLOWED_ADVISOR_VIEWS]]);
        return describe(rows);
      }, { readOnly: true, statementTimeoutMs: 1_000 })
    : readDuckDbSchema();
  const cached: Cached = { expires: Date.now() + maxAgeMs, description };
  const recover = () => {
    cached.expires = Date.now() + 20_000;
    return "";
  };
  cached.description = description.catch(recover);
  if (context) advisor.set(context.pool, cached);
  else local = cached;
  return cached.description;
}

async function readDuckDbSchema(): Promise<string> {
  const relations = [...ALLOWED_TABLES];
  const rows = await queryRowsParams(`
    SELECT table_schema || '.' || table_name AS relation, column_name
    FROM information_schema.columns
    WHERE table_schema || '.' || table_name IN (${relations.map((_, i) => `$${i + 1}`).join(", ")})
    ORDER BY relation, ordinal_position`, relations);
  return describe(rows as Column[]);
}
