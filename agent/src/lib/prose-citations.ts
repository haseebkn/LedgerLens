import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { assetKey, checkedInsertion, currentRequest, targetFields, type CitationContext } from "./answer-citations.js";
import { subjectPattern } from "./lookup-evidence.js";
import { verifyFinancialClaims, type FinancialClaim } from "./grounding.js";
import { activityMonth, currencyOf, recalculatePortfolio, reviewMarketValues, scalarNumber } from "./portfolio-arithmetic.js";
import { canonicalWarehouseRows } from "./warehouse-evidence.js";

type Row = Record<string, unknown>;
type Insertion = { at: number; id: string; fields: string[] };
type Rule = (sentence: string, claims: FinancialClaim[], earlier: FinancialClaim[]) => Insertion | undefined;

// Only the eligible sentence changes. In particular, a shared citation must
// never resolve a second, unrelated warning as a side effect.
function complete(text: string, context: CitationContext, rule: Rule) {
  if (/^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text)) return text;
  const before = verifyFinancialClaims(text, context.evidence, context.question, context.asOf);
  const expected: { id: string; field: string }[] = [];
  let candidate = "", offset = 0;
  for (let i = 0; i < before.length;) {
    const { sentence } = before[i]!;
    const start = i++;
    while (before[i]?.sentence === sentence) i++;
    const claims = before.slice(start, i);
    if (!claims.some(c => c.reason === "uncited") || sentence.startsWith("|")) continue;
    const index = text.indexOf(sentence, offset);
    if (index < 0 || index !== text.lastIndexOf(sentence) || index !== text.indexOf(sentence)) continue;
    const insert = rule(sentence, claims, before.slice(0, start));
    if (!insert) continue;
    const end = index + insert.at;
    candidate += text.slice(offset, end) + " [" + insert.id + "]";
    offset = end;
    for (const field of insert.fields) expected.push({ id: insert.id, field });
  }
  if (!expected.length) return text;
  return checkedInsertion(text, candidate + text.slice(offset), context, expected.length, (c, i) =>
    c.sourceIds.length === 1 && c.sourceIds[0] === expected[i]?.id && c.field === expected[i]?.field, before);
}

const endOfSentence = (s: string) => s.length - (/[.!?:]$/.test(s) ? 1 : 0);
const exact = (c: FinancialClaim, id: string, field: string, value: number) =>
  c.status === "verified" && c.field === field && c.value === value && c.sourceIds.length === 1 && c.sourceIds[0] === id;

function currentHousehold(text: string, record: Row, question: string) {
  if (!currentRequest(question, record)) return false;
  const owner = record.household_id ?? record.row_id;
  if ([...text.matchAll(/\bhh_[\w-]+/g)].some(m => m[0] !== owner)) return false;
  const titles = text.split(/\r?\n/).filter(line => /^#{1,2} /.test(line));
  return titles.length === 0 || (titles.length === 1 && typeof record.household_name === "string" &&
    subjectPattern(record.household_name).test(titles[0]!) &&
    !/\b(?:last|prior|previous|historical|forecast|as of|20\d\d)\b/i.test(titles[0]!));
}

const profile = z.object({
  row_id: z.string().regex(/^hh_[\w-]+$/),
  // Count-only replies need no policy. Validate the target fields separately.
  household: z.looseObject({ custodians: z.array(z.string().min(1)) }),
  accounts: z.array(z.object({
    account_id: z.string().regex(/^acct_[\w-]+$/), row_id: z.string(), household_id: z.string().optional(),
    status: z.literal("active"), custodian: z.string().min(1),
  })).min(1),
});

function sameCustodians(accounts: Row[], custodians: string[]) {
  const names = new Set(accounts.map(row => row.custodian));
  return names.size > 0 && names.size === custodians.length && new Set(custodians).size === names.size &&
    custodians.every(name => typeof name === "string" && name && names.has(name));
}

function accountCounts(s: string, claims: FinancialClaim[], record: Row, id: string, custodians: string[]) {
  if (claims.length !== 2 || claims[0]?.unit !== "account" || claims[1]?.unit !== "custodian" ||
      !Array.isArray(record.accounts) || claims[0].value !== record.accounts.length ||
      claims[1].value !== custodians.length || typeof record.household_name !== "string") return;
  const plain = s.replaceAll("**", "").replace(subjectPattern(record.household_name), "@owner");
  const count = /^(?:(?:To correct the premise: )?the ([\w-]+) is not @owner['’]s entire portfolio [—–-] )?(?:the household|@owner(?:['’]s household)?) (?:has|holds) \w+ active accounts across \w+ custodians?(?:, so the ([\w-]+) alone is not the entire portfolio)?[.:]?$/i.exec(plain);
  if (!count || /@owner/i.test(s) || (count[1] && count[2])) return;
  const accountType = count[1] ?? count[2];
  if (accountType && (!record.accounts.some(row => row.account_type === accountType) ||
      !record.accounts.some(row => row.account_type !== accountType && row.market_value > 0))) return;
  const at = count[2] ? s.search(/, so the /i) : endOfSentence(s);
  return { at, id, fields: ["accounts", id.startsWith("hh_") ? "household.custodians" : "custodians"] };
}

