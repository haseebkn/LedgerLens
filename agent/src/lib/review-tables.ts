// Structured advisor review. Render only from authorized tool results.
// Never replace a supplied amount, copy a nearby citation or run SQL.
import { NO_HOUSEHOLD_MATCH, NO_NOTE_MATCH } from "./citations.js";
import { createResultId } from "./result-id.js";
import { readCalendar, renderReviewDates } from "./review-dates.js";
import { accountMarketDifference, currencyOf, recalculatePortfolio, reviewMarketValues } from "./portfolio-arithmetic.js";
import { z } from "zod/v4";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";
import { citeAllocation, citeHouseholdMatches, citeReturnGap, currentRequest } from "./answer-citations.js";
import { citeEducationEstimate, citeReviewEvidence } from "./allocation-citations.js";
import { citeTaskHolding } from "./task-holding-citations.js";
import { citeCustodianGap, citeExpectedProceeds, citeProfileFacts, citePurchase, citeReviewProse, citeReviewSchedule, citeVerifiedNoteActivity, citeWithheldNote, dropTaskAttribution, resolveCustodianCorrection } from "./prose-citations.js";
import { citeRepeatedFigures, documentRows } from "./repeated-figures.js";
import { historicalMarketTotals } from "./warehouse-evidence.js";

const money = (n:number) => (n < 0 ? "-$" : "$") + Math.abs(n).toFixed(2);
const asset = ["equity","fixed_income","cash"] as const;
const accountType = z.enum(["RRSP","TFSA","RESP","FHSA","RRIF","LIRA","Taxable","Non-registered","Joint","Trust"]);
const percent = z.number().min(0).max(100);
const policy = z.object({equity_pct:percent,fixed_income_pct:percent,cash_pct:percent});
const review = z.object({
  result_id:z.string().regex(/^computed_review_[a-zA-Z0-9_]+$/),
  household_id:z.string().regex(/^hh_[a-zA-Z0-9_-]+$/),
  total_aum:z.number().positive(),
  allocation:z.object({
    actual:policy.extend({cash_pct:z.number(),equity_value:z.number(),fixed_income_value:z.number(),cash_value:z.number()}),
    target:policy,
    drift_pct:z.object({equity:z.number(),fixed_income:z.number(),cash:z.number()}),
  }),
  holdings:z.array(z.object({
    symbol:z.string().regex(/^[A-Z][A-Z0-9.-]{0,11}$/),market_value:z.number(),
    cost_basis:z.number(),weight_pct:percent,unrealized_gain:z.number()
  })).min(1)
});

export function renderReviewTables(input: unknown, household: string) {
  const data=review.parse(input);
  const {actual,target,drift_pct}=data.allocation;
  const ids=new Set(data.holdings.map(x=>x.symbol));
  if (data.household_id!==household || ids.size!==data.holdings.length ||
      Math.abs(asset.reduce((n,a)=>n+actual[a+"_value" as keyof typeof actual],0)-data.total_aum)>0.011 ||
      Math.abs(asset.reduce((n,a)=>n+target[a+"_pct" as keyof typeof target],0)-100)>0.011)
    throw new Error("Inconsistent review scope or totals");
  const source="["+data.result_id+"]";
  const allocation=["| Asset class | Actual | Target | Drift | Source |","|---|---|---|---|---|"];
  const holdings=["| Symbol | Market value | Weight (% of total AUM) | Unrealized gain | Source |","|---|---|---|---|---|"];
  for (const a of asset) {
    const pct=(a+"_pct") as keyof typeof target;
    const amount=actual[(a+"_value") as keyof typeof actual];
    allocation.push("| "+a.replace("_"," ")+" | "+actual[pct].toFixed(2)+"% ("+money(amount)+") | "+
      target[pct].toFixed(2)+"% | "+drift_pct[a].toFixed(2)+" pp | "+source+" |");
  }
  for (const r of data.holdings) holdings.push("| "+r.symbol+" | "+money(r.market_value)+" | "+
    r.weight_pct.toFixed(2)+"% | "+money(r.unrealized_gain)+" | "+source+" |");
  const text=allocation.join("\n")+"\n\n"+holdings.join("\n");
  const claims=verifyFinancialClaims(text,extractEvidence(JSON.stringify(input)));
  if (claims.length!==12+3*ids.size || claims.some(c=>c.status!=="verified" || c.sourceIds[0]!==data.result_id))
    throw new Error("Review table failed the evidence check");
  return {text,claims};
}


