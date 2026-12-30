import { resolveCatalogPricing } from "./pricing-resolver.js";
import type { AgentSource, CostBreakdown, PricingProfile, PricingRate, UsageTotals } from "./types.js";
import { BUILTIN_PRICING } from "./pricing-data.js";

export { BUILTIN_PRICING } from "./pricing-data.js";

const MICRO_USD_SCALE = 1_000_000n;

export function calculateCost(
  agent: AgentSource,
  totals: UsageTotals,
  pricing: PricingRate,
  multiplier = "1",
): CostBreakdown {
  const cacheCreationInputTokens = cacheCreationContextTokenTotal(totals);
  const billableInputTokens = inputIncludesCacheUsage(agent)
    ? Math.max(0, totals.inputTokens - totals.cachedInputTokens - cacheCreationInputTokens)
    : totals.inputTokens;
  const billableOutputTokens = pricedOutputTokens(agent, totals.outputTokens, totals.reasoningOutputTokens);

  const longContext = pricing.longContextThresholdTokens
    ? longContextTotals(agent, totals, pricing.longContextThresholdTokens)
    : null;
  const inputMicro = longContext
    ? splitTokenCostMicroUsd(
        billableInputTokens,
        longContext.billableInputTokens,
        pricing.inputUsdPerMillion,
        pricing.inputAbove200kUsdPerMillion,
      )
    : tieredTokenCostMicroUsd(
        billableInputTokens,
        pricing.inputUsdPerMillion,
        pricing.inputAbove200kUsdPerMillion,
      );
  const outputMicro = longContext
    ? splitTokenCostMicroUsd(
        billableOutputTokens,
        longContext.billableOutputTokens,
        pricing.outputUsdPerMillion,
        pricing.outputAbove200kUsdPerMillion,
      )
    : tieredTokenCostMicroUsd(
        billableOutputTokens,
        pricing.outputUsdPerMillion,
        pricing.outputAbove200kUsdPerMillion,
      );
  const cacheReadMicro = longContext
    ? splitTokenCostMicroUsd(
        totals.cachedInputTokens,
        longContext.cachedInputTokens,
        pricing.cacheReadUsdPerMillion,
        pricing.cacheReadAbove200kUsdPerMillion,
      )
    : tieredTokenCostMicroUsd(
        totals.cachedInputTokens,
        pricing.cacheReadUsdPerMillion,
        pricing.cacheReadAbove200kUsdPerMillion,
      );
  const cacheCreationMicro = longContext
    ? cacheCreationLongContextCostMicroUsd(totals, pricing, longContext)
    : cacheCreationCostMicroUsd(totals, pricing);
  const multiplierMicro = parseDecimalToMicroUnits(multiplier);
  const scaledInputMicro = applyMultiplier(inputMicro, multiplierMicro);
  const scaledOutputMicro = applyMultiplier(outputMicro, multiplierMicro);
  const scaledCacheReadMicro = applyMultiplier(cacheReadMicro, multiplierMicro);
  const scaledCacheCreationMicro = applyMultiplier(cacheCreationMicro, multiplierMicro);
  const totalMicro = scaledInputMicro + scaledOutputMicro + scaledCacheReadMicro + scaledCacheCreationMicro;

  return {
    inputUsd: formatMicroUsd(scaledInputMicro),
    outputUsd: formatMicroUsd(scaledOutputMicro),
    cacheReadUsd: formatMicroUsd(scaledCacheReadMicro),
    cacheCreationUsd: formatMicroUsd(scaledCacheCreationMicro),
    totalUsd: formatMicroUsd(totalMicro),
  };
}

interface LongContextTotals {
  billableInputTokens: number;
  cachedInputTokens: number;
  billableOutputTokens: number;
  cacheCreationTokens: number;
  cacheCreation5mTokens: number;
  cacheCreation1hTokens: number;
}

