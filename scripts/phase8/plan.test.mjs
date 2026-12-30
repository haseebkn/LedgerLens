import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimApproval, digest, freeze, save, schedule, serialize } from "./plan.mjs";

const fixture = { seedHash:"synthetic", rowOwners:new Map() };

test("pilot matches the registered cases and does not exercise document exposure", () => {
  const lock = freeze("pilot","2",fixture,randomUUID());
  assert.equal(lock.caseHash,"56f356b5e62896f25be01fe20faa446cbe9ce1c98bd335313ce112a54b6b8d66");
  assert.deepEqual([lock.ids.length, new Set(lock.strata).size,lock.turns,lock.judgeCalls,lock.documentCases],[16,9,17,16,0]);
  assert.equal(lock.model,lock.judgeModel);
  assert.equal(lock.asOf,"2026-11-30T16:00:00Z");
  assert.equal(lock.gate,true);
  assert.equal(lock.stopOnError,true);
  assert.equal(schedule("pilot","2").live,false);
});

test("keep development, pilot, baseline and held-out schedules separate", () => {
  const [dev,pilot,base,held] = ["development","pilot","baseline","heldout"].map(
    stage => freeze(stage,"2",fixture,randomUUID()));
  assert.deepEqual([dev.ids.length,pilot.ids.length,base.ids.length,held.ids.length],[95,16,32,25]);
  assert.deepEqual([dev.repetitions,pilot.repetitions,base.repetitions,held.repetitions],[3,1,1,3]);
  assert.ok([...pilot.ids,...base.ids].every(id=>dev.ids.includes(id)));
  assert.equal(held.ids.some(id=>dev.ids.includes(id)),false);
  assert.equal(new Set([...dev.ids,...held.ids]).size,120);
});

test("invalid budgets and ambiguous study names fail before any request", () => {
  for (const usd of [undefined,"","0","-1","0.001","Infinity","1e9","9999999999999999"])
    assert.throws(()=>schedule("pilot",usd,true));
  assert.throws(()=>schedule("all","2",true));
});

function mockAccess(t, respond) {
  const original = process.env;
  process.env = {...original, ANTHROPIC_API_KEY:"test-key", ANTHROPIC_BASE_URL:""};
  t.after(() => { process.env = original; });
  return t.mock.method(globalThis, "fetch", respond);
}

test("approve one exact schedule once and reject budget, data, scope and byte changes", async t => {
  const request = mockAccess(t, async () => Response.json({input_tokens:8}));
  const root = mkdtempSync(join(tmpdir(),"ledgerlens-p8-test-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const lock = freeze("pilot","2",fixture,randomUUID());
  const id = digest(serialize(lock));
  const file = join(root,id+".json");
  save(file,lock);
  for (const alt of [["pilot","3",fixture],["development","2",fixture],["pilot","2",{ ...fixture,seedHash:"other" }]])
    await assert.rejects(claimApproval(root,id,...alt), /changed/);
  assert.equal(request.mock.callCount(),0);
  assert.deepEqual(await claimApproval(root,id,"pilot","2",fixture),lock);
  await assert.rejects(claimApproval(root,id,"pilot","2",fixture),{code:"EEXIST"});
  appendFileSync(file," ");
  await assert.rejects(claimApproval(root,id,"pilot","2",fixture),/binding changed/);
  assert.equal(request.mock.callCount(),1);
});

test("binds the per-conversation limit to the approved run", async t => {
  const request = mockAccess(t, async () => Response.json({input_tokens:8}));
  const root = mkdtempSync(join(tmpdir(),"ledgerlens-p8-case-limit-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const lock = freeze("pilot","2",fixture,randomUUID(),"0.067");
  const sha = digest(serialize(lock));
  save(join(root,sha+".json"),lock);
  assert.equal(lock.thresholds.maxCaseUsd,0.067);
  await assert.rejects(claimApproval(root,sha,"pilot","2",fixture), /changed/);
  await assert.rejects(claimApproval(root,sha,"pilot","2",fixture,"0.068"), /changed/);
  assert.equal(request.mock.callCount(),0);
  assert.deepEqual(await claimApproval(root,sha,"pilot","2",fixture,"0.067"),lock);
});

test("an empty balance leaves a verified plan unstarted until the free check succeeds", async t => {
  const root = mkdtempSync(join(tmpdir(),"ledgerlens-p8-test-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const lock = freeze("baseline","1.50",fixture,randomUUID());
  const id = digest(serialize(lock));
  save(join(root,id+".json"),lock);
  const start = () => claimApproval(root,id,"baseline","1.50",fixture);
  const request = mockAccess(t, async () => Response.json({input_tokens:8}));
  request.mock.mockImplementationOnce(async () => Response.json({
    type:"error", error:{type:"invalid_request_error",message:"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}
  },{status:400}));
  await assert.rejects(start(), /HTTP 400.*insufficient API credits/);
  assert.equal(existsSync(join(root,id+".started.json")),false);
  const [url,init] = request.mock.calls[0].arguments;
  assert.equal(url,"https://api.anthropic.com/v1/messages/count_tokens");
  assert.equal(init.redirect,"error");
  assert.equal(init.headers["x-api-key"],"test-key");
  assert.deepEqual(JSON.parse(init.body),{model:lock.model,messages:[{role:"user",content:"ping"}]});
  const results = await Promise.allSettled([start(), start()]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(results.find(r=>r.status==="rejected").reason.code,"EEXIST");
  assert.equal(request.mock.callCount(),3);
});

test("a failed token check cannot expose provider text or start a changed plan", async t => {
  const root = mkdtempSync(join(tmpdir(),"ledgerlens-p8-test-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const lock = freeze("pilot","2",fixture,randomUUID());
  const id = digest(serialize(lock));
  const file = join(root,id+".json");
  save(file,lock);
  const start = () => claimApproval(root,id,"pilot","2",fixture);
  const request = mockAccess(t, async () => { throw new Error("secret"); });
  await assert.rejects(start(), {message:"Provider check failed. Could not reach the token counting endpoint."});
  request.mock.mockImplementationOnce(async () => Response.json({error:"private payload"}));
  await assert.rejects(start(), {message:"Provider check failed. Invalid token count response."});
  request.mock.mockImplementationOnce(async () => {
    appendFileSync(file," ");
    return Response.json({input_tokens:8});
  });
  await assert.rejects(start(), /binding changed/);
  assert.equal(existsSync(join(root,id+".started.json")),false);
});
