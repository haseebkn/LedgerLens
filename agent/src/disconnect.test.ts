import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { createApp } from "./index.js";
import { env } from "./config.js";
import { closeWarehouse, queryRows } from "./lib/duckdb.js";
import { UsageLimiter } from "./lib/usage-limits.js";

const { modelFetch } = vi.hoisted(() => ({ modelFetch: vi.fn<typeof fetch>() }));
vi.mock("./lib/model-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/model-client.js")>();
  return { ...actual, modelClient: actual.modelClient.withOptions({ fetch: modelFetch, maxRetries: 0 }) };
});

const originalPath = env.DUCKDB_PATH;
afterEach(async () => {
  await closeWarehouse();
  env.DUCKDB_PATH = originalPath;
  vi.restoreAllMocks();
  modelFetch.mockReset();
});

async function startChat() {
  const lifecycle = { accepting: true, shutdown: new AbortController(), activeTurns: new Set<Promise<void>>() };
  const app = createApp({ lifecycle, authMode: "none",
    limiter: new UsageLimiter({ turnsPerHour: 10, userTokensPerDay: 100_000, globalTokensPerDay: 100_000 }),
  });
  const response = await app.request("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Run the test query" }) });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const drain = async () => { while (!(await reader.read()).done) { /* consume SSE as a browser does */ } };
  return { reader, finished: Promise.all([drain(), ...lifecycle.activeTurns]) };
}

it("disconnecting the SSE reader aborts an active SDK request", async () => {
  let transportSignal: AbortSignal | undefined;
  modelFetch.mockImplementationOnce(async (_url, init) => {
    transportSignal = init!.signal!;
    return new Promise<Response>((_resolve, reject) => {
      transportSignal!.addEventListener("abort", () => reject(transportSignal!.reason), { once: true });
    });
  });
  const { reader, finished } = await startChat();
  try {
    await vi.waitFor(() => expect(transportSignal?.aborted).toBe(false));
    await reader.cancel();
    await vi.waitFor(() => expect(transportSignal?.aborted).toBe(true));
    await finished;
    expect(modelFetch).toHaveBeenCalledTimes(1);
  } finally {
    await reader.cancel();
  }
});

it("disconnecting during query_warehouse interrupts the running DuckDB query", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ledgerlens-disconnect-"));
  env.DUCKDB_PATH = join(dir, "test.db");
  const instance = await DuckDBInstance.create(env.DUCKDB_PATH);
  const writer = await instance.connect();
  await writer.run("CREATE SCHEMA main_analytics; CREATE VIEW main_analytics.fct_context_rows AS SELECT i FROM range(2000000000) t(i)");
  writer.closeSync();
  instance.closeSync();

  const sql = "SELECT sum(hash(i)) AS total FROM main_analytics.fct_context_rows";
  const frames = [
    { type: "message_start", message: { id: "msg_cancel", type: "message", role: "assistant", model: env.AGENT_MODEL, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "query1", name: "query_warehouse", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ sql }) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  modelFetch.mockResolvedValueOnce(new Response(frames.map(f => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } }));

  let running: DuckDBConnection | undefined;
  let queryFailure: unknown;
  const run = DuckDBConnection.prototype.runAndReadAll;
  vi.spyOn(DuckDBConnection.prototype, "runAndReadAll").mockImplementation(async function (this: DuckDBConnection, statement, ...args) {
    if (!statement.includes("sum(hash(i))")) return run.call(this, statement, ...args);
    const query = run.call(this, statement, ...args);
    running = this;
    try { return await query; }
    catch (error) { queryFailure = error; throw error; }
    finally { running = undefined; }
  });
  const { reader, finished } = await startChat();
  try {
    // The real driver has submitted the query and its promise is still pending.
    await vi.waitFor(() => expect(running).toBeDefined(), { timeout: 4500 });
    await reader.cancel();
    await vi.waitFor(() => expect(String(queryFailure)).toMatch(/interrupt/i), { timeout: 1800 });
    await finished;
    expect(modelFetch).toHaveBeenCalledTimes(1);
    expect(await queryRows("SELECT 1 AS ok")).toEqual([{ ok: 1 }]);
  } finally {
    running?.interrupt();
    await reader.cancel();
    await finished;
    await closeWarehouse();
    await rm(dir, { recursive: true, force: true });
  }
}, 12_000);