function longContextTotals(
  agent: AgentSource,
  totals: UsageTotals,
  threshold: number,
): LongContextTotals {
  const tracked =
    totals.longContextInputTokens !== undefined ||
    totals.longContextOutputTokens !== undefined ||
    totals.longContextCacheCreationTokens !== undefined;
  const wholeRequestLong = !tracked && pricingContextTokens(agent, totals) > threshold;
  const inputTokens = clampTokens(
    tracked ? totals.longContextInputTokens || 0 : wholeRequestLong ? totals.inputTokens : 0,
    totals.inputTokens,
  );
  const maxLongContextCachedInputTokens =
    inputIncludesCacheUsage(agent) ? inputTokens : totals.cachedInputTokens;
  const cachedInputTokens = Math.min(
    clampTokens(
      tracked ? totals.longContextCachedInputTokens || 0 : wholeRequestLong ? totals.cachedInputTokens : 0,
      totals.cachedInputTokens,
    ),
    maxLongContextCachedInputTokens,
  );
  const outputTokens = clampTokens(
    tracked ? totals.longContextOutputTokens || 0 : wholeRequestLong ? totals.outputTokens : 0,
    totals.outputTokens,
  );
  const reasoningOutputTokens = clampTokens(
    tracked
      ? totals.longContextReasoningOutputTokens || 0
      : wholeRequestLong
        ? totals.reasoningOutputTokens
        : 0,
    totals.reasoningOutputTokens,
  );
  const cacheCreationTokens = clampTokens(
    tracked
      ? totals.longContextCacheCreationTokens || 0
      : wholeRequestLong
        ? totals.cacheCreationTokens
        : 0,
    totals.cacheCreationTokens,
  );
  const cacheCreation5mTokens = clampTokens(
    tracked
      ? totals.longContextCacheCreation5mTokens || 0
      : wholeRequestLong
        ? totals.cacheCreation5mTokens || 0
        : 0,
    totals.cacheCreation5mTokens || 0,
  );
  const cacheCreation1hTokens = clampTokens(
    tracked
      ? totals.longContextCacheCreation1hTokens || 0
      : wholeRequestLong
        ? totals.cacheCreation1hTokens || 0
        : 0,
    totals.cacheCreation1hTokens || 0,
  );
  const longCacheCreationInputTokens =
    cacheCreation5mTokens || cacheCreation1hTokens ? cacheCreation5mTokens + cacheCreation1hTokens : cacheCreationTokens;

  return {
    billableInputTokens: inputIncludesCacheUsage(agent)
      ? Math.max(0, inputTokens - cachedInputTokens - longCacheCreationInputTokens)
      : inputTokens,
    cachedInputTokens,
    billableOutputTokens: pricedOutputTokens(agent, outputTokens, reasoningOutputTokens),
    cacheCreationTokens,
    cacheCreation5mTokens,
    cacheCreation1hTokens,
  };
}

function inputIncludesCacheUsage(agent: AgentSource): boolean {
  return agent === "codex" || agent === "gemini";
}

export function pricingContextTokens(agent: AgentSource, totals: UsageTotals): number {
  return inputIncludesCacheUsage(agent)
    ? totals.inputTokens
    : totals.inputTokens + totals.cachedInputTokens + cacheCreationContextTokenTotal(totals);
}

function pricedOutputTokens(agent: AgentSource, output: number, reasoning: number): number {
  // Codex includes reasoning in output. Older Goose collectors labeled an unexplained remainder as reasoning.
  return agent === "codex" || agent === "goose" ? output : output + reasoning;
}

function cacheCreationContextTokenTotal(totals: UsageTotals): number {
  return totals.cacheCreation5mTokens || totals.cacheCreation1hTokens
    ? (totals.cacheCreation5mTokens || 0) + (totals.cacheCreation1hTokens || 0)
    : totals.cacheCreationTokens;
}

function cacheCreationCostMicroUsd(totals: UsageTotals, pricing: PricingRate): bigint {
  const cacheCreation5mTokens = totals.cacheCreation5mTokens || 0;
  const cacheCreation1hTokens = totals.cacheCreation1hTokens || 0;
  if (cacheCreation5mTokens || cacheCreation1hTokens) {
    return (
      tieredTokenCostMicroUsd(
        cacheCreation5mTokens,
        pricing.cacheCreationUsdPerMillion,
        pricing.cacheCreationAbove200kUsdPerMillion,
      ) +
      tieredTokenCostMicroUsd(
        cacheCreation1hTokens,
        pricing.cacheCreation1hUsdPerMillion || multiplyDecimalString(pricing.inputUsdPerMillion, "2"),
        pricing.cacheCreation1hAbove200kUsdPerMillion || (pricing.inputAbove200kUsdPerMillion
          ? multiplyDecimalString(pricing.inputAbove200kUsdPerMillion, "2")
          : undefined),
      )
    );
  }
  return tieredTokenCostMicroUsd(
    totals.cacheCreationTokens,
    pricing.cacheCreationUsdPerMillion,
    pricing.cacheCreationAbove200kUsdPerMillion,
  );
}

