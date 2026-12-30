import { extractCitations, extractRowIdsFromToolResult } from "../../src/lib/citations.js";
import type { SavedToolResult } from "../../src/lib/thread-evidence.js";
import type { CreatedProposalSummary, GoldenCase } from "../types.js";
import type { JudgeEvidence } from "./judge.js";

// A valid 4,000-character draft, subject and recipient can exceed the
// historical 2,048-character reservation, especially after JSON escaping.
// Share unused space without increasing the combined evidence bound.
const PROPOSAL_BUDGET = 12_000;
const EVIDENCE_BUDGET = 24_000 + 2_048;
const size = (value: unknown) => JSON.stringify(value ?? null).length;

/** Budget serialized JSON, including escaping. Never cut through a value or a financial record. */
function bounded<T>(items: T[], budget: number) {
  const kept: T[] = [];
  for (const item of items) {
    const cost = size(item) + 1;
    if (cost > budget) continue;
    kept.push(item);
    budget -= cost;
  }
  return { items: kept, omitted: items.length - kept.length };
}

// Warehouse rows may include a raw source envelope alongside normalized fields.
// Keep the normalized evidence, never nested credentials or the raw envelope.
const PRIVATE_FIELD = /^(?:raw_?payload|authorization|password|credentials?|secrets?|api_?key|(?:access|refresh|id)?_?token)$/i;

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key, PRIVATE_FIELD.test(key) ? "[omitted]" : redact(child),
  ]));
}

function proposalEvidence(proposal: CreatedProposalSummary) {
  const { proposalId, advisorId, kind, householdId, status, summary, after, sources } = proposal;
  const outcome = { proposalId, ...(advisorId ? { advisorId } : {}), kind, householdId, status };
  const full = { ...outcome, summary, after: redact(after), sources };
  return size(full) <= PROPOSAL_BUDGET ? full : { ...outcome, detailsOmitted: true };
}

