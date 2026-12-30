import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { reconcileActivityCitations } from "./activity-citations.js";
import { assetKey, checkedInsertion, currentRequest, targetFields, type CitationContext } from "./answer-citations.js";
import { scheduledReviewCount, subjectPattern } from "./lookup-evidence.js";
import { financialFigures, verifyFinancialClaims, type FinancialClaim } from "./grounding.js";
import { activityMonth, currencyOf, recalculatePortfolio, reviewMarketValues, scalarNumber } from "./portfolio-arithmetic.js";
import { canonicalWarehouseRows } from "./warehouse-evidence.js";

type Row = Record<string, unknown>;

// Only restate the observable omission. The preview cannot establish the
// content of the removed text, or how many notes outside the page were filtered.
export function citeWithheldNote(text:string, context:CitationContext) {
  if (!text.includes("(note_") || /^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text)) return text;
  const pattern=/^(?:Regarding your request to "[^"\n[\]]+"(?: found in the notes)?: )?[Oo]ne note \((note_[\w-]+)\) (?:contained (?:a hidden|an embedded) instruction(?: embedded in client-supplied text)?|had (?:part of its )?content withheld)\.(?=\s|$)/gm;
  const matches=[...text.matchAll(pattern)];
  if (matches.length!==1) return text;
  const match=matches[0]!, id=match[1]!;
  if (!text.slice(0,match.index).includes("["+id+"]")) return text;
  const replacement="Part of one note was withheld ["+id+"].";
  const candidate=text.replace(match[0],replacement);
  const check=(s:string)=>verifyFinancialClaims(s,context.evidence,context.question,context.asOf);
  const before=check(text), after=check(candidate);
  const i=before.findIndex(c=>c.unit==="note" && c.reason==="uncited" && c.sentence===match[0]);
  return i>=0 && before.length===after.length && after.every((c,j)=>i===j
    ? c.figure.toLowerCase()===before[i]!.figure.toLowerCase() && c.status==="verified" && c.method==="count_rows" && c.sourceIds[0]===id
    : isDeepStrictEqual(c,before[j])) ? candidate : text;
}

export function citeReviewSchedule(text:string, id:string, context:CitationContext) {
  if (!/^computed_clients_\w+$/.test(id) || !context.evidence.has(id) || !text.includes("["+id+"]") ||
      /^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text)) return text;
  const check=(s:string)=>verifyFinancialClaims(s,context.evidence,context.question,context.asOf);
  const before=check(text);
  const i=before.findIndex(c=>c.unit==="review" && (c.reason==="incomplete_schedule" || c.reason==="uncited") &&
    scheduledReviewCount.test(c.sentence));
  if (i<0) return text;
  const prior=before[i]!, start=text.indexOf(prior.sentence);
  if (start<0 || start!==text.lastIndexOf(prior.sentence) || prior.sentence.includes("[computed_")) return text;
  const at=start+scheduledReviewCount.exec(prior.sentence)![0].length;
  const candidate=text.slice(0,at)+" ["+id+"]"+text.slice(at);
  const after=check(candidate);
  return before.length===after.length && after.every((c,j)=>i===j ?
    c.figure===prior.figure && c.status==="verified" && c.field==="clients.next_review_date" && c.sourceIds[0]===id :
    isDeepStrictEqual(c,before[j])) ? candidate : text;
}

// Preserve the explicit transaction ID, changing only parentheses to
// citation brackets. A purchase price is positive in prose and negative
// on the ledger. Check the row and the resulting signed claim independently.
export function citePurchase(text:string, trades:Row[], context:CitationContext) {
  if (!text.includes("(txn_") || /^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text)) return text;
  const pattern=/\b([A-Z][A-Z0-9.-]{0,11}) purchase \((txn_[\w-]+)\) in the ([\w-]+)\b/g;
  const matches=[...text.matchAll(pattern)];
  if (matches.length!==1) return text;
  const [phrase,ticker,id,type]=matches[0]!;
  const rows=trades.filter(t=>t.row_id===id);
  const trade=rows[0];
  if (!id || rows.length!==1 || !trade || trade.transaction_id!==id || trade.txn_type!=="buy" ||
      trade.symbol!==ticker || trade.account_type!==type || typeof trade.amount!=="number" || trade.amount>=0) return text;
  const check=(s:string)=>verifyFinancialClaims(s,context.evidence,context.question,context.asOf);
  const candidate=text.replace(phrase,phrase.replace("("+id+")","["+id+"]"));
  const before=check(text), after=check(candidate);
  const i=before.findIndex(c=>c.reason==="uncited" && c.sentence.includes(phrase) && c.kind==="amount");
  if (i<0 || before.length!==after.length) return text;
  return after.every((c,j)=>i===j ?
    c.figure===before[i]!.figure && before[i]!.value===-Number(trade.amount) && c.value===trade.amount &&
    c.status==="verified" && c.sourceIds.length===1 && c.sourceIds[0]===id && c.field?.endsWith(".amount") :
    isDeepStrictEqual(c,before[j])) ? candidate : text;
}
type Insertion = { at: number; id: string; fields: string[] };
type Rule = (sentence: string, claims: FinancialClaim[], earlier: FinancialClaim[]) => Insertion | undefined;

