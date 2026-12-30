import type { Fact } from "./grounding.js";

// A client statement can corroborate what the client reported. It never
// establishes that the cash was posted. Keep it attached to the note fact
// so that replacing a note also replaces its assertion.
const reports = new WeakMap<Fact, { accounts: string[]; month: string; year?: string; quote: string }>();

export function rememberContribution(fact: Fact, before: string, after: string, figure: string) {
  const speaker = /(?:^|\n)([^\n:]+): (?:also,? )?(I (?:put|contributed|deposited) )$/i.exec(before);
  const detail = /^ across (?:my )?([\w-]+) (?:and|&) ([\w-]+) in ([a-z]+)(?: (\d{4}))?(?:\.(?:\s|$)|$)/i.exec(after);
  if (detail && speaker && speaker[1]!.trim().toLowerCase() === fact.scope.client?.toLowerCase()) {
    reports.set(fact, {
      quote: speaker[2] + figure + detail[0].split(".")[0],
      accounts: [detail[1]!.toLowerCase(), detail[2]!.toLowerCase()],
      month: detail[3]!.toLowerCase(), year: detail[4],
    });
  }
}

type Amount = Pick<Fact, "value" | "currency"> & { conflict?: boolean };
const matches = (figure: Amount, fact: Fact) => !figure.conflict && figure.value === fact.value &&
  (!figure.currency || figure.currency === fact.currency);

const lead = "^(?:she|he|they) (?:also )?(?:mentioned|reported) contributing ";
const accountPair = "(?:her |his |their )?(?<first>[\\w-]+) (?:and|&) (?<second>[\\w-]+) " +
  "in (?<month>[a-z]+)(?: (?<year>\\d{4}))?";
const dash = "\\s+[—–-]\\s+";
const activityId = " \\[(?<id>computed_activity_[\\w-]+)\\]\\.?$";
const recapPattern = new RegExp(lead + "# across " + accountPair + dash +
  "(?:confirmed|verified) (?:in|by) the ledger as # (?<typeA>[\\w-]+) \\[(?<idA>txn_[\\w-]+)\\] " +
  "and # (?<typeB>[\\w-]+) \\[(?<idB>txn_[\\w-]+)\\], totall?ing # for (?<closingMonth>[a-z]+)" +
  "(?: (?<closingYear>\\d{4}))?" + activityId, "i",
);
const netPattern = new RegExp(lead + "# across " + accountPair +
  ", which the ledger (?:confirms|shows) as (?:a )?# (?<typeA>[\\w-]+) contribution \\[(?<idA>txn_[\\w-]+)\\] " +
  "and (?:a )?# (?<typeB>[\\w-]+) contribution \\[(?<idB>txn_[\\w-]+)\\], totall?ing # in net (?:cash )?flows for that window" +
  activityId, "i",
);
const splitPattern = new RegExp(lead + "to " + accountPair + dash +
  "the ledger (?:confirms|shows) # in contributions that month, split (?:as|into) " +
  "(?:a )?# (?<typeA>[\\w-]+) contribution and (?:a )?# (?<typeB>[\\w-]+) contribution" + activityId, "i",
);

const meeting = /^(?:[-*+] )?(\d{4}-\d\d-\d\d) (?:[^\[\]]{1,120}[:—–] )?([\p{L}'’-]+(?: [\p{L}'’-]+){0,3}) (?:said|noted|confirmed|mentioned|reported) [^\[\]]+ \[(note_[\w-]+)\]\.?$/iu;

function supportsReport(note: Fact, date: string, incoming: Fact, accounts: string[]) {
  const report = reports.get(note);
  const { period, fromDate } = incoming;
  if (!report || !period || !fromDate || note.incomplete || note.asOf !== date ||
      note.scope.household !== period.household || note.scope.client !== incoming.scope.client ||
      !matches(note, incoming) || report.month !== period.month.toLowerCase() ||
      !accounts.every(a => report.accounts.includes(a))) return false;
  // A past-tense month without a year denotes its most recent occurrence.
  const mostRecent = Number(date.slice(0,4)) - Number(fromDate.slice(5,7) > date.slice(5,7));
  return (report.year ?? String(mostRecent)) === period.year;
}

