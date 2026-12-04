/**
 * Numeric grounding: checks every dollar figure and record count in the
 * final answer against the evidence it cites, so "the answer is checked"
 * means the numbers, not only the citation ids.
 *
 * A figure is flagged when its sentence has no citation ("uncited"), or
 * when none of the cited rows or computed results contains that amount
 * ("not_in_source"). Flagged figures stream as citation_warning events and
 * the UI marks them "Unverified". The check is deliberately literal: a sum
 * the model did in its head (two cited amounts added together) is flagged,
 * because nothing it cites states that total.
 *
 * Counts are claims like "3 transactions" or "five Starbucks purchases":
 * a number (digits or one–twelve), then up to three words that include a
 * record noun. In a run of nouns the last one is what is counted, so
 * "2 household members" counts members and "3 client accounts" counts
 * accounts. Equivalent names are treated as one record type (an
 * appointment or meeting is an event, a trade is an order, a client is a
 * household, a holding is a position). A count passes against a count or
 * list of the same record type, or that many distinct cited records of that
 * type. Zero counts are skipped.
 *
 * A search or attribution can repeat a figure from the current user's message.
 * Claims about amounts and counts found in records still require evidence.
 * Not checked: percentages, dates, and counts of other nouns.
 */

const ROW_ID_PATTERN =
  /^(?:calendar|plaid|alpaca|computed|hh|acct|pos|txn|note|email|evt|task|prop)_[a-zA-Z0-9_-]+$/;
const CITATION_PATTERN = /\[([a-zA-Z0-9_-]+)\](?!\()/g;
// Explicit currency amounts may use a compact thousands or millions suffix.
const CURRENCY_PATTERN = /-?(?:\$|\b(?:USD|CAD)\s+)\s*-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[km]\b)?|(?<![\w.,])-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[km]\b)?\s+(?:USD|CAD)\b/gi;
const MONEY_FIELD = /^(?:grand_total|total|sum|avg|min|max)$|(?:^|_)(?:usd|cad|amount|balance|price|cost|value|cash|equity|aum|spend|spent|spending|income|revenue|fee|fees|gain|loss|dividends|contributions|withdrawals|flows|notional)(?:_|$)|^buying_power$/i;
const NON_MONEY_FIELD = /(?:^|_)(?:pct|percent|percentage|rate|ratio|weight|quantity|qty|shares|count|rows|id|number)(?:_|$)/i;
const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};
const RECORD_NOUNS = "transaction|purchase|order|trade|payment|charge|deposit|withdrawal|contribution|event|meeting|appointment|visit|account|household|client|position|holding|member|note|email|task|proposal|review";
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
  client: "household", holding: "position", txn: "transaction",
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

// Preserve the Evidence map's public amount-set API. Count facts belong to
// the same per-source set and have units, e.g. "2 account" and "3 member".
const countsBySource = new WeakMap<Set<number>, Set<string>>();
interface Figures { amounts: Set<number>; counts: Set<string> }

export interface GroundingWarning {
  /** The figure exactly as written in the answer, e.g. "$1,234.56" or "3 transactions". */
  figure: string;
  kind: "amount" | "count";
  /** The sentence (or list item / table row) the figure appears in. */
  sentence: string;
  reason: "uncited" | "not_in_source";
  citedIds: string[];
}

function toNumber(raw: string): number | null {
  const text = raw.replace(/USD|CAD|[$,\s]/gi, "");
  const suffix = text.slice(-1).toLowerCase();
  const scale = suffix === "k" ? 1_000 : suffix === "m" ? 1_000_000 : 1;
  const n = Number(scale === 1 ? text : text.slice(0, -1)) * scale;
  return Number.isFinite(n) ? n : null;
}

function scalarNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return typeof value === "string" && /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(value.trim())
    ? toNumber(value) : null;
}

function fieldNoun(key: string): string | undefined {
  const noun = key.replace(/_ids$/, "").split("_").at(-1)!.replace(/s$/, "");
  if (noun === "txn") return "transaction";
  return NOUN_SET.has(noun) ? canonical(noun) : undefined;
}

function addEvidence(evidence: Evidence, id: unknown, figures: Figures): void {
  if (typeof id !== "string" || !ROW_ID_PATTERN.test(id)) return;
  const amounts = evidence.get(id) ?? new Set<number>();
  figures.amounts.forEach((amount) => amounts.add(amount));
  evidence.set(id, amounts);
  const counts = countsBySource.get(amounts) ?? new Set<string>();
  figures.counts.forEach((count) => counts.add(count));
  countsBySource.set(amounts, counts);
}

