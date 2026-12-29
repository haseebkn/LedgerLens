import { z } from "zod";

// A provider error can echo arbitrary input. Only an exact, known error may
// select a more specific diagnosis. Never forward the message or headers.
const lowCredit = z.object({
  type: z.literal("error"),
  error: z.object({
    type: z.literal("invalid_request_error"),
    message: z.literal("Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."),
  }),
});

const maxBytes = 8192;
async function smallJson(response: Response): Promise<unknown> {
  if (!response.body || response.body.locked) return;
  const reader = response.body.getReader();
  const output = Buffer.alloc(maxBytes);
  let size = 0;
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, 2000);
  try {
    while (!expired) {
      const { value, done } = await reader.read();
      if (done) return expired ? undefined : JSON.parse(output.toString("utf8", 0, size));
      if (value.byteLength > maxBytes - size) return;
      output.set(value, size);
      size += value.byteLength;
    }
  } catch {
    // A malformed or interrupted error body still has a usable HTTP status.
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function rejectionMessage(status: number, check = false) {
  return (check ? "Provider check failed" : "Provider rejected the evaluation request") + " (HTTP " + status + ")";
}

export async function providerRejection(response: Response, check = false): Promise<string> {
  const prefix = rejectionMessage(response.status, check);
  if (response.status === 400 && lowCredit.safeParse(await smallJson(response)).success) {
    return prefix + " due to insufficient API credits. Check the organization's balance at https://platform.claude.com/spending/billing";
  }
  if (response.status === 402) return prefix + ". Check Claude Console billing.";
  return prefix + ".";
}

// Token counting is free. It can detect an empty balance, but a successful
// check does not reserve credits or establish that a full run is affordable.
export async function checkProviderAccess(model: string) {
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (!key || process.env.ANTHROPIC_BASE_URL) {
    throw new Error("Provider check requires an evaluation API key and the standard Anthropic endpoint.");
  }
  let response: Response;
  try {
    response = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }] }),
    });
  } catch {
    throw new Error("Provider check failed. Could not reach the token counting endpoint.");
  }
  if (!response.ok) {
    const reason = await providerRejection(response, true);
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
    throw new Error(reason);
  }
  if (!z.object({ input_tokens: z.number().int().positive() }).safeParse(await smallJson(response)).success) {
    throw new Error("Provider check failed. Invalid token count response.");
  }
}
