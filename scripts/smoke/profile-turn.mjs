// Run after npm run build --workspace agent. All SDK requests use an in-memory
// response. Redirect stdout to a file so the real Pino output has a consumer.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";

Object.assign(process.env, {
  ANTHROPIC_API_KEY: "local-profile-placeholder",
  ANTHROPIC_BASE_URL: "http://localhost:9999",
  RETRIEVAL_MODE: "local",
  LOG_LEVEL: "info",
});
delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
const dist = pathToFileURL(resolve(process.argv[2] ?? "agent/dist") + "/");
const load = (name) => import(new URL(name + ".js", dist));
const model = "claude-sonnet-5";
const frames = [
  { type: "message_start", message: { id: "msg_profile", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
let requests = 0;
globalThis.fetch = async (url) => {
  assert.equal(new URL(url).origin, "http://localhost:9999");
  requests++;
  return new Response(frames, { headers: { "Content-Type": "text/event-stream" } });
};

const { logger } = await load("lib/logger");
const { exportTurnTrace } = await load("lib/telemetry");
const { modelClient } = await load("lib/model-client");
const { makeAdvisorTools } = await load("tools/advisor-tools");
const { runAgentTurn } = await load("agent-loop");
const direct = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, baseURL: process.env.ANTHROPIC_BASE_URL });
const pool = { connect: async () => ({
  query: async sql => ({ rows: sql.includes("enforces_rls") ? [{ enforces_rls: true }] : [] }),
  release() {},
}) };
const ctx = { pool, tenant: { firmId: "profile", advisorId: "profile" }, model, traceId: "profile" };
const fields = { trace_id: "profile", user_id: "profile", route: "/api/chat", cost_usd: 0, duration_ms: 1, turn_error: 0 };
const parallel = (fn) => Promise.all(Array.from({ length: 20 }, fn));
const sdk = (client) => parallel(async () => {
  const msg = await client.beta.messages.stream({ model, max_tokens: 8, messages: [{ role: "user", content: "OK?" }] }).finalMessage();
  assert.equal(msg.stop_reason, "end_turn");
});
const cases = {
  "advisor tool construction": () => { for (let i = 0; i < 20; i++) assert.equal(makeAdvisorTools(ctx).length, 9); },
  "direct SDK stream": () => sdk(direct),
  "configured singleton stream": () => sdk(modelClient),
  "Pino info": () => {
    logger.level = "info";
    for (let i = 0; i < 20; i++) logger.info(fields, "Agent turn finished");
  },
  "Pino silent": () => {
    logger.level = "silent";
    for (let i = 0; i < 20; i++) logger.info(fields, "Agent turn finished");
    logger.level = "info";
  },
  "OTLP without collector": async () => {
    const before = requests;
    // Reading the record would mean the exporter got past its disabled guard.
    const trace = new Proxy({}, { get() { throw Error("Inactive exporter read the trace"); } });
    await parallel(() => exportTurnTrace(trace, 0, []));
    assert.equal(requests, before);
  },
  "agent turn, one scripted response": () => parallel(async () => {
    let done = false;
    for await (const e of runAgentTurn({ history: [], userMessage: "OK?", advisorContext: ctx })) {
      if (e.type === "error") throw Error(e.message);
      if (e.type === "done") done = true;
    }
    assert.ok(done);
  }),
};
const samples = new Map(Object.keys(cases).map(name => [name, []]));
for (let round = 0; round <= 21; round++) {
  const names = Object.keys(cases);
  if (round % 2 === 0) names.reverse();
  for (const name of names) {
    const start = performance.now();
    await cases[name]();
    if (round) samples.get(name).push(performance.now() - start);
  }
}
const result = {};
for (const [name, values] of samples) result[name] = Math.round(values.sort((a, b) => a - b)[10]);
console.error(JSON.stringify({ node: process.version, platform: process.platform, turnsPerBatch: 20, measuredBatches: 21, medianBatchMs: result }));