// A reconciled movementGroup covers all external cash flows, excluding
// trades. Cross-check any reported counts against the unabridged rows.
export function completeMovements(facts: Fact[]) {
  const count = facts.find(f => f.field === "transactions")?.value;
  const rows = facts.filter(f => f.transactionType === "contribution" || f.transactionType === "withdrawal");
  const group = rows[0]?.movementGroup;
  const contributions = rows.filter(r => r.transactionType === "contribution").length;
  const reconciled = count === 0
    ? ["totals.contributions", "totals.withdrawals"].every(field => facts.find(f => f.field === field)?.value === 0)
    : !!group?.datedRows && group.size === rows.length && rows.every(f => f.movementGroup === group && !f.incomplete);
  return reconciled && count !== undefined && count >= rows.length &&
    facts.every(f => (f.field !== "totals.transaction_count" || f.value === count) &&
      (f.field !== "totals.contribution_count" || f.value === contributions) &&
      (f.field !== "totals.withdrawal_count" || f.value === rows.length - contributions));
}

// A ledger recap can cite each deposit inside parentheses. Those receipts
// identify the postings, but only the complete activity can prove the total.
const deposits = /^(?:her|his|their) (?<month>[a-z]+)(?: (?<year>\d{4}))? (?<first>[\w-]+)\/(?<second>[\w-]+) contributions totall?ed #(?: \[(?<id>computed_activity_[\w-]+)\])? \(# (?<typeA>[\w-]+) \[(?<idA>txn_[\w-]+)\] \+ # (?<typeB>[\w-]+) \[(?<idB>txn_[\w-]+)\]\), (?:confirmed|verified) (?:against|in|by) the ledger\.?$/i;
// Two receipts grouped after the dates may be in either order. Match by
// account and posting date. A subsequent trade keeps its own citation.
const datedDeposits = /^The (?<month>[a-z]+)(?: (?<year>\d{4}))? contribution total of #(?: \[(?<id>computed_activity_[\w-]+)\])? is (?:confirmed|verified) (?:in|by) the ledger\s+[—–-]\s+# to (?<typeA>[\w-]+) on (?<dateA>\d{4}-\d\d-\d\d) and # to (?<typeB>[\w-]+) on (?<dateB>\d{4}-\d\d-\d\d) \[(?<idA>txn_[\w-]+)\]\s*\[(?<idB>txn_[\w-]+)\](?:, alongside a # [\w.-]+ (?:buy|purchase) in the [\w-]+ on \d{4}-\d\d-\d\d \[txn_[\w-]+\])?\.?$/i;
function depositBreakdown(text:string, figures:Amount[], factsFor:(id:string)=>Fact[]) {
  const match = (figures.length===3 ? deposits.exec(text) : null) ?? datedDeposits.exec(text);
  if (!match?.groups) return;
  const {month,year,first,second,id,typeA,idA,typeB,idB,dateA,dateB}=match.groups;
  const accounts=[first ?? typeA!,second ?? typeB!].map(s=>s.toLowerCase());
  const label=month+(year ? " "+year : "")+" contributions";
  const receipts=[idA!,idB!];
  const parts=[typeA!,typeB!].map((account,i)=>{
    const type=account.toLowerCase();
    const date=i===0 ? dateA : dateB;
    const options=date ? receipts : [receipts[i]!];
    const candidates=options.flatMap(id=>factsFor(id).filter(f=>f.transactionType==="contribution" &&
      f.movementGroup?.datedRows && !f.incomplete && f.scope.accountType===type && (!date || f.asOf===date))
      .map(row=>({id,row})));
    return {type,id:candidates[0]?.id ?? receipts[i]!,row:candidates.length===1 ? candidates[0]!.row : undefined};
  });
  const rows=parts.map(p=>p.row);
  const valid=idA!==idB && accounts[0]!==accounts[1] && parts[0]!.type!==parts[1]!.type &&
    rows[0]?.movementGroup===rows[1]?.movementGroup &&
    (!rows[0]?.scope.account || rows[0].scope.account!==rows[1]?.scope.account) &&
    rows.every((f,i)=>!!f && accounts.includes(parts[i]!.type) && f.value>0 && matches(figures[i+1]!,f) &&
      f.period?.month.toLowerCase()===month!.toLowerCase() && (!year || f.period.year===year));
  const facts=id ? factsFor(id) : [];
  const total=facts.find(f=>f.field==="totals.contributions" && !f.incomplete);
  const complete=valid && !!total && matches(figures[0]!,total) && completeMovements(facts) &&
    facts.filter(f=>f.transactionType==="contribution").length===parts.length &&
    rows.every(f=>!!f && facts.includes(f));
  return [
    {id,field:"totals.contributions",valid:complete,left:label,right:"",multiAccounts:accounts,skipCalc:true},
    ...parts.map((p,i)=>({id:p.id,field:rows[i]?.field ?? "",accountType:p.type,valid,
      left:label,right:"",skipCalc:true})),
  ];
}

