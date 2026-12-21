// Run in a new output directory. Only synthetic input is admitted.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync,cpSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {schedule,plan,save} from './pilot.mjs';
const [base,dir]=process.argv.slice(2);
const run=(name,args,ok=true)=>{
  const p=spawnSync(process.execPath,['--import','tsx','scripts/format/'+name+'.mjs',...args],
    {encoding:'utf8',env:{...process.env,ANTHROPIC_API_KEY:''},windowsHide:true});
  if(p.error)throw p.error;
  assert.equal(p.status===0,ok,p.stderr);
};
const get=path=>JSON.parse(readFileSync(path,'utf8'));
mkdirSync(dir);
const fixture=join(dir,'data'),stub=join(dir,'stub'),report=join(dir,'check.json');
run('build',[fixture]);
const s=schedule(base,fixture);
assert.equal(s.queue.length,24);
assert.equal(new Set(s.queue.map(q=>q.job)).size,24);
for(let i=0;i<24;i+=2){
  const [a,b]=s.queue.slice(i,i+2);
  assert.equal(a.case,b.case);
  assert.notEqual(a.arm,b.arm);
  assert.notEqual(a.body.system,b.body.system);
  assert.deepEqual(a.body.messages,b.body.messages);
}
assert.equal(s.queue.filter((q,i)=>i%2===0&&q.arm==='original').length,6);
run('score',[base,fixture,report]);
const data=get(report);
for(const r of data.results.filter(r=>r.version==='Step4')){
  assert.ok(r.detected);
  if(r.mode==='explicit')assert.equal(r.status,'verified',r.metric);
  if(r.mode==='mutation')assert.ok(['unsupported','insufficient_evidence'].includes(r.status),r.metric);
}
run('pilot',['--simulate',base,fixture,stub]);
const review=(src,dest,mode,ok)=>run('review',[base,fixture,src,join(dir,dest),mode],ok);
review(stub,'analysis','simulation',true);
review(stub,'mislabelled','live',false);
const blind=get(join(dir,'analysis/blind/answers.json'));
assert.equal(blind.length,24);
assert.ok(blind.every(r=>Object.keys(r).sort().join(',')==='answer,evidence,id,question,required'));
const totals=get(join(dir,'analysis/private.json')).totals.filter(t=>t.group==='all');
assert.equal(totals[1].verified,72);
assert.equal(totals[0].cited,0);
const missing=join(dir,'omitted');
cpSync(stub,missing,{recursive:true});
const path=join(missing,s.queue[0].job+'.json'), response=get(path);
response.answer='No figures.';
writeFileSync(path,JSON.stringify(response));
review(missing,'tamper','simulation',false);
const {createHash}=await import('node:crypto');
response.sha256=createHash('sha256').update(response.answer).digest('hex');
writeFileSync(path,JSON.stringify(response));
review(missing,'omission','simulation',true);
const omitted=get(join(dir,'omission/private.json')).totals[0];
assert.equal(omitted.fewerFiguresThanRequired,1);
assert.equal(omitted.empty,1);
assert.equal(omitted.required,72);
assert.equal(omitted.figures,63);
const bad=join(dir,'dirty');
cpSync(fixture,bad,{recursive:true});
writeFileSync(join(bad,'cases.json'),'[]');
assert.throws(()=>schedule(base,bad));
const guard=join(dir,'guard');
run('pilot',['--live',base,fixture,guard],false);
assert.deepEqual(plan(s),get(join(stub,'plan.json')));
save(join(dir,'success.json'),{cases:12,requestsSimulated:24,sameEvidence:true,balancedOrder:true,
  pinnedFixtures:true,allFiguresDetected:true,explicitVerified:72,mutationAccepts:0,simulationRejectedAsLive:true,
  requiredSlotDenominatorRetained:true,emptyAnswerFlagged:true,outputTamperRejected:true,inputTamperRejected:true,
  approvalRequired:true,blindedReviewSchema:true,offline:true});
console.log('Format validation passed.');
