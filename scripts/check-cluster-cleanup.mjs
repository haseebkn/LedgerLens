import assert from "node:assert/strict";
import { finishCluster } from "./finish-cluster.mjs";

// Scripted process failures only. No live server is terminated by this test.
for (const [label,started,initial,final,throws,expected] of [
  ["normal",true,true,false,false,["stop","remove"]],
  ["failed initialization",false,false,false,false,["remove"]],
  ["partial start",false,true,false,false,["stop","remove"]],
  ["stop error after exit",true,true,false,true,["stop","remove"]],
  ["stop timeout",true,true,true,true,["stop","retain"]],
  ["unexpected live PID",true,true,true,false,["stop","retain"]],
]) {
  let pid=initial;
  const events=[];
  const run=()=>finishCluster({started,hasPid:()=>pid,
    stop(){events.push("stop");pid=final;if(throws)throw Error("simulated failure");},
    remove(){events.push("remove");},retained(){events.push("retain");}});
  if(throws || final) assert.throws(run,throws?/simulated failure/:/shutdown unconfirmed/);
  else run();
  assert.deepEqual(events,expected,label);
}
console.log("Six disposable-cluster cleanup controls passed.");
