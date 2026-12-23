import type { UsageBucket } from "./types.js";
import { resolvePricing } from "./pricing.js";

const RECORDED_USD_PLACES = 11;
const RECORDED_USD_SCALE = 10n ** BigInt(RECORDED_USD_PLACES);

export interface UnknownReplacementScope {
  agent: string;
  bucket_start: string;
  granularity?: "half_hour" | "day";
}

export interface DailyReplacementScope {
  agent: string;
  model: string;
  bucket_start: string;
}

export interface IngestPayload {
  device_name?: string;
  platform?: string;
  bucket_granularity?: "half_hour";
  replace_unknown_buckets?: UnknownReplacementScope[];
  replace_daily_buckets?: DailyReplacementScope[];
  hourly: Array<{
    agent: string;
    bot?: string;
    bot_name?: string;
    model: string;
    granularity: "half_hour";
    bucket_start: string;
    input_tokens: number;
    cached_input_tokens: number;
    output_tokens: number;
    reasoning_output_tokens: number;
    cache_creation_tokens: number;
    total_tokens: number;
    input_cost_usd: string;
    output_cost_usd: string;
    cache_read_cost_usd: string;
    cache_creation_cost_usd: string;
    total_cost_usd: string;
    pricing_status: "priced" | "unpriced";
  }>;
}

export interface UsageSnapshotSlot {
  pricing_model?: string;
  recorded_cost_usd?: string;
  recorded_usage?: Record<string, number>;
  [signal: string]: unknown;
  bucket_start: string;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number;
  input_cost_usd: string;
  output_cost_usd: string;
  cache_read_cost_usd: string;
  cache_creation_cost_usd: string;
  total_cost_usd: string;
  pricing_status: "priced" | "unpriced";
}

export interface UsageSnapshotBot extends UsageSnapshotSlot {
  bot: string;
  bot_name?: string;
  unpriced_buckets: number;
  slots: UsageSnapshotSlot[];
}

export interface UsageSnapshotDay extends UsageSnapshotSlot {
  day: string;
  agent: string;
  model: string;
  unpriced_buckets: number;
  slots: UsageSnapshotSlot[];
  bots?: UsageSnapshotBot[];
}

export interface UsageSnapshotPayload {
  coverage?: import("./sync-coverage.js").Coverage[];
  device_name?: string;
  platform?: string;
  snapshot_version: "daily-v1";
  daily: UsageSnapshotDay[];
}

export function toIngestPayload(
  buckets: UsageBucket[],
  metadata: {
    deviceName?: string;
    platform?: string;
    replaceUnknownBuckets?: UnknownReplacementScope[];
    replaceDailyBuckets?: DailyReplacementScope[];
  } = {},
): IngestPayload {
  return {
    ...(metadata.deviceName ? { device_name: metadata.deviceName } : {}),
    ...(metadata.platform ? { platform: metadata.platform } : {}),
    bucket_granularity: "half_hour",
    ...(metadata.replaceUnknownBuckets?.length ? { replace_unknown_buckets: metadata.replaceUnknownBuckets } : {}),
    ...(metadata.replaceDailyBuckets?.length ? { replace_daily_buckets: metadata.replaceDailyBuckets } : {}),
    hourly: buckets.map((bucket) => ({
      agent: bucket.agent,
      ...(bucket.bot ? { bot: bucket.bot } : {}),
      ...(bucket.botName ? { bot_name: bucket.botName } : {}),
      model: bucket.model,
      granularity: "half_hour",
      bucket_start: bucket.bucketStart,
      input_tokens: bucket.inputTokens,
      cached_input_tokens: bucket.cachedInputTokens,
      output_tokens: bucket.outputTokens,
      reasoning_output_tokens: bucket.reasoningOutputTokens,
      cache_creation_tokens: bucket.cacheCreationTokens,
      total_tokens: bucket.totalTokens,
      input_cost_usd: bucket.cost.inputUsd,
      output_cost_usd: bucket.cost.outputUsd,
      cache_read_cost_usd: bucket.cost.cacheReadUsd,
      cache_creation_cost_usd: bucket.cost.cacheCreationUsd,
      total_cost_usd: bucket.cost.totalUsd,
      pricing_status: bucket.pricingStatus,
    })),
  };
}

