import {
  findModelPrice,
  type ModelPrice,
  usageCost,
} from "./providers/pricing.ts";
import type { Usage } from "./providers/provider-types.ts";

export type Spend = { byModel: Record<string, Usage> };
export type SpendSummary = {
  usd: number;
  unpricedTokens: number;
  usage: Usage;
};

export const EMPTY_SPEND: Spend = { byModel: {} };

function addUsages(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheHits: (a.cacheHits ?? 0) + (b.cacheHits ?? 0),
    cacheMisses: (a.cacheMisses ?? 0) + (b.cacheMisses ?? 0),
  };
}

const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0 };

export function addUsage(spend: Spend, model: string, usage: Usage): Spend {
  return {
    byModel: {
      ...spend.byModel,
      [model]: addUsages(spend.byModel[model] ?? ZERO_USAGE, usage),
    },
  };
}

export function mergeSpend(a: Spend, b: Spend): Spend {
  let result = a;
  for (const [model, usage] of Object.entries(b.byModel)) {
    result = addUsage(result, model, usage);
  }
  return result;
}

export function summarizeSpend(
  spend: Spend,
  overrides?: Record<string, ModelPrice>,
): SpendSummary {
  let usd = 0;
  let unpricedTokens = 0;
  let usage: Usage = { ...ZERO_USAGE, cacheHits: 0, cacheMisses: 0 };
  for (const [model, modelUsage] of Object.entries(spend.byModel)) {
    usage = addUsages(usage, modelUsage);
    const price = findModelPrice(model, overrides);
    if (price) {
      usd += usageCost(price, modelUsage);
    } else {
      unpricedTokens +=
        modelUsage.inputTokens +
        modelUsage.outputTokens +
        (modelUsage.cacheHits ?? 0) +
        (modelUsage.cacheMisses ?? 0);
    }
  }
  return { usd, unpricedTokens, usage };
}
