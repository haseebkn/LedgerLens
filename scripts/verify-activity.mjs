// Run with node --import tsx scripts/verify-activity.mjs PATH_TO_SYNTHETIC_BOOK
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {extractEvidence,verifyFinancialClaims} from "../agent/src/lib/grounding.ts";
const book=JSON.parse(readFileSync(process.argv[2],"utf8"));
const results=[];
function check(record,claim,expected) {
  const id=record.transaction_id ?? record.result_id;
  const answer=claim+" ["+id+"]";
  const statuses=verifyFinancialClaims(answer,extractEvidence(JSON.stringify(record))).map(x=>x.status);
  results.push({claim,expected,statuses});
}
const trades=[
  ["txn_00021","RRSP contributions of $5,000",[true]],
  ["txn_00021","Contributed $5,000 to RRSP",[true]],
  ["txn_00020","Taxable withdrawals of $1,000",[true]],
  ["txn_00025","TFSA dividends of $312.40",[true]],
  ["txn_00023","Bought 10 shares of MSFT for $4,425 in RRSP",[true,true]],
  ["txn_00022","TFSA lump-sum $2,500",[true]],
  ["txn_00021","Sold $5,000",[false]],
  ["txn_00020","Bought $1,000",[false]],
];
for (const [id,text,expected] of trades) {
  const row=book.transactions.find(t=>t.transaction_id===id);
  const account=book.accounts.find(a=>a.account_id===row.account_id);
  for (const key of ["advisor_id","firm_id","household_id"]) assert.equal(row[key],account[key]);
  check({...row,account_type:account.account_type},text,expected);
}
function twoAccounts(a,b) {
  return {result_id:"computed_review_control",household_id:"hh_control",accounts:[
    {account_id:"acct_1",account_type:a,market_value:750,as_of_date:"2026-12-04"},
    {account_id:"acct_2",account_type:b,market_value:250,as_of_date:"2026-12-04"}]};
}
const profile=twoAccounts("RRSP","TFSA");
check(profile,"Her RRSP ($750) exceeds her TFSA ($250)",[true,true]);
check(profile,"Her RRSP ($750) exceeds her TFSA ($750)",[true,false]);
check(twoAccounts("Joint","Trust"),"Trust worth $750",[false]);
check(twoAccounts("Joint","Trust"),"Trust worth $250",[true]);
check(twoAccounts("Joint","Trust"),"Joint worth $750",[true]);
console.log(JSON.stringify(results,null,2));
for(const r of results) assert.deepEqual(r.statuses.map(s=>s==="verified"),r.expected,r.claim);
