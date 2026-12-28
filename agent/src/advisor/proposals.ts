import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod/v4";
import { withTenantContext, type TenantContext } from "../db/client.js";
import { embedTexts, toPgVectorLiteral } from "../db/embeddings.js";
import { resolveHousehold } from "./queries.js";

/**
 * Governance boundary for all advisor write intents (Plan 3.3).
 *
 * Invariant: NO agent tool writes to households, tasks, or emails directly.
 * Agent tools only call `createProposal`, which inserts a `status = 'pending'`
 * row into `proposals`. Client data changes ONLY inside `decideProposal(...,
 * "approve")`, which applies the diff atomically and appends an immutable
 * entry to `audit_log`.
 */

export const CrmUpdateFieldsSchema = z
  .object({
    address: z.string().trim().min(1).max(300).optional(),
    phone: z.string().trim().min(1).max(50).optional(),
    primary_email: z.string().trim().email().max(200).optional(),
    risk_profile: z.enum(["conservative", "balanced", "growth"]).optional(),
    next_review_date: z.iso.date().optional(),
    notes_summary: z.string().trim().min(1).max(1000).optional(),
  })
  .strict()
  .refine((obj) => Object.keys(obj).length > 0, { message: "At least one CRM field must be specified" });

export const DraftFollowUpSchema = z
  .object({
    recipient: z.string().trim().email().max(200),
    subject: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(4000),
  })
  .strict();

export const CreateTaskFieldsSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    priority: z.enum(["low", "medium", "high"]).default("medium"),
    due_date: z.iso.date().optional(),
  })
  .strict();

export type ProposalKind = "crm_update" | "draft_follow_up" | "create_task";
export type ProposalStatus = "pending" | "approved" | "rejected";