function slotIdentityKey(slot: UsageSnapshotSlot): string {
  return [
    new Date(slot.bucket_start).toISOString(),
    typeof slot.pricing_model === "string" ? slot.pricing_model : "",
    typeof slot.service_tier === "string" ? slot.service_tier : "standard",
  ].join("\0");
}

function parseRecordedUsd(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole || "0") * RECORDED_USD_SCALE + BigInt(fraction.padEnd(RECORDED_USD_PLACES, "0").slice(0, RECORDED_USD_PLACES));
}

function formatRecordedUsd(value: bigint): string {
  return `${value / RECORDED_USD_SCALE}.${(value % RECORDED_USD_SCALE).toString().padStart(RECORDED_USD_PLACES, "0")}`;
}

function mergeSnapshotSlots(rows: UsageSnapshotSlot[]): UsageSnapshotSlot {
  if (rows.length === 1) return rows[0];
  const base = { ...rows[0] } as UsageSnapshotSlot & Record<string, unknown>;
  for (const key of Object.keys(base)) {
    if (key.endsWith("_tokens") || key.endsWith("_cost_usd") || key === "recorded_cost_usd" || key === "recorded_usage") {
      delete base[key];
    }
  }
  let inputCost = "0.000000";
  let outputCost = "0.000000";
  let cacheReadCost = "0.000000";
  let cacheCreationCost = "0.000000";
  let totalCost = "0.000000";
  let pricingStatus: "priced" | "unpriced" = "priced";
  let recordedTotal = 0n;
  let hasRecorded = false;
  const recordedSubset: Record<string, number> = {};

  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (key.endsWith("_tokens") && typeof value === "number") {
        base[key] = Number(base[key] || 0) + value;
      }
    }
    inputCost = addUsdStrings(inputCost, row.input_cost_usd);
    outputCost = addUsdStrings(outputCost, row.output_cost_usd);
    cacheReadCost = addUsdStrings(cacheReadCost, row.cache_read_cost_usd);
    cacheCreationCost = addUsdStrings(cacheCreationCost, row.cache_creation_cost_usd);
    totalCost = addUsdStrings(totalCost, row.total_cost_usd);
    if (row.pricing_status === "unpriced") pricingStatus = "unpriced";
    if (typeof row.recorded_cost_usd === "string") {
      hasRecorded = true;
      recordedTotal += parseRecordedUsd(row.recorded_cost_usd);
      const sourceUsage = row.recorded_usage || row;
      for (const [key, value] of Object.entries(sourceUsage)) {
        if (key.endsWith("_tokens") && typeof value === "number") {
          recordedSubset[key] = (recordedSubset[key] || 0) + value;
        }
      }
    }
  }

  base.input_tokens = Number(base.input_tokens || 0);
  base.cached_input_tokens = Number(base.cached_input_tokens || 0);
  base.output_tokens = Number(base.output_tokens || 0);
  base.reasoning_output_tokens = Number(base.reasoning_output_tokens || 0);
  base.cache_creation_tokens = Number(base.cache_creation_tokens || 0);
  base.total_tokens = Number(base.total_tokens || 0);
  base.input_cost_usd = inputCost;
  base.output_cost_usd = outputCost;
  base.cache_read_cost_usd = cacheReadCost;
  base.cache_creation_cost_usd = cacheCreationCost;
  base.total_cost_usd = totalCost;
  base.pricing_status = pricingStatus;
  if (hasRecorded) {
    base.recorded_cost_usd = formatRecordedUsd(recordedTotal);
    base.recorded_usage = recordedSubset;
  }
  return base;
}

interface SnapshotRollup {
  bucket_start: string;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number;
  input_cost_usd: string;
  output_cost_usd: string;
  cache_read_cost_usd: string;
  cache_creation_cost_usd: string;
  total_cost_usd: string;
  pricing_status: "priced" | "unpriced";
  unpriced_buckets: number;
  slots: UsageSnapshotSlot[];
}

