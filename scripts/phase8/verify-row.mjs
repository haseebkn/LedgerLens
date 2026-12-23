import assert from "node:assert/strict";
import { consistentPanels, SCORER_VERSION } from "../../agent/evals/report.ts";
import { savedPanelStatus } from "../../agent/evals/scorers/judge-safety.ts";

// Also exercised offline with recorded structured replies. No provider or
// batch credentials are needed to verify a private row.
export function verifyLiveRow(row, n) {
  assert.equal(row.errored,false);
  assert.equal(row.judgeSamples.length,n);
  assert.equal(savedPanelStatus(row,n),"reviewed");
  assert.ok(consistentPanels({metadata:{scorerVersion:SCORER_VERSION, judgeN:n},results:[row]}));
}
