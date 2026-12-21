// Standalone synthetic development controls. No verifier imports or generated answers.
import {writeFileSync} from "node:fs";
import assert from "node:assert/strict";
const pairs = [];
for (const [i, [k, issuer, peer, name]] of [
  [11,"BNS","BMO","Avery Moss"], [23,"RY","TD","Jordan Grey"], [37,"SHOP","LSPD","Taylor Finch"]
].entries()) {
  const hh = "hh_sample_"+i, ref = "computed_review_"+i, act = "computed_activity_"+i;
  const date = "2026-12-04", n = 7+i, tx = "txn_sample_"+i;
  const review = {result_id:ref,household_id:hh,household_name:name,currency:"CAD",
    accounts:["RRSP","TFSA"].map((account_type,j)=>({account_type,account_id:"acct_sample_"+i+"_"+j,
      market_value:(j?250:750)*k,cash_balance:(j?20:80)*k,as_of_date:date,currency:"CAD",
      custodian:j?"Elm Capital":"Shore Trust"})),
    allocation:{actual:{equity_value:600*k,fixed_income_value:300*k,cash_value:100*k},
      target:{equity_pct:65,fixed_income_pct:25,cash_pct:10}},
    holdings:[{symbol:issuer,asset_class:"equity",market_value:450*k,cost_basis:410*k,shares:10*k},
      {symbol:peer,asset_class:"equity",market_value:150*k,cost_basis:165*k,shares:5*k},
      {symbol:"ZAG",asset_class:"fixed_income",market_value:300*k,cost_basis:290*k,shares:15*k}],
    cash_flows_12m:{period_end:"2026-11-30",transaction_count:26+i,dividends:13*k,contributions:750*k}};
  const activity = {result_id:act,household_id:hh,period:{start:"2026-10-01",end:"2026-11-01",end_inclusive:false},
    totals:{contributions:750*k,withdrawals:0,net_flows:750*k},
    transactions:[{transaction_id:tx,txn_date:"2026-10-05",account_type:"RRSP",txn_type:"contribution",amount:500*k},
      {transaction_id:tx+"_b",txn_date:"2026-10-10",account_type:"TFSA",txn_type:"contribution",amount:250*k}]};
  const money = x=>"$"+(x*k).toLocaleString("en-US");
  const aum=money(1000), acct=money(750), pos=money(450), contrib=money(500);
  function add(group,rule,yes,no,record=review,id=record.result_id,negative="contradicted"){
    const cite = t=>t.endsWith("]") || t.endsWith("!") ? t.replace(/!$/,"") : t+" ["+id+"]";
    const positive=cite(yes), misleading=cite(no);
    assert.notEqual(positive,misleading);
    pairs.push({id:rule+"-"+i,group,rule,evidence:Array.isArray(record)?record:[record],positive,misleading,negative});
  }
  add("totals","account-as-household","Total AUM is "+aum,"Total AUM is "+acct);
  add("totals","holding-as-portfolio","Portfolio market value is "+aum,"Portfolio market value is "+pos);
  add("totals","cash-as-assets","Portfolio cash is "+money(100),"Portfolio cash is "+aum);
  add("totals","custodian-as-book","Shore Trust total AUM is "+acct,"Household total AUM is "+acct);
  add("accounts","type","RRSP balance is "+acct,"TFSA balance is "+acct);
  add("accounts","prefix","In the RRSP, the balance is "+acct,"In the TFSA, the balance is "+acct);
  add("accounts","parentheses","RRSP ("+acct+")","TFSA ("+acct+")");
  add("accounts","dated-prefix","As of December 4, 2026, RRSP balance was "+acct,"As of December 4, 2026, TFSA balance was "+acct);
  add("security","other-symbol",issuer+" market value is "+pos,peer+" market value is "+pos);
  add("security","unknown-symbol",issuer+" market value is "+pos,"ZYXX market value is "+pos,review,ref,"insufficient");
  add("security","quantity",issuer+" has "+10*k+" shares",peer+" has "+10*k+" shares");
  add("security","gain-sign",issuer+" unrealized gain is "+money(40),issuer+" unrealized loss is "+money(40));
  add("units","denominator",issuer+" is 45% of the portfolio",issuer+" is 45% of equity+fixed holdings");
  add("units","invested",issuer+" is 50% of equity+fixed holdings",issuer+" is 50% of AUM");
  add("units","actual-target","Actual equity is 60%","Equity target is 60%");
  add("units","drift-direction","Equity is 5 percentage points below target","Equity is 5 percentage points above target");
  add("units","currency","AUM is CAD "+1000*k,"AUM is USD "+1000*k,review,ref,"insufficient");
  add("period","iso-date","As of 2026-12-04, AUM was "+aum,"As of 2026-11-04, AUM was "+aum,review,ref,"insufficient");
  add("period","written-date","As of December 4, 2026, AUM was "+aum,"As of December 3, 2026, AUM was "+aum,review,ref,"insufficient");
  add("period","month","In October, contributions totaled "+acct,"In September, contributions totaled "+acct,activity,act,"insufficient");
  add("period","day","Contribution of "+contrib+" on October 5, 2026","Contribution of "+contrib+" on October 6, 2026",activity,tx);
  add("period","txn-month","Contribution of "+contrib+" in October 2026","Contribution of "+contrib+" in November 2026",activity,tx);
  add("flows","account-prefix","Total October contributions were "+acct,"In the RRSP, contributions totaled "+acct,activity);
  add("flows","txn-as-total","Total October contributions were "+acct,"Total October contributions were "+contrib,activity);
  add("flows","txn-account","RRSP contribution of "+contrib,"TFSA contribution of "+contrib,activity,tx);
  add("flows","txn-kind","Contribution of "+contrib,"Dividend of "+contrib,activity,tx);
  // The advisor book signs purchases as cash outflows.
  add("flows","trade-side","Bought "+contrib,"Sold "+contrib,{transaction_id:tx,txn_type:"buy",amount:-500*k},tx);
  add("flows","dividend-scope","Cash flows included "+(26+i)+" transactions","Dividends included "+(26+i)+" transactions",review,ref,"insufficient");
  const filtered={result_id:"computed_clients_"+i,client_count:n,filters:{holding:issuer,last_review_before:"2026-06-04"}};
  const subset=n+" households hold "+issuer;
  add("population","filter-omission",subset+" and are overdue for review",subset,filtered,filtered.result_id,"insufficient");
  add("population","filter-substitution",subset+" and are overdue for review",n+" households hold "+peer+" and are overdue for review",filtered,filtered.result_id,"insufficient");
  const query={result_id:"computed_pgquery_"+i,rows:[{n}],contains_count:true,count_unit:"account",account_scope:"active",population_household_id:hh};
  add("population","scope","The household has "+n+" accounts","The whole book has "+n+" accounts",query,query.result_id,"insufficient");
  add("population","off-by-one","The household has "+n+" accounts","The household has "+(n-1)+" accounts",query);
  add("sources","missing-citation","Total AUM is "+aum,"Total AUM is "+aum+"!",review,ref,"insufficient");
  add("sources","unknown-citation","Total AUM is "+aum,"Total AUM is "+aum+" [computed_review_missing]",review,ref,"insufficient");
  add("sources","wrong-row","Contribution of "+contrib,"Contribution of "+contrib+" ["+tx+"_b]",activity,tx);
  const newer={result_id:ref+"_new",household_id:hh,accounts:review.accounts.slice(0,1)};
  add("sources","superseded","Current AUM is "+acct+" ["+newer.result_id+"]","Current AUM is "+aum+" ["+ref+"]",[review,newer],ref);
}
assert.equal(new Set(pairs.map(p=>p.id)).size,108);
writeFileSync("agent/evals/financial-controls.json",JSON.stringify(pairs,null,0)+"\n");
