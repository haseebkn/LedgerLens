// Run against the frozen private inputs. Never edits or regrades original answers.
// Field choices are analyst-authored, not model predictions.
import { readFileSync,writeFileSync } from "node:fs";
import {checkClaim,checkReview,deferReason,digest,normalize,pinnedFields} from "./prose-integrity.mjs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { TurnReviewTables } from "../../agent/src/lib/review-tables.ts";
import { verifyFinancialClaims,extractEvidence } from "../../agent/src/lib/grounding.ts";
import { createResultId } from "../../agent/src/lib/result-id.ts";

const [root,recordsFile,destination]=process.argv.slice(2);
const inputs={};
const read=(name,file,pin)=>{
  const bytes=readFileSync(file), text=normalize(bytes);
  inputs[name]={raw:digest(bytes),normalized:digest(text)};
  if(name==="fields") return pinnedFields(bytes);
  assert.equal(inputs[name].normalized,pin,name);
  return JSON.parse(text);
};
const cases=read("cases",join(root,"independent-grading/cases.json"),"c4f5541cc7c0b3f62ce3ae6f87d107d375dbc51a4437890bcba49772180aba23");
const book=read("book",join(root,"book.json"),"5d393188a238b74070fa74bd583589412797d82a53b8c5fb3b7f88fae95f5726");
const rows=read("records",recordsFile,"b8179e0de4dfcdc9c11e46a539581a5768139a28e43c3f65137d9d1d30a68245");
const fields=read("fields",new URL("prose-fields.json",import.meta.url));
const sources=Object.fromEntries([
  "scripts/phase4d/prose.mjs","scripts/phase4d/prose-integrity.mjs",
  ...["review-tables","grounding","citations","portfolio-arithmetic","result-id","advisor-prompt"].map(m=>"agent/src/lib/"+m+".ts"),
  "package-lock.json"
].map(path=>[path,digest(normalize(readFileSync(new URL("../../"+path,import.meta.url))))]));

