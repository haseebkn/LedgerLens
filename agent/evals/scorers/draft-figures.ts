import { financialFigures, numericFact, type FinancialClaim } from "../../src/lib/grounding.js";
import { canonicalWarehouseRows } from "../../src/lib/warehouse-evidence.js";
import type { SavedToolResult } from "../../src/lib/thread-evidence.js";

type Amount = Pick<FinancialClaim,"kind"|"value"|"currency">;
const readTools = new Set(["find_clients","get_client_profile","get_client_activity","prepare_portfolio_review","search_notes","query_warehouse"]);
const prose = /^(?:title|subject|body|body_text|transcript|snippet|excerpt|preview|description|notes_summary|summary)$/;

function figures(text:string) {
  return [...financialFigures(text.normalize("NFKC").replace(/[\p{Cf}*_]/gu,"").replace(/\u2212/g,"-"))]
    .filter(token => token.kind !== "score");
}

// Only typed values or explicit figures in a returned record qualify. IDs,
// filter inputs, tool requests, arbitrary aliases and write payloads cannot
// establish a number. Child records may narrow or replace their owner.
function clientFigures(result: SavedToolResult, household:string): Amount[] {
  if (!readTools.has(result.name)) return [];
  let parsed: unknown;
  try { parsed=JSON.parse(result.content); } catch { return []; }
  const amounts:Amount[] = [];
  function visit(item:unknown, inherited?:unknown, prefix="", currency?:string) {
    if (Array.isArray(item)) {
      for (const child of item) visit(child,inherited,prefix,currency);
      return;
    }
    if (!item || typeof item!=="object") return;
    const row=item as Record<string,unknown>;
    const owner = row.household_id ?? row.client_id ?? row.population_household_id ??
      (String(row.row_id).startsWith("hh_") ? row.row_id : inherited);
    const code = typeof row.currency==="string" ? row.currency : currency;
    for (const [key,value] of Object.entries(row)) {
      if (["filters","input","params","proposal","after","before"].includes(key)) continue;
      if (value && typeof value==="object") {
        visit(value,owner,prefix + key + ".",code);
      } else if (owner===household) {
        if (typeof value==="string" && prose.test(key)) {
          amounts.push(...figures(value).filter(f=>!f.conflict));
        } else if (typeof value==="number" || (typeof value==="string" && /^-?\d+(?:\.\d+)?$/.test(value))) {
          const fact = numericFact(prefix + key, Number(value), {}, code);
          if (fact) amounts.push(fact);
        }
      }
    }
  }
  if (result.name==="query_warehouse") {
    const root = parsed as Record<string,unknown>;
    if (!root?.verified_columns || !String(root.result_id).startsWith("computed_pgquery_")) return [];
    visit(canonicalWarehouseRows(root),root.population_household_id);
  } else visit(parsed);
  return amounts;
}

/** A matching figure clears the presence check only. The judge still checks
 * what it means and whether its use fulfills the request. */
export function draftNeedsFigureReview(fields:string[], household:string, question:string, evidence:readonly SavedToolResult[]) {
  const mentioned=fields.flatMap(figures);
  if (!mentioned.length) return false;
  const allowed = [...figures(question).filter(f=>!f.conflict), ...evidence.flatMap(r=>clientFigures(r,household))];
  return mentioned.some(token=>token.conflict || !allowed.some(source=>source.kind===token.kind &&
    source.value===token.value && (!token.currency || token.currency===source.currency)));
}
