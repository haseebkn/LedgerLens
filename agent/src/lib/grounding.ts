/**
 * Verifies financial figures against the rows attached to each sentence.
 * Field names supply units, while explicit record names restrict attribution.
 * A figure from the user's message only qualifies in a search or attribution.
 */
import { CITATION_PATTERN, extractCitations } from "./citations.js";
import { activityMonth, currencyOf, recalculatePortfolio, scalarNumber, type Calculation } from "./portfolio-arithmetic.js";

const ROW_ID_PATTERN =
  /^(?:calendar|plaid|alpaca|computed|hh|acct|pos|txn|note|email|evt|task|prop)_[a-zA-Z0-9_-]+$/;
const CURRENCY_PATTERN = /[+−-]?(?:(?:\b(?:USD|CAD)\s*|(?:US|CA|C))?\$|\b(?:USD|CAD)\s+)\s*[+−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[kmb]\b|\s+(?:thousand|million|billion)\b)?(?:\s+(?:USD|CAD)\b)?|(?<![\w.,])[+−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[kmb]\b|\s+(?:thousand|million|billion)\b)?\s+(?:USD|CAD)\b/gi;
const PERCENT_PATTERN = /(?<![\w.$])[+−-]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:bps?\b|basis points?\b|points?\b|percentage[- ]points?\b|percent[- ]points?\b|pp\b|pts?\b|p\.p\.|%|percent\b)/gi;
const POINTS = /bps?\b|points?|pp\b|pts?\b|p\.p\./i;
const PERCENT_FIELD = /(?:^|[._])(?:pct|percent|percentage|pp|percentage_points?)(?:[._]|$)/i;
const DRIFT_FIELD = /(?:^|[._])(?:drift|pp|percentage_points?)(?:[._]|$)/i;
const MONEY_FIELD = /^(?:grand_total|total|sum|avg|min|max)$|(?:^|_)(?:usd|cad|amount|balance|price|cost|value|cash|equity|aum|spend|spent|spending|income|revenue|fee|fees|gain|loss|dividends|contributions|withdrawals|flows|notional)(?:_|$)|^buying_power$/i;
const NON_MONEY_FIELD = /(?:^|_)(?:pct|percent|percentage|rate|ratio|weight|quantity|qty|shares|count|rows|id|number)(?:_|$)/i;
const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};
const RECORD_NOUNS = "transaction|purchase|order|trade|payment|charge|deposit|withdrawal|contribution|event|meeting|appointment|visit|account|household|client|position|holding|share|sh|custodian|member|note|email|task|proposal|review";
// A number followed by up to three words; checkNumericGrounding picks the
// counted noun out of them (see countedNoun).
const COUNT_PATTERN = new RegExp(
  String.raw`(?<![\w.,:/-])(\d{1,3}(?:,\d{3})+|\d+|${Object.keys(NUMBER_WORDS).join("|")})\s+` +
  String.raw`((?:[A-Za-z'-]+\s+){0,2}[A-Za-z'-]+)`, "gi",
);
const NOUN_SET = new Set(RECORD_NOUNS.split("|"));
// Names for the same record type, so a cited calendar event supports
// "1 appointment" and a findClients result's client_count supports
// "2 households".
const CANONICAL_NOUN: Record<string, string> = {
  client: "household", holding: "position", txn: "transaction", sh: "share",
  appointment: "event", meeting: "event", visit: "event", trade: "order",
};
const canonical = (noun: string) => CANONICAL_NOUN[noun] ?? noun;
const ID_NOUNS: Record<string, string[]> = {
  hh: ["household"], acct: ["account"], pos: ["position"],
  txn: ["transaction"], plaid: ["transaction", "purchase"], alpaca: ["order"],
  note: ["note"], email: ["email"], evt: ["event"], calendar: ["event"],
  task: ["task"], prop: ["proposal"],
};
// Count columns whose alias names no record type ("COUNT(*) AS n"). They
// count the result's count_unit, which the SQL tool reports when a query
// reads a single view.
const BARE_COUNT_FIELD = /^(?:n|count|cnt|num|total_count|row_count|record_count)$/i;