function summarizeSlots(bucketStart: string, rawSlots: UsageSnapshotSlot[]): SnapshotRollup {
  const bySlotKey = new Map<string, UsageSnapshotSlot[]>();
  for (const slot of rawSlots) {
    const key = slotIdentityKey(slot);
    const list = bySlotKey.get(key) || [];
    list.push(slot);
    bySlotKey.set(key, list);
  }
  const slots = [...bySlotKey.values()]
    .map(mergeSnapshotSlots)
    .sort((a, b) => a.bucket_start.localeCompare(b.bucket_start) || slotIdentityKey(a).localeCompare(slotIdentityKey(b)));

  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reasoningOutputTokens = 0;
  let cacheCreationTokens = 0;
  let totalTokens = 0;
  let inputCost = "0.000000";
  let outputCost = "0.000000";
  let cacheReadCost = "0.000000";
  let cacheCreationCost = "0.000000";
  let totalCost = "0.000000";
  let unpricedBuckets = 0;

  for (const slot of slots) {
    inputTokens += slot.input_tokens;
    cachedInputTokens += slot.cached_input_tokens;
    outputTokens += slot.output_tokens;
    reasoningOutputTokens += slot.reasoning_output_tokens;
    cacheCreationTokens += slot.cache_creation_tokens;
    totalTokens += slot.total_tokens;
    inputCost = addUsdStrings(inputCost, slot.input_cost_usd);
    outputCost = addUsdStrings(outputCost, slot.output_cost_usd);
    cacheReadCost = addUsdStrings(cacheReadCost, slot.cache_read_cost_usd);
    cacheCreationCost = addUsdStrings(cacheCreationCost, slot.cache_creation_cost_usd);
    totalCost = addUsdStrings(totalCost, slot.total_cost_usd);
    if (slot.pricing_status === "unpriced") unpricedBuckets += 1;
  }

  return {
    bucket_start: bucketStart,
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    output_tokens: outputTokens,
    reasoning_output_tokens: reasoningOutputTokens,
    cache_creation_tokens: cacheCreationTokens,
    total_tokens: totalTokens,
    input_cost_usd: inputCost,
    output_cost_usd: outputCost,
    cache_read_cost_usd: cacheReadCost,
    cache_creation_cost_usd: cacheCreationCost,
    total_cost_usd: totalCost,
    pricing_status: unpricedBuckets > 0 ? "unpriced" : "priced",
    unpriced_buckets: unpricedBuckets,
    slots,
  };
}

export function toUsageSnapshotPayload(
  buckets: UsageBucket[],
  metadata: { deviceName?: string; platform?: string } = {},
): UsageSnapshotPayload {
  const groups = new Map<
    string,
    {
      day: string;
      agent: string;
      model: string;
      bucketStart: string;
      slots: UsageSnapshotSlot[];
      bots: Map<string, { bot: string; botName?: string; slots: UsageSnapshotSlot[] }>;
    }
  >();

  for (const bucket of buckets) {
    const day = dayKey(bucket.bucketStart);
    const bucketStart = `${day}T00:00:00.000Z`;
    const key = `${day}\0${bucket.agent}\0${bucket.model}`;
    const group =
      groups.get(key) || {
        day,
        agent: bucket.agent,
        model: bucket.model,
        bucketStart,
        slots: [] as UsageSnapshotSlot[],
        bots: new Map<string, { bot: string; botName?: string; slots: UsageSnapshotSlot[] }>(),
      };
    const slot = snapshotSlot(bucket);
    group.slots.push(slot);
    if (bucket.bot) {
      const botGroup = group.bots.get(bucket.bot) || {
        bot: bucket.bot,
        ...(bucket.botName ? { botName: bucket.botName } : {}),
        slots: [],
      };
      if (bucket.botName) botGroup.botName = bucket.botName;
      botGroup.slots.push(slot);
      group.bots.set(bucket.bot, botGroup);
    }
    groups.set(key, group);
  }

  const daily: UsageSnapshotDay[] = [...groups.values()]
    .map((group) => {
      const summary = summarizeSlots(group.bucketStart, group.slots);
      const bots: UsageSnapshotBot[] = [...group.bots.values()]
        .map((botGroup) => ({
          bot: botGroup.bot,
          ...(botGroup.botName ? { bot_name: botGroup.botName } : {}),
          ...summarizeSlots(group.bucketStart, botGroup.slots),
        }))
        .sort((a, b) => a.bot.localeCompare(b.bot));
      return {
        day: group.day,
        agent: group.agent,
        model: group.model,
        ...summary,
        ...(bots.length > 0 ? { bots } : {}),
      };
    })
    .sort((a, b) => a.bucket_start.localeCompare(b.bucket_start) || a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model));

  return {
    ...(metadata.deviceName ? { device_name: metadata.deviceName } : {}),
    ...(metadata.platform ? { platform: metadata.platform } : {}),
    snapshot_version: "daily-v1",
    daily,
  };
}

