import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { TENANT_FILTER, withTenantContext, type TenantContext } from "./client.js";
import { HOUR_MS, refused, utcDay, type LimitConfig, type LimitDecision, type UsageGate } from "../lib/usage-limits.js";

// Every admission and settlement takes the same lock first. No database
// transaction stays open while streaming or waiting for a model response.
async function lockBudget(client: PoolClient) {
  const { rows } = await client.query<{ day: string; tokens: string }>(
    `SELECT to_char(usage_day, 'YYYY-MM-DD') AS day, tokens FROM model_usage_global WHERE singleton FOR UPDATE`);
  if (!rows[0]) throw new Error("Missing shared model budget");
  return rows[0];
}

export class PostgresUsageLimiter implements UsageGate {
  constructor(private readonly pool: Pool, private readonly limits: LimitConfig,
              private readonly reservationTokens: number) {}

  // Each advisor has one unique auth_subject. Use the resolved tenant so
  // that aliases for the same account cannot create independent allowances.
  async reserve(_userId: string, tenant?: TenantContext): Promise<LimitDecision> {
    if (!tenant) throw new Error("Shared usage requires an advisor session");
    const id = randomUUID();
    const amount = this.reservationTokens;
    return withTenantContext<LimitDecision>(this.pool, tenant, async client => {
      const budget = await lockBudget(client);
      // Take the database clock after acquiring the lock, including at midnight.
      const clock = await client.query<{ ms: string }>("SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms");
      const now = Number(clock.rows[0]!.ms);
      const day = utcDay(now);
      const total = budget.day === day ? Number(budget.tokens) : 0;
      if (total + amount > this.limits.globalTokensPerDay) return refused("global_tokens_per_day", now);

      const start = new Date(day + "T00:00:00Z");
      const cutoff = new Date(now - HOUR_MS);
      // Retain the prior day's last hour for the rolling limit across midnight.
      await client.query(`DELETE FROM advisor_model_usage WHERE ${TENANT_FILTER}
        AND started_at < LEAST($1::timestamptz, $2::timestamptz)`, [start, cutoff]);
      const { rows } = await client.query<{ tokens: string; turns: number; oldest: Date | null }>(
        `SELECT coalesce(sum(tokens) FILTER (WHERE started_at >= $1), 0) AS tokens,
                (count(*) FILTER (WHERE started_at > $2))::int AS turns,
                min(started_at) FILTER (WHERE started_at > $2) AS oldest
         FROM advisor_model_usage WHERE ${TENANT_FILTER}`, [start, cutoff]);
      const usage = rows[0]!;
      if (Number(usage.tokens) + amount > this.limits.userTokensPerDay) return refused("user_tokens_per_day", now);
      if (usage.turns >= this.limits.turnsPerHour) {
        return refused("turns_per_hour", now, { oldest: usage.oldest!.getTime(), limit: this.limits.turnsPerHour });
      }

      await client.query("UPDATE model_usage_global SET usage_day=$1, tokens=$2 WHERE singleton", [day, total + amount]);
      await client.query(`INSERT INTO advisor_model_usage (firm_id, advisor_id, reservation_id, started_at, tokens)
        VALUES ($1,$2,$3,$4,$5)`, [tenant.firmId, tenant.advisorId, id, new Date(now), amount]);
      return {
        allowed: true,
        cancelBeforeStart: () => this.finish(tenant, id, day, null),
        record: (tokens, complete) => this.finish(tenant, id, day, complete ? tokens : Math.max(tokens, amount)),
      };
    }, { statementTimeoutMs: 3000 });
  }

  private async finish(tenant: TenantContext, id: string, day: string, tokens: number | null) {
    if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 0)) throw new Error("Invalid token usage");
    await withTenantContext(this.pool, tenant, async client => {
      const budget = await lockBudget(client);
      const predicate = `WHERE ${TENANT_FILTER} AND reservation_id=$1 AND NOT settled`;
      const result = tokens === null
        ? await client.query(`DELETE FROM advisor_model_usage ${predicate}`, [id])
        : await client.query(`UPDATE advisor_model_usage SET tokens=$2, settled=true ${predicate}`, [id, tokens]);
      // Idempotent across retries. Charge usage to the day of admission,
      // even if the previous day's response finishes after a new day starts.
      if (result.rowCount === 1 && budget.day === day) {
        await client.query("UPDATE model_usage_global SET tokens=tokens+$1 WHERE singleton",
          [(tokens ?? 0) - this.reservationTokens]);
      }
    }, { statementTimeoutMs: 3000 });
  }
}
