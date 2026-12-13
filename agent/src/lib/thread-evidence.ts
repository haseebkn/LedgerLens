import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { AgentStreamEvent } from "../streaming-types.js";
import { extractRowIdsFromToolResult } from "./citations.js";

export interface SavedToolResult {
  id: string;
  name: string;
  input: unknown;
  content: string;
}

import { recalculatePortfolio, currencyOf } from "./portfolio-arithmetic.js";

const READ_TOOLS = new Set(["find_clients", "get_client_profile", "get_client_activity",
  "prepare_portfolio_review", "search_notes", "query_warehouse"]);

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
  // Resolve all aggregate overrides while the complete inputs still exist.
  for (const [path, calculated] of recalculatePortfolio(fields, currencyOf(fields))) {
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
    if (Array.isArray(field)) {
      for (const row of field) {
        if (row && typeof row === "object" && !Array.isArray(row)) candidates.push(row);
      }
    } else if (field !== null && JSON.stringify(field).length <= 2048) {
      projection[key] = field;
    }
  }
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
      if (!READ_TOOLS.has(result.name)) return;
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
