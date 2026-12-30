import { getModelPricing, type RawUsage } from "../../src/lib/usage.js";
import { meterStream } from "./stream.js";
import { providerRejection, rejectionMessage } from "./provider.js";

// Hold sub-cent charges across all requests, including SDK retries. A dollar
// per million tokens is 1,000 nanodollars per token.
const SCALE = 1_000_000_000;
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

type Usage = RawUsage & {
  cache_creation?: { ephemeral_1h_input_tokens?: number };
  server_tool_use?: Record<string, number>;
};

function cost(model: string, usage?: Usage): number | undefined {
  if (!usage || usage.cache_creation?.ephemeral_1h_input_tokens ||
      Object.values(usage.server_tool_use ?? {}).some((value) => value !== 0)) return;
  const { input_tokens: input, output_tokens: output,
    cache_creation_input_tokens: write = 0, cache_read_input_tokens: read = 0 } = usage;
  if (!isCount(input) || !isCount(output) || !isCount(write) || !isCount(read)) return;
  const rate = getModelPricing(model, input + write + read);
  if (!rate) return;
  const total = input * (rate.input * 1000) + output * (rate.output * 1000)
    + write * (rate.cacheWrite * 1000) + read * (rate.cacheRead * 1000);
  return isCount(total) ? total : undefined;
}

function quote(raw: string) {
  const body = JSON.parse(raw, (key, value) => {
    if ((key === "cache_control" && value?.ttl && value.ttl !== "5m") ||
        (key === "type" && (value === "image" || value === "document"))) {
      throw new Error("Unsupported input pricing.");
    }
    return value;
  });
  const { model, max_tokens: maxTokens, tools = [] } = body;
  if (typeof model !== "string" || !isCount(maxTokens) || !maxTokens ||
      !Array.isArray(tools) || tools.some((tool) => tool.type && tool.type !== "custom") ||
      body.mcp_servers || body.speed || body.inference_geo) return;
  // Conservative estimate for the current text-only prompts. Count every UTF-8
  // byte as a token plus provider formatting, all at the cache write rate.
  const ceiling = cost(model, {
    input_tokens: 0,
    cache_creation_input_tokens: Buffer.byteLength(raw) + 4096,
    output_tokens: maxTokens,
  });
  if (!ceiling) return;
  const role = tools.some((tool) => tool.name === "submit_judgment") ? "judge" : "agent";
  return { model, ceiling, role, stream: body.stream === true } as const;
}

function denied(reason: string) {
  // A non-retryable rejection stops the SDK without exposing a request body.
  return Response.json({ type: "error", error: { type: "invalid_request_error", message: reason } }, { status: 400 });
}

/** The SDK may include provider error bodies in exceptions. Retain retry
 * semantics without propagating a validation error that echoed the prompt. */
function providerError(response: Response) {
  const headers = new Headers();
  for (const key of ["retry-after", "retry-after-ms", "x-should-retry"]) {
    const value = response.headers.get(key);
    if (value) headers.set(key, value);
  }
  if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
  return Response.json({ type: "error", error: { type: "api_error", message: "Evaluation request failed." } },
    { status: response.status, headers });
}

let installed = false;

function budgetLimit(limitUsd: number) {
  // Snap exactly representable nanodollar amounts. Round other amounts down.
  const nearest = Math.round(limitUsd * SCALE);
  const limit = limitUsd === nearest / SCALE ? nearest : Math.floor(limitUsd * SCALE);
  if (!isCount(limit) || !limit) throw new Error("A positive, finite evaluation budget is required.");
  return limit;
}

