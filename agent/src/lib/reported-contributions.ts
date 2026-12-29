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

const recapPattern = new RegExp(
  "^(?:she|he|they) (?:also )?(?:mentioned|reported) contributing # across (?:her |his |their )?" +
  "([\\w-]+) (?:and|&) ([\\w-]+) in ([a-z]+)(?: (\\d{4}))?\\s+[—–-]\\s+" +
  "(?:confirmed|verified) (?:in|by) the ledger as # ([\\w-]+) \\[(txn_[\\w-]+)\\] and # ([\\w-]+) \\[(txn_[\\w-]+)\\]," +
  " totall?ing # for ([a-z]+)(?: (\\d{4}))? \\[(computed_activity_[\\w-]+)\\]\\.?$", "i",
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

// The lead and closing amounts both cite the full monthly statement. The
// intervening amounts each cite their own transaction, in either order.
export function reportedContributions(
  text: string, previous: string, figures: Amount[], factsFor: (id: string) => Fact[],
) {
  if (figures.length !== 4) return;
  const recap = recapPattern.exec(text);
  if (!recap) return;
  const [, first, second, month, year, typeA, idA, typeB, idB, closingMonth, closingYear, id] = recap;
  const accounts = [first!.toLowerCase(), second!.toLowerCase()];
  const parts = [{ id: idA!, type: typeA!.toLowerCase() }, { id: idB!, type: typeB!.toLowerCase() }];
  const facts = factsFor(id!);
  const incoming = facts.find(f => f.field === "totals.contributions" && !f.incomplete);
  const period = incoming?.period;
  const label = (period?.month ?? month) + " contributions";
  const contributions = facts.filter(f => f.transactionType === "contribution");
  const count = facts.find(f => f.field === "transactions")?.value;
  const complete = facts.every(f => (f.field !== "totals.contribution_count" || f.value === contributions.length) &&
    (f.field !== "totals.transaction_count" || f.value === count));
  const legs = parts.map(p => factsFor(p.id).find(f => contributions.includes(f) && f.movementGroup?.datedRows &&
    !f.incomplete && f.scope.accountType === p.type && f.value > 0));
  const note = meeting.exec(previous.replace(/\*\*/g, ""));
  const owner = incoming?.scope.client?.toLowerCase();
  const start = incoming?.fromDate;
  const valid = complete && !!incoming && !!period?.household && !!start && !!owner && !!note &&
    (note[2]!.toLowerCase() === owner || note[2]!.toLowerCase() === owner.split(" ")[0]) &&
    month!.toLowerCase() === period.month.toLowerCase() && closingMonth!.toLowerCase() === month!.toLowerCase() &&
    (!year || year === period.year) && (!closingYear || closingYear === period.year) &&
    matches(figures[0]!, incoming) && matches(figures[3]!, incoming) &&
    contributions.length === 2 && accounts[0] !== accounts[1] && parts[0]!.type !== parts[1]!.type &&
    idA !== idB && legs[0]?.movementGroup === legs[1]?.movementGroup &&
    (!legs[0]?.scope.account || legs[0].scope.account !== legs[1]?.scope.account) &&
    legs.every((f,i) => !!f && accounts.includes(parts[i]!.type) && f.scope.client === incoming.scope.client &&
      matches(figures[i+1]!, f) && !!f.asOf && f.asOf >= start && f.asOf <= note[1]!) &&
    factsFor(note[3]!).some(f => supportsReport(f, note[1]!, incoming, accounts));
  const total = { id: id!, valid, field: "totals.contributions", left: label, right: "", skipCalc: true };
  return [
    { ...total, multiAccounts: accounts },
    ...parts.map((p,i) => ({
      id: p.id, field: legs[i]?.field ?? "", accountType: p.type, valid,
      left: label, right: "", skipCalc: true,
    })),
    total,
  ];
}
