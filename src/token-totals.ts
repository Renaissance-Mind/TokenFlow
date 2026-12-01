import type { UsageTotals } from "./types.js";

export function totalUsageTokens(totals: UsageTotals): number {
  return (
    totals.inputTokens +
    totals.cachedInputTokens +
    totals.outputTokens +
    totals.reasoningOutputTokens +
    totals.cacheCreationTokens +
    (totals.extraTotalTokens || 0)
  );
}

export function applyTotalTokenFallback(totals: UsageTotals, totalTokens: number): UsageTotals {
  const knownTokens = totalUsageTokens(totals);
  const missingTokens = Math.max(0, totalTokens - knownTokens);
  return {
    ...totals,
    extraTotalTokens: (totals.extraTotalTokens || 0) + missingTokens,
    totalTokens: knownTokens + missingTokens,
  };
}

export function isZeroUsage(totals: UsageTotals): boolean {
  return totalUsageTokens(totals) === 0;
}

// An incomplete copy can still identify the same request as a copy with explicit output.
export function outputTokensForReplay(totals: UsageTotals): number {
  return totals.outputTokens || (totals.extraTotalTokens || 0) + totals.reasoningOutputTokens;
}

export function nonNegativeInt(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return Math.floor(numeric);
}
