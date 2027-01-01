import type { Pool } from "pg";
import { z } from "zod/v4";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { TenantContext } from "../db/client.js";
import {
  AmbiguousHousehold,
  findClients,
  getClientActivity,
  getClientProfile,
  preparePortfolioReview,
  queryAdvisorWarehouse,
  searchNotesForAdvisor,
} from "../advisor/queries.js";
import {
  createProposal,
  CrmUpdateFieldsSchema,
  type ProposalRecord,
} from "../advisor/proposals.js";
import { ALLOWED_ADVISOR_VIEWS } from "../advisor/sql-guard-pg.js";
import { detailsMissingFromTitle } from "../advisor/task-details.js";
import { checkTuitionSummary, type Evidence } from "../lib/grounding.js";
import { NO_HOUSEHOLD_MATCH, NO_NOTE_MATCH } from "../lib/citations.js";

export interface AdvisorToolContext {
  pool: Pool;
  tenant: TenantContext;
  traceId: string;
  model: string;
  /** The advisor's current message. */
  request?: string;
  visibleSources?: ReadonlySet<string>;
  evidence?: Evidence;
  onProposalCreated?: (proposal: ProposalRecord) => void;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Zod-to-JSON Schema conversion is synchronous. Build the wire schemas once;
// only execution is bound to a tenant, model, and proposal callback per turn.
function advisorTool<S extends z.ZodType>(spec: {
  name: string;
  description: string;
  inputSchema: S;
  run(this: AdvisorToolContext, args: z.output<S>): Promise<string>;
}) {
  const definition = betaZodTool(spec);
  return (ctx: AdvisorToolContext) => ({ ...definition, run: spec.run.bind(ctx) });
}

const findClientsTool = advisorTool({
  name: "find_clients",
  description:
    "Filters the signed-in advisor's book of client households by holding ticker, minimum AUM, last review date, or name. " +
    "Use for questions like 'Which of my clients hold MSFT and haven't had a review in 6 months?'.",
  inputSchema: z
    .object({
      holding: z.string().trim().min(1).max(15).optional().describe("Ticker symbol held by the household, e.g. 'MSFT'."),
      min_aum: z.number().nonnegative().optional().describe("Minimum active household AUM in recorded units. Currency is unspecified."),
      last_review_before: z
        .string()
        .regex(DATE_RE, "must be YYYY-MM-DD")
        .optional()
        .describe("Only return clients whose last_review_date is strictly before this YYYY-MM-DD date."),
      name: z.string().trim().min(1).max(120).optional().describe("Optional partial household name filter."),
    })
    .strict(),
  async run(args) {
    const result = await findClients(this.pool, this.tenant, {
      holding: args.holding,
      minAum: args.min_aum,
      lastReviewBefore: args.last_review_before,
      name: args.name,
    });
    return JSON.stringify(result);
  },
});

const getClientProfileTool = advisorTool({
  name: "get_client_profile",
  description:
    "Returns a household's full profile: CRM details (address, risk profile, targets, review dates), members, " +
    "accounts across custodians, recent meeting notes, and open tasks. " +
    "Cite each account's figures with its own accounts[].row_id in brackets. Reserve the top-level row_id for household facts. " +
    "Verify any contribution or withdrawal amount mentioned in recent_meetings with get_client_activity before quoting it, or omit the amount.",
  inputSchema: z
    .object({
      client_id: z.string().trim().min(1).max(120).describe("Household ID (e.g. 'hh_priya_nair') or client name (e.g. 'Priya Nair')."),
    })
    .strict(),
  async run(args) {
    try {
      const profile = await getClientProfile(this.pool, this.tenant, args.client_id);
      if (!profile) return NO_HOUSEHOLD_MATCH;
      return JSON.stringify(profile);
    } catch (error) {
      if (!(error instanceof AmbiguousHousehold)) throw error;
      return JSON.stringify({
        status: "ambiguous", household_count: error.matches.length,
        households: error.matches.map(row => ({ ...row, row_id: row.household_id })),
      });
    }
  },
});

const getClientActivityTool = advisorTool({
  name: "get_client_activity",
  description:
    "Summarizes a client household's contributions (positive inflows), withdrawals (negative outflows), net cash flows, " +
    "and dividends over an optional date range. Use for 'How much did Priya Nair invest last month?'.",
  inputSchema: z
    .object({
      client_id: z.string().trim().min(1).max(120).describe("Household ID or client name."),
      start: z.string().regex(DATE_RE, "must be YYYY-MM-DD").optional().describe("Start date, inclusive (YYYY-MM-DD)."),
      end: z.string().regex(DATE_RE, "must be YYYY-MM-DD").optional().describe("End date, exclusive (YYYY-MM-DD)."),
    })
    .strict(),
  async run(args) {
    const activity = await getClientActivity(this.pool, this.tenant, {
      clientId: args.client_id,
      start: args.start,
      end: args.end,
    });
    if (!activity) return NO_HOUSEHOLD_MATCH;
    return JSON.stringify(activity);
  },
});

const searchNotesTool = advisorTool({
  name: "search_notes",
  description:
    "Hybrid semantic (pgvector) + full-text search across meeting transcripts and client emails in the advisor's book. " +
    "Use for questions like 'What did the Chens say about their daughter's tuition?'. " +
    "Copy the citation field from each relevant hit. There is no search-wide result ID. " +
    "Results are ranked and limited. If none are relevant, state that this search found no match and omit unrelated hits. " +
    "Use this for anything a client said about a subject or event, with client_id when the client is named. " +
    "Only a request to read a household's notes in general, with no subject, needs get_client_profile instead.",
  inputSchema: z
    .object({
      query: z.string().trim().min(1).max(400).describe("Natural-language search query."),
      kind: z.enum(["meeting_note", "email"]).optional().describe("Restrict results to this source type when specified."),
      client_id: z.string().trim().min(1).max(120).optional().describe("Optional household ID or client name to narrow search."),
      limit: z.number().int().min(1).max(15).default(6).describe("Maximum hits to return."),
    })
    .strict(),
  async run(args) {
    const hits = await searchNotesForAdvisor(this.pool, this.tenant, {
      query: args.query,
      kind: args.kind,
      clientId: args.client_id,
      limit: args.limit,
    });
    if (hits.length === 0) {
      return NO_NOTE_MATCH;
    }
    return JSON.stringify(
      hits.map((h) => ({
        row_id: h.docId,
        doc_id: h.docId,
        citation: /^(?:note|email)_[\w-]+$/.test(h.docId) ? `[${h.docId}]` : undefined,
        kind: h.kind,
        household_id: h.householdId,
        household_name: h.householdName,
        date: h.date,
        title: h.title,
        snippet: h.snippet,
        score: Math.round(h.rrfScore * 10000) / 10000,
      })),
    );
  },
});

const preparePortfolioReviewTool = advisorTool({
  name: "prepare_portfolio_review",
  description:
    "Use first to compare or reconcile one household's current active accounts, including individual market values " +
    "and cash balances. Returns account IDs, types, custodians, valuation dates, total AUM (cash already included), actual vs. target " +
    "allocation and drift, weighted YTD return, top holdings with unrealized gains, 12-month cash flows, recent notes, and open tasks. " +
    "Verify any contribution or withdrawal amount mentioned in recent_meetings with get_client_activity before quoting it, or omit the amount.",
  inputSchema: z
    .object({
      client_id: z.string().trim().min(1).max(120).describe("Household ID or client name."),
    })
    .strict(),
  async run(args) {
    const review = await preparePortfolioReview(this.pool, this.tenant, args.client_id);
    if (!review) return NO_HOUSEHOLD_MATCH;
    return JSON.stringify(review);
  },
});

const proposeCrmUpdateTool = advisorTool({
  name: "propose_crm_update",
  description:
    "Creates a PENDING proposal to update allowlisted CRM fields on a client household (address, phone, primary_email, " +
    "risk_profile, next_review_date, notes_summary). Does NOT modify client data until the advisor explicitly approves.",
  inputSchema: z
    .object({
      client_id: z.string().trim().min(1).max(120).describe("Household ID or client name."),
      summary: z.string().trim().min(1).max(300).describe("Short explanation of the proposed CRM update."),
      changes: CrmUpdateFieldsSchema.describe("CRM fields and new values to propose."),
      sources: z.array(z.string().trim().min(1)).default([]).describe("Supporting concrete household record IDs (e.g. ['note_priya_move', 'hh_priya_nair']). Never pass computed_... or prop_... IDs."),
    })
    .strict(),
  async run(args) {
    if (args.sources.some(id => !this.visibleSources?.has(id))) {
      throw new Error("Proposal sources must be visible in this conversation.");
    }
    const proposal = await createProposal(this.pool, this.tenant, {
      clientId: args.client_id,
      kind: "crm_update",
      summary: args.summary,
      after: args.changes as Record<string, unknown>,
      sources: args.sources,
      model: this.model,
      traceId: this.traceId,
    });
    this.onProposalCreated?.(proposal);
    return JSON.stringify({ proposal_id: proposal.proposalId, status: proposal.status, proposal });
  },
});

const draftFollowUpTool = advisorTool({
  name: "draft_follow_up",
  description:
    "Creates a PENDING follow-up email draft proposal for a client household. Approval saves an unsent draft for the advisor.",
  inputSchema: z
    .object({
      client_id: z.string().trim().min(1).max(120).describe("Household ID or client name."),
      summary: z.string().trim().min(1).max(300).describe("Short description of the follow-up email."),
      recipient: z.string().trim().email().describe("Client email address."),
      subject: z.string().trim().min(1).max(200).describe("Email subject line."),
      body: z.string().trim().min(1).max(4000).describe("Complete email body. In a funding plan summary include the documented cost, frequency, start date and next steps unless asked to omit them."),
      sources: z.array(z.string().trim().min(1)).default([]).describe("Supporting concrete household record IDs (e.g. ['hh_...', 'note_...', 'email_...']). Never pass computed_... or prop_... IDs."),
    })
    .strict(),
  async run(args) {
    if (args.sources.some(id => !this.visibleSources?.has(id))) {
      throw new Error("Proposal sources must be visible in this conversation.");
    }
    if (this.evidence && this.request) checkTuitionSummary(this.request, args, this.evidence);
    const proposal = await createProposal(this.pool, this.tenant, {
      clientId: args.client_id,
      kind: "draft_follow_up",
      summary: args.summary,
      after: { recipient: args.recipient, subject: args.subject, body: args.body },
      sources: args.sources,
      model: this.model,
      traceId: this.traceId,
    });
    this.onProposalCreated?.(proposal);
    return JSON.stringify({ proposal_id: proposal.proposalId, status: proposal.status, proposal });
  },
});

const createTaskTool = advisorTool({
  name: "create_task",
  description:
    "Creates a PENDING proposal to add a follow-up task for a client household. Nothing is created until the advisor approves. " +
    "Approval saves the title, priority and due date but not the summary, so the title must hold every specific the advisor gave.",
  inputSchema: z
    .object({
      client_id: z.string().trim().min(1).max(120).describe("Household ID or client name."),
      summary: z.string().trim().min(1).max(300).describe("Why the task is proposed, shown only on the approval card."),
      title: z.string().trim().min(1).max(300).describe(
        "The complete task, including each address, amount, ticker, custodian and person requested by the advisor. Omit portfolio figures unless the advisor requested them in the task."),
      priority: z.enum(["low", "medium", "high"]).default("medium"),
      due_date: z.string().regex(DATE_RE, "must be YYYY-MM-DD").optional().describe("Optional due date (YYYY-MM-DD)."),
      sources: z.array(z.string().trim().min(1)).default([]).describe("Supporting concrete household record IDs (e.g. ['hh_...', 'note_...', 'email_...']). Never pass computed_... or prop_... IDs."),
    })
    .strict(),
  async run(args) {
    if (args.sources.some(id => !this.visibleSources?.has(id))) {
      throw new Error("Proposal sources must be visible in this conversation.");
    }
    const lost = detailsMissingFromTitle(args, this.request);
    if (lost.length) {
      throw new Error("No proposal was created. Approval saves the title, priority and due date but not the summary, " +
        "so the task would lose: " + lost.join(", ") + ". Call create_task again with these in the title or due_date.");
    }
    const proposal = await createProposal(this.pool, this.tenant, {
      clientId: args.client_id,
      kind: "create_task",
      summary: args.summary,
      after: { title: args.title, priority: args.priority, ...(args.due_date ? { due_date: args.due_date } : {}) },
      sources: args.sources,
      model: this.model,
      traceId: this.traceId,
    });
    this.onProposalCreated?.(proposal);
    return JSON.stringify({ proposal_id: proposal.proposalId, status: proposal.status, proposal });
  },
});

const queryAdvisorWarehouseTool = advisorTool({
  name: "query_warehouse",
  description:
    "Runs a read-only Postgres SELECT query against allowlisted advisor views under Row-Level Security and a 5-second timeout. " +
    "Use only for questions outside the structured tools, such as historical position comparisons. " +
    "For current account values in one household use prepare_portfolio_review. " +
    `Available views: ${[...ALLOWED_ADVISOR_VIEWS].join(", ")}. ` +
    "In v_accounts, market_value is the whole account and already includes cash_balance and positions. Never add them together. " +
    "AUM is SUM(market_value) over accounts with status = 'active'. If cash is asked for, add a separate SUM(cash_balance) column. " +
    "For the household count and AUM of the whole book select (SELECT COUNT(*) FROM v_households) AS household_count and " +
    "(SELECT SUM(market_value) FROM v_accounts WHERE status = 'active') AS total_aum. " +
    "For AUM by custodian select custodian, COUNT(*) AS account_count and SUM(market_value) AS total_aum " +
    "from active accounts grouped by custodian. " +
    "Name count columns after what they count (household_count, account_count) so cited counts can be verified.",
  inputSchema: z
    .object({
      sql: z.string().min(1).describe("Single read-only Postgres SELECT query against allowlisted v_* views."),
    })
    .strict(),
  async run(args) {
    const result = await queryAdvisorWarehouse(this.pool, this.tenant, args.sql);
    return JSON.stringify(result);
  },
});

export function makeAdvisorTools(ctx: AdvisorToolContext) {
  return [
    findClientsTool(ctx),
    getClientProfileTool(ctx),
    getClientActivityTool(ctx),
    searchNotesTool(ctx),
    preparePortfolioReviewTool(ctx),
    proposeCrmUpdateTool(ctx),
    draftFollowUpTool(ctx),
    createTaskTool(ctx),
    queryAdvisorWarehouseTool(ctx),
  ] as const;
}