function cacheCreationLongContextCostMicroUsd(
  totals: UsageTotals,
  pricing: PricingRate,
  longContext: LongContextTotals,
): bigint {
  const cacheCreation5mTokens = totals.cacheCreation5mTokens || 0;
  const cacheCreation1hTokens = totals.cacheCreation1hTokens || 0;
  if (cacheCreation5mTokens || cacheCreation1hTokens) {
    return (
      splitTokenCostMicroUsd(
        cacheCreation5mTokens,
        longContext.cacheCreation5mTokens,
        pricing.cacheCreationUsdPerMillion,
        pricing.cacheCreationAbove200kUsdPerMillion,
      ) +
      splitTokenCostMicroUsd(
        cacheCreation1hTokens,
        longContext.cacheCreation1hTokens,
        pricing.cacheCreation1hUsdPerMillion || multiplyDecimalString(pricing.inputUsdPerMillion, "2"),
        pricing.cacheCreation1hAbove200kUsdPerMillion || (pricing.inputAbove200kUsdPerMillion
          ? multiplyDecimalString(pricing.inputAbove200kUsdPerMillion, "2")
          : undefined),
      )
    );
  }
  return splitTokenCostMicroUsd(
    totals.cacheCreationTokens,
    longContext.cacheCreationTokens,
    pricing.cacheCreationUsdPerMillion,
    pricing.cacheCreationAbove200kUsdPerMillion,
  );
}

const bundledResolutions = new Map<string, PricingProfile | null>();
const combinedProfiles = new WeakMap<PricingProfile[], PricingProfile[]>();
const pricingAliases = [["gpt-reserve", "gpt-5.6-luna"], ["gpt-5.6", "gpt-5.6-sol"], ["gpt-5.3-spark", "gpt-5.3-codex-spark"]] as const;
function profilesFor(extra: PricingProfile[]): PricingProfile[] {
  if (!extra.length) return BUILTIN_PRICING;
  let combined = combinedProfiles.get(extra);
  if (!combined) {
    const hasLayers = extra.some(profile => profile.pricingSource);
    combined = [...(hasLayers ? BUILTIN_PRICING.map(profile => ({ ...profile, pricingSource: "supplemental" as const })) : BUILTIN_PRICING), ...extra];
    combinedProfiles.set(extra, combined);
  }
  return combined;
}
export function resolvePricing(model: string, extraProfiles: PricingProfile[] = []): PricingProfile | null {
  const name = resolveConfiguredModelAlias(model);
  const candidates = name === model ? model : [model, name];
  if (extraProfiles.length && !extraProfiles.some(profile => profile.pricingSource)) return resolveLegacyPricing(model, extraProfiles);
  if (extraProfiles.length) return resolveCatalogPricing(candidates, profilesFor(extraProfiles), pricingAliases);
  const key = name === model ? model : JSON.stringify(candidates);
  if (!bundledResolutions.has(key)) {
    bundledResolutions.set(key, resolveCatalogPricing(candidates, BUILTIN_PRICING, pricingAliases));
  }
  return bundledResolutions.get(key) ?? null;
}
function resolveLegacyPricing(model: string, extraProfiles: PricingProfile[] = []): PricingProfile | null {
  const candidates = pricingCandidates(model);
  const pricingByModel = new Map(BUILTIN_PRICING.map((profile) => [profile.modelId, profile]));
  for (const profile of extraProfiles) pricingByModel.set(profile.modelId, profile);
  for (const candidate of candidates) {
    const exact = pricingByModel.get(candidate);
    if (exact) return exact;
  }
  const allPricing = [...extraProfiles, ...BUILTIN_PRICING];
  for (const candidate of candidates) {
    if (!shouldTryPricingPrefixMatch(candidate)) continue;
    const prefixMatch = allPricing.find((profile) => !profile.exactOnly && profile.modelId.startsWith(`${candidate}-`));
    if (prefixMatch) return prefixMatch;
  }
  return null;
}

export function resolvePricingAt(model: string, timestamp: string, extraProfiles: PricingProfile[] = [], agent?: AgentSource): PricingProfile | null {
  let pricing = resolvePricing(model, extraProfiles);
  if (!pricing && agent === "antigravity") {
    const fallbackId = "antigravity/" + model;
    const estimate = resolvePricing(fallbackId, extraProfiles);
    if (estimate?.modelId === fallbackId) pricing = estimate;
  }
  return pricing ? applyDatedPricing(pricing, model, timestamp) : null;
}

// Older server catalogs already contain the base prices for these ccusage #2992 aliases.
export function antigravityBasePriceModel(model: string): string | undefined {
  switch (model) {
    case "gemini-4-hydrogen-r":
    case "gemini-flash-worker-agy":
      return "gemini/gemini-4-hydrogen";
    case "gemini-4-neon-c":
    case "gemini-neon":
    case "gemini-pro-orchestrator-neon":
    case "model_placeholder_m533":
      return "gemini/gemini-4-neon";
  }
}

