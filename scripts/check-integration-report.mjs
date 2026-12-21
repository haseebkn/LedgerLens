import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { verifyIntegration } from "./verify-integration.mjs";

const report=JSON.parse(readFileSync(process.argv[2],"utf8"));
const required=JSON.parse(readFileSync(new URL("./integration-required.json",import.meta.url),"utf8"));
verifyIntegration(report);
let rejected=0;
function reject(change) {
  const copy=structuredClone(report);
  change(copy);
  assert.throws(()=>verifyIntegration(copy));
  rejected++;
}
for(const change of [
  r=>{r.testResults.pop();},
  r=>{r.testResults[0].assertionResults[0].status="skipped";},
  r=>{r.testResults[0].assertionResults[0].failureMessages=["failure"];},
  r=>{r.testResults[0].assertionResults[0].title="unrelated";},
  r=>{r.testResults[0].status="failed";},
  r=>{r.testResults[0].name="other/path/test.ts";},
  r=>{r.numTodoTests++;},
  r=>{r.numPendingTests++;},
  r=>{r.numFailedTests++;},
  r=>{r.numPassedTests--;},
  r=>{r.numTotalTests--;},
  r=>{r.numPassedTestSuites--;},
  r=>{r.numFailedTestSuites++;},
  r=>{r.success=false;},
  r=>{delete r.numPendingTests;},
  r=>{r.testResults[0].assertionResults[1]=structuredClone(r.testResults[0].assertionResults[0]);},
]) reject(change);

// Remove each required test individually, keeping the totals consistent.
for (const [path,titles] of Object.entries(required)) for (const title of titles) {
  reject(r=>{
    const file=r.testResults.find(s=>("/"+s.name.replaceAll("\\","/")).endsWith("/"+path));
    const at=file.assertionResults.findIndex(t=>t.title===title);
    assert.ok(at>=0);
    file.assertionResults.splice(at,1);
    r.numTotalTests--;
    r.numPassedTests--;
  });
}
console.log("Valid integration report accepted and "+rejected+" corrupted reports rejected.");
