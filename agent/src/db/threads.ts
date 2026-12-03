import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { TENANT_FILTER, withTenantContext, type TenantContext } from "./client.js";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";

interface Thread {
  id: string;
  title: string;
  updatedAt: Date;
}

interface ThreadMessage {
  role: "user" | "assistant";
  content: string;
  traceId: string | null;
}

export class ThreadBusyError extends Error {}
export class ThreadNotFoundError extends Error {}

const summaryFields = 'thread_id AS id, title, updated_at AS "updatedAt"';
const timeout = { statementTimeoutMs: 2_000 };

export function listThreads(pool: Pool, tenant: TenantContext) {
  return withTenantContext(pool, tenant, async (client) => (await client.query<Thread>(
    `SELECT ${summaryFields} FROM threads WHERE ${TENANT_FILTER} ORDER BY updated_at DESC LIMIT 100`,
  )).rows, timeout);
}

export function createThread(pool: Pool, tenant: TenantContext) {
  return withTenantContext(pool, tenant, async (client) => (await client.query<Thread>(
    `INSERT INTO threads (thread_id, firm_id, advisor_id) VALUES ($1,$2,$3)
     RETURNING ${summaryFields}`, [randomUUID(), tenant.firmId, tenant.advisorId],
  )).rows[0]!, timeout);
}

async function messages(client: PoolClient, id: string, maxTurns: number): Promise<ThreadMessage[]> {
  const { rows } = await client.query<ThreadMessage>(`
    SELECT role, content, trace_id AS "traceId" FROM (
      SELECT role, content, trace_id, turn FROM thread_messages
      WHERE thread_id = $1 AND ${TENANT_FILTER} ORDER BY turn DESC, role LIMIT $2
    ) recent ORDER BY turn, role DESC`, [id, maxTurns * 2]);
  return rows;
}

export function getThread(pool: Pool, tenant: TenantContext, id: string) {
  return withTenantContext(pool, tenant, async (client) => {
    const thread = (await client.query<Thread>(`SELECT ${summaryFields} FROM threads WHERE thread_id = $1 AND ${TENANT_FILTER}`, [id])).rows[0];
    return thread ? { ...thread, messages: await messages(client, id, 100) } : null;
  }, timeout);
}

/** Reserve a turn before invoking the model. The lease expires if the process disappears. */
export function beginThreadTurn(pool: Pool, tenant: TenantContext, id: string, traceId: string,
  messageLength: number, leaseMs: number): Promise<BetaMessageParam[]> {
  return withTenantContext(pool, tenant, async (client) => {
    const claimed = await client.query(`
      UPDATE threads SET active_turn = $2, active_until = now() + $3::int * interval '1 millisecond'
      WHERE thread_id = $1 AND ${TENANT_FILTER} AND (active_turn IS NULL OR active_until <= now())`, [id, traceId, leaseMs]);
    if (!claimed.rowCount) {
      const visible = await client.query(`SELECT 1 FROM threads WHERE thread_id = $1 AND ${TENANT_FILTER}`, [id]);
      if (!visible.rowCount) throw new ThreadNotFoundError();
      throw new ThreadBusyError();
    }
    const history = await messages(client, id, 20);
    let chars = messageLength;
    let start = history.length;
    while (start >= 2) {
      const pairLength = history[start - 1]!.content.length + history[start - 2]!.content.length;
      if (chars + pairLength > 64_000) break;
      chars += pairLength;
      start -= 2;
    }
    return history.slice(start).map(({ role, content }) => ({ role, content }));
  }, timeout);
}

/** The fenced update prevents a timed-out worker from writing after another worker takes over. */
export async function finishThreadTurn(pool: Pool, tenant: TenantContext, id: string, traceId: string,
  completed?: { question: string; answer: string }): Promise<void> {
  await withTenantContext(pool, tenant, async (client) => {
    if (!completed) {
      await client.query(`UPDATE threads SET active_turn = NULL, active_until = NULL WHERE thread_id = $1 AND ${TENANT_FILTER} AND active_turn = $2`, [id, traceId]);
      return;
    }
    const { rows } = await client.query<{ turn: number }>(`
      UPDATE threads SET active_turn = NULL, active_until = NULL, updated_at = now(),
        title = CASE WHEN next_turn = 0 THEN $3 ELSE title END, next_turn = next_turn + 1
      WHERE thread_id = $1 AND ${TENANT_FILTER} AND active_turn = $2
      RETURNING next_turn - 1 AS turn`, [id, traceId, Array.from(completed.question.trim()).slice(0, 72).join("")]);
    if (!rows[0]) throw new ThreadBusyError();
    await client.query(`INSERT INTO thread_messages (thread_id, firm_id, advisor_id, turn, role, content, trace_id)
      VALUES ($1,$2,$3,$4,'user',$5,NULL), ($1,$2,$3,$4,'assistant',$6,$7)`,
      [id, tenant.firmId, tenant.advisorId, rows[0].turn, completed.question, completed.answer, traceId]);
  }, timeout);
}
