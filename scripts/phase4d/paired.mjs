// Offline archived experiment. Execute from candidate root with node --import tsx.
// Grade files are joined AFTER mechanical matching. Do not use in the production agent.
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {extractEvidence,verifyFinancialClaims} from '../../agent/src/lib/grounding.ts';
import {renderReviewTables} from '../../agent/src/lib/review-tables.ts';

const [inputs,grading,previous,out] = process.argv.slice(2);
const pin=(file,digest)=>{
  const bytes=readFileSync(file);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),digest,file);
  return bytes.toString('utf8').replace(/^\uFEFF/,'');
};
const cases=JSON.parse(pin(inputs,'c4f5541cc7c0b3f62ce3ae6f87d107d375dbc51a4437890bcba49772180aba23'));
const original=pin(previous,'d947aaa244b6c256c5b2a49d2edffac6bd5cf6c0b9cc0174ab9842b92df94ca5').trim().split(/\r?\n/).map(x=>JSON.parse(x));
const old=new Map(original.map(x=>[x.target,x]));
assert.equal(old.size,254);
const records=[], tables=[], tests=[];
const num=s=>Number(s.replace(/[$,%\s]|pts?|pp/g,''));
const fieldNames=['market_value','weight_pct','unrealized_gain'];
const norm=s=>s.trim().toLowerCase().replace(/ /g,'_');
for (const [id,item] of Object.entries(cases)){
  const ev=new Map(), reviews=[];
  for(const payload of item.evidence){
    extractEvidence(payload,ev);
    let x;
    try { x=JSON.parse(payload); } catch {continue;}
    if(x?.result_id?.startsWith('computed_review_') && x.allocation && x.holdings) reviews.push(x);
  }
  const raw=verifyFinancialClaims(item.answer,ev,item.question);
  const pending=new Map(item.targets.map(t=>[t.target,t]));
  const paired=new Map();
  // Fix the eligible layouts in advance. Every original table figure, including
  // figures that already verified, remains in the paired denominator.
  if (/^\| Asset Class \| Actual \| Target \| Drift \|/mi.test(item.answer)) {
    assert.equal(reviews.length,1);
    const r=reviews[0];
    assert.ok(item.answer.includes('['+r.result_id+']'));
    const generated=renderReviewTables(r,r.household_id);
    tables.push({id,text:generated.text});
    const byField=new Map(generated.claims.map(x=>[x.field,x]));
    assert.equal(byField.size,generated.claims.length);
    let offset=0, mode='', mapped=0;
    const seen=new Set();
    for(const line of item.answer.split('\n')){
      const start=offset;
      offset+=line.length+1;
      if(!line.startsWith('|')) {mode='';continue;}
      if(line.startsWith('| Asset Class | Actual |')) {mode='allocation';continue;}
      if(line.startsWith('| Symbol |') && line.includes('Market Value | Weight | Unrealized Gain')) {mode='holdings';continue;}
      if(!mode || /^\|[-: ]+\|/.test(line)) continue;
      const row=line.split('|')[1].trim();
      const a=norm(row);
      const j=r.holdings.findIndex(h=>h.symbol===row);
      const paths=mode==='allocation'?['allocation.actual.'+a+'_pct','allocation.actual.'+a+'_value',
        'allocation.target.'+a+'_pct','allocation.drift_pct.'+a]:fieldNames.map(k=>'holdings.'+j+'.'+k);
      const targets=item.targets.filter(t=>t.utf16_start>=start && t.utf16_end<=start+line.length);
      assert.equal(targets.length,paths.length,line);
      for(const [index,field] of paths.entries()){
        const c=byField.get(field), t=targets[index];
        assert.ok(c && !seen.has(field),field);
        assert.equal(num(t.span),c.value,t.span+' '+field);
        assert.equal(c.sourceIds[0],r.result_id);
        seen.add(field);
        mapped++;
        paired.set(t.target,{mode,field,revised:c.status,unitChanged:t.span.endsWith('%') && c.kind==='percentage_point'});
      }
    }
    assert.equal(mapped,generated.claims.length,'Omitted or extra slots in '+id);
    // Change each figure individually without changing the source.
    for(const c of generated.claims){
      const line=c.sentence;
      const start=generated.text.indexOf(line);
      assert.ok(start>=0);
      const pos=start+line.indexOf(c.figure);
      assert.ok(pos>=start && line.indexOf(c.figure)===line.lastIndexOf(c.figure));
      const replacement=c.figure.replace(/\d[\d,.]*/,m=>String(Number(m.replaceAll(',',''))+17.17));
      const mutated=generated.text.slice(0,pos)+replacement+generated.text.slice(pos+c.figure.length);
      const checks=verifyFinancialClaims(mutated,ev);
      const corresponding=checks[generated.claims.indexOf(c)];
      assert.equal(checks.length,generated.claims.length);
      assert.equal(corresponding.figure,replacement);
      tests.push({id,field:c.field,rejected:corresponding.status!=='verified'});
    }
  }
  for(const c of raw){
    const t=[...pending.values()].find(t=>{
      const pos=item.answer.lastIndexOf(c.sentence,t.utf16_start);
      return t.span===c.figure && pos>=0 && t.utf16_end<=pos+c.sentence.length;
    });
    assert.ok(t,c.figure);
    assert.equal(item.answer.slice(t.utf16_start,t.utf16_end),t.span);
    pending.delete(t.target);
    const before=old.get(t.target);
    assert.equal(c.status,before.raw,'Unexpected change on original text '+t.target);
    const variant=paired.get(t.target);
    records.push({case:id,target:t.target,start:t.utf16_start,end:t.utf16_end,figure:t.span,original:c.status,
      reason:before.reason,layout:c.sentence.startsWith('|')?'table':'prose',...variant});
  }
  assert.equal(pending.size,0);
}
const labels=JSON.parse(pin(grading,'a5c03d1263e71e5425e566a089413bae76e8d6572328b690ee606cc2e811f276'));
assert.equal(labels.length,254);
assert.equal(records.length,254);
assert.equal(new Set(records.map(x=>x.target)).size,254);
for(const r of records) {
  const l=labels.find(l=>l.case===r.case && l.target===r.target);
  assert.equal(l.result,r.original);
  r.working=l.working;
}
const misses=records.filter(r=>r.working==='supported' && r.original!=='verified');
assert.equal(misses.length,90);
const count=(rows,fn)=>rows.filter(fn).length;
const rows=records.filter(x=>x.mode);
const accepted=x=>x.original==='verified';
const summary={scope:'Development replay with AI working labels. Separate deterministic table reconstruction, no generated model answers.',
  unchanged:records.length,misses:misses.length,reasons:Object.fromEntries([...new Set(misses.map(x=>x.reason))].map(k=>[k,count(misses,x=>x.reason===k)])),
  tables:tables.length,tableSlots:rows.length,originalVerified:count(rows,accepted),
  renderedVerified:count(rows,x=>x.revised==='verified'),unitCorrections:count(rows,x=>x.unitChanged),
  mutations:tests.length,mutationAccepts:count(tests,x=>!x.rejected),remainingOutside:count(misses,x=>!x.mode),
  byAnswer:tables.map(({id})=>({id,slots:count(rows,x=>x.case===id),original:count(rows,x=>x.case===id && accepted(x)),
    rendered:count(rows,x=>x.case===id && x.revised==='verified')}))};
assert.ok(rows.length>0 && rows.every(x=>x.working==='supported'));
assert.equal(summary.mutationAccepts,0);
mkdirSync(out,{recursive:true});
for(const [name,data] of Object.entries({summary,records,tests,tables}))
  writeFileSync(join(out,name+'.json'),JSON.stringify(data,null,2)+'\n');
console.log(summary);