/**
 * Maps each id in a successful tool result to the numbers it vouches for:
 * a result_id vouches for the whole result; a row_id for its own record;
 * a sample_row_ids entry for the group it was sampled from.
 */
export function extractEvidence(toolResultText: string, evidence: Evidence = new Map()): Evidence {
  let parsed: unknown;
  try {
    parsed = JSON.parse(toolResultText);
  } catch {
    return evidence;
  }
  function visit(value: unknown, key = "", monetary = true): Figures {
    const figures: Figures = { amounts: new Set(), counts: new Set() };
    if (value === null || typeof value !== "object") {
      if (monetary && MONEY_FIELD.test(key) && !NON_MONEY_FIELD.test(key)) {
        const amount = scalarNumber(value);
        if (amount !== null) figures.amounts.add(amount);
      }
      if (typeof value === "string") {
        // A date written as "March 2, 2026" and a quantity written as
        // "25 shares" carry no monetary unit. Only explicit currency in
        // free text is eligible, regardless of the language's date format.
        for (const match of value.matchAll(CURRENCY_PATTERN)) {
          const amount = toNumber(match[0]);
          if (amount !== null) figures.amounts.add(amount);
        }
      }
      return figures;
    }
    for (const [field, child] of Object.entries(value)) {
      const nested = visit(child, field, monetary && !/(?:^|_)(?:pct|percent|percentage|ratio)(?:_|$)/i.test(field));
      nested.amounts.forEach((amount) => figures.amounts.add(amount));
      // A member's own list sizes do not establish household-wide counts.
      // SQL result rows and grouped spend totals carry named counts, one
      // fact per row ("Fidelity: 3 accounts", "Schwab: 2 accounts").
      if (!Array.isArray(value) || key === "breakdown" || key === "rows") {
        nested.counts.forEach((count) => figures.counts.add(count));
      }
      if (Array.isArray(child)) {
        const noun = fieldNoun(field);
        if (noun) figures.counts.add(child.length + " " + noun);
      } else if (field.endsWith("_count") || field === "count") {
        const noun = field === "count" && "sample_row_ids" in value
          ? "transaction" : fieldNoun(field.replace(/_count$/, ""));
        const count = scalarNumber(child);
        if (noun && count !== null && Number.isSafeInteger(count)) figures.counts.add(count + " " + noun);
      }
    }
    if (!Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const unit = typeof record.count_unit === "string" ? fieldNoun(record.count_unit) : undefined;
      if (unit && Array.isArray(record.rows)) {
        for (const row of record.rows) {
          if (row === null || typeof row !== "object") continue;
          for (const [field, cell] of Object.entries(row)) {
            const count = scalarNumber(cell);
            if (BARE_COUNT_FIELD.test(field) && count !== null && Number.isSafeInteger(count)) {
              figures.counts.add(count + " " + unit);
            }
          }
        }
      }
      // In a transaction with an explicit row_id, its account_id is only
      // a reference. The transaction amount does not attest to that account's balance.
      const sourceKeys = record.row_id ? ["row_id", "result_id"] : [
        "result_id", "household_id", "account_id", "position_id",
        "transaction_id", "note_id", "email_id", "event_id", "task_id", "proposal_id", "doc_id",
      ];
      for (const idKey of sourceKeys) addEvidence(evidence, record[idKey], figures);
      if (Array.isArray(record.sample_row_ids)) {
        for (const id of record.sample_row_ids) addEvidence(evidence, id, figures);
      }
    }
    return figures;
  }
  visit(parsed);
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

function matches(figure: number, candidates: Set<number>, wholeDollars: boolean): boolean {
  const target = Math.abs(figure);
  for (const raw of candidates) {
    const c = Math.abs(raw);
    if (Math.abs(c - target) < 0.005) return true;
    // "$1,235" written for 1234.56: allow rounding to whole dollars only
    // when the answer itself has no cents.
    if (wholeDollars && Math.round(c) === target) return true;
  }
  return false;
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
  const idsIn = (line: string) => [...new Set([...line.matchAll(CITATION_PATTERN)].map(m => m[1]!))];
  for (let start = 0; start < lines.length;) {
    const kind = blockType(lines[start]!);
    let end = start + 1;
    let sources: string[] = [];
    if (kind) {
      while (end < lines.length && blockType(lines[end]!) === kind) end++;
      let next = end;
      while (next < lines.length && !lines[next]!.trim()) next++;
      const footer = lines[next]?.trim() ?? "";
      if (/^(?:\[[\w-]+\]\s*)+[.]?$/.test(footer)) sources = idsIn(footer);
      const heading = lines[start - 1] ?? "";
      if (!sources.length && /^\s*#{1,6}\s/.test(heading)) sources = idsIn(heading);
    }
    for (const line of lines.slice(start, end)) {
      for (const sentence of splitClaims(line)) {
        const inline = idsIn(sentence);
        yield { sentence, citedIds: inline.length ? inline : sources };
      }
    }
    start = end;
  }
}

const WRITTEN_DATE = /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*|\s+)\d{4}\b/gi;

function* recordCounts(text: string) {
  // Mask money and dates without shifting the positions used to check attribution.
  const masked = text.replace(CURRENCY_PATTERN, s => " ".repeat(s.length)).replace(WRITTEN_DATE, s => " ".repeat(s.length));
  for (const match of masked.matchAll(COUNT_PATTERN)) {
    const value = countValue(match[1]!);
    const counted = countedNoun(match[2]!);
    if (value === null || value <= 0 || !counted) continue;
    const figure = [match[1], ...match[2]!.split(/\s+/).slice(0, counted.words)].join(" ");
    yield { figure, value, noun: counted.noun, index: match.index };
  }
}

function currencyKey(figure: string): string {
  return (figure.match(/USD|CAD|\$/i)?.[0].toUpperCase() ?? "") + toNumber(figure);
}

function refersToUserInput(sentence: string, index: number, length: number): boolean {
  // A search term or an attributed input is not a claim that the records contain it.
  // Limit the reference to this clause so a new assertion needs its own evidence.
  const after = sentence.slice(index + length);
  if (/^\s*,?\s*(?:as\s+)?(?:you\s+(?:mentioned|specified|provided|entered|reported)|from your (?:question|message))\b/i.test(after)) return true;
  const clause = sentence.slice(0, index).split(/[;!?—]|\b(?:but|however|whereas|yet)\b|(?:,|\b(?:and|so))\s+(?=(?:I|we|it|the|your|they)\b)/i).at(-1)!;
  const reference = /\b(?:search(?:ed|ing)?|look(?:ed|ing)?\s+for|check(?:ed|ing)?)\b[^;!?]*?\bfor\b|\b(?:no\s+(?:mention|match(?:es)?|record|evidence)|none\b[^;!?]*?\b(?:mention|reference|contain)|you\s+(?:mentioned|asked|said|provided|specified|entered|gave|reported)|your\s+(?:stated|specified|supplied|quoted)|according\s+to\s+you)\b/ig;
  const last = [...clause.matchAll(reference)].at(-1);
  if (!last) return false;
  return !/\b(?:found|confirmed|verified|shows?|showed|contains?|totals|totaled)\b/i.test(clause.slice(last.index + last[0].length));
}

export function checkNumericGrounding(answerText: string, evidence: Evidence, userMessage = ""): GroundingWarning[] {
  const warnings: GroundingWarning[] = [];
  const userAmounts = new Set([...userMessage.matchAll(CURRENCY_PATTERN)].map(m => currencyKey(m[0])));
  const userCounts = new Set([...recordCounts(userMessage)].map(c => c.value + " " + c.noun));
  for (const { sentence, citedIds } of claimsWithSources(answerText)) {
    const amounts = [...sentence.matchAll(CURRENCY_PATTERN)];
    const counts = [...recordCounts(sentence)];
    if (amounts.length === 0 && counts.length === 0) continue;
    const pool = new Set<number>();
    for (const id of citedIds) {
      evidence.get(id)?.forEach((n) => pool.add(n));
    }
    const flag = (figure: string, kind: GroundingWarning["kind"], supported: boolean) => {
      if (citedIds.length === 0) warnings.push({ figure, kind, sentence, reason: "uncited", citedIds });
      else if (!supported) warnings.push({ figure, kind, sentence, reason: "not_in_source", citedIds });
    };
    for (const match of amounts) {
      const figure = match[0];
      const value = toNumber(figure);
      if (value === null) continue;
      if (userAmounts.has(currencyKey(figure)) && refersToUserInput(sentence, match.index, figure.length)) continue;
      flag(figure, "amount", matches(value, pool, !figure.includes(".")));
    }
    for (const { figure, value, noun, index } of counts) {
      if (userCounts.has(value + " " + noun) && refersToUserInput(sentence, index, figure.length)) continue;
      const stated = citedIds.some((id) => {
        const source = evidence.get(id);
        return source && countsBySource.get(source)?.has(value + " " + noun);
      });
      const records = citedIds.filter((id) => {
        const prefix = id.startsWith("alpaca_account_") ? "acct" : id.split("_", 1)[0]!;
        return evidence.has(id) && ID_NOUNS[prefix]?.includes(noun);
      });
      flag(figure, "count", stated || records.length === value);
    }
  }
  return warnings;
}
