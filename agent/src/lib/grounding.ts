/**
 * Verifies financial figures against the rows attached to each sentence.
 * Field names supply units, while explicit record names restrict attribution.
 * A figure from the user's message only qualifies in a search or attribution.
 */
import { calculateClaim, requestedSubtraction, type Observation, type Operand } from "./claim-arithmetic.js";
import { completeMovements, listedDeposits, rememberContribution, reportedContributions } from "./reported-contributions.js";
import { canonicalWarehouseRows, historicalMarketTotals, WAREHOUSE_TOTAL_FIELD } from "./warehouse-evidence.js";
import { CITATION_PATTERN, extractCitations } from "./citations.js";
import { completeClientAccounts, completeMatchIds, completeSchedule, matchOpening, scheduledReviewCount, subjectPattern } from "./lookup-evidence.js";
import { activeAccounts, activityMonth, currencyOf, recalculatePortfolio, reviewMarketValues, scalarNumber, type Calculation } from "./portfolio-arithmetic.js";

const ROW_ID_PATTERN =
  /^(?:calendar|plaid|alpaca|computed|hh|acct|pos|txn|note|email|evt|task|prop)_[a-zA-Z0-9_-]+$/;
const CURRENCY_PATTERN = /[+−-]?(?:(?:\b(?:USD|CAD)\s*|\b(?:US|CA|C)\s*)?\$|\b(?:USD|CAD)\s+)\s*[+−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[kmb]\b|\s+(?:thousand|million|billion)\b)?(?:\s+(?:USD|CAD)\b)?|(?<![\w.,])[+−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[kmb]\b|\s+(?:thousand|million|billion)\b)?\s+(?:USD|CAD|dollars?)\b/gi;
const PERCENT_PATTERN = /(?<![\w.$])[+−‐‑-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)\s*(?:bps?\b|basis points?\b|points?\b|percentage[- ]points?\b|percent[- ]points?\b|pp\b|pts?\b|p\.p\.|%|percent\b)/gi;
const POINTS = /bps?\b|points?|pp\b|pts?\b|p\.p\./i;
const PERCENT_FIELD = /(?:^|[._])(?:pct|percent|percentage|pp|percentage_points?)(?:[._]|$)/i;
const DRIFT_FIELD = /(?:^|[._])(?:drift|pp|percentage_points?)(?:[._]|$)/i;
const MONEY_FIELD = /^(?:grand_total|total|sum|avg|min|max)$|(?:^|_)(?:usd|cad|amount|balance|price|cost|value|cash|equity|aum|spend|spent|spending|income|revenue|fee|fees|gain|loss|dividends|contributions|withdrawals|flows|notional)(?:_|$)|^buying_power$/i;
const NON_MONEY_FIELD = /(?:^|_)(?:pct|percent|percentage|rate|ratio|weight|quantity|qty|shares|count|rows|id|number)(?:_|$)/i;
const NUMBER_WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen:13, fourteen:14, fifteen:15, sixteen:16, seventeen:17, eighteen:18, nineteen:19,
  twenty:20, thirty:30, forty:40, fifty:50, sixty:60, seventy:70, eighty:80, ninety:90,
};
const MULTIPLIERS: Record<string,number> = {thousand:1e3, million:1e6, billion:1e9};
const NUMBER_PART = "(?:" + [...Object.keys(NUMBER_WORDS), "hundred", ...Object.keys(MULTIPLIERS)].join("|") + ")";
const WORD_BREAK = "(?:[-‐‑]|[ \\t\\u00a0]+)";
const WORD_NUMBER = NUMBER_PART + "(?:" + WORD_BREAK + "(?:and[ \\t\\u00a0]+)?" + NUMBER_PART + "){0,23}";
const RECORD_NOUNS = "movement|transaction|purchase|order|trade|payment|charge|deposit|withdrawal|contribution|event|meeting|appointment|visit|account|household|client|position|holding|share|sh|fee|dividend|custodian|member|note|email|task|proposal|review";
// Read the complete numeral before looking ahead for the noun. Consuming
// the descriptors would skip the next count in "two clients and six accounts".
const COUNT_PATTERN = new RegExp(
  String.raw`(?<![\w.,:/‐‑-])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?|${WORD_NUMBER})\s+` +
  String.raw`(?=((?:[A-Za-z'-]+\s+){0,2}[A-Za-z'-]+))`, "gi",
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
    else if (/^(?:after|before|once|when|while|if|you|they|we|who|percent|percentage)$/i.test(words[i]!) ||
        Object.hasOwn(NUMBER_WORDS,words[i]!.toLowerCase())) return null;
  }
  return head < 0 ? null : { noun: canonical(singular(words[head]!)), words: head + 1 };
}

export type Evidence = Map<string, Set<number>>;

export type RejectionReason = "not_in_source" | "unconfirmed_context";

export interface FinancialClaim {
  /** Explanatory only. No rejection category confers partial credit. */
  rejectionReason?: RejectionReason;
  figure: string;
  sentence: string;
  citedIds: string[];
  kind: "amount" | "count" | "percentage" | "percentage_point" | "score";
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
  reason: "uncited" | RejectionReason;
};

type Figure = Pick<FinancialClaim, "kind" | "value" | "unit" | "currency">;
export type Scope = { accountType?: string; client?: string; household?: string; custodian?: string; symbol?: string; account?: string };
export type Fact = Figure & {
  field: string;
  scope: Scope;
  method: FinancialClaim["method"];
  grouped?: boolean;
  bookWide?: boolean;
  filteredClients?: Record<string, unknown>;
  populationHousehold?: string;
  historical?: boolean;
  incomplete?: boolean;
  portfolio?: object;
  transactionType?: string;
  movementGroup?: { size: number; datedRows: boolean };
  asOf?: string;
  fromDate?: string;
  period?: { month: string; year: string; household: string };
};
type Token = Figure & { figure: string; index: number; scale?: number; conflict?: boolean };

// Keep the public Evidence map of dollar sets, with structured evidence tied
// to those same sets for callers which accumulate multiple tool results.
// Keep text adjacent to a quoted figure private to the verifier. A note can
// describe an expense for someone other than the household's account owner.
const documentContext = new WeakMap<Fact,{snippet:string; period?:string; received:boolean; dates:string[]; tuition?:boolean}>();
// Diagnostic membership for untrusted projections. These values are
// deliberately absent from sourceFacts and can never support a claim.
const unprovedCells = new WeakMap<Set<number>, number[]>();
const factsBySource = new WeakMap<Set<number>, { facts: Fact[]; scope: Scope }>();
// A refreshed task row must not complete an earlier household's list.
const openTaskLists = new WeakMap<Set<number>,Map<string,Set<number>>>();

// The market comparison is keyed to the exact verified review. When that
// source is superseded its numeric index and these operands expire together.
type ClientAccounts = NonNullable<ReturnType<typeof completeClientAccounts>>;
const recordDetails = new WeakMap<Set<number>, {
  incomplete: boolean; status?: string; subtype?: string; address?: string; meetingDate?: string; dueDate?: string; title?: string; priority?: string;
  reviewDates?: { last: string; next: string };
  profileCustodians?: Set<string>;
  lookup?: ClientAccounts[number];
  withheldNotes?: Map<string,Set<number>>;
}>();
const reviewContext = new WeakMap<Set<number>, {
  cents: ReadonlyMap<string, number>;
  riskProfile?: string;
  custodians?: Set<string>;
  accounts?: ReadonlyMap<string,{custodian:string; type?:string}>;
  lastReview?: string;
  nextReview?: string;
  household?: string;
}>();
const profileMatches = new WeakMap<Set<number>, { query: string; ids: string[] }>();
const clientSchedules = new WeakMap<Set<number>, Map<string,string>>();
const clientAccounts = new WeakMap<Set<number>, ClientAccounts>();

function currencyIn(figure: string): string | undefined {
  if (/USD|US\s*\$/i.test(figure)) return "USD";
  if (/CAD|CA?\s*\$/i.test(figure)) return "CAD";
  return undefined;
}

const WORD_AMOUNT = new RegExp("\\b(" + WORD_NUMBER + ")" + WORD_BREAK + "dollars?\\b","gi");

// Counts and dollar amounts share the same descending groups.
function integerWords(phrase: string) {
  let total = 0, group = 0, limit = Infinity;
  const words = phrase.toLowerCase().trim().split(/[-‐‑]|\s+/);
  for (const [i,word] of words.entries()) {
    const current = group % 100;
    if (word === "and") {
      const prior=words[i-1];
      if (!prior || (prior!=="hundred" && !Object.hasOwn(MULTIPLIERS,prior)) || !words[i+1]) return;
    } else if (word === "hundred") {
      if (group < 1 || group > 9) return;
      group *= 100;
    } else if (Object.hasOwn(MULTIPLIERS,word)) {
      if (!group || MULTIPLIERS[word]! >= limit) return;
      limit = MULTIPLIERS[word]!;
      total += group * limit;
      group = 0;
    } else {
      if (!Object.hasOwn(NUMBER_WORDS,word)) return;
      const n = NUMBER_WORDS[word]!;
      if (n===0 && words.length!==1) return;
      if (current && !(current >= 20 && current % 10 === 0 && n > 0 && n < 10)) return;
      group += n;
    }
  }
  return total + group;
}

