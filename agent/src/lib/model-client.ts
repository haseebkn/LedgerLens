import Anthropic from "@anthropic-ai/sdk";
import { env } from "../config.js";

export const modelClient = new Anthropic({
  // The guided portfolio has no credentials. Deny network access even if
  // a future caller accidentally enters an SDK path in this mode.
  apiKey: env.PORTFOLIO_DEMO ? "disabled" : env.ANTHROPIC_API_KEY,
  ...(env.PORTFOLIO_DEMO ? {
    fetch: async () => { throw new Error("Model calls are disabled in portfolio mode"); },
  } : {}),
  baseURL: env.ANTHROPIC_BASE_URL,
  timeout: env.ANTHROPIC_TIMEOUT_MS,
  maxRetries: env.ANTHROPIC_MAX_RETRIES,
  logLevel: "off",
});

export function modelErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { status, error: body } = error as {
    status?: number;
    error?: { type?: string; error?: { type?: string } };
  };
  if (typeof status === "number") return status;
  const type = body?.error?.type ?? body?.type;
  if (type === "overloaded_error") return 529;
  if (type === "rate_limit_error") return 429;
  return undefined;
}

export function isModelTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.constructor.name === "APIConnectionTimeoutError");
}