export function normalizeModelForPricing(model: string): string {
  return normalizeModelId(model, { resolveConfiguredAlias: true });
}

function normalizeModelWithoutConfiguredAlias(model: string): string {
  return normalizeModelId(model, { resolveConfiguredAlias: false });
}

function normalizeModelId(model: string, options: { resolveConfiguredAlias: boolean }): string {
  let cleaned = options.resolveConfiguredAlias ? cleanAndResolveConfiguredAlias(model) : cleanModelId(model);
  cleaned = stripKnownNamespace(cleaned) || cleaned;
  cleaned = stripBedrockVersionSuffix(cleaned) || cleaned;
  cleaned = stripModelDateSuffix(cleaned) || cleaned;
  return cleaned || "unknown";
}

export function normalizeAgentModel(agent: AgentSource, model: string | null | undefined): string {
  const cleaned = normalizeModelForPricing(model || "unknown");
  if (agent === "codex") return stripModelDateSuffix(cleaned) || cleaned;
  return cleaned || "unknown";
}

export interface UsageModelNormalization {
  model: string;
  originalModel: string;
  pricingModel?: string;
}

export function normalizeAgentModelForUsage(
  agent: AgentSource,
  model: string | null | undefined,
): UsageModelNormalization {
  const raw = model || "unknown";
  const displayModel = normalizeAgentModel(agent, raw);
  let originalModel = normalizeModelWithoutConfiguredAlias(raw);
  if (agent === "codex") originalModel = stripModelDateSuffix(originalModel) || originalModel;
  originalModel ||= "unknown";
  const providerPricingModel = normalizeProviderModelForPricing(raw);
  const providerPricing =
    providerPricingModel !== displayModel && providerPricingModel !== originalModel
      ? resolvePricing(providerPricingModel)
      : null;
  const resolvedProviderPricingModel =
    providerPricing &&
    providerPricing.modelId !== displayModel &&
    providerPricing.modelId !== originalModel
      ? providerPricing.modelId
      : null;
  const displayPricing = resolvePricing(displayModel);
  const resolvedDisplayPricingModel =
    displayPricing && displayPricing.modelId !== displayModel ? displayPricing.modelId : null;

  const useOriginalPricing =
    displayModel !== originalModel && originalModel !== "unknown" && resolvePricing(originalModel) !== null;
  const rawIdentity = raw.trim().replace(/\[1m\]$/i, "");
  const configuredAlias = cleanAndResolveConfiguredAlias(raw) !== cleanModelId(raw);
  return {
    model: displayModel,
    originalModel,
    ...(!configuredAlias && rawIdentity !== originalModel && !builtinPricingAlias(rawIdentity)
      ? { pricingModel: rawIdentity }
      : raw.includes("/") || raw.startsWith("hf:") || /^(global|us|eu|apac)\./i.test(raw)
      ? { pricingModel: raw.trim().replace(/\[1m\]$/i, "") }
      : resolvedProviderPricingModel
      ? { pricingModel: resolvedProviderPricingModel }
      : useOriginalPricing
        ? { pricingModel: originalModel }
        : resolvedDisplayPricingModel
          ? { pricingModel: builtinPricingAlias(originalModel) || originalModel }
        : {}),
  };
}

function pricingCandidates(model: string): string[] {
  const candidates = [
    ...pricingCandidatesForCleanedModel(cleanProviderModelId(model, { preserveCase: true })),
    ...pricingCandidatesForCleanedModel(cleanProviderModelId(model)),
    ...pricingCandidatesForCleanedModel(cleanModelId(model)),
    ...pricingCandidatesForCleanedModel(cleanAndResolveConfiguredAlias(model)),
  ];
  return [...new Set(candidates)];
}

