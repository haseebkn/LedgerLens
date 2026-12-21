// Run from the Step 5 root with node --import tsx scripts/format/score.mjs BASE_ROOT FIXTURES OUTPUT.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const digest=data=>createHash('sha256').update(data).digest('hex');
const [base,inputs,output]=process.argv.slice(2);
const read=(file,hash)=>{
  const body=readFileSync(file);
  assert.equal(digest(body),hash,file);
  return JSON.parse(body);
};
const cases=read(join(inputs,'cases.json'),'be206211897e2c90caedf8ef1d6437b0ab33daedbcbab0241cb8533ce7dd8f78');
const controls=read(join(inputs,'controls.json'),'067ac475b25acf2125e01eedccaaeb8714c9fbfdcff4dc13450411a2aa85509c');
const results=[];
for(const [version,root,hash] of [
  ['V6',base,'f667c67df300053c71f9c99e5f7ad97b4c79c2ef71dc17360dc5d840b3deaae5'],
  ['Step4','.', '4205262d79acb72aec0693f15b70d5de65ae39c20214a30c5564963ce0070925']
]){
  const path=name=>resolve(root,'agent/src/lib/'+name+'.ts');
  for(const [name,pin] of Object.entries({'grounding':hash,
    'citations':'bdbff9f8f77a2a1fe14674ca36fb0ec6ba8fedf2df4035c3c34c575c0ce8045a',
    'portfolio-arithmetic':'91adb42074d5f5c0a8094496aa4857cff969680108902607807ef8de44051a73'}))
    assert.equal(digest(readFileSync(path(name),'utf8').replaceAll('\r\n','\n')),pin,name);
  const {extractEvidence,verifyFinancialClaims}=await import(pathToFileURL(path('grounding')).href);
  for(const {id,mode,text,mutation,targets} of controls){
    const {evidence,group,question}=cases.find(c=>c.id===id);
    const predictions=verifyFinancialClaims(text,extractEvidence(JSON.stringify(evidence)),question);
    const remaining=[...predictions];
    for(const {metric,source,start,end,span,edited} of targets){
      assert.equal(text.slice(start,end),span);
      const line=text.slice(text.lastIndexOf('\n',start-1)+1,text.indexOf('\n',end)).trim();
      const at=remaining.findIndex(c=>c.sentence===line && c.figure.trim()===span);
      const c=at<0?null:remaining.splice(at,1)[0];
      if(mutation && !edited)continue; // Only count the deliberately changed target once.
      results.push({version,id,group,mode:mutation?'mutation':mode,metric,start,end,span,source,
        cited:line.includes('['+source+']'),mutation,detected:!!c,status:c?.status??'missing',
        reason:c?.reason??'no_aligned_span',field:c?.field??null});
    }
    assert.equal(remaining.length,0,JSON.stringify(remaining.slice(0,1)));
  }
}
const summary=[];
for(const version of ['V6','Step4'])for(const mode of ['lead','cited','explicit','mutation']){
  const a=results.filter(r=>r.version===version && r.mode===mode);
  assert.equal(a.length,72);
  summary.push({version,mode,total:a.length,cited:a.filter(r=>r.cited).length,detected:a.filter(r=>r.detected).length,
    verified:a.filter(r=>r.status==='verified').length,unsupported:a.filter(r=>r.status==='unsupported').length,
    insufficient:a.filter(r=>r.status==='insufficient_evidence').length});
}
writeFileSync(output,JSON.stringify({summary,results},null,2)+'\n',{flag:'wx'});
console.table(summary);
assert.ok(results.every(r=>r.detected && r.status!=='user_input'));
