import path from "node:path";
import { normalizeAgentModelForUsage, type UsageModelNormalization } from "../pricing.js";
import { toUtcHalfHourStart } from "../time.js";
import type { UsageEvent, UsageTotals } from "../types.js";
import { optionalDecimalString } from "./ccusage-common.js";
import { reportSourceIssue } from "../source-input.js";
import { validatedClaudeIterations } from "./claude-iteration-fields.js";

interface ParseOptions {
  sourcePath: string;
}

interface JsonlUsageParser {
  pushLine(line: string): void;
  finish(): UsageEvent[];
  snapshot(): unknown;
}

export function parseClaudeJsonl(jsonl: string, options: ParseOptions): UsageEvent[] {
  const parser = createClaudeJsonlParser(options);
  for (const line of jsonl.split(/\r?\n/)) {
    parser.pushLine(line);
  }
  return parser.finish();
}

export function createClaudeJsonlParser(options: ParseOptions, saved?: unknown): JsonlUsageParser {
  const checkpoint = saved as { events: UsageEvent[]; seen?: string[] } | undefined;
  const events: UsageEvent[] = checkpoint?.events || [];
  const seen = new Map<string, number>(events.flatMap((event, index) => event.messageId ? [[event.messageId, index] as [string, number]] : []));

  function addEvent(event: UsageEvent): void {
    const previous = event.messageId ? seen.get(event.messageId) : undefined;
    if (previous !== undefined) {
      events[previous] = mergeClaudeUsageCopies(events[previous], event);
    } else {
      if (event.messageId) seen.set(event.messageId, events.length);
      events.push(event);
    }
  }

  return {
    snapshot: () => ({ events, seen: [...seen.keys()] }),
    pushLine(line: string): void {
      if (!line.trim() || !line.includes('"usage"') && !line.includes("\\u")) return;

      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(row)) return;
      const forkedFrom = stringField(recordField(row, "forkedFrom"), "sessionId");
      const progress = recordField(recordField(row, "data"), "message");
      const wrapped = !recordField(row, "message") && !!recordField(progress, "message");
      if (wrapped)
        row = { ...row, ...progress, sessionId: stringField(row, "sessionId") || stringField(progress, "sessionId") };
      if (!isRecord(row)) return;

      const message = recordField(row, "message");
      const messageUsage = recordField(message, "usage");
      const rawUsage = messageUsage || recordField(row, "usage");
      if (!rawUsage) return;
      const usagePath = messageUsage ? (wrapped ? ["data", "message", "message", "usage"] : ["message", "usage"])
        : wrapped && recordField(progress, "usage") ? ["data", "message", "usage"] : ["usage"];
      const usage = Array.isArray(rawUsage.iterations)
        ? { ...rawUsage, iterations: validatedClaudeIterations(line, usagePath, rawUsage.iterations, options.sourcePath) }
        : rawUsage;

      const timestamp = stringField(row, "timestamp");
      const bucketStart = timestamp ? toUtcHalfHourStart(timestamp) : null;
      if (!timestamp || !bucketStart) { reportSourceIssue(options.sourcePath, "invalid usage timestamp"); return; }
      const messageId = stringField(message, "id");
      const requestId = stringField(row, "requestId") || stringField(row, "request_id");
      const sessionId = stringField(row, "sessionId") || stringField(row, "session_id");
      if (forkedFrom) {
        const transcriptSession = sessionId ?? claudeTranscriptSession(options.sourcePath);
        if (transcriptSession && forkedFrom !== transcriptSession) return;
      }
      const totals = normalizeClaudeUsage(usage);
      if (!totals) { reportSourceIssue(options.sourcePath, "invalid Claude token total"); return; }
      // Gateways can reuse native IDs. Keep distinct prompts when the journal supplies no request ID.
      const prompt = [totals.inputTokens, totals.cachedInputTokens, totals.cacheCreationTokens];
      const anonymous = /^(msg_|resp_)/.test(messageId || "") && prompt.some(Boolean) ? prompt : [...prompt, timestamp];
      const dedupeId = messageId || requestId ? JSON.stringify([
        messageId, requestId,
        ...(requestId ? [] : [sessionId || options.sourcePath, anonymous]),
      ]) : null;
      const recordedCostUsd = typeof row.costUSD === "number" ? optionalDecimalString(row.costUSD) : undefined;
      const common = { agent: "claude" as const, sessionId, sourcePath: options.sourcePath, timestamp, bucketStart,
        ...(row.isSidechain === true ? { isSidechain: true } : {}) };
      const zeroed = isZero(totals);
      if (!zeroed || Number(recordedCostUsd) > 0) {
        const speed = speedField(usage, "speed");
        const model = normalizeClaudeModelForUsage(
          normalizeAgentModelForUsage("claude", stringField(message, "model") || stringField(row, "model")),
          speed,
        );
        const fastMultiplier = model.pricingModel ? claudeFastMultiplier(model.pricingModel) : null;
        addEvent({
          ...common,
          ...(dedupeId ? { messageId: dedupeId } : {}),
          ...(messageId ? { claudeResponseId: messageId } : {}),
          ...(requestId ? { claudeRequestId: requestId } : {}),
          ...(stringField(message, "stop_reason") ? { claudeCompletedAt: timestamp } : {}),
          model: model.displayModel,
          ...(model.pricingModel ? { pricingModel: model.pricingModel } : {}),
          ...(fastMultiplier ? { costMultiplier: fastMultiplier } : {}),
          ...(speed ? { recordedServiceTier: speed } : {}),
          ...totals,
          ...(recordedCostUsd !== undefined ? { recordedCostUsd } : {}),
        });
      }
      if (!Array.isArray(usage.iterations)) return;
      // Auto-compaction clears the parent counters but copies all its iterations.
      const compactionCopy = zeroed && usage.iterations.some(messageIterationReportsUsage);
      for (const [index, item] of usage.iterations.entries()) {
        if (!isRecord(item) || item.type !== "advisor_message") continue;
        const model = stringField(item, "model");
        if (!model) continue;
        const advisorTotals = [item.input_tokens, item.output_tokens].every(value =>
          typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ? normalizeClaudeUsage(item) : null;
        if (!advisorTotals) { reportSourceIssue(options.sourcePath, "invalid advisor usage"); continue; }
        if (compactionCopy || isZero(advisorTotals)) continue;
        const advisorId = dedupeId ? `${dedupeId}:advisor:${index}` : null;
        const advisorModel = normalizeAgentModelForUsage("claude", model);
        addEvent({ ...common, ...(advisorId ? { messageId: advisorId } : {}), model: advisorModel.model,
          pricingModel: advisorModel.pricingModel || advisorModel.originalModel, ...advisorTotals });
      }
    },

    finish(): UsageEvent[] {
      return events;
    },
  };
}

