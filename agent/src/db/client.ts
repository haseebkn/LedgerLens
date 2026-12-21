import { toolSignal } from "../lib/tool-signal.js";
import { Client, Pool, type PoolClient, type PoolConfig } from "pg";

/**
 * Multi-tenant Postgres client with transaction-scoped Row-Level Security.
 *
 * Every tenant query runs inside a transaction that sets `app.firm_id` and
 * `app.advisor_id` via parameterized `set_config(..., true)` (local to that
 * transaction only, so pooled connections can never leak tenant context).
 *
 * When DB_APP_ROLE / DB_RO_ROLE are configured (e.g. Docker/CI running as the
 * `postgres` superuser), `SET LOCAL ROLE` drops superuser privileges for the
 * transaction so Postgres strictly enforces RLS policies and view-only grants.
 */

export interface TenantContext {
  firmId: string;
  advisorId: string;
}

// Keep reads scoped when a local operator connects with a maintenance role.
export const TENANT_FILTER = "firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true)";

export interface TenantQueryOptions {
  readOnly?: boolean;
  statementTimeoutMs?: number;
  role?: string;
}

const ROLE_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;

let defaultPool: Pool | null = null;

export function createPool(connectionString: string, extra?: PoolConfig): Pool {
  return new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...extra,
  });
}

export function getPool(): Pool {
  if (!defaultPool) {
    const url = process.env.DATABASE_URL?.trim();
    if (!url) {
      throw new Error("DATABASE_URL is required for Postgres advisor operations");
    }
    defaultPool = createPool(url);
  }
  return defaultPool;
}

export async function closePool(pool?: Pool): Promise<void> {
  const target = pool ?? defaultPool;
  if (!pool) defaultPool = null;
  if (target) await target.end();
}

// Use a separate control connection. A cancelled query may occupy the last
// application pool slot. Keep its transaction leased until cancellation settles.
async function cancelStatement(pool: Pool, pid: number): Promise<void> {
  const control = new Client({ ...pool.options, password: pool.options.password,
    connectionTimeoutMillis: 2000, query_timeout: 2000 });
  try {
    await control.connect();
    await control.query("SELECT pg_cancel_backend($1)", [pid]);
  } finally {
    await control.end();
  }
}

/**
 * Runs `fn` inside a Postgres transaction scoped to `ctx.firmId` and
 * `ctx.advisorId` for Row-Level Security. Automatically rolls back on error.
 */
export async function withTenantContext<T>(
  pool: Pool,
  ctx: TenantContext,
  fn: (client: PoolClient) => Promise<T>,
  options: TenantQueryOptions = {},
): Promise<T> {
  if (!ctx.firmId.trim() || !ctx.advisorId.trim()) {
    throw new Error("TenantContext requires non-empty firmId and advisorId");
  }

  const role = options.role ?? process.env.DB_APP_ROLE;
  if (role && !ROLE_NAME_RE.test(role)) {
    throw new Error(`Invalid Postgres role name: ${role}`);
  }

  const signal = toolSignal.getStore();
  signal?.throwIfAborted();
  const client = await pool.connect();
  let onAbort: (() => void) | undefined;
  let cancellation: Promise<void> | undefined;
  let discarded = false;
  try {
    signal?.throwIfAborted();
    await client.query(options.readOnly ? "BEGIN TRANSACTION READ ONLY" : "BEGIN");
    if (role) {
      await client.query(`SET LOCAL ROLE ${role}`);
    }
    // FORCE ROW LEVEL SECURITY still exempts superusers and BYPASSRLS roles.
    // Check the effective role after SET LOCAL ROLE, on this connection.
    const context = await client.query<{ enforces_rls: boolean; pid: number }>(
      `SELECT set_config('app.firm_id', $1, true), set_config('app.advisor_id', $2, true),
              NOT (rolsuper OR rolbypassrls) AS enforces_rls, pg_backend_pid() AS pid
       FROM pg_catalog.pg_roles WHERE rolname = current_user`,
      [ctx.firmId, ctx.advisorId],
    );
    if (context.rows[0]?.enforces_rls !== true) {
      throw new Error("Advisor queries require a Postgres role subject to row-level security. Configure DB_APP_ROLE and DB_RO_ROLE.");
    }
    if (options.statementTimeoutMs && Number.isInteger(options.statementTimeoutMs) && options.statementTimeoutMs > 0) {
      await client.query("SELECT set_config('statement_timeout', $1, true)", [`${options.statementTimeoutMs}ms`]);
    }
    signal?.throwIfAborted();
    if (signal) {
      const pid = context.rows[0].pid;
      onAbort = () => {
        cancellation = cancelStatement(pool, pid).catch(() => {
          discarded = true;
          client.release(true);
        });
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    // Multi-statement tools can be between queries when the cancel arrives.
    const scoped = signal ? new Proxy(client, {
      get(target, key) {
        if (key === "query") {
          signal.throwIfAborted();
          return target.query.bind(target);
        }
        return Reflect.get(target, key, target);
      },
    }) : client;
    const result = await fn(scoped);
    signal?.throwIfAborted();
    // Once the commit starts it must run to a known outcome.
    if (onAbort) signal!.removeEventListener("abort", onAbort);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    if (onAbort) signal!.removeEventListener("abort", onAbort);
    await cancellation;
    if (!discarded) {
      try { await client.query("ROLLBACK"); }
      catch {
        // Transaction-local tenant state is unknown. Never lend this connection again.
        discarded = true;
        client.release(true);
      }
    }
    throw err;
  } finally {
    if (!discarded) client.release();
  }
}
