import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import type { CitationContext } from "./answer-citations.js";
import { verifyFinancialClaims } from "./grounding.js";

const statement = z.object({
  period: z.object({ start: z.iso.date(), end: z.iso.date() }),
  totals: z.object({ transaction_count: z.number().int() }),
  transactions: z.array(z.object({
    row_id: z.string().regex(/^txn_[\w-]+$/), transaction_id: z.string(),
    account_type: z.string(), txn_type: z.string(), txn_date: z.iso.date(),
    amount: z.number(), symbol: z.string().nullish(),
  })),
});

// Only reassign receipts already present in the reply. Each posting must be
// unique even without its ID. In particular, neither amount nor date alone
// distinguishes two deposits, and a purchase needs the ticker and account.
const posting = /(?<![\w$+−-])\$((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?) ([\w.-]+) (contribution|deposit|purchase|buy)(?: in the ([\w-]+))? on (\d{4}-\d\d-\d\d) \[(txn_[\w-]+)\]/gi;
const purchaseAccount = /(?:^|[.!?]\s+)(?:Separately, )?(?:the )?([\w-]+) account (?:also )?(?:shows|records) an? $/i;
const quotedLedger = /(\[note_[\w-]+\])( [—–-] the (?:transaction )?ledger (?:confirms|shows) \$[\d,.]+ in contributions (?:during|for|in) [a-z]+(?: \d{4})?): /gi;

// Outside the independently reconciled quotation, only a complete affirmative
// posting can exchange IDs. A matching amount inside a denial, projection or
// pending transaction cannot establish that the transaction happened.
function standalonePosting(sentence: string) {
  const [match] = sentence.matchAll(posting);
  if (!match) return false;
  const prefix = sentence.slice(0,match.index).replace(/^[-*+] /,"");
  const suffix = sentence.slice(match.index + match[0].length);
  const trade = /^(purchase|buy)$/i.test(match[3]!);
  if (!/^(?:an? )?$/i.test(prefix) && !(trade && !match[4] && purchaseAccount.test(prefix))) return false;
  return /^\.?$/.test(suffix) || (trade && /^, which is a trade rather than a contribution\.?$/i.test(suffix));
}

/** Called for a single complete calendar month and an unambiguous household.
 * Apply the receipt permutation and total citations together or neither.
 * The original draft remains available to the citation audit. */
export function reconcileActivityCitations(text: string, record: unknown, id: string, context: CitationContext) {
  if (!text.includes("[txn_") || !context.evidence.has(id)) return text;
  const parsed = statement.safeParse(record);
  if (!parsed.success) return text;
  const { transactions, period, totals } = parsed.data;
  const ids = new Set(transactions.map(t => t.row_id));
  if (ids.size !== transactions.length || ids.size !== totals.transaction_count ||
      transactions.some(t => t.row_id !== t.transaction_id || t.txn_date < period.start || t.txn_date >= period.end)) return text;

  const receipts = new Map<string, string>();
  for (const match of text.matchAll(posting)) {
    const [, dollars, label, kind, account, date, cited] = match;
    if (!cited || receipts.has(cited) || !ids.has(cited) || !context.evidence.has(cited)) return text;
    const trade = /^(purchase|buy)$/i.test(kind!);
    const type = trade ? account ?? purchaseAccount.exec(text.slice(0,match.index))?.[1] : label;
    if (!type || (!trade && account)) return text;
    const value = Number(dollars!.replaceAll(",", ""));
    const rows = transactions.filter(t => t.txn_date === date && t.account_type.toLowerCase() === type.toLowerCase() &&
      (trade ? t.txn_type === "buy" && t.symbol === label && t.amount === -value
        : t.txn_type === "contribution" && t.amount === value));
    if (rows.length !== 1) return text;
    receipts.set(cited, rows[0]!.row_id);
  }
  const assigned = new Set(receipts.values());
  if (!receipts.size || assigned.size !== receipts.size || [...assigned].some(row => !receipts.has(row)) ||
      text.match(/\[txn_[\w-]+\]/g)?.length !== receipts.size) return text;

  const reordered = text.replace(/\[(txn_[\w-]+)\]/g, (_, cited) => "[" + receipts.get(cited) + "]");
  const candidate = reordered.replace(quotedLedger, "$1 [" + id + "]$2 [" + id + "]: ");
  if (candidate === text) return text;

  const check = (s: string) => verifyFinancialClaims(s,context.evidence,context.question,context.asOf);
  const before = check(text), after = check(candidate);
  if (before.length !== after.length) return text;
  const proven = new Set<string>();
  const totalsChecked = new Map<string,number>();
  for (const [i, claim] of after.entries()) {
    const prior = before[i]!;
    if (claim.sentence === prior.sentence) {
      if (!isDeepStrictEqual(claim,prior)) return text;
      continue;
    }
    if (claim.kind !== "amount" || claim.figure !== prior.figure || claim.value !== prior.value ||
        claim.status !== "verified" || claim.sourceIds.length !== 1) return text;
    const source = claim.sourceIds[0]!;
    if (source === id && claim.field === "totals.contributions") {
      totalsChecked.set(claim.sentence, (totalsChecked.get(claim.sentence) ?? 0) + 1);
      continue;
    }
    if (totalsChecked.get(claim.sentence) !== 2 && !standalonePosting(claim.sentence)) return text;
    if (receipts.get(prior.citedIds[0]!) !== source || !claim.field?.endsWith(".amount")) return text;
    proven.add(source);
  }
  if (candidate !== reordered && (totalsChecked.size !== 1 || [...totalsChecked.values()][0] !== 2)) return text;
  for (const [from,to] of receipts) if (from !== to && !proven.has(to)) return text;
  return candidate;
}
