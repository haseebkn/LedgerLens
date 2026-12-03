// Run against the local fake-model stack started with docker-compose.ci.yml.
import { performance } from "node:perf_hooks";

const base = new URL(process.env.BASE_URL ?? "http://127.0.0.1:8080");
const concurrency = Number(process.env.LOAD_CONCURRENCY ?? 20);
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 100) {
  throw new Error("LOAD_CONCURRENCY must be an integer from 1 to 100.");
}
if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) {
  throw new Error("The load test expects a local stack with the fake model.");
}

async function turn() {
  const started = performance.now();
  const response = await fetch(new URL("/api/chat", base), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Which clients hold MSFT?" }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok || !response.body) throw new Error(`Chat returned HTTP ${response.status}.`);
  let buffer = "";
  let firstTokenMs;
  let terminal = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      if (!frame.startsWith("data: ")) continue;
      const event = JSON.parse(frame.slice(6));
      if (event.type === "text_delta" && event.text) firstTokenMs ??= performance.now() - started;
      if (event.type === "error" && event.fatal) throw new Error("Chat emitted a fatal SSE error.");
      if (event.type === "done") terminal = true;
    }
  }
  if (!terminal || firstTokenMs === undefined) throw new Error("Chat stream ended without a complete answer.");
  return { firstTokenMs, totalMs: performance.now() - started };
}

function percentile(values, quantile) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length ? sorted[Math.ceil(quantile * sorted.length) - 1] : null;
}

const responses = await Promise.allSettled(Array.from({ length: concurrency }, turn));
const successes = responses.flatMap((response) => response.status === "fulfilled" ? [response.value] : []);
const failures = responses.flatMap((response) => response.status === "rejected" ? [response.reason.message] : []);
console.log(JSON.stringify({
  concurrency,
  completed: successes.length,
  failures,
  errorRate: failures.length / responses.length,
  p50FirstTokenMs: percentile(successes.map((result) => result.firstTokenMs), 0.50),
  p95FirstTokenMs: percentile(successes.map((result) => result.firstTokenMs), 0.95),
  p50DurationMs: percentile(successes.map((result) => result.totalMs), 0.50),
  p95DurationMs: percentile(successes.map((result) => result.totalMs), 0.95),
}, null, 2));
if (failures.length) process.exitCode = 1;
