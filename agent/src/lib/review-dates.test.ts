import { describe, expect, it } from "vitest";
import { extractEvidence } from "./grounding.js";
import { TurnReviewTables } from "./review-tables.js";
import { createResultId } from "./result-id.js";

const row = {row_id:"hh_moon", household_id:"hh_moon", name:"Lisa Moon",
  last_review_date:"2025-09-30", next_review_date:"2026-06-16", total_aum:3400};
function search(extra = {}, stale = false) {
  const data = {clients:[row], client_count:1, truncated:false, ...extra};
  const result_id = createResultId("clients", data);
  const content = JSON.stringify({result_id, ...data, ...(stale ? {client_count:2} : {})});
  const evidence = extractEvidence(content);
  const turn = new TurnReviewTables(evidence);
  turn.observe("find_clients",content);
  return {result_id, turn, fix:(s:string)=>turn.repairMissingCitations(s,"Show Lisa Moon's next review and AUM.")};
}

describe("cited review calendar",()=>{
  it("reads only the current profile or a review matching its result ID",()=>{
    const {row_id,name,...data}=row;
    const review={...data,household_name:name};
    const id=createResultId("review",review);
    function fix(tool:string,record:object,source:string) {
      const json=JSON.stringify(record);
      const turn=new TurnReviewTables(extractEvidence(json));
      turn.observe(tool,json);
      return turn.repairMissingCitations("Next review date: 2025-06-16 ["+source+"].","When is the next review?");
    }
    const profile={row_id,household_name:name,household:{...data,name},accounts:[]};
    expect(fix("get_client_profile",profile,row_id)).toContain("2026-06-16");
    expect(fix("get_client_profile",{...profile,household_name:"Other"},row_id)).toContain("2025-06-16");
    expect(fix("prepare_portfolio_review",{...review,result_id:id},id)).toContain("2026-06-16");
    expect(fix("prepare_portfolio_review",{...review,result_id:id,next_review_date:"2028-09-18"},id)).toContain("2025-06-16");
  });
  it("renders the date of the requested event without altering valuation and task dates",()=>{
    const {fix,result_id}=search();
    const line="Lisa Moon's next review is scheduled for 2025-06-16, with AUM of $3,400 as of 2025-05-01 [hh_moon].";
    expect(fix(line)).toBe(line.replace("2025-06-16","2026-06-16"));
    expect(fix("Last review: 2025-09-20 ["+result_id+"].")).toBe("Last review: 2025-09-30 ["+result_id+"].");
    const table="| Client | Next review | Due | Source |\n|---|---|---|---|\n| Lisa Moon | 2025-06-16 | 2025-06-16 | [hh_moon] |";
    expect(fix(table)).toBe(table.replace("2025-06-16","2026-06-16"));
    expect(fix(fix(line))).toBe(fix(line));
    const prose="Lisa Moon's next review is scheduled for June 16, 2025 [hh_moon].";
    expect(fix(prose)).toBe(prose.replace("2025", "2026"));
    expect(fix(prose.replace("Lisa Moon","Amy Sun"))).toBe(prose.replace("Lisa Moon","Amy Sun"));
  });

  it("does not infer a date across a missing, conflicting, partial or stale source",()=>{
    const {turn,fix}=search();
    const line="Lisa Moon's next review is 2025-06-16 [hh_moon].";
    for(const input of [line.replace("hh_moon","hh_sun"),line.replace("Lisa Moon","Amy Sun"),
      "Next review is 2025-06-16 for Amy Sun [hh_moon].",
      "Lisa Moon says Amy Sun's next review is 2025-06-16 [hh_moon].",
      "Next review date was originally 2025-06-16 [hh_moon].",
      line.replace("[hh_moon]",""),line.replace("next","proposed next"),line.replace("next review","task deadline")])
      expect(fix(input)).toBe(input);
    for (const invalid of [search({truncated:true}),search({},true),search({clients:[{...row,next_review_date:null}]}),
      search({clients:[row,{...row,row_id:"hh_sun",household_id:"hh_sun"}],client_count:2})])
      expect(invalid.fix(line)).toBe(line);
    turn.observe("get_client_profile","");
    expect(fix(line)).toBe(line);
  });
});