export function citeProfileFacts(text: string, record: Row, context: CitationContext, review?: Row) {
  if (!/\b(?:custodians?|target allocation)\b/i.test(text) || !currentHousehold(text, record, context.question) ||
      record.accounts_truncated || record.truncated || record.partial_result || record.has_more ||
      record.error || record.portfolio_projection) return text;
  const parsed = profile.safeParse(record);
  if (!parsed.success) return text;
  const { row_id, accounts, household: { custodians } } = parsed.data;
  if (accounts.some(row => row.row_id !== row.account_id || (row.household_id && row.household_id !== row_id)) ||
      new Set(accounts.map(row => row.account_id)).size !== accounts.length ||
      !sameCustodians(accounts, custodians) ||
      (record.account_count !== undefined && record.account_count !== accounts.length)) return text;
  if (review) {
    const id = review.result_id;
    if (typeof id !== "string" || review.household_name !== record.household_name || !reviewMarketValues(review) ||
        !Array.isArray(review.custodians) || !sameCustodians(accounts, review.custodians)) return text;
    return complete(text, context, (s, claims) => accountCounts(s, claims, review, id, custodians));
  }
  return complete(text, context, (s, claims) => {
    if (claims.length === 3 && claims.every(c => c.kind === "percentage" && c.reason === "uncited")) {
      const split = /^(?:\*\*Household facts:\*\* )?(\w+) risk profile, target allocation (\d[^()[\]]*?)\.?$/i.exec(s);
      const h = parsed.data.household;
      if (!split || h.household_id !== row_id || split[1]!.toLowerCase() !== h.risk_profile) return;
      const fields = targetFields(split[2]!, {equity_pct:h.target_equity_pct,
        fixed_income_pct:h.target_fixed_income_pct, cash_pct:h.target_cash_pct});
      if (fields) return { at:endOfSentence(s), id:row_id, fields:fields.map(key => "household.target_" + key) };
      return;
    }
    if (claims.length === 2) return accountCounts(s, claims, record, row_id, custodians);
    const header = /^(?:#{1,6} +)?(?:\*\*)?Accounts \((\d+) active,? (?:spanning|across|at) (\d+) custodians?\)(?::\*\*|(?:\*\*)?:?)$/i.exec(s);
    if (!header || Number(header[1]) !== accounts.length || Number(header[2]) !== custodians.length ||
        claims.length !== 1 || claims[0]!.unit !== "custodian") return;
    return { at: endOfSentence(s), id: row_id, fields: ["household.custodians"] };
  });
}

// Restatements must identify the same measure, owner and units as the
// previously verified claim. A matching magnitude alone is never sufficient.
function repeatedAllocation(s: string, claims: FinancialClaim[], earlier: FinancialClaim[], record: Row, id: string) {
  const summary = /^(?:\*\*(?:key )?(?:takeaway|summary):\*\* )?(?:(?:the )?(.+?)['’]s? )?(?:(\w+) )?target (?:is|calls for) [\d.]+% (equity|fixed[ -]income|cash), (?:but |and )?actual \3 (?:exposure |allocation )?is (?:only )?[\d.]+%, (?:a )?[+−-]?[\d.]+ pp drift\.?$/i.exec(s);
  if (!summary || claims.length !== 3 || typeof record.household_name !== "string") return;
  if (summary[1]) {
    const name = record.household_name.toLowerCase();
    const surname = name.split(/\s+/).at(-1)!;
    if (![name, "household", surname, surname + "s"].includes(summary[1].toLowerCase())) return;
  }
  if (summary[2] && summary[2].toLowerCase() !== record.risk_profile) return;
  const asset = assetKey(summary[3]!);
  if (!asset) return;
  const fields = ["allocation.target." + asset + "_pct", "allocation.actual." + asset + "_pct", "allocation.drift_pct." + asset];
  if (fields.every((field, i) => earlier.some(c => exact(c, id, field, claims[i]!.value)))) {
    return { at: endOfSentence(s), id, fields };
  }
}

function repeatedWeight(s: string, claim: FinancialClaim, earlier: FinancialClaim[], record: Row, id: string) {
  const weight = /\b([A-Z][A-Z0-9.-]{0,11}) (?:weight|concentration)(?: figure)? \((?:already )?(?:shown|reported) (?:at|as) \d+(?:\.\d+)?% of total AUM in the holdings table(?: above)?\)/.exec(s);
  if (!weight || !Array.isArray(record.holdings) || record.holdings_truncated || claim.kind !== "percentage") return;
  if (weight.index && !/\bpull the (?:exact )?$/.test(s.slice(0, weight.index))) return;
  const positions = record.holdings.flatMap((h, i) => h?.symbol === weight[1] ? [i] : []);
  if (positions.length !== 1) return;
  const field = "holdings." + positions[0] + ".weight_pct";
  if (earlier.some(c => c.sentence.startsWith("|") && exact(c, id, field, claim.value))) {
    return { at: weight.index + weight[0].length - 1, id, fields: [field] };
  }
}

export function citeReviewProse(text: string, record: Row, id: string, context: CitationContext) {
  if (!/\b(?:pp drift|holdings table|cash balance|active accounts across)\b/i.test(text) || !currentHousehold(text, record, context.question)) return text;
  const calculated = recalculatePortfolio(record, currencyOf(record));
  const accounts = reviewMarketValues(record, calculated);
  if (!accounts) return text;
  const total = calculated.get("total_cash_balance")?.value;
  return complete(text, context, (s, claims, earlier) => {
    if (/\b(?:prior|previous|last year|forecast|projected|hypothetical|excluding|instead of|used to)\b/i.test(s)) return;
    if (claims.length === 2 && Array.isArray(record.custodians) && Array.isArray(record.accounts) &&
        sameCustodians(record.accounts, record.custodians)) {
      return accountCounts(s, claims, record, id, record.custodians);
    }
    if (claims.length === 3 && claims.every(c => c.reason === "uncited")) {
      return repeatedAllocation(s, claims, earlier, record, id);
    }
    const first = claims[0]!;
    if (claims.length === 1 && first.kind === "percentage") return repeatedWeight(s, first, earlier, record, id);
    if (first.kind !== "amount" || total === undefined || first.value !== total || first.reason !== "uncited") return;
    const fields = ["total_cash_balance"];
    const sum = /^(?:[-*+] )?(?:total )?cash balance across (both|all) active accounts (?:totals|is) \$[\d,.]+(?= \()/i.exec(s);
    if (sum) {
      // Reconcile a full account breakdown, including the sources already
      // supplied on each component. Abort on duplicates or a missing row.
      const details = claims.slice(1);
      if ((sum[1]!.toLowerCase() === "both" && accounts.size !== 2) || details.length !== accounts.size ||
          new Set(details.map(c => c.sourceIds[0])).size !== accounts.size || !Array.isArray(record.accounts)) return;
      const parts = s.slice(sum[0].length + 2).split(")", 1)[0]!.split(";");
      if (!s.includes(")") || parts.length !== details.length) return;
      for (const [i, c] of details.entries()) {
        const index = record.accounts.findIndex(row => row.account_id === c.sourceIds[0]);
        const row = record.accounts[index];
        if (!row || parts[i]!.trim() !== row.account_type + ": " + c.figure + " [" + row.account_id + "]" ||
            !exact(c, row.account_id, "accounts." + index + ".cash_balance", row.cash_balance)) return;
      }
      return { at: sum[0].length, id, fields };
    }
    // "Including account cash" can refer to the allocation. Require both
    // measures to agree and an independently cited balance in this answer.
    const balance = /(?:^|\b(?:though|whereas) )(?:the )?current cash balance \(\$[\d,.]+ portfolio-wide, including account cash\)/i.exec(s);
    if (balance && claims.length === 1 && earlier.some(c => exact(c, id, fields[0]!, total)) &&
        earlier.some(c => exact(c, id, "allocation.actual.cash_value", total))) {
      return { at: balance.index + balance[0].length, id, fields };
    }
  });
}

const notes = z.array(z.object({
  row_id: z.string().regex(/^note_[\w-]+$/), doc_id: z.string(), kind: z.literal("meeting_note"),
  household_name: z.string().min(1), household_id: z.string().regex(/^hh_[\w-]+$/), snippet: z.string(),
})).min(1);

export function citeExpectedProceeds(text: string, rows: unknown[], client: string, context: CitationContext) {
  if (!client || !/\bproceeds\b/i.test(text) || !subjectPattern(client).test(context.question)) return text;
  const parsed = notes.safeParse(rows);
  if (!parsed.success || parsed.data.some(r => r.household_name !== client || r.doc_id !== r.row_id) ||
      new Set(parsed.data.map(r => r.household_id)).size !== 1 ||
      new Set(parsed.data.map(r => r.row_id)).size !== rows.length) return text;
  return complete(text, context, (s, claims, earlier) => {
    // An offer to follow up on expected proceeds cannot confirm receipt.
    const offer = /^(?:Let me know if you'd like me to|Would you like me to) (?:set a task to )?follow up (?:once|when) the (\$[\d,]+(?:\.\d\d)?) (?:net )?proceeds are expected to (?:land|arrive)(?=[,?.]|$)/i.exec(s);
    if (!offer || claims.length !== 1 || claims[0]!.figure !== offer[1]) return;
    const value = claims[0]!.value;
    const mentions = parsed.data.flatMap((row, i) => [...row.snippet.matchAll(/\bexpecting \$([\d,]+(?:\.\d\d)?) (?:in )?net proceeds\b/gi)]
      .map(m => ({ row, field: "." + i + ".snippet", amount: scalarNumber(m[1]) })));
    if (mentions.length !== 1) return;
    const { row, field, amount } = mentions[0]!;
    const conflict = /\b(?:not|never|no longer|cancelled|canceled|revised|disputed|received|already paid)\b/i;
    if (amount !== value || conflict.test(row.snippet)) return;
    if (earlier.some(c => exact(c, row.row_id, field, value) && !conflict.test(c.sentence) &&
        /\bexpecting\s+\*{0,2}\$[\d,.]+ (?:in )?net proceeds\b/i.test(c.sentence))) {
      return { at: offer[0].length, id: row.row_id, fields: [field] };
    }
  });
}

// When a meeting recap quotes a contribution or withdrawal citing only the note
// even though get_client_activity confirmed that exact amount this turn, append
// the verified ledger ID beside the note citation. Never add without full ledger proof.
export function citeVerifiedNoteActivity(text: string, record: Row, id: string, context: CitationContext) {
  if (/^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text) || typeof id !== "string" || !/^computed_activity_\w+$/.test(id) ||
      record.partial_result || record.transactions_truncated || !activityMonth(record) ||
      typeof record.household_id !== "string" || !/^hh_[\w-]+$/.test(record.household_id) ||
      [...text.matchAll(/\bhh_[\w-]+/g)].some(m => m[0] !== record.household_id)) return text;
  const before = verifyFinancialClaims(text, context.evidence, context.question, context.asOf);
  const targets = new Set<number>();
  let candidate = "", offset = 0;
  for (let i = 0; i < before.length;) {
    const { sentence } = before[i]!;
    const start = i++;
    while (before[i]?.sentence === sentence) i++;
    if (sentence.startsWith("|")) continue;
    const claims = before.slice(start, i);
    const failing = claims.flatMap((c, k) =>
      c.status !== "verified" && c.kind === "amount" && c.citedIds.length > 0 &&
      c.citedIds.every(cid => /^(?:note|email)_/.test(cid)) &&
      c.citedIds.some(cid => context.evidence.has(cid)) &&
      /\b(?:contribut(?:ions?|ed|ing)|deposits?|deposited|depositing|withdraw(?:als?|ing)|withdrew)\b/i.test(sentence)
        ? [{ claim: c, index: start + k }] : []);
    if (failing.length !== 1) continue;
    const index = text.indexOf(sentence, offset);
    if (index < 0 || index !== text.lastIndexOf(sentence)) continue;
    const { claim, index: claimIndex } = failing[0]!;
    const figPos = sentence.indexOf(claim.figure);
    if (figPos < 0 || sentence.indexOf(claim.figure, figPos + 1) >= 0) continue;
    const afterFig = sentence.slice(figPos + claim.figure.length).split(";")[0]!;
    const noteCit = /\[((?:note|email)_[\w-]+)\]/.exec(afterFig);
    const at = noteCit && claim.citedIds.includes(noteCit[1]!)
      ? figPos + claim.figure.length + noteCit.index + noteCit[0].length
      : endOfSentence(sentence);
    const end = index + at;
    candidate += text.slice(offset, end) + " [" + id + "]";
    offset = end;
    targets.add(claimIndex);
  }
  if (!targets.size) return text;
  const next = candidate + text.slice(offset);
  const after = verifyFinancialClaims(next, context.evidence, context.question, context.asOf);
  if (before.length !== after.length) return text;
  for (const [i, claim] of after.entries()) {
    const prior = before[i]!;
    if (!targets.has(i)) {
      if (prior.sentence === claim.sentence) {
        if (!isDeepStrictEqual(prior, claim)) return text;
      } else if (!(prior.status === "verified" && isDeepStrictEqual({ ...prior, sentence: claim.sentence }, claim))) {
        return text;
      }
      continue;
    }
    if (claim.status !== "verified" || claim.figure !== prior.figure || claim.value !== prior.value ||
        claim.kind !== prior.kind || claim.unit !== prior.unit ||
        claim.sourceIds.length !== 1 || claim.sourceIds[0] !== id ||
        !/^(?:totals\.(?:contributions|withdrawals)|transactions\.(?:\d+\.)?amount)$/.test(claim.field ?? "")) {
      return text;
    }
  }
  return next;
}

export function citeCustodianGap(text: string, record: Row, context: CitationContext) {
  const id = record.result_id;
  if (typeof id !== "string" || !/^computed_pgquery_\w+$/.test(id) || record.grouped_by !== "custodian" ||
      record.account_scope !== "active" || record.truncated !== false || !record.verified_columns ||
      record.partial_result || record.has_more || record.rows_truncated || record.restricted_population ||
      record.population_household_id || record.household_id || record.filters ||
      !/\b(?:gap|difference|leads?|more)\b/i.test(text)) return text;
  const rows = canonicalWarehouseRows(record);
  if (!Array.isArray(rows) || rows.length !== 2 || rows.some(row => typeof row.custodian !== "string" || !row.custodian)) return text;
  const totals = rows.map(row => scalarNumber(row.total_aum));
  const [a, b] = totals;
  if (a == null || b == null || a === b || totals.some(v => v === null || Math.round(v * 100) / 100 !== v)) return text;
  const cents = Math.abs(Math.round(a * 100) - Math.round(b * 100));
  const leader = rows[a > b ? 0 : 1].custodian;
  const trailer = rows[a > b ? 1 : 0].custodian;
  return complete(text, context, (s, claims, earlier) => {
    if (/\b(?:target|forecast|last|prior|projected|combined|together|tax|cash|fees|expected|historical|as of|20\d\d)\b/i.test(s)) return;
    const favor = /\b(?:gap|difference) (?:of|is) (?:(?:about|roughly|approximately) )?\$[\d,.]+ in (?:([\w &.-]+)['’]s favou?r|favou?r of ([\w &.-]+))\.?$/i.exec(s);
    const leads = /^(?:\*\*)?([\w &.-]+)(?:\*\*)? leads(?: (?:\*\*)?([\w &.-]+)(?:\*\*)?)? by (?:(?:about|roughly|approximately) )?\$[\d,.]+(?: in (?:total |active )?AUM)?\.?$/i.exec(s);
    const holdsMore = /^(?:\*\*)?([\w &.-]+)(?:\*\*)? (?:holds|has) (?:(?:about|roughly|approximately) )?\$[\d,.]+ more(?:(?: in)?(?: total| active)? AUM)? than (?:\*\*)?([\w &.-]+)(?:\*\*)?\.?$/i.exec(s);
    const namedLeader = (favor ? (favor[1] ?? favor[2]) : leads ? leads[1] : holdsMore ? holdsMore[1] : undefined)?.replace(/\.$/, "");
    const namedTrailer = (leads ? leads[2] : holdsMore ? holdsMore[2] : undefined)?.replace(/\.$/, "");
    if (!namedLeader || namedLeader !== leader || (namedTrailer && namedTrailer !== trailer)) return;
    const last = claims.at(-1)!;
    if (last.reason !== "uncited" || last.kind !== "amount" || last.value !== cents / 100) return;
    const pair = [...earlier, ...claims.slice(0, -1)].filter(c => c.kind === "amount").slice(-2);
    if (totals.every((value, i) => pair.some(c => exact(c, id, "rows." + i + ".total_aum", value!)))) {
      return { at: endOfSentence(s), id, fields: ["custodians.aum_difference"] };
    }
  });
}
