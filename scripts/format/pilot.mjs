// No network unless explicitly invoked with --live and a matching approved budget.
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import assert from 'node:assert/strict';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {installEvalBudget} from '../../agent/evals/budget/index.ts';
import {getModelPricing} from '../../agent/src/lib/usage.ts';
const hash=s=>createHash('sha256').update(s).digest('hex');
const model='claude-sonnet-5',max_tokens=1200,limit=1.50;
function pinned(file,expected){
  const text=readFileSync(file,'utf8').replaceAll('\r\n','\n');
  assert.equal(hash(text),expected,file);
  return text;
}
export function schedule(base,fixtures) {
  // This inline experiment has no tool loop. Freeze both pre-renderer
  // arms so changes to the application prompt cannot change the pilot.
  const prompts=[
    pinned(join(import.meta.dirname,'prompts','original.txt'),'a6ac456b33c4478b0eb5e941d69d35b1fb007b6e8db5a51d8284d9995ab9d44f'),
    pinned(join(import.meta.dirname,'prompts','revised.txt'),'051ac973b40028efebc88f500b6f2a9e8d9f108f26ecea6d8348927034f29fc0')
  ];
  const cases=JSON.parse(pinned(join(fixtures,'cases.json'),'be206211897e2c90caedf8ef1d6437b0ab33daedbcbab0241cb8533ce7dd8f78'));
  const rate=getModelPricing(model,0);
  assert.deepEqual([rate.cacheWrite,rate.output],[2.5,10]);
  const queue=[];
  // Each arm goes first in six pairs. No previous answer is included.
  for(const [i,c] of cases.entries()){
    for(const arm of [i%2,1-i%2]){
      const content=c.question+'\n\nUse only this preloaded synthetic tool result. Do not request additional tools.\n'+JSON.stringify(c.evidence);
      const body={model,max_tokens,system:prompts[arm],messages:[{role:'user',content}]};
      const raw=JSON.stringify(body);
      const upper=(rate.cacheWrite*(Buffer.byteLength(raw)+4096)+rate.output*max_tokens)/1e6;
      queue.push({case:c.id,arm:arm?'revised':'original',job:hash('job1'+raw).slice(0,16),digest:hash(raw),upper,body});
    }
  }
  const reserve=Number(queue.reduce((n,q)=>n+q.upper,0).toFixed(8));
  assert.ok(reserve<=limit);
  return {model,max_tokens,limit,reserve,queue};
}
export function save(path,x){writeFileSync(path,JSON.stringify(x,null,2)+'\n',{flag:'wx'});}
export function plan(s){
  return {...s,queue:s.queue.map(({body,...rest})=>rest)};
}
async function collect(s,out,simulate) {
  const url='https://api.anthropic.com/v1/messages';
  const key=simulate?'offline-placeholder':process.env.ANTHROPIC_API_KEY;
  if(!key) throw Error('Missing evaluation credentials');
  // Exclusive directory is the run lock. A partial run never silently retries.
  mkdirSync(out);
  save(join(out,'plan.json'),plan(s));
  const original=globalThis.fetch;
  let called=0;
  if(simulate)globalThis.fetch=async request=>{
    const raw=await request.text(),q=s.queue[called++];
    assert.equal(request.url,url);
    assert.equal(hash(raw),q.digest);
    assert.equal(request.headers.get('x-api-key'),'offline-placeholder');
    if(simulate==='unknown-usage')return Response.json({});
    if(simulate==='reject')return new Response(null,{status:429});
    return Response.json({model,stop_reason:simulate==='truncated'?'max_tokens':'end_turn',
      usage:{input_tokens:800,output_tokens:60},
      content:[{type:'text',text:simulate.get(q.job)}]});
  };
  const meter=installEvalBudget(s.limit);
  try{
    for(const q of s.queue){
      const r=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),
        headers:{'content-type':'application/json','anthropic-version':'2023-06-01','x-api-key':key},
        body:JSON.stringify(q.body)});
      if(!r.ok)throw Error('API response '+r.status+' for '+q.job);
      const m=await r.json();
      const state=meter.snapshot();
      if(state.stopped || state.reservedUsd!==0 || state.spentUsd>s.limit)throw Error('Unreconciled usage');
      assert.equal(m.model,model);
      const answer=m.content.filter(b=>b.type==='text').map(b=>b.text).join('\n');
      save(join(out,q.job+'.json'),{job:q.job,model:m.model,stop:m.stop_reason,usage:m.usage,answer,sha256:hash(answer)});
      if(m.stop_reason!=='end_turn'||!answer.trim())throw Error('Incomplete answer, stopped');
    }
    assert.equal(meter.snapshot().requests,24);
  }finally{
    const state=meter.snapshot();
    meter.restore();globalThis.fetch=original;
    save(join(out,'meter.json'),{simulation:!!simulate,...state});
  }
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [mode,base,fixtures,out,approval]=process.argv.slice(2);
  const s=schedule(base,fixtures);
  if(mode==='--plan'){
    save(out,plan(s));
    console.log('Requests',s.queue.length,'conservative reservation USD',s.reserve,'limit USD',limit);
  }else if(mode==='--simulate'){
    const controls=JSON.parse(pinned(join(fixtures,'controls.json'),'067ac475b25acf2125e01eedccaaeb8714c9fbfdcff4dc13450411a2aa85509c'));
    const stub=new Map(s.queue.map(q=>[q.job,controls.find(t=>t.id===q.case&&!t.mutation&&t.mode===(q.arm==='original'?'lead':'explicit')).text]));
    await collect(s,out,stub);
    await assert.rejects(collect(s,out,stub),{code:'EEXIST'});
    for(const condition of ['unknown-usage','reject','truncated']){
      const path=out+'-'+condition;
      await assert.rejects(collect(s,path,condition));
      assert.equal(JSON.parse(readFileSync(join(path,'meter.json'))).requests,1);
    }
    console.log('Offline transport, duplicate-run lock, missing usage, HTTP rejection and truncation checks passed.');
  }else if(mode==='--live'){
    assert.equal(approval,'--approved-usd=1.50');
    assert.equal(resolve(out),resolve('results/paid-pilot'));
    assert.deepEqual(plan(s),JSON.parse(readFileSync('results/plan.json','utf8')));
    assert.ok(!existsSync(out));
    await collect(s,out,false);
  }else throw Error('Select --plan, --simulate or approved --live');
}
