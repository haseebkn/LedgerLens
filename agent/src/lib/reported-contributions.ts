import type { Fact } from "./grounding.js";

// A client statement can corroborate what the client reported. It never
// establishes that the cash was posted. Keep it attached to the note fact
// so that replacing a note also replaces its assertion.
const reports = new WeakMap<Fact, { accounts: string[]; month: string; year?: string }>();

export function rememberContribution(fact: Fact, before: string, after: string) {
  const speaker = /(?:^|\n)([^\n:]+): (?:also,? )?I (?:put|contributed|deposited) $/i.exec(before);
  const detail = /^ across (?:my )?([\w-]+) (?:and|&) ([\w-]+) in ([a-z]+)(?: (\d{4}))?(?:\.(?:\s|$)|$)/i.exec(after);
  if (detail && speaker && speaker[1]!.trim().toLowerCase() === fact.scope.client?.toLowerCase()) {
    reports.set(fact, {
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
