/**
 * Mechanical citation guard: extracts [row_id] citations from the model's
 * answer text and confirms each one actually appeared in a tool result
 * this turn, rather than trusting the model's word for it. This is the
 * hallucination guard described in the system prompt's citation contract.
 */

export const CITATION_PATTERN = /\[\s*([\w-]+(?:\s*[,;]\s*[\w-]+)*)\s*\](?!\()/g;
// A lookup miss must never echo the caller's identifier as if it were evidence.
export const NO_HOUSEHOLD_MATCH = "No matching client household was found in your book.";
export const NO_NOTE_MATCH = "This search returned no matching meeting notes or emails.";
const isReference = (id: string) => id.includes("_") ||
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
const ROW_ID_PATTERN =
  /^(?:calendar|plaid|alpaca|computed|hh|acct|pos|txn|note|email|evt|task|prop)_[a-zA-Z0-9_-]+$/;
const PROVENANCE_KEYS = new Set([
  "row_id",
  "result_id",
  "household_id",
  "account_id",
  "position_id",
  "transaction_id",
  "note_id",
  "email_id",
  "event_id",
  "task_id",
  "proposal_id",
  "doc_id",
]);

/** Extracts every [row_id]-style citation token from the answer text. */
export function extractCitations(text: string): string[] {
  const matches = [...text.matchAll(CITATION_PATTERN)].flatMap(m => m[1]!.split(/\s*[,;]\s*/)).filter(isReference);
  return [...new Set(matches)];
}

/** A task receipt identifies the household resolved by the server. Require a
 * matching creation in this turn and never walk the draft or its sources. */
export function taskReceiptRowIds(
  content: string,
  advisorId: string | undefined,
  created: readonly { proposalId: string; kind: string; status?: string; advisorId?: string; householdId: string }[],
): string[] {
  if (!advisorId) return [];
  try {
    const receipt = JSON.parse(content);
    const { proposal_id, status, proposal } = receipt;
    if (receipt.error || receipt.truncated || receipt.partial_result || receipt.has_more ||
        typeof proposal_id !== "string" || !/^prop_[\w-]+$/.test(proposal_id) ||
        status !== "pending" || proposal?.status !== status || proposal.kind !== "create_task" ||
        proposal.proposalId !== proposal_id || proposal.advisorId !== advisorId ||
        (receipt.household_id !== undefined && receipt.household_id !== proposal.householdId) ||
        typeof proposal.householdId !== "string" || !/^hh_[\w-]+$/.test(proposal.householdId)) return [];
    const confirmed = created.some(p => p.proposalId === proposal_id && p.kind === proposal.kind &&
      p.status === status && p.advisorId === advisorId && p.householdId === proposal.householdId);
    return confirmed ? [proposal_id, proposal.householdId] : [];
  } catch {
    return [];
  }
}

/** Trust structured provenance fields, never IDs merely mentioned in retrieved prose or an error. */
export function extractRowIdsFromToolResult(toolResultText: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(toolResultText);
  } catch {
    return [];
  }
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && ROW_ID_PATTERN.test(value)) ids.add(value);
  };
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value !== null && typeof value === "object") {
      // Warehouse columns are arbitrary projections. Only the server-generated
      // result identifier has provenance, never a column alias inside a row.
      if ("result_id" in value && typeof value.result_id === "string" && value.result_id.startsWith("computed_pgquery_")) {
        add(value.result_id);
        return;
      }
      for (const [key, child] of Object.entries(value)) {
        if (PROVENANCE_KEYS.has(key)) add(child);
        else if ((key === "sample_row_ids" || key === "position_ids" || key === "sources") && Array.isArray(child)) {
          child.forEach(add);
        } else if (!["raw_payload","filters","query","sql","input","arguments","after","before","before_json","after_json"].includes(key)) {
          visit(child);
        }
      }
    }
  };
  visit(parsed);
  return [...ids];
}

export interface CitationValidation {
  valid: boolean;
  citedIds: string[];
  unsupportedIds: string[];
}

/**
 * Validates that every citation in the answer text is backed by a row_id
 * that appeared in this turn's tool results. An answer with zero citations
 * is valid on its own (not every response makes a factual claim needing
 * one — e.g. a refusal, or "I don't have that data") — the caller decides
 * whether zero citations is suspicious given the question asked.
 */
export function validateCitations(answerText: string, seenRowIds: ReadonlySet<string>): CitationValidation {
  const citedIds = extractCitations(answerText);
  const unsupportedIds = citedIds.filter((id) => !seenRowIds.has(id));
  return { valid: unsupportedIds.length === 0, citedIds, unsupportedIds };
}

/**
 * Removes citation brackets whose row_id was not seen in this turn's tool
 * results, leaving the surrounding prose intact.
 *
 * This replaces what used to be a second LLM call asked to "rewrite the
 * answer to remove unsupported citations". That was actively harmful: given
 * `Allowed row_ids: (none)` the repair model concluded nothing was
 * supportable and rewrote a correct answer ("Cash: $100,000.00 ... status
 * ACTIVE", straight from a successful tool call) into "I don't have
 * supporting records available to report your cash balance" — turning a
 * true statement into a false one, and on other runs deleting the exact
 * figure the user had asked for.
 *
 * A bad citation means the attribution is wrong, not that the claim is.
 * Stripping the bracket removes the false attribution and cannot delete
 * content, is deterministic, and costs no tokens or latency.
 */
export function stripUnsupportedCitations(
  answerText: string,
  seenRowIds: ReadonlySet<string>
): string {
  // Fresh regex per call — a module-level /g pattern carries lastIndex state.
  const pattern = new RegExp("[ \\t]*" + CITATION_PATTERN.source, "g");
  return (
    answerText
      .replace(pattern, (match, group: string) => {
        const ids = group.split(/\s*[,;]\s*/);
        const keep = ids.filter(id => !isReference(id) || seenRowIds.has(id));
        if (keep.length === ids.length) return match;
        return keep.length ? match.slice(0, match.indexOf("[")) + "[" + keep.join(", ") + "]" : "";
      })
      // Tidy the punctuation the removed bracket leaves behind.
      .replace(/[ \t]{2,}/g, " ")
      .replace(/[ \t]+([.,;:!?])/g, "$1")
      .replace(/\(\s*\)/g, "")
      .replace(/[ \t]+$/gm, "")
  );
}