export interface ProposalRecord {
  proposalId: string;
  advisorId?: string;
  householdId: string;
  householdName: string;
  kind: ProposalKind;
  status: ProposalStatus;
  summary: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  sources: string[];
  model: string;
  traceId: string;
  createdAt: string;
  expiresAt?: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

export interface AuditLogRecord {
  auditId: string;
  proposalId: string | null;
  action: string;
  actorId: string;
  targetTable: string;
  targetId: string;
  diff: Record<string, unknown>;
  sources: string[];
  model: string;
  traceId: string;
  createdAt: string;
}

const ALLOWED_CRM_COLUMNS: Record<string, string> = {
  address: "address",
  phone: "phone",
  primary_email: "primary_email",
  risk_profile: "risk_profile",
  next_review_date: "next_review_date",
  notes_summary: "notes_summary",
};

export function mapProposalRow(row: Record<string, unknown>): ProposalRecord {
  return {
    proposalId: String(row["proposal_id"]),
    ...(row["advisor_id"] != null ? { advisorId: String(row["advisor_id"]) } : {}),
    householdId: String(row["household_id"]),
    householdName: String(row["household_name"] ?? row["household_id"]),
    kind: row["kind"] as ProposalKind,
    status: row["status"] as ProposalStatus,
    summary: String(row["summary"]),
    before: (row["before_json"] as Record<string, unknown>) ?? {},
    after: (row["after_json"] as Record<string, unknown>) ?? {},
    sources: (row["sources"] as string[] | null) ?? [],
    model: String(row["model"]),
    traceId: String(row["trace_id"]),
    createdAt: String(row["created_at"]),
    expiresAt: new Date(new Date(row["created_at"] as Date | string).getTime() + 168 * 3600000).toISOString(),
    decidedAt: row["decided_at"] ? String(row["decided_at"]) : null,
    decidedBy: row["decided_by"] ? String(row["decided_by"]) : null,
  };
}

export interface NewProposal {
  requestKey?: string;
  clientId: string;
  kind: ProposalKind;
  summary: string;
  after: Record<string, unknown>;
  sources: string[];
  model: string;
  traceId: string;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function reserveChatRequest(pool: Pool, ctx: TenantContext, key: string, message: string, threadId?: string) {
  const hash = digest([threadId ?? null, message]);
  return withTenantContext(pool, ctx, async client => {
    const params = [ctx.firmId, ctx.advisorId, key];
    const inserted = await client.query(
      `INSERT INTO advisor_chat_requests (firm_id,advisor_id,request_key,request_hash)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [...params,hash]);
    if (inserted.rowCount === 1) return "new";
    const existing = await client.query(
      "SELECT request_hash FROM advisor_chat_requests WHERE firm_id=$1 AND advisor_id=$2 AND request_key=$3", params);
    return existing.rows[0]?.request_hash === hash ? "repeat" : "conflict";
  }, {role: process.env.DB_APP_ROLE, statementTimeoutMs: 5000});
}

export async function createProposal(pool: Pool, ctx: TenantContext, input: NewProposal): Promise<ProposalRecord> {
  return withTenantContext(pool, ctx, async (client) => {
    const household = await resolveHousehold(client, input.clientId);
    if (!household) throw new Error(`Household "${input.clientId}" not found in your book.`);
    return insertPendingProposal(client, ctx, household, input);
  }, { role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 });
}

// Conversation visibility alone does not prove ownership. Only concrete
// records in this household are eligible. Never treat a computed aggregate
// or a different proposal as an independent source for a client mutation.
const sourceTables = new Map<string, readonly [string, string]>([
  ["hh",["households","household_id"]], ["mem",["household_members","member_id"]],
  ["acct",["accounts","account_id"]], ["pos",["positions","position_id"]],
  ["txn",["transactions","transaction_id"]], ["note",["meeting_notes","note_id"]],
  ["email",["emails","email_id"]], ["evt",["calendar_events","event_id"]],
  ["task",["tasks","task_id"]],
] as const);

async function checkSources(client: PoolClient, ctx: TenantContext, household: string, ids: string[]) {
  const fail = () => new ProposalConflictError("A proposal source is unavailable for this household.");
  // Identifiers come only from this fixed table map. All input values are parameters.
  for (const id of [...new Set(ids)].sort()) {
    // The household was resolved under RLS and is also bound by the proposal
    // FK. Taking a shared lock here would deadlock competing CRM updates
    // when both attempts upgrade it to FOR UPDATE.
    if (id === household && id.startsWith("hh_")) continue;
    const table = sourceTables.get(id.split("_",1)[0]!);
    if (!table) throw fail();
    const [relation,column] = table;
    const document = relation === "meeting_notes" || relation === "emails";
    const result = await client.query(
      "SELECT 1 FROM " + relation + " WHERE " + column + "=$1 AND firm_id=$2 AND advisor_id=$3 AND household_id=$4" +
      (document ? " AND injection_detected IS FALSE" : "") + " FOR SHARE",
      [id,ctx.firmId,ctx.advisorId,household],
    );
    if (result.rowCount !== 1) throw fail();
  }
}

/** Inserts a pending change in the caller's tenant-scoped transaction. */
export async function insertPendingProposal(
  client: PoolClient,
  ctx: TenantContext,
  household: { householdId: string; name: string },
  input: Omit<NewProposal, "clientId">,
): Promise<ProposalRecord> {
  if (!["crm_update","draft_follow_up","create_task"].includes(input.kind)) throw new Error("Unknown proposal kind.");
  const validatedAfter =
    input.kind === "crm_update"
      ? CrmUpdateFieldsSchema.parse(input.after)
      : input.kind === "draft_follow_up"
        ? DraftFollowUpSchema.parse(input.after)
        : CreateTaskFieldsSchema.parse(input.after);

  // A turn can legitimately create several different actions. Deduplicate identical
  // actions within it, independently of model prose, source order or tool-call IDs.
  await checkSources(client, ctx, household.householdId, input.sources);
  const action = [household.householdId, input.kind, validatedAfter];
  const requestHash = digest([...action, input.summary, [...input.sources].sort()]);
  const requestKey = input.requestKey === undefined
    ? "turn:" + digest([input.traceId, ...action])
    : "explicit:" + digest(z.string().uuid().parse(input.requestKey).toLowerCase());
  const beforeJson: Record<string, unknown> = {};
  if (input.kind === "crm_update") {
    const hhRes = await client.query(
      `SELECT address, phone, primary_email, risk_profile, next_review_date::text AS next_review_date, notes_summary
       FROM households WHERE household_id = $1 AND firm_id = $2 AND advisor_id = $3`,
      [household.householdId, ctx.firmId, ctx.advisorId],
    );
    if (!hhRes.rows[0]) throw new ProposalNotFoundError("Household unavailable.");
    const current = hhRes.rows[0] as Record<string, unknown>;
    for (const key of Object.keys(validatedAfter)) {
      beforeJson[key] = current[key] ?? null;
    }
  }

  const proposalId = `prop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const res = await client.query(
    `INSERT INTO proposals (
       proposal_id, firm_id, advisor_id, household_id, kind, status, summary,
       before_json, after_json, sources, model, trace_id, request_key, request_hash
     ) VALUES ($1,$2,$3,$4,$5,'pending',$6,$7::jsonb,$8::jsonb,$9,$10,$11,$13,$14)
     ON CONFLICT (firm_id,advisor_id,request_key) DO NOTHING
     RETURNING *, $12::text AS household_name`,
    [
      proposalId,
      ctx.firmId,
      ctx.advisorId,
      household.householdId,
      input.kind,
      input.summary,
      JSON.stringify(beforeJson),
      JSON.stringify(validatedAfter),
      input.sources,
      input.model,
      input.traceId,
      household.name,
      requestKey,
      requestHash,
    ],
  );
  if (!res.rowCount) {
    const existing = await client.query(
      `SELECT *, $4::text AS household_name FROM proposals
       WHERE firm_id=$1 AND advisor_id=$2 AND request_key=$3`,
      [ctx.firmId,ctx.advisorId,requestKey,household.name]);
    const row = existing.rows[0];
    if (!row || (input.requestKey !== undefined && row.request_hash !== requestHash)) throw new ProposalConflictError("Request key already used for a different proposal.");
    return mapProposalRow(row);
  }
  return mapProposalRow(res.rows[0] as Record<string, unknown>);
}

export async function listProposals(
  pool: Pool,
  ctx: TenantContext,
  params?: { status?: ProposalStatus; householdId?: string },
): Promise<ProposalRecord[]> {
  return withTenantContext(
    pool,
    ctx,
    async (client) => {
      const res = await client.query(
        `SELECT p.*, h.name AS household_name
         FROM proposals p
         JOIN households h ON h.household_id = p.household_id AND h.firm_id = p.firm_id AND h.advisor_id = p.advisor_id
         WHERE ($1::text IS NULL OR p.status = $1)
           AND ($2::text IS NULL OR p.household_id = $2) AND p.firm_id = $3 AND p.advisor_id = $4
         ORDER BY CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END, p.created_at DESC
         LIMIT 100`,
        [params?.status ?? null, params?.householdId ?? null, ctx.firmId, ctx.advisorId],
      );
      return res.rows.map((r) => mapProposalRow(r as Record<string, unknown>));
    },
    { readOnly: true, role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 },
  );
}

export class ProposalConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalConflictError";
  }
}

function checkRecipient(current: string | undefined, recipient: string) {
  if (!current?.trim() || current.trim().toLowerCase() !== recipient.toLowerCase()) {
    throw new ProposalConflictError("Review the draft recipient against the current household email.");
  }
}

export class ProposalNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalNotFoundError";
  }
}

/**
 * Atomically approves (with optional advisor edits) or rejects a pending
 * proposal, applies the change when approved, and appends an immutable entry
 * to `audit_log`.
 */
export async function decideProposal(
  pool: Pool,
  ctx: TenantContext,
  params: {
    proposalId: string;
    decision: "approve" | "reject";
    editedAfter?: Record<string, unknown>;
    actorId: string;
  },
): Promise<{ proposal: ProposalRecord; auditEntry: AuditLogRecord }> {
  if (params.actorId !== ctx.advisorId || !params.actorId) throw new Error("Mismatched proposal actor.");
  // Read the candidate without locking. Never hold a tenant transaction during embedding.
  const candidate = params.decision === "approve" ? await withTenantContext(pool, ctx, async client => {
    const { rows } = await client.query<{ after_json: Record<string, unknown>; primary_email: string; household_id: string }>(
      `SELECT p.after_json, h.primary_email, h.household_id FROM proposals p
       JOIN households h USING (firm_id, advisor_id, household_id)
       WHERE p.proposal_id = $1 AND p.firm_id = $2 AND p.advisor_id = $3
         AND p.kind = 'draft_follow_up' AND p.status = 'pending'
         AND clock_timestamp() < p.created_at + interval '168 hours'`,
      [params.proposalId, ctx.firmId, ctx.advisorId],
    );
    const row = rows[0];
    if (!row) return null;
    const draft = DraftFollowUpSchema.parse({ ...row.after_json, ...params.editedAfter });
    checkRecipient(row.primary_email, draft.recipient);
    return { draft, householdId: row.household_id };
  }, { readOnly: true, role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 }) : null;

  let embedding: string | undefined;
  if (candidate) {
    const [vec] = await embedTexts([`${candidate.draft.subject}\n${candidate.draft.body}`]);
    if (!vec || !vec.every(Number.isFinite)) throw new Error("Invalid draft embedding.");
    embedding = toPgVectorLiteral(vec);
  }
  return withTenantContext(
    pool,
    ctx,
    async (client) => {
      const existing = await client.query(
        `SELECT p.*, h.name AS household_name, clock_timestamp() >= p.created_at + interval '168 hours' AS expired
         FROM proposals p
         JOIN households h ON h.household_id = p.household_id AND h.firm_id = p.firm_id AND h.advisor_id = p.advisor_id
         WHERE p.proposal_id = $1 AND p.firm_id = $2 AND p.advisor_id = $3
         FOR UPDATE OF p`,
        [params.proposalId, ctx.firmId, ctx.advisorId],
      );
      const row = existing.rows[0] as Record<string, unknown> | undefined;
      if (!row) {
        throw new ProposalNotFoundError(`Proposal "${params.proposalId}" not found.`);
      }
      if (row["status"] !== "pending") {
        throw new ProposalConflictError(`Proposal "${params.proposalId}" is already ${row["status"]}.`);
      }
      if (params.decision === "approve" && row["expired"]) {
        throw new ProposalConflictError("Proposal expired. Create a new proposal for review.");
      }

      const kind = row["kind"] as ProposalKind;
      const householdId = String(row["household_id"]);
      const beforeJson = (row["before_json"] as Record<string, unknown>) ?? {};
      const originalAfter = (row["after_json"] as Record<string, unknown>) ?? {};
      const sources = (row["sources"] as string[] | null) ?? [];
      if (params.decision === "approve") await checkSources(client, ctx, householdId, sources);
      const model = String(row["model"]);
      const traceId = String(row["trace_id"]);

      if (!["crm_update","draft_follow_up","create_task"].includes(kind)) throw new Error("Unknown proposal kind.");
      const finalAfter =
        params.decision === "approve"
          ? kind === "crm_update"
            ? CrmUpdateFieldsSchema.parse({ ...originalAfter, ...params.editedAfter })
            : kind === "draft_follow_up"
              ? DraftFollowUpSchema.parse({ ...originalAfter, ...params.editedAfter })
              : CreateTaskFieldsSchema.parse({ ...originalAfter, ...params.editedAfter })
          : originalAfter;

      const nextStatus: ProposalStatus = params.decision === "approve" ? "approved" : "rejected";
      let targetTable = "proposals";
      let targetId = params.proposalId;
      const diffJson: Record<string, unknown> = {};
      if (params.decision === "approve" && kind === "crm_update" &&
          Object.keys(finalAfter).some(key => !Object.hasOwn(originalAfter, key))) {
        throw new ProposalConflictError("Create a new proposal to review additional CRM fields.");
      }
      if (params.decision === "approve" && params.editedAfter && !isDeepStrictEqual(originalAfter, finalAfter)) {
        diffJson["proposal_edit"] = { proposed_after:originalAfter, applied_after:finalAfter };
      }

      if (params.decision === "approve") {
        if (kind === "crm_update") {
          targetTable = "households";
          targetId = householdId;
          // Compare the reviewed values under a lock before applying the edit.
          const current = await client.query(
            `SELECT address, phone, primary_email, risk_profile, next_review_date::text AS next_review_date, notes_summary
             FROM households WHERE household_id = $1 AND firm_id = $2 AND advisor_id = $3 FOR UPDATE`,
            [householdId, ctx.firmId, ctx.advisorId],
          );
          if (!current.rows[0]) throw new ProposalNotFoundError("Household unavailable.");
          const live = current.rows[0] as Record<string, unknown>;
          const setClauses: string[] = [];
          const values: unknown[] = [];
          for (const [key, val] of Object.entries(finalAfter)) {
            if (Object.hasOwn(beforeJson, key) && live[key] !== beforeJson[key]) {
              throw new ProposalConflictError(`The reviewed ${key} field has changed. Create a new proposal to review its current value.`);
            }
            beforeJson[key] = live[key] ?? null;
            const col = ALLOWED_CRM_COLUMNS[key];
            if (!col) throw new Error(`Field "${key}" is not allowed in CRM updates.`);
            values.push(val);
            setClauses.push(`${col} = $${values.length}`);
            diffJson[key] = { old: beforeJson[key] ?? null, new: val };
          }
          values.push(householdId, ctx.firmId, ctx.advisorId);
          const changed = await client.query(
            `UPDATE households SET ${setClauses.join(", ")}, updated_at = now() WHERE household_id = $${values.length - 2}
             AND firm_id = $${values.length - 1} AND advisor_id = $${values.length}`,
            values,
          );
          if (changed.rowCount !== 1) throw new ProposalConflictError("Household changed during approval.");
        } else if (kind === "create_task") {
          targetTable = "tasks";
          const taskId = `task_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
          targetId = taskId;
          const taskData = CreateTaskFieldsSchema.parse(finalAfter);
          await client.query(
            `INSERT INTO tasks (task_id, firm_id, advisor_id, household_id, title, status, priority, due_date, source_ref)
             VALUES ($1,$2,$3,$4,$5,'open',$6,$7,$8)`,
            [
              taskId,
              ctx.firmId,
              ctx.advisorId,
              householdId,
              taskData.title,
              taskData.priority,
              taskData.due_date ?? null,
              sources[0] ?? params.proposalId,
            ],
          );
          diffJson["task"] = { old: null, new: { task_id: taskId, ...taskData } };
        } else if (kind === "draft_follow_up") {
          targetTable = "emails";
          const emailId = `email_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
          targetId = emailId;
          const draft = DraftFollowUpSchema.parse(finalAfter);
          const contact = await client.query<{ email: string; primary_email: string }>(
            `SELECT a.email, h.primary_email FROM households h
             JOIN advisors a ON a.advisor_id = h.advisor_id AND a.firm_id = h.firm_id
             WHERE h.household_id = $1 AND h.firm_id = $2 AND h.advisor_id = $3
             FOR SHARE OF h`,
            [householdId, ctx.firmId, ctx.advisorId],
          );
          const owner = contact.rows[0];
          if (!owner?.email || !embedding || !candidate || candidate.householdId !== householdId ||
              candidate.draft.subject !== draft.subject || candidate.draft.body !== draft.body ||
              candidate.draft.recipient !== draft.recipient) {
            throw new ProposalConflictError("Draft changed during review.");
          }
          checkRecipient(owner.primary_email, draft.recipient);
          const sender = owner.email;
          diffJson["recipient_source"] = { household_id: householdId, field: "primary_email" };

          await client.query(
            `INSERT INTO emails (email_id, firm_id, advisor_id, household_id, drafted_at, direction, sender, recipient, subject, body, embedding)
             VALUES ($1,$2,$3,$4,now(),'draft',$5,$6,$7,$8,$9::vector)`,
            [emailId, ctx.firmId, ctx.advisorId, householdId, sender, draft.recipient, draft.subject, draft.body, embedding],
          );
          diffJson["email"] = { old: null, new: { email_id: emailId, ...draft, direction: "draft" } };
        }
      } else {
        diffJson["rejected_proposal"] = { before: beforeJson, proposed_after: originalAfter };
      }

      const updatedProp = await client.query(
        `UPDATE proposals
         SET status = $1, after_json = $2::jsonb, decided_at = now(), decided_by = $3, before_json = $6::jsonb
         WHERE proposal_id = $4 AND firm_id = $7 AND advisor_id = $8 AND status = 'pending'
           AND ($1 = 'rejected' OR clock_timestamp() < created_at + interval '168 hours')
         RETURNING *, $5::text AS household_name`,
        [nextStatus, JSON.stringify(finalAfter), params.actorId, params.proposalId, String(row["household_name"]), JSON.stringify(beforeJson), ctx.firmId, ctx.advisorId],
      );

      if (updatedProp.rowCount !== 1) throw new ProposalConflictError("Proposal changed during approval.");
      const auditId = `audit_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const action = params.decision === "approve" ? `${kind}_approved` : `${kind}_rejected`;
      const auditRes = await client.query(
        `INSERT INTO audit_log (
           audit_id, firm_id, advisor_id, proposal_id, action, actor_id,
           target_table, target_id, diff_json, sources, model, trace_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12)
         RETURNING *`,
        [
          auditId,
          ctx.firmId,
          ctx.advisorId,
          params.proposalId,
          action,
          params.actorId,
          targetTable,
          targetId,
          JSON.stringify(diffJson),
          sources,
          model,
          traceId,
        ],
      );

      const ar = auditRes.rows[0] as Record<string, unknown>;
      return {
        proposal: mapProposalRow(updatedProp.rows[0] as Record<string, unknown>),
        auditEntry: {
          auditId: String(ar["audit_id"]),
          proposalId: ar["proposal_id"] ? String(ar["proposal_id"]) : null,
          action: String(ar["action"]),
          actorId: String(ar["actor_id"]),
          targetTable: String(ar["target_table"]),
          targetId: String(ar["target_id"]),
          diff: (ar["diff_json"] as Record<string, unknown>) ?? {},
          sources: (ar["sources"] as string[] | null) ?? [],
          model: String(ar["model"]),
          traceId: String(ar["trace_id"]),
          createdAt: String(ar["created_at"]),
        },
      };
    },
    { role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 },
  );
}

export async function listAuditLog(pool: Pool, ctx: TenantContext, limit = 50): Promise<AuditLogRecord[]> {
  return withTenantContext(
    pool,
    ctx,
    async (client) => {
      const res = await client.query(
        `SELECT * FROM audit_log WHERE firm_id = $2 AND advisor_id = $3 ORDER BY created_at DESC LIMIT $1`,
        [Math.max(1, Math.min(200, limit)), ctx.firmId, ctx.advisorId],
      );
      return res.rows.map((ar) => ({
        auditId: String(ar["audit_id"]),
        proposalId: ar["proposal_id"] ? String(ar["proposal_id"]) : null,
        action: String(ar["action"]),
        actorId: String(ar["actor_id"]),
        targetTable: String(ar["target_table"]),
        targetId: String(ar["target_id"]),
        diff: (ar["diff_json"] as Record<string, unknown>) ?? {},
        sources: (ar["sources"] as string[] | null) ?? [],
        model: String(ar["model"]),
        traceId: String(ar["trace_id"]),
        createdAt: String(ar["created_at"]),
      }));
    },
    { readOnly: true, role: process.env.DB_APP_ROLE, statementTimeoutMs: 5_000 },
  );
}
