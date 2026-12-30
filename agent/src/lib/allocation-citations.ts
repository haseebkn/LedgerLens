import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { assetKey, checkedInsertion, currentRequest, type CitationContext } from "./answer-citations.js";
import { financialFigures, verifyFinancialClaims, type FinancialClaim } from "./grounding.js";
import { subjectPattern } from "./lookup-evidence.js";
import { reviewMarketValues } from "./portfolio-arithmetic.js";

type Row = Record<string, unknown>;
const meeting = z.object({
  note_id: z.string().regex(/^note_[\w-]+$/), row_id: z.string(), meeting_date: z.iso.date(),
  excerpt: z.string().optional(), preview: z.string().optional(), household_id: z.string().optional(),
});
const hit = z.object({
  kind: z.enum(["meeting_note","email"]), doc_id: z.string(), row_id: z.string(), citation: z.string(),
  household_id: z.string(), household_name: z.string(), date: z.iso.date(), snippet: z.string(),
  error: z.never().optional(), partial_result: z.literal(false).optional(), truncated: z.literal(false).optional(),
});

function inHousehold(text: string, id: unknown, context: CitationContext) {
  return typeof id === "string" && /^hh_[\w-]+$/.test(id) && !/^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text) &&
    [...(text + "\n" + context.question).matchAll(/\bhh_[\w-]+/g)].every(m => m[0] === id);
}

// A statement about a yearly planning estimate must come from a document
// describing that expense and cadence, even if another amount is identical.
function annualTuition(doc: string, claim: FinancialClaim) {
  const amounts = [...financialFigures(doc)].filter(t => t.kind === "amount");
  if (amounts.length !== 1 || amounts[0]!.conflict ||
      amounts[0]!.value !== claim.value || amounts[0]!.unit !== claim.unit) return false;
  const {index, figure} = amounts[0]!;
  return /\btuition(?: (?:and|plus) residence)? (?:is|will be|of) $/i.test(doc.slice(0,index)) &&
    /^(?:\/| per )year\b/i.test(doc.slice(index+figure.length));
}

function addEstimate(text: string, context: CitationContext, before: FinancialClaim[], target: FinancialClaim,
  noteId: string, emailId?: string, referenceOverride?: string) {
  const reference = referenceOverride ?? (emailId ? "from the meeting and email" : "from the meeting note only");
  const {sentence, value} = target;
  if (target.kind !== "amount" || !sentence.includes(reference) ||
      (!sentence.includes(target.figure + "/year figure ") && !sentence.includes(target.figure + "/year tuition estimate "))) return text;
  const start = text.indexOf(sentence);
  if (start < 0 || start !== text.lastIndexOf(sentence) || /[\[\]]/.test(sentence)) return text;
  const end = start + sentence.indexOf(reference) + reference.length;
  const candidate = text.slice(0,end) + " [" + noteId + "]" + (emailId ? " [" + emailId + "]" : "") + text.slice(end);
  return checkedInsertion(text,candidate,context,1,c => c.value === value && c.sourceIds.length === 1 &&
    c.sourceIds[0] === noteId && /^recent_meetings\.\d+\.(?:excerpt|preview)$/.test(c.field ?? ""),before);
}

// A review comparison and its explanatory note have different sources.
// Reuse the table's verified proof for both percentages or change neither.
function citePair(text: string, context: CitationContext, pair: RegExpExecArray, id: string, noteId: string) {
  const before = verifyFinancialClaims(text,context.evidence,context.question,context.asOf);
  const indices = before.flatMap((c,i) => c.sentence.includes(pair[0]) ? [i] : []);
  if (indices.length !== 2) return text;
  const end = pair.index + pair[0].length;
  const candidate = text.slice(0,end) + " [" + id + "]" + text.slice(end);
  const after = verifyFinancialClaims(candidate,context.evidence,context.question,context.asOf);
  if (after.length !== before.length) return text;
  for (const [i,c] of after.entries()) {
    const prev = before[i]!;
    const pos = indices.indexOf(i);
    if (pos < 0) {
      if (!isDeepStrictEqual(c,prev)) return text;
      continue;
    }
    const field = "allocation." + (pos === 0 ? "actual." : "target.") + assetKey(pair[1]!) + "_pct";
    const proof = (p:FinancialClaim) => p.status === "verified" && p.field === field &&
      p.sourceIds.length === 1 && p.sourceIds[0] === id && p.value === prev.value;
    if (prev.citedIds.length !== 1 || prev.citedIds[0] !== noteId || prev.status === "verified" ||
        c.kind !== "percentage" || c.figure !== prev.figure || !proof(c) ||
        !before.slice(0,i).some(p => p.sentence.startsWith("|") && proof(p))) return text;
  }
  return candidate;
}

