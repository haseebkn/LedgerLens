import type { Fact, FinancialClaim, Scope } from "./grounding.js";
import { CITATION_PATTERN } from "./citations.js";

export type Operand = { id: string; fact: Fact };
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

// Classify the requested calculation before selecting operands. Null means an
// attempted calculation failed validation and must not fall back to a raw cell.
// Undefined means a direct observation should be checked in the usual way.
export function calculateClaim(
  claim: FinancialClaim, scope: Scope, context: string, candidates: Operand[],
  previous: readonly Operand[], question: string, equation: {op: string; index: number} | undefined, periodMatches: (fact: Fact, context: string) => boolean,
): Result | null | undefined {
  if (claim.kind === "count" || claim.kind === "score") return;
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
  const scoped = (f: Fact) => (!scope.account || f.scope.account === scope.account) &&
    (!scope.accountType || f.scope.accountType === scope.accountType) &&
    (!scope.custodian || f.scope.custodian === scope.custodian) && (!scope.symbol || f.scope.symbol === scope.symbol);
  const pair = (a: Operand, b: Operand, value: number, field: string, method: Result["method"] = "difference"): Result | null => {
    if (a.fact.currency !== b.fact.currency || (claim.currency && claim.currency !== a.fact.currency) ||
        a.fact.scope.household !== b.fact.scope.household || !Number.isFinite(value)) return null;
    return { value, field, method, sources: [a,b] };
  };

  const finalFigure = !/[$%]/.test(sentence.slice(sentence.lastIndexOf(claim.figure) + claim.figure.length));
  if (amount && finalFigure && /\b(?:gross (?:external )?(?:cash )?(?:movement|flows?)|total (?:absolute )?(?:external )?(?:cash )?movement|without netting|contributions and withdrawals together|more (?:cash|money) (?:went out than came in|came in than went out))\b/i.test(sentence)) {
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
  if (amount && difference && scope.custodian) {
    const groups = eligible.filter(r => r.fact.grouped && r.fact.scope.custodian && r.fact.field.endsWith(".total_aum"));
    const a = only(groups.filter(r => scoped(r.fact)));
    const b = only(groups.filter(r => r.fact.scope.custodian !== scope.custodian));
    if (!a || !b || a.id !== b.id || a.fact.asOf !== b.fact.asOf) return null;
    const sign = /\b(?:behind|lower|less)\b/i.test(text) ? -1 : 1;
    const gap = money(sign * (a.fact.value - b.fact.value));
    return gap > 0 ? pair(a,b,gap,"custodians.aum_difference") : null;
  }

  const historical = all.filter(r => r.fact.historical && r.fact.field.endsWith(".market_value") && scoped(r.fact));
  if (historical.length && amount && /\b(?:rose by|fell by|increased by|decreased by|increase of|decrease of|change of|up by|down by)\b/i.test(text)) {
    // A follow-up change can use only the two immediately preceding dated
    // observations from the same cited series. The order is chronological.
    const rows = previous.slice(-2).filter(r => historical.some(h => h.fact === r.fact));
    const [a,b] = rows.sort((l,r) => (l.fact.asOf ?? "").localeCompare(r.fact.asOf ?? ""));
    if (!a || !b || !a.fact.asOf || !b.fact.asOf || a.fact.asOf === b.fact.asOf ||
        !a.fact.scope.household || a.fact.scope.account !== b.fact.scope.account ||
        !a.fact.scope.symbol || a.fact.scope.symbol !== b.fact.scope.symbol ||
        /\b(?:current|today|now)\b|\d{4}-\d{2}-\d{2}/i.test(text)) return null;
    const delta = money(b.fact.value - a.fact.value);
    if ((/\b(?:rose|increase|increased|up)\b/i.test(text) && delta <= 0) ||
        (/\b(?:fell|decrease|decreased|down)\b/i.test(text) && delta >= 0)) return null;
    return pair(b,a,delta,"history.market_value_difference");
  }

  const accounts = eligible.filter(r => r.fact.portfolio && r.fact.scope.account && r.fact.asOf);
  const accountMetric = (key: string) => accounts.filter(r => r.fact.field.endsWith("." + key));
  const market = accountMetric("market_value");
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
  if (claim.kind === "percentage" || (amount && /\b(?:ytd|returns?|cash|basis|fees?)\b/i.test(text))) return null;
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