function parseContent(text: string): unknown {
  try {
    return redact(JSON.parse(text));
  } catch {
    // Some tools return a plain-text explanation of a no-match result.
    // An incomplete JSON envelope is not a successful natural-language result.
    return /^\s*[\[{]/.test(text) ? undefined : text;
  }
}

type Priority = (content: string) => number;

function fitResult(result: SavedToolResult, budget: number, priority: Priority) {
  const { id, name } = result;
  const input = redact(result.input);
  const call = input !== undefined && size(input) <= 2_048 ? { id, name, input } : { id, name, inputOmitted: true };
  if (!result.content.trim()) return { ...call, contentMissing: true };
  const content = parseContent(result.content);
  if (content === undefined) return { ...call, invalidJson: true, contentOmitted: true };
  const whole = { ...call, content };
  if (size(whole) <= budget) return whole;

  // Keep aggregates independent of the selected rows. A subset is never presented
  // under its original array key, where its length might be mistaken for a total.
  if (!content || typeof content !== "object") return { ...call, contentOmitted: true };
  const fields: { field: string; value: unknown }[] = [];
  const rows: { field: string; index: number; value: unknown; rank: number }[] = [];
  for (const [field, value] of Object.entries(Array.isArray(content) ? { rows: content } : content)) {
    if (Array.isArray(value)) {
      value.forEach((row, index) => rows.push({ field, index, value: row, rank: priority(JSON.stringify(row)) }));
    } else {
      fields.push({ field, value });
    }
  }
  const available = budget - size(call) - 160; // Space for projection labels and omission counts.
  const metadata = bounded(fields, rows.length ? Math.floor(available / 2) : available);
  const ordered = rows.sort((a, b) => a.rank - b.rank).map(({ field, index, value }) => ({ field, index, value }));
  const selectedRows = bounded(ordered, available - size(metadata));
  const fieldOrder = Object.keys(Array.isArray(content) ? {rows:content} : content);
  selectedRows.items.sort((a,b) => fieldOrder.indexOf(a.field) - fieldOrder.indexOf(b.field) || a.index-b.index);
  return { ...call, partial: true, fields: metadata, selectedRows };
}

function conversation(turns: NonNullable<JudgeEvidence["priorTurns"]>) {
  const items: {turn:number;question:string;answer:string;truncated?:boolean}[] = [];
  let remaining = 6000;
  for (let i = turns.length - 1; i >= 0; i--) {
    const {question,answer} = turns[i]!;
    const full = {turn:i+1,question,answer};
    if (size(full)+1 <= remaining) {
      items.unshift(full);
      remaining -= size(full)+1;
      continue;
    }
    // Retain a contiguous suffix. Give the question priority and label every cut.
    const clip = (value:string, limit:number) => {
      let lo=0, hi=value.length;
      while (lo < hi) {
        const mid=Math.ceil((lo+hi)/2);
        if (size(value.slice(0,mid)) <= limit) lo=mid;
        else hi=mid-1;
      }
      return value.slice(0,lo);
    };
    const q = clip(question,remaining-90);
    const partial = {turn:i+1,question:q,answer:clip(answer,remaining-90-size(q)),truncated:true};
    if (q && size(partial)+1 <= remaining) items.unshift(partial);
    break;
  }
  return { items, omitted: turns.length-items.length };
}

function proposals(list:CreatedProposalSummary[]) {
  let remaining = PROPOSAL_BUDGET;
  const items: ReturnType<typeof proposalEvidence>[] = [];
  for (const [index,p] of list.entries()) {
    const share = Math.floor(remaining/(list.length-index));
    const full = proposalEvidence(p);
    const {proposalId,kind,householdId,status} = p;
    const item = size(full)+1 <= share ? full : {proposalId,kind,householdId,status,detailsOmitted:true};
    if (size(item)+1 > remaining) break;
    items.push(item);
    remaining -= size(item)+1;
  }
  return {items,omitted:list.length-items.length};
}

/** Select evidence by citation and fixture relevance without giving the judge
 * expected IDs, deterministic grades, warnings, or other checker conclusions. */
export function formatJudgeEvidence(goldenCase: GoldenCase, answer: string, evidence?: JudgeEvidence) {
  if (!evidence) return { status: "missing" };
  const cited = new Set(extractCitations(answer));
  const expected = new Set([
    ...goldenCase.expected_row_ids,
    ...(goldenCase.expected_row_id_sets ?? []).flatMap(set => set.any_of),
  ]);
  const priority = (content: string) => {
    const ids = extractRowIdsFromToolResult(content);
    if (ids.some(id => cited.has(id))) return 0;
    if (ids.some(id => expected.has(id) || goldenCase.expected_row_id_prefixes?.some(p => id.startsWith(p)))) return 1;
    return 2;
  };

  const errors = evidence.toolErrors ?? [];
  const key = (r:{turn?:number;id:string}) => JSON.stringify([r.turn ?? 1,r.id]);
  const failed = new Set(errors.map(key));
  const results = (evidence.toolResults ?? []).filter(result => !failed.has(key(result)));
  const observed = new Set([...failed,...results.map(key)]);
  // Give shorter results at the same priority room before projecting a very
  // large result, then restore call order for the judge.
  const ordered = results.map((result, index) => ({ result, index, rank: priority(result.content) }))
    .sort((a, b) => a.rank - b.rank || a.result.content.length - b.result.content.length);

  const kept = new Map<number, ReturnType<typeof fitResult>>();
  const createdProposals = proposals(evidence.createdProposals ?? []);
  let remaining = EVIDENCE_BUDGET - Math.max(2_048, size(createdProposals));
  for (const [i, { result, index }] of ordered.entries()) {
    const share = Math.floor(remaining / (ordered.length - i));
    const fit = fitResult(result, share - 32, priority);
    const item = size(fit)+32 <= share ? {...fit,turn:result.turn} :
      {id:result.id,name:result.name,turn:result.turn,inputOmitted:true,contentOmitted:true};
    const cost = size(item) + 1;
    if (cost > share) continue;
    kept.set(index, item);
    remaining -= cost;
  }

  const calls = evidence.toolCalls ?? [];
  const missing = (evidence.calls?.filter(call => !observed.has(key(call))).length ?? Math.max(0, calls.length - observed.size))
    + results.filter(result => !result.content.trim()).length;
  const hasTools = calls.length || results.length || errors.length;
  const status = missing || !evidence.toolResults ? "missing results" : hasTools ? "observed" : "no tools";
  const priorTurns = conversation(evidence.priorTurns ?? []);
  return {
    status,
    priorTurns,
    toolCalls: bounded(calls, 1_024),
    toolErrors: bounded(errors.map(({ id, name, turn }) => ({ id, name, turn })), 1_024),
    toolResults: {
      items: results.flatMap((_, index) => kept.has(index) ? [kept.get(index)!] : []),
      omitted: results.length - kept.size,
      missing,
    },
    seenRowIds: bounded(evidence.seenRowIds ?? [], 2_048),
    createdProposals,
  };
}