// A list of deposits can close with its total: "a $X RRSP contribution on DATE
// [txn] and a $Y TFSA contribution on DATE [txn], matching the $Z total she
// described [activity]". The complete activity proves the total. A remark about
// what the client said also needs a note of the client saying it.
const PERSON = "[\\p{L}'’-]+(?: [\\p{L}'’-]+){0,3}";
const SAID = "(?:described|mentioned|reported|noted)";
const IN_LEDGER = "(?:in|by|against|with) the (?:transaction )?ledger";
const listedDeposit = "(?:an? )?# (?:(?:to|into) (?:(?:the|her|his|their) )?([\\w-]+)|([\\w-]+)(?: lump-sum)?(?: (?:contribution|deposit))?)" +
  "(?: on (\\d{4}-\\d\\d-\\d\\d))? \\[(txn_[\\w-]+)\\]";
const depositList = "(?<list>" + listedDeposit + "(?:(?:, (?:and |plus )?| and | plus )" + listedDeposit + ")+)";
const listedTotal = new RegExp("^(?<intro>[^#\\[\\]]*?)" + depositList +
  "(?:,| [—–-])? (?:matching|totall?ing|for|which (?:totals?|match(?:es)?)) (?:(?:the|an?) )?(?:(?:combined )?total of )?#" +
  "(?: (?:in total|total|combined|in contributions))?(?: (?:that )?(?<reporter>" + PERSON + ") " + SAID + ")?" +
  "(?: (?:for|in) (?<month>[a-z]+)(?: (?<year>\\d{4}))?)? \\[(?<id>computed_activity_[\\w-]+)\\]\\.?$", "iu");
const listedIntro = new RegExp("^(?:(?:(?:the|her|his|their|that|those|these) )?(?:(?<month>(?!the |her |his )[a-z]+)(?: (?<year>\\d{4}))? )?(?:contributions?|deposits?|activity)" +
  "(?: (?:that )?(?<reporter>" + PERSON + ") " + SAID + "(?: (?:in|at|during) (?:the|her|his|their) (?:[\\p{L}-]+ ){0,3}(?:check-in|meeting|call|review|email|note))?)?" +
  "(?: (?:is|are|was|were) (?:confirmed|verified) " + IN_LEDGER + ")?(?: (?:was|were|shows?|confirms?|includes?|included))?(?::| [—–-]| as)? " +
  "|(?:in (?<inMonth>[a-z]+)(?: (?<inYear>\\d{4}))?,? )?(?:the (?:transaction )?ledger (?:shows|confirms|records)|(?<payer>" + PERSON + ") (?:contributed|deposited|made)):? )?$", "iu");

