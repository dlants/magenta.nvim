import type { Usage } from "./provider-types.ts";

/** USD per 1M tokens. */
export type ModelPrice = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

// Ordered most-specific first: the first key contained in the normalized id wins.
// Approximate list prices; users can override via the `pricing` option.
const DEFAULT_PRICES: [string, ModelPrice][] = [
  [
    "claude-opus-4-5",
    { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  ],
  [
    "claude-opus-4-6",
    { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  ],
  [
    "claude-opus-4",
    { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  ],
  [
    "claude-sonnet-4",
    { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  ],
  [
    "claude-3-7-sonnet",
    { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  ],
  ["claude-haiku-4", { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }],
  [
    "claude-3-5-haiku",
    { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  ],
  ["gpt-5-nano", { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 }],
  ["gpt-5-mini", { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 }],
  ["gpt-5", { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 }],
];

function normalizeModelId(model: string): string {
  // bedrock ids look like `us.anthropic.claude-sonnet-4-20250514-v1:0`
  return model.toLowerCase().replace(/\./g, "-");
}

function findIn(
  normalized: string,
  entries: [string, ModelPrice][],
): ModelPrice | undefined {
  let best: [string, ModelPrice] | undefined;
  for (const entry of entries) {
    const key = normalizeModelId(entry[0]);
    if (normalized.includes(key) && (!best || key.length > best[0].length)) {
      best = [key, entry[1]];
    }
  }
  return best?.[1];
}

export function findModelPrice(
  model: string,
  overrides?: Record<string, ModelPrice>,
): ModelPrice | undefined {
  const normalized = normalizeModelId(model);
  if (overrides) {
    const fromOverride = findIn(normalized, Object.entries(overrides));
    if (fromOverride) return fromOverride;
  }
  return findIn(normalized, DEFAULT_PRICES);
}

/** Assumes `inputTokens` excludes cache reads/writes (anthropic semantics). */
export function usageCost(price: ModelPrice, usage: Usage): number {
  return (
    (usage.inputTokens * price.input +
      usage.outputTokens * price.output +
      (usage.cacheHits ?? 0) * price.cacheRead +
      (usage.cacheMisses ?? 0) * price.cacheWrite) /
    1_000_000
  );
}
