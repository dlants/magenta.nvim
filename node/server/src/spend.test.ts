import { describe, expect, it, vi } from "vitest";
import { parseOptions } from "./config/options.ts";
import { findModelPrice, usageCost } from "./providers/pricing.ts";
import { addUsage, EMPTY_SPEND, mergeSpend, summarizeSpend } from "./spend.ts";

describe("pricing", () => {
  it("prices a known model including cache reads and writes", () => {
    const price = findModelPrice("claude-sonnet-4-5-20250929")!;
    const cost = usageCost(price, {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheHits: 1_000_000,
      cacheMisses: 1_000_000,
    });
    expect(cost).toBeCloseTo(3 + 15 + 0.3 + 3.75);
  });

  it("resolves bedrock ids", () => {
    expect(
      findModelPrice("us.anthropic.claude-haiku-4-5-20251001-v1:0"),
    ).toEqual(findModelPrice("claude-haiku-4-5"));
    expect(findModelPrice("us.anthropic.claude-haiku-4-5-v1:0")).toBeDefined();
  });

  it("override replaces default", () => {
    const override = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
    expect(
      findModelPrice("claude-sonnet-4-5", { "claude-sonnet-4": override }),
    ).toEqual(override);
  });

  it("longest matching key wins", () => {
    expect(findModelPrice("claude-opus-4-5-20251101")?.input).toBe(5);
    expect(findModelPrice("claude-opus-4-1")?.input).toBe(15);
    expect(findModelPrice("gpt-5-mini")?.input).toBe(0.25);
    expect(findModelPrice("gpt-5-2025")?.input).toBe(1.25);
  });
  it("override beats a longer default key", () => {
    const override = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
    expect(
      findModelPrice("claude-opus-4-5", { "claude-opus-4": override }),
    ).toEqual(override);
  });
  it("non-object pricing option warns and yields empty", () => {
    const warn = vi.fn();
    const options = parseOptions({ pricing: [] }, { warn, error: () => {} });
    expect(options.pricing).toEqual({});
    expect(warn).toHaveBeenCalled();
  });
  it("parses pricing option", () => {
    const options = parseOptions(
      {
        pricing: {
          "my-model": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          bad: { input: "x" },
        },
      },
      { warn: () => {}, error: () => {} },
    );
    expect(options.pricing).toEqual({
      "my-model": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    });
  });
});

describe("spend", () => {
  it("counts unknown models as unpriced", () => {
    let spend = addUsage(EMPTY_SPEND, "mystery-model", {
      inputTokens: 10,
      outputTokens: 5,
    });
    spend = mergeSpend(
      spend,
      addUsage(EMPTY_SPEND, "claude-opus-4-1", {
        inputTokens: 1_000_000,
        outputTokens: 0,
      }),
    );
    const summary = summarizeSpend(spend);
    expect(summary.unpricedTokens).toBe(15);
    expect(summary.usd).toBeCloseTo(15);
    expect(summary.usage.inputTokens).toBe(1_000_010);
  });
});
