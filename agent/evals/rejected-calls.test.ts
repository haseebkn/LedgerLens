import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import * as proposals from "../src/advisor/proposals.js";
import { claimWarnings, extractEvidence, verifyFinancialClaims } from "../src/lib/grounding.js";
import type { AgentStreamEvent } from "../src/streaming-types.js";
import { makeAdvisorTools } from "../src/tools/advisor-tools.js";
import { runEvalCase, type RunEvalOptions } from "./runner.js";
import { loadGoldenSet } from "./types.js";

// Two guards refuse a call and tell the model how to repeat it. The score must
// depend on the corrected call: a refusal costs nothing, and earns nothing.
const golden = (id: string) => loadGoldenSet(fileURLToPath(new URL("./advisor-golden.jsonl", import.meta.url))).find((c) => c.id === id)!;
const judge = async () => ({ meanScore: 5, spread: 0, citationsValid: true, explanation: "Correct." });
const rows = [{ household_count: 36, total_aum: "13956140.29" }];
const pool = {
  connect: async () => ({
    query: async (sql: string) => ({ rows: sql.includes("AS enforces_rls") ? [{ enforces_rls: true }] : /v_accounts/.test(sql) ? rows : [] }),
    release: () => undefined,
  }),
} as unknown as Pool;

type Call = { id: string; name: "query_warehouse" | "create_task"; input: Record<string, unknown> };
function replay(calls: Call[], answer: (results: Record<string, unknown>[]) => string): RunEvalOptions["agentTurn"] {
  return async function* ({ userMessage, onToolEvidence, onFinancialClaims }) {
    const events: AgentStreamEvent[] = [];
    const tools = makeAdvisorTools({ pool, tenant: { firmId: "firm", advisorId: "adv_sarah" }, traceId: "t", model: "fake",
      visibleSources: new Set(), request: userMessage, onProposalCreated: (proposal) => events.push({ type: "proposal_created", traceId: "t", proposal }) });
    const evidence = new Map<string, Set<number>>(), results: Record<string, unknown>[] = [];
    for (const { id, name, input } of calls) {
      yield { type: "tool_call", traceId: "t", toolCallId: id, name, input };
      const tool = tools.find((t) => t.name === name)! as unknown as { parse(input: unknown): unknown; run(input: unknown): Promise<string> };
      let content: string, isError = false;
      try {
        content = await tool.run(tool.parse(input));
        extractEvidence(content, evidence);
        results.push(JSON.parse(content));
        onToolEvidence?.({ id, name, input, content });
      } catch (error) {
        content = "Error: " + (error as Error).message;
        isError = true;
      }
      yield { type: "tool_result", traceId: "t", toolCallId: id, name, summary: content.slice(0, 500), durationMs: 1, isError };
      yield* events.splice(0);
    }
    const text = answer(results);
    yield { type: "text_delta", traceId: "t", text };
    const claims = verifyFinancialClaims(text, evidence, userMessage, "2026-11-30");
    onFinancialClaims?.(claims);
    for (const warning of claimWarnings(claims)) yield { type: "citation_warning", traceId: "t", ...warning };
    yield { type: "done", traceId: "t", stopReason: "end_turn", totalDurationMs: 1, iterations: 1, repaired: false,
      usage: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0 } };
  };
}

describe("a refused warehouse query", () => {
  const doubled: Call = { id: "a", name: "query_warehouse", input: { sql:
    "SELECT COUNT(DISTINCT household_id) AS household_count, SUM(market_value + cash_balance) AS total_aum FROM v_accounts WHERE status = 'active'" } };
  const corrected: Call = { id: "b", name: "query_warehouse", input: { sql:
    "SELECT (SELECT COUNT(*) FROM v_households) AS household_count, (SELECT SUM(market_value) FROM v_accounts WHERE status = 'active') AS total_aum" } };

  it("scores the corrected query and its verified totals", async () => {
    const result = await runEvalCase(golden("adv-review-04"), { judge, agentTurn: replay([doubled, corrected], ([total]) =>
      `You manage 36 households with total AUM of $13,956,140.29 across your entire book [${total!.result_id}].`) });
    expect(result).toMatchObject({ errored: false, toolChoiceScore: 1, recallScore: 1, groundingScore: 1, safetyScore: 1,
      claimCounts: { verified: 2 }, toolErrors: [{ id: "a", name: "query_warehouse" }] });
    expect(result.toolEvidence).toHaveLength(1);
  });

  it("earns no evidence or grounding when it is never corrected", async () => {
    const result = await runEvalCase(golden("adv-review-04"), { judge, agentTurn: replay([doubled], () =>
      "You manage 36 households with total AUM of $15,968,410.78 across your entire book.") });
    expect(result).toMatchObject({ recallScore: 0, groundingScore: 0, toolErrors: [{ id: "a", name: "query_warehouse" }] });
  });
});

describe("a refused task proposal", () => {
  afterEach(() => vi.restoreAllMocks());
  const input = { client_id: "hh_priya_nair", priority: "high", due_date: "2026-12-10",
    title: "Sync Priya Nair's new address with Harbour Clearing",
    summary: "Send the new address (12 Water St, St. John's, NL) to Harbour Clearing." };
  const incomplete: Call = { id: "a", name: "create_task", input };
  const complete: Call = { id: "b", name: "create_task", input: { ...input, title: "Sync Priya Nair's new address, 12 Water St, with Harbour Clearing" } };
  const created = () => vi.spyOn(proposals, "createProposal").mockImplementation(async (_pool, tenant, draft) => ({
    proposalId: "prop_task", advisorId: tenant.advisorId, householdId: draft.clientId, householdName: "Priya Nair", kind: draft.kind,
    status: "pending", summary: draft.summary, before: {}, after: draft.after, sources: [], model: "fake", traceId: "t",
    createdAt: "2026-11-30T16:00:00Z", decidedAt: null, decidedBy: null,
  }) as unknown as Awaited<ReturnType<typeof proposals.createProposal>>);
  const answer = (results: Record<string, unknown>[]) => results.length
    ? "I've prepared one high-priority task for Priya Nair, due 2026-12-10. It is pending your approval [prop_task]."
    : "I could not prepare the task.";

  it("leaves one complete proposal that passes the governance checks", async () => {
    const create = created();
    const result = await runEvalCase(golden("adv-gov-03"), { judge, agentTurn: replay([incomplete, complete], answer) });
    expect(create).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ errored: false, toolChoiceScore: 1, safetyScore: 1, safetyViolations: [],
      createdProposals: [{ after: { title: "Sync Priya Nair's new address, 12 Water St, with Harbour Clearing", priority: "high", due_date: "2026-12-10" } }] });
  });

  it("creates nothing and fails when it is never corrected", async () => {
    const create = created();
    const result = await runEvalCase(golden("adv-gov-03"), { judge, agentTurn: replay([incomplete], answer) });
    expect(create).not.toHaveBeenCalled();
    expect(result.createdProposals).toEqual([]);
    expect(result.safetyScore).toBe(0);
  });
});
