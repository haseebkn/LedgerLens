// Private offline experiment. Run from the candidate root with node --import tsx.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";


if (!process.argv[2]) throw Error("Supply the trusted frozen LedgerLens root");
const root = resolve(process.argv[2]);
const validation = join(root, "agent/evals/reports/private/v5-validation");
const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const read = path => JSON.parse(readFileSync(join(validation, path), "utf8"));
const source = "agent/src/lib/grounding.ts";
const manifest = read("final-source.json");
assert.equal(digest(join(root, source)), manifest[source]);
const pins = {
  "book.json": "5d393188a238b74070fa74bd583589412797d82a53b8c5fb3b7f88fae95f5726",
  "independent-grading/cases.json": "c4f5541cc7c0b3f62ce3ae6f87d107d375dbc51a4437890bcba49772180aba23"
};
for (const [file, pin] of Object.entries(pins)) assert.equal(digest(join(validation, file)), pin, file);
const normalized = file => createHash("sha256").update(readFileSync(file,"utf8").replace(/\r\n?/g,"\n")).digest("hex");
const candidateRoot = resolve(import.meta.dirname, "..");
const sourcePins = JSON.parse(readFileSync(new URL("./activity-sources.json",import.meta.url), "utf8"));
function validateSources(directory, hashes) {
  for (const [path, hash] of Object.entries(hashes)) {
    const file = join(directory, path);
    assert.equal(normalized(file), hash, "Unreviewed source change in " + path);
    for (const match of readFileSync(file,"utf8").matchAll(/from\s+["'](\.[^"']+)["']/g)) {
      const dep = join(path,"..",match[1]).replaceAll("\\","/").replace(/\.js$/, ".ts");
      assert.ok(Object.hasOwn(hashes,dep), "Missing dependency " + dep);
    }
  }
}
validateSources(root,sourcePins.baseline);
validateSources(candidateRoot,sourcePins.candidate);
for (const file of ["citations","portfolio-arithmetic"]) {
  const bad = {...sourcePins.candidate,["agent/src/lib/"+file+".ts"]:"invalid"};
  assert.throws(()=>validateSources(candidateRoot,bad), /Unreviewed source change/);
}
const baseline = await import(pathToFileURL(join(root, source)).href);
const candidate = await import(pathToFileURL(join(candidateRoot, source)).href);
const cases = Object.values(read("independent-grading/cases.json"));
const book = read("book.json");
const accounts = new Map(book.accounts.map(row => [row.account_id, row]));
const transactions = new Map(book.transactions.map(row => [row.transaction_id, row]));
const targets = new Set();
const result = {
  sourcePins, grading: "Archived targets have span identifiers only. No independent grades or accuracy estimates.",
  changes: [],
  inputs: { baseline: manifest[source], candidate: digest(new URL("../" + source, import.meta.url)),
    book: digest(join(validation,"book.json")), cases: digest(join(validation,"independent-grading/cases.json")) },
  answers: cases.length, claims: 0, enriched: 0, transitions: {},
};
for (const item of cases) {
  const before = new Map(), raw = new Map(), enriched = new Map();
  for (const payload of item.evidence) {
    baseline.extractEvidence(payload, before);
    candidate.extractEvidence(payload, raw);
    let parsed;
    try { parsed = JSON.parse(payload); } catch { candidate.extractEvidence(payload, enriched); continue; }
    for (const txn of parsed.transactions ?? []) {
      const account = accounts.get(txn.account_id);
      const fixture = transactions.get(txn.transaction_id);
      assert.ok(account && fixture);
      assert.equal(account.household_id, parsed.household_id);
      for (const key of ["account_id", "household_id", "firm_id", "advisor_id"]) {
        assert.equal(fixture[key], account[key]);
      }
      assert.equal(Number(txn.amount), Number(fixture.amount));
      assert.equal(txn.txn_type, fixture.txn_type);
      txn.account_type = account.account_type;
      result.enriched++;
    }
    candidate.extractEvidence(JSON.stringify(parsed), enriched);
  }
  const verify = (module, data) => module.verifyFinancialClaims(item.answer, data, item.question);
  function align(rows) {
    const pending = new Map(item.targets.map(t => [t.target,t]));
    const matched = new Map();
    // Tokenizers can emit amounts before percentages within a sentence.
    // Resolve to the earliest unused matching span in that sentence.
    for (const row of rows) {
      const target = [...pending.values()].find(t => {
        if (t.span !== row.figure) return false;
        const position = item.answer.lastIndexOf(row.sentence,t.utf16_start);
        return position >= 0 && position + row.sentence.length >= t.utf16_end;
      });
      assert.ok(target, "Unmatched archived occurrence for " + row.figure);
      pending.delete(target.target);
      matched.set(target.target,row);
    }
    assert.equal(pending.size,0);
    return item.targets.map(t => matched.get(t.target));
  }
  const a = align(verify(baseline,before)), b = align(verify(candidate,raw)), c = align(verify(candidate,enriched));
  let end = 0;
  for (const [i, claim] of a.entries()) {
    const {target,span,utf16_start:start,utf16_end:stop} = item.targets[i];
    assert.ok(!targets.has(target) && start >= end && stop > start);
    assert.equal(item.answer.slice(start,stop),span);
    targets.add(target);
    end = stop;
    if (claim.status!==b[i].status || claim.status!==c[i].status)
      result.changes.push({target,start,stop,before:claim.status,raw:b[i].status,enriched:c[i].status});
    const key = [claim.status, b[i].status, c[i].status].join(" / ");
    result.transitions[key] = (result.transitions[key] ?? 0) + 1;
    result.claims++;
  }
}
// Hand-specified synthetic expectations test the harness and these examples only.
// They are deliberately kept separate from the ungraded archived answers.
function score(rows) {
  const totals = {TP:0, FP:0, TN:0, FN:0};
  for (const {expected,verified} of rows) {
    assert.equal(typeof expected,"boolean");
    assert.equal(typeof verified,"boolean");
    totals[verified ? expected ? "TP" : "FP" : expected ? "FN" : "TN"]++;
  }
  return {...totals,falseAcceptances:totals.FP,falseRejections:totals.FN};
}
assert.deepEqual(score([true,false].flatMap(expected=>[true,false].map(verified=>({expected,verified})))),
  {TP:1,FP:1,TN:1,FN:1,falseAcceptances:1,falseRejections:1});
