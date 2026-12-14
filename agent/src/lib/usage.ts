import type { UsageSummary } from "../streaming-types.js";

/**
 * Per-model list pricing, USD per million tokens. Keep in sync with
 * shared/models.md pricing if the model changes.
 *
 * Runtime model configuration validates membership at startup.
 */
const PRICE_PER_MTOK: Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }> = {
  "claude-opus-5": { input: 5.0, output: 25.0, cacheWrite: 6.25, cacheRead: 0.5 },
  // https://platform.claude.com/docs/en/models/sonnet-5/overview (5-minute cache writes)
  "claude-sonnet-5": { input: 2.0, output: 10.0, cacheWrite: 2.5, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.10, output: 0.50, cacheWrite: 0.125, cacheRead: 0.01 },
};

export function hasModelPricing(model: string): boolean {
  return Object.hasOwn(PRICE_PER_MTOK, model);
}

export interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

export function emptyUsage(): UsageSummary {
  return { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0 };
}

export function addUsage(accumulated: UsageSummary, raw: RawUsage, model: string): UsageSummary {
  const next: UsageSummary = {
    inputTokens: accumulated.inputTokens + (raw.input_tokens ?? 0),
    outputTokens: accumulated.outputTokens + (raw.output_tokens ?? 0),
    cacheCreationInputTokens: accumulated.cacheCreationInputTokens + (raw.cache_creation_input_tokens ?? 0),
    cacheReadInputTokens: accumulated.cacheReadInputTokens + (raw.cache_read_input_tokens ?? 0),
    estimatedCostUsd: 0,
  };
  const cost = estimateCostUsd({
    inputTokens: raw.input_tokens ?? 0,
    outputTokens: raw.output_tokens ?? 0,
    cacheCreationInputTokens: raw.cache_creation_input_tokens ?? 0,
    cacheReadInputTokens: raw.cache_read_input_tokens ?? 0,
  }, model);
  next.estimatedCostUsd = Math.round((accumulated.estimatedCostUsd + cost) * 1_000_000) / 1_000_000;
  return next;
}

/** USD per million tokens, before display rounding. Unknown models have no rate. */
export function getModelPricing(model: string, promptTokens: number) {
  if (!hasModelPricing(model)) return undefined;
  return model === "claude-haiku-5-5" && promptTokens > 100_000
    ? { input: 0.50, output: 2.50, cacheWrite: 0.625, cacheRead: 0.05 }
    : PRICE_PER_MTOK[model]!;
}

export function estimateCostUsd(usage: Omit<UsageSummary, "estimatedCostUsd">, model: string): number {
  const promptTokens = usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
  const price = getModelPricing(model, promptTokens);
  if (!price) return 0;
  const cost =
    (usage.inputTokens / 1_000_000) * price.input +
    (usage.outputTokens / 1_000_000) * price.output +
    (usage.cacheCreationInputTokens / 1_000_000) * price.cacheWrite +
    (usage.cacheReadInputTokens / 1_000_000) * price.cacheRead;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
