import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { TENANT_FILTER, withTenantContext, type TenantContext } from "./client.js";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { AgentStreamEvent } from "../streaming-types.js";
import { mapProposalRow } from "../advisor/proposals.js";
import { threadHistory, type SavedToolResult } from "../lib/thread-evidence.js";
import { liveComputedResultIds } from "./computed-results.js";
import { extractRowIdsFromToolResult } from "../lib/citations.js";

interface Thread {
  id: string;
  title: string;
  updatedAt: Date;
}

interface ThreadMessage {
  role: "user" | "assistant";
  content: string;
  traceId: string | null;
  events: AgentStreamEvent[];
  results: SavedToolResult[];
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

async function messages(client: PoolClient, id: string, maxTurns: number, forDisplay: boolean): Promise<ThreadMessage[]> {
  const { rows } = await client.query<ThreadMessage>(`
    SELECT role, content, trace_id AS "traceId", events, results FROM (
      SELECT role, content, trace_id, turn,
        ${forDisplay ? "display_events" : "'[]'::jsonb"} AS events,
        ${forDisplay ? "'[]'::jsonb" : "tool_results"} AS results FROM thread_messages
      WHERE thread_id = $1 AND ${TENANT_FILTER} ORDER BY turn DESC, role LIMIT $2
    ) recent ORDER BY turn, role DESC`, [id, maxTurns * 2]);
  return rows;
}

export function getThread(pool: Pool, tenant: TenantContext, id: string) {
  return withTenantContext(pool, tenant, async (client) => {
    const thread = (await client.query<Thread>(`SELECT ${summaryFields} FROM threads WHERE thread_id = $1 AND ${TENANT_FILTER}`, [id])).rows[0];
    if (!thread) return null;
    const saved = await messages(client, id, 100, true);
    const ids = saved.flatMap(m => m.events.flatMap(e => e.type === "proposal_created" ? [e.proposal.proposalId] : []));
    if (ids.length) {
      const { rows } = await client.query(`
        SELECT p.*, h.name AS household_name FROM proposals p
        JOIN households h ON p.household_id = h.household_id
        WHERE p.proposal_id = ANY($1::text[]) AND p.firm_id = $2 AND p.advisor_id = $3
          AND h.firm_id = p.firm_id AND h.advisor_id = p.advisor_id`, [ids, tenant.firmId, tenant.advisorId]);
      const proposals = new Map(rows.map(r => [r.proposal_id, mapProposalRow(r)]));
      for (const m of saved) {
        m.events = m.events.filter(e => e.type !== "proposal_created" || proposals.has(e.proposal.proposalId));
        for (const e of m.events) {
          if (e.type === "proposal_created") e.proposal = proposals.get(e.proposal.proposalId)!;
        }
      }
    }
    return { ...thread, messages: saved.map(({ role, content, traceId, events }) => ({role, content, traceId, events})) };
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
    const previous = await messages(client, id, 20, false);
    const computed = new Map<SavedToolResult, string[]>();
    for (const message of previous) {
      for (const result of message.results) {
        const ids = extractRowIdsFromToolResult(result.content).filter(id => id.startsWith("computed_"));
        if (ids.length) computed.set(result, ids);
      }
    }
    if (computed.size) {
      // A follow-up should request the tool again if the source drawer can no longer open its snapshot.
      const ids = [...new Set([...computed.values()].flat())];
      const live = await liveComputedResultIds(client, tenant, ids);
      // An expired portfolio must not make an older profile current again.
      // Walk backwards so later fresh evidence remains available. Drop an
      // overlapping lookup as a unit rather than changing its list totals.
      const stale = new Set<string>();
      let unknownOwner = false;
      for (const message of [...previous].reverse()) {
        const retained: SavedToolResult[] = [];
        for (const r of [...message.results].reverse()) {
          const missing = (computed.get(r) ?? []).filter(id => !live.has(id));
          const portfolio = r.name === "prepare_portfolio_review" || missing.some(id=>id.startsWith("computed_review_"));
          if (portfolio || r.name === "get_client_profile" || r.name === "find_clients") {
            const owners = extractRowIdsFromToolResult(r.content).filter(id => id.startsWith("hh_"));
            if (portfolio && missing.length) {
              if (!owners.length) unknownOwner = true;
              owners.forEach(id => stale.add(id));
            }
            if (unknownOwner || (stale.size && (!owners.length || owners.some(id => stale.has(id))))) continue;
          }
          if (!missing.length) retained.push(r);
        }
        message.results = retained.reverse();
      }
    }
    return threadHistory(previous, messageLength);
  }, timeout);
}

/**
 * Extend a running turn's lease. Returns false when the turn no longer holds
 * it: it finished, or it stalled past its lease and another turn took over.
 */
export function renewThreadTurn(pool: Pool, tenant: TenantContext, id: string, traceId: string,
  leaseMs: number): Promise<boolean> {
  return withTenantContext(pool, tenant, async (client) => {
    const renewed = await client.query(`
      UPDATE threads SET active_until = now() + $3::int * interval '1 millisecond'
      WHERE thread_id = $1 AND ${TENANT_FILTER} AND active_turn = $2`, [id, traceId, leaseMs]);
    return Boolean(renewed.rowCount);
  }, timeout);
}

/** The fenced update prevents a timed-out worker from writing after another worker takes over. */
export async function finishThreadTurn(pool: Pool, tenant: TenantContext, id: string, traceId: string,
  completed?: { question: string; answer: string; events?: AgentStreamEvent[]; results?: SavedToolResult[] }): Promise<void> {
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
    await client.query(`INSERT INTO thread_messages (thread_id, firm_id, advisor_id, turn, role, content, trace_id, display_events, tool_results)
      VALUES ($1,$2,$3,$4,'user',$5,NULL,'[]','[]'), ($1,$2,$3,$4,'assistant',$6,$7,$8::jsonb,$9::jsonb)`,
      [id, tenant.firmId, tenant.advisorId, rows[0].turn, completed.question, completed.answer, traceId,
       JSON.stringify(completed.events ?? []), JSON.stringify(completed.results ?? [])]);
  }, timeout);
}