function claudeTranscriptSession(file: string): string | undefined {
  const parts = file.split(path.sep);
  const projectRoot = parts.lastIndexOf("projects", parts.length - 3);
  const subagents = parts.lastIndexOf("subagents", parts.length - 2);
  if (subagents > projectRoot + 2) return parts[subagents - 1];
  if (projectRoot >= 0 && parts.length - projectRoot > 3) return parts.at(-2);
  return /^(.*)\.jsonl(?:\.zst)?$/.exec(path.basename(file))?.[1];
}

export function mergeClaudeUsageCopies(existing: UsageEvent, candidate: UsageEvent): UsageEvent {
  const aliases = new Set([existing, candidate].flatMap(event => event.isSidechain ? [] : [...(event.claudeSessionAliases || []), ...(event.sessionId ? [event.sessionId] : [])]));
  const copiedSessions = [...new Set([existing, candidate].flatMap(copySessions))];
  const parent = existing.isSidechain ? candidate : existing;
  const sidechain = existing.isSidechain ? existing : candidate;
  if (!parent.isSidechain && sidechain.isSidechain && !parent.claudeCompletedAt && sidechain.claudeCompletedAt &&
      parent.outputTokens === 1 && sidechain.outputTokens > 1 && parent.claudeRequestId &&
      parent.claudeRequestId === sidechain.claudeRequestId && parent.sessionId &&
      (copySessions(sidechain).includes(parent.sessionId) || claudeTranscriptSession(sidechain.sourcePath) === parent.sessionId) &&
      sameClaudePrompt(parent, sidechain)) {
    return { ...sidechain, isSidechain: undefined, sourcePath: parent.sourcePath, sessionId: parent.sessionId,
      timestamp: parent.timestamp, bucketStart: parent.bucketStart,
      recordedCostUsd: parent.recordedCostUsd ?? sidechain.recordedCostUsd,
      claudeSessionAliases: [...aliases], claudeCopySessions: copiedSessions };
  }
  const speedRank = (event: UsageEvent) => event.recordedServiceTier === "fast" || event.model.endsWith("-fast") ? 2 : event.recordedServiceTier === "standard" ? 1 : 0;
  const detailRank = (event: UsageEvent) => Number(event.cacheCreation5mTokens !== undefined || event.cacheCreation1hTokens !== undefined);
  const replace = existing.isSidechain !== candidate.isSidechain
    ? !!existing.isSidechain
    : candidate.totalTokens !== existing.totalTokens ? candidate.totalTokens > existing.totalTokens
    : speedRank(candidate) !== speedRank(existing) ? speedRank(candidate) > speedRank(existing)
    : detailRank(candidate) > detailRank(existing);
  return { ...(replace ? candidate : existing), ...(aliases.size ? { claudeSessionAliases: [...aliases] } : {}),
    ...(copiedSessions.length > 1 ? { claudeCopySessions: copiedSessions } : {}) };
}

