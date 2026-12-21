// Synthetic development fixtures. No verifier, archived answers or benchmark imports.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
const root=process.argv[2];
assert.ok(root,'Supply an empty output directory');
mkdirSync(root,{recursive:true});
const records=[],controls=[];
const digest=s=>createHash('sha256').update(s).digest('hex');
const money=x=>'$'+x.toLocaleString('en-US',{maximumFractionDigits:2});
const signed=x=>x>0?'+'+money(x):'-'+money(-x);
const pct=x=>x+'%';
const drift=x=>(x>0?'+':'')+x+' pp';
const names=['Aspen Field','Reed Grove','Holly Pine','Iris Park','Pearl Ridge','Cedar Brooks',
  'Linden Vale','Hazel Rowe','Olive Woods','Willow Hart','Brynn Lake','Laurel Dale'];
const tickers=[['WEXA','RINQ','FOLA'],['NIVX','KLOR','MAVK'],['TALQ','ZONI','BEVK']];
const header=cols=>'| '+cols.join(' | ')+' |\n|'+cols.map(()=>'---').join('|')+'|';
for(const [i,name] of names.entries()){
  const group=['allocation','holdings','flows','activity'][Math.floor(i/3)], j=i%3;
  const id=digest('format-pilot-1/'+name).slice(0,12);
  const aum=100*(1357+113*i);
  const actual=[[57.5,32,10.5],[62,29.5,8.5],[49,38,13]][j];
  const target=[[60,30,10],[58,32,10],[55,35,10]][j];
  const assets=['equity','fixed_income','cash'];
  const ref='computed_'+(group==='activity'?'activity_':'review_')+id;
  const date=['2026-03-31','2026-06-30','2026-09-30'][j];
  const pic=x=>Math.round(x*aum)/100;
  const val=x=>Number((x/100).toFixed(2));
  const account=(value,type)=>({market_value:value,account_type:type,account_id:'acct_'+id+'_'+type,
    as_of_date:date,currency:'CAD',status:'active'});
  const common={result_id:ref,household_id:'hh_'+id,household_name:name,currency:'CAD'};
  let evidence={...common,as_of_date:date,total_aum:aum,accounts:[account(aum*0.6,'RRSP'),account(aum*0.4,'TFSA')]};
  let question,columns;
  const slots=[];
  const rows=[];
  function claim(metric,span,wrong,reason,source=ref){
    const slot={metric,span,wrong,reason,source};
    assert.notEqual(span,wrong);slots.push(slot);return slot;
  }
  if(group==='allocation'){
    question='Give me a Markdown table for '+name+' with actual weight, target weight and signed drift for each asset class. Use the latest account snapshot.';
    const allocation={actual:{},target:{},drift_pct:{}};
    columns=['Asset class','Actual','Target','Drift'];
    for(const [p,key] of assets.entries()){
      const label=['Equity','Fixed income','Cash'][p],a=actual[p],t=target[p];
      allocation.actual[key+'_value']=pic(a);
      allocation.actual[key+'_pct']=a;
      allocation.target[key+'_pct']=t;
      allocation.drift_pct[key]=a-t;
      rows.push([label,claim(key+'.actual',pct(a),pct(t),'actual substituted with target'),
        claim(key+'.target',pct(t),pct(a),'target substituted with actual'),
        claim(key+'.drift',drift(a-t),drift(t-a),'reversed drift')]);
    }
    Object.assign(evidence,{allocation,drift_unit:'pp'});
  }else if(group==='holdings'){
    question='For '+name+', list each supplied security in a Markdown table with market value, weight in the whole portfolio, and signed unrealized gain or loss.';
    columns=['Symbol','Market Value','Weight (% of total AUM)','Gain/Loss'];
    const weights=[20+j,32-j,38], gains=[720+j*93,-1145-j*30,520+j*68];
    const holdings=tickers[j].map((symbol,p)=>{
      const value=pic(weights[p]),gain=gains[p];
      rows.push([symbol,claim(symbol+'.value',money(value),money(pic(weights[(p+1)%3])),'other security'),
        claim(symbol+'.weight',pct(weights[p]),pct(Number((weights[p]/0.9).toFixed(2))),'invested denominator'),
        claim(symbol+'.gain',signed(gain),signed(-gain),'reversed sign')]);
      return {symbol,asset_class:p===2?'fixed_income':'equity',market_value:value,cost_basis:value-gain,
        unrealized_gain:gain,weight_pct:weights[p],weight_basis:'total_aum'};
    });
    Object.assign(evidence,{holdings,weight_basis:'total_aum',allocation:{actual:{equity_value:pic(52),fixed_income_value:pic(38),cash_value:pic(10)}}});
  }else if(group==='flows'){
    question='Summarize the trailing year for '+name+'. Give contributions, dividends and the number of transactions across all cash flows. Is a dividend-only count available?';
    const c=9200+105*j,d=val(28376+4593*j),n=34+7*j;
    evidence.cash_flows_12m={period_end:date,contributions:c,dividends:d,transaction_count:n};
    rows.push(['Contributions totaled ',claim('contributions',money(c),money(d),'other flow')],
      ['Dividends totaled ',claim('dividends',money(d),money(c),'other flow')],
      ['Cash flows included ',claim('all transactions',n+' transactions',(n-1)+' transactions','off by one')]);
  }else{
    question='For '+name+', show each contribution with its account type, date and amount, then the combined contributions for the month.';
    const month=date.slice(0,7), v=[2375+109*j,1660+17*j],sum=v[0]+v[1];
    const transactions=v.map((amount,p)=>{
      const account_type=p?'TFSA':'RRSP',txn_date=month+(p?'-22':'-08'),transaction_id='txn_'+id+'_'+p;
      rows.push([account_type+' contribution on '+txn_date+' was ',claim(account_type+'.contribution',
        money(amount),money(v[1-p]),'other account',transaction_id)]);
      return {account_type,txn_date,transaction_id,txn_type:'contribution',amount};
    });
    evidence={...common,transactions,period:{start:month+'-01',end:date,end_inclusive:true},totals:{contributions:sum}};
    rows.push(['Total contributions were ',claim('monthly total',money(sum),money(v[0]),'component as total')]);
  }
  if(evidence.accounts) assert.equal(evidence.accounts.reduce((s,a)=>s+Math.round(a.market_value*100),0),aum*100);
  if(group==='allocation')assert.equal(Object.values(evidence.allocation.actual).filter((_,p)=>p%2===0).reduce((s,v)=>s+Math.round(v*100),0),aum*100);
  const rowCitation=x=>'['+x+']';
  records.push({id,group,question,evidence});
  function render(mode,mutate=-1){
    const targets=[];
    let text=mode==='lead'?'Figures from the supplied record '+rowCitation(ref)+'.\n\n':'';
    if(columns) text+=header(mode==='lead'?columns:[...columns,'Source'])+'\n';
    for(const [label,...values] of rows){
      text+=columns?'| '+label+' | ':label;
      for(const slot of values){
        const edited=slots.indexOf(slot)===mutate;
        const span=edited?slot.wrong:mode!=='explicit'&&slot.metric.endsWith('.drift')?slot.span.replace(' pp','%'):slot.span;
        const start=text.length;
        text+=span;
        targets.push({metric:slot.metric,source:slot.source,span,start,end:text.length,edited});
        if(columns)text+=' | ';
      }
      if(mode!=='lead') text+=(columns?'':' ')+rowCitation(values[0].source)+(columns?' |':'');
      text+='\n';
    }
    if(group==='flows')text+='A dividend-only count is unavailable. '+rowCitation(ref)+'\n';
    for(const t of targets)assert.equal(text.slice(t.start,t.end),t.span);
    return {id,mode,mutation:mutate<0?null:slots[mutate].reason,text,targets};
  }
  for(const layout of ['lead','cited','explicit'])controls.push(render(layout));
  for(const n of slots.keys())controls.push(render('explicit',n));
}
assert.equal(new Set(records.map(r=>r.id)).size,12);
assert.equal(controls.filter(c=>c.mutation).length,72);
for(const [filename,data] of Object.entries({'cases.json':records,'controls.json':controls})){
  const body=JSON.stringify(data,null,2)+'\n';
  writeFileSync(join(root,filename),body,{flag:'wx'});
  console.log(filename,digest(body));
}