// Re-run the verifier on unmodified answers and all original tool results.
// The separate reconstructions below never enter this count.
const changes=[];
let originalCount=0;
for (const [key,item] of Object.entries(cases)) {
  const evidence=new Map();
  for(const payload of item.evidence) extractEvidence(payload,evidence);
  const original=verifyFinancialClaims(item.answer,evidence,item.question);
  const baseline=rows.filter(r=>r.case===key);
  assert.equal(original.length,baseline.length,key);
  for (const [i,claim] of original.entries()) {
    const r=baseline[i];
    const start=item.answer.lastIndexOf(claim.sentence,r.start);
    assert.ok(start>=0 && r.end<=start+claim.sentence.length);
    assert.equal(claim.figure,r.figure,r.target);
    assert.equal(item.answer.slice(r.start,r.end),claim.figure);
    if (r.original!==claim.status) changes.push({target:r.target,before:r.original,after:claim.status});
    originalCount++;
  }
}
assert.equal(originalCount,254);
assert.deepEqual(changes,[]);
const missed=rows.filter(r=>r.working==="supported" && !r.mode && r.original!=="verified");
assert.equal(missed.length,30);
assert.deepEqual(Object.keys(fields).sort(),missed.map(r=>r.target).sort());
const results=[];
for (const r of missed) {
  const field=fields[r.target], item=cases[r.case], state=new TurnReviewTables();
  const record={case:r.case,target:r.target,original:r.figure,reason:r.reason,field};
  assert.equal(item.answer.slice(r.start,r.end),r.figure);
  if (field.startsWith("?")) {
    const [reason,justification]=deferReason(item,r);
    assert.equal(field,reason,r.target);
    const line=state.expand("Missing fact "+field.slice(1));
    assert.ok(!line.startsWith("Missing fact") && !/\d/.test(line));
    assert.equal(verifyFinancialClaims(line,new Map()).length,0);
    results.push({...record,action:"defer",justification,line});
    continue;
  }
  const txn=field.startsWith("txn_");
  const sources=item.evidence.filter(s=>s.trim().startsWith("{")).map(s=>JSON.parse(s))
    .filter(x=>txn?x.transactions?.some(t=>t.transaction_id===field):x.result_id?.startsWith("computed_review_"));
  assert.equal(sources.length,1);
  const {result_id:old,...data}=sources[0];
  if(txn) {
    const row=data.transactions.find(t=>t.transaction_id===field);
    const fixture=book.transactions.find(t=>t.transaction_id===field);
    const acct=book.accounts.find(a=>a.account_id===row.account_id);
    assert.equal(data.household_id,acct.household_id);
    for (const key of ["account_id","household_id","advisor_id","firm_id"]) assert.equal(fixture[key],acct[key]);
    for (const key of ["txn_type","txn_date"]) assert.equal(fixture[key],row[key]);
    assert.equal(Number(fixture.amount),row.amount);
    assert.equal(row.row_id,field);
    assert.equal(row.txn_type,"contribution");
    assert.equal(row.account_type ?? acct.account_type,acct.account_type);
    const context=item.answer.slice(Math.max(0,r.start-28),r.end+60);
    assert.ok(context.includes(acct.account_type) && context.includes("["+field+"]"));
    row.account_type=acct.account_type;
  } else {
    checkReview(data);
    data.weight_basis="total_aum"; data.drift_unit="percentage_points";
  }
  const id=createResultId(txn?"activity":"review",data);
  const source=JSON.stringify({result_id:id,...data});
  state.observe(txn?"get_client_activity":"prepare_portfolio_review",source);
  const directive="Portfolio fact "+field+" for "+data.household_id+" ["+id+"]";
  const line=state.expand(directive);
  const claims=verifyFinancialClaims(line,extractEvidence(source));
  assert.equal(claims.length,1,field+": "+line);
  assert.equal(claims[0].status,"verified",field);
  assert.deepEqual(claims[0].sourceIds,[txn?field:id]);
  const fidelity=checkClaim(field,r.figure,claims[0],data);
  const mutation=line.replace(/-?\d+(\.\d+)?/,"919191");
  const bad=verifyFinancialClaims(mutation,extractEvidence(source));
  assert.equal(bad.length,1);
  assert.notEqual(bad[0].status,"verified");
  assert.ok(state.expand(directive.replace(data.household_id,"hh_wrong")).includes("unavailable"));
  results.push({...record,action:txn?"fixture_enriched":"review_reconstruction",old,id,line,fidelity,mutationRejected:true});
}
const count=action=>results.filter(r=>r.action===action).length;
const summary={originalCount,originalDecisionsChanged:changes.length,
  exact:results.filter(r=>r.fidelity?.match==="exact").length,
  rounded:results.filter(r=>r.fidelity?.match==="display_rounding").length,
  prose:results.length,reconstructed:count("review_reconstruction"),
  enriched:count("fixture_enriched"),deferred:count("defer"),negativeControls:results.filter(r=>r.mutationRejected).length};
assert.deepEqual([summary.reconstructed,summary.enriched,summary.deferred],[16,3,11]);
assert.deepEqual([summary.exact,summary.rounded],[14,5]);
// Pin the nineteen prior (case, target, text) tuples before interpreting
// any gains. An intentional text change requires a fresh paired comparison.
const priorLines=digest(JSON.stringify(results.filter(x=>x.action!=="defer").map(x=>[x.case,x.target,x.line])));
assert.equal(priorLines,"04fcee872c58ef0114db35467c8497c37c55274160f8e312378b464a934db943","Reconstruction text changed");
const scope="Analyst-selected fields on an AI-labelled development archive. Review metadata restated after arithmetic checks. A separate fixture supplies transaction account types. Deferrals withhold supported figures. No evidence of model compliance, semantic accuracy or human grading.";
const provenance={priorLines,node:process.version,loader:process.execArgv,inputs,sources,normalization:"UTF-8 without BOM, LF for CRLF or CR"};
writeFileSync(destination,JSON.stringify({scope,provenance,summary,results},null,2)+"\n");
console.log(summary);