// A quoted deposit followed by a ledger breakdown has two total claims.
// Both need the same monthly statement. Only the cited note may establish
// the speaker's exact words, and each amount still needs its own receipt.
const quotedTotal = new RegExp("^(?:Regarding the (?<topic>[a-z]+) contributions? (?<reporter>" + PERSON + ") " + SAID +
  "(?: (?:at|during|in) the (?:pre-review )?(?:check-in|meeting|call))?" + dash + ")?" +
  "[\"“](?<quote>I (?:put|contributed|deposited) # across (?:my )?[\\w-]+ (?:and|&) [\\w-]+ in [a-z]+(?: \\d{4})?)[\"”] " +
  "\\[(?<note>note_[\\w-]+)\\] \\[(?<id>computed_activity_[\\w-]+)\\]" + dash +
  "the (?:transaction )?ledger (?:confirms|shows) # in contributions (?:during|for|in) (?<month>[a-z]+)(?: (?<year>\\d{4}))? " +
  "\\[(?<ledger>computed_activity_[\\w-]+)\\]: " + depositList + "\\.?$", "iu");

export function listedDeposits(text: string, figures: (Amount & {figure:string})[], factsFor: (id: string) => Fact[], notes: Fact[]) {
  const quoted = quotedTotal.exec(text)?.groups;
  const match = quoted ?? listedTotal.exec(text)?.groups;
  const intro = match?.intro ? listedIntro.exec(match.intro)?.groups : undefined;
  if (!match?.id || (!intro && match.intro)) return;
  const listed = [...match.list!.matchAll(new RegExp(listedDeposit, "gi"))]
    .map(m => ({ type: (m[1] ?? m[2])!.toLowerCase(), date: m[3], id: m[4]! }));
  const offset = quoted ? 2 : 0;
  if (figures.length !== listed.length + (quoted ? 2 : 1)) return;
  const facts = factsFor(match.id);
  const total = facts.find(f => f.field === "totals.contributions" && !f.incomplete);
  const period = total?.period, client = total?.scope.client?.toLowerCase();
  const rows = facts.filter(f => f.transactionType === "contribution");
  const legs = listed.map((leg,i) => factsFor(leg.id).find(f => rows.includes(f) && !!f.movementGroup?.datedRows &&
    !f.incomplete && f.scope.accountType === leg.type && f.value > 0 && matches(figures[i+offset]!, f) &&
    (!leg.date || f.asOf === leg.date)));
  const isClient = (name?: string) => !name || /^(?:she|he|they)$/i.test(name) ||
    [client, client?.split(" ")[0]].includes(name.toLowerCase());
  const months = [[intro?.month,intro?.year],[intro?.inMonth,intro?.inYear],[match.month,match.year],[quoted?.topic]].filter(([month]) => month);
  const reported = intro?.reporter ?? match.reporter;
  const sources = quoted ? factsFor(quoted.note!) : notes;
  const quote = quoted?.quote?.replace("#", () => figures[0]!.figure);
  const valid = !!total && !!period?.household && !!client && completeMovements(facts) &&
    (quoted ? quoted.ledger===match.id && matches(figures[0]!,total) && matches(figures[1]!,total) : matches(figures.at(-1)!, total)) &&
    rows.length === listed.length && new Set(legs).size === listed.length && legs.every(Boolean) &&
    (months.length > 0 || listed.every(leg => leg.date)) &&
    months.every(([month,year]) => month!.toLowerCase() === period.month.toLowerCase() && (!year || year === period.year)) &&
    [intro?.reporter,intro?.payer,match.reporter].every(isClient) &&
    ((!reported && !quoted) || sources.some(note => !!note.asOf && legs.every(f => !!f!.asOf && f!.asOf <= note.asOf!) &&
      (!quoted || (reports.get(note)?.quote===quote && new Set(listed.map(l=>l.type)).size===2)) &&
      supportsReport(note, note.asOf, total, listed.map(leg => leg.type))));
  // Each deposit keeps its own receipt. If the list is incomplete, check
  // deposits in the usual way and reject any stated totals.
  const role = { valid, left: (period?.month ?? "") + " contributions", right: "", skipCalc: true };
  const parts = listed.map((leg,i) => valid ? { ...role, id: leg.id, field: legs[i]!.field, accountType: leg.type } : undefined);
  const sum = { ...role, id: match.id, field: "totals.contributions" };
  if (!quoted) return [...parts,sum];
  const combined = {...sum,multiAccounts:listed.map(l=>l.type)};
  return [combined,combined,...parts];
}