// Each directive selects a field, never a model-supplied number. Keep new
// output separate from the archived prose and verify against the same record.
export function reviewFact(input:unknown, field:string) {
  // A missing allocation target prevents a drift calculation but does not
  // remove evidence for unrelated account balances or actual weights.
  const data=review.extend({
    accounts:z.array(z.object({account_id:z.string().min(1)})).min(1),
    allocation:review.shape.allocation.extend({
      target:z.object({equity_pct:percent.nullable(),fixed_income_pct:percent.nullable(),cash_pct:percent.nullable()}),
      drift_pct:z.object({equity:z.number().nullable(),fixed_income:z.number().nullable(),cash:z.number().nullable()}),
    }),
    holdings:z.array(review.shape.holdings.element)
  }).parse(input);
  if (new Set(data.holdings.map(h=>h.symbol)).size!==data.holdings.length)
    throw Error("Duplicate holding");
  if (new Set(data.accounts.map(a=>a.account_id)).size!==data.accounts.length)
    throw Error("Duplicate account");
  const difference = /^market_difference\.(acct_[\w-]+)\.(acct_[\w-]+)$/.exec(field);
  if (difference || field === "cash.breakdown" || field === "cash.account_share" || field === "aum.breakdown") {
    return accountBreakdown(input as Record<string,unknown>, data.result_id, field.startsWith("cash."), difference, field==="cash.account_share");
  }
  const {actual,target,drift_pct}=data.allocation;
  let body:string | undefined;
  for (const a of asset) {
    const key=(a+"_pct") as keyof typeof target;
    const name=a.replace("_"," ");
    if (field===a+".comparison" && target[key]!==null && drift_pct[a]!==null) {
      // The market value column is the denominator of the weight, never
      // the value of just the asset class being compared.
      if (!reviewMarketValues(input as ToolRow)) throw Error("Incomplete portfolio comparison");
      const label=name[0]!.toUpperCase()+name.slice(1);
      const table=["| Market value | "+label+" weight (% of total AUM) | Policy (target) weight | Gap | Source |",
        "|---|---|---|---|---|",
        "| "+money(data.total_aum)+" | "+actual[key].toFixed(2)+"% | "+target[key].toFixed(2)+"% | "+
          drift_pct[a].toFixed(2)+" pp | ["+data.result_id+"] |"].join("\n");
      const claims=verifyFinancialClaims(table,extractEvidence(JSON.stringify(input)));
      const fields=["total_aum","allocation.actual."+key,"allocation.target."+key,"allocation.drift_pct."+a];
      if (claims.length!==fields.length || claims.some((c,i)=>c.field!==fields[i] ||
          c.status!=="verified" || c.sourceIds[0]!==data.result_id)) throw Error("Inconsistent portfolio comparison");
      return table;
    }
    if (field===a+".drift" && drift_pct[a]!==null) body=name+" drift is "+drift_pct[a].toFixed(2)+" pp";
    if (field===a+".actual") body=name+" actual allocation is "+actual[key].toFixed(2)+"%";
    if (field===a+".target" && target[key]!==null) body=name+" target is "+target[key].toFixed(2)+"%";
  }
  if (field==="cash.value") {
    const calculated = recalculatePortfolio(input as Record<string,unknown>);
    const pct = calculated.get("allocation.actual.cash_pct");
    if (!pct || Math.abs(pct.value-actual.cash_pct)>0.011)
      throw Error("Inconsistent cash allocation");
    body="Portfolio cash is "+money(actual.cash_value);
  }
  if (field==="cash.account_balance") {
    const balance=recalculatePortfolio(input as Record<string,unknown>).get("total_cash_balance");
    if (!balance) throw Error("Incomplete account cash balances");
    body="Total cash balance is "+money(balance.value);
  }
  if (field==="accounts") {
    body="Portfolio has "+data.accounts.length+" accounts";
  }
  for (const h of data.holdings) if (field===h.symbol+".weight")
    body=h.symbol+" weight is "+h.weight_pct.toFixed(2)+"% of total AUM";
  if (!body) throw Error("Unknown portfolio fact");
  return checkedFact(body[0]!.toUpperCase()+body.slice(1),data.result_id,input);
}

// Only the ordered IDs come from the model. Render all inputs and the
// result together or withhold the entire comparison on any evidence gap.
function accountBreakdown(record:ToolRow, id:string, cash:boolean, difference:RegExpExecArray|null, share=false) {
  const rows = z.array(z.object({
    account_id:z.string(), account_type:accountType.optional(), as_of_date:z.iso.date(),
    market_value:z.number(), cash_balance:cash ? z.number() : z.unknown(),
  })).parse(record.accounts);
  const byId = new Map(rows.map(row=>[row.account_id,row]));
  const ids = difference ? [difference[1]!,difference[2]!] : [...byId.keys()];
  let summary:string;
  if (difference) {
    const amount = accountMarketDifference(record, ids[0]!, ids[1]!);
    if (amount === null) throw Error("Incomparable account values");
    summary = "Market value difference ("+ids[0]+" minus "+ids[1]+") is "+money(amount);
  } else {
    const totals = recalculatePortfolio(record, currencyOf(record));
    if (!reviewMarketValues(record,totals)) throw Error("Inconsistent account values");
    const total = totals.get(cash ? "total_cash_balance" : "total_aum");
    if (!total) throw Error("Missing account total");
    if (cash) {
      let sum = 0;
      for (const row of rows) {
        const cents = Math.round(Number(row.cash_balance)*100);
        sum += cents;
        if (cents/100 !== row.cash_balance || !Number.isSafeInteger(sum))
          throw Error("Invalid cash balance");
      }
      if (sum/100 !== total.value) throw Error("Inconsistent cash total");
    }
    summary = (cash ? "Total cash balance is " : "Total active AUM is ")+money(total.value);
  }
  const lines = ids.map(accountId=>{
    const row = byId.get(accountId)!;
    return (row.account_type ? row.account_type+" account" : "Account")+(cash ? " cash balance" : " market value")+
      " as of "+row.as_of_date+" is "+money(cash ? Number(row.cash_balance) : row.market_value)+" ["+accountId+"].";
  });
  if (difference) lines.push("Calculated from the cited market values:");
  lines.push(summary+" ["+id+"].");
  const sources = [...ids,id];
  if (share) {
    const aum = Number(record.total_aum);
    const balance = rows.reduce((sum,row)=>sum+Math.round(Number(row.cash_balance)*100),0);
    const cents = Math.round(aum*100);
    if (!Number.isSafeInteger(cents) || cents<=0 || balance<0 || balance>cents) throw Error("Invalid cash share");
    // Divide in cents and round once, including exact half-basis-point ties.
    const bps = (BigInt(balance)*10000n + BigInt(cents)/2n) / BigInt(cents);
    lines.push("Total active AUM is "+money(aum)+" ["+id+"].",
      "Account cash balances are "+(Number(bps)/100).toFixed(2)+"% of total active AUM ["+id+"].");
    sources.push(id,id);
  }
  const text = lines.join("\n\n");
  const claims = verifyFinancialClaims(text,extractEvidence(JSON.stringify(record)));
  if (claims.length !== sources.length || claims.some((claim,i)=>
      claim.status !== "verified" || claim.sourceIds[0] !== sources[i])) throw Error("Account figures failed evidence check");
  return text;
}