export function unknownReplacementScopesForBuckets(buckets: UsageBucket[]): UnknownReplacementScope[] {
  const groups = new Map<
    string,
    {
      agent: string;
      bucket_start: string;
      hasKnown: boolean;
      hasUnknown: boolean;
    }
  >();

  for (const bucket of buckets) {
    if (bucket.agent !== "codex") continue;
    const key = replacementScopeKey(bucket.agent, bucket.bucketStart);
    const group = groups.get(key) || {
      agent: bucket.agent,
      bucket_start: bucket.bucketStart,
      hasKnown: false,
      hasUnknown: false,
    };
    if (bucket.model === "unknown") group.hasUnknown = true;
    else group.hasKnown = true;
    groups.set(key, group);
  }

  return [...groups.values()]
    .filter((group) => group.hasKnown && !group.hasUnknown)
    .map(({ agent, bucket_start }) => ({ agent, bucket_start, granularity: "half_hour" as const }))
    .sort((a, b) => a.bucket_start.localeCompare(b.bucket_start) || a.agent.localeCompare(b.agent));
}

export function replacementScopeKey(agent: string, bucketStart: string): string {
  return `${agent}\0${bucketStart}`;
}

function snapshotSlot(bucket: UsageBucket): UsageSnapshotSlot {
  return {
    ...pricingSignals(bucket),
    bucket_start: bucket.bucketStart,
    input_tokens: bucket.inputTokens,
    cached_input_tokens: bucket.cachedInputTokens,
    output_tokens: bucket.outputTokens,
    reasoning_output_tokens: bucket.reasoningOutputTokens,
    cache_creation_tokens: bucket.cacheCreationTokens,
    total_tokens: bucket.totalTokens,
    input_cost_usd: bucket.cost.inputUsd,
    output_cost_usd: bucket.cost.outputUsd,
    cache_read_cost_usd: bucket.cost.cacheReadUsd,
    cache_creation_cost_usd: bucket.cost.cacheCreationUsd,
    total_cost_usd: bucket.cost.totalUsd,
    pricing_status: bucket.pricingStatus,
  };
}

export function pricingSignals(bucket: UsageBucket): Record<string, unknown> {
  const signals: Record<string, unknown> = {};
  const baseline = new Set(["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens", "cacheCreationTokens", "totalTokens"]);
  const exactContext = !!resolvePricing(bucket.pricingModel || bucket.model)?.longContextThresholdTokens;
  const snake = (key: string) => key.replace(/([a-z])([A-Z0-9])/g, "$1_$2").replace(/([0-9])([A-Z])/g, "$1_$2").toLowerCase();
  for (const [key, value] of Object.entries(bucket)) {
    if (!key.endsWith("Tokens") || baseline.has(key) || typeof value !== "number") continue;
    if (key.includes("longContext") || key.includes("LongContext")) { if (!exactContext && value === 0) continue; }
    signals[snake(key)] = value;
  }
  if (bucket.pricingModel) signals.pricing_model = bucket.pricingModel;
  if (bucket.serviceTier) signals.service_tier = bucket.serviceTier;
  if (bucket.recordedCostUsd !== undefined) {
    signals.recorded_cost_usd = bucket.recordedCostUsd;
    if (bucket.recordedUsage) signals.recorded_usage = Object.fromEntries(Object.entries(bucket.recordedUsage)
      .filter(([key, value]) => key.endsWith("Tokens") && typeof value === "number").map(([key, value]) => [snake(key), value]));
  }
  return signals;
}

function dayKey(timestamp: string): string {
  const date = new Date(timestamp);
  const time = date.getTime();
  if (!Number.isFinite(time)) throw new Error(`Invalid bucketStart: ${timestamp}`);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())).toISOString().slice(0, 10);
}

function addUsdStrings(left: string, right: string): string {
  return formatMicroUsd(parseUsdToMicro(left) + parseUsdToMicro(right));
}

function parseUsdToMicro(value: string): bigint {
  const [whole, fraction = ""] = String(value || "0").split(".");
  return BigInt(whole || "0") * 1_000_000n + BigInt(`${fraction}000000`.slice(0, 6));
}

function formatMicroUsd(value: bigint): string {
  const whole = value / 1_000_000n;
  const fraction = (value % 1_000_000n).toString().padStart(6, "0");
  return `${whole}.${fraction}`;
}