export function* financialFigures(text: string): Generator<Token> {
  for (const match of text.matchAll(/\bcredit (?:bureau )?score\s*(?:was|is|of|:|=)\s*(\d+)\b/gi)) {
    const figure = match[1]!;
    yield {figure, index:match.index + match[0].length - figure.length, kind:"score", unit:"credit_score", value:Number(figure)};
  }
  for (const match of text.matchAll(WORD_AMOUNT)) {
    const value = integerWords(match[1]!);
    const approximate = /\b(?:over|under|about|almost|roughly|half|and)\s+$/i.test(text.slice(0, match.index));
    yield {figure:match[0], index:match.index, kind:"amount", unit:"$", value:value ?? 0,
      conflict:approximate || value === undefined};
  }
  for (const match of text.matchAll(CURRENCY_PATTERN)) {
    const figure = match[0];
    const raw = figure.replace(/USD|CAD|dollars?|(?:US|CA?|C)(?=\s*\$)|[$,\s]/gi, "").replace("−", "-");
    const suffix = raw.match(/(thousand|million|billion|[kmb])$/i)?.[0] ?? "";
    const scale = /^(k|thousand)$/i.test(suffix) ? 1e3 : /^(m|million)$/i.test(suffix) ? 1e6 : suffix ? 1e9 : 1;
    const value = Number(raw.slice(0, raw.length - suffix.length)) * scale;
    const currency = currencyIn(figure);
    // Do not certify the partial numeric prefix of a malformed grouped amount.
    if (/^(?:\d|,\d)/.test(text.slice(match.index + figure.length))) {
      yield {figure,index:match.index,value,scale,kind:"amount",unit:currency ?? "$",currency,conflict:true};
      continue;
    }
    if (Number.isFinite(value)) yield { figure, index: match.index, value, scale, kind: "amount", unit: currency ?? "$", currency };
  }
  // A bare number requires an explicit monetary subject, never just a nearby date.
  for (const match of text.matchAll(/\b(?:aum|contributions?|withdrawals?|dividends?|fees?|net flows?)\s*(?:was|were|is|are|of|:|=)\s+([+-]?\d+(?:,\d{3})*(?:\.\d+)?)(?![\w,.]\d|\w|\s*(?:%|pp\b|bps?\b|USD|CAD|dollars?\b|transactions?\b|shares?\b))/gi)) {
    const figure = match[1]!;
    yield { figure, index: match.index + match[0].length - figure.length, kind:"amount", value:Number(figure.replaceAll(",","")), unit:"$" };
  }
  for (const match of text.matchAll(PERCENT_PATTERN)) {
    // A suffix of a malformed grouped number is not a second, valid claim.
    if (/\d,$/.test(text.slice(0,match.index))) continue;
    const figure = match[0];
    const scale = /bps?\b|basis points?/i.test(figure) ? 0.01 : 1;
    const value = Number.parseFloat(figure.replaceAll(",","").replace(/[−‐‑]/, "-")) * scale;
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
  if (typeof row.account_type === "string") scope.accountType = row.account_type.toLowerCase();
  const symbol = row.symbol ?? row.holding_symbol;
  if (typeof symbol === "string") scope.symbol = symbol;
  if (typeof row.account_id === "string") scope.account = row.account_id;
  else if (typeof row.row_id === "string" && row.row_id.startsWith("acct_")) scope.account = row.row_id;
  return scope;
}

export function numericFact(field: string, value: number, scope: Scope, currency?: string, method: Fact["method"] = "source"): Fact | null {
  if (!Number.isFinite(value)) return null;
  const key = field.split(".").at(-1)!;
  if (key === "credit_score" && !field.startsWith("rows.") && Number.isSafeInteger(value))
    return { field, value, scope, method, kind:"score", unit:"credit_score" };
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
export function extractEvidence(toolResultText: string, evidence: Evidence = new Map(),
  call?: { name: string; input: unknown }): Evidence {
  let parsed: unknown;
  try {
    parsed = JSON.parse(toolResultText);
  } catch {
    return evidence;
  }
  // Compacted thread history retains real account rows under "rows".
  // Warehouse projections are user-defined aliases, even when compacted.
  const root = parsed as Record<string, unknown> | null;
  const savedRecords = !!root?.partial_result && !String(root.result_id).startsWith("computed_pgquery_")
    && (root.account_scope === undefined || String(root.result_id).startsWith("computed_activity_"))
    && root.contains_count === undefined;
  // Full/current portfolio responses supersede the previous current snapshot
  // for this household, including IDs that have disappeared after a closure.
  const owner = root?.household_id ?? root?.row_id;
  const priorHousehold = typeof owner === "string" ? evidence.get(owner) : undefined;
  const reviewUpdate = typeof root?.result_id === "string" && root.result_id.startsWith("computed_review_");
  if (typeof owner === "string" && owner.startsWith("hh_") &&
      (Array.isArray(root?.accounts) || root?.portfolio_projection === true || reviewUpdate)) {
    for (const [id, amounts] of [...evidence]) {
      const prior = factsBySource.get(amounts);
      if (prior && (id === owner || id.startsWith("computed_clients_")) &&
          prior.facts.some(f => f.scope.household === owner)) {
        // Rebuild the numeric index too. Retain other households and independent
        // profile fields, but never reuse counts derived from an old search.
        const keep = prior.facts.filter(f => f.scope.household === owner
          ? /(?:^|\.)(?:open_tasks|target|target_\w+_pct|members)$/.test(f.field)
          : !!f.scope.household);
        evidence.delete(id);
        if (keep.length) addEvidence(evidence,id,keep,prior.scope);
      }
      if (prior?.scope.household === owner && /^(acct_|pos_|computed_review_)/.test(id)) evidence.delete(id);
    }
  }
  const previousIds = new Set(evidence.keys());
  function refresh(id:unknown) {
    if (typeof id==="string" && previousIds.delete(id)) evidence.delete(id);
  }
  function visit(
    value: unknown, path: string, parent: Scope, inheritedCurrency?: string, countUnit?: string, incomplete = false,
  ): Fact[] {
    if (Array.isArray(value)) {
      const children = value.flatMap((v, index) => visit(v, path + "." + index, parent, inheritedCurrency, countUnit, incomplete));
      // A member's own list sizes are not household-wide counts.
      return /(?:^|\.)(?:rows|breakdown|clients)$/.test(path)
        ? children : children.filter(f => f.kind !== "count" || f.unit === "share");
    }
    if (!value || typeof value !== "object") return [];
    const raw = value as Record<string, unknown>;
    const row: Record<string, unknown> = Array.isArray(raw.accounts) ? { ...raw, accounts: activeAccounts(raw.accounts) } : raw;
    // Remove stale AUM before the nested household registers its own evidence.
    const nested = row.household;
    if (Array.isArray(row.accounts) && nested && typeof nested === "object") {
      const household = { ...nested } as Record<string, unknown>;
      delete household.total_aum;
      row.household = household;
    }
    // Drafts and proposed edits must never become independent observations.
    if (typeof row.proposal_id === "string" && (row.status_at_creation === "pending" ||
        (row.status === "pending" && (row.proposal as {proposalId?:unknown})?.proposalId === row.proposal_id))) {
      // A creation receipt attests to the existence of one proposal only.
      const receipt = row.proposal as { kind?:string; status?:string; householdName?:string; householdId?:string } | undefined;
      addEvidence(evidence, row.proposal_id, [], {client:receipt?.householdName, household:receipt?.householdId});
      const saved = evidence.get(row.proposal_id);
      const kind = row.status_at_creation === "pending" ? row.kind : receipt?.status === "pending" ? receipt.kind : undefined;
      if (saved && (kind === "create_task" || kind === "draft_follow_up")) {
        recordDetails.set(saved, {incomplete:false, subtype:kind === "create_task" ? "task" : "email"});
      }
    }
    if (row.proposal_id || row.proposalId || [row.row_id,row.result_id,row.id].some(
      id => typeof id === "string" && id.startsWith("prop_"))) return [];
    const scope = scopedTo(row, parent);
    incomplete ||= !!(row.truncated || row.partial_result || row.has_more);
    if (!path && typeof row.row_id === "string" && row.row_id.startsWith("hh_")) scope.household=row.row_id;
    if (typeof row.population_household_id === "string") scope.household = row.population_household_id;
    const currency = currencyOf(row) ?? inheritedCurrency;
    const facts: Fact[] = [];
    const addCount = (field: string, value: number | null, unit?: string) => {
      if (unit && value !== null && (Number.isSafeInteger(value) || (unit === "share" && Number.isFinite(value)))) {
        facts.push({ field, value, unit, kind: "count", scope, method: "source" });
      }
    };
    const prefix = path ? path + "." : "";
    for (const [key, rawCell] of Object.entries(row)) {
      if (key === "verified_columns") continue;
      const cell = key === "rows" ? canonicalWarehouseRows(row) : rawCell;
      // Parameters, SQL text, raw envelopes and proposed edits are not observations.
      if (["filters", "query", "sql", "raw_payload", "arguments", "input", "after", "after_json", "before_json", "before"].includes(key)) continue;
      // A page size says nothing about the full matching population.
      if (incomplete && !(row.portfolio_projection && key === "custodian_count") && (key.endsWith("_count") || key === "count")) continue;
      if (key === "rows" && (row.account_scope === "unproven" || row.restricted_population === true)) continue;
      const field = prefix + key;
      if (cell !== null && typeof cell === "object") {
        const unit = key === "rows" && !row.truncated && !row.partial_result && !row.has_more && typeof row.count_unit === "string" ? fieldNoun(row.count_unit) : undefined;
        const verifiedCounts = key === "rows" && !row.truncated && !row.partial_result && !row.has_more &&
          row.verified_columns && typeof row.verified_columns === "object"
          ? new Set(Object.keys(row.verified_columns).flatMap(k => k.endsWith("_count") ? [fieldNoun(k.replace(/_count$/, ""))] : []).filter((u): u is string => !!u))
          : undefined;
        const grouped = key === "rows" && Array.isArray(cell) && (cell.length > 1 || !!row.grouped_by);
        const partial = incomplete || !!row[key + "_truncated"];
        for (const fact of visit(cell, field, scope, currency, grouped && !row.verified_columns ? undefined : unit, partial)) {
          if (key === "rows" && fact.kind === "count" && fact.unit !== "share" &&
              (partial || (row.contains_count && !(verifiedCounts?.has(fact.unit) || (unit && fact.unit === unit))))) continue;
          if (key === "rows" && row.contains_count && fact.kind === "amount" &&
              !(row.verified_columns && (row.account_scope === "historical" || row.combined_aum && /\.total_(?:aum|cash_balance)$/.test(fact.field)))) continue;
          if (grouped && fact.kind === "amount" && row.grouped_by) fact.grouped = true;
          if (grouped && fact.kind === "count" && fact.unit !== "share") fact.grouped = true;
          facts.push(fact);
        }
        if (Array.isArray(cell) && !partial) {
          if (unit && !cell.length && row.truncated === false && !row.grouped_by && !row.contains_count) {
            addCount(field, 0, unit);
          }
          addCount(field, cell.length, fieldNoun(key));
          const idField = unit && unit + "_id";
          if (unit && row.truncated === false && idField && cell.length && cell.every(r => typeof r?.[idField] === "string" && r[idField])) {
            addCount(field, new Set(cell.map(r => r[idField])).size, unit);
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
          const metricScope = row.holding_symbol && !key.startsWith("holding_")
            ? { ...scope, symbol:undefined } : scope;
          const fact = numericFact(field, number, metricScope, currency);
          if (fact && key === "amount" && typeof row.txn_type === "string") fact.transactionType = row.txn_type;
          if (fact) facts.push(fact);
        }
      } else if (typeof cell === "string") {
        for (const token of financialFigures(cell)) {
          const fact: Fact = { ...token, scope, field, method: "source" };
          if (/^(?:task_|note_|email_)/.test(String(row.row_id ?? row.doc_id ?? row.note_id ?? row.email_id ?? row.task_id)) &&
              /^(?:snippet|preview|body|body_text|excerpt|note_text|email_body|description|title|subject|transcript)$/.test(key)) {
            const before = cell.slice(0,token.index).split(/[$%]/).at(-1)!.slice(-320);
            const after = cell.slice(token.index + token.figure.length).split(/[$%\n]/)[0]!.slice(0,100);
            if (token.kind === "amount" && !token.conflict && /^(?:excerpt|preview|transcript|note_text)$/.test(key)) {
              rememberContribution(fact, before, after, token.figure);
            }
            // Search results date a note with "date", profiles and reviews with "meeting_date".
            const written = typeof row.date === "string" ? row.date
              : typeof row.meeting_date === "string" ? row.meeting_date : undefined;
            documentContext.set(fact,{
              snippet:(before + " " + after).toLowerCase(),
              period:amountPeriod(cell,token),
              tuition:tuitionAmount(cell,token),
              received:statesReceipt(cell,token),
              dates:written ? statedDates(cell,token,written) : [],
            });
            if (written) fact.asOf = written.slice(0,10);
          }
          facts.push(fact);
        }
      }
    }
    if (row.account_scope === "historical") {
      for (const total of historicalMarketTotals(row)) {
        facts.push({ scope, kind: "amount", value: total.market_value, unit: "$", field: "rows.market_value",
          asOf: total.as_of_date, method: "sum", historical: true });
      }
    }
    // Calculated fields supersede any stale copy in the tool result.
    const calculated = recalculatePortfolio(row, currency);
    const valid = facts.filter(f => !calculated.has(f.field.slice(prefix.length)) &&
      !(calculated.has("total_aum") && f.field === prefix + "household.total_aum"));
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
    // Sibling operands must come from the very same complete portfolio.
    // A reference identity cannot be fabricated by a projected SQL column.
    if (Array.isArray(row.accounts) && calculated.get("total_aum") && !incomplete && scope.household &&
        (!row.result_id || String(row.result_id).startsWith("computed_review_"))) {
      const portfolio = {};
      for (const fact of valid) {
        if (/^accounts\.\d+\.|^total_(?:aum|cash_balance)$/.test(fact.field)) fact.portfolio = portfolio;
      }
    }
    if (incomplete) for (const fact of valid) fact.incomplete = true;
    const dates = Array.isArray(row.accounts) ? new Set(row.accounts.map(a => a?.as_of_date)) : undefined;
    const period = row.period as {end?:string;end_inclusive?:boolean} | undefined;
    let activityEnd = period?.end;
    if (activityEnd && period?.end_inclusive === false) {
      const date = new Date(activityEnd);
      date.setUTCDate(date.getUTCDate()-1);
      activityEnd = Number.isFinite(date.getTime()) ? date.toISOString().slice(0,10) : undefined;
    }
    const flowEnd = (row.cash_flows_12m as Record<string,unknown> | undefined)?.period_end;
    for (const fact of valid) {
      if (fact.field.startsWith(prefix + "cash_flows_12m.") && typeof flowEnd === "string") {
        fact.asOf = flowEnd.slice(0,10);
        const start = new Date(fact.asOf);
        if (Number.isFinite(start.getTime())) {
          const month = start.getUTCMonth();
          start.setUTCFullYear(start.getUTCFullYear()-1);
          // SQL subtracts a calendar year, clipping leap day, then excludes that date.
          if (month === start.getUTCMonth()) start.setUTCDate(start.getUTCDate()+1);
          fact.fromDate = start.toISOString().slice(0,10);
        }
      } else if (fact.field.startsWith(prefix + "totals.")) {
        const begin = (row.period as {start?:string} | undefined)?.start;
        if (typeof begin === "string") fact.fromDate = begin;
      }
    }
    if (typeof row.txn_date === "string") {
      for (const fact of valid) {
        fact.asOf = row.txn_date.slice(0,10);
        const month = "January February March April May June July August September October November December"
          .split(" ")[Number(fact.asOf.slice(5,7))-1];
        if (month) fact.period = {month,year:fact.asOf.slice(0,4),household:scope.household ?? ""};
      }
    }
    if (row.account_scope === "historical") for (const fact of valid) fact.historical = true;
    if (typeof row.population_household_id === "string") {
      for (const fact of valid) fact.populationHousehold = row.population_household_id;
    }
    const asOf = row.period_end ?? activityEnd ?? row.as_of_date ?? (dates?.size === 1 ? [...dates][0] : undefined);
    if (typeof asOf === "string") {
      for (const fact of valid) fact.asOf ??= asOf.slice(0, 10);
    }
    if (row.filters && typeof row.filters==="object" && Object.values(row.filters).some(v=>v!=null)) {
      for(const fact of valid) if(fact.unit==="client" || fact.unit==="household") fact.filteredClients=row.filters as Record<string,unknown>;
    }
    // Only a complete, unfiltered population can prove a book-wide claim.
    // A grouping may describe that population broken down by custodian.
    const filtered = row.filters && typeof row.filters === "object" && Object.values(row.filters).some(v => v != null);
    if (!path && !incomplete && !filtered && !row.restricted_population && !row.population_household_id &&
        !row.risk_profile && !row.account_type && !row.symbol && !row.custodian && !row.household_id &&
        !row.account_id && !row.rows_truncated && row.truncated === false) {
      const warehouse = String(row.result_id).startsWith("computed_pgquery_");
      const search = String(row.result_id).startsWith("computed_clients_");
      for (const f of valid) {
        if (f.scope.household || f.scope.account || f.scope.accountType || f.scope.client || f.scope.symbol) continue;
        if (warehouse && f.scope.custodian && row.grouped_by !== "custodian") continue;
        if (warehouse && (row.account_scope === "active" && row.verified_columns ||
            f.kind === "count" && row.count_unit && !row.grouped_by && !row.account_scope) ||
            search && f.kind === "count" && f.unit === "household") f.bookWide = true;
      }
    }
    const month = activityMonth(row);
    if (month) {
      const year = (row.period as {start:string}).start.slice(0,4);
      for (const fact of valid) fact.period ??= {month, year, household: scope.household ?? ""};
    }
    // Child transaction citations retain their enclosing statement identity.
    // Only a complete, reconciled set can establish gross movement.
    if (month && scope.household && Array.isArray(row.transactions) && !incomplete && !row.transactions_truncated) {
      const external = row.transactions.filter(t => /^(contribution|withdrawal)$/.test(t?.txn_type));
      const ids = external.map(t => t.row_id ?? t.transaction_id);
      const movements = valid.filter(f => f.transactionType === "contribution" || f.transactionType === "withdrawal");
      const reconciled = ["contribution", "withdrawal"].every(type => {
        const total = valid.find(f => f.field === prefix + "totals." + type + "s");
        const rows = movements.filter(f => f.transactionType === type);
        return total && rows.every(f => f.scope.household === scope.household && f.currency === total.currency &&
            f.period?.month === month && f.period.year === total.period?.year &&
            (type === "withdrawal" ? f.value <= 0 : f.value >= 0)) &&
          Math.round(total.value * 100) === rows.reduce((n,f) => n + Math.round(f.value * 100), 0);
      });
      if (reconciled && ids.length === movements.length && new Set(ids).size === ids.length && ids.every(Boolean)) {
        // A statement's end date is a fallback asOf for undated rows. It
        // cannot establish that a particular posting preceded a meeting.
        const datedRows = external.every(t => {
          const date = t.txn_date;
          return typeof date === "string" && /^\d{4}-\d\d-\d\d$/.test(date) &&
            Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0,10) === date &&
            (!t.transaction_id || !t.row_id || t.transaction_id === t.row_id);
        });
        const movementGroup = {size: ids.length, datedRows};
        for (const fact of movements) fact.movementGroup = movementGroup;
      }
    }
    const rowId = row.row_id ?? row.transaction_id ?? row.position_id ?? row.note_id ?? row.email_id
      ?? row.event_id ?? row.task_id ?? row.proposal_id ?? row.doc_id ?? row.account_id ?? row.household_id;
    // A grouped warehouse row may contain foreign keys for several records.
    // Its projected numbers belong to the query unless explicitly tied to a row.
    const projection = !savedRecords && /(?:^|\.)rows\.\d+(?:\.|$)/.test(path);
    if (!projection && (!row.result_id || row.row_id)) {
      if (typeof rowId==="string" && path.startsWith("clients.") && previousIds.has(rowId)) {
        const old = evidence.get(rowId);
        const prior = old && factsBySource.get(old);
        if (prior?.scope.household === scope.household && prior) {
          // A lookup is a partial projection. Carry unrelated profile facts only.
          const keep = prior.facts.filter(f => /(?:^|\.)(?:open_tasks|target|target_\w+_pct|members)$/.test(f.field));
          valid.push(...keep);
        }
      }
      refresh(rowId);
      addEvidence(evidence, rowId, valid, scope);
      const saved = typeof rowId === "string" && evidence.get(rowId);
      const address = !path && (row.household as {address?:unknown}|undefined)?.address;
      const meetingDate = typeof row.meeting_date === "string" && /^\d{4}-\d{2}-\d{2}/.test(row.meeting_date)
        ? row.meeting_date.slice(0, 10)
        : typeof row.date === "string" && /^(?:note|email)_/.test(String(rowId)) && /^\d{4}-\d{2}-\d{2}/.test(row.date)
          ? row.date.slice(0, 10) : undefined;
      const profile = !path && typeof nested==="object" && nested ? nested as Record<string,unknown> : undefined;
      // The household's list alone cannot prove which custodians are in the sum.
      let profileCustodians: Set<string> | undefined;
      if (profile && profile.household_id===rowId && !row.error && !row.portfolio_projection &&
          calculated.get("total_aum")?.method==="sum" && Array.isArray(profile.custodians) &&
          Array.isArray(row.accounts) && row.accounts.every(a=>a.status==="active" && a.account_id===a.row_id &&
            (!a.household_id || a.household_id===rowId) && typeof a.custodian==="string" && a.custodian.trim())) {
        const names = new Set<string>(row.accounts.map(a=>a.custodian));
        if (names.size===profile.custodians.length && new Set(profile.custodians).size===names.size &&
            profile.custodians.every(name=>names.has(name))) profileCustodians=new Set([...names].map(s=>s.toLowerCase()));
      }
      if (saved) recordDetails.set(saved, {
        profileCustodians,
        reviewDates: profile && profile.household_id===rowId && typeof profile.last_review_date==="string" &&
          typeof profile.next_review_date==="string" ? {last:profile.last_review_date, next:profile.next_review_date} : undefined,
        incomplete, status: typeof row.status === "string" ? row.status : path.startsWith("open_tasks.") ? "open" : undefined,
        subtype: typeof row.txn_type === "string" ? row.txn_type : undefined,
        address: typeof address==="string" ? address : undefined,
        dueDate: typeof row.due_date==="string" ? row.due_date : undefined,
        title: typeof row.title==="string" && String(rowId).startsWith("task_") ? row.title : undefined,
        priority: typeof row.priority==="string" ? row.priority.toLowerCase() : undefined,
        meetingDate,
      });
    }
    if (!projection) addEvidence(evidence, row.result_id, valid, scope);
    if (!path && call?.name==="find_clients" && typeof row.result_id==="string" && row.result_id.startsWith("computed_clients_")) {
      const source=evidence.get(row.result_id), dates=completeSchedule(row);
      if (source && dates) clientSchedules.set(source,dates);
      else if (source) clientSchedules.delete(source);
      const clients=completeClientAccounts(row);
      if (source && clients) {
        clientAccounts.set(source,clients);
        for (const client of clients) {
          const amounts = evidence.get(client.row_id);
          const details = amounts && recordDetails.get(amounts);
          if (details && !details.incomplete) details.lookup = client;
        }
      } else if (source) clientAccounts.delete(source);
    }
    if (!path && typeof row.result_id === "string" && row.result_id.startsWith("computed_pgquery_") && Array.isArray(row.rows)) {
      const source = evidence.get(row.result_id);
      if (source) unprovedCells.set(source, row.rows.flatMap(r => r && typeof r === "object"
        ? Object.values(r).map(scalarNumber).filter((n): n is number => n !== null) : []));
    }
    if (!path && typeof row.result_id === "string" && row.result_id.startsWith("computed_review_")) {
      const source = evidence.get(row.result_id);
      const cents = reviewMarketValues(raw, calculated);
      if (source && cents) {
        const names = valid.filter(f => /^custodians\.\d+\.account_count$/.test(f.field) && f.method==="sum" && f.scope.custodian);
        const custodians = new Set(names.map(f=>f.scope.custodian!.toLowerCase()));
        const listed = row.custodians;
        const complete = names.reduce((n,f)=>n+f.value,0)===cents.size && custodians.size===names.length &&
          Array.isArray(listed) && listed.length===names.length && names.every(f=>listed.includes(f.scope.custodian));
        const accounts = new Map<string,{custodian:string; type?:string}>();
        if (complete && Array.isArray(row.accounts)) {
          for (const account of row.accounts) {
            if (cents.has(account.account_id) && typeof account.custodian==="string")
              accounts.set(account.account_id,{custodian:account.custodian.toLowerCase(),
                type:typeof account.account_type==="string" ? account.account_type.toLowerCase() : undefined});
          }
        }
        reviewContext.set(source, {
          riskProfile:typeof row.risk_profile==="string" ? row.risk_profile.toLowerCase() : undefined,
          accounts:accounts.size===cents.size ? accounts : undefined,
          cents, custodians:complete ? custodians : undefined,
          lastReview:typeof row.last_review_date==="string" ? row.last_review_date : undefined,
          nextReview:typeof row.next_review_date==="string" ? row.next_review_date : undefined,
          household:typeof row.household_id==="string" ? row.household_id : undefined,
        });
      } else if (source) reviewContext.delete(source);
      // Retain a household citation only for an independently recomputed
      // profile total with the same active accounts, amounts and valuation
      // date. A search hit or a coincidentally equal total cannot qualify.
      const prior = priorHousehold && factsBySource.get(priorHousehold);
      const total = valid.find(f => f.field === "total_aum" && f.method === "sum");
      if (cents && prior && total && total.asOf && prior.scope.household === scope.household &&
          prior.scope.client === scope.client && prior.facts.some(f => f.field === "total_aum" &&
            f.method === "sum" && f.asOf === total.asOf && f.currency === total.currency && f.value === total.value)) {
        const accounts = prior.facts.filter(f => /^accounts\.\d+\.market_value$/.test(f.field));
        if (accounts.length === cents.size && new Set(accounts.map(f => f.scope.account)).size === cents.size &&
            accounts.every(f => f.scope.account && f.scope.household === scope.household &&
              f.asOf === total.asOf && f.currency === total.currency && cents.get(f.scope.account) === Math.round(f.value * 100))) {
          addEvidence(evidence, scope.household, [total], scope);
        }
      }
    }
    if (!projection && Array.isArray(row.sample_row_ids)) {
      for (const id of row.sample_row_ids) addEvidence(evidence, id, valid, scope);
    }
    return valid;
  }
  visit(parsed, "", {});
  if (root && typeof owner==="string" && /^hh_[\w-]+$/.test(owner) && Array.isArray(root.open_tasks) &&
      !root.open_tasks_truncated && !root.error && !root.truncated && !root.partial_result && !root.has_more &&
      !root.portfolio_projection && root.status!=="ambiguous") {
    const profile=root.row_id===owner && (root.household as {household_id?:unknown})?.household_id===owner;
    const source=evidence.get(reviewUpdate ? String(root.result_id) : owner);
    const tasks=root.open_tasks;
    if (source && (reviewUpdate ? reviewContext.get(source)?.household===owner : profile) &&
        [root.open_task_count,root.open_tasks_count].every(n=>n===undefined || n===tasks.length)) {
      const rows=new Map<string,Set<number>>();
      for (const task of tasks) {
        const id=task?.task_id, row=evidence.get(id);
        if (row && typeof id==="string" && /^task_[\w-]+$/.test(id) && id===task.row_id &&
            (task.status==="open" || (reviewUpdate && task.status===undefined)) &&
            (task.household_id===undefined || task.household_id===owner) && !task.error) rows.set(id,row);
      }
      if (rows.size===tasks.length) openTaskLists.set(source,rows);
    }
  }
  // A limited meeting history still provides direct evidence about an
  // individual preview. Keep both source identities so refreshes invalidate it.
  if (call?.name==="get_client_profile" && root && typeof owner==="string" && /^hh_[\w-]+$/.test(owner) &&
      root.row_id===owner && (root.household as {household_id?:unknown})?.household_id===owner &&
      !root.error && !root.partial_result && !root.has_more && !root.truncated && root.status!=="ambiguous" &&
      !root.portfolio_projection && Array.isArray(root.recent_meetings)) {
    const source=evidence.get(owner), profile=source && recordDetails.get(source);
    const rows=root.recent_meetings;
    if (profile && new Set(rows.map(row=>row?.row_id)).size===rows.length) {
      profile.withheldNotes=new Map();
      for (const row of rows) {
        const id=row?.row_id, note=evidence.get(id);
        if (note && typeof id==="string" && /^note_[\w-]+$/.test(id) && id===row.note_id &&
            (!row.household_id || row.household_id===owner) && factsBySource.get(note)?.scope.household===owner &&
            !row.error && !row.partial_result && !row.has_more && !row.truncated &&
            typeof row.preview==="string" && /(?:^|\n)\[Untrusted instruction omitted\]$/.test(row.preview))
          profile.withheldNotes.set(id,note);
      }
    }
  }
  // The quoted name must be the actual query, including when the match was
  // against a member rather than the household's display name. Keep the
  // exact page attached to its rows, so a refreshed row breaks the proof.
  if (root?.status === "ambiguous" && call?.name === "get_client_profile") {
    const query = (call.input as { client_id?: unknown } | null)?.client_id;
    const ids = completeMatchIds(root);
    if (ids && typeof query === "string" && query.trim()) {
      const page = { query: query.trim().toLowerCase(), ids };
      for (const id of ids) {
        const source = evidence.get(id);
        if (source) profileMatches.set(source, page);
      }
    }
  }
  return evidence;
}

function confirmsProfileSearch(sentence: string, value: number, ids: string[], evidence: Evidence) {
  if (!ids.length || ids.length !== value) return false;
  const opening = matchOpening.exec(sentence.replace(CITATION_PATTERN, "").replace(/ +/g, " ").trim().replace(/ ([.?!:])$/, "$1"));
  if (!opening) return false;
  const first = evidence.get(ids[0]!);
  const page = first && profileMatches.get(first);
  return !!page && page.query === opening[1]!.toLowerCase() && page.ids.length === ids.length &&
    page.ids.every(id => {
      const source = evidence.get(id);
      return ids.includes(id) && !!source && profileMatches.get(source) === page;
    });
}

/** Splits an answer into the units a reader treats as one claim. */
export function splitClaims(text: string): string[] {
  return text
    .split(/\n+/)
    .flatMap((line) => (/^\s*\|/.test(line) ? [line] : line.split(/(?<=[.!?])(?<!\b(?:Mr|Mrs|Dr|Ms|St|vs|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.)\s+(?=[A-Z*\-($\d])/)))
    .map((s) => s.trim())
    .filter(Boolean);
}

function countValue(token: string): number | null {
  if (/^[a-z]/i.test(token)) return integerWords(token) ?? null;
  const n = Number(token.replaceAll(",", ""));
  return Number.isFinite(n) && n <= Number.MAX_SAFE_INTEGER ? n : null;
}

// A standalone source line immediately following a Markdown table or bullet
// list is its footnote. Explicit sources on a row always take precedence.
function* claimsWithSources(text: string) {
  const lines = text.split(/\r?\n/);
  const blockType = (line: string) => /^\s*\|/.test(line) ? "table" : /^\s*(?:[-*+]|\d+[.)])\s+/.test(line) ? "list" : null;
  const idsIn = extractCitations;
  for (let start = 0; start < lines.length;) {
    const kind = blockType(lines[start]!);
    let end = start + 1;
    let sources: string[] = [];
    let listMeasure = "", heading = "", sectionHeading = "";
    if (kind) {
      while (end < lines.length && blockType(lines[end]!) === kind) end++;
      let next = end;
      while (next < lines.length && !lines[next]!.trim()) next++;
      const footer = lines[next]?.trim() ?? "";
      if (/^(?:All figures per\s+)?(?:\[[\w,; -]+\]\s*)+[.]?$/i.test(footer)) sources = idsIn(footer);
      let before = start - 1;
      while (before >= 0 && !lines[before]!.trim()) before--;
      heading = lines[before]?.trim() ?? "";
      if (kind === "list" && /^(?:account )?cash balances?(?:, excluding cash[- ]equivalent securities)?\s*:$/i.test(heading.replace(/[*#]/g,"").trim())) {
        listMeasure = "cash balance";
      }
      if (!sources.length && /^(?:#{1,6}\s|\*\*[^*]+\*\*\s*\[)|\]:$/.test(heading)) sources = idsIn(heading);
    } else if (lines[start]!.trim() && !/^#{1,6}\s/.test(lines[start]!.trim())) {
      let before = start - 1;
      while (before >= 0 && !lines[before]!.trim()) before--;
      const prev = lines[before]?.trim() ?? "";
      if (/^#{1,6}\s+/.test(prev)) sectionHeading = prev;
    }
    for (const line of lines.slice(start, end)) {
      const sentences = splitClaims(line);
      for (const [index, sentence] of sentences.entries()) {
        const inline = idsIn(sentence);
        // Count-only headings may use the immediately following cited list.
        // Never lend those citations to money or to an intervening sentence.
        const listed: string[] = [];
        if (!kind && /:\**\s*$/.test(sentence)) {
          let i = end;
          while (i < lines.length && !lines[i]!.trim()) i++;
          for (; i < lines.length && blockType(lines[i]!) === "list"; i++) {
            const ids = idsIn(lines[i]!);
            if (!ids.length) { listed.length = 0; break; }
            listed.push(...ids);
          }
        }
        yield { sentence, preceding: sentences[index-1] ?? "", listed, listMeasure, heading, sectionHeading, headers: kind === "table" && lines[start+1]?.match(/^\s*\|\s*:?-{2,}/) ? lines[start]!.split("|") : [], citedIds: inline.length ? inline : sources };
      }
    }
    start = end;
  }
}

const WRITTEN_DATE = /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*|\s+)\d{4}\b/gi;

function* recordCounts(text: string) {
  // Mask money and dates without shifting the positions used to check attribution.
  const mask = (s: string) => " ".repeat(s.length);
  const masked = text.replace(CURRENCY_PATTERN, mask).replace(WORD_AMOUNT, mask).replace(PERCENT_PATTERN, mask).replace(WRITTEN_DATE, mask);
  for (const match of masked.matchAll(COUNT_PATTERN)) {
    const value = countValue(match[1]!);
    // "The Dec 21 review" has a day, whereas "December 21 reviews"
    // still asserts a count. Do not hide invalid dates or plural nouns.
    if (/^\d{1,2}$/.test(match[1]!) && /^(?:(?:annual|portfolio|quarterly) )?(?:review|meeting|appointment)\b/i.test(match[2]!)) {
      const before = text.slice(0, match.index);
      const month = MONTH_END.exec(before);
      if (month && value && value <= DAYS_IN_MONTH[month[1]!.slice(0, 3).toLowerCase()]! &&
          (value > 1 || /\b(?:the|on|upcoming|scheduled|for)\s+$/i.test(before.slice(0, month.index)))) continue;
    }
    if (/^(?:days?|weeks?|months?|years?|quarters?)\b/i.test(match[2]!) ||
        (/^(?:19|20)\d{2}$/.test(match[1]!) && /^(?:portfolio|annual|quarterly)\s+review\b/i.test(match[2]!))) continue;
    // A conditional membership question does not assert a cardinality.
    // Keep explicit counts, including "one of your households has ..." and
    // non-conditional membership assertions like "X is one of Sarah's clients."
    const before = masked.slice(0, match.index);
    const clause = before.split(/[;:]|\s+[\u2014\u2013-]\s+/).at(-1)!;
    // In an offer to draft something, "one" is the object and "for
    // your review" describes its purpose. Keep "prepare one review".
    if (/^one$/i.test(match[1]!) && /^for your review$/i.test(match[2]!) &&
        /\b(?:prepare|draft|write|create|put together)\s+$/i.test(clause) &&
        /^(?:[.!?,;:]|if\b|when\b|$)/i.test(masked.slice(match.index+match[0].length+match[2]!.length).trimStart())) continue;
    if (/^one$/i.test(match[1]!) &&
        /^of (?:(?:your|our|my|his|her|their|the|[A-Za-z][A-Za-z'-]*'s?)\s+)?(?:households|clients)$/i.test(match[2]!) &&
        /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:(?:even\s+)?if|whether|in\s+case)\b[^,;!?]*\b(?:is|are|was|were|(?:might|may|could|would|should)\s+be|happens?\s+to\s+be)\s+(?:(?:actually|currently|indeed|really|still|already)\s+)?$/i.test(clause) &&
        !/\bthere\s+(?:is|are|was|were)\s+(?:(?:actually|currently|indeed|really|still|already)\s+)?$/i.test(clause)) continue;
    const counted = countedNoun(match[2]!);
    if (/^(?:19|20)\d{2}$/.test(match[1]!) && MONTH_END.test(before) &&
        counted && /^(?:event|review)$/.test(counted.noun) &&
        /^(?:meeting|appointment|review)$/i.test(match[2]!.split(/\s+/)[counted.words-1]!)) continue;
    // "one household at a time" describes sequential workflow, not a record count.
    if (counted && counted.words === 1 && /^(?:one|1)$/i.test(match[1]!)) {
      const headWord = match[2]!.split(/\s+/)[0]!;
      const afterHead = masked.slice(match.index + match[0].length + headWord.length);
      if (!/s$/i.test(headWord) && /^\s+at\s+a\s+time(?=$|[\s,.;:!?\u2014\u2013)-])/i.test(afterHead) &&
          !/\b(?:there\s+(?:is|was)|has|have|had|holds?|manages?|contains?|found|returned|matched)\s*$/i.test(before)) continue;
    }
    if (counted?.noun === "movement" && !/^external cash movements?$/i.test(match[2]!)) continue;
    if (counted && /\b(?:households?,?\s+not|more than)\s*$/i.test(masked.slice(0,match.index)) &&
        /^(?:one|1)$/i.test(match[1]!) && counted.noun === "household") continue;
    if (value === null || !counted || (!Number.isInteger(value) && counted.noun !== "share")) continue;
    if (/^(?:19|20)\d\d$/.test(match[1]!) && (/^(?:in|for|during|year|FY)\s*$/i.test(masked.slice(0,match.index).trim().split(/\s+/).at(-1) ?? "") ||
      /^(?:contributions?|withdrawals?|dividends?|reviews?|payments?|deposits?)\b/i.test(match[2]!))) continue;
    const figure = [match[1], ...match[2]!.split(/\s+/).slice(0, counted.words)].join(" ");
    yield { figure, value, noun: counted.noun, index: match.index };
  }
}

// A quoted list describes the query, even when "and" separates its terms.
// Only exempt the term containing this token, never a result after the list.
function quotedSearchInput(sentence:string, token:Token, question:string):boolean {
  if (token.kind!=="amount" || token.conflict) return false;
  // Rejecting unrelated search hits can restate the advisor's exact
  // search term. Never extend this to proceeds reported as a result.
  const before=sentence.slice(0,token.index), after=sentence.slice(token.index+token.figure.length);
  const noMatches = /^I found no matching (?:notes|emails|notes or emails) (?:in your book )?for /i.exec(before);
  const searchSubject = noMatches && before.slice(noMatches[0].length).replace(/\bthe $/i,"");
  if (searchSubject != null && /^(?:an? [\p{L}' -]{1,60} or )?$/iu.test(searchSubject) &&
      /^ proceeds(?: mentioned)?[.!]?$/i.test(after) && /\bsearch\b/i.test(question) &&
      subjectPattern(searchSubject+token.figure+" proceeds").test(question)) return true;
  if (/^(?:the |these )?(?:hits|results|notes|emails)(?: returned)?(?: \([^()$%]*\))? (?:are|were) unrelated to (?:an? [\p{L}' -]{1,60} or )?$/iu.test(before) &&
      /^ proceeds(?:[.!]?| [—–-] (?:they['’]re|they are|these are) [^$%]*\bunrelated[.!]?)$/i.test(after) &&
      !/\b(?:posted|paid|credited|confirmed|verified|received|deposited|transferred|wired|sold|found)\b/i.test(after) &&
      /\b(?:search|look for|find)\b/i.test(question) && subjectPattern(token.figure+" proceeds").test(question)) return true;
  const start = /\bsearch (?:on|using|with) (?:the )?(?:search )?(?:terms?|phrases?|keywords?):?\s+/i.exec(sentence);
  if (!start) return false;
  const item = /"[^"“”\n]+"|“[^"“”\n]+”/y;
  const separator = /\s*(?:,\s*(?:and |or )?|(?:and|or)\s+)/iy;
  let pos = start.index + start[0].length;
  let matched = false;
  while (true) {
    item.lastIndex = pos;
    const term = item.exec(sentence);
    if (!term) return false;
    if (pos < token.index && token.index + token.figure.length < item.lastIndex)
      matched = question.toLowerCase().includes(term[0].slice(1,-1).toLowerCase());
    pos = item.lastIndex;
    separator.lastIndex = pos;
    if (!separator.test(sentence)) break;
    pos = separator.lastIndex;
  }
  const tail = sentence.slice(pos).replace(/^ across (?:meeting )?(?:notes|emails)(?: and (?:notes|emails))?/i,"");
  return matched && /^(?:\s+(?:[—–-]\s*it\s+)?(?:found|returned) no (?:matching )?(?:records?|results?|match(?:es)?))?[.!]?$/i.test(tail);
}

function refersToUserInput(sentence: string, index: number, length: number): boolean {
  // A search term or an attributed input is not a claim that the records contain it.
  // Limit the reference to this clause so a new assertion needs its own evidence.
  const after = sentence.slice(index + length);
  // In an offer to search, "profile and activity" names the places to
  // check. Keep the usual clause boundary for actual findings.
  const before = sentence.slice(0,index);
  if (/^ figure you (?:mentioned|cited|referenced|provided)(?:[.!]|,|$)/i.test(after) &&
      (/^Compared (?:to|with) the $/i.test(before) ||
       /,\s*which is \d+(?:\.\d+)? (?:pp|percentage points?) (?:above|below) the $/i.test(before))) return true;
  if (/^\s+(?:transaction|deposit)[.?!]?\s*$/i.test(after) &&
      /\b(?:I|we) (?:can|could) (?:search\b[^;.!?$]{0,60}\bor )?check (?:(?:that |the )?household['’]s|their) profile and (?:activity|transaction history) (?:directly )?for (?:an? (?:[\w-]+ ){0,3}(?:property sale|sale|transfer) or )?an?\s*$/i.test(before))
    return true;
  if (/^\s*,?\s*(?:as\s+)?(?:you\s+(?:mentioned|specified|provided|entered|reported)|from your (?:question|message))\b/i.test(after)) return true;
  const clause = before.replace(/\b(notes?|emails?) and (notes?|emails?)\b/ig,"$1 or $2").split(/[;!?-]|\b(?:but|however|whereas|yet)\b|\band\s+(?!(?:CAD|USD)\b)(?=[A-Za-z])|(?:,|\b(?:and|so))\s+(?=(?:I|we|it|the|your|they)\b)/i).at(-1)!;
  const reference = /\b(?:search(?:ed|ing)?|look(?:ed|ing)?\s+for|check(?:ed|ing)?)\b[^;!?]*?\bfor\b|\b(?:no\s+(?:(?:notes?|emails?)(?: or (?:notes?|emails?))?(?: in (?:your|my|the) book)?\s+)?(?:mention|match(?:es)?|record|evidence)|none\b[^;!?]*?\b(?:mention|reference|contain)|you\s+(?:mentioned|asked|said|provided|specified|entered|gave|reported)|your\s+(?:stated|specified|supplied|quoted)|according\s+to\s+you)\b/ig;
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
  // "Comparing [a] and [b]" is one group. Any other word starts a new one.
  const groups = [...sentence.matchAll(/(?:\[[\w,; -]+\](?!\()\s*(?:(?:,|&|(?:and|to|with|against|versus|vs\.?)\b\.?)\s*(?=\[[\w,; -]+\](?!\()))?)+/gi)]
    .filter(g=>extractCitations(g[0]).length);
  if (!groups.length) return fallback;
  if (groups.length === 1) {
    const only = groups[0]!;
    const left = sentence.slice(0,only.index);
    // A meeting citation before a switch to a current balance belongs
    // to the meeting, even when the note itself contains no figures.
    if (only.index < token.index && fallback.every(id => /^(?:note|email)_/.test(id)) &&
        CURRENT_BALANCE.test(sentence.slice(only.index + only[0].length, token.index))) return [];
    if (only.index < token.index && /[$%]/.test(left) &&
        /;|\b(?:but|and|whereas)\b/i.test(sentence.slice(only.index+only[0].length,token.index))) return [];
    return fallback;
  }
  const next = groups.find(g => g.index >= token.index + token.figure.length);
  if (!next) {
    // A source preamble ending in a colon can scope the following claim.
    // Do not reuse earlier trailing citations for a new, uncited figure.
    const last = groups.at(-1)!;
    const before = sentence.slice(0, last.index);
    const after = sentence.slice(last.index + last[0].length, token.index);
    return /^\s*:/.test(after) && !/[$%]|[0-9]\s*(?:USD|CAD)\b/i.test(before)
      && /\b(?:per|according to|sources?)\b/i.test(before) ? fallback : [];
  }
  const between = sentence.slice(token.index + token.figure.length, next.index);
  if (/;|\b(?:but|whereas)\b/i.test(between)) return [];
  // The trailing statement can group its net, both flow components and
  // dividends under one review. Never cross a citation inside the split.
  if (token.kind==="amount" && /\btrailing 12[- ]month net (?:cash )?flows? of $/i.test(sentence.slice(0,token.index)) &&
      /^\s*\(contributions #, withdrawals #\) and dividends of #(?: across \w+ dividend payments)?\s*$/i.test(between.replace(CURRENCY_PATTERN,"#")) &&
      /^\[computed_review_\w+\]\s*$/.test(next[0])) return extractCitations(next[0]);
  // "Net $9 (in $12, out -$3) [id]" cites the whole phrase. The parenthesis is
  // closed and holds no citation of its own, so nothing else can own the source.
  if (/^[^()[\]$%]*\([^()[\]]*\)\s*$/.test(between)) return extractCitations(next[0]);
  if (/\([^)]*\$/.test(between) &&
      !/^\s*(?:of\s+(?:the\s+|this\s+)?(?:(?:total|active)\s+)?(?:portfolio|aum)\s*)?\([^()$[\]]*\$[^()$[\]]*\)\s*$/i.test(between)) {
    const prior=groups.filter(g=>g.index<token.index).at(-1);
    return prior && /^\s*[\u2013\u2014-]\s*$/.test(sentence.slice(prior.index+prior[0].length,token.index))
      ? extractCitations(prior[0]) : [];
  }
  if (/\band\b/i.test(between) && /[$%]/.test(between)) return extractCitations(next[0]);
  return extractCitations(next[0]);
}

function matchesValue(token: Token, source: number): boolean {
  if (token.unit === "share") return Math.abs(token.value - source) <= 4 * Number.EPSILON * Math.max(1, Math.abs(source));
  if (token.kind === "count" || token.kind === "score" || token.value === 0) return token.value === source;
  if (Math.sign(token.value) !== Math.sign(source)) return false;
  const digits = token.figure.match(/\.(\d+)/)?.[1]?.length;
  const precision = token.kind === "amount" && token.scale === 1 && digits ? Math.max(2, digits) : digits ?? 0;
  const distance = Math.abs(source - token.value);
  const tolerance = 0.5 * (token.scale ?? 1) * 10 ** -precision;
  const roundingError = Number.EPSILON * Math.max(Math.abs(source),Math.abs(token.value));
  // At the midpoint only the neighbour farther from zero is correct.
  if (Math.abs(distance - tolerance) <= roundingError) return Math.abs(token.value) > Math.abs(source);
  return distance === 0 || distance < tolerance;
}

// An explicitly ranked gap is a magnitude. Keep ordinary drift signed,
// and require the ranking and any stated directions to hold in one review.
function largestDrift(token:Token, left:string, sentence:string, local:Operand[]) {
  if (token.kind!=="percentage_point") return;
  const gap = /\b(equity|fixed[ -]income|cash) drift (?:is )?the largest gap (?:at|of) (nearly )?$/i.exec(left);
  if (!gap) return;
  const key = (label:string) => "allocation.drift_pct."+label.toLowerCase().replace(/[ -]/,"_");
  const directions = [...sentence.matchAll(/\b(underweight|overweight) (?:both )?(equity|fixed[ -]income|cash)(?: and (equity|fixed[ -]income|cash))?\b/gi)];
  return ({id,fact}:Operand) => {
    if (!id.startsWith("computed_review_") || fact.field!==key(gap[1]!) || !/^\d/.test(token.figure)) return false;
    const magnitude = Math.abs(fact.value);
    if (!matchesValue(token,magnitude) || (gap[2] && magnitude>=token.value)) return false;
    const drifts = local.filter(d=>d.id===id && d.fact.field.startsWith("allocation.drift_pct.") &&
      !d.fact.incomplete && d.fact.method==="difference").map(d=>d.fact);
    if (drifts.length!==3 || !["equity","fixed income","cash"].every(a=>drifts.some(d=>d.field===key(a))) ||
        drifts.some(d=>d!==fact && Math.abs(d.value)>=magnitude)) return false;
    return directions.every(([,direction,a,b])=>[a,b].every(label=>!label ||
      drifts.some(d=>d.field===key(label) && Math.sign(d.value)===(/^under/i.test(direction!) ? -1 : 1))));
  };
}

// Preserve the qualifier immediately before a comma, even after a previous
// amount. Dates have already been normalized so a written year stays attached.
function qualifiedPrefix(before: string, last: string) {
  const prefix = before.slice(0,before.length-last.length);
  if (!prefix.trimEnd().endsWith(",")) return last;
  if (!/[$%|;]/.test(prefix)) return before;
  const clause = prefix.slice(0,prefix.lastIndexOf(","))
    .split(/[;|]|\b(?:and|but|versus|whereas)\b/i).at(-1)!;
  const parts = clause.split(/,(?!\d{3}\b)/);
  const start = parts.reduce((n,part,i) => /[$%]/.test(part) ? i+1 : n,0);
  return start < parts.length ? parts.slice(start).join(",") + "," + last : last;
}

// "Market value $150 with cash balance $40" gives one record two measures. Each
// label names the figure it touches. Reading the neighbour's label instead both
// rejects a correct cash balance and accepts a market value stated as cash.
const ASSET_LABEL = "equity|equities|fixed[ -]income|cash";
const assetKey = (label:string) => label.toLowerCase().replace(/^equities$/, "equity").replace(/[ -]/,"_");
const AMOUNT_LABEL = "cost basis|(?:market|holding|account|portfolio) value|aum|assets under management|worth|cash balances?|" + ASSET_LABEL +
  "|gains?|loss(?:es)?|dividends?|fees?|contributions?|withdrawals?|(?:cash )?(?:in|out)?flows?";
const ROUGHLY = "\\s*(?:about|approximately|around|nearly|roughly|~)?\\s*";
const labelled = (labels: string) => {
  const name = "\\b(?:(?:an?|the|its|their|total|current|overall|combined|account|portfolio|household|unrealized|net|external|actual|target|policy)\\s+){0,4}" +
    "(?:" + labels + ")(?:\\s+(?:weight|allocation|target|policy))?";
  return {
    before: new RegExp(name + "\\s*(?:of|is|was|at|totall?ing|[:=\u2013\u2014-])?" + ROUGHLY + "$", "i"),
    after: new RegExp("^\\s*\\(?(?:of (?:it|that|this|which)\\s+)?(?:(?:is|are|was|were)\\s+)?(?:(?:held|kept|sitting)\\s+)?(?:(?:in|of|as)\\s+)?" + name + "\\b", "i"),
  };
};
const OWN_LABEL = { amount: labelled(AMOUNT_LABEL), percentage: labelled(ASSET_LABEL), percentage_point: labelled(ASSET_LABEL) };
// Cash is part of a market value. "Including fees" would alter what is measured.
const JOINER = new RegExp("(?:[(\u2013\u2014]|\\s-|\\b(?:with|on|over|within|alongside|while|of which)\\b)" + ROUGHLY + "$", "i");
const INCLUDING = new RegExp("\\binclud(?:es|ing)\\b" + ROUGHLY + "$", "i");
const listed = (joint: string, label: string) => JOINER.test(joint) || INCLUDING.test(joint) && /\bcash\b/i.test(label);
const words = (text: string) => text.replace(CITATION_PATTERN, "").replace(/\s+/g, " ");

/** The words around a figure, without a label that touches the figure beside it.
 * Only a plain list settles which label is whose ("with", not "after" or
 * "excluding"). Otherwise the caller requires both readings to agree. */
function ownMeasure(kind: Token["kind"], left: string, right: string) {
  if (kind === "count" || kind === "score") return;
  const label = OWN_LABEL[kind];
  // Only the text up to the neighbouring figure matters.
  const before = words(left).slice(-240), after = words(right).slice(0, 240);
  // A label straight after a figure is that figure's own: "$40 cash - $150 market value".
  const attached = (gap: string) => {
    const match = label.before.exec(gap);
    return match && gap.slice(0, match.index).trim() ? match : null;
  };
  const prior = [...financialFigures(before)].reduce((end, t) => Math.max(end, t.index + t.figure.length), 0);
  const next = [...financialFigures(after)].reduce((start, t) => Math.min(start, t.index), Infinity);
  const own = { left, right, plain: true };
  const theirs = next < Infinity ? attached(after.slice(0, next)) : null;
  if (theirs) {
    own.right = after.slice(0, theirs.index);
    own.plain = listed(own.right, theirs[0]);
  }
  const between = before.slice(prior);
  const prefix = prior ? attached(between) : null;
  const mine = prefix ?? (prior ? label.after.exec(theirs ? own.right : after) : null);
  if (mine) {
    own.left = prefix?.[0] ?? "";
    own.plain &&= listed(between.slice(0, prefix?.index), mine[0]);
  }
  return mine || theirs ? own : undefined;
}

// Only carry a metric over a coordinated comparison. A new label overrides
// the old one, and dates and citations never travel with a metric.
const FLOW_LABEL = /\b(?:net (?:cash )?(?:(?:in|out)?flows?|invested|investment)|contributions?|withdrawals?|dividends?|fees?|cash balances?|market value|worth|aum|ytd returns?)\b/gi;
function inheritedMeasure(sentence: string, token: Token, left: string, right: string) {
  if (token.kind === "count" || (left + " " + right).match(FLOW_LABEL)) return "";
  if (token.kind === "percentage_point" && /\b(?:equity|fixed[ -]income|cash) (?:allocation )?(?:drift|drifting)\s*$/i.test(left)) return "";
  // A trade after a list of deposits has its own direction and measure.
  if (token.kind === "amount" && /^\s*(?:[\w.-]+ )?(?:buy|purchase|sale|sell)\b/i.test(right)) return "";
  if (token.kind !== "score" && (OWN_LABEL[token.kind].before.test(words(left)) || OWN_LABEL[token.kind].after.test(words(right)))) return "";
  const prefix = sentence.slice(0, token.index).split(/[|;]/).at(-1)!;
  const previous = [...financialFigures(prefix)].filter(t => t.kind === token.kind).at(-1);
  if (!previous || !/\b(?:and|but|versus|vs|against|compared (?:to|with)|outperforming|underperforming|beating|trailing)\b/i.test(prefix.slice(previous.index))) return "";
  return prefix.slice(0, previous.index).match(FLOW_LABEL)?.at(-1) ?? "";
}

const CURRENT_BALANCE = /\b(?:though|whereas)\s+(?:the\s+)?current cash balance\s*(?:\(\s*)?$/i;

const WEIGHT_LABEL = "(?:(?:significantly|slightly|modestly) )?(under|over)[ -]?weight (equity|fixed[ -]income|cash)";
const WEIGHT_PAIR = new RegExp("^(?:(?:its|their|the) current allocation|(?:against (?:that|the|its|their) target, )?the (?:household|portfolio)) " +
  "is (?:running |currently )?" + WEIGHT_LABEL + " and " + WEIGHT_LABEL + ":\\s+", "i");
const TARGET_GAP = /^(equity|fixed[ -]income|cash) is [+\u2212-]?\d+(?:\.\d+)?\s*(?:pp|percentage points?) (above|below) (?:the )?target$/i;

// A target in an introductory clause does not label the actual weight
// after the colon. Keep the stated direction for the signed drift check.
function allocationSummary(sentence:string, facts:Fact[], client?:string, profile?:string) {
  const namedTarget=/\b(?:their|its|the|her|his) ([\w-]+) target \((?=\d+(?:\.\d+)?% )/i.exec(sentence);
  if (namedTarget && namedTarget[1]!.toLowerCase()!==profile) return;
  // A trailing risk label qualifies the whole target list. Validate the
  // profile before excluding the label from the last asset's name.
  const risk = / against (?:an?|the) ([\w-]+) risk profile(?= \[computed_review_\w+\])/i.exec(sentence);
  if (risk && /\btarget allocation\b/i.test(sentence.slice(0,risk.index))) {
    if (risk[1]!.toLowerCase()!==profile) return;
    sentence=sentence.replace(risk[0]," ".repeat(risk[0].length));
  }
  // An explicit trust-wide policy is a household qualifier, not the
  // account type of the first asset in a list of portfolio weights.
  const trust = /^Against the trust['’]s ([\w-]+) target, (?=the portfolio is (?:under|over)weight\b)/i.exec(sentence)
    ?? /^The trust['’]s actual allocation (?:sits|is) (?:well )?off its ([\w-]+) target:\s+(?=(?:equity|fixed[ -]income|cash)\b)/i.exec(sentence);
  if (trust) {
    if (!client || !/\btrust$/i.test(client) || trust[1]!.toLowerCase()!==profile) return;
    return " ".repeat(trust[0].length)+sentence.slice(trust[0].length);
  }
  const policy = /^(?:(.+?)['’]s |(?:the|its|their) )?(?:([\w-]+) )?target(?: allocation| mix)? calls for\b/i.exec(sentence);
  if (policy) {
    const normalize=(name:string)=>name.replace(/^the /i,"").replace(/’/g,"'").toLowerCase();
    if ((policy[1] && (!client || normalize(policy[1])!==normalize(client))) ||
        (policy[2] && policy[2].toLowerCase()!==profile)) return;
  }
  const supportsTilt = (asset:string, direction:string) => {
    const sign = /^(below|under|light)$/i.test(direction) ? -1 : 1;
    return facts.some(f=>f.field==="allocation.drift_pct."+assetKey(asset) &&
      f.method==="difference" && !f.incomplete && Math.sign(f.value)===sign);
  };
  // The heading describes the comparison, not the first weight. Validate
  // any stated tilt and risk profile before masking just the heading.
  const heading = /^(?:Allocation drift|Actual) (?:vs\.?|versus) target(?: weights)? \(% of total AUM\): /i.exec(sentence);
  const tilt = /\bcurrent allocation (?:sits|is|stands) (?:tilted )?(?:well )?(below|above) (?:the|their|its) (?:([\w-]+) )?target: /i.exec(sentence);
  const prefix = heading ?? tilt;
  if (prefix) {
    const start = prefix.index + prefix[0].length;
    const asset = /^(equity|fixed[ -]income|cash) (?:(?:is|sits|stands) (?:at )?)?\d+(?:\.\d+)?% (?:actual )?(?:vs\.?|versus|against) (?:an? )?\d+(?:\.\d+)?% target\b/i.exec(sentence.slice(start));
    if (asset) {
      if (tilt && ((tilt[2] && tilt[2].toLowerCase()!==profile) || !supportsTilt(asset[1]!,tilt[1]!))) return;
      return sentence.slice(0,prefix.index)+" ".repeat(prefix[0].length)+sentence.slice(start);
    }
  }
  // A pair of qualitative tilts before a colon can name a different asset
  // than the first numeric gap. Preserve offsets and bind each gap locally.
  const against = /^Against (?:its|their|the) ([\w-]+) target, the portfolio is (?:running )?(light|heavy) on (equity|fixed[ -]income|cash) and (light|heavy) on (equity|fixed[ -]income|cash):\s+(?=(?:equity|fixed[ -]income|cash) is (?:under|over) target by )/i.exec(sentence);
  if (against && against[1]!.toLowerCase()!==profile) return;
  const tilts = against ?? WEIGHT_PAIR.exec(sentence);
  if (tilts) {
    const [firstDirection,firstAsset,secondDirection,secondAsset]=tilts.slice(-4);
    if (assetKey(firstAsset!)===assetKey(secondAsset!) ||
        !supportsTilt(firstAsset!,firstDirection!) || !supportsTilt(secondAsset!,secondDirection!)) return;
    const body = sentence.slice(tilts[0].length);
    // A bare list of current gaps has no other dates, account restrictions
    // or negations. Check the whole clause before discarding its preamble.
    const weights = /^(?:equity|fixed[ -]income|cash) is \d+(?:\.\d+)?% (?:actual )?(?:vs\.?|versus|against) /i;
    if (!against && !weights.test(body)) {
      const gaps = body.replace(CITATION_PATTERN,"").replace(/\.$/,"").split(/[,;]\s*(?:and |while )?| and /i);
      const seen = new Set<string>();
      for (const gap of gaps) {
        const match = TARGET_GAP.exec(gap.trim());
        if (!match || seen.has(assetKey(match[1]!)) || !supportsTilt(match[1]!,match[2]!)) return;
        seen.add(assetKey(match[1]!));
      }
    }
    return " ".repeat(tilts[0].length)+body;
  }
  // A qualitative summary may end with the *opposite* direction for
  // the other two assets. Check all three before isolating the signed gaps.
  const overview = /^(?:their |the )?(?:actual )?(equity|fixed[ -]income|cash) allocation (?:sits|is|stands) (?:well )?(below|above) (?:the |their )?(?:([\w-]+) )?target, with (equity|fixed[ -]income|cash) and (equity|fixed[ -]income|cash) both (under|over)weight relative to target [—–-] (?=(?:equity|fixed[ -]income|cash) is [+\u2212-]?\d)/i.exec(sentence);
  if (overview) {
    const assets = [overview[1]!,overview[4]!,overview[5]!].map(assetKey);
    if (new Set(assets).size!==3 || (overview[3] && overview[3].toLowerCase()!==profile) ||
        !assets.every((asset,i)=>supportsTilt(asset,i===0 ? overview[2]! : overview[6]!))) return;
    return " ".repeat(overview[0].length)+sentence.slice(overview[0].length);
  }
  const stated = /\btarget:\s+(equity|fixed[ -]income|cash) (?:sits|stands|is) at\s+(?=\d)/i.exec(sentence);
  if (!stated) return sentence;
  const intro = sentence.slice(0,stated.index).trim();
  const lead = /^(?:(.+?['’]s?) )?(?:the )?(?:actual )?allocation is (?:(?:significantly|slightly|well|modestly) )?(under|over)[ -]?weight(?:ed)? (equity|fixed[ -]income|cash) (?:vs\.?|versus|against)(?: (?:their|the|its))?(?: ([\w-]+))?$/i.exec(intro);
  if (!lead || lead[3]!.toLowerCase()!==stated[1]!.toLowerCase() ||
      (lead[4] && lead[4].toLowerCase()!==profile)) return;
  if (lead[1]) {
    const owner = lead[1].toLowerCase().replace(/^the /,"").replace(/’/g,"'");
    const name = client?.toLowerCase().replace(/’/g,"'");
    if (!name || (owner!==name+"'s" && owner!==name.split(" ").at(-1)+"s'")) return;
  }
  const offset = stated.index+stated[0].length;
  const pair = sentence.slice(offset);
  if (!/^\d+(?:\.\d+)?%\s+(?:vs\.?|versus|against)\s+(?:(?:an?|the) )?\d+(?:\.\d+)?%\s+target\b/i.test(pair)) return;
  return (lead[3]+" is "+lead[2]+"weight at ").padStart(offset) + pair;
}

function completeCustodians(list:string, count:string, held?:Set<string>) {
  const names=list.toLowerCase().split(/\s*,\s*(?:(?:and|&)\s+)?|\s+(?:&|and)\s+/);
  return !!held && held.size===countValue(count) && names.length===held.size &&
    new Set(names).size===held.size && names.every(name=>held.has(name));
}

// An exhaustive list describes the whole review. Mask just the names so
// the nearest one cannot become the owner of a neighbouring household total.
// Preserve offsets for the tokenizer, citation audit and original answer.
function reviewSentence(sentence:string, ids:string[], evidence:Evidence) {
  const activeIds = ids.filter(id => evidence.has(id));
  if (activeIds.length !== 1) return sentence;
  const primaryId = activeIds[0]!;
  const source = evidence.get(primaryId);
  if (ids.length > 1) {
    const review = source && reviewContext.get(source);
    if (!review?.household || !primaryId.startsWith("computed_review_") ||
        !ids.every(id => id === primaryId || id === review.household)) return sentence;
  }
  const record = source && recordDetails.get(source);
  // A lookup reports a current account count next to a historical review
  // date. Check the entire row before separating the date from the count.
  const listing = /^(?:[-*+] )?(.+?) [—–-] last review (\d{4}-\d\d-\d\d), ([\w -]+) active accounts? (?:at|across) ([^[$%\]]+?) \[(hh_[\w-]+)\]\.?$/i.exec(sentence);
  if (listing) {
    const client = record?.lookup;
    const held = new Set(client?.custodians.map(name=>name.toLowerCase()));
    if (!client || listing[5]!==primaryId || client.name?.toLowerCase()!==listing[1]!.toLowerCase() ||
        client.last_review_date!==listing[2] || client.account_count!==countValue(listing[3]!) ||
        !completeCustodians(listing[4]!,String(held.size),held)) return;
    return sentence.replace(listing[2]!," ".repeat(listing[2]!.length));
  }
  // A possessive in a street or town name is not a client. Mask the
  // literal address from this profile only, never an arbitrary prefix.
  const address = record?.address;
  if (address && primaryId.startsWith("hh_") && !/[$%[\]]/.test(address)) {
    sentence = sentence.replace(/(\baddress(?: on file)?:\s+)(.+?)(?=\s+[—–-]\s+risk profile\b)/i,
      (all:string, label:string, value:string)=>value===address ? label+" ".repeat(value.length) : all);
  }
  // Scheduled reviews qualify the profile, not the valuation. Only mask
  // the two dates if this exact household establishes both of them.
  if (record?.reviewDates && primaryId.startsWith("hh_")) {
    const dates = record.reviewDates;
    const schedule = /\blast review (\d{4}-\d\d-\d\d), next review (?:scheduled )?(\d{4}-\d\d-\d\d)(?=,\s+(?:(?:total |current )?aum|target allocation)\b)/i.exec(sentence);
    if (schedule) {
      if (schedule[1]!==dates.last || schedule[2]!==dates.next) return;
      sentence = sentence.replace(schedule[0]," ".repeat(schedule[0].length));
    }
  }
  // A parenthesized pair qualifies the household, not an individual
  // institution. Preserve offsets and leave all other qualifiers visible.
  if (primaryId.startsWith("hh_")) {
    const pair = /\bdual[ -]custodian\s+\(([^()$%[\]]+)\)(?=,\s+total aum\b)/i.exec(sentence);
    if (pair) {
      const names = pair[1]!.toLowerCase().split(/\s+(?:&|and)\s+|\s*,\s*/);
      if (record?.profileCustodians?.size!==2 || names.length!==2 || names[0]===names[1] ||
          !names.every(name=>record.profileCustodians!.has(name))) return;
      sentence = sentence.replace(pair[0]," ".repeat(pair[0].length));
    }
    // Naming every custodian in the profile describes the whole household. A
    // partial list, or a figure given for each custodian, keeps its own scope.
    const held = record?.profileCustodians;
    const span = /\bspans (\w+) custodians [—–-] ([^$%[\]]+?) [—–-] with \w+ active accounts \[(hh_[\w-]+)\]\.?$/i.exec(sentence);
    if (span) {
      const subject = sentence.slice(0,span.index);
      const scope = source && factsBySource.get(source)?.scope;
      const owner = scope && explicitOwner(subject,[scope]);
      if (span[3]!==primaryId || !completeCustodians(span[2]!,span[1]!,held) ||
          !/^(?:the |this |[\p{L}'’ &-]+['’]s? )?household $/iu.test(subject) ||
          (owner!==undefined && owner!==scope?.client)) return;
      sentence=sentence.replace(span[0],span[0].replace(span[2]!," ".repeat(span[2]!.length)));
    }
    if (held && held.size > 1 && !/\b(?:each|apiece|respectively|every|either|per)\b/i.test(sentence)) {
      sentence = sentence.replace(/(\()([^()$%[\]]+)(?=\))|(\b(?:across|at)\s+)([^()$%[\];:]+?)(?=\s+(?:is|was|totals?|of|with|at)\b|\s*[,.([]|\s+\$)/gi,
        (whole:string, open?:string, listed?:string, across?:string, spread?:string) => {
          const list = (listed ?? spread)!;
          const names = list.toLowerCase().trim().split(/\s*,\s*(?:(?:and|&)\s+)?|\s+(?:&|and)\s+/);
          return names.length===held.size && new Set(names).size===names.length && names.every(name=>held.has(name))
            ? (open ?? across) + " ".repeat(list.length) : whole;
        });
    }
  }
  const review = source && reviewContext.get(source);
  if (!review || !source) return sentence;
  const summary = allocationSummary(sentence,sourceFacts(source),factsBySource.get(source)?.scope.client,review.riskProfile);
  if (summary===undefined) return;
  sentence = summary;
  if (review.lastReview && review.nextReview) {
    const schedule = /\blast review (\d{4}-\d\d-\d\d), next review (?:scheduled )?(\d{4}-\d\d-\d\d)(?=,\s+(?:(?:total |current |active )?aum|target allocation)\b)/i.exec(sentence);
    if (schedule) {
      if (schedule[1]!==review.lastReview || schedule[2]!==review.nextReview) return;
      sentence = sentence.replace(schedule[0]," ".repeat(schedule[0].length));
    }
  }
  // In a count followed by individually cited accounts, validate the entire
  // list against this review before excluding it from the count's scope.
  const breakdown = /\bactive accounts \[(computed_review_[\w]+)\]:\s+(.+?)\.?$/i.exec(sentence);
  if (breakdown && breakdown[1]===primaryId && /\[acct_/.test(breakdown[2]!)) {
    const seen = new Set<string>();
    for (const item of breakdown[2]!.split(/,\s+(?:and )?|\s+and\s+/i)) {
      const pair = /^(?:an? )?([\w-]+)(?: account)? at ([^$%[\]]+) \[(acct_[\w-]+)\]$/i.exec(item);
      if (!pair) return;
      const id = pair[3]!, account = review.accounts?.get(id);
      if (!account || seen.has(id) || account.type!==pair[1]!.toLowerCase() ||
          account.custodian!==pair[2]!.toLowerCase()) return;
      seen.add(id);
    }
    if (seen.size!==review.cents.size) return;
    sentence = sentence.replace(breakdown[2]!," ".repeat(breakdown[2]!.length));
  }
  let valid = true;
  const splitNames = (list:string) => list.toLowerCase().split(/\s*,\s*(?:and\s+)?|\s+and\s+/).map(s=>s.trim());
  const confirmed = review.custodians;
  const completeList = (names:string[]) => confirmed && names.length===confirmed.size &&
    new Set(names).size===names.length && names.every(name=>confirmed.has(name));
  const result = sentence.replace(/\bactive accounts at (\w+) custodians [—–-] ([^()$%[\];|]+?) [—–-] with total AUM\b/gi,
    (whole:string,count:string,list:string) => {
      if (!completeCustodians(list,count,confirmed)) valid=false;
      return whole.replace(list," ".repeat(list.length));
    }).replace(/\bcustodians\b\**\s+\(([^()$%[\]]+)\)/gi, (whole:string, list:string) => {
    const names = splitNames(list);
    if (/\bacct_/i.test(list)) {
      const accounts = review.accounts;
      const seen = new Set<string>();
      for (const pair of list.split(/\s*,\s*|\s+and\s+/i)) {
        const match = /^(.+?)\s+(acct_[\w-]+)$/.exec(pair.trim());
        if (!match || accounts?.get(match[2]!)?.custodian!==match[1]!.toLowerCase() || seen.has(match[2]!)) valid=false;
        else seen.add(match[2]!);
      }
      if (seen.size!==review.cents.size) valid=false;
      return whole.replace(list," ".repeat(list.length));
    }
    if (names.length<2) return whole;
    if (!completeList(names)) valid=false;
    return whole.replace(list," ".repeat(list.length));
  }).replace(/\bactive accounts at ([^()$%[\];|]+?)\s+\((\w+) custodians\)/gi,
    (whole:string,list:string,count:string) => {
      // A household count followed by the complete custodian list must
      // not inherit the scope of the first institution in the list.
      const names = splitNames(list);
      if (countValue(count)!==names.length || !completeList(names)) valid=false;
      return whole.replace(list," ".repeat(list.length));
    }).replace(/\bacross (\w+) (custodians,|(?:active )?accounts (?:with|at))\s+([^()$%[\];|]+?)\s+\[(computed_review_\w+)\]/gi,
    (whole:string,count:string,measure:string,list:string,id:string,offset:number) => {
      // A terminal list can span all active accounts. A cited custodian
      // count can also introduce a separate household return or allocation.
      const prefix = sentence.slice(0,offset), tail = sentence.slice(offset+whole.length);
      const accounts = /\baccounts\b/i.test(measure);
      const allocation = /^,\s+with (?:equity|fixed[ -]income|cash)(?: allocation)? (?:running )?(?:above|below) (?:the )?target\s*\(/i;
      const weighted = /^,\s+with (?:a )?(?:(?:household|portfolio)[ -])?weighted YTD return(?: of| is| at)? [+\u2212-]?\d+(?:\.\d+)?%(?: \(weighted by ending (?:active )?account market values?(?:, not time-weighted)?\))?\s+\[computed_review_\w+\]\.?$/i;
      if (accounts ? !/^\.?$/.test(tail) : !allocation.test(tail) && !weighted.test(tail)) return whole;
      // "With two custodians" supplies a separate numeric claim. Leave
      // both counts visible for the ordinary count and source checks.
      const countOnly = /^(\d+|\d{1,3}(?:,\d{3})+|[a-z][a-z ‐‑-]*) custodians?$/i.exec(list);
      if (accounts && countOnly && countValue(countOnly[1]!)!==null) return whole;
      const counted = accounts && /^(\w+) custodians?,\s+/i.exec(list);
      const institutions = counted ? list.slice(counted[0].length) : list;
      const names = splitNames(institutions);
      if (counted && countValue(counted[1]!)!==names.length) valid=false;
      if (accounts && !counted && names.length===1) {
        // Preserve a single institution's own count. An unknown name must
        // not fall through to the household just because it has no facts.
        if (!confirmed?.has(names[0]!)) valid=false;
        return whole;
      }
      const scope = source && factsBySource.get(source)?.scope;
      const owner = scope && explicitOwner(prefix,[scope]);
      const total = source && sourceFacts(source).find(f=>f.field==="total_aum" && f.method==="sum");
      const subject = prefix.replace(CITATION_PATTERN," ").toLowerCase();
      if (id!==primaryId || countValue(count)!==(accounts ? review.cents.size : names.length) || !completeList(names) ||
          extractCitations(sentence).some(ref=>ref!==primaryId && ref!==review.household) ||
          !total || !matchesPeriod(total,subject) || parseAccountTypes(subject).length ||
          names.some(name=>subject.includes(name)) || /\b(?:each|apiece|respectively|every|either|per|prior|previous|projected|forecast|excluding|except|clearing|custody)\b/.test(subject) ||
          owner!==undefined && owner!==scope?.client) valid=false;
      return whole.replace(institutions," ".repeat(institutions.length));
    }).replace(/\bnext review\s+(\d{4}-\d\d-\d\d)(?=,\s+[^,]*\bvalued as of \d{4}-\d\d-\d\d)/i,
    (whole:string, date:string) => {
      if (date!==review.nextReview) valid=false;
      return " ".repeat(whole.length);
    });
  if (!valid) return;
  return wholeReview(result,review);
}

const escapeText = (s:string) => s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
const LIST_BREAK = /(?:, (?:and )?|; | and | & | \+ )/iy;

// "Two active accounts with A (RRSP) and B (Taxable)" and "across custodians A
// and B" describe the whole household. Mask the names only when the list matches
// every account or custodian in this review, once each. A partial, repeated or
// mismatched list keeps its own scope and is checked as written.
function wholeReview(sentence:string, review:{accounts?:ReadonlyMap<string,{custodian:string; type?:string}>; custodians?:Set<string>}) {
  const {accounts,custodians}=review;
  if (!custodians || /\b(?:each|apiece|respectively|every|either|per|excluding|except|without|besides)\b/i.test(sentence)) return sentence;
  const name="("+[...custodians].map(escapeText).join("|")+")";
  if (accounts) {
    const type="("+ACCOUNT_TYPE_WORD+")(?: accounts?)?(?: \\[(acct_[\\w-]+)\\])?";
    const grouped=new RegExp(name+" \\(("+type+"(?:(?:, (?:and )?| and | & | \\+ |\\/)"+type+")*)\\)","iy");
    const single=new RegExp("(?:an? |the )?("+ACCOUNT_TYPE_WORD+")(?: account)?(?: held)? (?:at|with|in) "+name+"(?: \\[(acct_[\\w-]+)\\])?","iy");
    const intro=/\b(?:\w+) (?:active )?(?:accounts?|custodians?)(?: held)?(?: (?:at|with|across))?(?:,|:| [\u2014\u2013-])? (?=\S)/gi;
    for (const lead of sentence.matchAll(intro)) {
      const start=lead.index+lead[0].length;
      const left=new Map(accounts);
      const take=(custodian:string, kind:string, id?:string) => {
        const found=[...left].find(([key,row])=>row.custodian===custodian.toLowerCase() &&
          row.type===kind.toLowerCase() && (!id || id===key));
        return !!found && left.delete(found[0]);
      };
      let pos=start, valid=true;
      while (valid) {
        grouped.lastIndex=single.lastIndex=pos;
        const group=grouped.exec(sentence), item=group ? null : single.exec(sentence);
        if (group) valid=[...group[2]!.matchAll(new RegExp(type,"gi"))].every(m=>take(group[1]!,m[1]!,m[2]));
        else valid=!!item && take(item[2]!,item[1]!,item[3]);
        if (!valid) break;
        pos=(group ? grouped : single).lastIndex;
        LIST_BREAK.lastIndex=pos;
        if (!left.size || !LIST_BREAK.test(sentence)) break;
        pos=LIST_BREAK.lastIndex;
      }
      if (valid && !left.size) sentence=sentence.slice(0,start)+" ".repeat(pos-start)+sentence.slice(pos);
    }
  }
  if (custodians.size<2) return sentence;
  return sentence.replace(new RegExp("(\\bacross (?:(?:the |her |his |their |its |both )?custodians )?)("+name+"(?:(?:, (?:and )?| and | & )"+name+")+)(?=\\s|[.,;:]|$)","gi"),
    (whole:string, lead:string, list:string) => {
      const names=list.toLowerCase().split(/, (?:and )?| and | & /);
      return names.length===custodians.size && new Set(names).size===names.length &&
        (!/\bboth /i.test(lead) || names.length===2) ? lead+" ".repeat(list.length) : whole;
    });
}

// "Total AUM is $9 [review], held across two active accounts at two custodians:
// an RRSP at A [acct_a] and a TFSA at B [acct_b]" counts the review's accounts,
// not the first account listed. The list must name every one of them correctly.
const ACCOUNT_LIST = /(\[(computed_review_\w+)\],?\s+(?:(?:held|spread|split)\s+)?(?:across|in)\s+)(\S+ (?:active )?accounts (?:at|across|spanning) \S+ custodians):\s+(.+?)\.?$/i;
function countedAccounts(sentence:string, token:Token, evidence:Evidence) {
  // A valuation date can close a cited list of account types. Bind the
  // household count to the review only if the whole breakdown reconciles.
  if (token.unit==="account" && /, spanning $/i.test(sentence.slice(0,token.index))) {
    const suffix = /^\w+ active accounts [—–-] (.+?) [—–-] all valued as of (\d{4}-\d\d-\d\d) \[(computed_review_\w+)\]\.?$/i.exec(sentence.slice(token.index));
    if (suffix) {
      const id=suffix[3]!, source=evidence.get(id);
      const review=source && reviewContext.get(source), accounts=review?.accounts;
      const total=source && sourceFacts(source).find(f=>f.field==="total_aum" && f.method==="sum");
      const prefix=sentence.slice(0,token.index);
      const spread=/\[(computed_review_\w+)\] across (\w+) custodians, ([^$%[\]]+) \[\1\], spanning $/i.exec(prefix);
      const subject=prefix.slice(0,spread?.index);
      const scope=source && factsBySource.get(source)?.scope;
      const owner=scope && explicitOwner(subject,[scope]);
      const invalid={ids:[id],sentence:undefined};
      if (!spread || spread[1]!==id || !accounts || !total || total.asOf!==suffix[2] ||
          !completeCustodians(spread[3]!,spread[2]!,review.custodians) ||
          !matchesPeriod(total,subject) || parseAccountTypes(subject).length || extractCitations(subject).length ||
          (owner!==undefined && owner!==scope?.client) ||
          /\b(?:each|apiece|per|prior|previous|projected|forecast|excluding|except)\b/i.test(subject)) return invalid;
      const seen=new Set<string>();
      for (const entry of suffix[1]!.split(/,\s+(?:and )?|\s+and\s+/i)) {
        const item=/^([\w-]+) \[(acct_[\w-]+)\]$/.exec(entry);
        if (!item || seen.has(item[2]!) || accounts.get(item[2]!)?.type!==item[1]!.toLowerCase()) return invalid;
        seen.add(item[2]!);
      }
      if (seen.size!==accounts.size) return invalid;
      return {ids:[id],sentence:prefix.replace(spread[3]!," ".repeat(spread[3]!.length))+token.figure};
    }
  }
  const list = token.kind==="count" ? ACCOUNT_LIST.exec(sentence) : null;
  if (!list) return;
  const start = list.index + list[1]!.length, end = start + list[3]!.length;
  if (token.index < start || token.index >= end) return;
  const id = list[2]!, source = evidence.get(id);
  const accounts = source && reviewContext.get(source)?.accounts;
  const seen = new Set<string>();
  const rest = list[4]!.replace(/([^[\]]+)\[(acct_[\w-]+)\]/g, (_, detail:string, account:string) => {
    const item = /^(?:[\s,;]|and\b)*(?:(?:an?|the)\s+)?([\w-]+)(?:\s+account)?\s+(?:held\s+)?(?:at|with)\s+(.+?)(?=\s+with\b|\s*[,(:]|\s*$)/i.exec(detail);
    const row = accounts?.get(account);
    if (item && !seen.has(account) && row?.type===item[1]!.toLowerCase() && row.custodian===item[2]!.toLowerCase()) seen.add(account);
    else seen.add("");
    return "";
  });
  const complete = !!accounts && !rest.trim() && !seen.has("") && seen.size===accounts.size;
  return { ids:[id], sentence:complete ? sentence.slice(0,end) + " ".repeat(sentence.length-end) : undefined };
}

// In an AUM breakdown, "+" can separate individually cited accounts
// within a custodian. Only treat it as a list separator when the review
// reconciles every named account and value. Preserve all token positions.
function groupedAccounts(sentence:string, figures:Token[], evidence:Evidence) {
  const list = /^(?:(?:\*\*)?AUM (?:across|by) custodians:(?:\*\*)? )?Total (?:household |active )?AUM (?:is |of )?\$[\d,.]+ \[(computed_review_\w+)\],? (?:spanning|across) \w+ custodians [—–-] (.+)\)\.?$/i.exec(sentence);
  if (!list) return;
  const id = list[1]!, source = evidence.get(id);
  const review = source && reviewContext.get(source);
  const { accounts, custodians, cents } = review ?? {};
  if (!accounts || !custodians || !cents || figures.length!==accounts.size+2 ||
      figures[1]?.unit!=="custodian" || figures[1].value!==custodians.size) return;
  const seen = new Set<string>(), names = new Set<string>();
  for (const group of list[2]!.split(/\)(?:,? and |, )/i)) {
    const match = /^([^()[\]$]+) \(([^()]+)$/.exec(group);
    const name = match?.[1]?.toLowerCase();
    if (!match || !name || names.has(name) || !custodians.has(name)) return;
    names.add(name);
    for (const entry of match[2]!.split(/ (?:\+|and) /i)) {
      const item = /^([\w-]+),? (\$[\d,.]+) \[(acct_[\w-]+)\]$/.exec(entry);
      if (!item) return;
      const account = item[3]!, row = accounts.get(account), amount = figures[seen.size+2];
      if (!row || seen.has(account) || row.custodian!==name || row.type!==item[1]!.toLowerCase() ||
          !amount || amount.figure!==item[2] || !matchesValue(amount,cents.get(account)!/100)) return;
      seen.add(account);
    }
  }
  if (seen.size===accounts.size && names.size===custodians.size)
    return {id, clauses:sentence.replaceAll(" + "," ; ")};
}

function calendarDate(value?:string):value is string {
  return !!value && /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0,10)===value;
}

// A count introducing an inline list belongs to the full set of tasks.
// Require a current profile or review and all its individual task rows.
const TASK_SUBJECT = /^(?:(?:\*\*)?Open tasks:(?:\*\*)? )?(?:there (?:is|are) |(?:she|he|they|(?:the|this|her|his|their) household) (?:has|have) |(\p{Lu}[\p{L}'’&. -]{1,60}?)(?:['’]s? household)? (?:has|have) )?$/iu;
const TASK_LIST_OPENS = /^(?:,(?= ))?(?: (?:are|is))?(?: (?:already|currently|still))?(?: (?:on file|on record|pending|exists?))?(?: (?:for|on) (?:this|the|her|his|their) (?:household|file|record))?(?: \[(computed_review_\w+)\])?(?::| [—–-]) /i;
// Closing remarks after the last task: a shared deadline or the review it came from.
const TASK_DEADLINE = /, (both|all) due before the (\d{4}-\d\d-\d\d) next review date \[(computed_review_\w+)\]\.?$/i;
const TASK_ORIGIN = /, (both|all) (?:cited|listed|shown) (?:with|from|in|by) (?:the|this|her|his|their) (?:portfolio )?review \[(computed_review_\w+)\]\.?$/i;
const OPEN_TASK_COUNT = new RegExp("^(?:\\d[\\d,.]*|"+WORD_NUMBER+")\\s+(?:(?:current|currently|existing|pending|outstanding)\\s+)?open tasks?$","i");
const TASK_DUE = /\b(?:due (?:on |by )?|by )(\d{4}-\d\d-\d\d)/gi;
const TASK_PRIORITY = /\b(high|medium|low)[ -]priority\b/gi;

function countedTasks(sentence:string, token:Token, evidence:Evidence) {
  if (token.unit!=="task") return;
  // "One task is currently open" and "One open task" describe the same
  // population. Normalize only the local parse, retaining the original claim.
  if (/^(?:one|1) task$/i.test(token.figure) && /^ is (?:currently )?open\b/i.test(sentence.slice(token.index+token.figure.length))) {
    sentence = sentence.slice(0,token.index) + sentence.slice(token.index)
      .replace(/^(one|1) task is (?:currently )?open\b/i,"$1 open task");
    token = {...token,figure:token.figure.replace(/task$/i,"open task")};
  }
  if (!/\bopen tasks?$/i.test(token.figure)) return;
  // "One other open task ... alongside ..." excludes the named companion
  // from the count. Both IDs must still exhaust the same open task list.
  const end=token.index+token.figure.length;
  const other=/^(?:one|1) other open task$/i.test(token.figure);
  // "Two overdue open tasks" says more than the number of open tasks. Only a
  // priority can be proven, from every open task on record with that priority.
  if (!other && !OPEN_TASK_COUNT.test(token.figure)) {
    const priority=/ (high|medium|low)[ -]priority open tasks?$/i.exec(token.figure)?.[1]!.toLowerCase();
    const ids=extractCitations(sentence), cited=new Set(ids.filter(id=>id.startsWith("task_")));
    const proven=priority && cited.size===token.value && [...evidence.values()].some(source=>{
      const rows=[...openTaskLists.get(source) ?? []].filter(([id,row])=>row===evidence.get(id) && recordDetails.get(row)?.priority===priority);
      return rows.length===cited.size && rows.every(([id])=>cited.has(id));
    });
    if (!proven) return {ids,sentence:undefined};
  }
  const subject=TASK_SUBJECT.exec(sentence.slice(0,token.index).replace(/^[-*+] /,""));
  const separator=(other ? /^, / : TASK_LIST_OPENS).exec(sentence.slice(end));
  if (!subject || !separator) return other ? {ids:[],sentence:undefined} : undefined;
  const body = sentence.slice(end+separator[0].length).split(/ [—–] /,1)[0]!;
  const deadline = TASK_DEADLINE.exec(body), origin = deadline ? null : TASK_ORIGIN.exec(body);
  const closing = deadline ?? origin;
  let list = body.slice(0,closing?.index).replace(/, which (?:already )?overlaps with (?:your|the|this) request\.?$/i,"");
  // An explicit deadline immediately following the last task citation
  // belongs to that row. Keep the usual per-row date and priority checks.
  if (!closing) list=list.replace(/ (\[task_[\w-]+\]), due (\d{4}-\d\d-\d\d)\.?$/i,", due $2 $1");
  const entries = [...list.matchAll(/\[(task_[\w-]+)\]/g)];
  const ids = entries.map(m=>m[1]!);
  const reviewId=separator[1], citations=extractCitations(list);
  // With only a review citation, check the review's own task count.
  if (reviewId && !ids.length && !citations.length && !closing) return;
  if (!ids.length || citations.length!==ids.length || new Set(ids).size!==ids.length ||
      !/\[task_[\w-]+\]\.?$/.test(list) || (closing && /^both$/i.test(closing[1]!) && ids.length!==2) ||
      (deadline && !calendarDate(deadline[2])))
    return {ids,sentence:undefined};
  const named=[reviewId,deadline?.[3],origin?.[2]].filter(id=>id!==undefined);
  const lists = [...evidence.values()].filter(source=>{
    const tasks=openTaskLists.get(source);
    return tasks?.size===ids.length && ids.every(id=>tasks.has(id) && tasks.get(id)===evidence.get(id)) &&
      named.every(id=>source===evidence.get(id) && reviewContext.has(source)) &&
      (!deadline || reviewContext.get(source)?.nextReview===deadline[2]);
  });
  const scope=lists[0] && factsBySource.get(lists[0])?.scope;
  const owner=scope?.household;
  if (subject[1] && (!scope || explicitOwner(subject[0],[scope])!==scope.client)) return {ids,sentence:undefined};
  // "Do A (due x) and B (due y) [a][b]" groups the citations after the last
  // task. The dates then belong to the IDs in the order they are written.
  const spans=entries.map((m,i)=>list.slice(i ? entries[i-1]!.index+entries[i-1]![0].length : 0,m.index));
  const together=spans.length>1 && spans.slice(1).every(span=>/^[\s,]*(?:and\s*)?$/i.test(span));
  const details=(span:string)=>({
    due:[...span.matchAll(TASK_DUE)].map(m=>m[1]!), dates:span.match(/\b\d{4}-\d\d-\d\d\b/g)?.length ?? 0,
    priorities:[...span.matchAll(TASK_PRIORITY)].map(m=>m[1]!.toLowerCase()),
  });
  const shared=together ? details(spans[0]!) : undefined;
  if (shared && (shared.due.length!==shared.dates || ![shared.dates,shared.priorities.length].every(n=>[0,ids.length].includes(n))))
    return {ids,sentence:undefined};
  const complete = lists.length===1 && owner && ids.every((id,i)=>{
    const source = evidence.get(id);
    const row = source && recordDetails.get(source);
    const own = shared ? {due:shared.due.slice(i,i+1),dates:shared.dates ? 1 : 0,priorities:shared.priorities.slice(i,i+1)} : details(spans[i]!);
    return source && row?.status==="open" && !row.incomplete && factsBySource.get(source)?.scope.household===owner &&
      (!deadline || (calendarDate(row.dueDate) && row.dueDate<deadline[2]!)) &&
      (!own.dates || (own.dates===1 && own.due.length===1 && calendarDate(row.dueDate) && own.due[0]===row.dueDate)) &&
      own.priorities.every(priority=>priority===row.priority);
  });
  if (other) {
    const pair = /^["“]([^"”]+)["”] \[task_[\w-]+\](?:, which (?:already )?flags the ([\w.-]+) review)?, alongside an? ([\w-]+) task \[task_[\w-]+\]\.?$/i.exec(list);
    if (!complete || closing || ids.length!==2 || !pair) return {ids,sentence:undefined};
    const [first,second] = ids.map(id=>recordDetails.get(evidence.get(id)!)?.title);
    if (!first || !second || pair[1]!==first ||
        (pair[2] && (!subjectPattern(pair[2]).test(first) || !/\breview\b/i.test(first))) ||
        !pair[3]!.split("-").every(word=>subjectPattern(word).test(second))) return {ids,sentence:undefined};
    return {ids:[ids[0]!],sentence:sentence.slice(0,end)};
  }
  return {ids,sentence:complete ? sentence.slice(0,end) : undefined};
}

// Repeating an open task's exact title quotes the record. The words around the
// quotation describe the task, so they cannot change what its figure means.
function quotedTaskTitle(sentence:string, token:Token, ids:string[], evidence:Evidence) {
  if (token.conflict) return;
  for (const id of ids) {
    const source=evidence.get(id), title=source && recordDetails.get(source)?.title;
    if (!title || recordDetails.get(source)?.incomplete) continue;
    for (let at=sentence.indexOf(title); at>=0; at=sentence.indexOf(title,at+1)) {
      if (token.index<at || token.index+token.figure.length>at+title.length ||
          !/["“]$/.test(sentence.slice(0,at)) || !/^[,.]?["”]/.test(sentence.slice(at+title.length))) continue;
      const fact=sourceFacts(source).find(f=>/(?:^|\.)title$/.test(f.field) && f.kind===token.kind && f.value===token.value && f.unit===token.unit);
      if (fact) return {id,fact};
    }
  }
}

// Separate individually cited transactions without changing offsets or
// treating a sum of account values as two independent observations.
function activityClauses(sentence:string) {
  if (sentence.includes("=")) return sentence;
  // Move the month ahead of the account list so the same
  // reconciled multi-account sum applies as in "May RRSP and TFSA contributions".
  sentence = sentence.replace(CONFIRMED_CONTRIBUTIONS, (part:string, accounts:string, period:string) =>
    MONTH.test(period) ? (period+" across "+accounts+" contributions of ").padEnd(part.length) : part);
  // Keep source offsets fixed. A subsequent comparison and a separate
  // parenthesized trade each start a new measure and account scope.
  sentence = sentence
    .replace(/(\[computed_activity_[\w-]+\])\s+[—–-](?= [a-z]+ (?:was|is) \$[\d,.]+ (?:higher|lower|more|less) than\b)/gi,
      part => part.slice(0,-1)+";")
    .replace(/(\[(?:computed_activity|txn)_[\w-]+\] )\((?=a separate \$[\d,.]+ [\w.-]+ (?:buy|purchase)\b)/gi,"$1;");
  // The sign convention describes the operands, not the direction of
  // the resulting net amount. Preserve offsets for inline source checks.
  sentence=sentence.replace(/\bnet (?:external )?(?:cash )?flows? (\(contributions plus withdrawals\))/gi,
    (whole:string, formula:string)=>whole.replace(formula," ".repeat(formula.length)));
  return sentence.replace(/(\b(?:contribution|withdrawal) of [+-]?\$[\d,.]+ on \d{4}-\d\d-\d\d \[txn_[\w-]+\])(\s+plus\s+)(?=(?:an? )?[\w-]+ (?:contribution|withdrawal) of [+-]?\$[\d,.]+ on \d{4}-\d\d-\d\d \[txn_[\w-]+\])/gi,
    (_:string, first:string, join:string) => first+";".padEnd(join.length));
}

// Keep the subject and month for both legs of a net flow. The amounts
// must come from a reconciled pair of transactions, never a monthly total
// coincidentally equal to a purported individual withdrawal.
function flowDetail(sentence:string, token:Token) {
  if (token.kind!=="amount") return;
  const pair = /\bnet (?:cash )?flows? (?:is|was) \**[+-]?\$[\d,.]+\** \(([+-]?\$[\d,.]+ (?:[\w-]+ )?contribution) less (an? [+-]?\$[\d,.]+ (?:[\w-]+ )?withdrawal)\)/i.exec(sentence);
  if (!pair) return;
  for (const detail of [pair[1]!,pair[2]!]) {
    const start = pair.index+pair[0].indexOf(detail);
    if (token.index<start || token.index>=start+detail.length) continue;
    const end = pair.index+pair[0].length;
    return sentence.slice(0,pair.index)+" ".repeat(start-pair.index)+detail+
      " ".repeat(end-start-detail.length)+sentence.slice(end);
  }
}

const ACCOUNT_TYPE_WORD = "(?:tfsa|rrsp|rrif|fhsa|resp|lira|taxable|non-registered|joint|trust)";
const ACCOUNT_JOIN = "\\s*(?:,?\\s*\\band\\b|,|\\/|&|\\+)\\s*";
const CONFIRMED_CONTRIBUTIONS = new RegExp(
  "\\b(?:contributing across|putting money into) ((?:(?:her|his|their|the) )?" + ACCOUNT_TYPE_WORD + " and " + ACCOUNT_TYPE_WORD +
  ") in ([a-z]+(?: (?:19|20)\\d\\d)?), which (?:\\2 activity (?:confirms|shows) totall?ed|the ledger confirms as|is confirmed in the ledger as) " +
  "(?=\\$[\\d,.]+ in (?:total )?contributions\\b)", "gi");
const ACROSS_ACCOUNTS_AFTER = new RegExp(
  "^\\s*(?:(?:in|for|during)\\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)(?:\\s+(?:19|20)\\d{2})?\\s+)?" +
  "(?:(?:combined|total)\\s+)?(?:(?:contribut(?:ions?|ed|ing)|withdraw(?:als?|ing)|withdrew|deposits?|deposited|depositing)\\s+)?" +
  "across\\s+(?:(?:her|his|their|the)\\s+)?(" + ACCOUNT_TYPE_WORD +
  "(?:" + ACCOUNT_JOIN + "(?:(?:her|his|their|the)\\s+)?" + ACCOUNT_TYPE_WORD + ")+)(?:\\s+accounts?)?\\b",
  "i",
);
const ACROSS_ACCOUNTS_BEFORE = new RegExp(
  "(?:\\bacross\\s+(?:(?:her|his|their|the)\\s+)?)?\\b(" + ACCOUNT_TYPE_WORD +
  "(?:" + ACCOUNT_JOIN + "(?:(?:her|his|their|the)\\s+)?" + ACCOUNT_TYPE_WORD + ")+)(?:\\s+accounts?)?" +
  "\\s+(?:combined\\s+)?(?:contribut(?:ions?|ed|ing)|withdraw(?:als?|ing)|withdrew|deposits?|deposited|depositing)\\s*(?:total\\s+(?=of\\b))?(?:of|total(?:l?ed|l?ing)?|were|was|:)?\\s*$",
  "i",
);

function parseAccountTypes(list: string) {
  return list.toLowerCase().match(new RegExp("\\b" + ACCOUNT_TYPE_WORD + "\\b", "g")) ?? [];
}

const MEETING_HEADER = /^(\s*(?:[-*+]\s+)?(?:\*\*)?)(\d{4}-\d{2}-\d{2})((?:\*\*)?(?:\s*[:\u2014\u2013-]\s*|\s+)[^$%;|]{0,120}?[:\u2014\u2013-]\s+)/;
function verifiedMeetingDate(sentence: string, token: Token, ids: string[], lineSources: string[], evidence: Evidence) {
  if (token.kind !== "amount" || !ids.some(id => /^(?:computed_activity_|txn_)/.test(id))) return;
  const header = MEETING_HEADER.exec(sentence);
  if (!header || token.index < header[0].length) return;
  const noteIds = [...new Set([...lineSources, ...ids])].filter(id => /^(?:note|email)_/.test(id));
  if (noteIds.length !== 1) return;
  const note = evidence.get(noteIds[0]!);
  if (!note || recordDetails.get(note)?.meetingDate !== header[2]) return;
  return header[1] + " ".repeat(header[2]!.length) + sentence.slice(header[1]!.length + header[2]!.length);
}

const ASSET_AFTER = /^\s*\((?:equit(?:y|ies)|fixed[ -]income|cash)\)/i;

// "Equity is close to target at A% vs. B%, a drift of C pp" states an actual
// weight, a target and a signed gap for one asset. Bind each by its position in
// the clause, not its value. The verifier still checks all three against the
// review, and an over- or underweight label must match the sign of the drift.
const ALLOCATION_LEAD = String.raw`\b(equity|fixed[ -]income|cash)(?: allocation| weight| exposure)? ` +
  String.raw`(?:(?:is|sits|stands|runs|remains) )?(?:(?:also|currently|running|sitting|well|slightly|modestly|significantly|substantially|materially|roughly|broadly) )*` +
  String.raw`(?:((?:under|over)[ -]?weight(?:ed)?|(?:below|above|under|over) (?:(?:its|the) )?target)|(?:close to|near|on|in line with) (?:(?:its|the) )?target)?,? ?`;
const PAREN_TRIPLE = new RegExp(ALLOCATION_LEAD +
  String.raw`\( *(?:actual )?(\d+(?:\.\d+)?%)(?: actual)? (?:vs\.?|versus|against) (?:target )?(\d+(?:\.\d+)?%)(?: target)?, ` +
  String.raw`(?:drift|gap|difference)(?: of)? ([+−-]\d+(?:\.\d+)?\s*(?:pp|percentage points?))\)`,"dgi");
const ALLOCATION_TRIPLE = new RegExp(ALLOCATION_LEAD +
  String.raw`at (\d+(?:\.\d+)?%)(?: actual)? (?:vs\.?|versus|against|compared (?:to|with)) (?:(?:an?|the|its) )?(?:target of )?(\d+(?:\.\d+)?%)(?: target)?` +
  String.raw`(?:,| [—–-]) (?:(?:with )?an? )?(?:drift|gap|difference) of ([+−-]\d+(?:\.\d+)?\s*(?:pp|percentage points?))(?!\w)`,"dgi");
// What may follow: a citation, the end, or the next asset. Anything else, such
// as "last quarter" or "in the RRSP", could change the date or the scope.
const AFTER_TRIPLE = /^(?:\*\*)?(?:\s*\[[^\]]+\])*(?:\s*[.;)]?\s*$|[.)]\s|(?:[,;]| [—–-])?\s+(?:(?:and|while|whereas|but|with)\s+)?(?:the\s+)?(?:equity|fixed[ -]income|cash)\b|(?<=\])[,;]\s)/i;
function allocationTriple(sentence:string, token:Token) {
  for (const pattern of [ALLOCATION_TRIPLE,PAREN_TRIPLE]) for (const match of sentence.matchAll(pattern)) {
    const measure = ["actual","target","drift"].find((_,i)=>match.indices![i+3]![0]===token.index);
    if (!measure) continue;
    // Another date or a projection changes what the weights describe.
    const before = sentence.slice(0,match.index).replace(CITATION_PATTERN,"");
    if (/\b(?:19|20)\d\d\b|\b(?:last|prior|previous\w*|ago|earlier|formerly|before|until|once|assuming|hypothetical\w*|projected|forecast|would|was|were|if)\b/i.test(before) ||
        MONTH.test(before) || !AFTER_TRIPLE.test(sentence.slice(match.index+match[0].length))) return;
    const stated = match[2] && (/^(?:under|below)/i.test(match[2]) ? -1 : 1);
    if (stated && Math.sign(Number.parseFloat(match[5]!.replace("−","-")))!==stated) return {left:"",right:"",direction:stated,pairedTarget:""};
    return {left:match[1]+" "+measure+" ",right:"",...(stated && measure==="actual" ? {direction:stated} : {})};
  }
}
function localContext(sentence: string, token: Token): { left: string; right: string; direction?: number; pairedTarget?: string; ambiguousAccount?: boolean; multiAccounts?: string[]; annualNote?: boolean } {
  const boundary = /,(?!\d{3}\b)|[;|/]|\]\s*:\s*|\bless(?=\s+(?:withdrawals?|[+-]?\$|$))|\b(?:with(?= (?:a )?cost basis)|and|but|versus|vs|against|offset by|exceeds?|exceeded|compared (?:to|with)|outperforming|underperforming|beating|(?!(?<=the )trailing (?:12|twelve) months\b)trailing)\b/i;
  const years = new Set(sentence.match(WRITTEN_DATE)?.map(date => date.slice(-4)));
  const normalizeDates = (part:string) => part
    .replace(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}\b(?=\s+and\b)/gi,
      date => years.size === 1 ? date + ", " + [...years][0] : date)
    .replace(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/g,(_,m:string,d:string,y?:string) =>
      (y ?? "0000")+"-"+m.padStart(2,"0")+"-"+d.padStart(2,"0"))
    .replace(WRITTEN_DATE, date => {
    const words = date.replace(/[.,]/g, " ").trim().split(/\s+/);
    const month = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(words[0]!.slice(0,3).toLowerCase()) + 1;
    return [words[2],String(month).padStart(2,"0"),String(parseInt(words[1]!,10)).padStart(2,"0")].join("-");
  });
  // An asset can be "under-weighted" without referring to a weighted
  // portfolio return. Normalize the comparison, leaving token offsets intact.
  const normalize = (s:string) => normalizeDates(s).replace(/[*_]/g, "")
    .replace(/\b(under|over)[ -]?weight(?:ed)?\b/gi,"$1weight");
  const rawBefore = normalize(sentence.slice(0, token.index));
  const acrossBefore = token.kind === "amount" ? ACROSS_ACCOUNTS_BEFORE.exec(rawBefore) : null;
  const before = acrossBefore
    ? rawBefore.slice(0, acrossBefore.index) + acrossBefore[0].replace(/,|\/|&|\band\b/gi, s => " ".repeat(s.length))
    : rawBefore;
  const pieces = before.replace(/\bunrealized gain\s*\/\s*loss\b/gi,"unrealized gain").split(boundary);
  let left = pieces.at(-1)!;
  // Keep a date or account qualifier before a comma, but never carry a
  // preceding amount's date into a later, independently qualified clause.
  if (!/\b(?:equity|fixed[ -]income|cash)\b/i.test(left) || !token.kind.startsWith("percentage")) {
    left = qualifiedPrefix(before,left);
  }
  // A parenthetical allocation is independent of the narrative preceding it.
  if (token.kind === "percentage" && /\(\s*$/.test(left) &&
      /^\s*(?:equity|fixed[ -]income|cash)\s+(?:target|policy)\b/i.test(sentence.slice(token.index+token.figure.length))) left = "";
  const rawAfter = normalize(sentence.slice(token.index + token.figure.length));
  // A separate trade has its own cash direction. Preserve the period and
  // account, but don't import the sign of the preceding contribution.
  if (token.kind==="amount" && /^\s+[\w.-]+ (?:buy|purchase)\b/i.test(rawAfter)) {
    left=left.replace(/\bcontributions only [—–-] there was a separate $/i,"");
  }
  const acrossAfter = token.kind === "amount" ? ACROSS_ACCOUNTS_AFTER.exec(rawAfter) : null;
  const afterForSplit = acrossAfter
    ? acrossAfter[0].replace(/,|\/|&|\band\b/gi, s => " ".repeat(s.length)) + rawAfter.slice(acrossAfter[0].length)
    : rawAfter;
  let right = afterForSplit.split(boundary)[0]!;
  const multiAccounts = acrossAfter ? parseAccountTypes(acrossAfter[1]!)
    : acrossBefore ? parseAccountTypes(acrossBefore[1]!) : undefined;
  if (token.kind === "percentage" || token.kind === "percentage_point") {
    const paired = allocationTriple(sentence,token);
    if (paired) return paired;
    // In a list of signed gaps the asset immediately after each value
    // names that gap. Preserve all preceding dates and owner qualifiers.
    if (token.kind==="percentage_point" && /^\s+(?:equity|fixed[ -]income|cash)\b/i.test(right)) {
      left=left.replace(/(?:[+−-]?\d+(?:\.\d+)?\s*pp\s+(?:equity|fixed[ -]income|cash),\s*)+$/i,"");
    }
    if (token.kind==="percentage" && /\b(?:cash|equity|fixed[ -]income) allocation \($/i.test(left)) {
      const tilt = /^\) is (?:well )?(above|below) the (?:stated )?target \(\d+(?:\.\d+)?%\)/i.exec(rawAfter);
      if (tilt) return {left,right:"",direction:/^above$/i.test(tilt[1]!) ? 1 : -1};
    }
    // A shared direction qualifies both drifts, not the adjacent target.
    // Bind by token offset so the two targets cannot trade places.
    if (token.kind==="percentage" && /^\s*target\)/i.test(right)) {
      const pair = PAIRED_DRIFT_TARGET.exec(sentence);
      const index = pair && [3,6].find(i => pair.indices![i]![0]===token.index);
      if (pair && index) {
        const assets = [pair[1]!,pair[4]!].map(s => s.toLowerCase().replace(/[ -]/,"_"));
        const direction = /^under/i.test(pair[7]!) ? -1 : 1;
        const consistent = assets[0]!==assets[1] && [pair[2]!,pair[5]!].every(s => Math.sign(Number(s.replace("−","-")))===direction);
        return {left:"",right:" target",direction,pairedTarget:consistent ? assets[index===3 ? 0 : 1]! : ""};
      }
    }
    // In "drifting -3 pp below the 55% target" the sign qualifies the
    // drift, never the target. Preserve the asset, date and client scope.
    if (token.kind==="percentage" && /^\s*target\b/i.test(right)) {
      const drift=/\b(?:underweight|overweight)?\s*,?\s*(?:drifting\s+|by\s+)?[+−-]?\d+(?:\.\d+)?\s*(?:pp|percentage points?)\s+(?:above|below)\s+(?:the\s+)?$/i;
      if (drift.test(left)) return {left:left.replace(drift," ").replace(
        /\b(?:underweight|overweight) (equity|fixed[ -]income|cash), running\s*$/i,"$1 "),right};
    }
    // "Underweight equity relative to target: actual equity is X%" and
    // "cash is N pp above target at X% actual" introduce actual weights.
    // Keep the owner, asset and direction, and verify the adjacent target
    // and the drift independently.
    if (token.kind==="percentage" && /^\s*(?:actual\s+)?(?:vs\.?|versus|against)\s+(?:(?:an?|the)\s+)?\d+(?:\.\d+)?%\s+target\b/i.test(rawAfter)) {
      const intro = /\b(underweight|overweight) (equity|fixed[ -]income|cash) relative to (?:their|the|its) (?:growth |policy )?target:\s*actual \2 is\s*$/i.exec(left);
      const running = /\b(equity|fixed[ -]income|cash) is (?:running )?[+−-]?\d+(?:\.\d+)?\s*(?:pp|percentage points?) (above|below) (?:the )?target at\s*$/i.exec(left);
      if (intro || running) {
        const label = intro ? intro[1]! : running![2]!;
        const asset = intro ? intro[2]! : running![1]!;
        return {left:left.slice(0,(intro ?? running)!.index)+asset+" actual ",right,direction:/^(?:underweight|below)$/i.test(label) ? -1 : 1};
      }
    }
    // In an allocation comparison the adjective describes drift. It never
    // makes a positive actual weight negative or turns it into a target.
    const actual = /\b(equity|fixed[ -]income|cash) (?:is |are )?(?:(?:significantly|slightly|well|modestly) )?(overweight|underweight|(?:above|below|close to) (?:the )?target):\s+actual\s*$/i.exec(left);
    if (actual && token.kind==="percentage" && !right.trim()) {
      const label = actual[2]!;
      const direction = /^(?:under|below)/i.test(label) ? -1 : /^(?:over|above)/i.test(label) ? 1 : 0;
      return {left:left.slice(0,actual.index)+actual[1]+" actual ",right,direction};
    }
    // "Fixed income is overweight at 34.16% versus a 15% target" states the
    // actual weight alongside the drift direction; "overweight by 19%" stays rejected.
    const actualAt = /\b(equity|fixed[ -]income|cash) (?:is |are )?(?:(?:significantly|substantially|slightly|well|modestly) )?(overweight|underweight|(?:above|below|close to) (?:the )?target)\s+at\s*$/i.exec(left);
    if (actualAt && token.kind==="percentage" && /^\s*(?:actual\s*)?$/i.test(right) &&
        /^\s*(?:actual\s+)?(?:vs\.?|versus|against)\s+(?:an?\s+|the\s+)?\d+(?:\.\d+)?%\s+target\b/i.test(rawAfter)) {
      const label = actualAt[2]!;
      const direction = /^(?:under|below)/i.test(label) ? -1 : /^(?:over|above)/i.test(label) ? 1 : 0;
      return {left:left.slice(0,actualAt.index)+actualAt[1]+" actual ",right,direction};
    }
    // In "equity is running 2.2pp below target (57.8% actual vs. 60% target)",
    // the direction outside the parenthesis checks drift, never negating actual%.
    if (token.kind==="percentage" && (/\(\s*$/.test(left) &&
        (/^\s*actual\b/i.test(rawAfter) || /\d\s*(?:pp|percentage points?)\s*\(\s*$/i.test(left)) &&
        /^\s*(?:actual\s+)?(?:vs\.?|versus|against)\s+(?:(?:an?|the)\s+)?\d+(?:\.\d+)?%\s+target\b/i.test(rawAfter) ||
        /\(\s*actual\s*:?\s*$/i.test(left) &&
        /^\s*(?:,|vs\.?|versus|against)\s*(?:(?:an?|the)\s+)?(?:target\s*:?\s*(?:of\s+)?\d+(?:\.\d+)?%|\d+(?:\.\d+)?%\s+target\b)/i.test(rawAfter))) {
      const outside = before.slice(0,before.lastIndexOf("(") + 1);
      const assetMatch = [...outside.matchAll(/\b(equit(?:y|ies)|fixed[ -]income|cash)\b/gi)].at(-1);
      const dirMatch = /\b(underweight|overweight|(?:above|below) (?:the )?target)\b[^()]*\($/i.exec(outside);
      const direction = dirMatch ? (/^(?:under|below)/i.test(dirMatch[1]!) ? -1 : 1) : undefined;
      if (assetMatch) {
        return {left:assetMatch[1]+" actual ",right, ...(direction ? {direction} : {})};
      }
    }
    // In "-2 pp (equity), +3 pp (cash)" each label closes its own item, so the
    // label of the item before this figure never names this figure.
    if (token.kind==="percentage_point" && ASSET_AFTER.test(right)) {
      const item = /^.*\d\s*(?:pp|percentage points?)\s*\((?:equit(?:y|ies)|fixed[ -]income|cash)\)/is.exec(left);
      // Blank only the labels. A date or period still applies to every item.
      if (item) left = item[0].replace(/\b(?:equit(?:y|ies)|fixed[ -]income|cash)\b/gi, " ") + left.slice(item[0].length);
    }
    // A transition to the next measure is separate from the target label.
    if (token.kind==="percentage") right=right.replace(/^(\s*target)\s*(?:→|->)\s*drift\b.*$/i,"$1");
    // Each parenthesized comparison has its own asset, including the
    // otherwise bare point difference after the comma.
    const group = /\b(equity|fixed[ -]income|cash)(?: position)?\s*\(([^()]*)$/i.exec(before);
    if (group) {
      const prior = group[2]!.trim();
      const pair = /^\d+(?:\.\d+)?%\s+(?:actual\s+)?(?:vs\.?|versus)\s+\d+(?:\.\d+)?%\s+target,$/i;
      if (token.kind==="percentage_point" && (!prior || pair.test(prior)) && /^\s*\)/.test(right)) {
        left = group[1]+" drift ";
      } else if (token.kind==="percentage" && /^\d+(?:\.\d+)?%\s+(?:actual\s+)?(?:vs\.?|versus)$/i.test(prior) &&
          /^\s*target\b/i.test(right)) left=group[1]+" ";
    }
  }
  // A disclaimer about unconfirmed ledger activity can introduce a separate
  // annual estimate. Keep the expense and require a matching note below.
  if (token.kind === "amount" &&
      /^(?:[-*+] )?I (?:have not|haven['’]t) (?:independently )?verified any contribution\/withdrawal (?:dollar )?amounts tied to (?:that|the) tuition plan [—–-] the $/i.test(before) &&
      /^\/year figure comes from the meeting note only\b/i.test(rawAfter)) {
    return { left:"tuition estimate ", right:rawAfter, annualNote:true };
  }
  // A past meeting date describes the cited note. Only an explicit switch
  // to a current balance starts a new valuation context.
  if (token.kind === "amount" && /\b(?:meeting|note)\b/i.test(left) && /\[(?:note|email)[\w-]+\]/i.test(left) &&
      !/\bas of\b/i.test(left)) {
    const current = CURRENT_BALANCE.exec(left);
    if (current) left = current[0];
  }
  // A semicolon separates accounts in a parenthesized breakdown. A bare
  // second type still names a cash balance, not that account's market value.
  if (token.kind === "amount" && before.includes(";") &&
      /^\s*(?:RRSP|TFSA|RESP|FHSA|RRIF|LIRA|Taxable|Non-registered|Joint|Trust):\s*$/i.test(left)) {
    const prior = before.slice(0, before.lastIndexOf(";"));
    const start = prior.lastIndexOf("(");
    if (start >= 0 && /\bcash balances? across (?:both|all) active accounts (?:totals?|is)\s+\$[\d,.]+(?:\s*\[computedreview[\w-]+\])?\s*$/i.test(prior.slice(0, start)) &&
        prior.slice(start + 1).split(";").every(item => /^\s*[\w-]+:\s*\$[\d,.]+\s*\[acct[\w-]+\]\s*$/i.test(item)) &&
        /^\s*\[acct[\w-]+\]\s*(?:\)|$)/i.test(right)) left += " cash balance ";
  }
  // In "cash balances ($... in ... and $... in ...)" the second account
  // still refers to cash. Do not inherit the label outside the parenthesis.
  if (token.kind === "amount" && /^\s*$/.test(left) &&
      /\bcash balances?\s*\(\s*[-+]?\$[\d,.]+\s+in\s+[^();$]*\band\s*$/i.test(before) &&
      /^\s*in\s+[^();$]+\)/i.test(right)) {
    const recognized = /^\s*in\s+(?:the\s+)?(?:tfsa|rrsp|rrif|fhsa|resp|lira|taxable|non-registered|joint|trust)(?:\s+account)?\s*(?:\[acct[\w-]+\])?\s*\)/i
      .test(right);
    if (!recognized) return {left, right, ambiguousAccount: true};
    left = "cash balance ";
  }
  return { left, right, ...(multiAccounts ? { multiAccounts } : {}) };
}

// A portfolio's period count covers every transaction. A count next to
// a dividend amount needs a dividend breakdown unless explicitly scoped
// to the full period. Commas inside a currency figure are not separators.
function dividendCount(token: Token, sentence: string, column: string): boolean {
  if (token.unit !== "transaction" && token.unit !== "payment") return false;
  const before = sentence.slice(0, token.index).replace(CURRENCY_PATTERN, " AMOUNT ")
    .replace(/[*_]/g, "").split(/[|;,]|\b(?:and|but)\b/i).at(-1)!;
  const after = sentence.slice(token.index + token.figure.length).split(/[|;,)]/)[0]!;
  if (/\bdividends?[ -]+(?:transactions?|payments?)\b/i.test(token.figure) || /^\s+(?:for|from)\s+dividends?\b/i.test(after)) return true;
  if (/\b(?:across all (?:types|categories)|of all types|overall|all transactions)\b/i.test(before + " " + after)) return false;
  return /\bdividends?\b/i.test(column + " " + before);
}

function applyDirection(token: Token, left: string, right: string, trades: boolean): Token {
  if (token.kind === "count" || token.kind === "score") return token;
  const negative = /\b(?:underweight|below (?:the )?(?:target|policy)|down|loss(?:es)?|lost|fell|declined|withdraw(?:als?|ing)|withdrew|outflows?)\b/i;
  const positive = /\b(?:overweight|above (?:the )?(?:target|policy)|up|gain(?:s|ed)?|rose|increased|contributions?|inflows?)\b/i;
  const context = left.slice(-45).replace(/\bunrealized gains?\b/gi, "") + " " +
    right.split(/[\d$[(]|\bnet of\b/i)[0]!.slice(0, 28);
  if (/\bcontributions and withdrawals together\b/i.test(left)) return token;
  const prefix = token.kind==="percentage_point" && /\b(under|over) (?:the )?target by\s*$/i.exec(left)?.[1]?.toLowerCase();
  const direction = token.kind==="percentage_point" && (
    /^\s*(above|below)\s+(?:the\s+)?\d+(?:\.\d+)?%\s+target\b/i.exec(right)?.[1] ??
    /^\s*(under|over)(?=\s*(?:(?:(?:the|its|their) )?(?:(?:equity|cash|fixed[ -]income) )?target\b|[.,\[]|$))/i.exec(right)?.[1]
  )?.toLowerCase();
  const neg = negative.test(context) || prefix==="under" || direction==="below" || direction==="under" || (trades && /\b(?:buys?|bought|purchased?)\b/i.test(context));
  const pos = positive.test(context) || prefix==="over" || direction==="above" || direction==="over" || (token.kind === "amount" && /\bcontribut(?:ed|ing)\b/i.test(context));
  const conflict = !!token.conflict || (neg && (pos || token.figure.includes("+"))) || (pos && token.value < 0);
  return { ...token, value: neg ? -Math.abs(token.value) : token.value, conflict };
}

// Portfolio tables carry two independent coordinates. The row identifies
// the asset or ticker and the header selects a measure within that row.
function tableMeasure(headers: string[], sentence: string, column: string, token: Token) {
  const clean = (v: string) => v.replace(/[*_]/g,"").trim().toLowerCase();
  const label = clean(column).replace(/^(?:policy|target)(?: (?:weight|allocation))?(?: \(?%\)?)?$/, "target");
  const assetColumn = headers.findIndex(h => /^asset(?:[ -]class)?$/.test(clean(h)));
  if (assetColumn >= 0 && /^(actual|target|drift)$/.test(label)) {
    const asset = clean(sentence.split("|")[assetColumn] ?? "").replace(/[ -]/g,"_");
    if (!["equity","fixed_income","cash"].includes(asset)) return () => false;
    const suffix = label==="drift" ? "drift_pct."+asset
      : label+"."+asset+(token.kind==="amount" ? "_value" : "_pct");
    return (field:string) => field==="allocation."+suffix;
  }
  if (headers.some(h => /^(ticker|symbol)$/.test(clean(h)))) {
    if (/^(mkt|market) value$/.test(label)) return (field:string) => field.endsWith(".market_value");
    if (/^weight( \(% of total aum\))?$/.test(label)) return (field:string) => field.endsWith(".weight_pct");
    if (/^(unrealized )?gain(\/loss)?$/.test(label)) return (field:string) => field.endsWith(".unrealized_gain");
  }
  return undefined;
}

const TARGET_LIST_END = new RegExp("^("+ASSET_LABEL+")\\s+calls for\\s*[.!]?$","i");

// Follow a series only through complete asset/value pairs. Headings can
// precede either order. A new measure or a broken item ends inheritance.
function allocationList(sentence:string, token:Token) {
  if (token.kind !== "percentage") return;
  const clean = (s:string) => s.replace(CITATION_PATTERN,"").replace(/[*_]/g,"").trim();
  const before = clean(sentence.slice(0,token.index)).split(/[;|)]/).at(-1)!;
  const parts = before.split(/\s*(?:\/|,|\band\b)\s*/i).filter(Boolean);
  const rest = clean(sentence.slice(token.index+token.figure.length));
  const asset = /^(?:fixed[ -]income|equity|equities|cash)$/i;
  const prefix = parts.at(-1) ?? "";
  const head = /\b(policy|targets?|targeting|actual|current|conservative|balanced|growth)\b(?:\s+(?:weights?|allocations?|mix|is|are|of))*\s*:?\s*/gi;
  const role = [...before.matchAll(head)].at(-1);
  if (!role || (/^(conservative|balanced|growth)$/i.test(role[1]!) && !role[0].includes(":"))) return;
  const body = before.slice(role.index + role[0].length).replace(/^\(\s*(?=\d+(?:\.\d+)?% )/,"");
  const callsFor = /^target/i.test(role[1]!) && /^calls? for\b/i.test(body);
  const items = (callsFor ? body.replace(/^calls? for\s*/i,"") : body).split(/\s*(?:\/|,|\band\b)\s*/i);
  const tail = items.pop()!.trim();
  if (items.some(item => item && (!/[\d.]+%/.test(item) || !asset.test(item.replace(/[\d.]+%/,"").trim())))) return;
  // In "the target mix of ... / 5% cash calls for", the closing verb
  // belongs to the list, not to a new measure of cash.
  const closing = !tail && items.length && /^target/i.test(role[1]!) && TARGET_LIST_END.exec(rest);
  const after = closing ? closing[1]! : rest.split(/[,;/|).]|\band\b/i)[0]!.trim()
    .replace(/ against (?:an?|the) [\w-]+ risk profile$/i,"");
  if (closing || (callsFor && !tail)) {
    const labels = items.filter(Boolean).map(item=>item.replace(/[\d.]+%/,"").trim());
    labels.push(after);
    if (new Set(labels.map(assetKey)).size!==labels.length) return "invalid";
  }
  if (!asset.test(tail || after)) return items.length && (!tail || asset.test(prefix)) ? "invalid" : undefined;
  if (tail && after && /\b(?:policy|targets?|drift|actual)\b/i.test(after)) return "invalid";
  return /actual|current/i.test(role[1]!) ? "actual" : "target";
}

const DRIFT_TARGET = String.raw`\b(equity|fixed[ -]income|cash)\s+\(([+−-]?\d+(?:\.\d+)?)\s*pp\s+(?:vs\.?|versus|against)\s+(\d+(?:\.\d+)?%)\s+target\)`;
const PAIRED_DRIFT_TARGET = new RegExp("(?:^|,\\s+(?:while )?)"+DRIFT_TARGET+" and "+DRIFT_TARGET+
  " are (?:both )?(?:(?:substantially|significantly|slightly|modestly) )?(overweight|underweight)(?=\\s*(?:\\[|\\.?$))","di");

// In "A (+x pp) and B (+y pp) ... m% and n% targets, respectively",
// the second target belongs to B even if another asset opens the sentence.
function respectiveTarget(sentence: string, token: Token) {
  const pair = /\b(equity|fixed[ -]income|cash) \(([+−-]?\d+(?:\.\d+)?)\s*pp\) and (equity|fixed[ -]income|cash) \(([+−-]?\d+(?:\.\d+)?)\s*pp\) are (?:both )?(overweight|underweight) relative to (?:the )?(\d+(?:\.\d+)?%) and (\d+(?:\.\d+)?%) targets?, respectively\b/di.exec(sentence);
  if (!pair) return;
  const label = [6, 7].find(i => pair.indices![i]![0] === token.index);
  if (!label) return;
  const assets = [pair[1]!, pair[3]!].map(s => s.toLowerCase().replace(/[ -]/,"_"));
  const sign = pair[5]!.toLowerCase() === "overweight" ? 1 : -1;
  if (assets[0] === assets[1] || [pair[2]!, pair[4]!].some(s => Math.sign(Number(s.replace("−","-"))) !== sign)) return "";
  return "allocation.target." + assets[label-6] + "_pct";
}

function fieldFilter(token: Token, left: string, right: string, sentence: string, scope: Scope): (field: string, transactionType?:string) => boolean {
  const clause = left + " " + right.split(/[\d$[]|\(\s*(?:drift|underweight|overweight)\b/i)[0]!;
  if (token.kind === "percentage_point" || token.kind === "percentage") {
    const respective = token.kind === "percentage" && !scope.symbol ? respectiveTarget(sentence, token) : undefined;
    if (respective !== undefined) return field => field === respective;
    if (token.kind === "percentage" && /\b(?:drift|overweight|underweight|(?:above|below) (?:the )?target|(?:under|over) (?:the )?target by)\b/i.test(clause)) {
      return () => false;
    }
    if (/\b(?:inflation|interest|tax|expense ratio|yield|growth rate|volatility|discount|commission)\b/i.test(clause)) {
      const metric = clause.match(/\b(?:inflation|interest|tax|expense ratio|yield|growth rate|volatility|discount|commission)\b/i)![0]!;
      return field => field.toLowerCase().includes(metric.toLowerCase().replace(" ","_"));
    }
    if (/\b(?:aum|portfolio value|assets under management)\b/i.test(clause) &&
        /\b(?:grew|rose|fell|growth|increased|decreased|declined|up|down)\b/i.test(clause)) {
      return field => /aum_(?:growth|change)_pct/.test(field);
    }
    if (/\b(?:fees?|commissions?|charges?|contributions?|withdrawals?)\b/i.test(clause)) return () => false;
    if (/\bweighted\b/i.test(clause)) return field => /weighted/.test(field);
    if (/\b(?:YTD|returns?|returned)\b/i.test(clause)) return field => /return|ytd/.test(field);
    if (scope.symbol) {
      if (/\binvested (?:assets|capital|holdings)\b|\bequit(?:y|ies)\s*(?:\+|&|and)\s*fixed\b|\b(?:excluding|excl\.?|ex-)\s*cash\b/i.test(clause)) {
        return field => field.endsWith(".equity_fixed_weight_pct");
      }
      if (/\bof\b[^;|]*\b(?:equity|fixed income|cash)\b/i.test(clause)) return () => false;
      return field => !field.endsWith(".equity_fixed_weight_pct");
    }
    const assetLabel = /\b(equit(?:y|ies)|fixed[ -]income|cash)\b/i;
    const precedingAsset = [...sentence.slice(0, token.index).matchAll(/\b(equit(?:y|ies)|fixed[ -]income|cash)\b/gi)].at(-1)?.[1];
    // "More cash than the target mix of 60% equity ..." starts a new list.
    const label = /\bthan (?:the )?(?:stated )?target (?:allocation|mix) of\s*$/i.test(left) ? right : clause;
    const asset = assetKey(label.split(":").at(-1)!.match(assetLabel)?.[1] ?? precedingAsset ?? sentence.match(assetLabel)?.[1] ?? "");
    if (!asset && /\b[a-z]+\s*(?:is|was|were|are|of|:|=)\s*$/i.test(left) &&
        !/\b(?:allocation|weight|target|actual|drift|exposure)\b/i.test(clause)) {
      return field => !/(?:^|\.)(?:accounts|holdings|allocation)\.|(?:^|\.)(?:weighted_ytd_return_pct|ytd_return_pct|weight_pct)$/.test(field);
    }
    const list = allocationList(sentence,token);
    if (list === "invalid") return () => false;
    const target = token.kind === "percentage" && (list === "target" ||
      (!list && (/\b(?:target(?:s|ing)?|policy)\b/i.test(clause.split(/\(\s*(?:targets?|policy)\b/i)[0]!) ||
        /\(\s*(?:targets?|policy)\s*:?\s*$/i.test(left))));
    const actual = token.kind === "percentage" && !target;
    return field => !field.endsWith(".equity_fixed_weight_pct") && (!asset || field.includes(asset))
      && (!target || /target/.test(field)) && (!actual || !/target/.test(field));
  }
  if (token.kind === "amount") {
    const component = scope.account || scope.accountType || scope.symbol;
    const change = (left+" "+right).replace(/\bfollowed up by (?:e-?mail|phone|letter)\b/gi,"");
    if (/\b(?:(?:grew|rose|fell|increased|decreased|declined|changed|up|down)\s+by|(?:higher|lower|more|less)\s+than|difference of)\b/i.test(change))
      return field => /(?:change|difference|delta)_amount$/.test(field);
    if (/\b(?:buy|buys|bought|purchased?)\b/i.test(clause))
      return (field,type) => type === "buy" || (field === "text" && /\byou (?:bought|purchased) .+ for\s*$/i.test(left));
    if (/\b(?:sell|sells|sold)\b/i.test(clause)) return (_,type) => type === "sell";
    // A monthly total followed by a dated breakdown is not itself a
    // transaction. Require the named account type and the individual row.
    if (scope.accountType && /\bcontributions totall?ed\s+\$[\d,.]+\s+[—–-]\s+an?\s*$/i.test(left) &&
        /^\s*([\w-]+) contribution on \d{4}-\d\d-\d\d\b/i.exec(right)?.[1]?.toLowerCase()===scope.accountType)
      return (field,type) => /(?:^|\.)amount$/.test(field) && type==="contribution";
    if (scope.accountType && !/\b(?:withdrawals?|dividends?|fees?|balance|market value)\b/i.test(clause)
        && (/\blump[- ]sum\b/i.test(clause) || /\bcontributions?\s*\([^)]*$/i.test(left)))
      return (field,type) => /(?:^|\.)amount$/.test(field) && type==="contribution";
    if (scope.accountType && !(scope.account && sentence.includes("|")) && !/\b(?:cash|basis|dividends?|gain|loss|fees?|contribut(?:ions?|ed|ing)|deposits?|deposited|depositing|withdraw(?:als?|ing)|withdrew)\b/i.test(clause))
      return field => /(?:^|\.)(?:market_value|account_value|balance)$/.test(field);
    if (scope.symbol && !sentence.includes("|") &&
        !/\b(?:basis|costs?|gains?|loss(?:es)?|fees?|dividends?|income|cash|profits?|price|returns?|aum|contributions?|withdrawals?)\b/i.test(clause)) {
      const tail = left.toUpperCase().split(scope.symbol.toUpperCase()).at(-1)!.trim();
      const bare = /^[-:\u2013\u2014(]*$/.test(tail);
      const weight = /(?:%|percent)\s+(?:weight|of (?:the |this )?(?:portfolio|aum))\s*\($/i.test(tail);
      const escapedSym = scope.symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pairedHolding = new RegExp("\\b" + escapedSym +
        "\\s+(?:concentration|position|holding)\\s*\\(\\s*(?:\\d[\\d,]*(?:\\.\\d+)?\\s+shares,\\s+)?\\d+(?:\\.\\d+)?%\\s+(?:weight|of\\s+(?:the\\s+|this\\s+|total\\s+|active\\s+)?(?:portfolio|aum))\\s*,\\s*$", "i")
        .test(sentence.slice(0, token.index).replace(/[*_]/g, "")) && /^\s*\)/.test(right);
      if (bare || weight || pairedHolding) return field => /(?:^|\.)(?:market_value|holding_value)$/.test(field);
    }
    if (scope.symbol && /\b(?:worth|holds?|held|valued at|at)\b/i.test(clause) && !/\b(?:cost|basis|gain|loss|dividend)\b/i.test(clause))
      return field => /(?:^|\.)(?:market_value|holding_value)$/.test(field);
    if (/\bshares?\s+worth\b/i.test(left)) return field => /(?:^|\.)holding_value$/.test(field);
    const aggregate = /\b(?:aum|assets under management|(?:total|portfolio|household|overall) (?:market )?(?:value|assets)|portfolio total|household total)\b/i;
    if (!component && /\bcash balance across (?:both|all) active accounts (?:totals?|is)\b/i.test(left))
      return field => field === "total_cash_balance";
    if (!component && /\b(?:total|portfolio|household) cash(?: balance)?\b/i.test(clause)) {
      if (/\bportfolio cash\b(?! balance)/i.test(clause))
        return field => /(?:^|\.)allocation\.actual\.cash_value$|^total_cash_balance$/.test(field);
      return field => /(?:^|\.)total_cash_balance$/.test(field);
    }
    if (!component && !scope.custodian && /\b(?:total|portfolio|overall|household) balance\b/i.test(clause))
      return field => /(?:^|\.)(?:total_aum|total_balance|portfolio_value)$/.test(field);
    const specific = clause.match(/\b(rent|mortgage|salary|taxes|insurance|premium|liabilities|debt|budget|profit)\b/i)?.[1];
    if (specific) return field => field.toLowerCase().split(/[._]/).includes(specific.toLowerCase());
    if (/\b(?:(?:target|forecast(?:ed)?|projected)\s+(?:(?:total|active|book|custodian|portfolio|household)\s+){0,2}(?:aum|assets|market value|cash balance|balance|value)|(?:aum|assets|market value|cash balance|balance)\s+(?:target|forecast|projection)|(?:forecast(?:ed)?|projected)\s+(?:[\w &.-]+\s+)?(?:aum|assets|market value|cash balance|balance))\b/i.test(clause)) {
      return () => false;
    }
    if (!component && (aggregate.test(clause) || /^\s*across\s+[\w-]+\s+custodians\b/i.test(right) ||
        (/\b(?:assets|worth|total)\s*(?:(?:is|was|were|are|of)\s*)?[:=]?\s*$/i.test(left)
          && !/\baccount\b/i.test(left) && !/^\s*total\s*$/i.test(left)))) {
      return field => WAREHOUSE_TOTAL_FIELD.test(field);
    }
    if (/\b(?:net(?:ted)? (?:external )?(?:cash )?(?:in|out)?flows?|net invest(?:ment|ed))\b/i.test(clause) || /\bnet\s*:?\s*$/i.test(left) || /^\s*net\s+(?:in|for|during)\b/i.test(right)) return field => /net_.*flow/.test(field);

    const metrics: [RegExp, RegExp][] = [
      [/\bcost basis\b/i, /cost_basis/],
      [/\b(?:spending|spend|expenses?)\b/i, /spend|expense/],
      [/\b(?:contribut(?:ion[s]?|ed|ing)|deposits?|deposited|depositing|inflows?)\b/i, /contribut|inflow/],
      [/\b(?:withdraw(?:als?|ing)|withdrew|outflows?)\b/i, /withdraw|outflow/],
      [/\bdividends?\b/i, /dividend/],
      [/\bfees?\b/i, /fee/],
      [/\b(?:gains?|loss(?:es)?)\b/i, /gain|loss|pnl/],
      [/\b(?:market value|holding value)\b/i, /market_value|holding_value/],
      [/\bcash balance\b/i, /(?:^|\.)(?:total_)?cash_balance(?:_usd|_cad)?$/i],
      [/\bcash\b/i, /(?:^|\.)(?:total_)?cash(?:_balance|_value)?(?:_usd|_cad)?$/i],
      [/\bfixed[ -]income\b/i, /fixed_income/],
      [/\bequit(?:y|ies)\b/i, /equity/],
    ];
    // A withdrawal can pay for a deposit. Its purpose doesn't change
    // the transaction type or sign, and the full date is still checked.
    const transaction = clause.replace(/\bwithdrawal for (?:an? |the )[^$]*$/i,"withdrawal");
    const metric = metrics.find(([label]) => label.test(transaction));
    if (metric) return (field, type) => !(type && /\b(?:total|totals|totaled|combined|aggregate)\b/i.test(clause))
      && metric[1].test(type ?? field);
    if (!component && /\bat\s*$/i.test(left) && /^\s*\(\s*[\d.]+%\s+of\s+(?:total )?aum\s*\)/i.test(right)) {
      const asset = sentence.slice(0, token.index).split(/[,;|]/).at(-2)?.match(/\b(cash|equity|fixed income)\b/i)?.[1];
      if (asset) return field => field.endsWith("allocation.actual." + asset.toLowerCase().replace(" ","_") + "_value");
    }
    if (/\b(?:grand )?total(?: (?:value|assets))?\s*[:=]?\s*$/i.test(left)) return field => /total|sum/.test(field);
    if (scope.client && !component && /\b(?:has|had|holds?)\s*$/i.test(left)) return field => /(?:^|\.)total_aum$/.test(field);
    if (/^\s*previously\s*$/i.test(left)) return field => field === "total_aum";
    if (scope.custodian && /\bholds?\b/i.test(clause)) return field => field.endsWith(".total_aum");
    if (/\b(?:account balance|balance|worth)\b/i.test(clause)) return field => /(?:^|\.)(?:market_value|balance|account_value|holding_value)$/.test(field);
    // An unfamiliar named measure cannot borrow a portfolio component.
    // Keep direct transaction amounts and text-only evidence eligible.
    if (/\b[a-z]+\s*(?:(?:is|was|were|are|of)\s*|[:=]\s*)$/i.test(left) &&
        !/\b(?:balance|amount|price|value|worth|total|assets|holdings?)\b/i.test(left)) {
      return field => !/(?:^|\.)(?:accounts|holdings|allocation|cash_flows_12m|totals)\.|(?:^|\.)(?:total_aum|total_cash_balance|cash_balance|cash_value|cash|market_value|holding_value|total_market_value|total_portfolio_value|net_cash_flow|cost_basis|equity_value|fixed_income_value)$/.test(field);
    }
    // An account citation identifies its market value by default, never an
    // arbitrary component. Aggregated activity requires an explicit measure.
    if (!sentence.includes("|")) {
      return field => !/(?:^|\.)(?:totals|cash_flows_12m|allocation|holdings)\./.test(field) &&
        !/(?:^|\.)(?:cash_balance|cost_basis|total_cash_balance|total_aum|net_flows|contributions|withdrawals)$/.test(field);
    }
  }
  return () => true;
}

// "Harbour Clearing: $150 across 3 active accounts" states that custodian's AUM,
// as a ticker with a bare amount states its market value. Any other word leaves
// the measure unstated, and so does another measure in the sentence or heading.
const OTHER_MEASURE = /\b(?:cash|equity|equities|fixed income|basis|gains?|loss(?:es)?|dividends?|fees?|contributions?|withdrawals?|flows?|returns?|average|per account)\b/i;
function bareCustodian(sentence: string, token: Token, left: string, right: string, scope: Scope) {
  if (token.kind !== "amount" || !scope.custodian || scope.account || scope.accountType || scope.symbol ||
      OTHER_MEASURE.test(sentence.replace(CITATION_PATTERN, ""))) return false;
  const name = scope.custodian.toLowerCase();
  const plain = (text: string) => text.toLowerCase().replace(CITATION_PATTERN, " ").replaceAll(name, " @ ")
    .replaceAll(name.replace(/\s+(?:clearing|custody)$/, ""), " @ ").replace(/['\u2019]s\b/g, " ");
  const before = plain(left).split(/\$[\d,.]+/).at(-1)!.replace(/^\s*while\s+(?=@)/,"");
  const after = plain(right).split(/[$[;|]|\s[\u2013\u2014-]\s/)[0]!;
  return (before + after).includes("@") &&
    before.split(/[^a-z\d@]+/).every(w => /^(?:|@|is|has|holds?|held|holding|with|at|of|about|approximately|roughly|total|aum|leads|trails|ahead|close|behind|more|than)$/.test(w)) &&
    after.split(/[^a-z\d@]+/).every(w => /^(?:|@|\d+|at|for|across|in|total|aum|active|accounts?)$/.test(w));
}

// The amount and account count on each side of a book comparison describe
// the same row. Bind both by name before matching values, and check "more"
// or "less" against the cited totals, independent of the prose's numbers.
function custodianComparison(sentence: string, figures: Token[], ids: string[], evidence: Evidence) {
  const [a, n, b, m] = figures;
  if (a?.kind !== "amount" || n?.unit !== "account" || b?.kind !== "amount" || m?.unit !== "account") return;
  const between = (start: Token | undefined, end?: Token) =>
    sentence.slice(start ? start.index + start.figure.length : 0, end?.index)
      .replace(CITATION_PATTERN, "").replace(/\*\*/g, "").trim().replace(/\s+/g, " ");
  const first = /^(.+?) (?:holds?|has) (more|less) (?:total )?(?:AUM|assets under management)\b(.*)$/i.exec(between(undefined, a));
  const second = /^,? *(?:compared (?:to|with)|versus|vs\.?|against) (.+?)(?:['’]s)?$/i.exec(between(n, b));
  if (!first || !second) return;
  // Only these four tokens belong to the pair. A trailing gap still needs
  // its own citation, arithmetic and direction check.
  const invalid = new Map<Token, null>([[a, null], [n, null], [b, null], [m, null]]);
  if (!/^(?: across (?:my|your|our|the) book)?(?:,? (?:with|at)|:)?$/i.test(first[3]!) ||
      !/^(?:[.!?]?|[,\u2013\u2014-] (?:a )?(?:difference|gap)\b.*)$/i.test(between(m, figures[4])) ||
      ![between(a, n), between(b, m)].every(s => /^(?:in active AUM )?(?:across|in)$/i.test(s)) ||
      ![n, m].every(t => countValue(t.figure.replace(/\s+(?:active\s+)?accounts?$/i, "")) === t.value)) return invalid;
  const source = ids.length === 1 && evidence.get(ids[0]!);
  if (!source) return invalid;
  const rows = sourceFacts(source).filter(f => f.bookWide && f.grouped && !f.incomplete && f.scope.custodian);
  const pair = (name: string) => {
    const group = rows.filter(f => f.scope.custodian!.toLowerCase() === name.toLowerCase());
    const amounts = group.filter(f => /^rows\.\d+\.total_aum$/.test(f.field));
    const counts = group.filter(f => /^rows\.\d+\.account_count$/.test(f.field));
    const amount = amounts[0], count = counts[0];
    if (amounts.length === 1 && counts.length === 1 && amount && count &&
        amount.field.replace(/\.total_aum$/, ".account_count") === count.field) return {amount, count};
  };
  const left = pair(first[1]!), right = pair(second[1]!);
  if (!left || !right || left.amount.asOf !== right.amount.asOf || left.amount.currency !== right.amount.currency ||
      Math.sign(left.amount.value - right.amount.value) !== (first[2]!.toLowerCase() === "more" ? 1 : -1)) return invalid;
  return new Map([[a, left.amount], [n, left.count], [b, right.amount], [m, right.count]]);
}

// Detect explicit subjects even when no tool looked that person up. Compare
// complete name spans before allowing a unique short form ("Ivy", "Dales").
function explicitOwner(local: string, scopes: Scope[]): string | undefined {
  const names = [...new Set(scopes.map(s => s.client).filter((v): v is string => !!v))];
  const text = local.replace(CITATION_PATTERN, " ").replace(/[*_\x60]/g, "").replace(/['\u2019]s\b/g, " 's");
  if (!names.length && /^\s*\|/.test(text)) return;
  const terms = new Set(("the a an as of on in for from with at by and to its his her their this that our your my she he it they we i " +
    "across custodians custodian by breakdown total active current actual policy target equity fixed income cash market value cost basis balance household family " +
    "portfolio account accounts client clients net gross external movement flows flow contributions withdrawals dividend dividends " +
    "contribution withdrawal deposit deposits invested fees return returns share weight allocation date asset class difference gap taxable joint trust " +
    "unrealized gain loss amount assets overall combined estimate estimates about approximately last year month end open tasks multi-custodian dual-custodian " +
    "verified confirmed reported calculated").split(" "));
  const normalize = (s: string) => s.toLowerCase().replace(/[’']/g,"'").replace(/\s+(?:&|and)\s+/g," ").trim();
  const subjects = text.matchAll(/\b(?:[A-Z][\p{L}'’-]*[a-z][\p{L}'’-]*?(?=['’]s\b|\b))(?:\s+(?:(?:&|and)\s+)?[A-Z][\p{L}'’-]*[a-z][\p{L}'’-]*?(?=['’]s\b|\b))*/gu);
  for (const m of subjects) {
    const tail = text.slice(m.index + m[0].length);
    const head = text.slice(0, m.index);
    if (!/^(?:\s*['’]s\b|\s+(?:(?:also|still|now|currently|both)\s+)?(?:has|had|holds?|held|owns?|reports?|reported|said|mentioned|noted|stated|confirmed|expects?|invested|deposited|withdrew|earned|received|contributed|(?:total |current |active )*(?:aum|portfolio|market value|household|family|net flows?|cash balance|contributions?|withdrawals?|equity|rrsp|tfsa))\b)/i.test(tail)
        && !/\b(?:for|of|client|household)\s*$/i.test(head) && !/^\s*\|/.test(text)
        && !/^\s*[-\u2013\u2014:]\s*(?:total |active )?(?:aum|market value|contributions?|net flows?|portfolio|cash balance|\$)\b/i.test(tail)) continue;

    const exact = names.find(n => normalize(n) === normalize(m[0]).replace(/^the /,""));
    if (exact) return exact;
    const name = normalize(m[0]).replace(/'s$/, "").split(/\s+/)
      .filter(w => !terms.has(w) && !(w in NUMBER_WORDS) && !MONTH.test(w)).join(" ");
    if (!name || scopes.some(s => s.custodian && normalize(s.custodian).replace(/\s+(?:trust|custody|clearing)$/,"") === name)
        || scopes.some(s => s.custodian && normalize(s.custodian) === name)) continue;
    const matches = names.filter(n => normalize(n) === name ||
      (n.includes("&") && (normalize(n).split(" ").slice(0,1).concat(normalize(n).split(" ").slice(-1)).join(" ") === name ||
        normalize(n.split("&").at(-1)!)===name)) ||
      (!name.includes(" ") &&
      normalize(n).split(" ").some(part => part === name || part + "s" === name)));
    if (matches.length !== 1) return ""; // no record can satisfy an unidentified subject
    return matches[0];
  }
  return undefined;
}

const VERSUS = /^\W*(?:vs|versus|compared (?:to|with)|against)\W+\$/i;

// Known names are used only to narrow the cited evidence. They cannot provide
// a number, grant access to an uncited source, or substitute for a citation.
function namedScope(sentence: string, token: Token, scopes: Scope[], multiAccounts?: string[]): Scope {
  const { index, figure } = token;
  // A beneficiary in a separately cited explanation is not the owner of
  // the allocation. Keep the entire subject before the parenthesized pair.
  if (token.kind === "percentage" &&
      /\b(?:equity|fixed[ -]income|cash)(?: position)? \(\d+(?:\.\d+)?% actual (?:vs\.?|versus) $/i.test(sentence.slice(0,index)) &&
      /^ target\) \[computed_review_\w+\] is [^$%[\]]+\b(?:due to|by)\b[^$%[\]]+\btuition\b[^$%[\]]+\[(?:note|email)_[\w-]+\]/i.test(sentence.slice(index + figure.length))) {
    sentence = sentence.slice(0,index).replace(/ (?:vs\.?|versus) $/i, t=>" ".repeat(t.length)) + figure + " target)";
  }
  const masked = sentence.replace(CITATION_PATTERN, s => " ".repeat(s.length));
  const prefix = masked.slice(0,index);
  const boundary = /,(?!\d{3}\b)|[;|/]|\b(?:offset by|and|but|versus|vs|against|exceeds?|exceeded|compared (?:to|with)|outperforming|underperforming|beating|(?!(?<=the )trailing (?:12|twelve) months\b)trailing)\b/i;
  const clean = prefix.replace(WRITTEN_DATE, s => s.replaceAll(",", " "));
  const last = clean.split(boundary).at(-1)!;
  // In a breakdown an opening bracket binds the qualifiers outside and
  // inside it to this detail. Never borrow an account from a later detail.
  const open = clean.lastIndexOf("(");
  const bracket = open > clean.lastIndexOf(")") && !/[$%;|]/.test(clean.slice(open)) &&
    /\b(?:tfsa|rrsp|rrif|fhsa|resp|lira|taxable|non-registered|joint|trust)\b/i.test(clean.slice(open));
  const holdingBracket = token.kind === "amount" && open > clean.lastIndexOf(")") &&
    /^\(\s*(?:\d[\d,]*(?:\.\d+)?\s+shares,\s+)?\d+(?:\.\d+)?%\s+(?:weight|of\s+(?:the\s+|this\s+|total\s+|active\s+)?(?:portfolio|aum))\s*,\s*$/i.test(clean.slice(open)) &&
    /\b[A-Z][A-Z0-9.-]{0,11}\s+(?:concentration|position|holding)\s*$/i.test(clean.slice(0, open));
  const segment = (bracket || holdingBracket) ? clean.slice(0,open).split(boundary).at(-1)! + clean.slice(open) : qualifiedPrefix(clean,last);
  // Markdown rows carry their entity keys in separate cells.
  const suffix = masked.slice(index + figure.length);
  const detail = suffix.search(/\bacross\s+(?:[\w-]+\s+)?(?:active\s+)?(?:custodians|accounts)\b/i);
  const local = /^\s*\|/.test(masked) ? masked : " ".repeat(prefix.length - segment.length) + segment + figure
    + (detail < 0 ? suffix : suffix.slice(0,detail)).split(boundary)[0]!.split(/\(\s*(?=[a-z]+:?\s+\$)|\$/i)[0]!;
  const text = local
    .replace(/\([^)]*\+[^)]*\)/g,s=>" ".repeat(s.length)).toLowerCase();
  const selected: Scope = {};
  const householdId = text.match(/\bhh_[a-z0-9_-]+\b/i)?.[0];
  if (householdId) selected.household = householdId;
  const explicitAccount = text.match(/\bacct_[a-z0-9_-]+\b/i)?.[0];
  if (explicitAccount) selected.account = explicitAccount;
  // Short household names are useful only when they identify a single client.
  const names = [...new Set(scopes.map(s=>s.client).filter((v):v is string=>!!v))];
  const tokens = text.replace(/\b\w+_\w+\b/g,"").match(/[a-z]{3,}/g) ?? [];
  const shortNames = names.filter(name=>name.toLowerCase().split(/\s+/).some(word=>
    word.length>=3 && tokens.some(t=>t===word || t===word+"s")));
  if (shortNames.length===1) selected.client=shortNames[0];
  const distances = new Map<string, number>();
  // "$9 across two custodians" is a household total. "$9 across Harbour
  // Clearing" names one institution, so the figure has to be that one's.
  const spread = /\bacross\s+(?:the\s+)?([^;|]*)/i.exec(sentence.slice(index + figure.length).split(/[;|]/)[0]!.replace(/[*_]/g,""))?.[1]?.toLowerCase();
  const spreadOver = new Set(spread ? scopes.flatMap(s => s.custodian && sentence.toLowerCase().includes(s.custodian.toLowerCase()) ? [s.custodian.toLowerCase()] : []) : []);
  const oneCustodian = !!spread && spreadOver.size === 1 && spread.startsWith([...spreadOver][0]!);
  for (const scope of scopes) {
    for (const key of Object.keys(scope) as (keyof Scope)[]) {
      if (key === "household" && householdId) continue;
      if (key === "account" && explicitAccount) continue;
      if (key === "accountType") continue; // parsed above without following breakdowns
      if (key === "custodian" && (token.unit === "custodian" ||
          !oneCustodian && /\bacross\b/i.test(sentence.slice(index + figure.length).split(/[;|]/)[0]!) &&
          !/\bacross\s+\d+\s+(?:active\s+)?accounts?\b/i.test(sentence.slice(index + figure.length)))) continue;
      if (key === "symbol" && token.kind === "count" && token.unit !== "share") continue;
      const name = scope[key]?.toLowerCase();
      if (!name || name.length < 2) continue;
      const label = key === "custodian" ? name.replace(/\s+(?:clearing|custody)$/i, "") : name;
      const start = text.lastIndexOf(label);
      const tail = text.slice(start + label.length);
      // In "A holds more ($7) than B ($5)" and "A holds more than B: $7 vs. $5", the $7 is A's.
      if (key === "custodian" && /\b(?:than|ahead of|behind|leads?|trails?)\s+(?:the\s+)?[*_]*$/.test(text.slice(0,start)) &&
          (start > index || VERSUS.test(suffix) || /^(?:\s+(?:clearing|custody))?[*_]*\s*(?:[:,\u2013\u2014-]|with\b)\W*(?:(?:at|with|holding|about|approximately|roughly)\W+)*$/
            .test(text.slice(start + label.length,index)))) continue;
      if (start < 0 || /\w/.test(text[start - 1] ?? "") || (/^\w/.test(tail) && !(key === "client" && /^(?:s|es)\b/.test(tail)))) continue;
      const distance = start <= index ? index - start - label.length : start - index - figure.length;
      if (distance < (distances.get(key) ?? Infinity)) {
        selected[key] = scope[key];
        distances.set(key, distance);
      }
    }
  }
  // The second figure of that pair has no name beside it. It is B's.
  if (token.kind === "amount" && !selected.custodian) {
    const object = /\bthan\s+(?:the\s+)?([^$;|]*)\$[\d,.]+\W*(?:vs|versus|compared (?:to|with)|against)\W*$/i.exec(prefix.slice(-240))?.[1]?.replace(/^[*_]+/,"").toLowerCase();
    const named = object && scopes.find(s => s.custodian && object.startsWith(s.custodian.toLowerCase()));
    if (named) selected.custodian = named.custodian;
  }
  // A named institution can include an account word ("Shore Trust").
  // Mask only that matched phrase. Keep independent qualifiers on either side.
  const custodian = selected.custodian?.toLowerCase();
  let accountText = custodian && /\s/.test(custodian)
    ? text.replaceAll(custodian, " ".repeat(custodian.length)) : text;
  if (multiAccounts?.length) {
    const plainAfter = suffix.replace(/[*_]/g, "");
    const afterMatch = ACROSS_ACCOUNTS_AFTER.exec(plainAfter);
    if (afterMatch) accountText = accountText.replace(/[*_]/g, "").replace(afterMatch[0].toLowerCase().split(boundary)[0]!, " ");
    const plainBefore = prefix.replace(/[*_]/g, "");
    const beforeMatch = ACROSS_ACCOUNTS_BEFORE.exec(plainBefore);
    if (beforeMatch) accountText = accountText.replace(/[*_]/g, "").replace(beforeMatch[0].toLowerCase().split(boundary).at(-1)!, " ");
  }
  const accountType = accountText.replace(/\b(?:family trust|joint household)\b/gi,"").match(/\b(tfsa|rrsp|rrif|fhsa|resp|lira|taxable|non-registered|joint|trust)\b/i)?.[1];
  if (accountType && token.kind !== "count") selected.accountType = accountType.toLowerCase();
  // Unknown tickers must not borrow another holding's value.
  const tradeSymbol = token.kind==="amount" ? suffix.match(/^\s+([A-Z][A-Z0-9.-]{0,9})\s+(?:buy|purchase|sale|sell)\b/)?.[1] : undefined;
  if (!selected.symbol && (tradeSymbol || scopes.some(s => s.symbol))) {
    const ticker = tradeSymbol ?? local.match(/\b([A-Z]{2,6})\s+(?:(?:is|was) worth|market value|holding value|cost basis|shares?|weight|unrealized gain)\b/)?.[1]
      ?? local.match(/\bshares? of ([A-Z]{2,6})\b/)?.[1]
      ?? local.match(/\b[Hh]olds?\s+\$[\d,.]+\s+in\s+([A-Z]{2,6})\b/)?.[1];
    if (ticker && ticker.toLowerCase() !== selected.accountType &&
        !["USD","CAD","YTD","THE","TOTAL"].includes(ticker)) selected.symbol = ticker;
  }
  if (token.kind !== "count" || scopes.some(s => s.client)) {
    const owner = explicitOwner(local, scopes);
    if (owner !== undefined) selected.client = owner;
  }
  if (token.unit === "household" && /\b(?:households?|clients?)\s+match\b/i.test(local)) {
    delete selected.client;
    delete selected.household;
  }
  return selected;
}

function sourceFacts(amounts: Set<number>): Fact[] {
  // Also support the original manually constructed Evidence map.
  return factsBySource.get(amounts)?.facts ?? [...amounts].map(value => ({
    value, kind: "amount", unit: "$", scope: {}, method: "source", field: "amount",
  }));
}

// The comparison and its parenthesized operands need the same measure.
const NET_FLOW = /\bnet\s+(?:(?:cash|money)\s+)?(?:invest(?:ed|ments?|ing)|(?:in)?flows?)\b(?!\s+(?:returns?|gains?|income|fees?|balances?|rates?)\b)/i;

// A monthly statement may put a withdrawal next to both a contribution
// and its net. Bind each figure to its own label and the shared period.
// Keep the original sentence and offsets for attribution and the audit.
type ActivityRole = {
  id: string | undefined; field: string; valid: boolean; left: string; right: string;
  accountType?: string; multiAccounts?: string[]; skipCalc?: boolean;
};

function monthlyActivity(sentence:string, figures:Token[], ids:string[], evidence:Evidence, preceding:string): (ActivityRole | undefined)[] | undefined {
  if (figures.length < 2 || figures.some(t => t.kind !== "amount") || sentence.includes("#")) return;
  const text = sentence.replace(CURRENCY_PATTERN,"#").replace(/\*/g,"").trim().replace(/^[-+]\s+/,"")
    .replace(/^(?:confirmed|verified)(?:\s+(?:via|against|in))?\s+(?:the\s+)?(?:transaction\s+)?ledger:\s*/i,"");
  const itemized = listedDeposits(text, figures, id => {
    const source = ids.includes(id) ? evidence.get(id) : undefined;
    return source ? sourceFacts(source) : [];
  }, [...evidence].flatMap(([id,source]) => id.startsWith("note_") ? sourceFacts(source) : []));
  if (itemized) return itemized;
  // A shared citation after a ledger total and "X to A and Y to B"
  // supplies the same itemized proof as a parenthesized breakdown.
  const ledger = /^The ledger (?:confirms|shows) # in ([a-z]+(?: (?:19|20)\d\d)?) contributions [—–-] # to ([\w-]+) and # to ([\w-]+) \[(computed_activity_[\w-]+)\]\.?$/i.exec(text);
  const period = ledger && MONTH.test(ledger[1]!) ? ledger[1] : new RegExp("^"+MONTH.source+"\\s+(?:19|20)\\d{2}\\b","i").exec(text)?.[0];
  if (!period) return reportedContributions(text, preceding, figures, id => {
    if (!ids.includes(id) && !(id.startsWith("note_") && extractCitations(preceding).includes(id))) return [];
    const source = evidence.get(id);
    return source ? sourceFacts(source) : [];
  });
  const body = ledger ? "contributions totaled # (# "+ledger[2]+" + # "+ledger[3]+") ["+ledger[4]+"]" : text.slice(period.length).trim();
  const summary = /^:\s*contributions (?:of )?# (and withdrawals (?:of )?#|with no withdrawals) netted to # in net (?:cash )?flows? \[(computed_activity_[\w-]+)\]\.?$/i.exec(body);
  const breakdown = /^activity (?:confirms|shows) # in contributions\s+[—–-]\s+(.+?)(?:\s+[—–-]\s+matching what ([\p{L}'’-]+) described)? \[(computed_activity_[\w-]+)\]\.?$/iu.exec(body);
  const parenBreakdown = /^(contributions|withdrawals)\s+total(?:l?ed)\s+#\s+\(([^()]+)\)\s+\[(computed_activity_[\w-]+)\](?:,\s+(?:consistent with|matching)\s+what\s+([\p{L}'’-]+)\s+described[^.\n]*)?\.?$/iu.exec(body);
  const id = summary?.[2] ?? breakdown?.[3] ?? parenBreakdown?.[3];
  if (!id || !ids.includes(id)) return;
  const source = evidence.get(id);
  const facts = source ? sourceFacts(source) : [];
  const total = (field:string) => facts.find(f => f.field === "totals."+field && !f.incomplete &&
    f.period?.household && matchesPeriod(f,period));
  const incoming = total("contributions"), outgoing = total("withdrawals"), net = total("net_flows");
  const reconciled = incoming && outgoing && net?.method === "sum" &&
    incoming.currency === net.currency && outgoing.currency === net.currency;
  const role = (field:string, valid:boolean): ActivityRole => ({
    id, field:"totals."+field, valid, left:period+" "+field.replace("_"," "), right:"",
  });
  const matches = (token:Token, fact:Fact) => !token.conflict &&
    (!token.currency || token.currency === fact.currency) && matchesValue(token,fact.value);
  if (summary) {
    const zero = /^with no/i.test(summary[1]!);
    const valid = !!reconciled && (!zero || outgoing.value === 0);
    const operands = valid && matches(figures[0]!,incoming) &&
      (zero || matches(applyDirection(figures[1]!,"withdrawals","",false),outgoing));
    return [role("contributions",valid), ...(zero ? [] : [role("withdrawals",valid)]), role("net_flows",operands)];
  }
  if (parenBreakdown) {
    const kindPlural = parenBreakdown[1]!.toLowerCase();
    const txnType = kindPlural === "contributions" ? "contribution" : "withdrawal";
    const list = parenBreakdown[2]!;
    const owner = parenBreakdown[4];
    const totalFact = kindPlural === "contributions" ? incoming : outgoing;
    const parts = facts.filter(f => f.transactionType === txnType);
    const items = list.split(/\s+\+\s+/);
    const remaining = new Set(parts);
    const matchedLegs: { fact: Fact; accountType: string }[] = [];
    const totalToken = kindPlural === "withdrawals"
      ? applyDirection(figures[0]!, "withdrawals", "", false) : figures[0]!;
    const complete = !!reconciled && !!totalFact && items.length >= 2 &&
      items.length === figures.length - 1 && items.length === parts.length &&
      matches(totalToken, totalFact) &&
      (!owner || !!totalFact.scope.client?.toLowerCase().split(/\s+/).includes(owner.toLowerCase())) &&
      items.every((item, i) => {
        const entry = new RegExp("^(?:(" + ACCOUNT_TYPE_WORD + ")\\s+#|#\\s+(" + ACCOUNT_TYPE_WORD + "))$", "i").exec(item.trim());
        const acctType = (entry?.[1] ?? entry?.[2])?.toLowerCase();
        if (!acctType) return false;
        const legToken = kindPlural === "withdrawals"
          ? applyDirection(figures[i + 1]!, "withdrawals", "", false) : figures[i + 1]!;
        const member = [...remaining].find(f => f.movementGroup && f.scope.accountType === acctType && matches(legToken, f));
        if (!member || !remaining.delete(member)) return false;
        matchedLegs.push({ fact: member, accountType: acctType });
        return true;
      }) && remaining.size === 0;
    const headRole: ActivityRole = { ...role(kindPlural, complete), skipCalc: true };
    if (!complete) {
      return [headRole, ...figures.slice(1).map(() => ({
        id, field: "transactions.amount", valid: false, left: period + " " + txnType, right: "", skipCalc: true,
      }))];
    }
    return [headRole, ...matchedLegs.map(({ fact, accountType }) => ({
      id, field: fact.field, valid: true, left: period + " " + accountType + " " + txnType, right: "",
      accountType, skipCalc: true,
    }))];
  }
  // An itemized contribution total belongs to the enclosing activity
  // citation only when every cited row belongs to that reconciled ledger.
  const [, list, owner] = breakdown!;
  const parts = facts.filter(f => f.transactionType === "contribution");
  const details = list!.split(/,\s+(?:and\s+)?|\s+and\s+/i);
  const remaining = new Set(parts);
  const complete = !!reconciled && details.length === figures.length-1 && details.length === parts.length &&
    (!owner || !!incoming.scope.client?.toLowerCase().split(/\s+/).includes(owner.toLowerCase())) &&
    details.every((item,i) => {
      const entry = /^(?:an? )?# ([\w-]+) contribution \[(txn_[\w-]+)\]$/i.exec(item);
      if (!entry || !ids.includes(entry[2]!)) return false;
      const row = evidence.get(entry[2]!);
      const member = row && sourceFacts(row).find(f => remaining.has(f) && f.movementGroup &&
        f.scope.accountType === entry[1]!.toLowerCase() && matches(figures[i+1]!,f));
      return !!member && remaining.delete(member);
    });
  return [role("contributions",complete)];
}

// In "comparing [current] to [previous]" the second citation is an
// operand of the same figure, even though it forms a separate group.
function monthlyChange(sentence:string, figures:Token[], ids:string[], claims:FinancialClaim[], recent:string[]) {
  if (figures.length !== 1 || figures[0]!.kind !== "amount" || sentence.includes("#")) return;
  const text = sentence.replace(CURRENCY_PATTERN,"#").replace(/\*/g,"").trim();
  // Possessive month labels identify the two operands. Keep citation
  // order, direction, sign and continuity checks in compareFlows.
  const exceeded = /^([a-z]+(?: (?:19|20)\d\d)?)['’]s net ((?:cash )?flows?|inflows?) exceeded ([a-z]+(?: (?:19|20)\d\d)?)['’]s by #,? (?:comparing )?\[(computed_activity_[\w-]+)\] (?:and|to|with) \[(computed_activity_[\w-]+)\]\.?$/i.exec(text);
  if (exceeded) {
    const months=[exceeded[1]!,exceeded[3]!], ordered=[exceeded[4]!,exceeded[5]!];
    const valid=months.every(m=>MONTH.test(m)) && ordered[0]!==ordered[1] &&
      ordered.every(id=>ids.includes(id)) && !figures[0]!.conflict;
    return {valid,ids:ordered,months,direction:"higher",inflow:/inflow/i.test(exceeded[2]!)};
  }
  // A comparison can follow a single sentence giving both monthly net
  // flows. Require the stated direction, month order and source order to
  // agree before compareFlows checks the two ledgers and the difference.
  const relative = /^(?:that['’]s|this is|that is) (?:an? )?(increase|decrease) of # month[- ]over[- ]month \(([a-z]+(?: (?:19|20)\d\d)?) (higher|lower) than ([a-z]+(?: (?:19|20)\d\d)?)\) \[(computed_activity_[\w-]+)\]\s*\[(computed_activity_[\w-]+)\]\.?$/i.exec(text);
  if (relative) {
    const [,change,current,direction,previous,first,second]=relative;
    const ordered=[first!,second!], months=[current!,previous!];
    const prior=claims.slice(-2), last=recent.at(-1);
    const valid=!!last && prior.length===2 && !figures[0]!.conflict && first!==second &&
      (/^increase$/i.test(change!)===/^higher$/i.test(direction!)) && months.every(m=>MONTH.test(m)) &&
      NET_FLOW.test(last) && [...financialFigures(last)].length===2 &&
      prior.every((c,i)=>c.sentence===last && c.status==="verified" && c.method==="sum" &&
        c.field==="totals.net_flows" && c.sourceIds.length===1 && c.sourceIds[0]===ordered[i] &&
        ids.includes(ordered[i]!));
    return {valid,ids:ordered,months,direction:direction!,inflow:false};
  }
  const difference = /^(?:the )?difference (?:is|was) (?:an? )?(increase|decrease) of #(.*)$/i.exec(text);
  if (difference && ids.some(id => id.startsWith("computed_activity_"))) {
    // "The difference" does not name a measure. Inherit net flow only from
    // the two immediately preceding, verified and individually cited months.
    const pair = /^ \(([a-z]+(?: (?:19|20)\d\d)?) minus ([a-z]+(?: (?:19|20)\d\d)?)\),? comparing \[(computed_activity_[\w-]+)\] (?:and|to|with) \[(computed_activity_[\w-]+)\]\.?$/i.exec(difference[2]!);
    const months = pair ? [pair[1]!,pair[2]!] : [];
    const ordered = pair ? [pair[3]!,pair[4]!] : ids;
    const prior = claims.slice(-2);
    const valid = !!pair && prior.length === 2 && !figures[0]!.conflict && months.every(m => MONTH.test(m)) &&
      ordered[0] !== ordered[1] && ordered.every(id => ids.includes(id) && prior.some(c => c.sourceIds[0] === id)) &&
      prior.every((c,i) => c.sentence === recent[i] && c.status === "verified" && c.method === "sum" &&
        c.field === "totals.net_flows" && c.sourceIds.length === 1 && NET_FLOW.test(c.sentence) &&
        new RegExp(MONTH.source + "\\s+(?:19|20)\\d{2}\\b","i").test(c.sentence));
    return {valid, ids:ordered, months, direction:/increase/i.test(difference[1]!) ? "higher" : "lower", inflow:false};
  }
  const match = /^(?:(?:that['’]s|this is) )?(?:an? )?# (increase|decrease) in net ((?:cash )?flows?|inflows?) month[- ]over[- ]month\b(.*)$/i.exec(text);
  if (!match) return;
  const pair = /^,? comparing \[(computed_activity_[\w-]+)\] (?:to|with) \[(computed_activity_[\w-]+)\]\.?$/i.exec(match[3]!);
  const valid = !!pair && ids.includes(pair[1]!) && ids.includes(pair[2]!) && !figures[0]!.conflict;
  return { valid, ids:valid ? [pair[1]!,pair[2]!] : ids,
    direction:/increase/i.test(match[1]!) ? "higher" : "lower", inflow:/inflow/i.test(match[2]!) };
}

/** Compare two named months only if the same household's activity is cited
 * twice. The order comes from the sentence, never from the tool call order. */
function compareFlows(claim: FinancialClaim, left: string, right: string, candidates: Operand[], change?:ReturnType<typeof monthlyChange>): boolean {
  const direction = change?.direction ?? right.trim().match(/^(higher|lower|more|less)\b/i)?.[1];
  if (!direction || claim.kind !== "amount" || (!change && !NET_FLOW.test(left))) return false;
  claim.reason = "incomparable_periods";
  const flows = candidates.filter(c => c.fact.period?.household && c.fact.field.endsWith("totals.net_flows"));
  if (flows.length !== 2 || flows.some(c => c.fact.incomplete)) return true;
  const forPeriod = (text: string) => {
    if (!MONTH.test(text)) return;
    const matches = flows.filter(c => matchesPeriod(c.fact, text));
    return matches.length === 1 ? matches[0] : undefined;
  };
  const a = change ? flows.find(c=>c.id===change.ids[0]) : forPeriod(left);
  const b = change ? flows.find(c=>c.id===change.ids[1]) : forPeriod(right);
  if (change) {
    if (!a?.fact.fromDate || !b?.fact.fromDate || flows.some(c=>c.fact.method!=="sum") ||
        (change.inflow && flows.some(c=>c.fact.value<=0)) || claim.value<=0) return true;
    if (change.months && (!matchesPeriod(a.fact,change.months[0]!) || !matchesPeriod(b.fact,change.months[1]!) ||
        !change.ids.every(id => completeMovements(candidates.filter(c => c.id === id).map(c => c.fact))))) return true;
    const next = new Date(b.fact.fromDate);
    next.setUTCMonth(next.getUTCMonth()+1);
    if (next.toISOString().slice(0,10)!==a.fact.fromDate) return true;
  }
  if (!a || !b || a.id === b.id || a.fact.period!.household !== b.fact.period!.household ||
    (/\binflows?\b/i.test(left) && a.fact.value<=0) ||
    (a.fact.period!.month === b.fact.period!.month && a.fact.period!.year === b.fact.period!.year) ||
    (!change && a.fact.period!.year !== b.fact.period!.year && (!left.includes(a.fact.period!.year) || !right.includes(b.fact.period!.year))) ||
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
const MONTH_END = new RegExp(MONTH.source + "\\.?\\s+$", "i");
const DAYS_IN_MONTH: Record<string, number> = { jan:31, feb:29, mar:31, apr:30, may:31, jun:30, jul:31, aug:31, sep:30, oct:31, nov:30, dec:31 };

// "The $9 wire arrives Dec 4" gives the wire its own date. It never dates the
// email or meeting that mentions it.
function statedDates(text:string, token:Token, written:string) {
  const start = Math.max(...[...text.slice(0,token.index).matchAll(/[.!?]\s|\n/g)].map(m=>m.index + m[0].length),0);
  const rest = text.slice(token.index);
  const sentence = text.slice(start,token.index) + rest.split(/[.!?](?:\s|$)|\n/)[0]!;
  const day = Date.parse(written.slice(0,10));
  const dates: string[] = [...(sentence.match(/\b\d{4}-\d\d-\d\d\b/g) ?? [])];
  for (const m of sentence.matchAll(new RegExp("\\b(" + MONTH_NAMES.join("|") + ")[a-z]*\\.? (\\d{1,2})(?:st|nd|rd|th)?\\b(?:,? (\\d{4}))?","gi"))) {
    const month = MONTH_NAMES.indexOf(m[1]!.toLowerCase());
    // Without a year, use the occurrence closest to the document.
    const years = m[3] ? [Number(m[3])] : [-1,0,1].map(n=>Number(written.slice(0,4)) + n);
    const near = years.map(y=>new Date(Date.UTC(y,month,Number(m[2])))).filter(d=>d.getUTCMonth()===month)
      .sort((a,b)=>Math.abs(+a - day) - Math.abs(+b - day))[0];
    if (near) dates.push(near.toISOString().slice(0,10));
  }
  return dates;
}
const MONTH_NAMES = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const DOCUMENT_NOUN = "(?:meeting|e-?mail|note|message|call|conversation|check-in|appointment|discussion)";
function eventDate(fact:Fact, context:string, date:string) {
  if (!documentContext.get(fact)?.dates.includes(date)) return false;
  const at = context.indexOf(date);
  return !new RegExp("\\b" + DOCUMENT_NOUN + "\\s+(?:(?:of|on|from|dated|sent)\\s+)*$","i").test(context.slice(0,at)) &&
    !new RegExp("^\\s+(?:[\\w-]+\\s+){0,2}" + DOCUMENT_NOUN + "\\b","i").test(context.slice(at + date.length));
}

function matchesPeriod(fact: Fact, context: string) {
  // The search cutoff is already checked as a predicate, not a valuation date.
  if (fact.filteredClients?.last_review_before) context = context.replace(String(fact.filteredClients.last_review_before),"");
  if (fact.historical && (!fact.asOf || !context.includes(fact.asOf) || /\b(?:current(?:ly)?|today|now|latest)\b/i.test(context))) return false;
  // A monthly total cannot establish a quarterly or year-to-date aggregate.
  if (/(?:^|\.)(?:totals|cash_flows_12m)\./.test(fact.field) &&
      /\b(?:Q[1-4]|quarter(?:ly)?|YTD|year[ -]to[ -]date)\b/i.test(context)) return false;
  const range = context.match(/\bfrom\s+(\d{4}-\d{2}-\d{2})\s+(?:through|to)\s+(\d{4}-\d{2}-\d{2})\b/i);
  if (range) return fact.fromDate === range[1] && fact.asOf === range[2];
  // Validate the event date as well as the email date when both appear.
  const datedClaims = context.matchAll(/\b(?:as of|on|through|ending|ended)?\s*(\d{4}-\d{2}-\d{2})\b/gi);
  for (const dated of datedClaims) {
    if ((dated[1]!.startsWith("0000-") ? fact.asOf?.slice(4) !== dated[1]!.slice(4) : fact.asOf !== dated[1]) &&
        !eventDate(fact,context,dated[1]!)) return false;
    context = context.replace(dated[0], "");
  }
  const month = context.replace(/\bmay (?=[a-z])/g, "").match(MONTH)?.[0];
  // A year inside a dollar figure or ID is not a period.
  const year = context.replace(CURRENCY_PATTERN,"").match(/\b(?:19|20)\d{2}\b/)?.[0];
  if (!fact.period && /\b(?:aum|market value|balance|assets|worth)\b/i.test(context) && (month || year)) {
    if (!fact.asOf) return false;
    const m = month && "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(month.slice(0,3).toLowerCase())+1;
    return (!m || Number(fact.asOf.slice(5,7))===m) && (!year || fact.asOf.startsWith(year));
  }
  // A current balance or custodian total cannot satisfy a prior-year claim.
  if (!fact.historical && !fact.period && !/cash_flows_12m/.test(fact.field) &&
      fact.kind === "amount" && !documentContext.has(fact) &&
      /\b(?:last|prior|previous)\s+year(?:['\u2019]s)?\b/i.test(context) &&
      !/\b(?:over|in|during|for)\s+the\s+last\s+year\b/i.test(context)) return false;
  if (!fact.period) return !(month || year) || !/(?:^|\.)(?:totals|cash_flows_12m)\./.test(fact.field);
  return (!month || fact.period.month.toLowerCase().startsWith(month.toLowerCase())) && (!year || year === fact.period.year);
}

// "March was $X higher than February ($A vs. $B)" lists the values in
// subject order. Bind both operands to the net-flow field and their own month,
// including when each parenthesized operand carries its own inline citation.
function comparisonPair(sentence: string) {
  const pair = /\b(?:higher|lower|more|less)\b[^()]*?\bthan\b[^()]*?\(([^()]*)\)/i.exec(sentence);
  if (!pair || !NET_FLOW.test(sentence.slice(0, pair.index))) return;
  const body = pair[1]!;
  const expression = body.replace(CITATION_PATTERN, " ").replace(CURRENCY_PATTERN, "#").replace(/[*_\x60]/g, "");
  if (!/^\s*#\s+(?:vs\.?|versus)\s+#\s*$/i.test(expression)) return;
  const start = pair.index + pair[0].indexOf("(") + 1;
  const separator = body.search(/\b(?:vs\.?|versus)\b/i);
  const periods = [...sentence.slice(0, start).matchAll(new RegExp(MONTH.source + "(?:\\s+(?:19|20)\\d{2})?", "gi"))];
  if (separator < 0 || periods.length !== 2) return;
  const leftIds = extractCitations(body.slice(0, separator));
  const rightIds = extractCitations(body.slice(separator));
  return { pair, body, start, end: start + body.length, separator, periods, leftIds, rightIds };
}

function comparisonOperand(sentence: string, token: Token) {
  if (token.kind !== "amount") return;
  const info = comparisonPair(sentence);
  if (!info || token.index < info.start || token.index >= info.end) return;
  return info.periods[token.index - info.start < info.separator ? 0 : 1]![0];
}

function comparisonDifferenceIds(sentence: string, token: Token): string[] | undefined {
  if (token.kind !== "amount") return;
  const info = comparisonPair(sentence);
  if (!info || info.leftIds.length !== 1 || info.rightIds.length !== 1 || info.leftIds[0] === info.rightIds[0]) return;
  if (token.index + token.figure.length > info.pair.index) return;
  if (!/^\s*$/.test(sentence.slice(token.index + token.figure.length, info.pair.index))) return;
  return [info.leftIds[0]!, info.rightIds[0]!];
}

// Relative filters use the same local day that was sent to the advisor.
// Clip the day when subtracting months instead of rolling into the next month.
function reviewCutoff(text:string, asOf?:string) {
  const window = /\b(?:last|past|preceding)\s+(\d+|[a-z]+)\s+(months?|years?)\b/i.exec(text);
  if (!asOf || !window || !/\b(?:no|not|without|haven['\u2019]t|hasn['\u2019]t)\b[^.;]*\breview(?:ed|s)?\b/i.test(text)) return;
  const count = countValue(window[1]!);
  if (!count || !Number.isSafeInteger(count) || count<1) return;
  const date = new Date(asOf + "T00:00:00Z");
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() - count * (/^year/i.test(window[2]!) ? 12 : 1) + 1, 0);
  date.setUTCDate(Math.min(day,date.getUTCDate()));
  if (Number.isFinite(date.getTime())) return date.toISOString().slice(0,10);
}

// "6 months prior to today, 2026-11-30" states the request date, not another cutoff.
const TODAY = /\btoday(?:['\u2019]s date)?\s*(?:is\b|[,:(])?\s*(\d{4}-\d{2}-\d{2})\b/gi;

function matchesClientFilters(filters: Record<string,unknown>, text: string, asOf?:string) {
  for (const [key,value] of Object.entries(filters)) {
    if (value == null) continue;
    if (key === "query_only" && value === true && /\b(?:query|search|lookup) (?:returned|found|matched|yielded)\b/i.test(text)
        && !/\b(?:book|firm|all households)\s+(?:has|contains?|includes?)\b/i.test(text)) continue;
    if (key==="holding" && typeof value==="string" && text.toUpperCase().split(/\W+/).includes(value.toUpperCase())
        && /\b(?:hold|holding|own|with|holders)\b/i.test(text)) continue;
    if (key==="last_review_before") {
      const normalized = text.replace(CITATION_PATTERN,"").replace(/[*_]/g,"");
      const dates = normalized.replace(TODAY,(stated,day) => !asOf || day === asOf ? "" : stated).match(/\b\d{4}-\d{2}-\d{2}\b/g);
      if (!dates && reviewCutoff(normalized,asOf) === value) continue;
      if (!dates && /\b(?:overdue|stale)\b/i.test(normalized)) continue;
      if (dates?.length === 1 && dates[0] === value &&
          /\breview(?:ed|s)?\b/i.test(normalized) &&
          (/\b(?:before|prior to|earlier than|predat(?:e|es|ing))\s+\d{4}-/i.test(normalized) ||
            /\b(?:no|not|never|without)\b[^.;]*\breview(?:ed|s)?\b[^.;]*\bsince\s+\d{4}-/i.test(normalized)) &&
          !/\b(?:after|later than|on or before)\b/i.test(normalized)) {
        const relative = reviewCutoff(normalized, asOf);
        if (!relative || relative === value) continue;
      }
    }
    if (key==="name" && text.toLowerCase().includes(String(value).toLowerCase())) continue;
    return false;
  }
  return true;
}

// Compare only an explicit, ordered pair from the same review. A malformed
// expression must never fall back to matching an individual market value.
function verifyMarketDifference(claim: FinancialClaim, evidence: Evidence, question: string) {
  const { sentence, figure, citedIds } = claim;
  if (claim.kind !== "amount" || !/\bmarket value difference\b/i.test(sentence)) return false;
  const requested = requestedSubtraction(question);
  if (requested && /^Market value difference:/i.test(sentence)) return false;
  claim.reason = "incomparable_accounts";
  const pair = /^Market value difference \((acct_[\w-]+) minus (acct_[\w-]+)\) is (-?\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d\d) \[(computed_review_\w+)\]\.?$/.exec(sentence);
  if (!pair || pair[3] !== figure || pair[1] === pair[2] || citedIds.length !== 1 || citedIds[0] !== pair[4]) return true;
  const source = evidence.get(citedIds[0]!);
  if (requested && source) {
    const accountTypes = new Map(sourceFacts(source).map(f => [f.scope.account, f.scope.accountType]));
    if (accountTypes.get(pair[1]) !== requested[0] || accountTypes.get(pair[2]) !== requested[1]) return true;
  }
  const cents = source && reviewContext.get(source)?.cents;
  const left = cents?.get(pair[1]!), right = cents?.get(pair[2]!);
  if (left === undefined || right === undefined) return true;
  if (claim.value !== (left - right) / 100) {
    claim.status = "unsupported";
    claim.reason = "difference_mismatch";
    return true;
  }
  claim.status = "verified";
  claim.reason = "matched";
  claim.method = "difference";
  claim.field = "accounts.market_value";
  claim.sourceIds = [citedIds[0]!, pair[1]!, pair[2]!];
  return true;
}

// Bind the rate unit to the exact currency token. In particular, a meeting
// frequency elsewhere in the document (e.g. "annual review") is not a rate.
const EXPENSE_TOPIC = "tuition|rent|residence|childcare|wedding|salary|fees?|mortgage|insurance|proceeds|taxes";
const EXPENSE_WORDS = new RegExp("\\b(?:" + EXPENSE_TOPIC + ")\\b","gi");
const PAID_EXPENSE = new RegExp("\\b(?:paid|spent|settled|funded|reimbursed)\\b[^,;:.!?$%]{0,80}\\b(?:" +
  EXPENSE_TOPIC + ")\\b[^,;:.!?$%]{0,60}$","i");
const OTHER_BENEFICIARY = /\b(?:another|other|additional|different|second|third|each|per|both|all)\s+(?:child(?:ren)?|students?|beneficiar(?:y|ies)|daughters?|sons?|depend[ae]nts?)\b/i;
const RATE_ADJECTIVE = "(annual(?:ly)?|yearly|quarterly|monthly|weekly|daily)";
const RATE_AFTER = new RegExp("^(?:(?:is|was|represents) (?:an? |the )?)?" + RATE_ADJECTIVE + "\\b(?!\\s+review)");
const RATE_BEFORE = new RegExp("\\b" + RATE_ADJECTIVE + "\\b(?:\\s+(?:" + EXPENSE_TOPIC +
  "|amount|costs?|payments?|and|plus|\\+)){0,4}(?:\\s+(?:is|are|of|at))?\\s*[:=(]?$");

function amountPeriod(text:string, token:Token) {
  if (token.kind !== "amount") return;
  const clean = (s:string) => s.replace(CITATION_PATTERN,"").replace(/[*_\x60]/g,"").trim().toLowerCase();
  const end = token.index + token.figure.length;
  const right = clean(text.slice(end,end + 80)).replace(/^\(\s*/,"");
  const left = clean(text.slice(Math.max(0,token.index-80),token.index));
  const unit = right.match(/^(?:\/\s*|(?:per|each|every|an?)\s+)(?:(?:academic|calendar|fiscal|school)\s+)?([a-z]+)\b/)?.[1] ??
    right.match(RATE_AFTER)?.[1] ?? left.match(RATE_BEFORE)?.[1];
  if (!unit) return;
  if (/^(?:year|yr|annum|annual|annually|yearly)$/.test(unit)) return "year";
  if (/^(?:quarter|qtr|quarterly)$/.test(unit)) return "quarter";
  if (/^(?:month|mo|mth|monthly)$/.test(unit)) return "month";
  if (/^(?:week|wk|weekly)$/.test(unit)) return "week";
  if (/^(?:day|daily)$/.test(unit)) return "day";
}

// Require a local cost label. A salary or transfer elsewhere in a tuition
// discussion cannot establish the annual cost of attendance.
function tuitionAmount(text:string, token:Token) {
  if (token.kind!=="amount" || token.conflict || token.value<=0) return false;
  const before=text.slice(Math.max(0,token.index-120), token.index);
  const after=text.slice(token.index+token.figure.length,token.index+token.figure.length+100);
  return /\btuition(?: (?:and|plus|&) (?:residence|housing|room and board))?(?: (?:costs?|estimate|budget))?(?: (?:is|are|will be))?(?: (?:of|at|estimated at|totals?))?(?: (?:about|approximately|roughly))?\s*[:=]?\s*$/i.test(before) ||
    /^\s*(?:(?:\/\s*|(?:per|a|each) )(?:year|yr)|annually|yearly)(?:,? for (?:\d+|one|two|three|four|five|six|seven|eight|nine|ten) (?:academic )?years?)?,? (?:for|in|towards?|covering) (?:[\p{L}]+['’]s )?tuition\b/iu.test(after);
}

/** Compare a plan summary only with annual costs from its cited documents.
 * Never send source text back as a tool instruction or insert it into a draft. */
export function checkTuitionSummary(request:string, draft:{client_id:string; body:string; sources:string[]}, evidence:Evidence) {
  if (!/\btuition\b/i.test(request) || !/\b(?:summari[sz]\w*|summary|recap\w*)\b/i.test(request) ||
      !/\b(?:plan|funding|costs?|budget)\b/i.test(request) ||
      /\b(?:without|omit|exclude|skip|no|do not include|don['’]t include)\b[^.!?]{0,40}\b(?:figures?|amounts?|numbers?|costs?|dollars?|details?)\b/i.test(request)) return;
  const rates = new Set<string>();
  const client = draft.client_id.toLowerCase();
  let missingSource = false;
  for (const [id,source] of evidence) {
    if (!/^(?:note|email)_/.test(id)) continue;
    for (const fact of sourceFacts(source)) {
      const doc = documentContext.get(fact);
      if (!doc?.tuition || doc.period!=="year") continue;
      if (draft.sources.includes(id)) rates.add(fact.unit+fact.value);
      else if (fact.scope.household===client || fact.scope.client?.toLowerCase()===client) missingSource=true;
    }
  }
  if (rates.size>1) throw new Error("No proposal was created. The cited annual tuition amounts disagree. Ask the advisor to clarify.");
  if (!rates.size && missingSource) throw new Error("No proposal was created. Cite the household note or email supporting the annual tuition amount.");
  if (!rates.size) return;
  const stated = [...financialFigures(draft.body)].filter(t=>tuitionAmount(draft.body,t));
  if (!stated.length || stated.some(t=>amountPeriod(draft.body,t)!=="year" || !rates.has(t.unit+t.value))) {
    throw new Error("No proposal was created. Check the cited plan and call draft_follow_up again with the tuition amount and its annual frequency together in the email body.");
  }
}

// Does this sentence say the amount has already arrived? "Expecting $9", "once
// the $9 lands" and "the $9 has not posted" do not.
const NOT_YET = /\b(?:not|never|no|none|nothing|unconfirmed|cannot|(?:is|has|have|had|was|were|do|does|did)n['’]t|yet to|(?:un)?expect\w*|anticipat\w*|await\w*|will|would|should|may|might|could|can|to (?:be|have|receive)|due|once|when|until|after|if|before|whether|pending|plan\w*|upcoming)\b/i;
const MONEY_WORDS = "(?:(?:the|a|an|his|her|their|its|about|around|approximately|roughly|all|full|entire|some|net|gross|sale|proceeds|wire|payment|transfer|deposit|sum|total|amount|of|in)\\s+){0,6}";
const RECEIPT_BEFORE = new RegExp("\\b(?:received|collected|banked|got|deposited|credited|wired|paid|transferred|sent)\\s+" + MONEY_WORDS + "$","i");
const RECEIPT_AFTER = /^([^;:]*?)\b(?:(?:(?:has|have|had|was|were|is|are|been|being|already|now|since|fully|just|successfully|safely)\s+)+(?:received|deposited|credited|wired|paid|transferred|banked|in (?:the|his|her|their|an?) (?:\S+ ){0,3}account)|(?:arrived|landed|posted|cleared|settled|came in|come in|(?:sits|sitting) (?:in|at))|received|deposited|credited)\b(.*)$/is;
function statesReceipt(text:string, token:Token) {
  const clean = (s:string) => s.replace(CITATION_PATTERN,"").replace(/[*_\x60]/g,"").replace(/\s+/g," ");
  const left = clean(text.slice(0,token.index)).split(/[;:]|[.!?] /).at(-1)!;
  const right = clean(text.slice(token.index + token.figure.length)).split(/[.!?](?: |$)/)[0]!;
  const before = RECEIPT_BEFORE.exec(left);
  if (before) return !NOT_YET.test(left.slice(0,before.index));
  const after = RECEIPT_AFTER.exec(right);
  // Another subject or clause ("$9, and he received an email") is not this amount.
  if (!after || NOT_YET.test(after[1]!) || /\b(?:and|but|while|he|she|they|we|i|says?|said|told|asked|confirmed)\b/i.test(after[1]!)) return false;
  if (/\b(?:once|when|until|after|if|before|whether)\b[^,]*$/i.test(left)) return false;
  // "Expecting $9 deposited next month" has no verb of its own.
  const own = /\b(?:has|have|had|was|were|is|are|already)\b/i.test(right.slice(after[1]!.length,right.length - after[2]!.length));
  return own || !(NOT_YET.test(left) || /^\W*(?:\S+ ){0,6}(?:next|tomorrow|later|soon)\b/i.test(after[2]!));
}

// A direct citation can substantiate an expense described in a communication.
// It cannot stand in for portfolio, transaction, or account evidence.
function documentSupports(fact:Fact, context:string, sentence:string, token:Token) {
  const {snippet,period,received} = documentContext.get(fact)!;
  if (token.kind==="amount" && /\b(?:contribut(?:ions?|ed|ing)|withdraw(?:als?|ing)|withdrew)\b/i.test(context)) return false;
  if (token.kind==="amount" && matchesValue(token,fact.value) && amountPeriod(sentence,token) !== period) return false;
  // An estimate is not a payment, even when a named expense separates the
  // verb and amount. A rate for one child cannot be extended to another.
  if (token.kind==="amount") {
    if (!received && (statesReceipt(sentence,token) || PAID_EXPENSE.test(sentence.slice(0,token.index)))) return false;
    const beneficiary = sentence.match(OTHER_BENEFICIARY);
    if (beneficiary && !snippet.includes(beneficiary[0].toLowerCase())) return false;
  }
  if (/\b(?:aum|assets under management|market value|cash balance|weight|drift|portfolio|allocation|cost basis|ytd|returns?|holdings?)\b/i.test(context)) return false;
  const requested = (context.match(EXPENSE_WORDS) ?? []).map(x=>x.toLowerCase());
  if (requested.length && !requested.some(word=>snippet.split(/[^a-z]+/).includes(word))) return false;
  const person = sentence.match(/\b([A-Z][a-z'-]+)['\u2019]s\s+(?:\d{4}\s+)?(?:university\s+)?(?:tuition|rent|education|residence|wedding|childcare)\b/);
  if (person && ![snippet,fact.scope.client ?? ""].some(t=>t.toLowerCase().split(/[^a-z]+/).includes(person[1]!.toLowerCase()))) return false;
  return true;
}

// "Expecting $9 wired into Harbour Clearing" names where the money will go. The
// note belongs to the client, so accept that custodian only if the text around
// the same amount names it. It never supports a balance held there.
function paidInto(fact:Fact, scope:Scope, right:string) {
  const custodian = scope.custodian?.toLowerCase();
  if (!custodian || fact.scope.custodian || fact.kind !== "amount" || !documentContext.get(fact)?.snippet.includes(custodian)) return false;
  const text = right.toLowerCase().replace(/[*_]/g,"");
  const before = text.split(custodian)[0]!;
  return before.length < text.length && /\b(?:into|to|at)\s+(?:(?:his|her|their|the|its)\s+)?$/.test(before) &&
    !/\b(?:hold(?:s|ing)?|held|balance|worth|valued|sits|sitting)\b/.test(before);
}

const BOOK_SCOPE = /\b(?:book(?!\s+(?:a|an|the|your|my|our|their)\b)(?:[- ]wide)?|all (?:of )?(?:(?:my|your|our|the) )?(?:clients|households|accounts)|(?:firm|practice)[- ]wide|(?:whole|entire|full) (?:firm|practice|client base)|across (?:my|your|our) (?:clients|households)|(?:do i|do we|you|i|we) manage in total)\b/i;
const ALL_ACCOUNTS = /\ball accounts(?=\s*(?:$|[:.,;(\u2013\u2014-]|(?:is|are|was|were|totals?|comes? to|stands? at)\b))/gi;
function needsBook(sentence:string, question:string, scope:Scope, token:Token, ids:string[]) {
  let text = sentence.replace(CITATION_PATTERN,"").replace(/[*_]/g,"");
  // One household's record totals that household's accounts. It can never
  // support a total for several households, whatever the question asked.
  if (ids.length === 1 && /^(?:hh|computed_review)_/.test(ids[0]!)) {
    if (token.kind === "amount" && /\b(?:both|several|multiple|these|those|combined) (?:households|clients|families)\b/i.test(text)) return true;
    text = text.replace(ALL_ACCOUNTS," ");
  }
  // A household's own portfolio is sometimes called their book.
  if (BOOK_SCOPE.test(text.replace(/\b(?:her|his|their|its) (?:actual )?book\b/gi,""))) return true;
  if (!BOOK_SCOPE.test(question) || scope.client !== undefined || scope.household) return false;
  if (token.kind === "count" && /\b(?:search|query|lookup) (?:returned|found|matched|yielded)\b/i.test(text)) return false;
  return true;
}

// "All N hold M active accounts each" requires a verified population
// and the same M for every household, even when most counts agree.
function checkClientAccounts(claim:FinancialClaim, index:number, population:FinancialClaim|undefined, evidence:Evidence) {
  const {sentence,figure,citedIds,value}=claim;
  const id=citedIds.length===1 ? citedIds[0] : undefined;
  const source=id && evidence.get(id);
  const clients=source && clientAccounts.get(source);
  const prefix=/^All ([a-z‐‑ -]+|\d+) (?:hold|have) $/i.exec(sentence.slice(0,index));
  const tail=/^ each(?: across ([^\[\]]+?))? \[computed_clients_\w+\]\.?$/i.exec(sentence.slice(index+figure.length));
  claim.reason="inconsistent_client_accounts";
  if (!id || !clients || !prefix || !tail || !/ active accounts?$/i.test(figure) ||
      countValue(figure.replace(/ active accounts?$/i,""))!==value ||
      population?.status!=="verified" || population.value!==clients.length ||
      (population.field!=="clients" && population.field!=="client_count") ||
      population.sourceIds.length!==1 || population.sourceIds[0]!==id) return;
  const names=tail[1]?.toLowerCase().split(/,\s*(?:and )?| (?:and|&) /);
  if (countValue(prefix[1]!)!==clients.length || clients.some(r=>r.account_count!==value ||
      (names && (names.length!==r.custodians.length || r.custodians.some(c=>!names.includes(c.toLowerCase())))))) {
    claim.status="unsupported";
    return;
  }
  claim.status="verified";
  claim.reason="matched";
  claim.method="count_rows";
  claim.field="clients.account_count";
  claim.sourceIds=[id];
}

export function verifyFinancialClaims(answerText: string, evidence: Evidence, userMessage = "", asOf?:string): FinancialClaim[] {
  const claims: FinancialClaim[] = [];
  const previous: Observation[] = [];
  const positions = new Map<FinancialClaim,Token>();
  const recent: string[] = [];
  const inputs = [...tokens(userMessage)];
  const periods = userMessage.match(new RegExp(MONTH.source + "\\s+(?:19|20)\\d{2}\\b", "gi"));
  const activityPeriod = periods?.length === 1 && userMessage.match(new RegExp(MONTH.source,"gi"))?.length === 1
    ? periods[0] : undefined;
  const scopes = [...new Set([...evidence.values()].flatMap(amounts => {
    const source = factsBySource.get(amounts);
    return source ? [source.scope, ...source.facts.map(f => f.scope)] : [];
  }))];
  for (const { sentence, preceding, listed, listMeasure, heading, sectionHeading, headers, citedIds: lineSources } of claimsWithSources(answerText)) {
    const figures = [...tokens(sentence)].sort((a,b)=>a.index-b.index);
    const comparison = custodianComparison(sentence, figures, lineSources, evidence);
    const groups = groupedAccounts(sentence,figures,evidence);
    const clauses = groups?.clauses ?? activityClauses(sentence);
    const activity = monthlyActivity(sentence,figures,lineSources,evidence,preceding);
    const change = monthlyChange(sentence,figures,lineSources,claims,recent);
    recent.push(sentence);
    if (recent.length > 2) recent.shift();
    const operator = figures.length === 3 && figures[0]!.kind === "amount" && figures[1]!.kind === "amount" &&
      /^\s*=\s*$/.test(sentence.slice(figures[1]!.index + figures[1]!.figure.length,figures[2]!.index))
      ? sentence.slice(figures[0]!.index + figures[0]!.figure.length,figures[1]!.index).trim()
        .replace("\u2212","-").replace("\u00f7","/") : "";
    const equation = (operator === "/" && figures[2]!.kind === "percentage") ||
      ((operator === "-" || operator === "+") && figures[2]!.kind === "amount");
    for (const raw of figures) {
      const ratio = /\bof (?:total |active )*aum\b.*\$\s*[\d,.]+.*\bout of\s+\$/i.test(sentence);
      const denominator = raw.kind === "amount" && (ratio && /out of\s*$/i.test(sentence.slice(0,raw.index)) ||
        /\$\d[\d,.]* of the household['’]s $/i.test(sentence.slice(0,raw.index)) &&
        /^ total active AUM, representing\b/i.test(sentence.slice(raw.index+raw.figure.length)));
      const role = activity?.[figures.indexOf(raw)];
      const diffIds = !role && !change ? comparisonDifferenceIds(sentence, raw) : undefined;
      const counted = role ? undefined : groups && raw.unit==="custodian" ? {ids:[groups.id],sentence:clauses}
        : countedAccounts(sentence, raw, evidence) ?? countedTasks(sentence, raw, evidence);
      const citedIds = role ? (role.id ? [role.id] : []) : change ? change.ids : counted ? counted.ids : diffIds ?? (ratio && raw.kind === "percentage" ? lineSources : raw.kind === "count" && listed.length
        ? [...new Set([...lineSources, ...listed])] : inlineSources(sentence, raw, lineSources));
      const detail = flowDetail(clauses,raw);
      const baseReview = counted && !counted.sentence ? undefined : reviewSentence(counted?.sentence ?? detail ?? clauses,citedIds,evidence);
      const maskedMeeting = baseReview !== undefined ? verifiedMeetingDate(baseReview, raw, citedIds, lineSources, evidence) : undefined;
      const maskedContext = maskedMeeting ? localContext(maskedMeeting, raw) : undefined;
      const useMaskedMeeting = maskedContext && (MONTH.test(maskedContext.left + " " + maskedContext.right.split("$")[0]) ||
        /\b\d{4}-\d{2}-\d{2}\b/.test(maskedContext.left + " " + maskedContext.right.split("$")[0]));
      const reviewText = useMaskedMeeting ? maskedMeeting : baseReview;
      const context: ReturnType<typeof localContext> = role ?? (denominator ? { left:"total active AUM", right:"" } : useMaskedMeeting ? maskedContext! : localContext(reviewText ?? sentence, raw));
      const header = headers[sentence.slice(0,raw.index).split("|").length - 1] ?? "";
      // A two-sided heading names the measure. Only the cell supplies the sign.
      const column = /^\s*(?:\*\*)?(?:unrealized\s+)?gains?\s*\/\s*loss(?:es)?(?:\*\*)?\s*$/i.test(header)
        ? "unrealized gain" : header;
      const operand = comparisonOperand(sentence,raw);
      const cells = sentence.split("|");
      const dateColumn = headers.findIndex(h => /^\s*(?:snapshot(?: date)?|date|as of|month)\s*$/i.test(h));
      const typeColumn = headers.findIndex(h => /^\s*(?:type|measure|metric)\s*$/i.test(h));
      const rowLabel = headers.length && /^\s*amount\s*$/i.test(column) ? cells[typeColumn < 0 ? 1 : typeColumn] : "";
      const assets = [...new Set(headers.join(" ").toLowerCase().match(/\b(?:equity|fixed income|cash)\b/g))];
      const allocationColumn = raw.kind.startsWith("percentage") && assets.length === 1 && /\b(?:policy|actual|target|gap|drift)\b/i.test(column);
      const portfolioColumn = /^\s*market value\s*$/i.test(column) && assets.length === 1 && !headers.some(h => /\b(?:symbol|account|ticker)\b/i.test(h));
      const listLabel = listMeasure && !/\b(?:aum|market value|gain|loss|basis|returns?)\b/i.test(sentence)
        ? (/\btotal\b/i.test(context.left) ? "total " : "") + listMeasure : "";
      const qualifier = [listLabel, dateColumn < 0 ? "" : cells[dateColumn], rowLabel,
        allocationColumn ? assets[0] : "", portfolioColumn ? "portfolio market value" : ""].join(" ");
      const inherited = operand ? "" : inheritedMeasure(sentence, raw, context.left, context.right);
      const left = operand ? operand + " net flows" : [qualifier, column.replace(/\((target|policy)\)/gi,"$1"), inherited,
        listMeasure ? context.left.replace(/^\s*[-*+]\s+/, "") : context.left].join(" ");
      const right = operand ? "" : context.right;
      // A later detail amount can introduce its own transaction date.
      const periodContext = left + " " + right.split("$")[0];
      // Trade cash flows are signed. A personal purchase receipt reports a positive price.
      const trades = citedIds.some(id => {
        const values = evidence.get(id);
        return values && sourceFacts(values).some(fact => fact.transactionType !== undefined);
      });
      const own = operand ? undefined : ownMeasure(raw.kind, left, right);
      const token = /\bcontributions and withdrawals together\b[^$]*$/i.test(sentence.slice(0,raw.index))
        ? raw : own?.plain ? applyDirection(raw, own.left, own.right, trades) : applyDirection(raw, left, right, trades);
      const { figure, kind, value, unit, currency } = token;
      const claim: FinancialClaim = {
        figure, kind, value, unit, currency, sentence, citedIds, sourceIds: [],
        method: "none", status: "insufficient_evidence", reason: citedIds.length ? "missing_source" : "uncited",
      };
      claims.push(claim);
      positions.set(claim,token);
      if (inputs.some(t => t.kind === kind && t.value === value && t.unit === unit) &&
          (refersToUserInput(sentence, token.index, figure.length) || quotedSearchInput(sentence,token,userMessage))) {
        Object.assign(claim, { status: "user_input", reason: "attributed_input", method: "user_input" });
        continue;
      }
      if (!citedIds.some(id => evidence.has(id))) continue;
      if (unit==="account" && /^All\b/i.test(sentence) && /\baccounts? each\b/i.test(sentence)) {
        checkClientAccounts(claim,token.index,claims.findLast(c=>c.unit==="household"),evidence);
        continue;
      }
      if (unit==="review" && scheduledReviewCount.test(sentence)) {
        const id=citedIds.length===1 && citedIds[0];
        const source=id && evidence.get(id);
        const dates=source && clientSchedules.get(source);
        const population=claims.slice(0,-1).findLast(c=>c.unit==="household");
        if (id && dates && asOf && dates.size===value && [...dates.values()].every(d=>d>=asOf) &&
            population?.status==="verified" && (population.field==="client_count" || population.field==="clients") && population.value===value &&
            population.sourceIds.length===1 && population.sourceIds[0]===id &&
            lineSources.every(s=>s===id || dates.has(s)) &&
            [...sentence.matchAll(/\((\d{4}-\d\d-\d\d)\) \[(hh_[\w-]+)\]/g)].every(m=>dates.get(m[2]!)===m[1])) {
          claim.status="verified";
          claim.reason="matched";
          claim.method="count_rows";
          claim.field="clients.next_review_date";
          claim.sourceIds=[id];
        } else claim.reason="incomplete_schedule";
        continue;
      }
      if ((role && !role.valid) || (change && !change.valid)) {
        claim.reason = "inconsistent_activity";
        continue;
      }
      const quoted=quotedTaskTitle(sentence,raw,citedIds,evidence);
      if (quoted) {
        Object.assign(claim,{status:"verified",reason:"matched",method:quoted.fact.method,field:quoted.fact.field,
          sourceIds:[quoted.id],currency:quoted.fact.currency});
        continue;
      }
      if (reviewText===undefined) {
        claim.reason="inconsistent_review";
        continue;
      }
      if (context.ambiguousAccount) {
        claim.reason = "ambiguous_account";
        continue;
      }
      const scope: Scope = denominator ? {} : namedScope(reviewText, token, scopes, context.multiAccounts);
      const paired = comparison?.get(raw);
      if (paired === null) {
        claim.reason = "inconsistent_comparison";
        continue;
      }
      if (paired) scope.custodian = paired.scope.custodian;
      // The two validated account types describe the legs, not the total.
      if (role?.multiAccounts && role.field === "totals.contributions") delete scope.accountType;
      if (role?.accountType) scope.accountType = role.accountType;
      // In "Custodian: $X, 36 active accounts", the comma-separated count belongs
      // to that same custodian unless it explicitly widens scope to the book.
      if (kind === "count" && unit === "account" && !scope.custodian &&
          !/\b(?:book|total|combined|all|both|overall)\b/i.test(left + " " + right)) {
        const prior = previous.at(-1);
        const prevClaim = claims.at(-2);
        const prevToken = prevClaim && positions.get(prevClaim);
        if (prior?.fact.scope.custodian && citedIds.includes(prior.id) &&
            prevClaim?.status === "verified" && prevClaim.sentence === sentence && prevToken) {
          const between = sentence.slice(prevToken.index + prevToken.figure.length, raw.index).replace(CITATION_PATTERN, "");
          if (/^\s*,\s*$/.test(between)) scope.custodian = prior.fact.scope.custodian;
        }
      }
      if (inherited && /^(?:market value|worth)$/i.test(inherited) && !scope.symbol && !scope.account && !scope.accountType) {
        const prior = previous.at(-1);
        if (prior?.fact.scope.symbol && citedIds.includes(prior.id)) scope.symbol = prior.fact.scope.symbol;
      }
      const relativeWeight = kind === "percentage" && /\bwhich (?:is|was|represents)\s*$/i.test(left) &&
        /^\s*of (?:total |active )*aum\b/i.test(right);
      if (relativeWeight) {
        const prior = previous.at(-1);
        if (!prior?.fact.scope.symbol || !prior.fact.field.endsWith(".market_value") ||
            !citedIds.includes(prior.id) || claims.at(-2)?.status !== "verified" || claims.at(-2)?.sentence !== sentence) {
          claim.reason = "missing_holding";
          continue;
        }
        scope.symbol = prior.fact.scope.symbol;
      }
      if (scope.client === undefined && (inherited || /\bdifference between\b/i.test(sentence))) {
        scope.client = explicitOwner(sentence.slice(0, raw.index), scopes);
        if (scope.client === undefined) delete scope.client;
      }
      // A ticker need not occur in the evidence vocabulary. Always bind
      // the symbol cell, even if the requested amount matches another row.
      const symbolColumn = headers.findIndex(h => /^(?:symbol|ticker)$/i.test(h.replace(/[*_\x60]/g,"").trim()));
      if (symbolColumn >= 0) {
        const ticker = (sentence.split("|")[symbolColumn] ?? "")
          .replace(CITATION_PATTERN,"").replace(/[*\x60]/g,"").trim().toUpperCase();
        scope.symbol = scopes.find(s => s.symbol?.toUpperCase() === ticker)?.symbol ?? ticker;
      }
      // A named expense beneficiary must also be present in the cited
      // document next to that expense. This never transfers ownership of
      // an account, a balance, a position or a portfolio to that person.
      // A call's topic ("education") can precede the actual expense
      // ("Maya's tuition"). Bind the beneficiary to the latter.
      const lead = kind==="amount" ? sentence.slice(0,token.index).split(/[$%;]/).at(-1)! : "";
      const beneficiary = [...lead.matchAll(/\b([a-z'-]+)['\u2019]s\b/gi)].at(-1);
      const expense = beneficiary && (lead.slice(beneficiary.index).match(/\b(tuition|rent|education|residence|wedding|childcare)\b/i)
        ?? sentence.match(/\b(tuition|rent|education|residence|wedding|childcare)\b/i))?.[1]?.toLowerCase();
      // "Tuition and residence" may split the expense from its owner.
      if (expense && beneficiary && scope.client===undefined) {
        const owner = explicitOwner(sentence.slice(0,token.index),scopes);
        if (owner!==undefined) scope.client=owner;
      }
      if (expense && beneficiary && (scope.client==="" || scope.client?.toLowerCase().startsWith(beneficiary[1]!.toLowerCase()+" "))) {
        const name = beneficiary[1]!.toLowerCase();
        // A broad search can also return a different client with the
        // beneficiary's first name. Resolve that collision only for a
        // request naming the family and the beneficiary independently.
        const request = userMessage.replaceAll("’","'");
        const owners = new Set(citedIds.flatMap(id => {
          const amounts = evidence.get(id);
          return amounts ? sourceFacts(amounts).flatMap(fact => {
            const snippet = documentContext.get(fact)?.snippet;
            const words = snippet?.split(/[^a-z-]+/) ?? [];
            if (scope.client && scope.client!==fact.scope.client && (!fact.scope.client ||
                !subjectPattern(fact.scope.client).test(request) || !subjectPattern(name+"'s").test(request) ||
                !/^(?:[-*+] )?$/.test(sentence.slice(0,beneficiary.index)))) return [];
            return words.includes(name) && words.includes(expense) &&
              matchesValue(token,fact.value) ? [fact.scope.client ?? ""] : [];
          }) : [];
        }));
        if (owners.size === 1 && ![...owners][0]) delete scope.client;
        else if (owners.size === 1) scope.client = [...owners][0]!;
      }
      const matchesOwner = (candidate: Scope) => scope.client === undefined || (!!scope.client &&
        (candidate.client ? candidate.client === scope.client : !!candidate.household &&
          scopes.some(s => s.household === candidate.household && s.client === scope.client)));
      const inScope = (candidate: Scope) => matchesOwner(candidate) &&
        (Object.keys(scope) as (keyof Scope)[]).every(k => k === "client" || scope[k] === candidate[k]);
      let requireBook = needsBook(sentence,userMessage,scope,token,citedIds);
      // "Find [name] in my book" identifies a client lookup. Keep the
      // book-wide requirement for any broader request or answer.
      if (requireBook && citedIds.length===1 && !BOOK_SCOPE.test(sentence)) {
        const source=evidence.get(citedIds[0]!);
        const client=source && reviewContext.has(source) && factsBySource.get(source)?.scope.client;
        if (client && /^(?:Find|Look up) (?:the )?@ in my book and (?:give|show|tell) me (?:her|his|their) (?:current )?(?:total assets|AUM)[.?]?$/i.test(
          userMessage.replace(subjectPattern(client),"@")) && !userMessage.includes("@")) requireBook=false;
      }
      // A matching-name count always needs the original lookup, including
      // when the answer leaves "in your book" implicit. An unrelated set of
      // the same size or a count from another search cannot prove it.
      const quotedSearch = unit === "household" && /\bhouseholds? (?:matching|that could match) ["“]/i.test(sentence);
      if (quotedSearch && !confirmsProfileSearch(sentence, value, citedIds, evidence)) continue;
      if (!requireBook && verifyMarketDifference(claim, evidence, userMessage)) continue;
      const read = fieldFilter(token, left, right, sentence, scope);
      const alone = own && fieldFilter(token, own.left, own.right, sentence, scope);
      const semantic = paired ? (field:string) => field === paired.field
        : !operand && bareCustodian(heading + " " + sentence, raw, left, right, scope) ? (field:string) => field.endsWith(".total_aum")
        : !alone ? read : own.plain ? alone : (field:string,type?:string) => read(field,type) && alone(field,type);
      const measure = tableMeasure(headers,sentence,column,token);
      const taskStatus = unit === "task" ? figure.toLowerCase()
        .match(/\b(open|completed|closed|cancelled|canceled|pending)\b/)?.[1]?.replace("canceled","cancelled") : undefined;
      const fieldMatches = (field:string,type?:string) => semantic(field,type) && (!measure || measure(field)) &&
        (!relativeWeight || field.endsWith(".weight_pct")) &&
        (!taskStatus || field.split(".").at(-1)?.startsWith(taskStatus + "_task"));
      const candidates = citedIds.flatMap(id => {
        const amounts = evidence.get(id);
        return amounts ? sourceFacts(amounts).map(fact => ({ id, fact })) : [];
      });
      // A filtered match lead-in immediately under a Markdown heading inherits
      // the heading's filter predicates (never book-wide claims or extra money filters).
      const matchesFilters = (filters: Record<string, unknown>) => {
        if (matchesClientFilters(filters, sentence, asOf)) return true;
        if (!sectionHeading || kind !== "count" || (unit !== "household" && unit !== "client")) return false;
        const plainHeading = sectionHeading.replace(/^#{1,6}\s+/, "");
        if (/\b(?:all|total|entire|whole)\b/i.test(plainHeading + " " + sentence)) return false;
        if (filters.min_aum == null && /\$/.test(plainHeading)) return false;
        if (!/^\s*(?:\*\*)?(?:\d{1,3}(?:,\d{3})*|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:households?|clients?)\s+match(?:ed|ing)?\b/i.test(sentence.replace(CITATION_PATTERN, ""))) return false;
        return matchesClientFilters(filters, plainHeading + " " + sentence, asOf);
      };
      // Resolve arithmetic against cited, attributable operands only. Do not
      // pre-filter the second account or custodian out of a comparison.
      const eligible = candidates.filter(({fact}) => matchesOwner(fact.scope) &&
        (!requireBook || fact.bookWide && (!fact.grouped || !!(scope.custodian || fact.scope.custodian)) ||
          // An explicitly described search is a subset, never a total.
          kind === "count" && fact.filteredClients && !/\b(?:all|total|entire|whole)\b/i.test(sentence) &&
            matchesFilters(fact.filteredClients)) &&
        !(activityPeriod && fact.period && !MONTH.test(periodContext) && !matchesPeriod(fact, activityPeriod)) &&
        !(fact.historical && fact.scope.account && !scope.account) &&
        (!scope.household || fact.scope.household === scope.household));
      const derived = role?.skipCalc ? undefined : calculateClaim(claim, scope, periodContext, eligible, previous,
        userMessage, equation ? {op:operator, index:figures.indexOf(raw)} : undefined, matchesPeriod,
        {preceding, index:claims.length-1}, context.multiAccounts);
      if (derived !== undefined) {
        claim.reason = "incomparable_operands";
        if (derived) {
          const accepted = !token.conflict && matchesValue(token, derived.value);
          claim.status = accepted ? "verified" : "unsupported";
          claim.reason = accepted ? "matched" : "calculation_mismatch";
          if (accepted) {
            claim.method = derived.method;
            claim.field = derived.field;
            claim.currency = kind === "amount" ? derived.sources[0]!.fact.currency : undefined;
            claim.sourceIds = [...new Set(derived.sources.map(s => s.id))];
          }
        }
        continue;
      }
      // Prefer the asset-class allocation for "portfolio cash". Account cash balances
      // may omit cash equivalents in the portfolio allocation.
      const useAllocation = /\bportfolio cash\b(?! balance)/i.test(left) &&
        candidates.some(({fact}) => inScope(fact.scope) && fact.field.endsWith("allocation.actual.cash_value"));
      const portfolioLevel = (/\b(?:household|portfolio|overall)\b/i.test(left + " " + right)
        || (!!own && /\b(?:aum|assets under management)\b/i.test(left + " " + right))
        || (!!scope.client && /\b(?:cash balance|has|assets|worth|total|aum)\b/i.test(left)))
        && !/\bshares?\s+worth\b/i.test(left)
        && !scope.symbol && !scope.account && !scope.accountType && !scope.custodian;
      const local = eligible.filter(({ fact, id }) =>
        (inScope(fact.scope) || paidInto(fact,scope,right) && inScope({...fact.scope,custodian:scope.custodian})) &&
        !(useAllocation && fact.field==="total_cash_balance") &&
        !(kind==="percentage" && /\b(?:ytd|return)\b/i.test(left+" "+right) && !scope.account && !scope.accountType && !scope.symbol &&
          (fact.scope.account || fact.scope.symbol) && candidates.some(c=>c.fact.field.includes("weighted_ytd"))) &&
        (!fact.filteredClients || matchesFilters(fact.filteredClients)) &&
        !(fact.populationHousehold && (/\b(?:book|all (?:my )?(?:clients|households)|firm[- ]wide)\b/i.test(sentence)
          || (scope.household && scope.household!==fact.populationHousehold))) &&
        (!fact.grouped || (fact.scope.custodian ? !!scope.custodian : !!(scope.household || scope.client || scope.account))) &&
        !(portfolioLevel && (fact.scope.account || fact.scope.symbol) && kind !== "count" &&
          !(id.startsWith("txn_") && fact.transactionType && /\b(?:a|an|one) (?:contribution|deposit|withdrawal) of\s*$/i.test(left) &&
            !/\b(?:total|net|gross|combined|aggregate)\b/i.test(left))) &&
        !((id.startsWith("computed_") || id.startsWith("hh_") || portfolioLevel) && /(?:^|\.)(?:preview|excerpt|snippet|notes_summary|transcript|body|body_text|note_text|email_body|meeting_summary|subject|description|summary|title)$/.test(fact.field)) &&
        (!fact.field.includes("custodians.") || !!scope.custodian));
      if (kind !== "count" && !headers.length && !scope.account && !scope.accountType && !scope.symbol &&
          !/[a-z]/i.test(periodContext.replace(CITATION_PATTERN,"").replace(/\b(?:CAD|USD)\b/g,"")) &&
          new Set(local.filter(c => c.fact.kind === kind && c.fact.scope.household).map(c => c.fact.field)).size > 1) {
        claim.reason = "ambiguous_measure";
        continue;
      }
      if (compareFlows(claim, left, right, local, change)) continue;
      if (kind === "amount" && MONTH.test(left) && /^\s*(?:higher|lower|more|less)\b/i.test(right)) {
        // A breakdown may separate the two net flows. They support a comparison
        // of net flows only, never one that names contributions or dividends.
        const prior = (left.match(FLOW_LABEL) ?? []).every(l => /^net\b/i.test(l))
          ? previous.filter(p => p.fact.field === "totals.net_flows").slice(-2) : [];
        if (prior.length === 2 && prior.every(p => local.some(c => c.fact === p.fact))) {
          const other = prior.filter(p => !matchesPeriod(p.fact, left));
          const period = other.length === 1 && other[0]!.fact.period;
          if (period) {
            const comparison = MONTH.test(right) ? right : right + " than " + period.month + " " + period.year;
            if (compareFlows(claim, left + " net flows", comparison, prior)) continue;
          }
        }
        claim.reason = "incomparable_periods";
        continue;
      }
      const owners = new Set(local.map(c => c.fact.scope.household).filter(Boolean));
      if (owners.size > 1 && (scope.client || kind !== "count")) {
        claim.reason = "ambiguous_household";
        continue;
      }
      const needsDividendCount = unit === "dividend" || dividendCount(token, sentence, column);
      const subtype = unit === "transaction" ? (figure + " " + left)
        .match(/\b(contribution|withdrawal|fee)s?\b/i)?.[1]?.toLowerCase() : undefined;
      const records = kind === "count" && (!requireBook || quotedSearch) ? citedIds.filter(id => {
        const prefix = id.startsWith("alpaca_account_") ? "acct" : id.split("_", 1)[0]!;
        const source = evidence.get(id);
        if (!source || !inScope(factsBySource.get(source)?.scope ?? {})) return false;
        const record = recordDetails.get(source);
        if (unit === "household") {
          const after = sentence.replace(CITATION_PATTERN,"").match(/\b(?:households?|clients?)\s+match\s+([^:,.!?]+)/i)?.[1];
          if (after) {
            const name = factsBySource.get(source)?.scope.client?.toLowerCase().split(/\s+/);
            if (!name || !after.trim().toLowerCase().split(/\s+/).every(w => name.includes(w))) return false;
          }
        }
        if (unit==="note" && /\bwithheld\b/i.test(sentence)) {
          const owner=factsBySource.get(source)?.scope.household;
          const profile=owner && evidence.get(owner);
          return !!profile && recordDetails.get(profile)?.withheldNotes?.get(id)===source &&
            citedIds.length===1 && /^Part of one note was withheld \[note_[\w-]+\]\.?$/i.test(sentence);
        }
        if (record?.incomplete) return false;
        if (prefix === "prop" && unit !== "proposal") {
          // A creation receipt never establishes delivery or an open CRM task.
          return unit === record?.subtype && !taskStatus && !/\b(?:sent|delivered|completed|applied|closed)\b/i.test(periodContext);
        }
        if (taskStatus && (taskStatus === "closed" ? !["completed","closed","cancelled"].includes(record?.status ?? "")
            : record?.status !== taskStatus)) return false;
        if (unit === "movement") return prefix === "txn" &&
          /^(?:withdrawal|contribution)$/.test(record?.subtype ?? "") && sourceFacts(source).some(f => matchesPeriod(f,periodContext));
        if (prefix === "txn") {
          const requested = needsDividendCount ? "dividend" : subtype ?? unit;
          return (requested === "transaction" || requested === record?.subtype) &&
            sourceFacts(source).some(f => matchesPeriod(f, periodContext));
        }
        return ID_NOUNS[prefix]?.includes(unit);
      }) : [];
      const typed = local.filter(({ id, fact }) => fact.kind === kind &&
        (!context.annualNote || (id.startsWith("note_") && documentContext.get(fact)?.period === "year")) &&
        (!role || fact.field === role.field) &&
        (!detail || fact.movementGroup?.size===2) &&
        (!documentContext.has(fact) || documentSupports(fact,periodContext,sentence,token)) &&
        (kind !== "count" || fact.unit === (needsDividendCount ? "transaction" : subtype ?? unit)) && fieldMatches(fact.field,fact.transactionType) && matchesPeriod(fact, periodContext));
      const scoped = unit === "transaction" || needsDividendCount ? typed.filter(({ fact }) =>
        /(?:^|[._])dividends?(?:[._]|$)/i.test(fact.field) === needsDividendCount
      ) : context.direction ? typed.filter(({id,fact})=>{
        const asset = context.pairedTarget===undefined ? /^allocation\.actual\.(\w+)_pct$/.exec(fact.field)?.[1]
          : fact.field==="allocation.target."+context.pairedTarget+"_pct" ? context.pairedTarget : undefined;
        return asset && local.some(d=>d.id===id && d.fact.field==="allocation.drift_pct."+asset &&
          d.fact.method==="difference" && Math.sign(d.fact.value)===context.direction);
      }) : typed;
      if (needsDividendCount && !scoped.length && !records.length) {
        claim.reason = "missing_transaction_breakdown";
        continue;
      }
      const gap = largestDrift(token,left,sentence,local);
      const sameValue = scoped.filter(gap ?? (({ fact }) => matchesValue(token, fact.value)));
      const match = (records.length && (listed.length || records.length > 1) ? [] : sameValue).find(({ fact }) => currency ? currency === fact.currency :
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
        previous.push({...match, sentence, index:claims.length-1});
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
  for (const claim of claims) {
    if (claim.status === "unsupported" || claim.status === "insufficient_evidence") {
      claim.rejectionReason = explainRejection(claim, positions.get(claim)!, evidence);
    }
  }
  return claims;
}

// Only run after verification. A number being present can change the
// explanation, never its status, provenance, or contribution to the gate.
function explainRejection(claim:FinancialClaim, token:Token, evidence:Evidence):RejectionReason {
  const magnitude = {...token, value:Math.abs(token.value)};
  const matches = (value:number) => matchesValue(magnitude, Math.abs(value));
  const present = claim.citedIds.some(id => {
    const source = evidence.get(id);
    return source && (sourceFacts(source).some(f => matches(f.value)) || unprovedCells.get(source)?.some(matches));
  });
  return present ? "unconfirmed_context" : "not_in_source";
}

export function claimWarnings(claims: readonly FinancialClaim[]): GroundingWarning[] {
  return claims
    .filter(c => c.status === "unsupported" || c.status === "insufficient_evidence")
    .map(({ figure, kind, sentence, citedIds, rejectionReason }) => ({
      figure, kind, sentence, citedIds, reason: citedIds.length ? rejectionReason ?? "not_in_source" : "uncited",
    }));
}

export function checkNumericGrounding(answerText: string, evidence: Evidence, userMessage = ""): GroundingWarning[] {
  return claimWarnings(verifyFinancialClaims(answerText, evidence, userMessage));
}