/** Install in an isolated evaluation process before constructing either SDK client. */
export function installEvalBudget(limitUsd: number, models?: {agent: string; judge: string}, maxCaseUsd?: number) {
  const limit = budgetLimit(limitUsd);
  const caseLimit = maxCaseUsd === undefined ? undefined : budgetLimit(maxCaseUsd);
  if (installed) throw new Error("Evaluation budget already installed.");
  const send = globalThis.fetch;
  const waiting = new Set<() => void>();
  const wake = () => { for (const notify of [...waiting]) notify(); };
  function waitForChange(signal: AbortSignal) {
    signal.throwIfAborted();
    return new Promise<void>(resolve => {
      const notify = () => {
        waiting.delete(notify);
        signal.removeEventListener("abort", notify);
        resolve();
      };
      waiting.add(notify);
      signal.addEventListener("abort", notify, {once:true});
    });
  }
  const spent = { agent: 0, judge: 0 };
  let reserved = 0;
  let requests = 0;
  let reason: string | undefined;
  let restored = false;
  let caseBudget: {startSpend: number} | undefined;
  const total = () => spent.agent + spent.judge;

  const stop = (message: string) => {
    reason ??= message;
    wake();
    return denied(reason);
  };
  const guarded: typeof fetch = async (input, init) => {
    if (restored) return denied("Evaluation budget closed.");
    if (reason) return denied(reason);
    const activeCase = caseBudget;
    if (caseLimit !== undefined && !activeCase) return stop("No evaluation conversation is active.");
    let request: Request;
    let charge: ReturnType<typeof quote>;
    try {
      request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method !== "POST" || url.origin !== "https://api.anthropic.com" || url.pathname !== "/v1/messages") {
        return stop("Unexpected evaluation endpoint.");
      }
      charge = quote(await request.clone().text());
    } catch {
      return stop("Unsupported evaluation request.");
    }
    if (!charge) return stop("Unpriced evaluation request.");
    const { model, ceiling, role, stream } = charge;
    if (models && models[role] !== model) return stop("Unexpected evaluation model.");
    const fitsCase = () => caseLimit === undefined || total() - activeCase!.startSpend + reserved + ceiling <= caseLimit;
    const fitsBatch = () => total() + reserved + ceiling <= limit;
    // A concurrent request may free enough of its reservation. Recheck and
    // reserve in the same synchronous turn, before starting the next fetch.
    while (!restored && !reason && activeCase === caseBudget && (!fitsBatch() || !fitsCase()) && reserved > 0) {
      await waitForChange(request.signal);
      request.signal.throwIfAborted();
    }
    if (restored) return denied("Evaluation budget closed.");
    if (reason) return denied(reason);
    if (activeCase !== caseBudget) return stop("Request belongs to a closed evaluation conversation.");
    if (!fitsBatch()) return stop("Next request would exceed the evaluation budget.");
    if (!fitsCase()) return stop("Next request would exceed the evaluation conversation budget.");
    request.signal.throwIfAborted();
    let settled = false;
    reserved += ceiling;
    requests++;

    function finish(amount?: number) {
      if (settled) return;
      settled = true;
      if (amount === undefined) {
        // Unknown spend remains reserved and prohibits all further requests.
        reason ??= "Unable to reconcile evaluation usage.";
      } else {
        reserved -= ceiling;
        spent[role] += amount;
        if (amount > ceiling) reason ??= "Provider usage exceeded the evaluation reservation.";
      }
      wake();
    }

    try {
      const response = await send(request, { redirect: "error" });
      if (!response.ok) {
        const rejected = [400, 401, 402, 403, 404, 413, 422, 429].includes(response.status);
        const permanent = models && rejected && response.status !== 429 && !reason;
        // Close the meter before waiting for a potentially delayed error body.
        if (permanent) reason = rejectionMessage(response.status) + ".";
        finish(rejected ? 0 : undefined);
        if (permanent) reason = await providerRejection(response);
        return providerError(response);
      }
      if (stream) return meterStream(response, (usage) => finish(cost(model, usage)), models?.[role]);
      const result = await response.clone().json() as { usage?: Usage; model?: string };
      if (models && result.model !== model) {
        finish();
        return denied("Unexpected model in evaluation response.");
      }
      finish(cost(model, result.usage));
      return response;
    } catch {
      finish();
      return denied("Unconfirmed evaluation response.");
    }
  };
  globalThis.fetch = guarded;
  installed = true;
  return {
    beginCase() {
      if (caseLimit === undefined) return;
      if (restored || reason || reserved > 0) throw new Error("Cannot open a new evaluation conversation.");
      caseBudget = {startSpend:total()};
      wake();
    },
    snapshot: () => ({
      limitUsd: limit / SCALE,
      spentUsd: (spent.agent + spent.judge) / SCALE,
      agentUsd: spent.agent / SCALE,
      judgeUsd: spent.judge / SCALE,
      reservedUsd: reserved / SCALE,
      requests,
      stopped: reason !== undefined,
      reason,
    }),
    restore() {
      if (restored) return;
      restored = true;
      wake();
      globalThis.fetch = send;
      installed = false;
    },
  };
}
