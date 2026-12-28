import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// A green Vitest exit alone does not establish which tests ran. Keep the
// required cases under review in source control, separate from the run.
const required = JSON.parse(readFileSync(new URL("./integration-required.json",import.meta.url),"utf8"));
export function verifyIntegration(results) {
  const suites = results.testResults;
  const tests = suites.flatMap(s=>s.assertionResults);
  if (results.success !== true || results.numPassedTests !== tests.length ||
      results.numTotalTests !== tests.length || results.numFailedTests !== 0 ||
      results.numPendingTests !== 0 || results.numTodoTests !== 0 ||
      results.numFailedTestSuites !== 0 || results.numPendingTestSuites !== 0 ||
      !Number.isInteger(results.numTotalTestSuites) || results.numTotalTestSuites < suites.length ||
      results.numPassedTestSuites !== results.numTotalTestSuites ||
      new Set(tests.map(t=>t.fullName)).size !== tests.length)
    throw new Error("Invalid integration totals");
  const counts = {};
  for (const file of suites) {
    if (file.status !== "passed" || !file.assertionResults.length) throw new Error("Unsuccessful integration file");
    for (const t of file.assertionResults) {
      if (t.status !== "passed" || !t.title?.trim() || t.failureMessages?.length !== 0 ||
          t.fullName !== [...t.ancestorTitles,t.title].join(" "))
        throw new Error("Incomplete or inconsistent test " + t.title);
    }
  }
  for (const [path,titles] of Object.entries(required)) {
    const matching = suites.filter(f=>("/"+f.name.replaceAll("\\","/")).endsWith("/"+path));
    if (matching.length !== 1 || !titles.length) throw new Error("Missing or duplicate integration suite " + path);
    const cases = matching[0].assertionResults;
    for (const title of titles) {
      if (cases.filter(t=>t.title===title).length !== 1) throw new Error("Missing or duplicate required test " + title);
    }
    counts[path] = cases.length;
  }
  const rls = suites.find(f=>f.name.endsWith("rls.integration.test.ts")).assertionResults;
  const check = prefix => {
    const matches = rls.filter(t=>t.title.startsWith(prefix));
    if (matches.length!==1) throw new Error("Expected one validation for "+prefix);
    return matches[0].title;
  };
  const financialChecks = ["D3","D4","D5","D6","D7","D8","D9"].map(id=>({id,title:check(id+" "),status:"passed"}));
  const ownershipChecks = ["binds activity evidence","rejects inconsistent ownership",
    "keeps application reads","completes restricted-login writes"].map(check);
  return {passed:tests.length,rlsSuite:rls.length,counts,ownershipChecks,financialChecks};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const summary=verifyIntegration(JSON.parse(readFileSync(process.argv[2],"utf8")));
  if(process.argv[3]) writeFileSync(process.argv[3],JSON.stringify(summary,null,2));
  console.log(summary);
}