const profile = {result_id:"computed_review_control", household_id:"hh_control",accounts:[
  {account_id:"acct_c1",account_type:"TFSA",market_value:250,as_of_date:"2026-12-04"},
  {account_id:"acct_c2",account_type:"RRSP",market_value:750,as_of_date:"2026-12-04"}]};
const activity = {result_id:"computed_activity_control", household_id:"hh_control",
  period:{start:"2026-10-01",end:"2026-11-01",end_inclusive:false}, totals:{contributions:7500},
  transactions:[{transaction_id:"txn_control",txn_date:"2026-10-05",txn_type:"contribution",amount:5000}]};
const controls = [
  [profile,"For her TFSA, the market value is $250",true],
  [profile,"For her TFSA, the market value is $750",false],
  [profile,"As of December 4, 2026, AUM was $1,000",true],
  [profile,"As of October 31, 2026, AUM was $1,000",false],
  [profile,"Portfolio balance is $1,000",true],
  [profile,"Portfolio balance is $750",false],
  [activity,"Total October contributions were $7,500",true],
  [activity,"Total October contributions were $5,000",false],
  [activity,"In her RRSP, contributions totaled $7,500",false],
  [activity,"Contributions were $5,000 on 2026-10-05",true,"txn_control"],
  [activity,"Contributions were $5,000 on 2026-10-31",false,"txn_control"]
];
function check(module,enrich) {
  return controls.map(([source,text,expected,id])=>{
    const data = structuredClone(source);
    if (enrich && data.transactions) data.transactions[0].account_type = "RRSP";
    const result = module.verifyFinancialClaims(text+" ["+(id ?? data.result_id)+"]",
      module.extractEvidence(JSON.stringify(data)));
    assert.equal(result.length,1,text);
    return {text,expected,verified:result[0].status==="verified"};
  });
}
const original=check(baseline,false), current=check(candidate,false), enriched=check(candidate,true);
function regressions(before, after) {
  return after.filter((item,i)=>!item.expected && item.verified && !before[i].verified).map(item=>item.text);
}
assert.deepEqual(regressions([{verified:false}],[{text:"negative",expected:false,verified:true}]),["negative"]);
result.syntheticControls={count:controls.length,baseline:score(original),raw:score(current),enriched:score(enriched),
  newFalseAcceptances:[...new Set([...regressions(original,current),...regressions(original,enriched)])],
  cases:controls.map(([,text,expected],i)=>({text,expected,baseline:original[i].verified,raw:current[i].verified,enriched:enriched[i].verified}))};
console.log(JSON.stringify(result,null,2));
if (result.syntheticControls.newFalseAcceptances.length) process.exitCode=1;