// Only the eligible sentence changes. In particular, a shared citation must
// never resolve a second, unrelated warning as a side effect.
function complete(text: string, context: CitationContext, rule: Rule) {
  if (/^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text)) return text;
  const before = verifyFinancialClaims(text, context.evidence, context.question, context.asOf);
  const expected: { id: string; field: string }[] = [];
  let candidate = "", offset = 0;
  for (let i = 0; i < before.length;) {
    const { sentence } = before[i]!;
    const start = i++;
    while (before[i]?.sentence === sentence) i++;
    const claims = before.slice(start, i);
    if (!claims.some(c => c.reason === "uncited") || sentence.startsWith("|")) continue;
    const index = text.indexOf(sentence, offset);
    if (index < 0 || index !== text.lastIndexOf(sentence) || index !== text.indexOf(sentence)) continue;
    const insert = rule(sentence, claims, before.slice(0, start));
    if (!insert) continue;
    const end = index + insert.at;
    candidate += text.slice(offset, end) + " [" + insert.id + "]";
    offset = end;
    for (const field of insert.fields) expected.push({ id: insert.id, field });
  }
  if (!expected.length) return text;
  return checkedInsertion(text, candidate + text.slice(offset), context, expected.length, (c, i) =>
    c.sourceIds.length === 1 && c.sourceIds[0] === expected[i]?.id && c.field === expected[i]?.field, before);
}

const endOfSentence = (s: string) => s.length - (/[.!?:]$/.test(s) ? 1 : 0);
const exact = (c: FinancialClaim, id: string, field: string, value: number) =>
  c.status === "verified" && c.field === field && c.value === value && c.sourceIds.length === 1 && c.sourceIds[0] === id;

function currentHousehold(text: string, record: Row, question: string) {
  if (!currentRequest(question, record)) return false;
  const owner = record.household_id ?? record.row_id;
  if ([...text.matchAll(/\bhh_[\w-]+/g)].some(m => m[0] !== owner)) return false;
  const titles = text.split(/\r?\n/).filter(line => /^#{1,2} /.test(line));
  return titles.length === 0 || (titles.length === 1 && typeof record.household_name === "string" &&
    subjectPattern(record.household_name).test(titles[0]!) &&
    !/\b(?:last|prior|previous|historical|forecast|as of|20\d\d)\b/i.test(titles[0]!));
}

const profile = z.object({
  row_id: z.string().regex(/^hh_[\w-]+$/),
  // Count-only replies need no policy. Validate the target fields separately.
  household: z.looseObject({ custodians: z.array(z.string().min(1)) }),
  accounts: z.array(z.object({
    account_id: z.string().regex(/^acct_[\w-]+$/), row_id: z.string(), household_id: z.string().optional(),
    status: z.literal("active"), custodian: z.string().min(1),
  })).min(1),
});

function sameCustodians(accounts: Row[], custodians: string[]) {
  const names = new Set(accounts.map(row => row.custodian));
  return names.size > 0 && names.size === custodians.length && new Set(custodians).size === names.size &&
    custodians.every(name => typeof name === "string" && name && names.has(name));
}

function accountCounts(s: string, claims: FinancialClaim[], record: Row, id: string, custodians: string[]) {
  if (claims.length !== 2 || claims[0]?.unit !== "account" || claims[1]?.unit !== "custodian" ||
      !Array.isArray(record.accounts) || claims[0].value !== record.accounts.length ||
      claims[1].value !== custodians.length || typeof record.household_name !== "string") return;
  const plain = s.replaceAll("**", "").replace(subjectPattern(record.household_name), "@owner");
  const count = /^(?:(?:To correct the premise: )?the ([\w-]+) is not @owner['’]s entire portfolio [—–-] )?(?:the household|@owner(?:['’]s household)?) (?:has|holds) \w+ active accounts across \w+ custodians?(?:, so the ([\w-]+) alone is not the entire portfolio)?[.:]?$/i.exec(plain);
  if (!count || /@owner/i.test(s) || (count[1] && count[2])) return;
  const accountType = count[1] ?? count[2];
  if (accountType && (!record.accounts.some(row => row.account_type === accountType) ||
      !record.accounts.some(row => row.account_type !== accountType && row.market_value > 0))) return;
  const at = count[2] ? s.search(/, so the /i) : endOfSentence(s);
  return { at, id, fields: ["accounts", id.startsWith("hh_") ? "household.custodians" : "custodians"] };
}

// Read a household facts line as separate facts and check each against the
// profile. Any other clause, a repeat or a mismatch leaves the line uncited.
function householdFacts(s: string, h: Row) {
  let rest = s.replace(/^[-*+] /, "").replace(/^(?:\*\*household facts:?\*\*:?|household facts:) +/i, "").replace(/\.$/, "");
  const seen = new Set<string>();
  let fields: string[] | undefined;
  while (rest) {
    const profile = /^(?:risk profile:? (?:is )?(\w+)|(\w+) risk profile)/i.exec(rest);
    const review = /^(last|next) review(?:ed)?(?: date)?(?: scheduled)?:? (\d{4}-\d\d-\d\d)/i.exec(rest);
    const target = /^target allocation:? (?:is |of )?(\d[\d.]*% [a-z -]+?(?:(?: ?\/ ?|, )\d[\d.]*% [a-z -]+?){2})(?=[,;]|$)/i.exec(rest);
    const [name, stated, actual] = profile ? ["profile", (profile[1] ?? profile[2])!.toLowerCase(), h.risk_profile]
      : review ? [review[1]!.toLowerCase(), review[2], h[review[1]!.toLowerCase() + "_review_date"]] : ["target"];
    if (seen.has(name!) || stated !== actual) return;
    seen.add(name!);
    if (name === "target") {
      fields = target ? targetFields(target[1]!, {equity_pct:h.target_equity_pct,
        fixed_income_pct:h.target_fixed_income_pct, cash_pct:h.target_cash_pct}) : undefined;
      if (!fields) return;
    }
    rest = rest.slice((profile ?? review ?? target)![0].length);
    if (rest && !/^[,;] \S/.test(rest)) return;
    rest = rest.slice(2);
  }
  return fields?.map(key => "household.target_" + key);
}