function pricingCandidatesForCleanedModel(cleaned: string): string[] {
  if (!cleaned || cleaned === "unknown" || cleaned === "null" || cleaned === "none") return [];

  const out: string[] = [];
  const queue = [cleaned];

  while (queue.length > 0) {
    const candidate = queue.shift();
    if (!candidate || out.includes(candidate)) continue;
    out.push(candidate);
    const dottedGpt = candidate.replace(/(^|\/)(gpt-\d+)-(\d+)(?=-(?:sol|terra|luna|astra|cyber)(?:-|$))/g, "$1$2.$3");
    if (dottedGpt !== candidate) queue.push(dottedGpt);

    const namespaceStripped = stripKnownNamespace(candidate);
    if (namespaceStripped) queue.push(namespaceStripped);
    const claudeWrapperStripped = stripClaudeDesktopNonAnthropicPrefix(candidate);
    if (claudeWrapperStripped) queue.push(claudeWrapperStripped);
    const bedrockStripped = stripBedrockVersionSuffix(candidate);
    if (bedrockStripped) queue.push(bedrockStripped);
    const dateStripped = stripModelDateSuffix(candidate);
    if (dateStripped) queue.push(dateStripped);
    const effortStripped = stripReasoningEffortSuffix(candidate);
    if (effortStripped) queue.push(effortStripped);
    const fastStripped = stripFastSuffix(candidate);
    if (fastStripped) queue.push(fastStripped);
    if (candidate.startsWith("claude-") && candidate.includes(".")) {
      queue.push(candidate.replaceAll(".", "-"));
    }
    if (candidate.startsWith("deepseek") && candidate.includes(".")) {
      queue.push(candidate.replaceAll(".", "-"));
    }
    const builtinAlias = builtinPricingAlias(candidate);
    if (builtinAlias) queue.push(builtinAlias);
  }

  return out;
}

function builtinPricingAlias(model: string): string | null {
  if (model === "gpt-reserve") return "gpt-5.6-luna";
  if (model === "gpt-5.6") return "gpt-5.6-sol";
  if (model === "gpt-5.3-spark") return "gpt-5.3-codex-spark";
  return null;
}

function applyDatedPricing(pricing: PricingProfile, model: string, timestamp: string): PricingProfile {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return pricing;
  const history = pricing.history;
  if (history) {
    const requested = model.trim().replace(/\[1m\]$/i, "");
    const direct = history.vendor === "openai"
      ? /^(?:(?:openai|openai-codex)[/@])?gpt-[^/]+$/i.test(requested)
      : /^(?:anthropic\/)?claude-[^/]+$/i.test(requested);
    const period = direct ? history.periods.find(entry => time < entry.until) : undefined;
    if (period) return { ...pricing, ...period.rates };
  }
  const schedule = deepseekV4PricingSchedule(model, time) ?? geminiPricingSchedule(model, time, pricing);
  return schedule ? { ...pricing, ...schedule } : pricing;
}

function deepseekV4PricingSchedule(model: string, millis: number): Partial<PricingRate> | null {
  const identity = directDeepseekV4PricingIdentity(model);
  if (!identity) return null;

  const active = identity === "deepseek-v4-flash" && millis >= DEEPSEEK_FLASH_CUTOFF_MS ? "deepseek-flash" : identity;
  const rates = DEEPSEEK_V4_SCHEDULES[active];
  const selected =
    millis < rates.cutoff
      ? rates.old
      : deepseekV4Peak(new Date(millis))
        ? rates.peak
        : rates.offPeak;
  return {
    inputUsdPerMillion: selected.input,
    outputUsdPerMillion: selected.output,
    cacheReadUsdPerMillion: selected.cacheRead,
    cacheCreationUsdPerMillion: selected.cacheCreation,
    cacheCreation1hUsdPerMillion: selected.cacheCreation,
    inputAbove200kUsdPerMillion: selected.input,
    outputAbove200kUsdPerMillion: selected.output,
    cacheReadAbove200kUsdPerMillion: selected.cacheRead,
    cacheCreationAbove200kUsdPerMillion: selected.cacheCreation,
    cacheCreation1hAbove200kUsdPerMillion: selected.cacheCreation,
  };
}

