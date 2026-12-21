// Public synthetic controls. Run with node --test scripts/phase4d/prose-integrity.test.mjs
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {checkClaim, checkReview, deferReason, pinnedFields} from "./prose-integrity.mjs";

const original=readFileSync(new URL("./prose-fields.json",import.meta.url),"utf8").replaceAll("\r\n","\n");
test("field and deferral remaps fail the same binding used in the replay",()=>{
  assert.equal(Object.keys(pinnedFields(original)).length,30);
  assert.deepEqual(pinnedFields(original.replaceAll("\n","\r\n")),pinnedFields(original));
  for(const [a,b] of [["equity.drift","equity.target"],["?identity","?comparison"]]){
    assert.throws(()=>pinnedFields(original.replace(a,b)),/Unexpected prose/);
  }
});
test("detects a neighboring field, sign flip, percent in place of points and changed value",()=>{
  const drift={value:-2.2,field:"allocation.drift_pct.equity",unit:"pp"};
  const accept=c=>checkClaim("equity.drift","-2.2%",c);
  assert.equal(accept(drift).driftUnitCorrected,true);
  for(const change of [{field:"allocation.target.equity_pct"},{value:2.2},{unit:"%"},{value:-1.35}])
    assert.throws(()=>accept({...drift,...change}),assert.AssertionError);
});
test("permits displayed rounding but never the wrong cash basis",()=>{
  const cash={value:74947.21,field:"allocation.actual.cash_value",unit:"$"};
  const accept=value=>checkClaim("cash.value","$75k",{...cash,value});
  assert.equal(accept(cash.value).match,"display_rounding");
  assert.throws(()=>accept(75500),assert.AssertionError);
  assert.throws(()=>checkClaim("cash.value","$75k",{...cash,field:"total_cash_balance"}),assert.AssertionError);
  assert.throws(()=>checkClaim("cash.actual","32%",{value:32.5,field:"allocation.actual.cash_pct",unit:"%"}),assert.AssertionError);
});
test("checks the basis before adding modern metadata to an archived payload",()=>{
  const data={total_aum:100,accounts:[{account_id:"a",market_value:100}],
    holdings:[{symbol:"X",market_value:40,weight_pct:40}],
    allocation:{actual:{equity_value:40,fixed_income_value:30,cash_value:30,equity_pct:40,fixed_income_pct:30,cash_pct:30},
      target:{equity_pct:50,fixed_income_pct:30,cash_pct:20},drift_pct:{equity:-10,fixed_income:0,cash:10}}};
  checkReview(data);
  for (const mutate of [x=>x.holdings[0].weight_pct=41,x=>x.allocation.drift_pct.cash=9,
    x=>x.allocation.actual.cash_value=31,x=>x.weight_basis="invested_assets"]){
    const x=structuredClone(data);
    mutate(x);
    assert.throws(()=>checkReview(x),assert.AssertionError);
  }
});
test("a justification requires the relevant supporting context in the original evidence",()=>{
  const reason=(answer,...evidence)=>deferReason({answer,evidence:evidence.map(v=>JSON.stringify(v))},{start:0,end:answer.length})[0];
  const group={status:"ambiguous",household_count:2,households:[{household_id:"hh_a"},{household_id:"hh_b"}]};
  assert.equal(reason("Two matching clients",group),"?identity");
  assert.throws(()=>reason("Two matching clients",{...group,household_count:3}),assert.AssertionError);
  const notes={recent_meetings:[{excerpt:"I put $7,500 across my RRSP and TFSA in October."}]};
  assert.equal(reason("A contribution",notes),"?activity");
  assert.throws(()=>reason("A contribution",notes,{transactions:[{}]}),assert.AssertionError);
  assert.equal(reason("Tuition",{snippet:"We estimate tuition will cost $28,000."}),"?estimate");
  assert.equal(reason("Difference",{result_id:"computed_pgquery_a",rows:[
    {custodian:"A",account_count:2,total_aum:200},{custodian:"B",account_count:1,total_aum:100}
  ]}),"?comparison");
});
