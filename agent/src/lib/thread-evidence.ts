import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { AgentStreamEvent } from "../streaming-types.js";
import { extractRowIdsFromToolResult } from "./citations.js";

export interface SavedToolResult {
  id: string;
  name: string;
  input: unknown;
  content: string;
}

import { activeAccounts, recalculatePortfolio, currencyOf } from "./portfolio-arithmetic.js";

const READ_TOOLS = new Set(["find_clients", "get_client_profile", "get_client_activity",
  "prepare_portfolio_review", "search_notes", "query_warehouse"]);

// Save a minimal receipt from successful server-owned write results. This
// lets later turns cite a proposal without replaying the write, retaining
// draft text, or treating a past pending state as its current status.
const WRITE_KINDS = new Map([
  ["propose_crm_update", "crm_update"], ["create_task", "create_task"], ["draft_follow_up", "draft_follow_up"],
]);

function creationReceipt(result: SavedToolResult): SavedToolResult | undefined {
  const kind = WRITE_KINDS.get(result.name);
  if (!kind) return;
  try {
    const {proposal_id, status, proposal} = JSON.parse(result.content);
    if (typeof proposal_id !== "string" || !/^prop_[\w-]+$/.test(proposal_id) ||
        proposal?.proposalId !== proposal_id || proposal.kind !== kind ||
        status !== "pending" || proposal.status !== status) return;
    return {...result, input:{}, content:JSON.stringify({proposal_id, status_at_creation:status,kind})};
  } catch { return; }
}

const MAX_SAVED_CHARS = 24_000;
const MAX_BUFFERED_CHARS = 512_000;

