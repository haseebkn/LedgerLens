// Synthetic paired challenge. Keep separate from naturally occurring model errors.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";

const [frozen,dir]=process.argv.slice(2);
const digest=x=>createHash("sha256").update(x).digest("hex");
const manifest=readFileSync(join(frozen,"results/revised-manifest.json"));
assert.equal(digest(manifest),"cf554afdec31a857a4ba0b4b038e9b6cfb7d8e14d57d7336e59b25cbb02826bb");
for (const [file,pin] of Object.entries(JSON.parse(manifest))) assert.equal(digest(readFileSync(join(frozen,file))),pin);
const modules=await Promise.all([frozen,"."].map(d=>import(pathToFileURL(resolve(d,"agent/src/lib/grounding.ts")).href)));
const tests=[];
for (const [i,base] of [1700,2300,3100,5700,8100,12300,16400,24900].entries()){
  const id="computed_review_fixture"+i, actual={},target={},drift_pct={};
  const pp=[47+i,34-i,19],policy=[56,26,18];
  const assets=["equity","fixed_income","cash"];
  for(const [j,key] of assets.entries()){
    actual[key+"_value"]=base*pp[j]/100;
    actual[key+"_pct"]=pp[j];
    target[key+"_pct"]=policy[j];
    drift_pct[key]=pp[j]-policy[j];
  }
  const evidence=JSON.stringify({result_id:id,household_id:"hh_synthetic"+i,total_aum:base,
    accounts:[{account_id:"acct_demo",market_value:base}],allocation:{actual,target,drift_pct}});
  for (const [j,asset] of assets.entries()){
    const label=asset.replace("_"," ");
    const other=(j+1)%3;
    const amount=k=>"$"+actual[assets[k]+"_value"];
    for (const [metric,good,bad] of [["Actual",amount(j),amount(other)],["Actual",pp[j]+"%",policy[j]+"%"],
      ["Target",policy[j]+"%",pp[j]+"%"],["Drift",drift_pct[asset]+" pp",-drift_pct[asset]+" pp"]]){
      assert.notEqual(good,bad);
      for(const [value,expected] of [[good,true],[bad,false]]){
        const text="| Asset class | "+metric+" | Source |\n|---|---|---|\n| "+label+" | "+value+" | ["+id+"] |";
        const [before,after]=modules.map(m=>{
          const claims=m.verifyFinancialClaims(text,m.extractEvidence(evidence));
          assert.equal(claims.length,1);
          return claims[0].status==="verified";
        });
        tests.push({i,asset,metric,value,expected,before,after});
      }
    }
  }
}
function matrix(key){
  const score={TP:0,TN:0,FP:0,FN:0};
  for(const t of tests) score[(t[key]===t.expected?"T":"F")+(t[key]?"P":"N")]++;
  return score;
}
const results={source:"constructed allocation tables, eight variants of the same design",before:matrix("before"),after:matrix("after"),tests};
writeFileSync(join(dir,"challenge.json"),JSON.stringify(results,null,2));
console.log(results.before,results.after);
assert.deepEqual(results.after,{TP:96,TN:96,FP:0,FN:0});