function citeAdjacentTuitionCaveat(text: string, review: Row, context: CitationContext) {
  const claims = verifyFinancialClaims(text, context.evidence, context.question, context.asOf);
  const estimates = claims.filter(c => c.reason === "uncited" && c.kind === "amount" &&
    /the \$[\d,]+(?:\.\d\d)?\/year tuition estimate comes (?:directly )?from (that note|the meeting note(?: only)?), not from posted (?:transaction )?activity\b/i.test(c.sentence));
  if (estimates.length !== 1) return text;
  const estimate = estimates[0]!;
  const refMatch = /comes (?:directly )?(from (?:that note|the meeting note(?: only)?)), not from posted (?:transaction )?activity\b/i.exec(estimate.sentence);
  if (!refMatch || /[\[\]]/.test(estimate.sentence)) return text;
  const start = text.indexOf(estimate.sentence);
  if (start < 0 || start !== text.lastIndexOf(estimate.sentence)) return text;
  const lineBegin = text.lastIndexOf("\n", start) + 1;
  const prevOnLine = text.slice(lineBegin, start);
  const cited = /\bin an? ([A-Za-z]+)(?: (20\d\d))? meeting\b[^[\]\n]*\btuition\b[^[\]\n]*\b([A-Z][a-z'-]+)['’]s\b[^[\]\n]*\[(note_[\w-]+)\]\.\s+$/.exec(prevOnLine);
  if (!cited) return text;
  const [, monthWord, yearWord, beneficiary, noteId] = cited;
  const meetings = z.array(meeting).safeParse(review.recent_meetings).data?.filter(m => m.note_id === noteId);
  if (meetings?.length !== 1) return text;
  const m = meetings[0]!;
  if (!m.excerpt || m.row_id !== m.note_id || (m.household_id && m.household_id !== review.household_id) ||
      !subjectPattern(beneficiary!).test(m.excerpt) ||
      (yearWord && !m.meeting_date.startsWith(yearWord)) ||
      new Date(m.meeting_date).toLocaleString("en-US", { month: "long", timeZone: "UTC" }).toLowerCase() !== monthWord!.toLowerCase() ||
      !annualTuition(m.excerpt, estimate)) return text;
  return addEstimate(text, context, claims, estimate, m.note_id, undefined, refMatch[1]!);
}

export function citeReviewEvidence(text: string, review: Row, context: CitationContext) {
  if (!currentRequest(context.question,review) || !inHousehold(text,review.household_id,context) ||
      review.partial_result || review.truncated || typeof review.result_id !== "string" || !reviewMarketValues(review)) return text;
  const pairs = [...text.matchAll(/^(?:[-*+] )?(?:The )?(?:large |elevated )?(cash|equity|fixed[ -]income) position \(\d+(?:\.\d+)?% actual (?:vs\.?|versus) \d+(?:\.\d+)?% target\)/gim)];
  if (pairs.length !== 1) return citeAdjacentTuitionCaveat(text, review, context);
  const pair = pairs[0]!;
  const explanation = /^ is [^$%[\]\n]*?\bdiscussed in an? ([a-z]+) meeting\b[^$%[\]\n]*?\btuition\b[^$%[\]\n]*?\b([a-z'-]+)['’]s (20\d\d) university costs \[(note_[\w-]+)\]/i.exec(text.slice(pair.index+pair[0].length));
  if (!explanation) return citeAdjacentTuitionCaveat(text, review, context);
  const meetings = z.array(meeting).safeParse(review.recent_meetings).data?.filter(m => m.note_id === explanation[4]);
  if (meetings?.length !== 1) return text;
  const m = meetings[0]!;
  if (!m.excerpt || m.row_id !== m.note_id || (m.household_id && m.household_id !== review.household_id) ||
      !subjectPattern(explanation[2]!).test(m.excerpt) || !subjectPattern(explanation[3]!).test(m.excerpt) ||
      new Date(m.meeting_date).toLocaleString("en-US",{month:"long",timeZone:"UTC"}).toLowerCase() !== explanation[1]!.toLowerCase()) return text;
  const paired = citePair(text,context,pair,review.result_id,m.note_id);
  if (paired === text) return text;
  const claims = verifyFinancialClaims(paired,context.evidence,context.question,context.asOf);
  const estimates = claims.filter(c => c.reason === "uncited" && c.sentence.includes("/year figure comes from the meeting note only"));
  if (estimates.length !== 1 || paired.indexOf(estimates[0]!.sentence) <= pair.index ||
      !annualTuition(m.excerpt,estimates[0]!)) return paired;
  return addEstimate(paired,context,claims,estimates[0]!,m.note_id);
}

export function citeEducationEstimate(text: string, profile: Row, hits: unknown[], context: CitationContext, receipt?:Row) {
  if (profile.error || profile.truncated || profile.partial_result || !inHousehold(text,profile.row_id,context) ||
      typeof profile.household_name !== "string" ||
      !profile.household_name.trim() || !subjectPattern(profile.household_name).test(context.question) ||
      !/\btuition\b/i.test(context.question)) return text;
  const docs = z.array(hit).length(2).safeParse(hits).data;
  if (!docs || docs.some(d => d.household_id !== profile.row_id || d.household_name !== profile.household_name ||
      d.doc_id !== d.row_id || d.citation !== "[" + d.doc_id + "]" || !context.evidence.has(d.doc_id))) return text;
  const note = docs.find(d => d.kind === "meeting_note");
  const email = docs.find(d => d.kind === "email");
  if (!note || !email || !/^email_[\w-]+$/.test(email.doc_id) || email.date < note.date) return text;
  const meetings = z.array(meeting).safeParse(profile.recent_meetings).data?.filter(m => m.note_id === note.doc_id);
  if (meetings?.length !== 1) return text;
  const m = meetings[0]!;
  if (!m.preview || m.row_id !== note.doc_id || m.meeting_date !== note.date ||
      (m.household_id && m.household_id !== profile.row_id)) return text;
  const claims = verifyFinancialClaims(text,context.evidence,context.question,context.asOf);
  const plan = /\b([a-z'-]+)['’]s ([a-z]+ 20\d\d) tuition\b/i.exec(context.question);
  if (!plan) return text;
  const matchesPlan = (s:string) => subjectPattern(plan[1]!).test(s) && subjectPattern(plan[2]!).test(s);
  const supported = (estimate:FinancialClaim) =>
    [m.preview!,note.snippet,email.snippet].every(s => annualTuition(s,estimate) && matchesPlan(s));
  // The profile at the end of a draft recap can cite the next review
  // date, but it cannot substantiate the cost quoted in the draft.
  const term=claims.length===1 ? claims[0] : undefined;
  if (term?.kind==="amount" && term.status!=="verified" &&
      receipt && receipt.householdId===profile.row_id && receipt.kind==="draft_follow_up" && receipt.status==="pending" &&
      Array.isArray(receipt.sources) && receipt.sources.includes(note.doc_id) && receipt.sources.includes(email.doc_id)) {
    const body=z.object({body:z.string()}).safeParse(receipt.after).data?.body;
    const date=z.object({next_review_date:z.iso.date()}).safeParse(profile.household).data?.next_review_date;
    const sentence=term.sentence, start=text.indexOf(sentence), prefix=text.slice(0,start);
    const prior=prefix.trimEnd().split(/(?:[.!?]\s+|\n)/).at(-1) ?? "";
    const mention=/^(?:The|This) (?:draft|email) (?:recaps|summarizes|mentions|includes|covers) the /i.exec(sentence);
    const rest=sentence.slice(mention?.[0].length);
    const rate=/^(?:\/year| per year)\b/i.exec(rest.slice(term.figure.length));
    const tail=rest.slice(term.figure.length+(rate?.[0].length ?? 0));
    const estimate=/^ (?:([a-z]+|\d+)[- ]year )?(?:tuition )?estimate\b/i.exec(tail);
    const years=estimate?.[1];
    const dated=term.citedIds.length===1 && term.citedIds[0]===profile.row_id && date &&
      tail.endsWith("review on "+date+" ["+profile.row_id+"].") && !/[\[\]]/.test(tail.slice(0,tail.lastIndexOf("[")));
    const uncited=term.reason==="uncited" && !/[\[\]]/.test(sentence);
    if (mention && rest.startsWith(term.figure) && rate && estimate && start===text.lastIndexOf(sentence) &&
        (dated || uncited) && (!years || [m.preview,note.snippet,body].every(s=>s && subjectPattern("for "+years+" years").test(s))) &&
        !/\b(?:paid|posted|received|deposited|withdrawn|contributed|monthly)\b/i.test(tail) &&
        prior.includes(note.citation) && prior.includes(email.citation) && subjectPattern(plan[1]!+"'s").test(prior.replaceAll("’","'")) &&
        body && matchesPlan(body) && supported(term) && [...financialFigures(body)].filter(t=>t.kind==="amount").some(t=>
          t.value===term.value && t.unit===term.unit && !t.conflict && /^(?: per |\/)year\b/i.test(body.slice(t.index+t.figure.length)))) {
      const at=start+mention[0].length+term.figure.length+rate[0].length;
      const candidate=text.slice(0,at)+" "+note.citation+" "+email.citation+text.slice(at);
      const after=verifyFinancialClaims(candidate,context.evidence,context.question,context.asOf);
      const c=after[0];
      if (after.length===1 && c?.status==="verified" && c.figure===term.figure && c.value===term.value &&
          c.sourceIds[0]===note.doc_id && c.citedIds.includes(email.doc_id) &&
          /^recent_meetings\.\d+\.preview$/.test(c.field ?? "")) return candidate;
    }
  }
  // A joint recap can cite both documents before the amount. Repeat
  // the sources at the rate only if all three records agree on the plan.
  if (claims.length===1 && claims[0]!.reason==="uncited" && claims[0]!.kind==="amount") {
    const rate=claims[0]!, line=rate.sentence;
    const prefix=/^(?:It|The draft) (?:draws on|references|cites) (?:the )?(?:(?:funding )?discussion from the )?(?:education |meeting )?(?:call|note) (\[note_[\w-]+\]) and the (?:confirming |confirmation )?email(?: from ([\p{L}'’-]+))? (\[email_[\w-]+\]), where the /iu.exec(line);
    const duration=/^\/year estimate( for \w+ years?)? starting /i.exec(line.slice((prefix?.[0].length ?? 0)+rate.figure.length));
    if (prefix && prefix[1]===note.citation && prefix[3]===email.citation &&
        (!prefix[2] || subjectPattern(prefix[2]).test(profile.household_name)) &&
        subjectPattern(plan[1]!+"'s").test(text.replaceAll("’","'")) &&
        duration && (!duration[1] || [m.preview,note.snippet].every(s=>s.includes(duration[1]!))) &&
        line.slice(prefix[0].length).startsWith(rate.figure+duration[0]+plan[2]) && supported(rate) &&
        !/\b(?:paid|posted|received|deposited|withdrawn|contributed)\b/i.test(line)) {
      const at=text.indexOf(line)+prefix[0].length+rate.figure.length+"/year".length;
      const candidate=text.slice(0,at)+" "+note.citation+" "+email.citation+text.slice(at);
      return checkedInsertion(text,candidate,context,1,c=>c.sourceIds[0]===note.doc_id &&
        c.citedIds.includes(email.doc_id) && /^recent_meetings\.\d+\.preview$/.test(c.field ?? ""),claims);
    }
  }
  const estimates = claims.filter(c => c.reason === "uncited" &&
    /^(?:Note: )?the \$[\d,.]+\/year figure is a client-stated planning estimate from the meeting and email, not a posted ledger transaction\b/i.test(c.sentence));
  if (estimates.length !== 1) return text;
  const estimate = estimates[0]!;
  const i = claims.indexOf(estimate);
  const {value} = estimate;
  // A household can have multiple education plans with the same expense.
  // Bind a named beneficiary and start term across every source and recap.
  if (!supported(estimate) ||
      !claims.slice(0,i).some(c => c.status === "verified" && c.kind === "amount" && c.value === value &&
        c.unit === estimate.unit && c.sourceIds[0] === note.doc_id && matchesPlan(c.sentence) &&
        c.sentence.includes(note.date) && c.sentence.includes(note.citation) &&
        c.sentence.includes(email.citation) && c.sentence.includes(c.figure + "/year") && /\btuition\b/i.test(c.sentence))) return text;
  return addEstimate(text,context,claims,estimate,note.doc_id,email.doc_id);
}