// Keep the original aggregate fields and complete, attributable records.
// A partial list is never called "accounts", "clients", etc.: its length
// must not validate a count for the original list.
function projectResult(result: SavedToolResult, cited: ReadonlySet<string>, budget: number): SavedToolResult | null {
  let value: unknown;
  try { value = JSON.parse(result.content); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const projection: Record<string, unknown> = {
    partial_result: "Selected evidence from this earlier result. Query the tool for omitted records or totals.",
  };
  const candidates: Record<string, unknown>[] = [];
  const fields: Record<string, unknown> = Array.isArray(value) ? {rows: value} : value as Record<string, unknown>;
  if (Array.isArray(fields.accounts)) {
    const accounts = activeAccounts(fields.accounts) as Record<string,unknown>[];
    fields.accounts = accounts;
    projection.portfolio_projection = true;
    const dates = new Set(accounts.map(a => a?.as_of_date));
    const date = [...dates][0];
    if (dates.size === 1 && typeof date === "string") fields.as_of_date ??= date;
    if (fields.household && typeof fields.household === "object") {
      delete (fields.household as Record<string, unknown>).total_aum;
    }
  }
  const custody = new Map<string, Record<string, unknown>>();
  // Resolve all aggregate overrides while the complete inputs still exist.
  for (const [path, calculated] of recalculatePortfolio(fields, currencyOf(fields))) {
    if (calculated?.custodian && path.startsWith("custodians.")) {
      const record = custody.get(calculated.custodian) ?? {custodian:calculated.custodian};
      record[path.split(".").at(-1)!] = calculated.value;
      custody.set(calculated.custodian,record);
      continue;
    }
    const parts = path.split(".");
    const key = parts.pop()!;
    let target: unknown = fields;
    for (const part of parts) target = (target as Record<string, unknown> | undefined)?.[part];
    if (!target || typeof target !== "object") continue;
    const record = target as Record<string, unknown>;
    if (calculated) record[key] = calculated.value;
    else delete record[key];
  }
  for (const [key, field] of Object.entries(fields)) {
    if (key === "custodians" && Array.isArray(field) && field.every(v => typeof v === "string")) {
      projection.custodian_count = new Set(field).size;
    } else if (Array.isArray(field)) {
      for (const row of field) {
        if (row && typeof row === "object" && !Array.isArray(row)) candidates.push(row);
      }
    } else if (field !== null && JSON.stringify(field).length <= 2048) {
      projection[key] = field;
    }
  }
  if (custody.size && JSON.stringify([...custody.values()]).length <= 2048)
    projection.custodians = [...custody.values()];
  const selected: Record<string, unknown>[] = [];
  projection.rows = selected;
  let used = JSON.stringify({...result, content: JSON.stringify(projection)}).length;
  if (used > budget) return null;
  const isCited = (row: Record<string, unknown>) => Object.entries(row).some(
    ([key, value]) => key.endsWith("_id") && typeof value === "string" && cited.has(value));
  const included = candidates.filter(isCited);
  for (const row of [...included, ...candidates.filter(row => !isCited(row))]) {
    const size = JSON.stringify(JSON.stringify(row)).length + 1;
    if (size > budget - used) continue;
    selected.push(row);
    used += size;
  }
  return {...result, content: JSON.stringify(projection)};
}

/** Prefer entire results. If a result is large, keep cited rows and aggregate fields within the history budget. */
export function collectThreadEvidence() {
  const results: SavedToolResult[] = [];
  let buffered = 0;
  return {
    add(result: SavedToolResult) {
      if (!READ_TOOLS.has(result.name)) {
        const receipt = creationReceipt(result);
        if (!receipt) return;
        result = receipt;
      }
      const available = MAX_BUFFERED_CHARS - buffered;
      const saved = JSON.stringify(result).length <= available ? result : projectResult(result, new Set(), Math.min(MAX_SAVED_CHARS, available));
      if (!saved) return;
      buffered += JSON.stringify(saved).length;
      results.push(saved);
    },
    forAnswer(citedIds: string[]) {
      const cited = new Set(citedIds);
      const relevant = results.filter(r => extractRowIdsFromToolResult(r.content).some(id => cited.has(id)));
      const ordered = [...relevant, ...results.filter(r => !relevant.includes(r))];
      const selected = new Map<SavedToolResult, SavedToolResult>();
      let remaining = MAX_SAVED_CHARS;
      for (const [index, result] of ordered.entries()) {
        const budget = Math.floor(remaining / Math.max(1, relevant.length - index));
        const size = JSON.stringify(result).length;
        const saved = size <= budget ? result : projectResult(result, cited, budget);
        if (!saved) continue;
        selected.set(result, saved);
        remaining -= JSON.stringify(saved).length;
      }
      return results.flatMap(r => selected.has(r) ? [selected.get(r)!] : []);
    },
  };
}

export function threadHistory(messages: {
  role: "user" | "assistant"; content: string; results: SavedToolResult[];
}[], messageLength: number): BetaMessageParam[] {
  const history: BetaMessageParam[] = [];
  let remaining = 64_000 - messageLength;
  for (let i = messages.length - 1; i >= 1; i -= 2) {
    const question = messages[i - 1]!, answer = messages[i]!;
    const pairSize = question.content.length + answer.content.length;
    if (pairSize > remaining) break;
    remaining -= pairSize;
    const tools: SavedToolResult[] = [];
    for (const result of answer.results) {
      const size = JSON.stringify(result).length;
      if (size <= remaining) {
        remaining -= size;
        tools.push(result);
      }
    }
    const pair: BetaMessageParam[] = [{role: "user", content: question.content}];
    if (tools.length) {
      pair.push({
        role: "assistant",
        content: tools.map(r => ({type: "tool_use", id: r.id, name: r.name, input: r.input})),
      }, {
        role: "user",
        content: tools.map(r => ({type: "tool_result", tool_use_id: r.id, content: r.content})),
      });
    }
    pair.push({role: "assistant", content: answer.content});
    history.unshift(...pair);
  }
  return history;
}

/** The answer is already stored as text. Keep just the events needed to reopen its UI. */
export function threadDisplayEvents(events: AgentStreamEvent[]) {
  return events.filter(e => !["thinking_delta", "text_delta", "text_correction"].includes(e.type)).map(e => {
    if (e.type === "tool_call" && JSON.stringify(e.input ?? null).length > 2048) return {...e, input: "(large tool input omitted)"};
    if (e.type === "citation_warning") return {...e, sentence: e.sentence.slice(0, 500)};
    return e;
  });
}

/** This exact text is saved on a successful done event. */
export function advanceThreadAnswer(answer: string, event: AgentStreamEvent): string {
  if (event.type === "text_delta") return answer + event.text;
  return event.type === "text_correction" ? event.text : answer;
}