function activityFact(input:unknown,id:string) {
  if (id==="contributions" || id==="net_flows" || id==="gross_movement") {
    const activity=z.object({period:z.object({start:z.iso.date(),end:z.iso.date(),end_inclusive:z.literal(false)}),
      totals:z.object({contributions:z.number().nonnegative(),withdrawals:z.number().nonpositive().optional(),
        net_flows:z.number().optional()}),result_id:z.string()}).parse(input);
    const date=new Date(activity.period.start+"T00:00:00Z");
    const next=new Date(date);
    next.setUTCMonth(next.getUTCMonth()+1);
    if (date.getUTCDate()!==1 || next.toISOString().slice(0,10)!==activity.period.end) throw Error("Require a full month");
    const month=date.toLocaleString("en-US",{month:"long",year:"numeric",timeZone:"UTC"});
    const {contributions,withdrawals,net_flows}=activity.totals;
    if (id==="contributions")
      return checkedFact("Total "+month+" contributions were $"+contributions.toFixed(2),activity.result_id,input);
    if (withdrawals===undefined || net_flows===undefined ||
        Math.round(contributions*100)+Math.round(withdrawals*100)!==Math.round(net_flows*100))
      throw Error("Activity totals do not reconcile");
    const amount=id==="net_flows" ? net_flows : (Math.round(contributions*100)-Math.round(withdrawals*100))/100;
    const label=id==="net_flows" ? "net flows were " : "gross cash movement was ";
    return checkedFact("For "+month+", "+label+money(amount),activity.result_id,input);
  }
  const {transactions}=z.object({transactions:z.array(z.unknown())}).parse(input);
  const rows=transactions.filter(r=>(r as {transaction_id?:string})?.transaction_id===id);
  if (rows.length!==1) throw Error("No unique contribution");
  const txn=z.object({row_id:z.literal(id),txn_type:z.literal("contribution"),
    account_type:accountType,
    amount:z.number().positive(),txn_date:z.string().regex(/^\d{4}-\d\d-\d\d$/)}).parse(rows[0]);
  return checkedFact(txn.account_type+" contribution of $"+txn.amount.toFixed(2)+" on "+txn.txn_date,id,input);
}

function checkedFact(body:string,id:string,input:unknown) {
  const line=body+" ["+id+"].";
  const claims=verifyFinancialClaims(line,extractEvidence(JSON.stringify(input)));
  if (claims.length!==1 || claims[0]!.status!=="verified" || claims[0]!.sourceIds[0]!==id)
    throw Error("Fact failed the evidence check");
  return line;
}

function historicalComparison(record: ToolRow, owner: string, source: string) {
  const {symbol} = record;
  const series = historicalMarketTotals(record).sort((a,b) => a.as_of_date.localeCompare(b.as_of_date));
  if (series.length !== 2 || record.result_id !== source || record.population_household_id !== owner ||
      typeof symbol !== "string" || !/^[A-Z][A-Z0-9.-]{0,12}$/.test(symbol)) throw Error("Expected two complete snapshots");
  const [older, newer] = series as [typeof series[number], typeof series[number]];
  const cite = " [" + source + "].";
  const totals = series.map(point => symbol + " market value was " + money(point.market_value) +
    " on " + point.as_of_date + cite);
  const change = Math.round(newer.market_value * 100) - Math.round(older.market_value * 100);
  totals.push("Market value change: " + money(change/100) + " from " + older.as_of_date + " to " + newer.as_of_date + cite);
  const text = totals.join("\n\n");
  const claims = verifyFinancialClaims(text, extractEvidence(JSON.stringify(record)));
  if (claims.length !== 3 || claims.some(claim => claim.status !== "verified" ||
      claim.sourceIds.length !== 1 || claim.sourceIds[0] !== source)) throw Error("Historical comparison failed evidence checks");
  return text;
}