function copySessions(row: UsageEvent): string[] {
  return [...(row.claudeCopySessions || []), ...(row.sessionId ? [row.sessionId] : [])];
}

function sameClaudePrompt(a: UsageEvent, b: UsageEvent): boolean {
  return (a.pricingModel || a.model) === (b.pricingModel || b.model) &&
    (a.recordedServiceTier || "standard") === (b.recordedServiceTier || "standard") &&
    a.inputTokens === b.inputTokens && a.cachedInputTokens === b.cachedInputTokens &&
    a.cacheCreationTokens === b.cacheCreationTokens &&
    (a.cacheCreation1hTokens === undefined || b.cacheCreation1hTokens === undefined || a.cacheCreation1hTokens === b.cacheCreation1hTokens);
}

export function dropClaudeReplayCopies(events: UsageEvent[]): UsageEvent[] {
  const responses = new Map<string, UsageEvent[]>();
  for (const event of events) {
    if (event.agent !== "claude" || !event.claudeResponseId) continue;
    const rows = responses.get(event.claudeResponseId) ?? [];
    rows.push(event);
    responses.set(event.claudeResponseId, rows);
  }
  const replay = new Set<UsageEvent>();
  for (const rows of responses.values()) {
    if (rows.length < 2) continue;
    const parents = rows.filter(row => !row.isSidechain);
    const named = parents.filter(row => row.claudeRequestId);
    const unnamed = parents.filter(row => !row.claudeRequestId);
    const distinctRequests = new Set(named.map(row => row.claudeRequestId)).size > 1;
    const distinctPrompts = unnamed.length > 0 && new Set(parents.map(row =>
      JSON.stringify([row.inputTokens, row.cachedInputTokens, row.cacheCreationTokens]))).size > 1;
    const reused = distinctRequests || distinctPrompts;
    const sharesOrigin = (parent: UsageEvent, copy: UsageEvent) =>
      (parent.timestamp === copy.timestamp || parent.claudeCompletedAt === copy.timestamp) &&
      copySessions(copy).some(session => copySessions(parent).includes(session)) &&
      sameClaudePrompt(parent, copy);
    const matches = (parent: UsageEvent, copy: UsageEvent) =>
      sharesOrigin(parent, copy) &&
      (parent.outputTokens === copy.outputTokens || !!parent.claudeCompletedAt && copy.outputTokens <= 1);
    for (const sidechain of rows.filter(row => row.isSidechain)) {
      const matchingParents = parents.filter(parent => reused ? sharesOrigin(parent, sidechain) : matches(parent, sidechain));
      if (matchingParents.length === 1) replay.add(sidechain);
    }
    for (const parent of named) {
      const copies = unnamed.filter(copy => matches(parent, copy));
      if (copies.length === 1 && named.filter(other => matches(other, copies[0])).length === 1) replay.add(copies[0]);
    }
  }
  return replay.size ? events.filter(event => !replay.has(event)) : events;
}

function normalizeClaudeModelForUsage(
  model: UsageModelNormalization,
  speed: "standard" | "fast" | null,
): { displayModel: string; pricingModel?: string } {
  const fastBaseDisplayModel = stripFastSuffix(model.model);
  const fastBaseOriginalModel = stripFastSuffix(model.pricingModel || model.originalModel);
  if (speed === "fast" || fastBaseDisplayModel || fastBaseOriginalModel) {
    const displayModel = fastBaseDisplayModel || model.model;
    const pricingModel = fastBaseOriginalModel || model.pricingModel || model.originalModel || displayModel;
    return { displayModel: `${displayModel}-fast`, pricingModel };
  }
  return {
    displayModel: model.model,
    ...(model.pricingModel ? { pricingModel: model.pricingModel } : {}),
  };
}

