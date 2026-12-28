import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { verifyFinancialClaims, type Evidence, type FinancialClaim } from "./grounding.js";
import { currencyOf, recalculatePortfolio, reviewMarketValues } from "./portfolio-arithmetic.js";
import { completeMatchIds, matchOpening } from "./lookup-evidence.js";

// An insertion is allowed only when the same checker used on the delivered
// answer verifies every newly cited figure, with no other changes in meaning.
export interface CitationContext {
  evidence: Evidence;
  question: string;
  asOf?: string;
}

export function checkedInsertion(
  text: string, candidate: string, { evidence, question, asOf }: CitationContext,
  expected: number, accepts: (claim: FinancialClaim, index: number) => boolean,
  before = verifyFinancialClaims(text, evidence, question, asOf),
) {
  const after = verifyFinancialClaims(candidate, evidence, question, asOf);
  if (before.length !== after.length) return text;
  let changed = 0;
  for (const [i, claim] of after.entries()) {
    const prior = before[i]!;
    if (prior.sentence === claim.sentence) {
      if (!isDeepStrictEqual(prior, claim)) return text;
      continue;
    }
    // Inserting a total's source can change the sentence containing already
    // cited components. Preserve each component's complete proof verbatim.
    if (prior.status === "verified" && isDeepStrictEqual({ ...prior, sentence: claim.sentence }, claim)) continue;
    if (prior.reason !== "uncited" || prior.figure !== claim.figure || prior.value !== claim.value ||
        prior.kind !== claim.kind || prior.unit !== claim.unit || claim.status !== "verified" ||
        !accepts(claim, changed)) return text;
    changed++;
  }
  return changed === expected ? candidate : text;
}

// A fresh tool result alone cannot tell us which household the question meant.
export function subjectPattern(subject: string) {
  const escaped = subject.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  return new RegExp("(?<![\\p{L}\\p{N}_-])" + escaped + "(?![\\p{L}\\p{N}_-])", "giu");
}

export function citeHouseholdMatches(
  text: string, record: Record<string, unknown>, query: string, context: CitationContext,
) {
  const ids = completeMatchIds(record);
  if (!ids) return text;

  // Bind the quoted name to the lookup itself. Never derive the count from
  // IDs in the model's list or from a subset of the returned candidates.
  const line = text.split(/\r?\n/, 1)[0]!;
  const opening = matchOpening.exec(line);
  if (!opening || /[\[\]]/.test(line) || opening[1]!.toLowerCase() !== query.toLowerCase() ||
      !query || !subjectPattern(query).test(context.question)) return text;
  const end = opening[0].length;
  const candidate = text.slice(0, end) + ids.map(id => " [" + id + "]").join("") + text.slice(end);
  return checkedInsertion(text, candidate, context, 1, claim =>
    claim.method === "count_rows" && claim.unit === "household" && isDeepStrictEqual(claim.sourceIds, ids));
}

const assets = ["equity", "fixed_income", "cash"] as const;
const percent = z.number().min(0).max(100);
const weights = z.object({ equity_pct: percent, fixed_income_pct: percent, cash_pct: percent });
const allocation = z.object({
  actual: weights,
  target: weights,
  drift_pct: z.object({ equity: z.number(), fixed_income: z.number(), cash: z.number() }),
});

// Only infer a missing source for an explicitly named, current portfolio.
// Reject changes of time, population or denominator even when numbers agree.
export function currentRequest(question: string, record: Record<string, unknown>) {
  let rest = question;
  for (const subject of [record.household_name, record.household_id]) {
    if (typeof subject === "string" && subject.trim()) rest = rest.replace(subjectPattern(subject), " ");
  }
  if (rest === question || /\bhh_[\w-]+/i.test(rest)) return false;
  if (/\b(?:historical|previous|prior|past|ago|yesterday|last|next|forecast|projected|hypothetical|scenario|as of|if|20\d\d|without|excluding|another|other)\b/i.test(rest)) return false;
  // A comparison with policy can still use this review. A comparison with
  // another portfolio requires explicit citations from the assistant.
  return !/\b(?:versus|vs|compared? (?:them |it )?(?:with|to))\b(?!\s+(?:(?:the|its|their) )?(?:\w+ )?(?:target|policy)\b)/i.test(rest);
}

// An embedded allocation must follow a current review block under its
// own title. An intervening section could change the owner or date.
function reviewScope(prefix: string[], record: Record<string, unknown>, id: string) {
  if (!prefix.length) return true;
  const title = /^#{1,6} +(.+?) (?:—|–|-) portfolio review(?: vs\.? (\w+) target)?$/i.exec(prefix[0]!);
  if (!title || title[1] !== record.household_name ||
      (title[2] && title[2].toLowerCase() !== record.risk_profile) ||
      prefix.slice(1).some(line => line.startsWith("#"))) return false;
  const previous = prefix.at(-1)!;
  return prefix.length === 1 || previous === "Portfolio tables for " + record.household_id + " [" + id + "]" ||
    (previous.startsWith("|") && previous.endsWith("| [" + id + "] |"));
}

export function assetKey(label: string) {
  return assets.find(a => a === label.toLowerCase().replace(/[ -]/, "_"));
}