// The profile query returns active accounts in cents and hundredths of a
// percentage point. Do not silently round, coerce missing values to zero or
// infer a row ID from an account type (a household can have two of one type).
const profileNumber=z.number().refine(n=>Number.isSafeInteger(Math.round(n*100)) && Math.round(n*100)/100===n);
const profileMoney=(n:number)=>(n<0 ? "-$" : "$")+Math.abs(n).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
export function renderProfileSummary(input:unknown, household:string) {
  if (!householdId(household)) throw Error("Invalid household");
  const data=z.object({
    row_id:z.literal(household),
    household_id:z.literal(household).optional(),
    error:z.null().optional(),
    partial_result:z.literal(false).optional(),
    truncated:z.literal(false).optional(),
    has_more:z.literal(false).optional(),
    portfolio_projection:z.literal(false).optional(),
    household:z.object({
      household_id:z.literal(household), total_aum:z.number(), custodians:z.array(z.string().regex(/^[\p{L}\d][\p{L}\d .&'\u2019-]{0,60}$/u)).min(1),
      risk_profile:z.string().regex(/^[a-z][a-z _-]{0,30}$/i).nullish(),
      last_review_date:z.iso.date().nullish(), next_review_date:z.iso.date().nullish(),
      target_equity_pct:z.coerce.number().nullish(), target_fixed_income_pct:z.coerce.number().nullish(), target_cash_pct:z.coerce.number().nullish(),
    }),
    accounts:z.array(z.object({
      status:z.literal("active"),custodian:z.string(),as_of_date:z.iso.date(),
      row_id:z.string().regex(/^acct_[\w-]+$/),account_id:z.string(),account_type:accountType,
      household_id:z.literal(household).optional(),client_id:z.literal(household).optional(),
      market_value:profileNumber,cash_balance:profileNumber,ytd_return_pct:profileNumber,
    }).refine(a=>a.row_id===a.account_id)).min(1),
  }).parse(input);
  const h=data.household, source=" ["+household+"].";
  const total=recalculatePortfolio(input as ToolRow, currencyOf(input as ToolRow)).get("total_aum");
  const names=[...new Set(data.accounts.map(a=>a.custodian))];
  if (total?.method!=="sum" || total.value!==h.total_aum || names.length!==h.custodians.length ||
      names.some(name=>!h.custodians.includes(name)) || new Set(data.accounts.map(a=>a.as_of_date)).size!==1)
    throw Error("Inconsistent profile totals");
  const list=h.custodians.length===1 ? h.custodians[0]! : h.custodians.slice(0,-1).join(", ")+" and "+h.custodians.at(-1);
  const lines=["Combined total AUM is "+profileMoney(h.total_aum)+" across "+list+source];
  const target=[h.target_equity_pct,h.target_fixed_income_pct,h.target_cash_pct];
  if (target.every(n=>typeof n==="number") && Math.abs(target.reduce((n,x)=>n!+x!,0)!-100)<=0.011)
    lines.push("Target allocation is "+target.map((n,i)=>n+"% "+["equity","fixed income","cash"][i]).join(" / ")+source);
  const expected=lines.length===2 ? 4 : 1;
  const details=[h.risk_profile && "risk profile is "+h.risk_profile, h.last_review_date && "last review was "+h.last_review_date,
    h.next_review_date && "next review is scheduled for "+h.next_review_date].filter((s):s is string=>!!s).join(", ");
  if (details) lines.push(details[0]!.toUpperCase()+details.slice(1)+source);
  const table=["| Account | Custodian | Market value | Cash balance | YTD return | As of | Source |",
    "|---|---|---|---|---|---|---|"];
  for (const a of data.accounts) {
    table.push("| "+[a.account_type,a.custodian,profileMoney(a.market_value),profileMoney(a.cash_balance),
      a.ytd_return_pct.toFixed(2)+"%",a.as_of_date,"["+a.row_id+"]"].join(" | ")+" |");
  }
  const text="**Household facts:** "+lines.join(" ")+"\n\n"+table.join("\n");
  const claims=verifyFinancialClaims(text,extractEvidence(JSON.stringify(input)));
  const fields=["market_value","cash_balance","ytd_return_pct"];
  if (claims.length!==expected+fields.length*data.accounts.length || claims.some((c,i)=>{
    if (c.status!=="verified" || c.sourceIds.length!==1) return true;
    if (i<expected) return c.sourceIds[0]!==household;
    const offset=i-expected, row=Math.floor(offset/fields.length);
    return c.sourceIds[0]!==data.accounts[row]!.row_id || c.field!=="accounts."+row+"."+fields[offset%fields.length];
  }))
    throw Error("Profile summary failed the evidence check");
  return text;
}

export function missingFact(reason:string) {
  switch(reason) {
    case "activity": return "Check the transaction ledger before reporting a contribution from a note.";
    case "estimate": return "The notes describe a plan. Confirm the budget and time horizon before estimating costs.";
    case "identity": return "The household match is ambiguous. Please select the intended household.";
    case "comparison": return "Request a scoped comparison with explicit totals and denominators before reporting a difference or average.";
    default: return "Financial figure unavailable. Request a fresh result.";
  }
}

type ToolRow=Record<string,unknown>;
const rowObject=(x:unknown):x is ToolRow=>!!x && typeof x==="object" && !Array.isArray(x);
const householdId=(x:unknown):x is string=>typeof x==="string" && /^hh_[\w-]+$/.test(x);
type Current={id:string;household:string;record:ToolRow};

// A complete allocation table doesn't establish the account sum by itself.
function reviewAum({record,id,household}:Current, text:string, turn?:ReturnType<typeof extractEvidence>) {
  if (typeof record.total_aum!=="number" || !reviewMarketValues(record)) return;
  const evidence=turn ?? extractEvidence(JSON.stringify(record));
  const verifiedTotal=(line:string)=>verifyFinancialClaims(line,evidence).some(c=>
    c.status==="verified" && c.field==="total_aum" && c.method==="sum" &&
    c.sourceIds.length===1 && (c.sourceIds[0]===id || c.sourceIds[0]===household));
  const line="Total household AUM is "+profileMoney(record.total_aum)+" ["+id+"].";
  if (verifiedTotal(line) && !verifiedTotal(text)) return line;
}

const cashFlows = z.object({
  period_end:z.iso.date(), contributions:z.number().nonnegative(), withdrawals:z.number().nonpositive(),
  net_flows:z.number(), dividends:z.number(), transaction_scope:z.literal("all transaction types"),
  account_scope:z.literal("Historical household transactions include closed accounts."),
  truncated:z.literal(false).optional(), partial_result:z.literal(false).optional(),
  has_more:z.literal(false).optional(), error:z.null().optional(),
});

// The trailing window comes from the review, even when the advisor also
// checked one calendar month. Dividends are separate from external flows.
function reviewFlows({record,id}:Current) {
  const parsed=cashFlows.safeParse(record.cash_flows_12m);
  if (!parsed.success || record.cash_flows_12m_truncated || record.transactions_truncated || !reviewMarketValues(record) ||
      !Array.isArray(record.accounts) || record.accounts.some(a=>a.as_of_date!==parsed.data.period_end)) return;
  const flows=parsed.data;
  const fields=["contributions","withdrawals","net_flows","dividends"] as const;
  const cents=(v:number)=>Math.round(v*100);
  if (fields.some(key=>!Number.isSafeInteger(cents(flows[key])) || cents(flows[key])/100!==flows[key]) ||
      cents(flows.contributions)+cents(flows.withdrawals)!==cents(flows.net_flows)) return;
  const labels=["Contributions","Withdrawals","Net cash flow","Dividends"];
  const text="**Cash flows for the 12 months ending "+flows.period_end+"** ["+id+"]\n\n"+
    fields.map((key,i)=>labels[i]+" "+money(flows[key])+" ["+id+"].").join(" ")+" "+flows.account_scope;
  const claims=verifyFinancialClaims(text,extractEvidence(JSON.stringify(record)));
  if (claims.length===fields.length && claims.every((c,i)=>c.status==="verified" && c.sourceIds.length===1 &&
      c.sourceIds[0]===id && c.field==="cash_flows_12m."+fields[i] && c.value===flows[fields[i]!])) return text;
}

function fullReviewRequest(question:string, record:ToolRow) {
  // These modifiers describe the cash-flow window or a meeting, rather
  // than asking for a historical or projected portfolio snapshot.
  const request = question.replace(/\b(?:last|past) (?:12|twelve) months\b/gi,"")
    .replace(/\b(?:at|for) (?:the|our|her|his|their) next meeting\b/gi,"");
  return /\bportfolio review\b/i.test(request) && currentRequest(request,record) &&
    !/\b(?:only|just|omit|skip|exclude|no|do not|don['’]t|limited to|focus (?:on|solely)|what|how much|how many)\b/i.test(request);
}

const statedFlows = /\b(?:12|twelve)[ -]?(?:mo(?:nth)?s?|m)\b[^\n]{0,50}\b(?:flows?|contributions?|withdrawals?|dividends?)\b|\b(?:flows?|contributions?|withdrawals?|dividends?)\b[^\n]{0,50}\b(?:12|twelve)[ -]?(?:mo(?:nth)?s?|m)\b/i;

// A profile refresh normally evicts a review from extractEvidence. Reuse
// that result only when both projections expose the same portfolio snapshot.
function sameProfile(profile:ToolRow,review:ToolRow) {
  const h=profile.household;
  if (!rowObject(h) || profile.partial_result || profile.portfolio_projection ||
      h.total_aum!==review.total_aum || !Array.isArray(profile.accounts) ||
      !Array.isArray(review.accounts) || profile.accounts.length!==review.accounts.length) return false;
  const accounts=new Map<string,ToolRow>();
  for (const row of review.accounts) {
    if (!rowObject(row) || typeof row.account_id!=="string" || accounts.has(row.account_id)) return false;
    accounts.set(row.account_id,row);
  }
  for (const row of profile.accounts) {
    if (!rowObject(row) || typeof row.account_id!=="string" || row.status!=="active") return false;
    const prior=accounts.get(row.account_id);
    if (!prior || typeof row.as_of_date!=="string" || !Number.isFinite(row.market_value) ||
        ["as_of_date","custodian","account_type","market_value","cash_balance","ytd_return_pct"]
          .some(key=>row[key]!==prior[key])) return false;
    accounts.delete(row.account_id);
  }
  const target=rowObject(review.allocation) && review.allocation.target;
  if (!rowObject(target)) return false;
  return asset.every(a=>{
    const value=h["target_"+a+"_pct"];
    return value===null ? target[a+"_pct"]===null :
      (typeof value==="number" || (typeof value==="string" && value.trim()!=="")) &&
      Number(value)===target[a+"_pct"];
  });
}

function profileMember(record:ToolRow, name:unknown) {
  return typeof name==="string" && !!name.trim() && !record.members_truncated && Array.isArray(record.members) &&
    record.members.filter(m=>rowObject(m) && m.full_name===name && (!m.household_id || m.household_id===record.row_id)).length===1;
}

function jointSurname(record:ToolRow, name:unknown) {
  return typeof name==="string" && /^[\p{L}’'-]{2,}$/u.test(name) && typeof record.household_name==="string" &&
    record.household_name.includes(" & ") && record.household_name.split(" ").at(-1)===name;
}

// Expand a single related directive into the requested breakdown. Do not
// infer a household ratio from an account-specific or hypothetical question.
function requestedBreakdown(field:string, question:string) {
  if (/\b(?:historical|previous|projected|if|which account|each account|per account|RRSP|TFSA|RESP|FHSA|RRIF|LIRA|taxable|non-registered|acct_[\w-]+)\b/i.test(question)) return field;
  if (/^cash\.(?:value|account_balance|breakdown|actual)$/.test(field) &&
      /\baccount cash\b|\bcash balances?\b/i.test(question) &&
      /\b(?:percent(?:age)?|share|proportion|weight|fraction)\b|%/i.test(question) &&
      /\bAUM\b|assets under management/i.test(question) &&
      !/\b(?:target|policy|drift|excluding cash)\b/i.test(question)) return "cash.account_share";
  const metric = /^(equity|fixed_income|cash)\.(?:actual|target|drift)$/.exec(field);
  if (metric && /\bone[- ]row\b/i.test(question) && /\bmarket value\b/i.test(question) &&
      /\b(?:policy|target) weight\b/i.test(question) && /\b(?:gap|drift)\b/i.test(question) &&
      !/\b(?:class|equity|fixed[ -]income|cash) (?:market )?value\b/i.test(question)) {
    const requested = [...question.matchAll(/\b(equity|fixed[ -]income|cash) weight\b/gi)];
    if (requested.length===1 && requested[0]![1]!.toLowerCase().replace(/[ -]/,"_")===metric[1])
      return metric[1]+".comparison";
  }
  return field;
}

export class TurnReviewTables {
  private calendar?: ReturnType<typeof readCalendar>;
  private current?: Current;
  private activity?: Current;
  private profile?: ToolRow;
  private summary?: ToolRow;
  private clientSearch?: string;
  private trades: ToolRow[]=[];
  private failedReads=0;
  private documents: ReturnType<typeof documentRows>=[];
  private households=new Set<string>();
  private ambiguous=false;
  private observations=0;
  private profileCalls=0;
  private currentCalls=0;
  private activityCalls=0;
  private failedTasks=0;
  private task?: {record:ToolRow; input:unknown};
  private initialProfile?: ToolRow;
  private lookup?: {query:string; record:ToolRow};
  private notes?: {client?:string; rows:unknown[]};
  private foundNotes?: unknown[];
  private noteReads=0;
  private draftProfile?: ToolRow;
  private draftReceipt?: ToolRow;
  private warehouse?: ToolRow;
  constructor(private readonly evidence?: ReturnType<typeof extractEvidence>) {}

  private noteOwner(row:unknown) {
    if (!rowObject(row)) return;
    for (const id of [row.household_id,row.row_id,row.population_household_id,
      rowObject(row.household) && row.household.household_id]) {
      if (householdId(id)) this.households.add(id);
    }
  }

  observe(name:string,content:string,input?:unknown) {
    this.observations++;
    if (name==="query_warehouse") this.warehouse=undefined;
    // Failed task attempts have no receipt. Only a successful, single task
    // following a verified review can supply a title to corroborate.
    if (name==="create_task" && this.current && !this.task && !content) this.failedTasks++;
    // A later tool call (even a failed refresh) invalidates the profile fallback,
    // except a valid single-household get_client_activity alongside the same profile.
    const previousProfile=this.profile;
    this.profile=undefined;
    const activity=name==="get_client_activity";
    const profile=name==="get_client_profile";
    const portfolio=name==="prepare_portfolio_review";
    const previous=this.current;
    if (activity || name==="find_clients") this.activity=undefined;
    // Invalidate both the review and the account table even on a failed refresh.
    if (portfolio || profile || name==="find_clients") this.current=this.summary=undefined;
    if (name==="find_clients") this.clientSearch=undefined;
    if (this.ambiguous) return;
    let record:unknown;
    try { record=JSON.parse(content); }
    catch {
      if (name==="search_notes" && content===NO_NOTE_MATCH) this.noteReads++;
      // A lookup that failed might have returned something that disagrees.
      if (content!==NO_NOTE_MATCH && content!==NO_HOUSEHOLD_MATCH) this.failedReads++;
      if (profile) this.activity=undefined;
      return;
    }
    // Inspect structured identity fields only. Never infer identity from
    // snippets, titles, summaries, or account number substrings.
    this.noteOwner(record);
    if (this.observations===1 && rowObject(record)) this.calendar=readCalendar(name,record);
    if (Array.isArray(record)) record.forEach(row=>this.noteOwner(row));
    if (rowObject(record)) {
      if (name==="find_clients" && typeof record.result_id==="string") this.clientSearch=record.result_id;
      if (this.observations===1 && profile && record.status==="ambiguous" &&
          rowObject(input) && typeof input.client_id==="string") {
        this.lookup={query:input.client_id.trim(),record};
      }
      for (const rows of [record.households,record.clients,record.rows,record.hits]) {
        if (Array.isArray(rows)) rows.forEach(row=>this.noteOwner(row));
      }
      if (record.status==="ambiguous" || (Array.isArray(record.households) && record.households.length>1))
        this.ambiguous=true;
      if (record.portfolio_projection===true) this.current=this.summary=undefined;
    }
    if (this.households.size>1 || this.ambiguous) {
      this.current=this.activity=undefined;
      this.ambiguous=true;
      return;
    }
    if (name==="search_notes" || profile) this.documents.push(...documentRows(record));
    if (name==="search_notes" && Array.isArray(record)) {
      this.foundNotes=record;
      this.noteReads++;
    } else if (name==="find_clients" && rowObject(record) && !record.truncated) this.noteReads++;
    if (this.observations===1 && name==="search_notes" && Array.isArray(record) && rowObject(input) &&
        (input.client_id===undefined || typeof input.client_id==="string")) {
      this.notes={client:input.client_id?.trim(),rows:record};
    }
    if (!rowObject(record)) return;
    // A draft receipt establishes the subject and action only. The amount
    // must be independently supported by the preceding documents and profile.
    if (this.observations===3 && name==="draft_follow_up" && this.notes && previousProfile &&
        rowObject(input) && rowObject(record.proposal) && !record.error && !record.truncated && !record.partial_result) {
      const p=record.proposal;
      const subjects=[previousProfile.row_id,previousProfile.household_name];
      // A search may use one member's name or a shared surname. Require every returned
      // document to identify the full household subsequently confirmed by
      // the profile and receipt. A surname alone cannot establish identity.
      const query=this.notes.client;
      const sameFamily=(profileMember(previousProfile,query) || jointSurname(previousProfile,query)) && this.notes.rows.length>0 &&
        this.notes.rows.every(hit=>rowObject(hit) && hit.household_id===previousProfile.row_id &&
          hit.household_name===previousProfile.household_name);
      if (typeof record.proposal_id==="string" && /^prop_[\w-]+$/.test(record.proposal_id) &&
          record.proposal_id===p.proposalId && this.evidence?.has(record.proposal_id) &&
          record.status==="pending" && p.status==="pending" && p.kind==="draft_follow_up" &&
          p.householdId===previousProfile.row_id && p.householdName===previousProfile.household_name &&
          typeof input.client_id==="string" && subjects.includes(input.client_id) &&
          (this.notes.client===undefined || subjects.includes(this.notes.client) || sameFamily)) {
        this.draftProfile=previousProfile;
        this.draftReceipt=p;
      }
    }
    if (name==="create_task" && this.current) this.task={record,input};
    if (name==="query_warehouse") this.warehouse=record;
    if (profile) {
      const id=[record.household_id,record.row_id,rowObject(record.household) && record.household.household_id].find(householdId);
      if (id && record.row_id===id && rowObject(record.household) && record.household.household_id===id &&
          !record.partial_result && !record.truncated && Array.isArray(record.accounts)) {
        this.profile=this.summary=record;
        this.profileCalls++;
      } else this.failedReads++;
      if (this.observations===1) this.initialProfile=this.profile;
      if (this.notes && (!rowObject(input) || typeof input.client_id!=="string" ||
          (![record.row_id,record.household_name].includes(input.client_id) && !profileMember(record,input.client_id) &&
            !(input.client_id===this.notes.client && jointSurname(record,input.client_id))) ||
          record.error || record.has_more || record.portfolio_projection)) this.notes=undefined;
      if (!id) this.activity=undefined;
      if (!previous || previous.household!==id || !sameProfile(record,previous.record)) return;
      this.current=previous;
      // Restore just the reviewed aggregate, never its old nested account,
      // note or household rows. The freshly read profile owns those IDs.
      if (this.evidence && !this.evidence.has(previous.id)) {
        const facts=extractEvidence(JSON.stringify(previous.record)).get(previous.id);
        if (facts) this.evidence.set(previous.id,facts);
        else this.current=undefined;
      }
      return;
    }
    if ((!activity && !portfolio) || !householdId(record.household_id)) return;
    const {result_id,...payload}=record;
    if (typeof result_id!=="string" || result_id!==createResultId(activity?"activity":"review",payload) || record.partial_result) return;
    const result={id:result_id,household:record.household_id,record};
    if (activity) {
      this.activity=result;
      this.activityCalls++;
      if (!record.error && !record.truncated && !record.has_more && !record.transactions_truncated && Array.isArray(record.transactions))
        this.trades.push(...record.transactions.filter(rowObject));
      if (previousProfile && previousProfile.row_id===record.household_id) this.profile=previousProfile;
    } else if (Array.isArray(record.accounts) && record.accounts.length &&
      record.weight_basis==="total_aum" && record.drift_unit==="percentage_points") {
      this.current=result;
      this.currentCalls++;
    }
  }

  // Two calls may support account counts only when the latest review
  // confirms the complete, immediately preceding profile. A single verified
  // activity check for the same household preserves those repairs and can
  // substantiate a matching meeting-recap contribution or withdrawal.
  repairMissingCitations(text:string, question:string, asOf?:string) {
    if (this.observations===1 && !this.ambiguous && !this.failedReads && this.households.size===1 &&
        this.calendar && this.evidence?.has(this.calendar.source)) text=renderReviewDates(text,this.calendar);
    let out=this.repairKnownSources(text,question,asOf);
    if (this.evidence && this.current && this.currentCalls===1 && !this.ambiguous && !this.failedReads &&
        this.households.size===1 && this.observations===1+this.activityCalls && this.activityCalls<=1)
      out=resolveCustodianCorrection(out,this.current.record,this.current.id,{evidence:this.evidence,question,asOf});
    if (this.evidence && this.current && this.currentCalls===1 && !this.ambiguous && !this.failedReads && this.households.size===1)
      out=dropTaskAttribution(out,this.current.record,this.current.id,{evidence:this.evidence,question,asOf});
    if (this.evidence && this.trades.length && this.activityCalls===this.observations &&
        !this.ambiguous && !this.failedReads && this.households.size===1)
      out=citePurchase(out,this.trades,{evidence:this.evidence,question,asOf});
    return !this.evidence || this.ambiguous || this.failedReads || this.households.size!==1 ? out :
      citeRepeatedFigures(out,this.documents,{evidence:this.evidence,question,asOf});
  }

  private repairKnownSources(text:string, question:string, asOf?:string) {
    if (!this.evidence) return text;
    const context={evidence:this.evidence,question,asOf};
    if (this.observations===1 && this.clientSearch) return citeReviewSchedule(text,this.clientSearch,context);
    if (this.observations===1 && this.lookup) return citeHouseholdMatches(text,this.lookup.record,this.lookup.query,context);
    if (this.ambiguous) return text;
    if (this.observations===3 && this.draftProfile && this.notes && this.households.size===1) {
      return citeEducationEstimate(text,this.draftProfile,this.notes.rows,context,this.draftReceipt);
    }
    if (this.task && this.current && this.households.size===1 && this.observations===2+this.failedTasks) {
      return citeTaskHolding(text,this.current.record,this.task,context);
    }
    const matchingPair = !!this.initialProfile && !!this.current && this.households.size===1 &&
      this.initialProfile.row_id===this.current.household && sameProfile(this.initialProfile,this.current.record);
    const sameProfileReview = !!this.profile && !!this.current && this.households.size===1 &&
      this.profile.row_id===this.current.household && sameProfile(this.profile,this.current.record);
    let out = text;
    const cleanActivity = !!this.activity && this.activityCalls===1 && this.households.size===1 &&
      this.observations===this.activityCalls+this.profileCalls+this.currentCalls &&
      this.profileCalls<=1 && this.currentCalls<=1 &&
      (this.profileCalls+this.currentCalls<=1 || matchingPair || sameProfileReview);
    if (cleanActivity) out = citeVerifiedNoteActivity(out,this.activity!.record,this.activity!.id,context);
    if (this.observations===2 && matchingPair) {
      return citeProfileFacts(out,this.initialProfile!,context,this.current!.record);
    }
    if (cleanActivity && this.observations===2) {
      if (this.profile && this.profileCalls===1) return citeProfileFacts(out,this.profile,context);
      if (this.current && this.currentCalls===1) {
        const {record,id}=this.current;
        return citeReviewProse(citeAllocation(out,record,id,context),record,id,context);
      }
      return out;
    }
    if (cleanActivity && this.observations===3 && (matchingPair || sameProfileReview)) {
      if (matchingPair) return citeProfileFacts(out,this.initialProfile!,context,this.current!.record);
      const {record,id}=this.current!;
      return citeReviewProse(citeAllocation(out,record,id,context),record,id,context);
    }
    // Several searches and a ledger check for one client can support the same
    // repair as a single search. A failed or unrelated call cannot.
    if (this.observations>1 && this.foundNotes && this.households.size===1 &&
        this.observations===this.noteReads+this.activityCalls) {
      const first=this.foundNotes[0];
      const client=rowObject(first) && typeof first.household_name==="string" ? first.household_name : "";
      return citeExpectedProceeds(out,this.foundNotes,client,context);
    }
    if (this.observations!==1) return out;
    if (this.lookup) return citeHouseholdMatches(out,this.lookup.record,this.lookup.query,context);
    if (this.notes?.client) return citeExpectedProceeds(out,this.notes.rows,this.notes.client,context);
    if (this.warehouse) return citeCustodianGap(out,this.warehouse,context);
    if (this.profile) return citeWithheldNote(citeProfileFacts(out,this.profile,context),context);
    if (!this.current || this.households.size!==1) return out;
    const {record,id}=this.current;
    out=citeReturnGap(out,context);
    const cited=citeReviewProse(citeAllocation(out,record,id,context),record,id,context);
    return citeReviewEvidence(cited,record,context);
  }

  // A profile may be cited by household even though a bullet explicitly names
  // an account. Never guess an account from its type, return or neighbouring rows.
  repairProfileCitations(text:string) {
    const profile=this.profile, evidence=this.evidence;
    if (!profile || !evidence || !Array.isArray(profile.accounts)) return text;
    const accounts:unknown[]=profile.accounts;
    const source="["+profile.row_id+"]";
    return text.replace(/^.*$/gm, line=>{
      if (!line.trimEnd().endsWith(source) || !/\bYTD return\b/i.test(line)) return line;
      const body=line.slice(0,line.lastIndexOf(source));
      const match=/^\s*[-*+]\s+([\w-]+)\s+(acct_[\w-]+)\s/.exec(body);
      if (!match || /[\[\]|]|\b(?:weighted|household|portfolio|overall|hh_[\w-]+)\b/i.test(body) ||
          body.match(/\bacct_[\w-]+/g)?.length!==1) return line;
      const [,type,id]=match;
      const rows=accounts.filter(row=>rowObject(row) && row.account_id===id);
      const row=rows[0];
      if (!id || rows.length!==1 || !rowObject(row) || row.row_id!==id || row.status!=="active" ||
          row.account_type!==type || (row.household_id && row.household_id!==profile.row_id) ||
          (body.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []).some(date=>date!==row.as_of_date)) return line;
      const candidate=line.replace(source,"["+id+"]");
      const claims=verifyFinancialClaims(candidate,evidence);
      if (!claims.some(c=>c.field?.endsWith(".ytd_return_pct")) ||
          !claims.every(c=>c.status==="verified" && c.sourceIds.length===1 && c.sourceIds[0]===id &&
            /^accounts\.\d+\.(market_value|cash_balance|ytd_return_pct)$/.test(c.field ?? ""))) return line;
      return candidate;
    });
  }

  expand(text: string, complete = true, question = "") {
    const marker = /^Portfolio (tables|fact [\w.-]+) for (hh_[a-zA-Z0-9_-]+) \[(computed_(?:review|activity|pgquery)_[a-zA-Z0-9_]+)\]$/;
    const commandOf=(line:string)=>line.replace(lineStart, "").trimEnd().replace(/\.$/, "").trimEnd();
    const commands=text.split(/[\r\n\u2028\u2029]/).map(commandOf);
    const singleFact=commands.filter(line=>/^Portfolio fact /.test(line)).length===1;
    const tables=commands.filter(line=>/^Portfolio tables for\b/.test(line));
    const profiles=commands.filter(line=>/^Portfolio profile for\b/.test(line)).length;
    const review=this.current;
    let rendered:string|undefined;
    let full=false;
    if (complete && review && this.households.size===1 && tables.length===1 &&
        tables[0]==="Portfolio tables for "+review.household+" ["+review.id+"]") {
      try {
        rendered=renderReviewTables(review.record,review.household).text;
        full=!this.failedReads && this.currentCalls===1 && fullReviewRequest(question,review.record);
        if (full && !statedFlows.test(text)) {
          const flows=reviewFlows(review);
          if (flows) rendered+="\n\n"+flows;
        }
      } catch { /* Preserve the unavailable message for invalid tables. */ }
    }
    // Expand other facts first. A profile or breakdown suppresses the AUM
    // line only when it actually produced a verified total.
    const expanded=text.replace(/^.*$/gm, line => {
      const command = commandOf(line);
      if (!directiveStart.test(command)) return line;
      const missing = /^Missing fact (activity|estimate|identity|comparison)\b/.exec(command);
      if (missing) return missingFact(missing[1]!);
      const unavailable = command.startsWith("Portfolio tables")
        ? "Portfolio tables unavailable. Request a fresh review for a single household."
        : missingFact("");
      if (command.startsWith("Portfolio profile")) {
        const absent = "Household facts unavailable. Request a fresh profile for a single household.";
        const owner = /^Portfolio profile for (hh_[a-zA-Z0-9_-]+) \[\1\]$/.exec(command)?.[1];
        // A review-only call has no profile. Drop a redundant request only
        // alongside a successful full review for precisely the same owner.
        if (owner && !this.summary && !this.profileCalls && profiles===1 && full && rendered &&
            owner===review?.household) return "";
        if (!complete || !owner || !this.summary || this.households.size !== 1 || !this.households.has(owner) || profiles !== 1) return absent;
        try { return renderProfileSummary(this.summary,owner); }
        catch { return absent; }
      }
      const matched = marker.exec(command);
      if (!complete || !matched) return unavailable;
      const [,what,household,id] = matched;
      if (id!.startsWith("computed_pgquery_")) {
        if (what!=="fact market_value_change" || !singleFact || !this.warehouse || this.households.size!==1 ||
            this.ambiguous || this.failedReads) return unavailable;
        try { return historicalComparison(this.warehouse,household!,id!); }
        catch { return unavailable; }
      }
      const activity = id!.startsWith("computed_activity_");
      const current = activity ? this.activity : this.current;
      if (!current || this.households.size !== 1 || current.household !== household || current.id !== id)
        return unavailable;
      try {
        if (what === "tables") return rendered && !activity ? line : unavailable;
        const field = what!.slice(5);
        if (activity) return /^(?:contributions|net_flows|gross_movement|txn_\w+)$/.test(field)
          ? activityFact(current.record,field) : unavailable;
        return reviewFact(current.record,singleFact ? requestedBreakdown(field,question) : field);
      } catch { return unavailable; }
    });
    if (!rendered || !review) return expanded;
    const aum=full && reviewAum(review,expanded,this.evidence);
    const block="\n"+(aum ? aum+"\n\n" : "")+rendered+"\n";
    return expanded.replace(/^.*$/gm,line=>commandOf(line)===tables[0] ? block : line);
  }
}

// A directive can span arbitrarily many SDK chunks. Release ordinary text
// as soon as the current line can no longer be a directive. Withhold
// control lines until the turn has stopped and evidence has been checked.
const prefixes = ["Portfolio tables for", "Portfolio profile for", "Portfolio fact", "Missing fact activity",
  "Missing fact identity", "Missing fact comparison", "Missing fact estimate"];
const lineStart = /^[ \t]*(?:[-*+][ \t]+)?/;
const directiveStart = /^(?:Portfolio (?:(?:tables|profile) for|fact)|Missing fact (?:activity|identity|comparison|estimate))\b/;
const householdStarts = ["the household holds ", "the household has "];

export class ReviewStream {
  private pending = "";
  private mode: "check" | "show" | "hide" | "household" = "check";
  private tablesPending = false;

  push(chunk: string) {
    let visible = "";
    for (const part of chunk.split(/([\r\n\u2028\u2029])/)) {
      if (!part) continue;
      if (/^[\r\n\u2028\u2029]$/.test(part)) {
        visible += this.finishLine() + part;
      } else if (this.mode === "show") {
        visible += part;
      } else if (this.mode === "household") {
        this.pending += part;
      } else if (this.mode === "check") {
        this.pending += part;
        const start = this.pending.replace(lineStart, "");
        // The table directive guarantees a final replacement. Hold a possible
        // custodian split until the line ends so a retraction never flashes
        // its original counts before the verified review is delivered.
        if (this.tablesPending) {
          const lower=start.toLowerCase();
          if (householdStarts.some(prefix=>prefix.startsWith(lower))) continue;
          if (householdStarts.some(prefix=>lower.startsWith(prefix))) {
            this.mode="household";
            continue;
          }
        }
        if (/^[-*+]$/.test(start) || prefixes.some(key => key.startsWith(start))) continue;
        if (/^Portfolio tables for\b/.test(start)) this.tablesPending=true;
        this.mode = directiveStart.test(start) ? "hide" : "show";
        if (this.mode === "show") visible += this.pending;
        this.pending = "";
      }
    }
    return visible;
  }

  finishLine() {
    const retracted=this.mode==="household" && /\bcorrect(?:ing|ion):/i.test(this.pending);
    const rest = retracted || directiveStart.test(this.pending.replace(lineStart, "")) ? "" : this.pending;
    this.pending = "";
    this.mode = "check";
    return rest;
  }
}