function claudeFastMultiplier(model: string): string | null {
  if (model === "claude-opus-4-6" || model === "claude-opus-4-7") return "6";
  if (model === "claude-opus-4-8") return "2";
  return null;
}

function stripFastSuffix(model: string): string | null {
  return model.endsWith("-fast") ? model.slice(0, -"-fast".length) : null;
}

function normalizeClaudeUsage(usage: Record<string, unknown>): UsageTotals | null {
  const inputTokens = nonNegativeInt(usage.input_tokens);
  const creation = messageIterationCreation(usage.iterations) ?? cacheCreationSplit(usage.cache_creation);
  const created = reportedTokenCount(usage.cache_creation_input_tokens) ?? ((creation?.fiveMinutes ?? 0) + (creation?.oneHour ?? 0));
  const created1h = Math.min(created, creation?.oneHour ?? 0);
  const cachedInputTokens = nonNegativeInt(usage.cache_read_input_tokens);
  const outputTokens = nonNegativeInt(usage.output_tokens);
  const countedTokens = inputTokens + cachedInputTokens + outputTokens + created;
  const totalTokens = nonNegativeInt(usage.total_tokens) || countedTokens;
  if (!Number.isSafeInteger(countedTokens) || !Number.isSafeInteger(totalTokens)) return null;

  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens: 0,
    cacheCreationTokens: created,
    ...(creation ? { cacheCreation5mTokens: created - created1h, cacheCreation1hTokens: created1h } : {}),
    totalTokens,
  };
}

interface CacheCreationSplit {
  fiveMinutes: number;
  oneHour: number;
}

function cacheCreationSplit(value: unknown): CacheCreationSplit | null {
  if (!isRecord(value)) return null;
  const fiveMinutes = value.ephemeral_5m_input_tokens === undefined ? 0 : reportedTokenCount(value.ephemeral_5m_input_tokens);
  const oneHour = value.ephemeral_1h_input_tokens === undefined ? 0 : reportedTokenCount(value.ephemeral_1h_input_tokens);
  return fiveMinutes !== undefined && oneHour !== undefined ? { fiveMinutes, oneHour } : null;
}

function messageIterationCreation(iterations: unknown): CacheCreationSplit | null {
  if (!Array.isArray(iterations)) return null;
  const messages = iterations.filter(value => isRecord(value) && value.type === "message");
  if (!messages.length) return null;
  const total = { fiveMinutes: 0, oneHour: 0 };
  for (const message of messages) {
    const split = isRecord(message) ? cacheCreationSplit(message.cache_creation) : null;
    if (!split) return null;
    total.fiveMinutes += split.fiveMinutes;
    total.oneHour += split.oneHour;
  }
  return total;
}

function messageIterationReportsUsage(iteration: unknown): boolean {
  if (!isRecord(iteration) || iteration.type !== "message") return false;
  const split = cacheCreationSplit(iteration.cache_creation);
  return [iteration.input_tokens, iteration.output_tokens, iteration.cache_creation_input_tokens,
    iteration.cache_read_input_tokens, split?.fiveMinutes, split?.oneHour]
    .some(value => (reportedTokenCount(value) ?? 0) > 0);
}

function reportedTokenCount(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const count = Number(value);
  return Number.isInteger(count) && count >= 0 ? count : undefined;
}

function isZero(value: UsageTotals): boolean {
  return (
    value.inputTokens === 0 &&
    value.cachedInputTokens === 0 &&
    value.outputTokens === 0 &&
    value.reasoningOutputTokens === 0 &&
    value.cacheCreationTokens === 0 &&
    value.totalTokens === 0
  );
}

function nonNegativeInt(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return Math.floor(numeric);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function recordField(value: Record<string, unknown> | null | undefined, key: string): Record<string, unknown> | null {
  const field = value?.[key];
  return isRecord(field) ? field : null;
}

function stringField(value: Record<string, unknown> | null | undefined, key: string): string | null {
  const field = value?.[key];
  return typeof field === "string" && field.trim() ? field.trim() : null;
}

function speedField(value: Record<string, unknown>, key: string): "standard" | "fast" | null {
  const field = value[key];
  return field === "standard" || field === "fast" ? field : null;
}
