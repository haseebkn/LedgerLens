// Run against the local fake-model stack started with docker-compose.ci.yml.
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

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

export function summarize(samples) {
  const successes = samples.filter((sample) => !Object.hasOwn(sample, "error"));
  const failures = samples.filter((sample) => Object.hasOwn(sample, "error"));
  function latency(key) {
    const sorted = successes.map((sample) => sample[key]).sort((a, b) => a - b);
    if (!sorted.length) return { median: null, p95: null };
    const middle = Math.floor(sorted.length / 2);
    return {
      median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
      p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    };
  }
  return {
    attempts: samples.length,
    completed: successes.length,
    failures: failures.length,
    errorRate: failures.length / samples.length,
    firstTokenMs: latency("firstTokenMs"),
    totalMs: latency("totalMs"),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const responses = await Promise.allSettled(Array.from({ length: concurrency }, turn));
  const samples = responses.map((response) => response.status === "fulfilled"
    ? response.value
    : { error: String(response.reason?.message ?? response.reason) });
  const summary = summarize(samples);
  console.log(JSON.stringify({ ...summary, samples }));
  if (summary.failures) process.exitCode = 1;
}