function directDeepseekV4PricingIdentity(model: string): DeepseekV4ModelId | null {
  const direct = cleanProviderModelId(model).replace(/^deepseek(?:-official|-account)?\//, "");
  if (isProviderQualifiedModel(direct)) return null;
  const resolved = cleanAndResolveConfiguredAlias(direct).replace(/(?:-|:)thinking$/, "");
  const normalized = separatorNormalizedPricingKey(resolved);
  if (normalized === "deepseek-v4-flash-vision-exp") return "deepseek-v4-flash";
  if (normalized === "deepseek-flash" || normalized === "deepseek-v4-flash" || normalized === "deepseek-v4-pro") return normalized;
  return null;
}

function geminiPricingSchedule(model: string, time: number, pricing: PricingProfile): Partial<PricingRate> | null {
  const identity = geminiVendorIdentity(model).replace(/(?:-|:)thinking$/, "");
  if (identity !== geminiVendorIdentity(pricing.vendorModel || pricing.modelId)) return null;
  const current = time < GEMINI_JANUARY_2027;
  const flash = current ? geminiRates("0.75", "3.75", "0.075") : geminiRates("1.5", "7.5", "0.15");
  if (identity === "gemini-2-5-pro" && time < GEMINI_DECEMBER_2026) {
    return {
      ...geminiRates("1.25", "10", "0.125"),
      longContextThresholdTokens: 200_000,
      inputAbove200kUsdPerMillion: "2.5",
      outputAbove200kUsdPerMillion: "15",
      cacheReadAbove200kUsdPerMillion: "0.25",
      cacheCreationAbove200kUsdPerMillion: "2.5",
      cacheCreation1hAbove200kUsdPerMillion: "2.5",
    };
  }
  if (identity === "gemini-2-5-pro" || /^gemini-3-[678]-flash$/.test(identity)) return flash;
  if (identity === "gemini-2-5-flash") return geminiRates("0.3", "2.5", "0.03");
  if (identity === "gemini-4-argon" || identity === "gemini-4-carbon") {
    return time < GEMINI_DECEMBER_2026 ? geminiRates("2", "10", "0.1") : geminiRates("4", "20", "0.2");
  }
  if (identity === "gemini-3-8-flash-tts") return current ? geminiRates("0.5", "9", "0.05") : geminiRates("1", "18", "0.1");
  if (identity === "gemini-3-8-flash-lite-tts") return current ? geminiRates("0.5", "6", "0.05") : geminiRates("1", "12", "0.1");
  if (/^gemini-robotics-er-2-(?:streaming-)?preview$/.test(identity)) {
    return current ? geminiRates("1", "5", "0.1") : geminiRates("2", "10", "0.2");
  }
  return null;
}

function geminiVendorIdentity(model: string): string {
  return separatorNormalizedPricingKey(model.trim().replace(/^(?:google|gemini)\//i, ""));
}

function geminiRates(input: string, output: string, cacheRead: string): Partial<PricingRate> {
  return {
    inputUsdPerMillion: input,
    outputUsdPerMillion: output,
    cacheReadUsdPerMillion: cacheRead,
    cacheCreationUsdPerMillion: input,
    cacheCreation1hUsdPerMillion: input,
    longContextThresholdTokens: undefined,
    inputAbove200kUsdPerMillion: undefined,
    outputAbove200kUsdPerMillion: undefined,
    cacheReadAbove200kUsdPerMillion: undefined,
    cacheCreationAbove200kUsdPerMillion: undefined,
    cacheCreation1hAbove200kUsdPerMillion: undefined,
  };
}

function isProviderQualifiedModel(model: string): boolean {
  const cleaned = cleanProviderModelId(model);
  return cleaned.includes("/") || cleaned.startsWith("hf:");
}

function separatorNormalizedPricingKey(model: string): string {
  return model.replace(/[.@]/g, "-").toLowerCase();
}

function cleanModelId(model: string): string {
  model = model.replace(/@(?=gpt-)/g, "/");
  const afterSlash = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  const beforeColon = afterSlash.split(":")[0] || afterSlash;
  return beforeColon.trim().replace(/\[1m\]$/i, "").replaceAll("@", "-").toLowerCase();
}

function normalizeProviderModelForPricing(model: string): string {
  let cleaned = cleanProviderModelId(model, { preserveCase: true });
  cleaned = stripBedrockVersionSuffix(cleaned) || cleaned;
  cleaned = stripModelDateSuffix(cleaned) || cleaned;
  return cleaned || "unknown";
}

function cleanProviderModelId(
  model: string,
  options: { preserveCase?: boolean } = {},
): string {
  const trimmed = model.trim().replace(/\[1m\]$/i, "").replace(/@(?=gpt-)/g, "/").replaceAll("@", "-");
  const cleaned = options.preserveCase ? trimmed : trimmed.toLowerCase();
  if (cleaned.toLowerCase().startsWith("hf:")) return cleaned;
  return cleaned || "unknown";
}

function cleanAndResolveConfiguredAlias(model: string): string {
  const cleaned = cleanModelId(model);
  return cleanModelId(resolveConfiguredModelAlias(cleaned));
}

function resolveConfiguredModelAlias(model: string): string {
  const aliases = parseConfiguredModelAliases(process.env.CCUSAGE_MODEL_ALIASES || "");
  const exact = aliases.get(model);
  if (exact) return exact;

  const fastBaseModel = stripFastSuffix(model);
  if (fastBaseModel) {
    const baseAlias = aliases.get(fastBaseModel);
    if (baseAlias) return `${baseAlias}-fast`;
  }
  return model;
}

function parseConfiguredModelAliases(raw: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const trimmed = raw.trim();
  if (!trimmed) return aliases;

  const jsonAliases = trimmed.startsWith("{") ? parseJsonModelAliases(trimmed) : null;
  if (jsonAliases) return jsonAliases;

  const stripped = trimmed.startsWith("{") && trimmed.endsWith("}") ? trimmed.slice(1, -1) : trimmed;
  for (const pair of stripped.split(/[,;\n]/)) {
    const [from, ...toParts] = pair.split("=");
    const to = toParts.join("=").trim();
    const normalizedFrom = cleanModelId(from || "");
    const normalizedTo = cleanModelId(to);
    if (normalizedFrom && normalizedTo) aliases.set(normalizedFrom, normalizedTo);
  }
  return aliases;
}

function parseJsonModelAliases(raw: string): Map<string, string> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const aliases = new Map<string, string>();
    for (const [from, to] of Object.entries(parsed)) {
      if (typeof to !== "string") continue;
      const normalizedFrom = cleanModelId(from);
      const normalizedTo = cleanModelId(to);
      if (normalizedFrom && normalizedTo) aliases.set(normalizedFrom, normalizedTo);
    }
    return aliases;
  } catch {
    return null;
  }
}

function stripKnownNamespace(model: string): string | null {
  const claudePos = model.lastIndexOf("claude-");
  if (claudePos > 0) return model.slice(claudePos);

  for (const marker of ["openai.", "anthropic.", "google.", "moonshot.", "moonshotai.", "bedrock.", "global."]) {
    if (model.startsWith(marker)) return model.slice(marker.length);
  }
  return null;
}

function stripClaudeDesktopNonAnthropicPrefix(model: string): string | null {
  if (!model.startsWith("claude-")) return null;
  const rest = model.slice("claude-".length);
  return NON_ANTHROPIC_CLAUDE_WRAPPER_PREFIXES.some((prefix) => rest.startsWith(prefix))
    ? rest
    : null;
}

function stripBedrockVersionSuffix(model: string): string | null {
  const match = model.match(/^(.*)-v\d+$/);
  return match?.[1] || null;
}

function stripModelDateSuffix(model: string): string | null {
  const iso = model.match(/^(.*)-\d{4}-\d{2}-\d{2}$/);
  if (iso?.[1]) return iso[1];
  const compact = model.match(/^(.*)-\d{8}$/);
  if (compact?.[1]) return compact[1];
  return null;
}

function stripReasoningEffortSuffix(model: string): string | null {
  const effort = model.match(/^(.*)-(minimal|low|medium|high|xhigh)$/i);
  return effort?.[1] || null;
}

function stripFastSuffix(model: string): string | null {
  return /-fast$/i.test(model) ? model.slice(0, -"-fast".length) : null;
}

function shouldTryPricingPrefixMatch(model: string): boolean {
  const dashCount = (model.match(/-/g) || []).length;
  if (model.startsWith("claude-")) return dashCount >= 3;
  if (["o1", "o3", "o4", "o5"].some((prefix) => model.startsWith(prefix))) return dashCount >= 1;
  return PREFIX_MATCH_FAMILIES.some((prefix) => model.startsWith(prefix)) && dashCount >= 2;
}

const PREFIX_MATCH_FAMILIES = [
  "gpt-",
  "gemini-",
  "deepseek-",
  "qwen-",
  "glm-",
  "kimi-",
  "minimax-",
];

const NON_ANTHROPIC_CLAUDE_WRAPPER_PREFIXES = [
  "abab",
  "ark-code",
  "arctic",
  "astron",
  "codex",
  "command-r",
  "deepseek",
  "doubao",
  "ernie",
  "gemini",
  "gemma",
  "glm",
  "gpt",
  "grok",
  "hermes",
  "hy3",
  "hunyuan",
  "jamba",
  "kimi",
  "lfm",
  "llama",
  "longcat",
  "mercury",
  "mimo",
  "minimax",
  "mistral",
  "mixtral",
  "moonshot",
  "nemotron",
  "nova-",
  "openai",
  "qianfan",
  "qwen",
  "seed-",
  "solar",
  "stepfun",
];

type DeepseekV4ModelId = "deepseek-flash" | "deepseek-v4-flash" | "deepseek-v4-pro";

interface DeepseekV4Rates {
  input: string;
  output: string;
  cacheRead: string;
  cacheCreation: string;
}

const DEEPSEEK_V4_PRICING_CUTOFF_MS = Date.UTC(2026, 7, 16, 16, 0, 0);
const DEEPSEEK_FLASH_CUTOFF_MS = Date.UTC(2026, 8, 10, 4, 0, 0);
const GEMINI_DECEMBER_2026 = Date.UTC(2026, 11, 1);
const GEMINI_JANUARY_2027 = Date.UTC(2027, 0, 1);

const DEEPSEEK_V4_SCHEDULES: Record<
  DeepseekV4ModelId,
  { cutoff: number; old: DeepseekV4Rates; offPeak: DeepseekV4Rates; peak: DeepseekV4Rates }
> = {
  "deepseek-flash": {
    cutoff: DEEPSEEK_FLASH_CUTOFF_MS,
    old: { input: "0.3", output: "1.2", cacheRead: "0.006", cacheCreation: "0.3" },
    offPeak: { input: "0.15", output: "0.6", cacheRead: "0.003", cacheCreation: "0.15" },
    peak: { input: "0.3", output: "1.2", cacheRead: "0.006", cacheCreation: "0.3" },
  },
  "deepseek-v4-flash": {
    cutoff: DEEPSEEK_V4_PRICING_CUTOFF_MS,
    old: { input: "0.14", output: "0.28", cacheRead: "0.0028", cacheCreation: "0.14" },
    offPeak: { input: "0.22", output: "0.66", cacheRead: "0.007", cacheCreation: "0.22" },
    peak: { input: "0.44", output: "1.32", cacheRead: "0.014", cacheCreation: "0.44" },
  },
  "deepseek-v4-pro": {
    cutoff: DEEPSEEK_V4_PRICING_CUTOFF_MS,
    old: { input: "0.435", output: "0.87", cacheRead: "0.003625", cacheCreation: "0.435" },
    offPeak: { input: "0.66", output: "1.98", cacheRead: "0.022", cacheCreation: "0.66" },
    peak: { input: "1.32", output: "3.96", cacheRead: "0.044", cacheCreation: "1.32" },
  },
};

function deepseekV4Peak(timestamp: Date): boolean {
  const day = timestamp.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = timestamp.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

function tieredTokenCostMicroUsd(tokens: number, usdPerMillion: string, above200kUsdPerMillion?: string): bigint {
  const safeTokens = Math.max(0, Math.floor(tokens));
  if (!above200kUsdPerMillion || safeTokens <= 200_000) {
    return tokenCostMicroUsd(safeTokens, usdPerMillion);
  }
  return (
    tokenCostMicroUsd(200_000, usdPerMillion) +
    tokenCostMicroUsd(safeTokens - 200_000, above200kUsdPerMillion)
  );
}

function tokenCostMicroUsd(tokens: number, usdPerMillion: string): bigint {
  const rateMicroUsdPerMillion = parseDecimalToMicroUnits(usdPerMillion);
  const safeTokens = BigInt(Math.max(0, Math.floor(tokens)));
  return (safeTokens * rateMicroUsdPerMillion + 500_000n) / 1_000_000n;
}

function splitTokenCostMicroUsd(
  totalTokens: number,
  longContextTokens: number,
  baseUsdPerMillion: string,
  longContextUsdPerMillion: string | undefined,
): bigint {
  const safeTotal = Math.max(0, Math.floor(totalTokens));
  const safeLong = Math.min(safeTotal, Math.max(0, Math.floor(longContextTokens)));
  return (
    tokenCostMicroUsd(safeTotal - safeLong, baseUsdPerMillion) +
    tokenCostMicroUsd(safeLong, longContextUsdPerMillion || baseUsdPerMillion)
  );
}

function clampTokens(value: number, max: number): number {
  return Math.min(Math.max(0, Math.floor(value)), Math.max(0, Math.floor(max)));
}

function applyMultiplier(value: bigint, multiplierMicro: bigint): bigint {
  return (value * multiplierMicro + MICRO_USD_SCALE / 2n) / MICRO_USD_SCALE;
}

function multiplyDecimalString(value: string, multiplier: string): string {
  const left = parseDecimalToMicroUnits(value);
  const right = parseDecimalToMicroUnits(multiplier);
  return formatMicroUsd((left * right + MICRO_USD_SCALE / 2n) / MICRO_USD_SCALE);
}

function parseDecimalToMicroUnits(value: string): bigint {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid decimal value: ${value}`);
  }
  const [whole, fraction = ""] = trimmed.split(".");
  const padded = `${fraction}000000`.slice(0, 6);
  return BigInt(whole) * MICRO_USD_SCALE + BigInt(padded);
}

function formatMicroUsd(value: bigint): string {
  const sign = value < 0n ? "-" : "";
  const abs = value < 0n ? -value : value;
  const whole = abs / MICRO_USD_SCALE;
  const fraction = (abs % MICRO_USD_SCALE).toString().padStart(6, "0");
  return `${sign}${whole}.${fraction}`;
}
