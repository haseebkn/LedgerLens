import type { Fact, FinancialClaim, Scope } from "./grounding.js";
import { CITATION_PATTERN } from "./citations.js";

export type Operand = { id: string; fact: Fact };
export type Observation = Operand & { sentence: string; index: number };
type Result = {
  value: number;
  method: "allocation" | "sum" | "difference" | "source";
  field: string;
  sources: Operand[];
};

const ACCOUNT = /\b(?:tfsa|rrsp|rrif|fhsa|resp|lira|taxable|non-registered|joint|trust|acct_[\w-]+)\b/gi;
// Only the ordered labels are taken from a question. Amounts always come
// from the cited records, even when the question contains a suggested answer.
export function requestedSubtraction(question: string) {
  const operation = /\bsubtract\s+(.+?)\s+from\s+([^.!?]+)/i.exec(question);
  if (!operation || !/\bmarket value\b/i.test(operation[0])) return;
  const subtrahend = operation[1]!.toLowerCase().match(ACCOUNT);
  const minuend = operation[2]!.toLowerCase().match(ACCOUNT);
  if (minuend?.length === 1 && subtrahend?.length === 1) return [minuend[0]!,subtrahend[0]!] as const;
}
const money = (value: number) => Math.round(value * 100) / 100;
function only(rows: Operand[]) {
  return rows.length === 1 ? rows[0] : undefined;
}

function accountMatches(fact: Fact, name: string) {
  return name === fact.scope.accountType || name === fact.scope.account;
}