// Accept only a complete, explicitly labelled target split. A new heading
// citation must never become the implicit source for uncited bullets below.
const targetHeading = /^(?:#{1,6} +)?(?:\*\*(?:key )?(?:allocation|drift)(?: observations| summary)?\*\* +)?(?:\(vs\.? +)?(?:(\w+) +)?(?:targets?|policy)(?: of|:)? +(\d[^()[\]]*)\)?:$/i;
function targetFields(match: RegExpExecArray, target: z.infer<typeof weights>) {
  const fields = new Set<string>();
  for (const part of match[2]!.split(/[/,]/)) {
    const pair = /^(\d{1,3}(?:\.\d{1,2})?)% +(equity|fixed[ -]income|cash)$/i.exec(part.trim());
    const asset = pair && assetKey(pair[2]!);
    if (!asset) return;
    const key = (asset + "_pct") as keyof typeof target;
    if (fields.has(key) || Number(pair[1]) !== target[key]) return;
    fields.add(key);
  }
  if (fields.size === assets.length) return [...fields].map(key => "allocation.target." + key);
}

export function citeAllocation(
  text: string, record: Record<string, unknown>, id: string, context: CitationContext,
) {
  if (!/(\| *drift *\||\btargets?\b|\bpolicy\b)/i.test(text) || record.result_id !== id ||
      record.allocation_truncated || record.portfolio_projection) return text;
  if (!currentRequest(context.question, record) || /^(?:[ \t]*)(?:~~~|\x60\x60\x60)/m.test(text)) return text;
  const calculated = recalculatePortfolio(record, currencyOf(record));
  if (!reviewMarketValues(record, calculated)) return text;
  const policy = allocation.safeParse(record.allocation);
  if (!policy.success) return text;
  const { actual, target, drift_pct } = policy.data;
  if (Math.abs(target.equity_pct + target.fixed_income_pct + target.cash_pct - 100) > 0.011) return text;

  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(newline);
  const headers = lines.flatMap((line, i) =>
    /^\| *asset(?: class)? *\| *actual *\| *target *\| *drift *\| *$/i.test(line) ? [i] : []);
  if (!headers.length) {
    const headings = lines.flatMap((line, i) => targetHeading.test(line) ? [i] : []);
    if (headings.length !== 1) return text;
    const index = headings[0]!;
    const heading = lines[index]!;
    const match = targetHeading.exec(heading)!;
    if (match[1] && match[1].toLowerCase() !== record.risk_profile) return text;
    if (!reviewScope(lines.slice(0, index).map(line => line.trim()).filter(Boolean), record, id)) return text;
    const fields = targetFields(match, target);
    if (!fields) return text;
    lines[index] = heading.slice(0, -1) + " [" + id + "]:";
    return checkedInsertion(text, lines.join(newline), context, fields.length, (claim, i) =>
      claim.sourceIds.length === 1 && claim.sourceIds[0] === id && claim.field === fields[i]);
  }
  // Append a source column only after checking all three assets and all
  // three measures. Never replace a supplied figure or an existing citation.
  if (headers.length !== 1) return text;
  const start = headers[0]!;
  if (!/^\|(?: *:?-{3,}:? *\|){4} *$/.test(lines[start + 1] ?? "") ||
      lines[start + 5]?.trim()) return text;

  const prefix = lines.slice(0, start).map(line => line.trim()).filter(Boolean);
  const caption = prefix.pop();
  const heading = /^(?:#{1,6} +)?(?:\*\*)?(?:asset )?allocation(?: vs\.? (?:(\w+) )?target)?(?: \(% of total AUM\))?:?(?:\*\*)?$/i;
  if (caption) {
    const scope = heading.exec(caption);
    if (!scope || (scope[1] && scope[1].toLowerCase() !== record.risk_profile)) return text;
  }
  if (!reviewScope(prefix, record, id)) return text;
  const fields: string[] = [];
  const seen = new Set<string>();
  for (let i = start + 2; i < start + 5; i++) {
    const row = /^\| *(equity|fixed[ -]income|cash) *\| *(\d{1,3}(?:\.\d{1,2})?)% *\| *(\d{1,3}(?:\.\d{1,2})?)% *\| *([+−-]?\d{1,3}(?:\.\d{1,2})?) *pp *\| *$/i.exec(lines[i] ?? "");
    if (!row) return text;
    const asset = assetKey(row[1]!);
    if (!asset || seen.has(asset)) return text;
    seen.add(asset);
    const key = (asset + "_pct") as keyof typeof actual;
    if (calculated.get("allocation.actual." + key)?.value !== actual[key] ||
        calculated.get("allocation.drift_pct." + asset)?.value !== drift_pct[asset] ||
        Number(row[2]) !== actual[key] || Number(row[3]) !== target[key] ||
        Number(row[4]!.replace("−", "-")) !== drift_pct[asset]) return text;
    fields.push("allocation.actual." + key, "allocation.target." + key, "allocation.drift_pct." + asset);
  }
  lines[start] += " Source |";
  lines[start + 1] += "---|";
  for (let i = start + 2; i < start + 5; i++) lines[i] += " [" + id + "] |";
  return checkedInsertion(text, lines.join(newline), context, fields.length, (claim, i) =>
    claim.sourceIds.length === 1 && claim.sourceIds[0] === id && claim.field === fields[i]);
}