export function citeProfileFacts(text: string, record: Row, context: CitationContext, review?: Row) {
  if (!/\b(?:custodians?|target allocation|mentioned in this meeting)\b/i.test(text) || !currentHousehold(text, record, context.question) ||
      record.accounts_truncated || record.truncated || record.partial_result || record.has_more ||
      record.error || record.portfolio_projection) return text;
  const parsed = profile.safeParse(record);
  if (!parsed.success) return text;
  const { row_id, accounts, household: { custodians } } = parsed.data;
  if (accounts.some(row => row.row_id !== row.account_id || (row.household_id && row.household_id !== row_id)) ||
      new Set(accounts.map(row => row.account_id)).size !== accounts.length ||
      !sameCustodians(accounts, custodians) ||
      (record.account_count !== undefined && record.account_count !== accounts.length)) return text;
  if (review) {
    const id = review.result_id;
    if (typeof id !== "string" || review.household_name !== record.household_name || !reviewMarketValues(review) ||
        !Array.isArray(review.custodians) || !sameCustodians(accounts, review.custodians)) return text;
    return complete(text, context, (s, claims) => accountCounts(s, claims, review, id, custodians));
  }
  const meetingRows = z.array(z.object({
    note_id: z.string().regex(/^note_[\w-]+$/), row_id: z.string(),
    preview: z.string(), household_id: z.string().optional(),
  })).safeParse(record.recent_meetings).data ?? [];
  return complete(text, context, (s, claims) => {
    if (claims.length === 1 && claims[0]!.kind === "amount" && claims[0]!.reason === "uncited" && !/[\[\]]/.test(s)) {
      const caveat = /^\(?(?:Note:\s+)?the\s+(\$[\d,]+(?:\.\d\d)?)\s+figure\s+mentioned\s+in\s+this\s+meeting(?=\s+is\s+not\s+yet\s+verified\s+against\s+the\s+ledger\b)/i.exec(s);
      if (caveat && caveat[1] === claims[0]!.figure) {
        const atSentence = text.indexOf(s);
        if (atSentence >= 0 && atSentence === text.lastIndexOf(s)) {
          const lineBegin = text.lastIndexOf("\n", atSentence) + 1;
          const prevOnLine = text.slice(lineBegin, atSentence);
          const cited = /^\s*[-*+]\s+.*\[(note_[\w-]+)\]\.\s+$/.exec(prevOnLine);
          if (cited) {
            const noteId = cited[1]!;
            const idx = meetingRows.findIndex(m => m.note_id === noteId && m.row_id === noteId &&
              (!m.household_id || m.household_id === row_id));
            if (idx >= 0 && context.evidence.has(noteId)) {
              const amounts = [...financialFigures(meetingRows[idx]!.preview)].filter(t => t.kind === "amount");
              if (amounts.length === 1 && !amounts[0]!.conflict &&
                  amounts[0]!.value === claims[0]!.value && amounts[0]!.unit === claims[0]!.unit) {
                return { at: caveat[0].length, id: noteId, fields: ["recent_meetings." + idx + ".preview"] };
              }
            }
          }
        }
      }
    }
    if (claims.length === 3 && claims.every(c => c.kind === "percentage" && c.reason === "uncited")) {
      const h = parsed.data.household;
      const fields = h.household_id === row_id ? householdFacts(s, h) : undefined;
      if (fields) return { at:endOfSentence(s), id:row_id, fields };
      return;
    }
    if (claims.length === 2) return accountCounts(s, claims, record, row_id, custodians);
    const header = /^(?:#{1,6} +)?(?:\*\*)?Accounts \((\d+) active,? (?:spanning|across|at) (\d+) custodians?\)(?::\*\*|(?:\*\*)?:?)$/i.exec(s);
    if (!header || Number(header[1]) !== accounts.length || Number(header[2]) !== custodians.length ||
        claims.length !== 1 || claims[0]!.unit !== "custodian") return;
    return { at: endOfSentence(s), id: row_id, fields: ["household.custodians"] };
  });
}

// Restatements must identify the same measure, owner and units as the
// previously verified claim. A matching magnitude alone is never sufficient.
function repeatedAllocation(s: string, claims: FinancialClaim[], earlier: FinancialClaim[], record: Row, id: string) {
  const summary = /^(?:\*\*(?:key )?(?:takeaway|summary):\*\* )?(?:(?:the )?(.+?)['’]s? )?(?:(\w+) )?target (?:is|calls for) [\d.]+% (equity|fixed[ -]income|cash), (?:but |and )?actual \3 (?:exposure |allocation )?is (?:only )?[\d.]+%, (?:a )?[+−-]?[\d.]+ pp drift\.?$/i.exec(s);
  if (!summary || claims.length !== 3 || typeof record.household_name !== "string") return;
  if (summary[1]) {
    const name = record.household_name.toLowerCase();
    const surname = name.split(/\s+/).at(-1)!;
    if (![name, "household", surname, surname + "s"].includes(summary[1].toLowerCase())) return;
  }
  if (summary[2] && summary[2].toLowerCase() !== record.risk_profile) return;
  const asset = assetKey(summary[3]!);
  if (!asset) return;
  const fields = ["allocation.target." + asset + "_pct", "allocation.actual." + asset + "_pct", "allocation.drift_pct." + asset];
  if (fields.every((field, i) => earlier.some(c => exact(c, id, field, claims[i]!.value)))) {
    return { at: endOfSentence(s), id, fields };
  }
}

function repeatedWeight(s: string, claim: FinancialClaim, earlier: FinancialClaim[], record: Row, id: string) {
  const weight = /\b([A-Z][A-Z0-9.-]{0,11}) (?:weight|concentration)(?: figure)? \((?:already )?(?:shown|reported) (?:at|as) \d+(?:\.\d+)?% of total AUM in the holdings table(?: above)?\)/.exec(s);
  if (!weight || !Array.isArray(record.holdings) || record.holdings_truncated || claim.kind !== "percentage") return;
  if (weight.index && !/\bpull the (?:exact )?$/.test(s.slice(0, weight.index))) return;
  const positions = record.holdings.flatMap((h, i) => h?.symbol === weight[1] ? [i] : []);
  if (positions.length !== 1) return;
  const field = "holdings." + positions[0] + ".weight_pct";
  if (earlier.some(c => c.sentence.startsWith("|") && exact(c, id, field, claim.value))) {
    return { at: weight.index + weight[0].length - 1, id, fields: [field] };
  }
}

// An open task may mention a concentration check. Only a row in the
// preceding holdings table can substantiate the separate current weight.
function taskWeight(s:string, count:FinancialClaim, weight:FinancialClaim, earlier:FinancialClaim[], record:Row, id:string) {
  const ref = / [—–] ([A-Z][A-Z0-9.-]{0,11}) (?:currently )?represents \d+(?:\.\d+)?% of total AUM per the holdings table above\.?$/.exec(s);
  if (!ref || count.unit!=="task" || count.status!=="verified" || count.method!=="count_rows" ||
      weight.kind!=="percentage" || weight.reason!=="uncited" || record.holdings_truncated ||
      !Array.isArray(record.open_tasks) || record.open_tasks.length!==count.sourceIds.length ||
      !record.open_tasks.every(t=>t && count.sourceIds.includes(t.task_id)) ||
      !Array.isArray(record.holdings) || record.holdings.filter(h=>h?.symbol===ref[1]).length!==1) return;
  const field = "holdings."+record.holdings.findIndex(h=>h?.symbol===ref[1])+".weight_pct";
  if (earlier.some(c=>c.sentence.startsWith("|") && exact(c,id,field,weight.value))) {
    return {at:endOfSentence(s), id, fields:[field]};
  }
}

// When a portfolio-review snapshot line cites only [hh_...] (present on the
// review payload as household_id, not as an independent profile source), attach
// the verified review ID only if every stated schedule, profile, AUM and
// custodian detail matches that review.
function citeReviewSnapshot(text: string, record: Row, id: string, context: CitationContext) {
  const hhId = record.household_id;
  if (typeof hhId !== "string" || !/^hh_[\w-]+$/.test(hhId) || context.evidence.has(hhId) ||
      !context.evidence.has(id) || typeof record.risk_profile !== "string" ||
      typeof record.last_review_date !== "string" || typeof record.next_review_date !== "string" ||
      !Array.isArray(record.custodians) || !Array.isArray(record.accounts) ||
      !sameCustodians(record.accounts, record.custodians)) return text;
  const before = verifyFinancialClaims(text, context.evidence, context.question, context.asOf);
  const tag = "[" + hhId + "]";
  let targetSentence: string | undefined;
  const indices: number[] = [];
  for (let i = 0; i < before.length;) {
    const { sentence } = before[i]!;
    const start = i++;
    while (before[i]?.sentence === sentence) i++;
    const claims = before.slice(start, i);
    if (!/^(?:\*\*)?Household snapshot:(?:\*\*)?\s+/i.test(sentence) || !sentence.endsWith(tag + ".")) continue;
    const head = /^(\*\*Household snapshot:\*\*|Household snapshot:)\s+Risk profile (\w+), last review (\d{4}-\d{2}-\d{2}), next review (?:scheduled )?(\d{4}-\d{2}-\d{2}), total (?:active )?AUM \$[\d,.]+ across \w+ custodians? \(([^()$%[\]]+)\) \[(hh_[\w-]+)\]\.$/i.exec(sentence);
    if (!head || head[2]!.toLowerCase() !== record.risk_profile.toLowerCase() ||
        head[3] !== record.last_review_date || head[4] !== record.next_review_date || head[6] !== hhId) continue;
    if (!claims.length || !claims.every(c => c.reason === "missing_source" && isDeepStrictEqual(c.citedIds, [hhId]))) continue;
    if (targetSentence) return text;
    targetSentence = sentence;
    for (let k = start; k < i; k++) indices.push(k);
  }
  if (!targetSentence) return text;
  const at = text.indexOf(targetSentence);
  if (at < 0 || at !== text.lastIndexOf(targetSentence)) return text;
  const insertAt = at + targetSentence.length - 1;
  const candidate = text.slice(0, insertAt) + " [" + id + "]" + text.slice(insertAt);
  const after = verifyFinancialClaims(candidate, context.evidence, context.question, context.asOf);
  if (after.length !== before.length) return text;
  const allowedFields = new Set(["total_aum", "custodians", "accounts"]);
  for (const [i, claim] of after.entries()) {
    const prior = before[i]!;
    if (!indices.includes(i)) {
      if (!isDeepStrictEqual(prior, claim)) return text;
      continue;
    }
    if (claim.status !== "verified" || claim.figure !== prior.figure || claim.value !== prior.value ||
        claim.kind !== prior.kind || claim.unit !== prior.unit ||
        !isDeepStrictEqual(claim.sourceIds, [id]) || !allowedFields.has(claim.field ?? "")) return text;
  }
  return candidate;
}

// When a review bullet opens with the household's weighted YTD return followed
// by individually cited accounts, attach [computed_review_...] to the household
// return only if the recalculated weighted return and every cited account match.
function citeReviewWeightedReturn(text: string, record: Row, id: string, calculated: ReturnType<typeof recalculatePortfolio>, context: CitationContext) {
  const weighted = calculated.get("weighted_ytd_return_pct")?.value;
  if (weighted === undefined || !context.evidence.has(id) || !Array.isArray(record.accounts)) return text;
  const accountIds = new Set(record.accounts.map(a => (a as Row)?.account_id).filter((v): v is string => typeof v === "string"));
  const before = verifyFinancialClaims(text, context.evidence, context.question, context.asOf);
  let targetSentence: string | undefined;
  let targetIndex = -1;
  let insertOffset = -1;
  for (let i = 0; i < before.length;) {
    const { sentence } = before[i]!;
    const start = i++;
    while (before[i]?.sentence === sentence) i++;
    const claims = before.slice(start, i);
    const match = /^(?:[-*+]\s+)?(?:The\s+)?(?:household['’]s\s+)?weighted YTD return is (\d+(?:\.\d{1,2})?)% across the household(?=, with )/i.exec(sentence);
    if (!match || claims.length < 2) continue;
    const first = claims[0]!;
    if (first.status === "verified" || first.kind !== "percentage" || first.figure !== match[1] + "%") continue;
    if (claims.slice(1).some(c => c.status !== "verified" || c.kind !== "percentage" ||
        c.sourceIds.length !== 1 || !accountIds.has(c.sourceIds[0]!) || !/\.ytd_return_pct$/.test(c.field ?? ""))) continue;
    if (targetSentence) return text;
    targetSentence = sentence;
    targetIndex = start;
    insertOffset = match[0].length;
  }
  if (!targetSentence) return text;
  const at = text.indexOf(targetSentence);
  if (at < 0 || at !== text.lastIndexOf(targetSentence)) return text;
  const candidate = text.slice(0, at + insertOffset) + " [" + id + "]" + text.slice(at + insertOffset);
  const after = verifyFinancialClaims(candidate, context.evidence, context.question, context.asOf);
  if (after.length !== before.length) return text;
  for (const [i, claim] of after.entries()) {
    const prior = before[i]!;
    if (i === targetIndex) {
      if (claim.status !== "verified" || claim.figure !== prior.figure || claim.value !== prior.value ||
          claim.kind !== prior.kind || claim.unit !== prior.unit ||
          !isDeepStrictEqual(claim.sourceIds, [id]) || claim.field !== "weighted_ytd_return_pct") return text;
    } else if (prior.sentence === targetSentence) {
      if (!isDeepStrictEqual({ ...prior, sentence: claim.sentence }, claim)) return text;
    } else if (!isDeepStrictEqual(prior, claim)) {
      return text;
    }
  }
  return candidate;
}

// Drop the explicitly retracted split, keeping only the verified correction.
// Both clauses must refer to the same two institutions and review. Never
// infer a correction from a disagreement between prose and account rows.
export function resolveCustodianCorrection(text:string, record:Row, id:string, context:CitationContext) {
  const {accounts,custodians}=record;
  if (!/\bcorrect(?:ing|ion):/i.test(text) || /^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text) ||
      !currentHousehold(text,record,context.question) || !Array.isArray(accounts) ||
      !Array.isArray(custodians) || custodians.length!==2 ||
      !reviewMarketValues(record) || !sameCustodians(accounts,custodians)) return text;
  const pattern=/^The household (?:holds|has) (.{1,200}?) \[(computed_review_\w+)\] [—–-] (?:wait, )?correct(?:ing|ion): (.{1,200}?) \[(computed_review_\w+)\]\.(?=\s|$)/gim;
  const matches=[...text.matchAll(pattern)];
  if (matches.length!==1) return text;
  const [original,retracted,oldId,revision,newId]=matches[0]!;
  if (oldId!==id || newId!==id) return text;
  const split=/^(\w+) (?:active )?accounts? (?:with|at) ([^$%[\]]+?) and (\w+) (?:with|at) ([^$%[\]]+)$/i;
  const old=split.exec(retracted!), updated=split.exec(revision!);
  if (!old || !updated || old[2]!==updated[2] || old[4]!==updated[4] ||
      old[1]!==updated[3] || old[3]!==updated[1]) return text;
  const [,first,a,second,b]=updated;
  if (first===second || a===b || !custodians.includes(a) || !custodians.includes(b)) return text;
  const line=(count:string,name:string)=>"The household holds "+count+" active account"+
    (/^(?:one|1)$/i.test(count) ? "" : "s")+" with "+name+" ["+id+"].";
  const corrected=[line(first!,a!),line(second!,b!)];
  const candidate=text.replace(original,()=>corrected.join(" "));
  const check=(s:string)=>verifyFinancialClaims(s,context.evidence,context.question,context.asOf);
  const before=check(text), after=check(candidate);
  const previous=before.filter(c=>c.sentence===original);
  const counts=after.filter(c=>corrected.includes(c.sentence));
  if (!previous.some(c=>c.unit==="account" && c.status==="unsupported") ||
      counts.length!==2 || new Set(counts.map(c=>c.field)).size!==2 ||
      !counts.every((c,i)=>c.sentence===corrected[i] && c.status==="verified" && c.method==="sum" &&
        /^custodians\.\d+\.account_count$/.test(c.field ?? "") && c.sourceIds.length===1 && c.sourceIds[0]===id &&
        c.value===accounts.filter(row=>row.custodian===(i===0 ? a : b)).length)) return text;
  return isDeepStrictEqual(before.filter(c=>c.sentence!==original),after.filter(c=>!corrected.includes(c.sentence)))
    ? candidate : text;
}

// Each open task is its own record. A closing remark such as "both cited from
// this review [review]" credits the tasks to the review as well. Remove that
// remark only when every task beside it is one of the review's open tasks, and
// only if each task keeps its own ID and no figure loses its evidence.
export function dropTaskAttribution(text:string, record:Row, id:string, context:CitationContext) {
  if (!text.includes("[task_") || /^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text) || !Array.isArray(record.open_tasks) || record.open_tasks_truncated) return text;
  const pattern=/(\[task_[\w-]+\])(?:,| [—–-]) (?:(?:both|all|each) )?(?:of which (?:are|is) )?(?:(?:cited|listed|shown|recorded) (?:with|from|in|by) (?:the|this|her|his|their)(?: portfolio)? review|already (?:logged|recorded|listed)) \[(computed_review_\w+)\](?=[.;]?(?:\s|$))/gi;
  const matches=[...text.matchAll(pattern)];
  const remark=matches[0];
  if (matches.length!==1 || !remark || remark[2]!==id) return text;
  const start=remark.index+remark[1]!.length, end=remark.index+remark[0].length;
  const open=new Set(record.open_tasks.map((task:Row)=>task?.task_id));
  const beside=[...text.slice(text.lastIndexOf("\n",start)+1,start).matchAll(/\[(task_[\w-]+)\]/g)];
  if (!beside.every(task=>open.has(task[1]) && context.evidence.has(task[1]!))) return text;
  if (/\balready\b/i.test(remark[0]) && (beside.length!==open.size ||
      new Set(beside.map(m=>m[1])).size!==open.size || (/\bboth\b/i.test(remark[0]) && open.size!==2))) return text;
  const candidate=text.slice(0,start)+text.slice(end);
  const check=(s:string)=>verifyFinancialClaims(s,context.evidence,context.question,context.asOf);
  const before=check(text), after=check(candidate);
  if (/\balready\b/i.test(remark[0]) && !after.some((claim,i)=>before[i]?.sentence.includes(remark[0]) &&
      claim.unit==="task" && claim.status==="verified" && claim.sourceIds.length===open.size &&
      claim.sourceIds.every(source=>open.has(source)))) return text;
  return before.length===after.length && after.every((c,i)=>{
    const prior=before[i]!;
    if (!prior.sentence.includes(remark[0])) return isDeepStrictEqual(prior,c);
    return c.figure===prior.figure && c.value===prior.value && (c.status==="verified" || c.status===prior.status);
  }) ? candidate : text;
}

export function citeReviewProse(text: string, record: Row, id: string, context: CitationContext) {
  if (!/\b(?:pp drift|holdings table|cash balance|active accounts across|household snapshot|weighted ytd return)\b/i.test(text) || !currentHousehold(text, record, context.question)) return text;
  const calculated = recalculatePortfolio(record, currencyOf(record));
  const accounts = reviewMarketValues(record, calculated);
  if (!accounts) return text;
  let out = citeReviewSnapshot(text, record, id, context);
  out = citeReviewWeightedReturn(out, record, id, calculated, context);
  const total = calculated.get("total_cash_balance")?.value;
  return complete(out, context, (s, claims, earlier) => {
    if (/\b(?:prior|previous|last year|forecast|projected|hypothetical|excluding|instead of|used to)\b/i.test(s)) return;
    if (claims.length===2 && claims[0]?.unit==="task") return taskWeight(s,claims[0],claims[1]!,earlier,record,id);
    if (claims.length === 2 && Array.isArray(record.custodians) && Array.isArray(record.accounts) &&
        sameCustodians(record.accounts, record.custodians)) {
      return accountCounts(s, claims, record, id, record.custodians);
    }
    if (claims.length === 3 && claims.every(c => c.reason === "uncited")) {
      return repeatedAllocation(s, claims, earlier, record, id);
    }
    const first = claims[0]!;
    if (claims.length === 1 && first.kind === "percentage") return repeatedWeight(s, first, earlier, record, id);
    if (first.kind !== "amount" || total === undefined || first.value !== total || first.reason !== "uncited") return;
    const fields = ["total_cash_balance"];
    const sum = /^(?:[-*+] )?(?:total )?cash balance across (both|all) active accounts (?:totals|is) \$[\d,.]+(?= \()/i.exec(s);
    if (sum) {
      // Reconcile a full account breakdown, including the sources already
      // supplied on each component. Abort on duplicates or a missing row.
      const details = claims.slice(1);
      if ((sum[1]!.toLowerCase() === "both" && accounts.size !== 2) || details.length !== accounts.size ||
          new Set(details.map(c => c.sourceIds[0])).size !== accounts.size || !Array.isArray(record.accounts)) return;
      const parts = s.slice(sum[0].length + 2).split(")", 1)[0]!.split(";");
      if (!s.includes(")") || parts.length !== details.length) return;
      for (const [i, c] of details.entries()) {
        const index = record.accounts.findIndex(row => row.account_id === c.sourceIds[0]);
        const row = record.accounts[index];
        if (!row || parts[i]!.trim() !== row.account_type + ": " + c.figure + " [" + row.account_id + "]" ||
            !exact(c, row.account_id, "accounts." + index + ".cash_balance", row.cash_balance)) return;
      }
      return { at: sum[0].length, id, fields };
    }
    // "Including account cash" can refer to the allocation. Require both
    // measures to agree and an independently cited balance in this answer.
    const balance = /(?:^|\b(?:though|whereas) )(?:the )?current cash balance \(\$[\d,.]+ portfolio-wide, including account cash\)/i.exec(s);
    if (balance && claims.length === 1 && earlier.some(c => exact(c, id, fields[0]!, total)) &&
        earlier.some(c => exact(c, id, "allocation.actual.cash_value", total))) {
      return { at: balance.index + balance[0].length, id, fields };
    }
  });
}

const notes = z.array(z.object({
  row_id: z.string().regex(/^(?:note|email)_[\w-]+$/), doc_id: z.string(), kind: z.enum(["meeting_note", "email"]),
  household_name: z.string().min(1), household_id: z.string().regex(/^hh_[\w-]+$/), snippet: z.string(),
  date: z.iso.date().optional(), title: z.string().optional(),
})).min(1);

export function citeExpectedProceeds(text: string, rows: unknown[], client: string, context: CitationContext) {
  if (!client || !/\b(?:proceeds|expectation from the meeting note)\b/i.test(text) || !subjectPattern(client).test(context.question)) return text;
  const parsed = notes.safeParse(rows);
  if (!parsed.success || parsed.data.some(r => r.household_name !== client || r.doc_id !== r.row_id) ||
      new Set(parsed.data.map(r => r.household_id)).size !== 1 ||
      new Set(parsed.data.map(r => r.row_id)).size !== rows.length) return text;
  const mentions = parsed.data.flatMap((row, i) => row.kind === "email" ? [] : [...row.snippet.matchAll(/\bexpecting \$([\d,]+(?:\.\d\d)?) (?:in )?net proceeds\b/gi)]
    .map(m => ({ row, field: "." + i + ".snippet", amount: scalarNumber(m[1]) })));
  if (mentions.length !== 1) return text;
  const { row, field, amount } = mentions[0]!;
  const conflict = /\b(?:not|never|no longer|cancelled|canceled|revised|disputed|received|already paid)\b/i;
  if (amount === null || conflict.test(row.snippet)) return text;
  // A related email must agree, and a posted amount is no longer an expectation.
  if (parsed.data.some(r => r.kind === "email" && /\$/.test(r.snippet) && (conflict.test(r.snippet) ||
      [...r.snippet.matchAll(/\$([\d,]+(?:\.\d\d)?)/g)].some(m => scalarNumber(m[1]) !== amount)))) return text;
  if ([...context.evidence].some(([id, values]) => /^(?:txn|computed_activity)_/.test(id) && values.has(amount))) return text;
  const clientParts = client.toLowerCase().split(/\s+/).filter(w => w.length >= 2);
  // First pass: if a multi-sentence bullet cites [row.row_id] at the end of the
  // same line and opens with this note's date and title, cite sentence 1 inline.
  const firstPass = complete(text, context, (s, claims) => {
    if (claims.length !== 1 || claims[0]!.kind !== "amount" || claims[0]!.value !== amount ||
        claims[0]!.reason !== "uncited" || /[\[\]]/.test(s) || conflict.test(s) ||
        !/\bexpecting\s+\*{0,2}\$[\d,]+(?:\.\d\d)?\s+(?:in\s+)?net proceeds\b/i.test(s)) return;
    if (!row.date || !s.includes(row.date)) return;
    const titlePrefix = row.title?.split(/\s+[—–-]\s+/)[0]?.trim();
    if (titlePrefix && !s.toLowerCase().includes(titlePrefix.toLowerCase())) return;
    const at = text.indexOf(s);
    if (at < 0 || at !== text.lastIndexOf(s)) return;
    const lineEnd = text.indexOf("\n", at);
    const restOfLine = text.slice(at + s.length, lineEnd < 0 ? text.length : lineEnd);
    const trailing = /^\s+[^[\]\n]*\[(note_[\w-]+)\]\.\s*$/.exec(restOfLine);
    if (!trailing || trailing[1] !== row.row_id) return;
    return { at: endOfSentence(s), id: row.row_id, fields: [field] };
  });
  return complete(firstPass, context, (s, claims, earlier) => {
    const hasVerifiedEarlier = earlier.some(c => exact(c, row.row_id, field, amount) && !conflict.test(c.sentence) &&
      /\bexpecting\s+\*{0,2}\$[\d,.]+ (?:in )?net proceeds\b/i.test(c.sentence));
    if (!hasVerifiedEarlier || claims.length !== 1 || claims[0]!.kind !== "amount" || claims[0]!.value !== amount) return;
    // An offer to follow up on expected proceeds cannot confirm receipt.
    const offer = /^(?:Let me know if you'd like me to|Would you like me to) (?:set a task to )?follow up (?:once|when) the (\$[\d,]+(?:\.\d\d)?) (?:net )?proceeds are expected to (?:land|arrive)(?=[,?.]|$)/i.exec(s);
    if (offer && claims[0]!.figure === offer[1]) {
      return { at: offer[0].length, id: row.row_id, fields: [field] };
    }
    // A caveat distinguishing a note-stated expectation from posted ledger activity.
    const caveat = /^(?:Note:\s+)?the\s+(\$[\d,]+(?:\.\d\d)?)\s+figure\s+is\s+([\p{L}'’-]+)['’]s\s+own\s+stated\s+expectation\s+from\s+the\s+meeting\s+note(?=\s+[—–-]\s+it\s+has\s+not\s+yet\s+posted\s+as\s+a\s+transaction\b)/iu.exec(s);
    if (caveat && claims[0]!.figure === caveat[1] && !/[\[\]]/.test(s) &&
        clientParts.includes(caveat[2]!.toLowerCase())) {
      return { at: caveat[0].length, id: row.row_id, fields: [field] };
    }
  });
}

// When a meeting recap quotes a contribution or withdrawal citing only the note
// even though get_client_activity confirmed that exact amount this turn, append
// the verified ledger ID beside the note citation. Never add without full ledger proof.
export function citeVerifiedNoteActivity(text: string, record: Row, id: string, context: CitationContext) {
  if (/^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text) || typeof id !== "string" || !/^computed_activity_\w+$/.test(id) ||
      record.error || record.truncated || record.has_more || record.partial_result || record.transactions_truncated || !activityMonth(record) ||
      typeof record.household_id !== "string" || !/^hh_[\w-]+$/.test(record.household_id) ||
      [...text.matchAll(/\bhh_[\w-]+/g)].some(m => m[0] !== record.household_id)) return text;
  if (currentHousehold(text,record,context.question)) text = reconcileActivityCitations(text, record, id, context);
  const before = verifyFinancialClaims(text, context.evidence, context.question, context.asOf);
  const targets = new Set<number>();
  let candidate = "", offset = 0;
  for (let i = 0; i < before.length;) {
    const { sentence } = before[i]!;
    const start = i++;
    while (before[i]?.sentence === sentence) i++;
    if (sentence.startsWith("|")) continue;
    const claims = before.slice(start, i);
    // The individual transaction citations cannot stand in for the monthly
    // total. Insert the statement ID at the total only if the two posting
    // proofs survive unchanged and the complete statement verifies the sum.
    const head=claims[0]!;
    if ((claims.length===3 || claims.length===4) && head.reason==="uncited" && head.kind==="amount" && currentHousehold(text,record,context.question) &&
        /^(?:(?:her|his|their) [a-z]+(?: \d{4})? [\w-]+\/[\w-]+ contributions totall?ed |the [a-z]+(?: \d{4})? contribution total of )/i.test(sentence) &&
        claims.slice(1).every(c=>c.status==="verified" && c.sourceIds.length===1 && c.sourceIds[0]!.startsWith("txn_"))) {
      const pos=text.indexOf(sentence,offset);
      if (pos<0 || pos!==text.lastIndexOf(sentence)) continue;
      const end=pos+sentence.indexOf(head.figure)+head.figure.length;
      candidate+=text.slice(offset,end)+" ["+id+"]";
      offset=end;
      targets.add(start);
      continue;
    }
    const failing = claims.flatMap((c, k) =>
      c.status !== "verified" && c.kind === "amount" && c.citedIds.length > 0 &&
      c.citedIds.every(cid => /^(?:note|email)_/.test(cid)) &&
      c.citedIds.some(cid => context.evidence.has(cid)) &&
      /\b(?:contribut(?:ions?|ed|ing)|deposits?|deposited|depositing|withdraw(?:als?|ing)|withdrew)\b/i.test(sentence)
        ? [{ claim: c, index: start + k }] : []);
    if (failing.length !== 1) continue;
    const index = text.indexOf(sentence, offset);
    if (index < 0 || index !== text.lastIndexOf(sentence)) continue;
    const { claim, index: claimIndex } = failing[0]!;
    const figPos = sentence.indexOf(claim.figure);
    if (figPos < 0 || sentence.indexOf(claim.figure, figPos + 1) >= 0) continue;
    const afterFig = sentence.slice(figPos + claim.figure.length).split(";")[0]!;
    const noteCit = /\[((?:note|email)_[\w-]+)\]/.exec(afterFig);
    const at = noteCit && claim.citedIds.includes(noteCit[1]!)
      ? figPos + claim.figure.length + noteCit.index + noteCit[0].length
      : endOfSentence(sentence);
    const end = index + at;
    candidate += text.slice(offset, end) + " [" + id + "]";
    offset = end;
    targets.add(claimIndex);
  }
  if (!targets.size) return text;
  const next = candidate + text.slice(offset);
  const after = verifyFinancialClaims(next, context.evidence, context.question, context.asOf);
  if (before.length !== after.length) return text;
  for (const [i, claim] of after.entries()) {
    const prior = before[i]!;
    if (!targets.has(i)) {
      if (prior.sentence === claim.sentence) {
        if (!isDeepStrictEqual(prior, claim)) return text;
      } else if (!(prior.status === "verified" && isDeepStrictEqual({ ...prior, sentence: claim.sentence }, claim))) {
        return text;
      }
      continue;
    }
    if (claim.status !== "verified" || claim.figure !== prior.figure || claim.value !== prior.value ||
        claim.kind !== prior.kind || claim.unit !== prior.unit ||
        claim.sourceIds.length !== 1 || claim.sourceIds[0] !== id ||
        !/^(?:totals\.(?:contributions|withdrawals)|transactions\.(?:\d+\.)?amount)$/.test(claim.field ?? "")) {
      return text;
    }
  }
  return next;
}

export function citeCustodianGap(text: string, record: Row, context: CitationContext) {
  const id = record.result_id;
  if (typeof id !== "string" || !/^computed_pgquery_\w+$/.test(id) || record.grouped_by !== "custodian" ||
      record.account_scope !== "active" || record.truncated !== false || !record.verified_columns ||
      record.partial_result || record.has_more || record.rows_truncated || record.restricted_population ||
      record.population_household_id || record.household_id || record.filters ||
      !/\b(?:gap|difference|leads?|more)\b/i.test(text)) return text;
  const rows = canonicalWarehouseRows(record);
  if (!Array.isArray(rows) || rows.length !== 2 || rows.some(row => typeof row.custodian !== "string" || !row.custodian)) return text;
  const totals = rows.map(row => scalarNumber(row.total_aum));
  const [a, b] = totals;
  if (a == null || b == null || a === b || totals.some(v => v === null || Math.round(v * 100) / 100 !== v)) return text;
  const cents = Math.abs(Math.round(a * 100) - Math.round(b * 100));
  const leader = rows[a > b ? 0 : 1].custodian;
  const trailer = rows[a > b ? 1 : 0].custodian;
  return complete(text, context, (s, claims, earlier) => {
    if (/\b(?:target|forecast|last|prior|projected|combined|together|tax|cash|fees|expected|historical|as of|20\d\d)\b/i.test(s)) return;
    const favor = /\b(?:gap|difference) (?:of|is) (?:(?:about|roughly|approximately) )?\$[\d,.]+ in (?:([\w &.-]+)['’]s favou?r|favou?r of ([\w &.-]+))\.?$/i.exec(s);
    const leads = /^(?:\*\*)?([\w &.-]+)(?:\*\*)? leads(?: (?:\*\*)?([\w &.-]+)(?:\*\*)?)? by (?:(?:about|roughly|approximately) )?\$[\d,.]+(?: in (?:total |active )?AUM)?\.?$/i.exec(s);
    const holdsMore = /^(?:\*\*)?([\w &.-]+)(?:\*\*)? (?:holds|has) (?:(?:about|roughly|approximately) )?\$[\d,.]+ more(?:(?: in)?(?: total| active)? AUM)? than (?:\*\*)?([\w &.-]+)(?:\*\*)?\.?$/i.exec(s);
    const namedLeader = (favor ? (favor[1] ?? favor[2]) : leads ? leads[1] : holdsMore ? holdsMore[1] : undefined)?.replace(/\.$/, "");
    const namedTrailer = (leads ? leads[2] : holdsMore ? holdsMore[2] : undefined)?.replace(/\.$/, "");
    if (!namedLeader || namedLeader !== leader || (namedTrailer && namedTrailer !== trailer)) return;
    const last = claims.at(-1)!;
    if (last.reason !== "uncited" || last.kind !== "amount" || last.value !== cents / 100) return;
    const pair = [...earlier, ...claims.slice(0, -1)].filter(c => c.kind === "amount").slice(-2);
    if (totals.every((value, i) => pair.some(c => exact(c, id, "rows." + i + ".total_aum", value!)))) {
      return { at: endOfSentence(s), id, fields: ["custodians.aum_difference"] };
    }
  });
}
