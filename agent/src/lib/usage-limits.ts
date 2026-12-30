import type { TenantContext } from "../db/client.js";

/**
 * Per-user and global spend limits, enforced before a turn starts.
 *
 * - Turns per user per rolling hour (default 20).
 * - Tokens per user per UTC day, and tokens across all users per UTC day.
 *   Tokens are input + output + cache reads + cache writes, the same
 *   "working tokens" the agent loop budgets per turn.
 *
 * Personal mode uses the local limiter. Advisor mode reserves a turn in
 * Postgres before calling the provider. The provider spend cap remains
 * necessary because token usage is known only after a model call.
 */

export interface LimitConfig {
  turnsPerHour: number;
  userTokensPerDay: number;
  globalTokensPerDay: number;
}

export type LimitReason = "turns_per_hour" | "user_tokens_per_day" | "global_tokens_per_day";
export interface UsageReservation {
  allowed: true;
  cancelBeforeStart(): void | Promise<void>;
  record(tokens: number, complete: boolean): void | Promise<void>;
}
export type LimitDecision = UsageReservation
  | { allowed: false; reason: LimitReason; retryAfterSeconds: number; message: string };

export interface UsageGate {
  reserve(userId: string, tenant?: TenantContext): LimitDecision | Promise<LimitDecision>;
}

export const HOUR_MS = 60 * 60 * 1000;

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function secondsUntilNextUtcDay(now: number): number {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
}

export function refused(reason: LimitReason, now: number, hourly?: { oldest: number; limit: number }): LimitDecision {
  if (hourly) {
    const retryAfterSeconds = Math.max(1, Math.ceil((hourly.oldest + HOUR_MS - now) / 1000));
    return { allowed: false, reason, retryAfterSeconds,
      message: `You've sent ${hourly.limit} questions in the last hour. Try again in ${Math.ceil(retryAfterSeconds / 60)} minutes.` };
  }
  return { allowed: false, reason, retryAfterSeconds: secondsUntilNextUtcDay(now),
    message: reason === "global_tokens_per_day"
      ? "The demo has used its model budget for today. Please try again tomorrow."
      : "You've used today's token budget. It resets at midnight UTC." };
}

export class UsageLimiter implements UsageGate {
  private turns = new Map<string, { at: number }[]>();
  private userTokens = new Map<string, { day: string; tokens: number }>();
  private global = { day: "", tokens: 0 };

  constructor(private readonly config: LimitConfig) {}

  reserve(userId: string): LimitDecision {
    return this.begin(userId);
  }

  /** Checks the limits and, when allowed, counts the turn as started. */
  begin(userId: string, now = Date.now()): LimitDecision {
    const day = utcDay(now);
    if (this.global.day !== day) this.global = { day, tokens: 0 };
    if (this.global.tokens >= this.config.globalTokensPerDay) {
      return refused("global_tokens_per_day", now);
    }
    const used = this.userTokens.get(userId);
    if (used && used.day === day && used.tokens >= this.config.userTokensPerDay) {
      return refused("user_tokens_per_day", now);
    }
    const recent = (this.turns.get(userId) ?? []).filter((t) => now - t.at < HOUR_MS);
    if (recent.length >= this.config.turnsPerHour) {
      return refused("turns_per_hour", now, { oldest: recent[0]!.at, limit: this.config.turnsPerHour });
    }
    const reservation = { at: now };
    recent.push(reservation);
    this.turns.set(userId, recent);
    // A duplicate or unavailable idempotency reservation never starts a turn.
    // Remove just this slot even if another request arrived in the same millisecond.
    return { allowed: true, record: tokens => this.record(userId, tokens), cancelBeforeStart: () => {
      const active = this.turns.get(userId);
      const index = active?.indexOf(reservation) ?? -1;
      if (active && index >= 0) active.splice(index, 1);
    } };
  }

  /** Records what a finished (or failed) turn actually used. */
  record(userId: string, tokens: number, now = Date.now()): void {
    if (!(tokens > 0)) return;
    const day = utcDay(now);
    const used = this.userTokens.get(userId);
    this.userTokens.set(userId, { day, tokens: (used?.day === day ? used.tokens : 0) + tokens });
    if (this.global.day !== day) this.global = { day, tokens: 0 };
    this.global.tokens += tokens;
  }
}
