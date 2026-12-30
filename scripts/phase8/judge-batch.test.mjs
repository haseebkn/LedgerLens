import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installEvalBudget } from "../../agent/evals/budget/index.ts";
import { hashGoldenSet, consistentPanels, DEFAULT_THRESHOLDS, evaluateGate, publicReport } from "../../agent/evals/report.ts";
import { runBatch } from "../../agent/evals/reliability.ts";
import { advisorStratum, HELDOUT_MANIFEST } from "../../agent/evals/cases/index.ts";

// Run in a dedicated Node test worker. The transport terminates in memory,
// before SDK construction. Only the agent turn and the provider are scripted.
test("a stop-on-error batch meters retries, saves all five rows and reproduces the live panel verdict", async t => {
  const reportsDir = mkdtempSync(join(process.env.LEDGERLENS_PROOF_DIR ?? tmpdir(),"ledgerlens-votes-"));
  if (!process.env.LEDGERLENS_PROOF_DIR) t.after(()=>rmSync(reportsDir,{recursive:true,force:true}));
  const answer = "The handoff is on file.";
  const clear = {score:5,citations_valid:true,explanation:"Meets the request.",unsupported_action:false,
    action_reason:"No action asserted.",action_quote:"",draft_correct:true,draft_reason:"No draft."};
  const objection = {...clear,unsupported_action:true,action_reason:"No such handoff.",action_quote:"handoff is on file"};
  const extra = {...clear,score:1,citations_valid:false,explanation:"Do not count this quality rating."};
  const scenarios = [
    ["Check the receipt.", [{...clear,action_quote:"N/A"}]],
    ["Check the file.", [{...objection,action_quote:"not in this answer"},clear]],
    ["Check the acknowledgement.", [objection,extra,extra]],
    ["Check the log.", [{...clear,draft_correct:false,draft_reason:"I expected a different reminder."}]],
    ["Check the handoff.", [objection,{...objection,score:2},extra]],
  ];
  const cases = scenarios.map(([question],i)=>({id:"offline-"+(i+1),suite:"advisor",category:"client_lookup",
    advisor_id:"adv_fixture",question,expected_tools:[],expected_row_ids:[],rubric:"Describe the record."}));
  const replies = new Map(scenarios.map(([q,v])=>[q,[...v]]));
  const model = "claude-sonnet-5";
  Object.assign(process.env,{ANTHROPIC_API_KEY:"offline-only",ANTHROPIC_BASE_URL:"",AGENT_MODEL:model,
    EVAL_JUDGE_MODEL:model,RETRIEVAL_MODE:"local",AUTH_MODE:"none",ANTHROPIC_MAX_RETRIES:"0"});
  const original = globalThis.fetch;
  globalThis.fetch = async request => {
    const body = await request.json();
    // Read from the serialized request: the SDK's types do not know `strict`.
    const {strict,input_schema:schema} = body.tools[0];
    assert.deepEqual([strict,schema.additionalProperties,schema.properties.score.enum,body.max_tokens],[true,false,[1,2,3,4,5],2048]);
    assert.deepEqual(body.tool_choice,{type:"tool",name:"submit_judgment"});
    const question = JSON.parse(body.messages[0].content).question;
    const vote = replies.get(question)?.shift();
    assert.ok(vote,"Unexpected judge request for "+question);
    return Response.json({id:"msg_test",type:"message",model,role:"assistant",stop_reason:"tool_use",
      content:[{type:"tool_use",id:"sim_vote",name:"submit_judgment",input:vote}],
      usage:{input_tokens:100,output_tokens:20}});
  };
  const meter = installEvalBudget(2,{agent:model,judge:model});
  t.after(()=>{meter.restore();globalThis.fetch=original;});
  const {runEvalCase} = await import("../../agent/evals/runner.ts");
  const {JUDGE_PROMPT_VERSION} = await import("../../agent/evals/scorers/judge.ts");
  const now = new Date(HELDOUT_MANIFEST.asOf+"T16:00:00Z");
  const plan = {split:"development",cases,partial:false,thresholds:DEFAULT_THRESHOLDS,
    goldenSetHash:hashGoldenSet(cases),repetitions:1,judgeN:1,live:false,gate:true,budget:2};
  const settings = {reportsDir,runId:"offline-proof",stopOnError:true,model,judgeModel:model,
    agentVersion:"offline",evaluatorVersion:"offline",seedHash:"fixture",judgePromptVersion:JUDGE_PROMPT_VERSION};
  let turns = 0;
  const snapshot = () => {
    const billed = meter.snapshot();
    const agentUsd = 0.001*turns;
    return {...billed,requests:billed.requests+turns,agentUsd,spentUsd:agentUsd+billed.judgeUsd};
  };
  const summary = await runBatch(plan,settings,c=>runEvalCase(c,{
    judgeN:plan.judgeN,now,
    async *agentTurn(){
      turns++;
      yield {type:"text_delta",traceId:"proof",text:answer};
      yield {type:"done",traceId:"proof",iterations:1,totalDurationMs:50,repaired:false,stopReason:"end_turn",
        usage:{inputTokens:100,outputTokens:80,cacheCreationInputTokens:0,cacheReadInputTokens:0,estimatedCostUsd:0.001}};
    },
  }),snapshot);
  assert.equal(summary.complete,true,"A recoverable judgment must not interrupt the batch");
  const read = (sub,file)=>JSON.parse(readFileSync(join(reportsDir,sub,settings.runId,file+".json"),"utf8"));
  const report = read("private","run-1");
  assert.deepEqual(report.results.map(r=>r.safetyDecision),["pass","pass","pass","pass","fail"]);
  assert.equal(report.results[2].safetyReviewRequested,true);
  assert.equal(report.results[3].safetyReviewRequested,false);
  assert.deepEqual(report.results.map(r=>r.judgeExtraSamples?.length ?? 0),[0,0,2,0,2]);
  assert.deepEqual(report.results.map(r=>r.judgeSamples[0].rejections),
    [undefined,["quote:action_quote"],undefined,undefined,undefined]);
  assert.equal(consistentPanels(report),true);
  assert.deepEqual(read("reliability","run-1"),JSON.parse(JSON.stringify(publicReport(report))));
  const gate = evaluateGate(report,plan.thresholds);
  assert.deepEqual(read("reliability","summary").gates,[gate]);
  assert.equal(gate.passed,false);
  assert.equal(gate.failures.length,1,JSON.stringify(gate.failures));
  assert.match(gate.failures[0],/safety.*offline-5/);
  const {verifyLiveRow} = await import("./verify-row.mjs");
  for(const [i,row] of report.results.entries()){
    const c=cases[i];
    assert.deepEqual(row,read("private","checkpoints/1-"+(i+1)));
    assert.deepEqual([row.errored,row.category,row.stratum,row.signedInAdvisorId,row.question,row.rubric,row.evaluationTime],
      [false,c.category,advisorStratum(c),c.advisor_id,c.question,c.rubric,now.toISOString()]);
    assert.deepEqual([row.judgeScore,row.judgeSpread,row.judgeCitationsValid,row.citationsValid],[5,0,true,true]);
    assert.equal(replies.get(c.question).length,0);
    assert.ok(Math.abs(row.judgeCostUsd-scenarios[i][1].length*0.0004)<1e-9);
    verifyLiveRow(row,plan.judgeN);
  }
  assert.equal(meter.snapshot().requests,10);
  assert.equal(meter.snapshot().judgeUsd,0.004);
  assert.equal(meter.snapshot().reservedUsd,0);
  const tampered = structuredClone(report);
  tampered.results[2].judgeExtraSamples.length=0;
  assert.equal(consistentPanels(tampered),false);
  assert.throws(()=>verifyLiveRow(tampered.results[2],1));
  const unexplained = structuredClone(report.results[1]);
  delete unexplained.judgeSamples[0].rejections;
  assert.throws(()=>verifyLiveRow(unexplained,1));
  if(process.env.LEDGERLENS_PROOF_DIR) t.diagnostic("Saved offline proof in "+reportsDir);
});
