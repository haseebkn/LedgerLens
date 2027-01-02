import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims, type Evidence } from "./grounding.js";
import { createResultId } from "./result-id.js";
import { TurnReviewTables } from "./review-tables.js";

function lookup(name:string, record:object) {
  const evidence:Evidence=new Map(), turn=new TurnReviewTables(evidence);
  const content=JSON.stringify(record);
  extractEvidence(content,evidence,{name,input:{}});
  turn.observe(name,content,{});
  const check=(s:string)=>verifyFinancialClaims(s,evidence,"","2026-11-30");
  const fix=(s:string)=>turn.repairMissingCitations(s,"","2026-11-30");
  return {check,fix};
}

describe("counts in prose",()=>{
  it("checks a listed household's review date and custodians independently of its active account count",()=>{
    const client={row_id:"hh_a",household_id:"hh_a",name:"Ari & Bo Park",last_review_date:"2026-01-04",
      account_count:3,custodians:["Bay Clearing","Pine Custody"],as_of_date:"2026-11-30"};
    const search={result_id:"computed_clients_list",clients:[client],client_count:1,truncated:false};
    const {check}=lookup("find_clients",search);
    const line="- Ari & Bo Park — last review 2026-01-04, three active accounts at Bay Clearing and Pine Custody [hh_a]";
    for(const text of [line,line.replace("at Bay","across Bay")])
      expect(check(text)).toMatchObject([{status:"verified",field:"clients.0.account_count",sourceIds:["hh_a"]}]);
    for(const bad of [line.replace("three","two"),line.replace("Ari","Lee"),line.replace("01-04","01-05"),
      line.replace("Pine Custody","Bay Clearing"),line.replace(" and Pine Custody",""),line.replace("hh_a","hh_b"),
      line.replace("last review","as of"),line.replace("active","closed")])
      expect(check(bad)[0]?.status,bad).not.toBe("verified");
    for(const change of [{truncated:true},{client_count:2},{clients:[{...client,household_id:"hh_b"}]}])
      expect(lookup("find_clients",{...search,...change}).check(line)[0]?.status).not.toBe("verified");
  });
  it("keeps adjacent counts and parses complete written numerals without borrowing a suffix",()=>{
    const values=(s:string)=>verifyFinancialClaims(s,new Map()).map(c=>[c.kind,c.value]);
    expect(values("Two clients and six accounts")).toEqual([["count",2],["count",6]]);
    for (const space of ["-","‐","‑"," ","  ","\u00a0"])
      expect(values("thirty"+space+"six active accounts")).toEqual([["count",36]]);
    expect(values("Thirteen accounts, twenty shares, thirty‑six tasks and forty two positions"))
      .toEqual([["count",13],["count",20],["count",36],["count",42]]);
    expect(values("one hundred and fifteen accounts and ninety-nine households"))
      .toEqual([["count",115],["count",99]]);
    expect(values("Eighty-six dollars across twenty-one accounts")).toEqual([["amount",86],["count",21]]);
    expect(values("One million three hundred and twenty-two thousand shares")).toEqual([["count",1322000]]);
    for (const s of ["thirty days before the review","thirty percent of accounts",
      "one thirty-six accounts","thirty nineteen accounts","twenty zero accounts"])
      expect(values(s),s).toEqual([]);
  });

  it("checks every household before accepting a shared active account count",()=>{
    const clients=["hh_a","hh_b","hh_c"].map(row_id=>({row_id,household_id:row_id,
      account_count:2,custodians:["Lake Trust","Bay Clearing"]}));
    const search={result_id:"computed_clients_list",clients,client_count:3,truncated:false};
    const intro="Three households [computed_clients_list]. ";
    const summary="All three hold two active accounts each across Lake Trust and Bay Clearing [computed_clients_list].";
    const {check}=lookup("find_clients",search);
    expect(check(intro+summary).map(c=>c.status)).toEqual(["verified","verified"]);
    const mixed=lookup("find_clients",{...search,clients:[clients[0],{...clients[1],account_count:3},clients[2]]});
    expect(mixed.check(intro+summary).at(-1)).toMatchObject({status:"unsupported",reason:"inconsistent_client_accounts"});
    expect(check(intro+"All 3 have 2 active accounts each [computed_clients_list].").at(-1)?.field).toBe("clients.account_count");
    for(const bad of [summary,intro+summary.replace("three","four"),intro+summary.replace("two","three"),
      intro+summary.replace("Lake Trust","Bay Clearing"),intro+summary.replace("Bay Clearing","Other Firm"),
      intro+summary.replace("active","closed"),intro+summary.replace("computed_clients_list","hh_a")])
      expect(check(bad).at(-1)?.status,bad).not.toBe("verified");
    for(const change of [{truncated:true},{client_count:4},{clients:[clients[0],clients[0],clients[2]]},
      ...[{custodians:["Lake Trust"]},{account_count:null}].map(fields=>
        ({clients:[clients[0],{...clients[1],...fields},clients[2]]}))])
      expect(lookup("find_clients",{...search,...change}).check(intro+summary).at(-1)?.status).not.toBe("verified");
  });
});