function singular(word: string): string {
  const w = word.toLowerCase().replace(/'s$/, "");
  return w.endsWith("ss") ? w : w.replace(/s$/, "");
}

/**
 * The record noun a count phrase is about: the last noun in the first run
 * of record nouns. "household members" -> member, "client accounts" ->
 * account, "accounts hold positions" -> account. Returns how many words of
 * the phrase belong to the figure, so "2 household members" is reported
 * whole.
 */
function countedNoun(phrase: string): { noun: string; words: number } | null {
  const words = phrase.split(/\s+/);
  let head = -1;
  for (let i = 0; i < words.length; i++) {
    if (NOUN_SET.has(singular(words[i]!))) head = i;
    else if (head >= 0) break;
    else if (/^(?:after|before|once|when|while|if|you|they|we|who)$/i.test(words[i]!)) return null;
  }
  return head < 0 ? null : { noun: canonical(singular(words[head]!)), words: head + 1 };
}

export type Evidence = Map<string, Set<number>>;

export interface FinancialClaim {
  figure: string;
  sentence: string;
  citedIds: string[];
  kind: "amount" | "count" | "percentage" | "percentage_point";
  value: number;
  unit: string;
  currency?: string;
  status: "verified" | "unsupported" | "insufficient_evidence" | "user_input";
  reason: string;
  /** IDs and field used for a verified claim. Never includes unrelated citations. */
  sourceIds: string[];
  field?: string;
  method: "source" | "count_rows" | "user_input" | "none" | Calculation["method"];
}

export type GroundingWarning = Pick<FinancialClaim, "figure" | "kind" | "sentence" | "citedIds"> & {
  reason: "uncited" | "not_in_source";
};

type Figure = Pick<FinancialClaim, "kind" | "value" | "unit" | "currency">;
type Scope = { client?: string; household?: string; custodian?: string; symbol?: string; account?: string };
type Fact = Figure & {
  field: string;
  scope: Scope;
  method: FinancialClaim["method"];
  transactionType?: string;
  period?: { month: string; year: string; household: string };
};
type Token = Figure & { figure: string; index: number; scale?: number; conflict?: boolean };

// Keep the public Evidence map of dollar sets, with structured evidence tied
// to those same sets for callers which accumulate multiple tool results.
const factsBySource = new WeakMap<Set<number>, { facts: Fact[]; scope: Scope }>();

function currencyIn(figure: string): string | undefined {
  if (/USD|US\$/i.test(figure)) return "USD";
  if (/CAD|CA?\$/i.test(figure)) return "CAD";
  return undefined;
}

function* financialFigures(text: string): Generator<Token> {
  for (const match of text.matchAll(CURRENCY_PATTERN)) {
    const figure = match[0];
    const raw = figure.replace(/USD|CAD|(?:US|CA?|C)(?=\$)|[$,\s]/gi, "").replace("−", "-");
    const suffix = raw.match(/(thousand|million|billion|[kmb])$/i)?.[0] ?? "";
    const scale = /^(k|thousand)$/i.test(suffix) ? 1e3 : /^(m|million)$/i.test(suffix) ? 1e6 : suffix ? 1e9 : 1;
    const value = Number(raw.slice(0, raw.length - suffix.length)) * scale;
    const currency = currencyIn(figure);
    if (Number.isFinite(value)) yield { figure, index: match.index, value, scale, kind: "amount", unit: currency ?? "$", currency };
  }
  // A bare number requires an explicit monetary subject, never just a nearby date.
  for (const match of text.matchAll(/\b(?:aum|contributions?|withdrawals?|dividends?|fees?|net flows?)\s*(?:was|were|is|are|of|:|=)\s+([+-]?\d+(?:,\d{3})*(?:\.\d+)?)(?![\w,.]\d|\w|\s*(?:%|pp\b|bps?\b|USD|CAD|transactions?\b|shares?\b))/gi)) {
    const figure = match[1]!;
    yield { figure, index: match.index + match[0].length - figure.length, kind:"amount", value:Number(figure.replaceAll(",","")), unit:"$" };
  }
  for (const match of text.matchAll(PERCENT_PATTERN)) {
    const figure = match[0];
    const scale = /bps?\b|basis points?/i.test(figure) ? 0.01 : 1;
    const value = Number.parseFloat(figure.replace("−", "-")) * scale;
    const points = POINTS.test(figure);
    if (Number.isFinite(value)) yield {
      figure, index: match.index, value, scale, kind: points ? "percentage_point" : "percentage", unit: points ? "pp" : "%",
    };
  }
}

function fieldNoun(key: string): string | undefined {
  const noun = key.replace(/_ids$/, "").split("_").at(-1)!.replace(/s$/, "");
  if (noun === "txn") return "transaction";
  return NOUN_SET.has(noun) ? canonical(noun) : undefined;
}

function addEvidence(evidence: Evidence, id: unknown, facts: Fact[], scope: Scope): void {
  if (typeof id !== "string" || !ROW_ID_PATTERN.test(id)) return;
  const amounts = evidence.get(id) ?? new Set<number>();
  for (const fact of facts) if (fact.kind === "amount") amounts.add(fact.value);
  evidence.set(id, amounts);
  const previous = factsBySource.get(amounts)?.facts ?? [];
  const unique = new Map([...previous, ...facts].map(f => [JSON.stringify(f), f]));
  factsBySource.set(amounts, { facts: [...unique.values()], scope });
}

function scopedTo(row: Record<string, unknown>, parent: Scope): Scope {
  const scope = { ...parent };
  const household = row.household_id ?? row.client_id ?? row.row_id;
  if (typeof household === "string" && household.startsWith("hh_")) scope.household = household;
  const client = row.household_name ?? row.client_name ?? row.household ?? row.client ??
    (String(row.row_id ?? row.household_id).startsWith("hh_") ? row.name : undefined);
  if (typeof client === "string") scope.client = client.replace(/\s+(?:household|family)$/i, "");
  if (typeof row.custodian === "string") scope.custodian = row.custodian;
  const symbol = row.symbol ?? row.holding_symbol;
  if (typeof symbol === "string") scope.symbol = symbol;
  if (typeof row.account_id === "string") scope.account = row.account_id;
  else if (typeof row.row_id === "string" && row.row_id.startsWith("acct_")) scope.account = row.row_id;
  return scope;
}

function numericFact(field: string, value: number, scope: Scope, currency?: string, method: Fact["method"] = "source"): Fact | null {
  if (!Number.isFinite(value)) return null;
  const key = field.split(".").at(-1)!;
  if (PERCENT_FIELD.test(field) || DRIFT_FIELD.test(field)) {
    return DRIFT_FIELD.test(field)
      ? { field, value, scope, method, kind: "percentage_point", unit: "pp" }
      : { field, value, scope, method, kind: "percentage", unit: "%" };
  }
  if (!MONEY_FIELD.test(key) || NON_MONEY_FIELD.test(key)) return null;
  const code = key.match(/(?:^|_)(usd|cad)(?:_|$)/i)?.[1]?.toUpperCase() ?? currency;
  return { field, value, scope, method, kind: "amount", unit: code ?? "$", currency: code };
}

/** Each result_id covers its result, each row only itself, and each sample
 * row only the spend group it was sampled from. Never use foreign keys as
 * alternate source IDs for a named record. */
export function extractEvidence(toolResultText: string, evidence: Evidence = new Map()): Evidence {
  let parsed: unknown;
  try {
    parsed = JSON.parse(toolResultText);
  } catch {
    return evidence;
  }
  function visit(
    value: unknown, path: string, parent: Scope, inheritedCurrency?: string, countUnit?: string,
  ): Fact[] {
    if (Array.isArray(value)) {
      const children = value.flatMap((v, index) => visit(v, path + "." + index, parent, inheritedCurrency, countUnit));
      // A member's own list sizes are not household-wide counts.
      return /(?:^|\.)(?:rows|breakdown|clients)$/.test(path)
        ? children : children.filter(f => f.kind !== "count" || f.unit === "share");
    }
    if (!value || typeof value !== "object") return [];
    const row = value as Record<string, unknown>;
    const scope = scopedTo(row, parent);
    const currency = currencyOf(row) ?? inheritedCurrency;
    const facts: Fact[] = [];
    const addCount = (field: string, value: number | null, unit?: string) => {
      if (unit && value !== null && Number.isSafeInteger(value)) {
        facts.push({ field, value, unit, kind: "count", scope, method: "source" });
      }
    };
    const prefix = path ? path + "." : "";
    for (const [key, cell] of Object.entries(row)) {
      // Parameters, SQL text, raw envelopes and proposed edits are not observations.
      if (["filters", "query", "sql", "raw_payload", "arguments", "input", "after"].includes(key)) continue;
      // A page size says nothing about the full matching population.
      if (key === "client_count" && (row.truncated || row.has_more || row.partial_result)) continue;
      const field = prefix + key;
      if (cell !== null && typeof cell === "object") {
        const unit = key === "rows" && typeof row.count_unit === "string" ? fieldNoun(row.count_unit) : undefined;
        for (const fact of visit(cell, field, scope, currency, unit)) facts.push(fact);
        if (Array.isArray(cell) && !row.truncated && !row.has_more && !row.partial_result && !row[key + "_truncated"]) {
          addCount(field, cell.length, fieldNoun(key));
          if (unit === "household" && cell.length && cell.every(r => typeof r?.household_id === "string")) {
            addCount(field, new Set(cell.map(r => r.household_id)).size, unit);
          }
        }
        continue;
      }
      const number = scalarNumber(cell);
      if (number !== null) {
        if (/(?:^|_)shares$/.test(key) || (key === "quantity" && scope.symbol)) addCount(field, number, "share");
        else if (/^dividends?_count$/i.test(key)) addCount(field, number, "transaction");
        else if (BARE_COUNT_FIELD.test(key) && countUnit) addCount(field, number, countUnit);
        else if (key.endsWith("_count") || key === "count") {
          addCount(field, number, key === "count" && "sample_row_ids" in row
            ? "transaction" : fieldNoun(key.replace(/_count$/, "")));
        } else {
          const fact = numericFact(field, number, scope, currency);
          if (fact && key === "amount" && typeof row.txn_type === "string") fact.transactionType = row.txn_type;
          if (fact) facts.push(fact);
        }
      } else if (typeof cell === "string") {
        for (const token of financialFigures(cell)) {
          facts.push({ ...token, scope, field, method: "source" });
        }
      }
    }
    // Calculated fields supersede any stale copy in the tool result.
    const calculated = recalculatePortfolio(row, currency);
    const valid = facts.filter(f => !calculated.has(f.field.slice(prefix.length)));
    for (const [key, result] of calculated) {
      if (result === null) continue;
      const group = { ...scope };
      if (result.symbol) group.symbol = result.symbol;
      if (result.custodian) group.custodian = result.custodian;
      const fact: Fact | null = key.endsWith(".account_count")
        ? { field: prefix + key, value: result.value, unit: "account", scope: group, kind: "count", method: result.method }
        : numericFact(prefix + key, result.value, group, result.currency ?? currency, result.method);
      if (fact) valid.push(fact);
    }
    const month = activityMonth(row);
    if (month) {
      const year = (row.period as {start:string}).start.slice(0,4);
      for (const fact of valid) fact.period ??= {month, year, household: scope.household ?? ""};
    }
    const rowId = row.row_id ?? row.transaction_id ?? row.position_id ?? row.note_id ?? row.email_id
      ?? row.event_id ?? row.task_id ?? row.proposal_id ?? row.doc_id ?? row.account_id ?? row.household_id;
    addEvidence(evidence, rowId, valid, scope);
    addEvidence(evidence, row.result_id, valid, scope);
    if (Array.isArray(row.sample_row_ids)) {
      for (const id of row.sample_row_ids) addEvidence(evidence, id, valid, scope);
    }
    return valid;
  }
  visit(parsed, "", {});
  return evidence;
}

/** Splits an answer into the units a reader treats as one claim. */
export function splitClaims(text: string): string[] {
  return text
    .split(/\n+/)
    .flatMap((line) => (/^\s*\|/.test(line) ? [line] : line.split(/(?<=[.!?])\s+(?=[A-Z*\-(])/)))
    .map((s) => s.trim())
    .filter(Boolean);
}

function countValue(token: string): number | null {
  const word = NUMBER_WORDS[token.toLowerCase()];
  if (word !== undefined) return word;
  const n = Number(token.replaceAll(",", ""));
  return Number.isSafeInteger(n) ? n : null;
}

// A standalone source line immediately following a Markdown table or bullet
// list is its footnote. Explicit sources on a row always take precedence.
function* claimsWithSources(text: string) {
  const lines = text.split(/\r?\n/);
  const blockType = (line: string) => /^\s*\|/.test(line) ? "table" : /^\s*[-*+]\s+/.test(line) ? "list" : null;
  const idsIn = extractCitations;
  for (let start = 0; start < lines.length;) {
    const kind = blockType(lines[start]!);
    let end = start + 1;
    let sources: string[] = [];
    if (kind) {
      while (end < lines.length && blockType(lines[end]!) === kind) end++;
      let next = end;
      while (next < lines.length && !lines[next]!.trim()) next++;
      const footer = lines[next]?.trim() ?? "";
      if (/^(?:All figures per\s+)?(?:\[[\w,; -]+\]\s*)+[.]?$/i.test(footer)) sources = idsIn(footer);
      let before = start - 1;
      while (before >= 0 && !lines[before]!.trim()) before--;
      const heading = lines[before]?.trim() ?? "";
      if (!sources.length && /^(?:#{1,6}\s|\*\*[^*]+\*\*\s*\[)|\]:$/.test(heading)) sources = idsIn(heading);
    }
    for (const line of lines.slice(start, end)) {
      for (const sentence of splitClaims(line)) {
        const inline = idsIn(sentence);
        yield { sentence, headers: kind === "table" && lines[start+1]?.match(/^\s*\|\s*:?-{2,}/) ? lines[start]!.split("|") : [], citedIds: inline.length ? inline : sources };
      }
    }
    start = end;
  }
}

const WRITTEN_DATE = /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*|\s+)\d{4}\b/gi;

function* recordCounts(text: string) {
  // Mask money and dates without shifting the positions used to check attribution.
  const mask = (s: string) => " ".repeat(s.length);
  const masked = text.replace(CURRENCY_PATTERN, mask).replace(PERCENT_PATTERN, mask).replace(WRITTEN_DATE, mask);
  for (const match of masked.matchAll(COUNT_PATTERN)) {
    const value = countValue(match[1]!);
    const counted = countedNoun(match[2]!);
    if (value === null || value <= 0 || !counted) continue;
    if (/^(?:19|20)\d\d$/.test(match[1]!) && (/^(?:in|for|during|year|FY)\s*$/i.test(masked.slice(0,match.index).trim().split(/\s+/).at(-1) ?? "") ||
      /^(?:contributions?|withdrawals?|dividends?|reviews?|payments?|deposits?)\b/i.test(match[2]!))) continue;
    const figure = [match[1], ...match[2]!.split(/\s+/).slice(0, counted.words)].join(" ");
    yield { figure, value, noun: counted.noun, index: match.index };
  }
}

function refersToUserInput(sentence: string, index: number, length: number): boolean {
  // A search term or an attributed input is not a claim that the records contain it.
  // Limit the reference to this clause so a new assertion needs its own evidence.
  const after = sentence.slice(index + length);
  if (/^\s*,?\s*(?:as\s+)?(?:you\s+(?:mentioned|specified|provided|entered|reported)|from your (?:question|message))\b/i.test(after)) return true;
  const clause = sentence.slice(0, index).split(/[;!?-]|\b(?:but|however|whereas|yet)\b|\band\s+(?!(?:CAD|USD)\b)(?=[A-Za-z])|(?:,|\b(?:and|so))\s+(?=(?:I|we|it|the|your|they)\b)/i).at(-1)!;
  const reference = /\b(?:search(?:ed|ing)?|look(?:ed|ing)?\s+for|check(?:ed|ing)?)\b[^;!?]*?\bfor\b|\b(?:no\s+(?:mention|match(?:es)?|record|evidence)|none\b[^;!?]*?\b(?:mention|reference|contain)|you\s+(?:mentioned|asked|said|provided|specified|entered|gave|reported)|your\s+(?:stated|specified|supplied|quoted)|according\s+to\s+you)\b/ig;
  const last = [...clause.matchAll(reference)].at(-1);
  if (!last) return false;
  return !/\b(?:found|confirmed|verified|shows?|showed|contains?|totals|totaled)\b/i.test(clause.slice(last.index + last[0].length));
}

function* tokens(text: string): Generator<Token> {
  yield* financialFigures(text);
  for (const { figure, index, noun, value } of recordCounts(text)) {
    yield { figure, index, value, kind: "count", unit: noun };
  }
}

/** Pair a local citation with its figure when there are multiple separately
 * cited clauses. One shared citation group at the end still covers the line. */
function inlineSources(sentence: string, token: Token, fallback: string[]): string[] {
  if (fallback.length < 2) return fallback;
  const groups = [...sentence.matchAll(/(?:\[[\w,; -]+\](?!\()\s*)+/g)];
  if (groups.length < 2) return fallback;
  const next = groups.find(g => g.index >= token.index + token.figure.length);
  if (!next || /[,;]|\b(?:but|and|whereas)\b/i.test(sentence.slice(token.index + token.figure.length, next.index))) return fallback;
  return extractCitations(next[0]);
}

function matchesValue(token: Token, source: number): boolean {
  if (token.kind === "count" || token.value === 0) return token.value === source;
  if (Math.sign(token.value) !== Math.sign(source)) return false;
  const digits = token.figure.match(/\.(\d+)/)?.[1]?.length;
  const precision = token.kind === "amount" && token.scale === 1 && digits ? Math.max(2, digits) : digits ?? 0;
  return Math.abs(source - token.value) < 0.5 * (token.scale ?? 1) * 10 ** -precision;
}

function localContext(sentence: string, token: Token) {
  const boundary = /[,;|/]|\b(?:and|but|versus|vs|offset by|exceeds?|exceeded|compared (?:to|with))\b/i;
  const left = sentence.slice(0, token.index).replace(/[*_]/g, "").split(boundary).at(-1)!;
  const right = sentence.slice(token.index + token.figure.length).replace(/[*_]/g, "").split(boundary)[0]!;
  return { left, right };
}

// A portfolio's period count covers every transaction. A count next to
// a dividend amount needs a dividend breakdown unless explicitly scoped
// to the full period. Commas inside a currency figure are not separators.
function dividendCount(token: Token, sentence: string, column: string): boolean {
  if (token.unit !== "transaction") return false;
  const before = sentence.slice(0, token.index).replace(CURRENCY_PATTERN, " AMOUNT ")
    .replace(/[*_]/g, "").split(/[|;,]|\b(?:and|but)\b/i).at(-1)!;
  const after = sentence.slice(token.index + token.figure.length).split(/[|;,)]/)[0]!;
  if (/\bdividends?[ -]+transactions?\b/i.test(token.figure) || /^\s+(?:for|from)\s+dividends?\b/i.test(after)) return true;
  if (/\b(?:across all (?:types|categories)|of all types|overall|all transactions)\b/i.test(before + " " + after)) return false;
  return /\bdividends?\b/i.test(column + " " + before);
}

function applyDirection(token: Token, left: string, right: string): Token {
  if (token.kind === "count") return token;
  const negative = /\b(?:underweight|below (?:the )?target|down|loss(?:es)?|lost|fell|declined|withdrawals?|withdrew|outflows?)\b/i;
  const positive = /\b(?:overweight|above (?:the )?target|up|gain(?:s|ed)?|rose|increased|contributions?|inflows?)\b/i;
  const context = left.slice(-45) + " " + right.split(/[\d$[]/)[0]!.slice(0, 28);
  const neg = negative.test(context) || /\b(?:buy|bought|purchase)\b/i.test(context) && !/\bfor\s*$/i.test(left);
  const pos = positive.test(context);
  const conflict = (neg && (pos || token.figure.includes("+"))) || (pos && token.value < 0);
  return { ...token, value: neg ? -Math.abs(token.value) : token.value, conflict };
}

function fieldFilter(token: Token, left: string, right: string, sentence: string, scope: Scope): (field: string, transactionType?:string) => boolean {
  const clause = left + " " + right.split(/[\d$[]|\(\s*drift\b/i)[0]!;
  if (token.kind === "percentage_point" || token.kind === "percentage") {
    if (token.kind === "percentage" && /\b(?:drift|overweight|underweight|(?:above|below) (?:the )?target)\b/i.test(clause)) {
      return () => false;
    }
    if (/\bweighted\b/i.test(clause)) return field => /weighted/.test(field);
    if (/\b(?:YTD|return)\b/i.test(clause)) return field => /return|ytd/.test(field);
    if (scope.symbol) {
      if (/\binvested (?:assets|capital|holdings)\b|\bequit(?:y|ies)\s*(?:\+|&|and)\s*fixed\b|\b(?:excluding|excl\.?|ex-)\s*cash\b/i.test(sentence)) {
        return field => field.endsWith(".equity_fixed_weight_pct");
      }
      if (/\bof\b[^;|]*\b(?:equity|fixed income|cash)\b/i.test(clause)) return () => false;
      return field => !field.endsWith(".equity_fixed_weight_pct");
    }
    const assetLabel = /\b(equit(?:y|ies)|fixed[ -]income|cash)\b/i;
    const asset = (clause.match(assetLabel)?.[1] ?? sentence.match(assetLabel)?.[1] ?? "")
      .toLowerCase().replace(/equities/, "equity").replace(/[ -]/, "_");
    const target = token.kind === "percentage" && (/\btarget\b/i.test(clause) ||
      /\btarget\s+\d+(?:\.\d+)?%\s+\w+\s*\/[^;|)]*$/i.test(sentence.slice(0,token.index)));
    const actual = token.kind === "percentage" && (!target || /\bactual\b/i.test(clause));
    return field => !field.endsWith(".equity_fixed_weight_pct") && (!asset || field.includes(asset))
      && (!target || /target/.test(field)) && (!actual || !/target/.test(field));
  }
  if (token.kind === "amount") {
    if (/\b(?:aum|assets under management|portfolio total|total portfolio value)\b/i.test(clause)) return field => /aum|portfolio_total|total_market_value/.test(field);
    if (/\bnet (?:cash )?(?:in|out)?flows?\b/i.test(clause)) return field => /net_.*flow/.test(field);
    if (/\btotal cash balance\b/i.test(clause)) return field => /total_cash_balance/.test(field);
    const metrics: [RegExp, RegExp][] = [
      [/\b(?:contribut(?:ion[s]?|ed)|inflows?)\b/i, /contribut|inflow/],
      [/\b(?:withdrawals?|withdrew|outflows?)\b/i, /withdraw|outflow/],
      [/\bdividends?\b/i, /dividend/],
      [/\bfees?\b/i, /fee/],
      [/\b(?:gains?|loss(?:es)?)\b/i, /gain|loss|pnl/],
      [/\b(?:market value|holding value)\b/i, /market_value|holding_value/],
      [/\bcash(?: balance)?\b/i, /cash/],
      [/\bfixed[ -]income\b/i, /fixed_income/],
      [/\bequit(?:y|ies)\b/i, /equity/],
    ];
    const metric = metrics.find(([label]) => label.test(clause));
    if (metric) return (field, type) => metric[1].test(type ?? field) ||
      /(?:^|\.)(?:text|snippet|body|summary_text|excerpt|preview|notes_summary)$/.test(field);
    if (/\b(?:grand )?total(?: (?:value|assets))?\s*[:=]?\s*$/i.test(left)) return field => /total|sum/.test(field);
  }
  return () => true;
}

// Known names are used only to narrow the cited evidence. They cannot provide
// a number, grant access to an uncited source, or substitute for a citation.
function namedScope(sentence: string, token: Token, scopes: Scope[]): Scope {
  const { index, figure } = token;
  const local = sentence.slice(0, index + figure.length)
    + sentence.slice(index + figure.length).split(/[,;]|\b(?:across|and|but|versus|vs)\b/i)[0]!;
  const text = local.replace(CITATION_PATTERN, s => " ".repeat(s.length)).toLowerCase();
  const selected: Scope = {};
  const distances = new Map<string, number>();
  for (const scope of scopes) {
    for (const key of Object.keys(scope) as (keyof Scope)[]) {
      if (key === "custodian" && token.unit === "custodian") continue;
      if (key === "symbol" && token.kind === "count" && token.unit !== "share") continue;
      const name = scope[key]!.toLowerCase();
      if (!name || name.length < 2) continue;
      const label = key === "custodian" ? name.replace(/\s+(?:clearing|custody)$/i, "") : name;
      const start = text.lastIndexOf(label);
      const tail = text.slice(start + label.length);
      if (start < 0 || /\w/.test(text[start - 1] ?? "") || (/^\w/.test(tail) && !(key === "client" && /^(?:s|es)\b/.test(tail)))) continue;
      const distance = start <= index + figure.length ? Math.abs(index - start) : text.length + start;
      if (distance < (distances.get(key) ?? Infinity)) {
        selected[key] = scope[key];
        distances.set(key, distance);
      }
    }
  }
  return selected;
}

function sourceFacts(amounts: Set<number>): Fact[] {
  // Also support the original manually constructed Evidence map.
  return factsBySource.get(amounts)?.facts ?? [...amounts].map(value => ({
    value, kind: "amount", unit: "$", scope: {}, method: "source", field: "amount",
  }));
}

/** Compare two named months only if the same household's activity is cited
 * twice. The order comes from the sentence, never from the tool call order. */
function compareFlows(claim: FinancialClaim, left: string, right: string, candidates: { id: string; fact: Fact }[]): boolean {
  const direction = right.trim().match(/^(higher|lower|more|less)\b/i)?.[1];
  if (!direction || claim.kind !== "amount" || !/\bnet (?:investment|flows?|cash flows?)\b/i.test(left)) return false;
  claim.reason = "incomparable_periods";
  const flows = candidates.filter(c => c.fact.period?.household && c.fact.field.endsWith("totals.net_flows"));
  if (flows.length !== 2) return true;
  const [a, b] = flows.sort((a, b) =>
    claim.sentence.indexOf(a.fact.period!.month) - claim.sentence.indexOf(b.fact.period!.month));
  if (!a || !b || a.id === b.id || a.fact.period!.household !== b.fact.period!.household ||
    a.fact.period!.month === b.fact.period!.month || !left.includes(a.fact.period!.month) || !right.includes(b.fact.period!.month) ||
    !matchesPeriod(a.fact,left) || !matchesPeriod(b.fact,right) ||
    (a.fact.period!.year !== b.fact.period!.year && (!left.includes(a.fact.period!.year) || !right.includes(b.fact.period!.year))) ||
    a.fact.currency !== b.fact.currency || (claim.currency && claim.currency !== a.fact.currency)) return true;
  const sign = /lower|less/i.test(direction) ? -1 : 1;
  const difference = sign * (a.fact.value - b.fact.value);
  if (claim.value < 0 || Math.abs(difference - claim.value) >= 0.005) {
    claim.status = "unsupported";
    claim.reason = "difference_mismatch";
  } else {
    claim.status = "verified";
    claim.reason = "matched";
    claim.method = "difference";
    claim.field = a.fact.field;
    claim.sourceIds = [a.id, b.id];
  }
  return true;
}

const MONTH = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/i;

function matchesPeriod(fact: Fact, context: string) {
  const month = context.match(MONTH)?.[0];
  // A year inside a dollar figure or ID is not a period.
  const year = context.replace(CURRENCY_PATTERN,"").match(/\b(?:19|20)\d{2}\b/)?.[0];
  if (!fact.period) return !(month || year) || !/(?:^|\.)(?:totals|cash_flows_12m)\./.test(fact.field);
  return (!month || fact.period.month.toLowerCase().startsWith(month.toLowerCase())) && (!year || year === fact.period.year);
}

// "March was $X higher than February ($A vs. $B)" lists the values in
// subject order. Bind both operands to the net-flow field and their own month.
function comparisonOperand(sentence: string, token: Token) {
  if (token.kind !== "amount") return;
  const pair = /\bnet (?:investment|flows?|cash flows?)\b[^()]+?\b(?:higher|lower|more|less)\b[^()]*?\bthan\b[^()]*?\(([^()]*)\)/i.exec(sentence);
  if (!pair) return;
  const start = pair.index + pair[0].indexOf("(") + 1;
  if (token.index < start || token.index >= start + pair[1]!.length) return;
  const separator = pair[1]!.search(/\b(?:vs\.?|versus)\s/i);
  const periods = [...sentence.slice(0,start).matchAll(new RegExp(MONTH.source,"gi"))];
  if (separator < 0 || periods.length !== 2) return;
  return periods[token.index - start < separator ? 0 : 1]![0];
}

export function verifyFinancialClaims(answerText: string, evidence: Evidence, userMessage = ""): FinancialClaim[] {
  const claims: FinancialClaim[] = [];
  const inputs = [...tokens(userMessage)];
  const scopes = [...new Set([...evidence.values()].flatMap(amounts => {
    const source = factsBySource.get(amounts);
    return source ? [source.scope, ...source.facts.map(f => f.scope)] : [];
  }))];
  for (const { sentence, headers, citedIds: lineSources } of claimsWithSources(answerText)) {
    for (const raw of tokens(sentence)) {
      const citedIds = inlineSources(sentence, raw, lineSources);
      const context = localContext(sentence, raw);
      const column = headers[sentence.slice(0,raw.index).split("|").length - 1] ?? "";
      const operand = comparisonOperand(sentence,raw);
      const left = operand ? operand + " net flows" : column + " " + context.left;
      const right = operand ? "" : context.right;
      const token = applyDirection(raw, left, right);
      const { figure, kind, value, unit, currency } = token;
      const claim: FinancialClaim = {
        figure, kind, value, unit, currency, sentence, citedIds, sourceIds: [],
        method: "none", status: "insufficient_evidence", reason: citedIds.length ? "missing_source" : "uncited",
      };
      claims.push(claim);
      if (inputs.some(t => t.kind === kind && t.value === value && t.unit === unit) &&
        refersToUserInput(sentence, token.index, figure.length)) {
        Object.assign(claim, { status: "user_input", reason: "attributed_input", method: "user_input" });
        continue;
      }
      if (!citedIds.some(id => evidence.has(id))) continue;
      const scope = namedScope(sentence, token, scopes);
      const inScope = (candidate: Scope) =>
        (Object.keys(scope) as (keyof Scope)[]).every(k => scope[k] === candidate[k]);
      const fieldMatches = fieldFilter(token, left, right, sentence, scope);
      const candidates = citedIds.flatMap(id => {
        const amounts = evidence.get(id);
        return amounts ? sourceFacts(amounts).map(fact => ({ id, fact })) : [];
      });
      const local = candidates.filter(({ fact }) => inScope(fact.scope) &&
        (!fact.field.includes("custodians.") || !!scope.custodian));
      if (compareFlows(claim, left, right, local)) continue;
      const owners = new Set(local.map(c => c.fact.scope.household).filter(Boolean));
      if (scope.client && owners.size > 1) {
        claim.reason = "ambiguous_household";
        continue;
      }
      const needsDividendCount = dividendCount(token, sentence, column);
      const records = kind === "count" && !needsDividendCount ? citedIds.filter(id => {
        const prefix = id.startsWith("alpaca_account_") ? "acct" : id.split("_", 1)[0]!;
        const source = evidence.get(id);
        return source && ID_NOUNS[prefix]?.includes(unit) && inScope(factsBySource.get(source)?.scope ?? {});
      }) : [];
      const typed = local.filter(({ fact }) => fact.kind === kind &&
        (kind !== "count" || fact.unit === unit) && fieldMatches(fact.field,fact.transactionType) && matchesPeriod(fact, left + " " + right));
      const scoped = unit === "transaction" ? typed.filter(({ fact }) =>
        /(?:^|[._])dividends?(?:[._]|$)/i.test(fact.field) === needsDividendCount
      ) : typed;
      if (needsDividendCount && !scoped.length) {
        claim.reason = "missing_transaction_breakdown";
        continue;
      }
      const sameValue = scoped.filter(({ fact }) => matchesValue(token, fact.value));
      const match = sameValue.find(({ fact }) => currency ? currency === fact.currency :
        !fact.currency || /^(USD|CAD)$/.test(fact.currency));
      if (token.conflict) {
        claim.status = "unsupported";
        claim.reason = "conflicting_direction";
      } else if (!currency && kind === "amount" && new Set(sameValue.map(c => c.fact.currency).filter(Boolean)).size > 1) {
        claim.reason = "ambiguous_currency";
      } else if (match) {
        claim.status = "verified";
        claim.reason = "matched";
        claim.method = match.fact.method;
        claim.sourceIds = [match.id];
        claim.field = match.fact.field;
        claim.currency = match.fact.currency;
      } else if (kind === "count" && records.length > 0 && records.length === value) {
        claim.status = "verified";
        claim.reason = "distinct_records";
        claim.sourceIds = records;
        claim.method = "count_rows";
      } else if (currency && sameValue.some(({ fact }) => !fact.currency)) {
        claim.reason = "unknown_currency";
      } else if (kind === "amount" && sameValue.length) {
        claim.status = "unsupported";
        claim.reason = "currency_mismatch";
      } else if ((kind === "percentage" || kind === "percentage_point") &&
        local.some(({ fact }) => fact.kind === (kind === "percentage" ? "percentage_point" : "percentage") && matchesValue(token, fact.value))) {
        claim.status = "unsupported";
        claim.reason = "unit_mismatch";
      } else {
        claim.status = scoped.length || records.length ? "unsupported" : "insufficient_evidence";
        claim.reason = scoped.length || records.length ? "value_or_unit_mismatch" : "no_matching_field";
      }
    }
  }
  return claims;
}

export function claimWarnings(claims: readonly FinancialClaim[]): GroundingWarning[] {
  return claims
    .filter(c => c.status === "unsupported" || c.status === "insufficient_evidence")
    .map(({ figure, kind, sentence, citedIds }) => ({
      figure, kind, sentence, citedIds, reason: citedIds.length ? "not_in_source" : "uncited",
    }));
}

export function checkNumericGrounding(answerText: string, evidence: Evidence, userMessage = ""): GroundingWarning[] {
  return claimWarnings(verifyFinancialClaims(answerText, evidence, userMessage));
}