// A gap word describes the figure it touches. In "$7 versus $5 at Fir, a gap of
// $2" only the $2 is a gap, and in "leads with $7" nothing is.
const BETWEEN = "(?: between (?:them|the two(?: custodians)?|@[01] and @[01]))?";
const NEARLY = " ?:? ?(?:about|approximately|around|nearly|roughly|~)? ?$";
const GAP_BEFORE = new RegExp("\\b(?:by|(?:gap|difference|lead)" + BETWEEN + "(?: (?:is|was|of))?)" + NEARLY, "i");
const GAP_AFTER = /^\s*(?:more|less|higher|lower|ahead|behind|gap|difference|lead|in\s+(?:@[01]['\u2019]s\s+favou?r|favou?r\s+of))\b/i;

// "The difference is $2" names no side, so the order does not matter. A word
// that qualifies the gap ("funding gap", "$2 since May") leaves it unproven.
const EITHER_BEFORE = new RegExp("^\\W*(?:(?:so|that(?:['\u2019]s| is)|which is|with|for|an?|the|total|aum) )*(?:gap|difference)" + BETWEEN + "(?: (?:is|of))?" + NEARLY, "i");
const EITHER_AFTER = new RegExp("^(?: in (?:total )?aum)?" + BETWEEN + "[ .)]*$", "i");

// Restrict deltas to two groups in a single complete query. Name matching
// precedes arithmetic, so three or more groups cannot supply a convenient pair.
function custodianGap(claim: FinancialClaim, text: string, sentence: string, rows: Operand[]): Result | "observation" | null | undefined {
  const count = claim.kind === "count" && claim.unit === "account";
  const isTable = sentence.trimStart().startsWith("|");
  const firstCell = isTable ? (sentence.split("|").map(c => c.trim()).find(Boolean) ?? "") : "";
  const tableDiff = isTable && !count && /^(?:gap|difference)(?:\s*\(([^()]+)\))?$/i.exec(firstCell);
  if (count) {
    if (!/\b(?:more|fewer|less)\b/i.test(claim.figure)) return;
    if (!/\b(?:more|fewer|less) (?:active )?accounts?$/i.test(claim.figure)) return null;
  } else if (!tableDiff && (claim.kind !== "amount" ||
      !/\b(?:leads?|trails?|ahead|behind|(?:higher|lower) by|(?:higher|lower|more|less)(?: in)?(?: total)?(?: aum| assets)? than|gap|difference)\b/i.test(text) &&
      !/\b(?:(?:gap|difference) between|exceeds?)\b/i.test(sentence))) return;
  const field = count ? ".account_count" : ".total_aum";
  const groups = rows.filter(r => r.fact.grouped && r.fact.scope.custodian && r.fact.field.endsWith(field));
  if (!groups.length) return count ? null : undefined;
  const [a,b] = groups;
  if (groups.length !== 2 || !a || !b || a.id !== b.id || a.fact.asOf !== b.fact.asOf ||
      a.fact.scope.household !== b.fact.scope.household || a.fact.scope.custodian === b.fact.scope.custodian ||
      a.fact.currency !== b.fact.currency || (claim.currency && claim.currency !== a.fact.currency)) return null;
  // Only unique, unqualified short names are safe aliases.
  const names = groups.map(r => r.fact.scope.custodian!.toLowerCase());
  const short = names.map(name => name.replace(/\s+(?:clearing|custody)$/, ""));
  if (/@[01]/.test(sentence)) return null;
  const masked = names.reduce((s, name, i) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const label = short[0] === short[1] ? escaped : escaped.replace(/\s+(clearing|custody)$/, "(?: $1)?");
    return s.replace(new RegExp("\\b" + label + "\\b", "gi"), "@" + i);
  }, sentence);
  if (tableDiff) {
    if (/\b(?:returns?|dividends?|fees?|cash|gains?|losses?|average|per account|target|forecast|projected|prior|last year)\b/i.test(text + " " + sentence)) return null;
    if (sentence.split(claim.figure).length > 2) return null;
    const maskedLabel = names.reduce((s, name, i) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const label = short[0] === short[1] ? escaped : escaped.replace(/\s+(clearing|custody)$/, "(?: $1)?");
      return s.replace(new RegExp("\\b" + label + "\\b", "gi"), "@" + i);
    }, tableDiff[1] ?? "");
    if (!tableDiff[1]) {
      return { method: "difference", value: money(Math.abs(a.fact.value - b.fact.value)), field: "custodians.aum_difference", sources: [a, b] };
    }
    const ordered = /^\s*(@[01])\s*(?:[-−\u2013\u2014]|minus)\s*(@[01])\s*$/i.exec(maskedLabel);
    if (ordered && ordered[1] !== ordered[2]) {
      const [first, second] = ordered[1] === "@0" ? [a, b] : [b, a];
      const gap = money(first.fact.value - second.fact.value);
      return gap > 0 ? { value: gap, method: "difference", field: "custodians.aum_difference", sources: [first, second] } : null;
    }
    const favor = /^\s*(?:in\s+(@[01])['\u2019]s\s+favou?r|in\s+favou?r\s+of\s+(?:the\s+)?(@[01]))\s*$/i.exec(maskedLabel);
    if (favor) {
      const side = favor[1] ?? favor[2];
      const [first, second] = side === "@0" ? [a, b] : [b, a];
      const gap = money(first.fact.value - second.fact.value);
      return gap > 0 ? { value: gap, method: "difference", field: "custodians.aum_difference", sources: [first, second] } : null;
    }
    return null;
  }
  const parts = masked.split(/,(?!\d{3}\b)|[;\u2014]|\b(?:despite|though|whereas|but|with)\b/i);
  // In "A leads B, despite having fewer accounts", the comparative subject
  // is A. An explicit new subject in the second clause takes precedence.
  const index = parts.findIndex(part => part.includes(claim.figure));
  if (index < 0) return;
  const clause = parts[index]!;
  if (clause.match(ACCOUNT) || /\b(?:returns?|dividends?|fees?|cash|gains?|losses?|average|per account|clearing|custody)\b/i.test(clause)) return null;
  const at = clause.indexOf(claim.figure);
  const prefix = clause.slice(0,at).replace(/\s+/g," ");
  const suffix = clause.slice(at + claim.figure.length).replace(/\s+/g," ");
  // The same amount twice does not say which of the two is meant.
  if (!count && sentence.split(claim.figure).length > 2) return null;
  if (!count && !GAP_BEFORE.test(prefix) && !GAP_AFTER.test(suffix)) return "observation";
  if (!count && EITHER_BEFORE.test(prefix) && EITHER_AFTER.test(suffix)) return { method: "difference",
    value: money(Math.abs(a.fact.value - b.fact.value)), field: "custodians.aum_difference", sources: [a, b] };
  let subject = prefix.match(/@[01]/)?.[0];
  if (!subject && !count && /\bin\s+(?:@[01]['\u2019]s favou?r\b|favou?r of (?:the )?@[01])/i.test(suffix)) subject = suffix.match(/@[01]/)?.[0];
  if (!subject && index > 0 && /^\s*(?:it\s+)?(?:having|has|holds)?\s*$/i.test(prefix))
    subject = parts[0]!.match(/@[01]/)?.[0];
  if (!subject || (clause.match(new RegExp(subject,"g"))?.length ?? 0) > 1) return null;
  const opponent = subject === "@0" ? "@1" : "@0";
  const comparator = suffix.match(/\bthan\s+(?:the\s+)?(\S+)/i);
  if (comparator && !comparator[1]!.startsWith(opponent)) return null;
  if (/\b(?:leads?|trails?|ahead of|behind)\s+(?!by\b|@[01]\b)/i.test(prefix) ||
      /@[01]\s+and\s+@[01]/i.test(prefix)) return null;
  const [first, second] = subject === "@0" ? [a,b] : [b,a];
  // A custodian can lead in AUM despite having fewer accounts. Verify the
  // second comparison independently before removing it from the direction.
  const contrast = !count && /\bdespite having (fewer|more) (?:active )?accounts\s*\.?$/i.exec(sentence);
  if (contrast) {
    const countFor = (group: Operand) => only(rows.filter(r => r.id === group.id && r.fact.grouped &&
      r.fact.scope.custodian === group.fact.scope.custodian && r.fact.field.endsWith(".account_count")));
    const left = countFor(first), right = countFor(second);
    if (!left || !right || Math.sign(left.fact.value-right.fact.value) !==
        (contrast[1]!.toLowerCase() === "fewer" ? -1 : 1)) return null;
  }
  const negative = /\b(?:trails?|behind|lower|less|fewer)\b/i.test(count ? claim.figure : contrast ? clause : text);
  const gap = (negative ? -1 : 1) * (first.fact.value - second.fact.value);
  return gap > 0 ? { value: count ? gap : money(gap), method: "difference",
    field: count ? "custodians.account_count_difference" : "custodians.aum_difference", sources: [first, second] } : null;
}

// A combined holding weight is a ratio of the summed market values to the
// total portfolio. Adding rounded percentages can change the final digit.
function combinedWeight(claim: FinancialClaim, sentence: string, rows: Operand[]): Result | null | undefined {
  if (claim.kind !== "percentage") return;
  const at = sentence.indexOf(claim.figure);
  // In "X at 20% of AUM and Y at 10% of AUM", the first denominator
  // belongs to X. It is never the first ticker in a pair with Y.
  // A completed contribution clause may name accounts such as RRSP
  // and TFSA. Only scan the subsequent weight clause for ticker pairs.
  const afterWeight = /%\s+of\s+(?:the\s+)?(?:(?:active|total)\s+)*(?:aum|portfolio)\b\s*(?:,|and)\s*/i;
  const afterContribution = /\$[\d,.]+\s+in (?:total )?contributions(?: (?:for )?that month)?\s*,\s*(?:and|while)\s+/i;
  const prefix = sentence.slice(0,at).split(afterWeight).at(-1)!.split(afterContribution).at(-1)!;
  const group = /\b[A-Z][A-Z0-9.-]{0,8}(?:\s*(?:\+|and|plus|,)\s*[A-Z][A-Z0-9.-]{0,8}\b)+/.exec(prefix);
  if (!group || !rows.some(r => r.fact.scope.symbol)) return;
  const symbols = group[0].split(/\s*(?:and|plus|\+|,)\s*/);
  const modifier = prefix.slice(group.index + group[0].length)
    .replace(/[:=~,]|\b(?:together|jointly|collectively|about|roughly|approximately)\b/gi, " ").trim().replace(/\s+/g, " ");
  const denominator = sentence.slice(at + claim.figure.length);
  if (new Set(symbols).size !== symbols.length ||
      (modifier && !/^(?:(?:a )?combined(?: weight)?|weight|represent|make up|account for|comprise|constitute|are|is)(?: is)?$/i.test(modifier)) ||
      !/^\s+of\s+(?:the\s+)?(?:(?:total|active)\s+)*(?:portfolio|aum)\b(?=\s*(?:$|[.,;)\u2014]))/i.test(denominator)) return null;
  const total = only(rows.filter(r => r.fact.field === "total_aum" && r.fact.portfolio && r.fact.method === "sum"));
  if (!total || !total.fact.asOf || !total.fact.scope.household || total.fact.value <= 0) return null;
  const before = prefix.slice(0,group.index).replace(/^\s*(?:[-+]|#{1,6})\s+/, "")
    .replace(/\b(?:the )?(?:combined |total )?(?:weight|share|exposure) (?:of|to)\s*$/i, "").trim();
  if (before && before.replace(/['\u2019]s$/,"").toLowerCase() !== total.fact.scope.client?.toLowerCase()) return null;
  const sources: Operand[] = [total];
  let sum = 0;
  for (const symbol of symbols) {
    const item = only(rows.filter(r => r.id === total.id && r.fact.scope.symbol === symbol &&
      /^holdings\.\d+\.market_value$/.test(r.fact.field)));
    if (!item || item.fact.scope.household !== total.fact.scope.household || item.fact.asOf !== total.fact.asOf ||
        item.fact.currency !== total.fact.currency || item.fact.value < 0 ||
        !rows.some(r => r.id === item.id && r.fact.method === "allocation" &&
          r.fact.field === item.fact.field.replace(/market_value$/, "weight_pct"))) return null;
    sources.push(item);
    sum += item.fact.value;
  }
  return sum <= total.fact.value ? { value: 100 * sum / total.fact.value, method: "allocation",
    field: "holdings.combined_weight_pct", sources } : null;
}

// Classify the requested calculation before selecting operands. Null means an
// attempted calculation failed validation and must not fall back to a raw cell.
// Undefined means a direct observation should be checked in the usual way.
export function calculateClaim(
  claim: FinancialClaim, scope: Scope, context: string, candidates: Operand[],
  previous: readonly Observation[], question: string, equation: {op: string; index: number} | undefined, periodMatches: (fact: Fact, context: string) => boolean,
  position: { preceding: string; index: number },
  multiAccounts?: readonly string[],
): Result | null | undefined {
  if (claim.kind === "score") return;
  const equationIndex = equation?.index ?? -1;
  const text = context.replace(CITATION_PATTERN, " ").replace(/[*\x60]/g, "").trim();
  const sentence = claim.sentence.replace(CITATION_PATTERN, " ").replace(/[*\x60]/g, "");
  const amount = claim.kind === "amount";
  const requested = requestedSubtraction(question);
  // An account and its containing review can both cite the exact same Fact.
  const seen = new Set<Fact>();
  const all = candidates.filter(({fact}) => {
    if (seen.has(fact) || fact.incomplete) return false;
    seen.add(fact);
    return true;
  });
  const eligible = all.filter(r => periodMatches(r.fact, text));
  const gap = custodianGap(claim, text, sentence, eligible);
  if (gap === "observation") return;
  if (gap !== undefined || claim.kind === "count") return gap;
  const combined = combinedWeight(claim, sentence, eligible);
  if (combined !== undefined) return combined;
  if (amount && multiAccounts?.length) {
    // Multi-account activity sum: require one complete, reconciled single-month
    // activity result matching household, period, transaction type, and every
    // named account type. Never fall back to a single-row match.
    if (new Set(multiAccounts).size !== multiAccounts.length || multiAccounts.length < 2) return null;
    const isContrib = /\b(?:contribut(?:ions?|ed|ing)|deposits?|deposited|depositing)\b/i.test(text);
    const isWithdraw = /\b(?:withdraw(?:als?|ing)|withdrew)\b/i.test(text);
    if (isContrib === isWithdraw || scope.account || scope.accountType || scope.custodian || scope.symbol) return null;
    const txnType = isContrib ? "contribution" : "withdrawal";
    const bySource = new Map<string, Operand[]>();
    for (const row of eligible) {
      if (!row.id.startsWith("computed_activity_") || !row.fact.movementGroup || !row.fact.period) continue;
      if (row.fact.transactionType !== txnType) continue;
      const list = bySource.get(row.id) ?? [];
      list.push(row);
      bySource.set(row.id, list);
    }
    if (bySource.size !== 1) return null;
    const [rows] = bySource.values();
    if (!rows?.length || rows.some(r => !r.fact.scope.accountType ||
        (claim.currency && claim.currency !== r.fact.currency) ||
        r.fact.currency !== rows[0]!.fact.currency)) return null;
    const types = new Set(multiAccounts);
    const matched = rows.filter(r => types.has(r.fact.scope.accountType!));
    if (!multiAccounts.every(t => matched.some(r => r.fact.scope.accountType === t))) return null;
    const cents = matched.reduce((sum, r) => sum + Math.round(r.fact.value * 100), 0);
    return { value: cents / 100, method: "sum", field: "transactions.amount", sources: matched };
  }
  const scoped = (f: Fact) => (!scope.account || f.scope.account === scope.account) &&
    (!scope.accountType || f.scope.accountType === scope.accountType) &&
    (!scope.custodian || f.scope.custodian === scope.custodian) && (!scope.symbol || f.scope.symbol === scope.symbol);
  const pair = (a: Operand, b: Operand, value: number, field: string, method: Result["method"] = "difference"): Result | null => {
    if (a.fact.currency !== b.fact.currency || (claim.currency && claim.currency !== a.fact.currency) ||
        a.fact.scope.household !== b.fact.scope.household || !Number.isFinite(value)) return null;
    return { value, field, method, sources: [a,b] };
  };

  const finalFigure = !/[$%]/.test(sentence.slice(sentence.lastIndexOf(claim.figure) + claim.figure.length));
  // A gross movement and the netted flow can be reported side by side.
  // Bind each to its own label, even when both cite the same statement.
  const movementPair = /\b(?:gross|absolute) (?:external )?(?:cash )?movement\b.*\bcompared (?:with|to) (?:the )?net(?:ted)? (?:cash )?flow\b/i.test(sentence);
  const gross = movementPair ? /\b(?:gross|absolute) (?:external )?(?:cash )?movement\b/i.test(text) : finalFigure;
  if (amount && gross && /\b(?:gross (?:external )?(?:cash )?(?:movement|flows?)|total (?:absolute )?(?:external )?(?:cash )?movement|without netting|contributions and withdrawals together|more (?:cash|money) (?:went out than came in|came in than went out))\b/i.test(sentence)) {
    const incoming = only(eligible.filter(r => r.fact.field === "totals.contributions" && scoped(r.fact)));
    const outgoing = only(eligible.filter(r => r.fact.field === "totals.withdrawals" && scoped(r.fact)));
    if (!incoming && !outgoing && !/\bmore (?:cash|money)\b/i.test(sentence)) {
      const rows = eligible.filter(r => r.fact.movementGroup && scoped(r.fact));
      const first = rows[0]?.fact;
      if (!first || rows.length !== first.movementGroup?.size ||
          (claim.currency && claim.currency !== first.currency) ||
          rows.some(r => r.fact.movementGroup !== first.movementGroup || r.fact.currency !== first.currency)) return null;
      return {value: money(rows.reduce((sum,r) => sum + Math.abs(r.fact.value),0)),
        field: "transactions.gross_movement", method:"sum", sources:rows};
    }
    if (!incoming || !outgoing || incoming.id !== outgoing.id || !incoming.fact.scope.household ||
        !incoming.fact.asOf || !incoming.fact.fromDate || incoming.fact.value < 0 || outgoing.fact.value > 0) return null;
    if (/\bmore (?:cash|money)\b/i.test(sentence)) {
      const direction = /more (?:cash|money) went out/i.test(sentence) ? -1 : 1;
      const net = money(direction * (incoming.fact.value + outgoing.fact.value));
      return net > 0 ? pair(incoming, outgoing, net, "totals.net_flows") : null;
    }
    return pair(incoming, outgoing, money(incoming.fact.value - outgoing.fact.value), "totals.gross_movement", "sum");
  }

  const difference = /\b(?:ahead by|behind by|higher by|lower by|higher than|lower than|more than|less than|gap|difference)\b/i.test(text);
  const contributionsGap = /^\s*(?:the )?difference between (?:gross )?contributions and (?:signed )?net (?:cash )?flows? (?:is|was|of)\s+/i.exec(sentence);
  if (amount && contributionsGap && sentence.slice(contributionsGap[0].length).startsWith(claim.figure)) {
    const contributions = only(eligible.filter(r => r.fact.field === "totals.contributions" && scoped(r.fact)));
    const net = only(eligible.filter(r => r.fact.field === "totals.net_flows" && scoped(r.fact)));
    const withdrawals = only(eligible.filter(r => r.fact.field === "totals.withdrawals" && scoped(r.fact)));
    if (!contributions || !net || !withdrawals ||
        !contributions.id.startsWith("computed_activity_") || contributions.id !== net.id || contributions.id !== withdrawals.id ||
        !contributions.fact.period || !contributions.fact.scope.household ||
        contributions.fact.value < 0 || withdrawals.fact.value > 0 ||
        money(contributions.fact.value + withdrawals.fact.value) !== net.fact.value) return null;
    return pair(contributions,net,money(contributions.fact.value - net.fact.value),"totals.contributions_minus_net");
  }
  if (amount && /^The difference reflects a (?:single )?withdrawal of /i.test(text) &&
      claim.citedIds.length === 1 && claim.citedIds[0]!.startsWith("txn_") &&
      eligible.some(r => r.fact.transactionType === "withdrawal" && scoped(r.fact))) return;
  if (amount && difference && scope.custodian) return null;

  const historical = all.filter(r => r.fact.historical && r.fact.field.endsWith(".market_value") && scoped(r.fact));
  if (historical.length && amount && /\b(?:rose by|fell by|increased by|decreased by|increase of|decrease of|change of|up by|down by)\b|\bmarket value change:/i.test(text)) {
    // A follow-up change can use only the two immediately preceding dated
    // observations from the same cited series. The order is chronological.
    const rows = previous.slice(-2).filter(r => historical.some(h => h.fact === r.fact));
    const [a,b] = rows.sort((l,r) => (l.fact.asOf ?? "").localeCompare(r.fact.asOf ?? ""));
    if (!a || !b || !a.fact.asOf || !b.fact.asOf || a.fact.asOf === b.fact.asOf ||
        a.id !== b.id || a.fact.method !== b.fact.method ||
        a.fact.populationHousehold !== b.fact.populationHousehold ||
        !a.fact.scope.household || a.fact.scope.account !== b.fact.scope.account ||
        !a.fact.scope.symbol || a.fact.scope.symbol !== b.fact.scope.symbol ||
        /\b(?:current|today|now)\b/i.test(text)) return null;
    // If the change states a window, require two exact dates in order.
    // Month names alone cannot identify a pair of snapshots across years.
    const location = sentence.lastIndexOf(claim.figure);
    if (location < 0) return null;
    const beforeAmount = sentence.slice(0, location);
    if (!beforeAmount.includes("$") && /\b(?:from|between|since|through|during)\b|\d{4}-\d{2}-\d{2}/i.test(beforeAmount)) return null;
    const afterAmount = sentence.slice(location + claim.figure.length).trim();
    if (/\b(?:from|to|between|since|through|during|in)\b/i.test(afterAmount)) {
      const window = /^from (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})\s*[.!]?$/i.exec(afterAmount);
      if (window?.[1] !== a.fact.asOf || window[2] !== b.fact.asOf) return null;
    } else if (/\d{4}-\d{2}-\d{2}/.test(afterAmount)) return null;
    const delta = money(b.fact.value - a.fact.value);
    if ((/\b(?:rose|increase|increased|up)\b/i.test(text) && delta <= 0) ||
        (/\b(?:fell|decrease|decreased|down)\b/i.test(text) && delta >= 0)) return null;
    const magnitude = /\b(?:fell|decrease|decreased|down)\b/i.test(text) && claim.value >= 0;
    return pair(b,a,magnitude ? -delta : delta,"history.market_value_difference");
  }

  const accounts = eligible.filter(r => r.fact.portfolio && r.fact.scope.account && r.fact.asOf);
  const accountMetric = (key: string) => accounts.filter(r => r.fact.field.endsWith("." + key));
  const market = accountMetric("market_value");
  // A comparison point supplied by the advisor is never a policy fact.
  // Require a verified target next to the gap and the exact requested
  // benchmark. Use the unrounded record value for the signed subtraction.
  const benchmark = claim.kind === "percentage_point" &&
    /,\s*which is \d+(?:\.\d+)? (?:pp|percentage points?) (above|below) the (\d+(?:\.\d+)?%) figure you (?:mentioned|cited|referenced|provided)\.?$/i.exec(sentence);
  if (benchmark) {
    const target = previous.at(-1);
    const asked = /\b(equity|fixed[ -]income|cash) (?:policy|target) (?:for (.+?) )?(?:with|to|against|versus|vs\.?) (\d+(?:\.\d+)?%)[.?]?$/i.exec(question);
    if (!asked || !target || asked[3] !== benchmark[2] || target.sentence !== claim.sentence ||
        target.index !== position.index-1 || !eligible.some(r => r.fact === target.fact) ||
        !target.id.startsWith("computed_review_") || claim.citedIds.length !== 1 ||
        target.fact.field !== "allocation.target."+asked[1]!.toLowerCase().replace(/[ -]/,"_")+"_pct" ||
        (asked[2] && target.fact.scope.client?.toLowerCase() !== asked[2].toLowerCase())) return null;
    const base = Number.parseFloat(asked[3]!);
    const delta = (target.fact.value-base) * (benchmark[1]!.toLowerCase()==="above" ? 1 : -1);
    if (base > 100 || !(delta > 0)) return null;
    return {value:delta, method:"difference", field:"allocation.target_vs_input_pp", sources:[target]};
  }
  // "The account holds $X [account], which is Y% of total AUM [review]".
  // The immediately preceding verified amount must be the same account
  // operand inside this review, including valuation date and household.
  if (claim.kind==="percentage" && /\baccount\b/i.test(sentence) && !scope.symbol &&
      /,\s*(?:which is|representing(?: approximately)?)\s*[\d.]+% of (?:the household['’]s )?(?:total )?(?:active )?AUM\b/i.test(sentence) &&
      !/\b(?:cash|return|gain|fee|debt|liability|projected|target|excluding|previous|prior)\b/i.test(sentence) &&
      (sentence.match(/%/g)??[]).length===1 && claim.citedIds.length===1) {
    const total = only(eligible.filter(r => r.fact.field === "total_aum" && r.fact.method === "sum"));
    const prefix = sentence.split(/,\s*(?:which is|representing)\b/i)[0]!;
    const n = (prefix.match(/\$/g) ?? []).length;
    const observations = previous.slice(-n);
    if (!total || (n !== 1 && n !== 2) || observations.length !== n ||
        observations.some((o,i) => o.sentence !== claim.sentence || o.index !== position.index-n+i) ||
        (n === 2 && observations[1]!.fact !== total.fact)) return null;
    const a = only(market.filter(r => r.fact === observations[0]!.fact && scoped(r.fact)));
    if (!a || a.fact.portfolio !== total.fact.portfolio || a.fact.asOf !== total.fact.asOf || total.fact.value <= 0) return null;
    return pair(a,total,100 * a.fact.value / total.fact.value,"accounts.aum_share_pct","allocation");
  }
  // Cash held in the accounts excludes securities classified as cash
  // equivalents. Both sums must come from this complete, dated snapshot.
  if (claim.kind === "percentage" && /^Account cash balances? (?:are|is) [\d.]+% of total active AUM\s*\.?$/i.test(sentence)) {
    const cash = only(eligible.filter(r=>r.fact.field==="total_cash_balance" && r.fact.method==="sum"));
    const total = only(eligible.filter(r=>r.fact.field==="total_aum" && r.fact.method==="sum"));
    if (!cash || !total || !total.fact.portfolio || cash.fact.portfolio!==total.fact.portfolio ||
        !total.fact.asOf || total.fact.asOf!==cash.fact.asOf || total.fact.value<=0 || cash.id!==total.id ||
        !cash.id.startsWith("computed_review_") || claim.citedIds.length!==1) return null;
    return pair(cash,total,100*cash.fact.value/total.fact.value,"accounts.cash_aum_share_pct","allocation");
  }
  // An explicit equation fixes the operation and operand positions. A bare
  // expression is admissible only if the question supplies the missing labels.
  if (equation && (equation.op !== "-" || /\bsubtract cash from market value\b/i.test(question))) {
    const terms = question.toLowerCase().match(ACCOUNT) ?? [];
    const part = (a: Operand, b: Operand, value: number, field: string, method: Result["method"], absolute = false) => {
      const result = pair(a,b,value,field,method);
      if (!result || equation.index === 2) return result;
      const item = equation.index === 0 ? a : b;
      return { value: absolute ? Math.abs(item.fact.value) : item.fact.value, sources: [item],
        method: "source" as const, field: item.fact.field };
    };
    if (equation.op === "+") {
      if (!/\b(?:total absolute (?:external )?cash movement|gross (?:external )?(?:cash )?(?:movement|flows?))\b/i.test(question)) return null;
      const a = only(eligible.filter(r => r.fact.field === "totals.contributions" && scoped(r.fact)));
      const b = only(eligible.filter(r => r.fact.field === "totals.withdrawals" && scoped(r.fact)));
      if (!a || !b || a.id !== b.id || !a.fact.scope.household || !a.fact.period ||
          a.fact.value < 0 || b.fact.value > 0) return null;
      return part(a,b,money(a.fact.value - b.fact.value),"totals.gross_movement","sum",true);
    }
    if (terms.length !== 1) return null;
    const a = only(market.filter(r => accountMatches(r.fact,terms[0]!) && scoped(r.fact)));
    if (!a) return null;
    if (equation.op === "/") {
      if (!/\b(?:percent(?:age)?|share|weight)\s+of (?:total |active )*aum\b/i.test(question)) return null;
      const total = only(eligible.filter(r => r.fact.field === "total_aum" && r.fact.method === "sum"));
      if (!total || total.fact.portfolio !== a.fact.portfolio || total.fact.asOf !== a.fact.asOf || total.fact.value <= 0) return null;
      return part(a,total,100 * a.fact.value / total.fact.value,"accounts.aum_share_pct","allocation");
    }
    const b = only(accountMetric("cash_balance").filter(r => r.fact.scope.account === a.fact.scope.account));
    if (!b || a.fact.portfolio !== b.fact.portfolio || a.fact.asOf !== b.fact.asOf) return null;
    return part(a,b,money(a.fact.value - b.fact.value),"accounts.non_cash_value","difference");
  }
  const account = scope.account || scope.accountType;
  if (claim.kind === "percentage" && /\bof (?:that|this|the same) account\b/i.test(text) &&
      /\bcash\b/i.test(text)) {
    const balance = only(accountMetric("cash_balance").filter(r => scoped(r.fact) && r.fact === previous.at(-1)?.fact));
    const value = only(market.filter(r => scoped(r.fact) && r.fact.scope.account === balance?.fact.scope.account));
    if (!account || !balance || !value || !text.includes("$") || balance.fact.portfolio !== value.fact.portfolio ||
        balance.fact.asOf !== value.fact.asOf || value.fact.value <= 0) return null;
    return pair(balance, value, 100 * balance.fact.value / value.fact.value, "accounts.cash_share_pct", "allocation");
  }
  if (claim.kind === "percentage" && account &&
      /\b(?:weight|share|represents?|makes up|of (?:that |total |active )*(?:aum|assets|total|portfolio))\b/i.test(text) &&
      !/\b(?:ytd|return|drift|target|policy)\b/i.test(text)) {
    if (/\b(?:cash|invested|equity|fixed income|excluding|non-cash|fees?|commissions?|charges?|contributions?|withdrawals?)\b/i.test(text)) return null;
    const a = only(market.filter(r => scoped(r.fact)));
    const total = only(eligible.filter(r => r.fact.field === "total_aum" && r.fact.method === "sum"));
    if (!a || !total || a.fact.portfolio !== total.fact.portfolio || a.fact.asOf !== total.fact.asOf ||
        total.fact.value <= 0) return null;
    return pair(a, total, 100 * a.fact.value / total.fact.value, "accounts.aum_share_pct", "allocation");
  }
  if (amount && /^Subtracting cash from market value gives (?:a securities \(non-cash\) value of )?\$[\d,.]+ (?:in non-cash holdings )?for that account\s*\.?$/i.test(sentence)) {
    const [a,b]=previous.slice(-2);
    if (!a || !b || a.sentence !== position.preceding || b.sentence !== position.preceding ||
        a.index !== position.index-2 || b.index !== position.index-1 ||
        !market.some(r=>r.fact===a.fact) || !accountMetric("cash_balance").some(r=>r.fact===b.fact) ||
        a.fact.portfolio!==b.fact.portfolio || a.fact.scope.account!==b.fact.scope.account || a.fact.asOf!==b.fact.asOf ||
        !scoped(a.fact) || !scoped(b.fact)) return null;
    return pair(a,b,money(a.fact.value-b.fact.value),"accounts.non_cash_value");
  }
  if (amount && /\b(?:(?:less|minus|excluding) (?:the )?cash|not in cash|non-cash (?:holdings|value))\b/i.test(text) || amount && finalFigure && /\bin securities, excluding cash\b/i.test(sentence)) {
    const a = only(market.filter(r => scoped(r.fact)));
    const b = only(accountMetric("cash_balance").filter(r => scoped(r.fact)));
    if (!a || !b || a.fact.portfolio !== b.fact.portfolio || a.fact.scope.account !== b.fact.scope.account ||
        a.fact.asOf !== b.fact.asOf) return null;
    return pair(a,b,money(a.fact.value - b.fact.value),"accounts.non_cash_value");
  }
  const ordered = /\b(?:minus|less|plus)\b|\S\s+[-+\u2212]\s/i.test(text);
  if (amount && /\bdifference\b/i.test(text) && previous.length >= 2) {
    const [a,b] = previous.slice(-2);
    if (a && b && a.fact.scope.account && a.fact.scope.account === b.fact.scope.account &&
        a.fact.field.endsWith(".market_value") && b.fact.field.endsWith(".cash_balance") &&
        a.fact.portfolio && a.fact.portfolio === b.fact.portfolio && scoped(a.fact) &&
        accounts.some(c => c.fact === a.fact) && accounts.some(c => c.fact === b.fact)) {
      return pair(a,b,money(a.fact.value - b.fact.value),"accounts.non_cash_value");
    }
  }
  const between = /\bdifference between\b/i.test(sentence) && !/[$%]/.test(text);
  const returns = claim.kind === "percentage_point" &&
    !/\b(?:equity|fixed income|cash|drift|target|policy|underweight|overweight)\b/i.test(sentence);
  if (claim.kind === "percentage_point" && (!returns || /\b(?:equity|cash|fixed[ -]income|drift|target|policy)\b/i.test(text))) return;
  const labels: string[] = [...((between || equationIndex >= 0 ? sentence : text).toLowerCase().match(ACCOUNT) ?? [])];
  if (amount && requested && !labels.length && (equationIndex >= 0 || /\bdifference\b/i.test(text))) labels.push(...requested);
  if (equationIndex >= 0 && labels.length === 2 && amount) {
    const a = only(market.filter(r => accountMatches(r.fact,labels[0]!)));
    const b = only(market.filter(r => accountMatches(r.fact,labels[1]!)));
    if (!a || !b || a === b || a.fact.portfolio !== b.fact.portfolio || a.fact.asOf !== b.fact.asOf ||
        requested && (!accountMatches(a.fact,requested[0]) || !accountMatches(b.fact,requested[1]))) return null;
    if (equationIndex < 2) {
      if (claim.currency && claim.currency !== a.fact.currency) return null;
      const item = equationIndex === 0 ? a : b;
      return {value:item.fact.value, sources:[item], method:"source", field:item.fact.field};
    }
    return pair(a,b,money(a.fact.value - b.fact.value),"accounts.market_value_difference");
  }
  if (!(ordered || between || difference || (returns && /\bby\b/i.test(text))) || (!labels.length && !returns)) return;
  if (claim.kind === "percentage" || (amount && /\b(?:ytd|returns?|cash|basis|fees?|contribut(?:ions?|ed|ing)|withdraw(?:als?|ing)|withdrew)\b/i.test(text))) return null;
  // An intervening measure cannot silently turn into an account value.
  if (amount && labels.some(label => {
    const rest = text.toLowerCase().split(label)[1]?.replace(/^['\u2019]s/,"").trim();
    return rest && /^[a-z]/.test(rest) && !/^(?:account|market value|value|balance|aum|minus|plus|less|is|was|and|over|higher|lower|difference|by|from|on|as of)\b/.test(rest);
  })) return null;
  const metric = returns ? accountMetric("ytd_return_pct") : market;
  const [first, second] = labels;
  if (labels.length > 2 || first === second && first !== undefined) return null;
  const a = first ? only(metric.filter(r => accountMatches(r.fact, first))) : metric[0];
  const b = second ? only(metric.filter(r => accountMatches(r.fact, second))) : only(metric.filter(r => r !== a));
  if (!a || !b || a.fact.portfolio !== b.fact.portfolio || a.fact.asOf !== b.fact.asOf ||
      a.fact.scope.account === b.fact.scope.account || (ordered && !second && !difference) ||
      (scope.custodian && (a.fact.scope.custodian !== scope.custodian || b.fact.scope.custodian !== scope.custodian))) return null;
  if (/\bplus\b|\s\+\s/i.test(text)) return amount ? pair(a,b,money(a.fact.value + b.fact.value),"accounts.market_value_sum","sum") : null;
  let delta = a.fact.value - b.fact.value;
  if (/\b(?:lower|less than|behind)\b/i.test(text)) delta *= -1;
  const directional = /\b(?:higher|lower|ahead|behind|more than|less than|in favou?r of)\b/i.test(text);
  if (directional && (!first || delta <= 0)) return null;
  if (requested && amount && (!accountMatches(a.fact,requested[0]) || !accountMatches(b.fact,requested[1]))) return null;
  if (!ordered && !directional && !requested) delta = Math.abs(delta);
  return pair(a,b,money(delta),returns ? "accounts.ytd_return_gap_pp" : "accounts.market_value_difference");
}
