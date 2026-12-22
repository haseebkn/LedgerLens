import { afterEach, describe, expect, it, vi } from "vitest";
import { installEvalBudget } from "./index.js";

const endpoint = "https://api.anthropic.com/v1/messages";
const model = "claude-sonnet-5";
const usage = { input_tokens: 500, output_tokens: 7 };
const transport = vi.fn<typeof fetch>();
let budget: ReturnType<typeof installEvalBudget>;

function start(limit = 1) {
  vi.stubGlobal("fetch", transport);
  budget = installEvalBudget(limit);
}

function request(options = {}, url = endpoint) {
  return fetch(url, {
    method: "POST",
    body: JSON.stringify({ model, max_tokens: 1024, ...options }),
  });
}

afterEach(() => {
  budget?.restore();
  transport.mockReset();
  vi.unstubAllGlobals();
});

describe("isolated evaluation budget", () => {
  it("keeps whole cents exact while rounding fractional nanodollars down", () => {
    start(2.01);
    expect(budget.snapshot().limitUsd).toBe(2.01);
    budget.restore();
    start(2.0100000001);
    expect(budget.snapshot().limitUsd).toBe(2.01);
  });

  it("requires a positive USD limit, prevents nested installs and closes stale clients", async () => {
    for (const limit of [0, -1, NaN, Infinity, 1e-12, Number.MAX_VALUE]) {
      expect(() => installEvalBudget(limit)).toThrow();
    }
    start();
    expect(() => installEvalBudget(2)).toThrow();
    const client = globalThis.fetch;
    budget.restore();
    expect(globalThis.fetch).toBe(transport);
    expect((await client(endpoint)).status).toBe(400);
    expect(transport).not.toHaveBeenCalled();
  });

  it("meters both real SDK paths, including retries, on a single offline transport", async () => {
    start();
    const message = { id: "offline", type: "message", role: "assistant", model, content: [], usage };
    const events = [
      { type: "message_start", message: { ...message, usage: { input_tokens: 500, output_tokens: 1 } } },
      { type: "message_delta", delta: {}, usage: { output_tokens: 3 } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: null, output_tokens: 7 } },
      { type: "message_stop" },
    ];
    const sse = events.map((event) => "event: " + event.type + "\r\ndata: " + JSON.stringify(event) + "\r\n\r\n").join("");
    const chunks = new ReadableStream({
      start(controller) {
        for (let i = 0; i < sse.length; i += 17) controller.enqueue(Buffer.from(sse.slice(i, i + 17)));
        controller.close();
      },
    });
    transport.mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after-ms": "1" } }))
      .mockResolvedValueOnce(Response.json(message))
      .mockResolvedValueOnce(new Response(chunks, { headers: { "content-type": "text/event-stream" } }));

    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const client = new Anthropic({ apiKey: "offline", baseURL: "https://api.anthropic.com", maxRetries: 1 });
    const params = { model, max_tokens: 1024, messages: [{ role: "user" as const, content: "test" }] };
    await client.messages.create({ ...params, tools: [{ name: "submit_judgment", input_schema: { type: "object" } }] });
    await client.beta.messages.stream(params).finalMessage();
    expect(budget.snapshot()).toMatchObject({
      agentUsd: 0.00107, judgeUsd: 0.00107, spentUsd: 0.00214, requests: 3, reservedUsd: 0, stopped: false,
    });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each(["abort","restore"])("releases waiting reservations on %s before the first response", async mode => {
    start(0.025);
    const first = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(first.promise);
    const active = request();
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    const controller = new AbortController();
    const pending = fetch(endpoint,{method:"POST",signal:controller.signal,body:JSON.stringify({model,max_tokens:1024})});
    await new Promise(resolve => setTimeout(resolve,20));
    if (mode === "abort") {
      controller.abort();
      await expect(pending).rejects.toMatchObject({name:"AbortError"});
    } else {
      budget.restore();
      expect((await pending).status).toBe(400);
    }
    expect(transport).toHaveBeenCalledTimes(1);
    first.resolve(Response.json({usage}));
    await active;
    expect(budget.snapshot().reservedUsd).toBe(0);
  });
  it("serializes concurrent reservations and refuses a call if confirmed spend leaves too little", async () => {
    start(0.025);
    const first = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(first.promise);
    const results = Promise.all([request(), request({ tools: [{ name: "submit_judgment" }] })]);
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    expect(budget.snapshot().reservedUsd).toBeGreaterThan(0.02);
    first.resolve(Response.json({ usage: { input_tokens: 3500, output_tokens: 500 } }));
    expect((await results).map((r) => r.status).sort()).toEqual([200, 400]);
    expect(budget.snapshot()).toMatchObject({ stopped: true, requests: 1, spentUsd: 0.012, reservedUsd: 0 });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("allows waiting calls once a reservation settles within the cap", async () => {
    start(0.025);
    transport.mockImplementation(async () => Response.json({ usage }));
    const results = await Promise.all([request(), request()]);
    expect(results.map((response) => response.status)).toEqual([200, 200]);
    expect(budget.snapshot()).toMatchObject({ stopped: false, spentUsd: 0.00214, reservedUsd: 0 });
  });

  it("rejects an unaffordable first request without starting the provider call", async () => {
    start(0.001);
    expect((await request()).status).toBe(400);
    expect(budget.snapshot()).toMatchObject({ stopped: true, requests: 0, reservedUsd: 0, spentUsd: 0 });
    expect(transport).not.toHaveBeenCalled();
  });

  it("records confirmed spend and stops if provider usage exceeds its reservation", async () => {
    start();
    transport.mockResolvedValueOnce(Response.json({ usage: { input_tokens: 20000, output_tokens: 0 } }));
    await request();
    expect((await request()).status).toBe(400);
    expect(budget.snapshot()).toMatchObject({ stopped: true, requests: 1, spentUsd: 0.04, reservedUsd: 0 });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("uses cache, premium context and sub-microdollar model prices without rounding away spend", async () => {
    start();
    transport.mockResolvedValueOnce(Response.json({ usage: {
      input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1,
    } })).mockResolvedValueOnce(Response.json({ usage: {
      input_tokens: 99999, output_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 1,
    } }));
    await request({ model: "claude-haiku-5-5" });
    expect(budget.snapshot().spentUsd).toEqual(0.00000001);
    await request({ model: "claude-haiku-5-5", messages: ["x".repeat(100000)] });
    expect(budget.snapshot()).toMatchObject({ stopped: false, spentUsd: 0.050002685 });
  });

  it.each([
    [{ model: "unknown" }], [{ max_tokens: 0 }], [{ tools: [{ type: "web_search" }] }],
    [{ system: [{ cache_control: { type: "ephemeral", ttl: "1h" } }] }],
    [{ messages: [{ type: "image" }] }],
  ])("blocks unsupported pricing before transmission", async (options) => {
    start();
    expect((await request(options)).status).toBe(400);
    expect(budget.snapshot().stopped).toBe(true);
    expect(transport).not.toHaveBeenCalled();
  });

  it("blocks unexpected destinations without disclosing message bodies or credentials", async () => {
    start();
    const response = await request({ messages: ["private-body"] }, "https://example.invalid/?key=private-key");
    expect(response.status).toBe(400);
    expect(await response.text() + JSON.stringify(budget.snapshot())).not.toContain("private-");
    expect(transport).not.toHaveBeenCalled();
  });

  it("keeps provider-echoed input out of errors, preserving rejection and retry semantics", async () => {
    start();
    transport.mockResolvedValueOnce(new Response("private-echo", {
      status: 429, headers: { "retry-after": "3", "x-secret": "private-header" },
    }));
    const response = await request();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("3");
    expect(response.headers.has("x-secret")).toBe(false);
    expect(await response.text()).not.toContain("private-");
    expect(budget.snapshot()).toMatchObject({ stopped: false, reservedUsd: 0, spentUsd: 0 });
  });

  it.each(["disconnect", "missing", "invalid", "server-error", "truncated", "cancelled"])(
    "retains the outstanding reservation and stops subsequent sends after %s", async (failure) => {
      start();
      if (failure === "disconnect") transport.mockRejectedValueOnce(new Error("connection lost"));
      if (failure === "missing") transport.mockResolvedValueOnce(Response.json({}));
      if (failure === "invalid") transport.mockResolvedValueOnce(Response.json({ usage: { ...usage, output_tokens: -1 } }));
      if (failure === "server-error") transport.mockResolvedValueOnce(new Response("", { status: 500 }));
      const stream = failure === "truncated" || failure === "cancelled";
      if (stream) transport.mockResolvedValueOnce(new Response('data: {"type":"message_start","message":{"usage":{}}}\n\n'));
      const first = await request({ stream });
      if (failure === "cancelled") await first.body!.cancel();
      else await first.text();
      expect((await request()).status).toBe(400);
      expect(budget.snapshot()).toMatchObject({ requests: 1, stopped: true, spentUsd: 0 });
      expect(budget.snapshot().reservedUsd).toBeGreaterThan(0);
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );
});

describe("evaluation model pins", () => {
  it.each([true, false])("stops on a different model in the response (stream = %s)", async stream => {
    vi.stubGlobal("fetch", transport);
    budget = installEvalBudget(1, { agent: model, judge: model });
    const message = { model: "different", usage };
    transport.mockResolvedValueOnce(stream
      ? new Response("data: " + JSON.stringify({ type: "message_start", message }) + "\n\n")
      : Response.json(message));
    const response = await request({stream});
    if (stream) await expect(response.text()).rejects.toThrow();
    else expect(response.status).toBe(400);
    expect(budget.snapshot().reservedUsd).toBeGreaterThan(0);
    expect((await request()).status).toBe(400);
    expect(transport).toHaveBeenCalledOnce();
  });

  it("rejects a switched judge before transmission", async () => {
    vi.stubGlobal("fetch", transport);
    budget = installEvalBudget(1, { agent: model, judge: "claude-opus-5" });
    expect((await request({tools:[{name:"submit_judgment"}]})).status).toBe(400);
    expect(transport).not.toHaveBeenCalled();
  });

  it("does not repeat a permanent API rejection", async () => {
    vi.stubGlobal("fetch", transport);
    budget = installEvalBudget(1, { agent: model, judge: model });
    transport.mockResolvedValueOnce(new Response("not authorized", {status:401}));
    expect((await request()).status).toBe(401);
    expect((await request()).status).toBe(400);
    expect(transport).toHaveBeenCalledOnce();
    expect(budget.snapshot()).toMatchObject({stopped:true,spentUsd:0,reservedUsd:0});
  });
});
