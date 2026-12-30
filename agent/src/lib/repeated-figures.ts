import { checkedInsertion, type CitationContext } from "./answer-citations.js";
import { verifyFinancialClaims, type FinancialClaim } from "./grounding.js";

type ToolRow = Record<string, unknown>;
const rowObject = (x: unknown): x is ToolRow => !!x && typeof x === "object" && !Array.isArray(x);

// A figure verified earlier in the reply keeps its source when it is repeated.
// The sentence has to show that this is the same figure in the same role. An
// unfamiliar sentence stays uncited, because a wrong citation is worse than none.

// The amount changed, was wrong or is off.
const CHANGED = new RegExp("\\b(?:no longer|cancel\\w*|called off|f[ae]ll(?:en|s)? through|revis\\w*|disput\\w*|wrong|incorrect|mistak\\w*|" +
  "instead of|former\\w*|previous\\w*|prior|historical\\w*|used to|last (?:year|quarter|month)|rose|risen|fell|fallen|grew|grown|increas\\w*|decreas\\w*|reduc\\w*|doubl\\w*|tripl\\w*|halv\\w*)\\b", "i");
const NOT_EXPECTED = /\b(?:not|no longer|never|isn['\u2019]t|doesn['\u2019]t|didn['\u2019]t)\s+(?:be(?:en|ing)?\s+)?(?:expect\w*|anticipat\w*|due|coming|happening)\b/i;
// "Another $9", "at least $9" and "half of the $9" are different figures.
const OTHER_FIGURE = new RegExp("\\b(?:another|additional|extra|further|second|separate|(?:more|less|fewer|greater|higher|lower|rather) than|over|under|above|below|beyond|" +
  "at (?:least|most)|up to|nearly|almost|half(?: of)?|part of|some of|most of|a (?:third|quarter) of|twice|times|each|every|plus|minus)\\s+(?:(?:the|an?|his|her|their|this|that)\\s+)?[*_]*$", "i");
const MULTIPLIED = /^[*_]*\s*(?:more|less|extra|each|apiece|or (?:more|less)|and (?:up|change)|(?:in|over|across|for|covers?|covering)\s+(?:all|every|each|both|the (?:next|last|full))\b)/i;
// The words that say expected money came. Clauses that deny or await it do not.
const AWAITED = /\b(?:not|never|none|\w+n['\u2019]t|once|until|if|before|whether|as soon as)\b[^,.;:]*/gi;
const CAME = /\b(?:received|already|arrived|landed|cleared|credited|deposited|settled|banked|came in|come in|sits|sitting|in (?:his|her|their|the) (?:\S+ ){0,3}account)\b/i;

// A name that the reply has not used before may be a different client.
const STARTERS = /^(?:The|This|That|These|Those|It|He|She|They|We|You|His|Her|Their|Its|Our|Your|My|Note|Please|Until|Once|When|If|As|For|With|While|Because|Since|Although|However|So|But|And|Also|Only|Keep|Given|Next|Status|Would|Could|Should|Want|Let|In|On|At|After|Before|Of|Any|Both|No|Not|Nothing)$/;
function introducesName(sentence: string, known: string, owner?: string) {
  const plain = sentence.replace(/[*_\x60]/g, "");
  const words = new Set(known.match(/[\p{L}\d]+/gu) ?? []);
  return [...plain.matchAll(/\p{Lu}\p{Ll}[\p{L}]*/gu)].some(m => {
    if (words.has(m[0])) return false;
    // "the Parks' estimate" can refer to a joint household. Only the
    // original document's family name can authorize this plural.
    if (owner?.includes("&") && m[0]===owner.trim().split(/\s+/).at(-1)+"s" &&
        /\bthe\s+$/i.test(plain.slice(0,m.index)) && /^['’]\s/.test(plain.slice(m.index+m[0].length))) return false;
    const opens = /(?:^|[.!?:]\s+|^\s*[-+]\s+)$/.test(plain.slice(0, m.index));
    if (!opens) return true;
    // An opening word is capitalized anyway. Treat it as a name if it acts like one.
    return !STARTERS.test(m[0]) && /^(?:['\u2019]s\b|\s+(?:and\s+)?\p{Lu}\p{Ll}|\s+(?:(?:also|still|now|currently|both)\s+)?(?:has|had|have|is|was|will|holds?|owns?|expects?|wants?|plans?|said|says|mentioned|needs?)\b)/u.test(plain.slice(m.index + m[0].length));
  });
}

// "24.5% of invested assets" is not 24.5% of total AUM.
const OTHER_WHOLE = /^[*_]*\s+of\s+(?!(?:(?:the|his|her|their|its|this)\s+)?(?:(?:household|client)['\u2019]s\s+)?(?:total\s+|active\s+)*(?:aum|portfolio)\b)/i;

// A holding or account figure means nothing without its holding or account.
function sharesLabel(sentence: string, prior: FinancialClaim) {
  if (!/^(?:holdings|accounts)\.|\.(?:holdings|accounts)\./.test(prior.field ?? "") && !/^(?:acct|pos)_/.test(prior.sourceIds[0]!)) return true;
  const labels = (s: string) => new Set([...s.replace(/\[[^\]]*\]/g, " ").matchAll(/\b(?:[A-Z][A-Z0-9.]{1,6}|taxable|joint|trust|non-registered|rrsp|tfsa|resp|fhsa|rrif|lira)\b/g)]
    .map(m => m[0].toUpperCase()).filter(w => !/^(?:AUM|YTD|USD|CAD|CRM|Q[1-4])$/.test(w)).concat(
      [...s.matchAll(/\b(?:Taxable|Joint|Trust|Non-registered)\b/g)].map(m => m[0].toUpperCase())));
  const here = labels(sentence), before = labels(prior.sentence);
  // A second holding or account makes it a combined or shared figure.
  if (!here.size || [...here].some(w => !before.has(w))) return false;
  return !prior.field?.endsWith("weight_pct") || /\b(?:weight\w*|aum|portfolio|concentrat\w*|positions?|holdings?|exposure)\b/i.test(sentence);
}

// "The $9", "this $9", "Owen's $9" and "the $9 figure" point back to it.
const POINTS_BACK = /(?:\b(?:the|this|that|his|her|their|those|these)|\p{L}['\u2019]s)\s+(?:(?:expected|anticipated|planned|pending|estimated|same|full)\s+)?[*_]*$/iu;
// A client's own words about money support it only as something said, planned
// or awaited. They cannot show that it was spent, owed or paid.
// "He said the $9 went to..." can introduce anything, so "said" is not enough, and
// "not" counts only when it denies that the money arrived, posted or was checked.
const AS_STATED = new RegExp("\\b(?:expect\\w*|anticipat\\w*|pending|await\\w*|planned|planning|estimat\\w*|client-stated|stated|mention\\w*|confidential\\w*|" +
  "comes? from|based on|until|once|if|would|whether|depends?)\\b|\\b(?:not|never|none|yet|\\w+n['\u2019]t)\\b[^,.;:]*\\b(?:receiv|post|arriv|land|clear|confirm|credit|deposit|" +
  "appear|show|ledger|transaction|check|verif|invest)\\w*", "i");
const MOVED = /\b(?:spen[dt]\w*|used|paid|pays|ow(?:e|es|ed|ing)|gave|given|lost|borrow\w*|transferred|moved|sent|invested|donat\w*|backed out|off the table|walked away|on top of)\b/i;
// Naming another kind of money or weight gives the figure a new role.
const ROLES: [string, RegExp][] = ([["target", "targets?|targeting|policy"], ["actual", "actual"], ["drift", "drift\\w*|overweight|underweight"], ["return", "returns?|returned|yields?|performance|ytd"],
  ["gain", "gains?|loss(?:es)?|profits?"], ["cost", "cost basis|costs?"], ["fee", "fees?|commissions?"], ["tax", "tax(?:es)?"], ["cash", "cash"], ["balance", "balances?"],
  ["contribution", "contribut\\w*|deposits?"], ["withdrawal", "withdr[ae]w\\w*"], ["dividend", "dividends?"], ["debt", "debts?|loans?|mortgages?|liabilit\\w*"],
  ["income", "(?<!fixed[ -])income|salary|pension|bonus"], ["rent", "rent"], ["equity", "equit(?:y|ies)"], ["fixed income", "fixed[ -]income|bonds?"], ["aum", "aum|assets under management|portfolio (?:is )?worth"],
  ["market value", "market value"], ["limit", "limits?|caps?|capped|thresholds?|maximum|minimum|ceiling"]] as [string, string][]).map(([role, words]) => [role, new RegExp("\\b(?:" + words + ")\\b", "i")]);
const plain = (s: string) => s.replace(/\[[^\]]*\]/g, " ");
function sameRole(sentence: string, prior: string) {
  const said = plain(sentence).replace(AWAITED, " "), before = plain(prior);
  return ROLES.every(([, words]) => !words.test(said) || words.test(before));
}

const CALLED_OFF = /\b(?:no longer|cancel\w*|called off|f[ae]ll(?:en|s)? through)\b/i;

const DOCUMENT = /^(?:note|email)_/;

/** Notes and emails read this turn, whichever lookup returned them. */
export function documentRows(record: unknown): { id: string; household: string; owner: string; text: string }[] {
  const rows = Array.isArray(record) ? record.filter(rowObject) : [];
  if (rowObject(record) && Array.isArray(record.recent_meetings)) {
    for (const m of record.recent_meetings) {
      if (rowObject(m)) rows.push({ row_id: m.row_id, household_id: record.row_id, household_name: record.household_name, snippet: m.preview });
    }
  }
  return rows.flatMap(r => typeof r.row_id === "string" && DOCUMENT.test(r.row_id) && typeof r.snippet === "string"
    ? [{ id: r.row_id, household: String(r.household_id ?? ""), owner: String(r.household_name ?? ""), text: r.snippet }] : []);
}

// A later email can change what a client said in a meeting. Leave the repeat
// uncited unless every other document that gives an amount gives this one.
function documentsAgree(id: string, claim: FinancialClaim, documents: ReturnType<typeof documentRows>, context: CitationContext, said: string) {
  if ([...context.evidence].some(([source, values]) => /^(?:txn|computed_activity)_/.test(source) && values.has(claim.value))) return false;
  const own = documents.filter(d => d.id === id);
  // The document has to belong to someone this conversation is about.
  const named = own[0]?.owner.match(/\p{L}{3,}/gu)?.some(w => said.toLowerCase().split(/[^\p{L}]+/u).includes(w.toLowerCase()));
  if (!named) return false;
  return documents.filter(d => d.household === own[0]!.household).every(d => {
    const money = d.text.split(/[.!?]\s|\n/).filter(s => s.includes("$")).join("\n");
    if (CALLED_OFF.test(d.id === id ? money : d.text) || CHANGED.test(money) || NOT_EXPECTED.test(money)) return false;
    return d.id === id || !money || !CAME.test(money.replace(AWAITED, " ")) &&
      verifyFinancialClaims(money, new Map()).some(c => c.kind === "amount" && c.value === claim.value);
  });
}

export function citeRepeatedFigures(text: string, documents: ReturnType<typeof documentRows>, context: CitationContext) {
  if (/^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text)) return text;
  const skipped = new Set<string>();
  // Each pass settles one sentence, because an insertion moves the rest.
  for (let pass = 0; pass < 12; pass++) {
    const claims = verifyFinancialClaims(text, context.evidence, context.question, context.asOf);
    const at = claims.findIndex(c => c.reason === "uncited" && c.status !== "user_input" && !skipped.has(c.sentence));
    if (at < 0) return text;
    const { sentence } = claims[at]!;
    skipped.add(sentence);
    const start = text.indexOf(sentence);
    if (start < 0 || start !== text.lastIndexOf(sentence) || /^\s*[|#]/.test(sentence) || CHANGED.test(sentence) || NOT_EXPECTED.test(sentence)) continue;
    const known = [context.question, text.slice(0, start), ...documents.map(d => d.text)].join(" ");
    // Mixed sources mean the sentence joins two subjects.
    const cited = new Set([...sentence.matchAll(/\[([a-z]+_[\w-]+)\]/gi)].map(m => m[1]!));
    const uncited = claims.filter(c => c.sentence === sentence && c.reason === "uncited");
    const sources: FinancialClaim[] = [];
    let candidate = text.slice(0, start), offset = 0;
    for (const claim of uncited) {
      const earlier = claims.slice(0, at).filter(c => c.status === "verified" && c.kind === claim.kind && c.unit === claim.unit && c.value === claim.value);
      const prior = earlier.at(-1);
      const index = sentence.indexOf(claim.figure);
      if (!prior || claim.kind === "count" || prior.sourceIds.length !== 1 || index < offset || index !== sentence.lastIndexOf(claim.figure)) break;
      const id = prior.sourceIds[0]!, document = DOCUMENT.test(id);
      const source = document ? documents.find(d=>d.id===id) : undefined;
      if (introducesName(sentence,known,source?.owner)) break;
      // Two records can hold the same number. Two documents can report the same event.
      if (earlier.some(c => c.sourceIds.join() !== id && !(document && c.sourceIds.every(s => DOCUMENT.test(s))) || c.sourceIds.join() === id && c.field !== prior.field)) break;
      const left = sentence.slice(0, index), right = sentence.slice(index + claim.figure.length);
      if (CHANGED.test(prior.sentence) || NOT_EXPECTED.test(prior.sentence) || [...cited].some(s => s !== id)) break;
      if (!sharesLabel(sentence, prior) || !sameRole(sentence, prior.sentence) || claim.kind === "percentage" && OTHER_WHOLE.test(right)) break;
      if (OTHER_FIGURE.test(left) || MULTIPLIED.test(right)) break;
      // A contrast with received funds describes an expectation. Remove
      // only that contrast, so a separate assertion of receipt still blocks.
      const contrast = /^ is (?:net )?proceeds ([\p{L}'’-]+) expects rather than funds already received\b/iu.exec(right);
      const expected = contrast && source && source.owner.split(" ")[0]===contrast[1] &&
        [prior.sentence,source.text].every(s=>/\b(?:expect\w*|anticipat\w*)\b[^.!?\n]*\bproceeds\b/i.test(s));
      const rest = (expected ? left + right.slice(contrast[0].length) : sentence).replace(AWAITED, " ");
      if (document && (!POINTS_BACK.test(left) && !/^[*_]*(?:\/\w+| per \w+)? (?:figure|estimate|amount)\b/i.test(right) || !AS_STATED.test(sentence) || MOVED.test(rest) || CAME.test(rest) || !documentsAgree(id, claim, documents, context, context.question + " " + text.slice(0, start)))) break;
      const unit = /^(?:[*_]*(?:\/[a-z]+| (?:a|per) (?:year|month|week)| of (?:the )?(?:total )?(?:active )?aum)\b)?[*_]*/i.exec(right)![0];
      const end = index + claim.figure.length + unit.length;
      candidate += sentence.slice(offset, end) + " [" + id + "]";
      offset = end;
      sources.push(prior);
    }
    if (sources.length !== uncited.length) continue;
    candidate += sentence.slice(offset) + text.slice(start + sentence.length);
    text = checkedInsertion(text, candidate, context, sources.length, (c, i) =>
      c.sourceIds.length === 1 && c.sourceIds[0] === sources[i]!.sourceIds[0] && c.field === sources[i]!.field, claims);
  }
  return text;
}
