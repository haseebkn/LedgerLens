import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { currentRequest, type CitationContext } from "./answer-citations.js";
import { verifyFinancialClaims } from "./grounding.js";
import { reviewMarketValues } from "./portfolio-arithmetic.js";

const taskDetails = z.object({
  title:z.string(), priority:z.string().nullish(), due_date:z.string().nullish(),
});
const sources = z.array(z.string()).nullish();
const receipt = z.object({
  input: taskDetails.extend({client_id:z.string(), sources}),
  record: z.object({
    proposal_id:z.string().regex(/^prop_[\w-]+$/), status:z.literal("pending"),
    proposal:z.object({
      kind:z.literal("create_task"), status:z.literal("pending"), proposalId:z.string(),
      householdId:z.string(), householdName:z.string().min(1),
      after:taskDetails, sources,
    }),
  }),
});

const meetings = z.array(z.object({row_id:z.string(), note_id:z.string(), meeting_date:z.string()}));
const pendingLabel = /\b(?:Task proposal (?:created )?\(pending (?:your )?approval\)|Pending task proposal): \*\*(prop_[\w-]+)\*\* [—–-] "$/;
const sourceLine = /^ (low|medium|high) priority, due (\d{4}-\d{2}-\d{2}), (?:sourced from|based on) the (\d{4}-\d{2}-\d{2}) [^\n[\]]+\[(note_[\w-]+)\]\./;
const repeatedPair = /^The ([\d.]+)% weight and \$([\d.,]+) market value (?:come|are|were taken) from (?:the )?(?:current )?portfolio review \[([\w-]+)\]\./;
const holdings = z.array(z.object({symbol:z.string(), market_value:z.number(), weight_pct:z.number(), shares:z.number().nullish()}));
const concentration = /^(?:Discuss|Review|Check|Assess|Monitor) ([A-Z][A-Z0-9.-]{0,11}) (?:concentration|position|holding) \((?:((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?) shares, )?(\d+(?:\.\d{1,2})?)% of total AUM, \$((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?: market value)?\)(.*)$/;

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
      " with "+householdName+" at next meeting"," with "+householdName+" at next portfolio review"].includes(match[5]!)) return text;
  const index=rows.data.findIndex(h=>h.symbol===match[1]);
  const holding=rows.data[index];
  if (!holding || rows.data.filter(h=>h.symbol===holding.symbol).length!==1 ||
      (match[2] && holding.shares!==Number(match[2].replaceAll(",",""))) ||
      holding.weight_pct!==Number(match[3]) || holding.market_value!==Number(match[4]!.replaceAll(",",""))) return text;

  const at=text.indexOf(title);
  if (at<0 || at!==text.lastIndexOf(title)) return text;
  const closing=/^[,.]?"/.exec(text.slice(at+title.length));
  if (!closing) return text;
  const end=at+title.length+closing[0].length;
  let prefix=text.slice(0,at), suffix=text.slice(end), originalSources=[proposal_id];
  let restatement:string|undefined;
  const directProposal = new RegExp("\\[" + proposal_id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\](?::| [—–-]) \"$");
  // The same receipt named without brackets, on a line that still calls it pending.
  const line=prefix.slice(prefix.lastIndexOf("\n")+1);
  const named=/(?:^|[ *])(prop_[\w-]+)(?:\*\*)?(?::| [—–-]) "$/.exec(line);
  const awaiting=named?.[1]===proposal_id && /\b(?:pending|awaiting)\b/i.test(line) &&
    !/\b(?:not|no longer|approved|completed|applied|closed)\b/i.test(line);
  if (awaiting && !sourceLine.test(suffix)) originalSources=[];
  else if (!directProposal.test(prefix)) {
    // A note can explain why the task was requested. It must belong to both
    // the pending proposal and this review before separating the citations.
    const label=pendingLabel.exec(prefix);
    const source=sourceLine.exec(suffix);
    const notes=meetings.safeParse(review.recent_meetings);
    if (label?.[1]!==proposal_id || !source || !notes.success) return text;
    const note=source[4]!;
    if (!context.evidence.has(note) || !isDeepStrictEqual(input.sources,[note]) ||
        !isDeepStrictEqual(proposal.sources,[note]) || input.priority!==source[1] ||
        proposal.after.priority!==source[1] || input.due_date!==source[2] || proposal.after.due_date!==source[2] ||
        notes.data.filter(n=>n.row_id===note && n.note_id===note && n.meeting_date===source[3]).length!==1) return text;
    originalSources=[note];
    prefix=prefix.slice(0,label.index)+label[0].replace(proposal_id,"["+proposal_id+"]");

    // Only disambiguate an immediately repeated, independently cited pair.
    // "Portfolio review" names the source, not the scope of the market value.
    const adjacent=suffix.slice(source[0].length);
    const pair=adjacent.startsWith(" ") && repeatedPair.exec(adjacent.slice(1));
    if (pair && pair[1]===match[3] && pair[2]===match[4] && pair[3]===id) {
      restatement=pair[0];
      suffix=source[0]+" "+restatement.replace("market value","market value for "+holding.symbol)+
        adjacent.slice(1+restatement.length);
    }
  }
  const candidate=prefix+text.slice(at,end)+" ["+id+"]"+suffix;
  const verify=(answer:string)=>verifyFinancialClaims(answer,context.evidence,context.question,context.asOf);
  const before=verify(text), after=verify(candidate);
  if (before.length!==after.length) return text;
  const fields=[...(match[2] ? ["shares"] : []),"weight_pct","market_value"];
  let matched=0;
  for (const [i,c] of before.entries()) {
    const updated=after[i]!;
    if (isDeepStrictEqual(c,updated)) continue;
    const repeated=matched>=fields.length;
    // A restatement repeats only the weight and the market value.
    const field=repeated ? ["weight_pct","market_value"][matched-fields.length] : fields[matched];
    if (repeated ? !restatement || c.sentence!==restatement : !c.sentence.includes(title)) return text;
    if (repeated && c.status==="verified") {
      if (!isDeepStrictEqual({...c,sentence:updated.sentence},updated)) return text;
    } else if (c.status!=="insufficient_evidence") return text;
    if (!isDeepStrictEqual(c.citedIds,repeated?[id]:originalSources) || c.figure!==updated.figure ||
        c.value!==updated.value || c.kind!==updated.kind || c.unit!==updated.unit ||
        (c.currency!==undefined && c.currency!==updated.currency) ||
        updated.status!=="verified" || !isDeepStrictEqual(updated.sourceIds,[id]) ||
        !field || updated.field!=="holdings."+index+"."+field) return text;
    matched++;
  }
  return matched===fields.length+(restatement?2:0) ? candidate : text;
}
