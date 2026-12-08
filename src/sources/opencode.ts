import { normalizeAgentModelForUsage } from "../pricing.js";
import { toUtcHalfHourStart } from "../time.js";
import type { UsageEvent } from "../types.js";
import { applyTotalTokenFallback } from "../token-totals.js";
import { isRecord, optionalDecimalString } from "./ccusage-common.js";
import { reportSourceIssue } from "../source-input.js";

export interface OpenCodeMessageRow {
  id: string;
  session_id: string;
  time_created?: number;
  data: string;
  native_session_links?: string | null;
  aggregate?: boolean;
  v2?: boolean;
  kind?: "assistant" | "compaction";
}

export function parseOpenCodeMessageRow(row: OpenCodeMessageRow, sourcePath = "opencode.db"): UsageEvent | null {
  const value = JSON.parse(row.data) as Record<string, unknown>;
  if (row.kind === "compaction" && value.status !== "completed") return null;

  const time = objectField(value, "time");
  const tokens = objectField(value, "tokens");
  if (!tokens) return null;

  const inputTokens = intField(tokens.input);
  const outputTokens = intField(tokens.output);
  const reasoningOutputTokens = intField(tokens.reasoning);
  const cache = objectField(tokens, "cache");
  const cachedInputTokens = intField(cache?.read);
  const cacheCreationTokens = intField(cache?.write);
  const totals = applyTotalTokenFallback(
    { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, cacheCreationTokens, totalTokens: 0 },
    intField(tokens.total),
  );
  if (totals.totalTokens === 0 && !((row.aggregate || row.kind === "compaction") && Number(value.cost) > 0)) return null;

  const timestampMs =
    typeof time?.created === "number" && time.created > 0 ? time.created : typeof row.time_created === "number" ? row.time_created : 0;
  if (!Number.isFinite(timestampMs) || timestampMs <= 0 || timestampMs > 253_402_300_799_999) { reportSourceIssue(sourcePath, "invalid usage timestamp"); return null; }
  const timestamp = new Date(timestampMs).toISOString();
  const bucketStart = toUtcHalfHourStart(timestamp);
  if (!bucketStart) return null;
  const modelRef = objectField(value, "model");
  const rawModel = stringField(modelRef?.id) || stringField(modelRef?.modelID) || stringField(value.modelID) || stringField(value.model) || "unknown";
  const provider = stringField(modelRef?.providerID) || stringField(value.providerID);
  const nativeSession = row.v2 && provider === "claude-agent"
    ? nativeClaudeSession(value.content, row.native_session_links)
    : undefined;
  const model = normalizeAgentModelForUsage(
    "opencode",
    provider ? `${provider}/${rawModel}` : rawModel,
  );

  return {
    agent: "opencode",
    model: model.model,
    ...(model.pricingModel ? { pricingModel: model.pricingModel } : {}),
    sessionId: row.session_id || stringField(value.sessionID) || null,
    sourcePath,
    ...(nativeSession ? { nativeClaudeSessionId: nativeSession } : {}),
    timestamp,
    bucketStart,
    ...totals,
    ...(Number(value.cost) > 0 ? { recordedCostUsd: optionalDecimalString(value.cost) } : {}),
  };
}

function nativeClaudeSession(content: unknown, partLinks: string | null | undefined): string | undefined {
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!isRecord(part)) continue;
      const native = objectField(part, "native");
      const id = stringField(native?.sessionID)?.trim();
      if (id) return id;
    }
  }
  const candidates: unknown = partLinks ? JSON.parse(partLinks) : null;
  if (!Array.isArray(candidates)) return undefined;
  for (const value of candidates) {
    const id = stringField(value)?.trim();
    if (id) return id;
  }
  return undefined;
}

function objectField(value: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const field = value[key];
  if (!field || typeof field !== "object" || Array.isArray(field)) return null;
  return field as Record<string, unknown>;
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function intField(value: unknown): number {
  const number = Number(value || 0);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.floor(number);
}
