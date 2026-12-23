import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, appendFileSync } from "node:fs";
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

test("approve one exact schedule once and reject budget, data, scope and byte changes", t => {
  const root = mkdtempSync(join(tmpdir(),"ledgerlens-p8-test-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const lock = freeze("pilot","2",fixture,randomUUID());
  const id = digest(serialize(lock));
  const file = join(root,id+".json");
  save(file,lock);
  for (const alt of [["pilot","3",fixture],["development","2",fixture],["pilot","2",{ ...fixture,seedHash:"other" }]])
    assert.throws(()=>claimApproval(root,id,...alt), /changed/);
  assert.deepEqual(claimApproval(root,id,"pilot","2",fixture),lock);
  assert.throws(()=>claimApproval(root,id,"pilot","2",fixture),{code:"EEXIST"});
  appendFileSync(file," ");
  assert.throws(()=>claimApproval(root,id,"pilot","2",fixture),/binding changed/);
});
