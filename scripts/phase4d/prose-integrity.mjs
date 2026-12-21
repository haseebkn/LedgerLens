// Fixed checks for this small developer-authored replay. These do not infer
// a speaker's intended meaning and must never be used to grade live answers.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";

export const digest = text => createHash("sha256").update(text).digest("hex");
export const normalize = bytes => bytes.toString("utf8").replace(/^\uFEFF/,"").replace(/\r\n?/g,"\n");
export const fieldMapPin = "d57a70706ed35dd6180436c8b8dc8cedeb0ef167371a4b41ecba0a0751144f69";
export function pinnedFields(bytes) {
  const text=normalize(bytes);
  assert.equal(digest(text),fieldMapPin,"Unexpected prose field or deferral mapping");
  return JSON.parse(text);
}

// Determine the actual basis before attaching an explicit basis to an old
// review. Account cash and allocation cash are distinct even when equal.
const round2 = x => Math.round(x*100)/100;
export function checkReview(data) {
  const total=round2(data.accounts.reduce((sum,a)=>sum+a.market_value,0));
  assert.ok(total>0);
  assert.equal(data.total_aum,total);
  assert.equal(new Set(data.accounts.map(a=>a.account_id)).size,data.accounts.length);
  assert.equal(new Set(data.holdings.map(h=>h.symbol)).size,data.holdings.length);
  assert.equal(data.weight_basis ?? "total_aum","total_aum");
  assert.equal(data.drift_unit ?? "percentage_points","percentage_points");
  const {actual,target,drift_pct}=data.allocation;
  const assets=["equity","fixed_income","cash"];
  assert.equal(round2(assets.reduce((sum,key)=>sum+actual[key+"_value"],0)),total);
  assert.equal(round2(assets.reduce((sum,key)=>sum+target[key+"_pct"],0)),100);
  for (const asset of assets) {
    const pct=round2(100*actual[asset+"_value"]/total);
    assert.equal(actual[asset+"_pct"],pct);
    assert.equal(drift_pct[asset],round2(pct-target[asset+"_pct"]));
  }
  for (const h of data.holdings) assert.equal(h.weight_pct,round2(100*h.market_value/total));
}

// Resolve the expected schema path independently of the renderer and check
// the signed number against the original text at its displayed precision.
export function checkClaim(field,original,claim,data) {
  const drift=field.match(/^(equity|fixed_income|cash)\.drift$/);
  let path,unit;
  if (drift) {
    path="allocation.drift_pct."+drift[1];
    unit="pp";
  } else if (field==="accounts") {
    path="accounts"; unit="account";
  } else if (field==="cash.value") {
    path="allocation.actual.cash_value"; unit="$";
  } else if (field==="cash.target" || field==="cash.actual") {
    path="allocation."+field.split(".")[1]+".cash_pct"; unit="%";
  } else if (field==="MSFT.weight") {
    const index=data.holdings.findIndex(h=>h.symbol==="MSFT");
    assert.ok(index>=0);
    path="holdings."+index+".weight_pct"; unit="%";
    assert.match(claim.sentence,/\bMSFT weight\b.*\bof total AUM\b/);
  } else {
    assert.match(field,/^txn_/);
    const index=data.transactions.findIndex(t=>t.transaction_id===field);
    assert.ok(index>=0);
    const txn=data.transactions[index];
    assert.ok(claim.sentence.startsWith(txn.account_type+" contribution of "));
    assert.ok(claim.sentence.includes(" on "+txn.txn_date+" ["+field+"]"));
    path="transactions."+index+".amount"; unit="$";
  }
  assert.equal(claim.field,path);
  assert.equal(claim.unit,unit);
  const m=original.match(/^([+-]?)(\$?)([\d,]+(?:\.\d+)?)(k|%| pt)?$/i);
  let value,step=0;
  if(unit==="account"){
    assert.equal(original,"three accounts");
    value=3;
  } else {
    assert.ok(m,original);
    const suffix=m[4]?.toLowerCase();
    assert.equal(m[2],unit==="$"?"$":"");
    if (unit==="$") assert.ok(!suffix || suffix==="k");
    else if (unit==="pp") assert.ok(suffix==="%" || suffix===" pt");
    else assert.equal(suffix,"%");
    value=Number(m[1]+m[3].replaceAll(",",""));
    if (suffix==="k") { value*=1000; step=1000; }
    if (suffix==="%" && !m[3].includes(".")) step=1;
  }
  assert.equal(Math.sign(claim.value),Math.sign(value));
  const exact=claim.value===value;
  assert.ok(exact || (step && Math.round(claim.value/step)*step===value),original+" vs "+claim.figure);
  return {path,unit,match:exact?"exact":"display_rounding",driftUnitCorrected:unit==="pp" && original.endsWith("%")};
}

// Require source-specific reasons for abstaining. A conservative policy may
// withhold an arithmetically derivable or explicitly reported figure.
export function deferReason(item,r) {
  const evidence=item.evidence.filter(s=>/^\s*[\[{]/.test(s)).flatMap(s=>JSON.parse(s));
  const notes=evidence.flatMap(x=>x.recent_meetings ?? [x])
    .map(x=>x.preview ?? x.excerpt ?? x.snippet ?? "").join("\n");
  const context=item.answer.slice(Math.max(0,r.start-120),r.end+110);
  if (evidence.some(x=>x.status==="ambiguous" && x.household_count>1 &&
      x.household_count===new Set(x.households.map(h=>h.household_id)).size)) {
    assert.match(context,/matching/i);
    return ["?identity","Ambiguous lookup reports multiple households. Ask for a selection before attributing a figure."];
  }
  if (evidence.some(x=>x.result_id?.startsWith("computed_pgquery_") && !x.population_scope &&
      x.rows?.length===2 && x.rows.every(row=>row.custodian && Number(row.account_count)>0 && Number(row.total_aum)>0))) {
    assert.match(context,/difference|average|more account/i);
    return ["?comparison","The grouped totals permit arithmetic but do not document the account population for a book comparison."];
  }
  if (/\$7,500.*RRSP.*TFSA.*October/i.test(notes)) {
    assert.match(context,/contribut/i);
    assert.ok(!evidence.some(x=>x.transactions || x.result_id?.startsWith("computed_activity_")));
    return ["?activity","A note reports a contribution without a matching monthly ledger result."];
  }
  assert.match(notes,/estimate.*tuition.*\$28,000/i);
  assert.match(context,/tuition|residence/i);
  return ["?estimate","A note estimates a future cost. The budget and any extrapolation are planning assumptions."];
}
