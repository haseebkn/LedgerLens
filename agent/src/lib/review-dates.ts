import { z } from "zod/v4";
import { createResultId } from "./result-id.js";
import { subjectPattern } from "./lookup-evidence.js";

const calendar = z.object({
  household_id: z.string().regex(/^hh_[\w-]+$/),
  name: z.string().trim().min(1),
  last_review_date: z.iso.date().nullish(),
  next_review_date: z.iso.date().nullish(),
});
type Calendar = z.infer<typeof calendar>;
type Row = Record<string, unknown>;
const monthName = "(?:January|February|March|April|May|June|July|August|September|October|November|December)";
const dateText = "(?:\\d{4}-\\d\\d-\\d\\d|" + monthName + " +\\d{1,2}, +\\d{4})";
const reviewEvent = new RegExp("\\b(next|last|previous) review(?: date)?\\b[:* ]*(?:(?:is|was) )?(?:(?:scheduled|set) )?(?:(?:on|for) )?\\**(" + dateText + ")(?=\\**(?:[.,;]|\\s*\\[|$))", "i");

// Only the typed household fields establish review dates. A note, task
// deadline, proposal or account valuation date cannot supply a substitute.
export function readCalendar(tool: string, record: Row) {
  if (record.error || record.has_more || record.truncated || record.partial_result ||
      record.portfolio_projection || record.status === "ambiguous") return;
  const { result_id: id, ...payload } = record;
  let row: Calendar | undefined;
  let source: unknown;
  if (tool === "find_clients" && id === createResultId("clients", payload)) {
    if (record.truncated !== false || record.client_count !== 1 || !Array.isArray(record.clients) || record.clients.length !== 1) return;
    row = calendar.safeParse(record.clients[0]).data;
    if (!row || row.household_id !== record.clients[0].row_id) return;
    source = id;
  } else if (tool === "get_client_profile") {
    row = calendar.safeParse(record.household).data;
    if (!row || row.household_id !== record.row_id ||
        (record.household_name !== undefined && record.household_name !== row.name)) return;
    source = row.household_id;
  } else if (tool === "prepare_portfolio_review" && id === createResultId("review", payload)) {
    row = calendar.safeParse({ ...record, name: record.household_name }).data;
    source = id;
  }
  if (row && typeof source === "string") return { ...row, source };
}

// Limit corrections to explicitly labelled, cited statements for the
// current result. Never rewrite a proposed date or a historical comparison.
export function renderReviewDates(text: string, record: ReturnType<typeof readCalendar>) {
  if (!record || /~~~|\x60\x60\x60/.test(text)) return text;
  const { source, household_id: owner, name } = record;
  const date = (kind: string) => /^next$/i.test(kind) ? record.next_review_date : record.last_review_date;
  const lines = text.split("\n");
  let header: string[] | undefined;
  return lines.map((line, i) => {
    const table = /^\s*\|/.test(line);
    if (!table) header = undefined;
    if (table && /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(lines[i+1] ?? "")) {
      header = line.split("|").map(x => x.trim());
      return line;
    }
    const ids = [...line.matchAll(/\[([^\]]+)\]/g)].map(m => m[1]);
    if (!ids.length || ids.some(id => id !== source && id !== owner) ||
        /\b(?:if|would|could|should|proposed?|change|reschedule|move|instead|from|until|not|before|after|originally|requested)\b|[?"“”]/i.test(line)) return line;
    if (table) {
      const cells = line.split("|");
      if (!header || header.length !== cells.length || !header.some((heading,j) =>
        /^(?:client|household|name)(?: name)?$/i.test(heading) && cells[j]!.trim().toLowerCase() === name.toLowerCase())) return line;
      return cells.map((cell, j) => {
        const key = /^(next|last|previous) review(?: date)?$/i.exec(header![j]!);
        const actual = key && date(key[1]!);
        return actual && /^\s*\d{4}-\d\d-\d\d\s*$/.test(cell) ? cell.replace(/\d{4}-\d\d-\d\d/, actual) : cell;
      }).join("|");
    }
    const event = reviewEvent.exec(line);
    if (!event) return line;
    const subject = line.slice(0,event.index).replace(subjectPattern(name),"@");
    if (line.includes("@") || !/^\s*(?:[-*] )?\**(?:(?:the|their|@(?:['’]s|:))\** )?$/i.test(subject)) return line;
    const actual = date(event[1]!);
    if (!actual) return line;
    const written = event[2]!;
    const replacement = /^\d/.test(written) ? actual : new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC", month: "long", day: "numeric", year: "numeric",
    }).format(new Date(actual + "T00:00:00Z"));
    return line.replace(event[0], event[0].replace(written, replacement));
  }).join("\n");
}
