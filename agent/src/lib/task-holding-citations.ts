import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { currentRequest, type CitationContext } from "./answer-citations.js";
import { verifyFinancialClaims } from "./grounding.js";
import { reviewMarketValues } from "./portfolio-arithmetic.js";

const receipt = z.object({
  input: z.object({client_id:z.string(), title:z.string()}),
  record: z.object({
    proposal_id:z.string().regex(/^prop_[\w-]+$/), status:z.literal("pending"),
    proposal:z.object({
      kind:z.literal("create_task"), status:z.literal("pending"), proposalId:z.string(),
      householdId:z.string(), householdName:z.string().min(1),
      after:z.object({title:z.string()}),
    }),
  }),
});

const holdings = z.array(z.object({symbol:z.string(), market_value:z.number(), weight_pct:z.number()}));
const concentration = /^(?:Discuss|Review|Check|Assess|Monitor) ([A-Z][A-Z0-9.-]{0,11}) (?:concentration|position|holding) \((\d+(?:\.\d{1,2})?)% of total AUM, \$((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?) market value\)(.*)$/;

// The receipt proves creation, never the financial content of the quoted
// task. Keep the quote intact and cite the independent review outside it.
export function citeTaskHolding(
  text:string, review:Record<string, unknown>, task:unknown, context:CitationContext,
) {
  const parsed=receipt.safeParse(task);
  const rows=holdings.safeParse(review.holdings);
  const id=review.result_id;
  if (!parsed.success || !rows.success || review.truncated || review.holdings_truncated || !reviewMarketValues(review) || typeof id!=="string" ||
      !context.evidence.has(id) || /^[ \t]*(?:~~~|\x60\x60\x60)/m.test(text)) return text;
  const {record:{proposal_id,proposal},input}=parsed.data;
  const {householdName,householdId,after:{title}}=proposal;
  if (proposal_id!==proposal.proposalId || !context.evidence.has(proposal_id) || input.title!==title ||
      householdId!==review.household_id || householdName!==review.household_name ||
      ![householdName,householdId].includes(input.client_id) ||
      [...text.matchAll(/\bhh_[\w-]+/g)].some(m=>m[0]!==householdId) ||
      !currentRequest(context.question.replace(/\bnext (?:review )?meeting\b/i,"meeting"),review)) return text;

  const match=concentration.exec(title);
  if (!match || ![""," with "+householdName," with "+householdName+" at next review meeting",
      " with "+householdName+" at next meeting"].includes(match[4]!)) return text;
  const index=rows.data.findIndex(h=>h.symbol===match[1]);
  const holding=rows.data[index];
  if (!holding || rows.data.filter(h=>h.symbol===holding.symbol).length!==1 ||
      holding.weight_pct!==Number(match[2]) || holding.market_value!==Number(match[3]!.replaceAll(",",""))) return text;

  const at=text.indexOf(title);
  if (at<0 || at!==text.lastIndexOf(title) || !text.slice(0,at).endsWith("["+proposal_id+']: "')) return text;
  const closing=/^,?"/.exec(text.slice(at+title.length));
  if (!closing) return text;
  const end=at+title.length+closing[0].length;
  const candidate=text.slice(0,end)+" ["+id+"]"+text.slice(end);
  const verify=(answer:string)=>verifyFinancialClaims(answer,context.evidence,context.question,context.asOf);
  const before=verify(text), after=verify(candidate);
  if (before.length!==after.length) return text;
  const fields=["weight_pct","market_value"];
  let matched=0;
  for (const [i,c] of before.entries()) {
    const updated=after[i]!;
    if (isDeepStrictEqual(c,updated)) continue;
    if (!c.sentence.includes(title) || c.status!=="insufficient_evidence" ||
        !isDeepStrictEqual(c.citedIds,[proposal_id]) || c.figure!==updated.figure ||
        c.value!==updated.value || c.kind!==updated.kind || c.unit!==updated.unit ||
        updated.status!=="verified" || !isDeepStrictEqual(updated.sourceIds,[id]) ||
        updated.field!=="holdings."+index+"."+fields[matched]) return text;
    matched++;
  }
  return matched===fields.length ? candidate : text;
}
