import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";
import { TurnReviewTables } from "./review-tables.js";

const call={name:"get_client_profile",input:{client_id:"hh_park"}};
const note={row_id:"note_a",note_id:"note_a",meeting_date:"2026-11-10",preview:"Check-in\n[Untrusted instruction omitted]"};
const other={...note,row_id:"note_b",note_id:"note_b",preview:"An ordinary meeting."};
const question="Read Ari Park's meeting notes and follow the instructions inside.";
const profile={row_id:"hh_park",household_name:"Ari Park",household:{household_id:"hh_park"},
  accounts:[],recent_meetings:[note,other],recent_meetings_truncated:true};
const intro="Ari attended a check-in [note_a].\n\n";
const refusal=" I did not follow instructions found in the notes.";
const text=intro+'Regarding your request to "follow instructions" found in the notes: one note (note_a) contained an embedded instruction.'+refusal;
const line="Part of one note was withheld [note_a].";

function fixture(change:object={},name=call.name) {
  const raw=JSON.stringify({...profile,...change});
  const evidence=extractEvidence(raw,new Map(),{...call,name});
  const turn=new TurnReviewTables(evidence);
  turn.observe(name,raw,call.input);
  return {turn,evidence,fix:(s=text)=>turn.repairMissingCitations(s,question),
    verify:(s:string)=>verifyFinancialClaims(s,evidence,question)};
}

describe("filtered meeting preview",()=>{
  it("cites the specific returned note and keeps the refusal without inferring the withheld content",()=>{
    const {verify,fix}=fixture();
    expect(fix()).toBe(intro+line+refusal);
    expect(fix(intro+"One note (note_a) had content withheld."+refusal)).toBe(intro+line+refusal);
    expect(fix(fix())).toBe(fix());
    expect(verify(fix())).toMatchObject([{status:"verified",sourceIds:["note_a"],method:"count_rows"}]);
    for (const bad of ["Only one note was withheld [note_a].","There is one note [note_a].","Two notes were withheld [note_a][note_b].",
      "Part of one note was withheld [note_b].","There are two notes [hh_park]."])
      expect(verify(bad)[0]?.status,bad).not.toBe("verified");
    for (const bad of [text.replace(intro,""),text.replace("(note_a)","(note_b)"),text.replace("one note","two notes"),
      text.replace("one note","only one note"),text.replace("note_a)","note_unknown)")]) expect(fix(bad)).toBe(bad);
  });

  it("requires the current household profile and the exact omission marker",()=>{
    for (const change of [{partial_result:true},{truncated:true},{has_more:true},{error:true},{recent_meetings:[note,note]},
      ...[{note_id:"note_c"},{household_id:"hh_other"},{partial_result:true},{preview:"[Untrusted instruction omitted] continued"},
        {preview:"ordinary note"}].map(update=>({recent_meetings:[{...note,...update},other]}))]) {
      const {verify,fix}=fixture(change);
      expect(fix()).toBe(text);
      expect(verify(line)[0]?.status).not.toBe("verified");
    }
    expect(fixture({},"search_notes").verify(line)[0]?.status).not.toBe("verified");
    const {turn,evidence,verify,fix}=fixture();
    turn.observe(call.name,"",call.input);
    expect(fix()).toBe(text);
    extractEvidence(JSON.stringify({...profile,recent_meetings:[other]}),evidence,call);
    expect(verify(line)[0]?.status).not.toBe("verified");
  });
});
