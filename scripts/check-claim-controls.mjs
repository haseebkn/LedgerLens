// Run with node --import tsx scripts/check-claim-controls.mjs from the project root.
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {extractEvidence,verifyFinancialClaims} from "../agent/src/lib/grounding.ts";
const file=readFileSync("agent/evals/financial-controls.json");
const rows=[];
for(const {id,group,rule,evidence,positive,misleading,negative} of JSON.parse(file)){
  const data=new Map();
  for(const item of evidence) extractEvidence(JSON.stringify(item),data);
  for(const [text,expected] of [[positive,"supported"],[misleading,negative]]){
    const targets=verifyFinancialClaims(text,data);
    const status=targets.length===1?targets[0].status:"target_count_"+targets.length;
    const accepted=status==="verified";
    const pass=targets.length===1 && status!=="user_input" && accepted===(expected==="supported");
    rows.push({id,group,rule,text,expected,status,pass,targets});
  }
}
console.log(JSON.stringify({sha256:createHash("sha256").update(file).digest("hex"),rows},null,2));
if(rows.length!==216 || rows.some(r=>!r.pass))process.exitCode=1;