describe("review counts",()=>{
  it("distinguishes an offer to prepare a draft from an assertion about records",()=>{
    const check=(s:string)=>verifyFinancialClaims(s,new Map());
    for(const offer of ["I can write one for your review.","Would you like me to draft one for your review?",
      "I can draft one for your review if useful.","Let me know if you'd like me to prepare one for your review."])
      expect(check(offer)).toHaveLength(0);
    for(const claim of ["I have one review.","I can prepare one review.","We have one for your review.",
      "I can prepare one for your review. I have two accounts.","I can draft two reviews.",
      "I can draft one for your review if two accounts need changes."])
      expect(check(claim).some(c=>c.status!=="verified"),claim).toBe(true);
  });

  const clients=["hh_a","hh_b","hh_c"].map(row_id=>({row_id,household_id:row_id,next_review_date:"2026-12-15"}));
  const search={result_id:"computed_clients_list",clients,client_count:3,truncated:false};
  const intro="Three households [computed_clients_list]. ";
  const summary="All three have next review dates already scheduled, with Ari (2026-12-15) [hh_a].";
  it("requires a verified search population and future dates for every distinct result",()=>{
    const {fix,check}=lookup("find_clients",search);
    const result=fix(intro+summary);
    expect(result).toContain("scheduled [computed_clients_list],");
    expect(check(result).map(c=>c.status)).toEqual(["verified","verified"]);
    expect(fix(result)).toBe(result);
    expect(fix(intro+"All three have next review dates scheduled.")).toContain("scheduled [computed_clients_list].");
    for(const bad of [summary,intro+summary.replace("three","two"),intro+summary.replace("12-15","12-16"),
      intro+summary.replace("hh_a","hh_d"),intro+summary.replace("next","prior")])
      expect(fix(bad),bad).toBe(bad);
    for(const change of [{truncated:true},{client_count:4},{clients:[clients[0],clients[0],clients[2]]},
      ...[null,"2026-10-10","2026-02-31"].map(next_review_date=>({clients:[clients[0],{...clients[1],next_review_date},clients[2]]}))]){
      const invalid=lookup("find_clients",{...search,...change});
      expect(invalid.fix(intro+summary)).toBe(intro+summary);
      expect(invalid.check(result).at(-1)?.status).not.toBe("verified");
    }
  });
});

describe("transaction citations in parentheses",()=>{
  const txn={row_id:"txn_buy",transaction_id:"txn_buy",account_id:"acct_x",account_type:"RRSP",txn_type:"buy",
    symbol:"ABCD",amount:-150,txn_date:"2026-10-06"};
  const data={household_id:"hh_x",transactions:[txn],transactions_truncated:false,
    period:{start:"2026-10-01",end:"2026-11-01",end_inclusive:false}};
  const source=(record:object)=>lookup("get_client_activity",{...record,result_id:createResultId("activity",record)});
  const text="October includes a $150 ABCD purchase (txn_buy) in the RRSP.";
  it("normalizes the explicit reference only when the signed transaction and scope agree",()=>{
    const {fix,check}=source(data);
    expect(fix(text)).toBe(text.replace("(txn_buy)","[txn_buy]"));
    expect(check(fix(text))[0]).toMatchObject({status:"verified",value:-150,sourceIds:["txn_buy"]});
    for(const bad of [text.replace("October","November"),text.replace("150","151"),text.replace("ABCD","XYZ"),
      text.replace("txn_buy","txn_other"),text.replace("RRSP","TFSA"),text.replace("purchase","sale")])
      expect(fix(bad),bad).toBe(bad);
    for(const bad of [{...data,transactions_truncated:true},{...data,transactions:[txn,txn]},
      {...data,has_more:true},{...data,error:"failed"},{...data,truncated:true},
      {...data,transactions:[{...txn,txn_type:"sell"}]}]) expect(source(bad).fix(text)).toBe(text);
  });
});