// A recap cites each leg individually. A split with one trailing activity
// citation must identify both legs inside that same monthly statement.
export function reportedContributions(
  text: string, previous: string, figures: Amount[], factsFor: (id: string) => Fact[],
) {
  if (figures.length !== 3 && figures.length !== 4) return;
  const recap = figures.length === 4;
  const itemized = depositBreakdown(text,figures,factsFor);
  if (itemized) return itemized;
  const netRecap = recap && netPattern.exec(text)?.groups;
  const report = netRecap || (recap ? recapPattern : splitPattern).exec(text)?.groups;
  if (!report?.id) return;
  const { first, second, month, year, typeA, typeB, idA, idB, closingMonth, closingYear, id } = report;
  const accounts = [first!.toLowerCase(), second!.toLowerCase()];
  const parts = [
    { id: idA ?? id, type: typeA!.toLowerCase() },
    { id: idB ?? id, type: typeB!.toLowerCase() },
  ];
  const facts = factsFor(id);
  const incoming = facts.find(f => f.field === "totals.contributions" && !f.incomplete);
  // "Totaling ... in net flows" attributes the whole net to these deposits.
  const net = facts.find(f => f.field === "totals.net_flows" && f.method === "sum" && !f.incomplete);
  const period = incoming?.period;
  const label = (period?.month ?? month) + " contributions";
  const contributions = facts.filter(f => f.transactionType === "contribution");
  const legs = parts.map(p => factsFor(p.id).find(f => contributions.includes(f) && f.movementGroup?.datedRows &&
    !f.incomplete && f.scope.accountType === p.type && f.value > 0));
  const note = meeting.exec(previous.replace(/\*\*/g, ""));
  const owner = incoming?.scope.client?.toLowerCase();
  const start = incoming?.fromDate;
  const valid = completeMovements(facts) && !!incoming && !!period?.household && !!start && !!owner && !!note &&
    (note[2]!.toLowerCase() === owner || note[2]!.toLowerCase() === owner.split(" ")[0]) &&
    month!.toLowerCase() === period.month.toLowerCase() && (!year || year === period.year) &&
    matches(figures[0]!, incoming) &&
    (!recap || (idA !== idB && matches(figures[3]!, incoming) && (netRecap
      ? !!net && matches(figures[3]!, net) && !facts.some(f => f.transactionType === "withdrawal")
      : closingMonth!.toLowerCase() === month!.toLowerCase() && (!closingYear || closingYear === period.year)))) &&
    contributions.length === 2 && accounts[0] !== accounts[1] && parts[0]!.type !== parts[1]!.type &&
    legs[0] !== legs[1] && legs[0]?.movementGroup === legs[1]?.movementGroup &&
    (!legs[0]?.scope.account || legs[0].scope.account !== legs[1]?.scope.account) &&
    legs.every((f,i) => !!f && accounts.includes(parts[i]!.type) && f.scope.client === incoming.scope.client &&
      matches(figures[i+1]!, f) && !!f.asOf && f.asOf >= start && f.asOf <= note[1]!) &&
    factsFor(note[3]!).some(f => supportsReport(f, note[1]!, incoming, accounts));
  const total = { id, valid, field: "totals.contributions", left: label, right: "", skipCalc: true };
  return [
    { ...total, multiAccounts: accounts },
    ...parts.map((p,i) => ({
      id: p.id, field: legs[i]?.field ?? "", accountType: p.type, valid,
      left: label, right: "", skipCalc: true,
    })),
    ...(recap ? [netRecap ? { ...total, field: "totals.net_flows", left: "net flows" } : total] : []),
  ];
}
