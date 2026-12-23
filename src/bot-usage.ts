import os from "node:os";
import path from "node:path";
import { readCollectionSnapshot } from "./collection-cache.js";
import { normalizeServerUrl, readConfig } from "./config.js";
import { collectLocalUsage } from "./file-scan.js";
import { readPricingCatalog } from "./server-pricing-catalog.js";
import { formatSessionTokens } from "./session-usage-format.js";
import { expandSourcePath } from "./source-input.js";
import { sqliteRows, tableColumns } from "./sources/store-io.js";
import type { UsageEvent } from "./types.js";
import { addUsdStrings, aggregateEvents } from "./usage-buckets.js";
import { usageRange } from "./usage-calendar.js";

export type BotAgentKind = "openclaw" | "hermes";

export interface BotUsageOptions {
  days?: number;
  from?: string;
  to?: string;
  timeZone?: string;
  agent?: BotAgentKind;
  bot?: string;
}

export interface BotUsageTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  unpricedTokens: number;
  costUsd: string | null;
}

export interface BotSummaryRow extends BotUsageTotals {
  agent: BotAgentKind;
  bot: string;
  botName: string | null;
  sessionCount: number;
  models: string[];
  lastUsedAt: string;
}

export interface BotSessionRow extends BotUsageTotals {
  agent: BotAgentKind;
  bot: string;
  botName: string | null;
  sessionId: string | null;
  sessionKey: string | null;
  parentSessionId: string | null;
  title: string | null;
  models: string[];
  firstUsedAt: string;
  lastUsedAt: string;
}

export interface BotUsageReport {
  from: string;
  to: string;
  timeZone: string;
  scannedAt: string;
  totals: BotUsageTotals;
  skippedLogs: number;
  bots: BotSummaryRow[];
  sessions: BotSessionRow[];
}

interface SessionEnrichment {
  title: string | null;
  sessionKey: string | null;
  parentSessionId: string | null;
}

function emptyTotals(): BotUsageTotals {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    unpricedTokens: 0,
    costUsd: null,
  };
}

function addTotals(target: BotUsageTotals, delta: BotUsageTotals): void {
  target.inputTokens += delta.inputTokens;
  target.cachedInputTokens += delta.cachedInputTokens;
  target.outputTokens += delta.outputTokens;
  target.reasoningOutputTokens += delta.reasoningOutputTokens;
  target.totalTokens += delta.totalTokens;
  target.unpricedTokens += delta.unpricedTokens;
  target.costUsd = addUsdStrings(target.costUsd ?? undefined, delta.costUsd ?? undefined) ?? null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function byUsage(a: BotUsageTotals, b: BotUsageTotals): number {
  return b.totalTokens - a.totalTokens || Number(b.costUsd ?? 0) - Number(a.costUsd ?? 0);
}

function isBotAgent(agent: string): agent is BotAgentKind {
  return agent === "openclaw" || agent === "hermes";
}

async function readOpenClawSessionMetadata(dbPaths: Iterable<string>): Promise<Map<string, SessionEnrichment>> {
  const metadata = new Map<string, SessionEnrichment>();
  for (const file of dbPaths) {
    if (path.basename(file) !== "openclaw-agent.sqlite") continue;
    const columns = await tableColumns(file, "session_nodes");
    if (!columns.has("current_session_id")) continue;
    const select = [
      "current_session_id",
      columns.has("session_key") ? "session_key" : "NULL AS session_key",
      columns.has("display_name") ? "display_name" : "NULL AS display_name",
      columns.has("label") ? "label" : "NULL AS label",
      columns.has("parent_session_key") ? "parent_session_key" : "NULL AS parent_session_key",
    ].join(", ");
    const rows = await sqliteRows<{
      current_session_id: string | null;
      session_key: string | null;
      display_name: string | null;
      label: string | null;
      parent_session_key: string | null;
    }>(file, `SELECT ${select} FROM session_nodes WHERE current_session_id IS NOT NULL;`);
    for (const row of rows) {
      const id = text(row.current_session_id);
      if (!id) continue;
      metadata.set(`${file}\0${id}`, {
        title: text(row.display_name) || text(row.label),
        sessionKey: text(row.session_key),
        parentSessionId: text(row.parent_session_key),
      });
      if (!metadata.has(id)) {
        metadata.set(id, {
          title: text(row.display_name) || text(row.label),
          sessionKey: text(row.session_key),
          parentSessionId: text(row.parent_session_key),
        });
      }
    }
  }
  return metadata;
}

async function readHermesSessionMetadata(dbPaths: Iterable<string>): Promise<Map<string, SessionEnrichment>> {
  const metadata = new Map<string, SessionEnrichment>();
  for (const file of dbPaths) {
    if (path.basename(file) !== "state.db") continue;
    const columns = await tableColumns(file, "sessions");
    if (!columns.has("id")) continue;
    const select = [
      "id",
      columns.has("title") ? "title" : "NULL AS title",
      columns.has("parent_session_id") ? "parent_session_id" : "NULL AS parent_session_id",
    ].join(", ");
    const rows = await sqliteRows<{
      id: string | null;
      title: string | null;
      parent_session_id: string | null;
    }>(file, `SELECT ${select} FROM sessions WHERE id IS NOT NULL;`);
    for (const row of rows) {
      const id = text(row.id);
      if (!id) continue;
      metadata.set(`${file}\0${id}`, {
        title: text(row.title),
        sessionKey: null,
        parentSessionId: text(row.parent_session_id),
      });
    }
  }
  return metadata;
}

export async function readBotSessionUsage(
  options: BotUsageOptions = {},
  signal?: AbortSignal,
): Promise<BotUsageReport> {
  const home = process.env.TOKENFLOW_SCAN_HOME || os.homedir();
  const params = new URLSearchParams({
    time_zone: options.timeZone || new Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  if (options.days !== undefined) {
    if (!Number.isInteger(options.days) || options.days < 1) throw new RangeError("Days must be a positive integer");
    params.set("days", String(options.days));
  }
  if (options.from !== undefined) params.set("from", options.from);
  if (options.to !== undefined) params.set("to", options.to);
  const { fromDate, toDate, timeZone, start, end } = usageRange(params, new Date(), 7);
  const codexHome = expandSourcePath(process.env.CODEX_HOME || path.join(home, ".codex"), home);
  const snapshot = await readCollectionSnapshot(home, codexHome);
  const collection = snapshot?.collection ?? (await collectLocalUsage(home, undefined, signal));
  signal?.throwIfAborted();

  let filterAgent = options.agent;
  let filterBot = options.bot?.trim() || undefined;
  if (filterBot && !filterAgent) {
    const colon = filterBot.indexOf(":");
    if (colon > 0) {
      const candidate = filterBot.slice(0, colon);
      if (isBotAgent(candidate)) {
        filterAgent = candidate;
        filterBot = filterBot.slice(colon + 1) || undefined;
      }
    }
  }

  const skippedLogs = collection.sources
    .filter((source) => isBotAgent(source.agent) && (!filterAgent || source.agent === filterAgent))
    .reduce((sum, source) => sum + (source.skippedFiles?.length ?? 0), 0);

  const matchingEvents: UsageEvent[] = [];
  const openclawSources = new Set<string>();
  const hermesSources = new Set<string>();

  for (const event of collection.events) {
    if (!isBotAgent(event.agent)) continue;
    if (filterAgent && event.agent !== filterAgent) continue;
    const bot = event.bot || (event.agent === "openclaw" ? "main" : "default/cli");
    if (filterBot && bot !== filterBot) continue;
    const at = Date.parse(event.timestamp);
    if (!(at >= start && at <= end)) continue;
    matchingEvents.push(event);
    if (event.agent === "openclaw") openclawSources.add(event.sourcePath);
    if (event.agent === "hermes") hermesSources.add(event.sourcePath);
  }

  const report: BotUsageReport = {
    from: fromDate,
    to: toDate,
    timeZone,
    scannedAt: snapshot?.scannedAt ?? new Date().toISOString(),
    totals: emptyTotals(),
    skippedLogs,
    bots: [],
    sessions: [],
  };
  if (!matchingEvents.length) return report;

  const [openclawMeta, hermesMeta, pricing] = await Promise.all([
    readOpenClawSessionMetadata(openclawSources),
    readHermesSessionMetadata(hermesSources),
    readConfig().then((config) => readPricingCatalog(normalizeServerUrl(config?.serverUrl))),
  ]);
  signal?.throwIfAborted();

  const profiles = [...(pricing?.profiles || []), ...collection.pricingProfiles];
  const sessionGroups = new Map<
    string,
    {
      agent: BotAgentKind;
      bot: string;
      botName: string | null;
      sessionId: string | null;
      sourcePath: string;
      events: UsageEvent[];
    }
  >();

  for (const event of matchingEvents) {
    const agent = event.agent as BotAgentKind;
    const bot = event.bot || (agent === "openclaw" ? "main" : "default/cli");
    const key = `${agent}\0${bot}\0${event.sessionId ? `session:${event.sessionId}` : `file:${event.sourcePath}`}`;
    const existing = sessionGroups.get(key);
    if (existing) {
      if (!existing.botName && event.botName) existing.botName = event.botName;
      existing.events.push(event);
    } else {
      sessionGroups.set(key, {
        agent,
        bot,
        botName: event.botName ?? null,
        sessionId: event.sessionId,
        sourcePath: event.sourcePath,
        events: [event],
      });
    }
  }

  const botGroups = new Map<
    string,
    {
      agent: BotAgentKind;
      bot: string;
      botName: string | null;
      sessionCount: number;
      models: Set<string>;
      lastUsedAt: string;
      totals: BotUsageTotals;
    }
  >();

  for (const group of sessionGroups.values()) {
    let first = Infinity;
    let last = -Infinity;
    const models = new Set<string>();
    for (const event of group.events) {
      const at = Date.parse(event.timestamp);
      first = Math.min(first, at);
      last = Math.max(last, at);
      models.add(event.model);
    }
    const totals = emptyTotals();
    for (const bucket of aggregateEvents(group.events, profiles)) {
      addTotals(totals, {
        inputTokens: bucket.inputTokens,
        cachedInputTokens: bucket.cachedInputTokens,
        outputTokens: bucket.outputTokens,
        reasoningOutputTokens: bucket.reasoningOutputTokens,
        totalTokens: bucket.totalTokens,
        costUsd:
          bucket.pricingStatus === "priced" || bucket.recordedCostUsd !== undefined
            ? bucket.cost.totalUsd
            : null,
        unpricedTokens:
          bucket.pricingStatus === "unpriced"
            ? bucket.totalTokens - (bucket.recordedUsage?.totalTokens || 0)
            : 0,
      });
    }
    const enrichment =
      group.agent === "openclaw"
        ? (group.sessionId &&
            (openclawMeta.get(`${group.sourcePath}\0${group.sessionId}`) ||
              openclawMeta.get(group.sessionId))) ||
          undefined
        : (group.sessionId && hermesMeta.get(`${group.sourcePath}\0${group.sessionId}`)) || undefined;

    const firstUsedAt = new Date(first).toISOString();
    const lastUsedAt = new Date(last).toISOString();
    const sessionRow: BotSessionRow = {
      agent: group.agent,
      bot: group.bot,
      botName: group.botName,
      sessionId: group.sessionId,
      sessionKey: enrichment?.sessionKey ?? null,
      parentSessionId: enrichment?.parentSessionId ?? null,
      title: enrichment?.title ?? null,
      models: [...models].sort(),
      firstUsedAt,
      lastUsedAt,
      ...totals,
    };
    report.sessions.push(sessionRow);
    addTotals(report.totals, sessionRow);

    const botKey = `${group.agent}\0${group.bot}`;
    const existingBot = botGroups.get(botKey);
    if (existingBot) {
      existingBot.sessionCount += 1;
      if (!existingBot.botName && group.botName) existingBot.botName = group.botName;
      if (lastUsedAt > existingBot.lastUsedAt) existingBot.lastUsedAt = lastUsedAt;
      for (const m of models) existingBot.models.add(m);
      addTotals(existingBot.totals, sessionRow);
    } else {
      const botTotals = emptyTotals();
      addTotals(botTotals, sessionRow);
      botGroups.set(botKey, {
        agent: group.agent,
        bot: group.bot,
        botName: group.botName,
        sessionCount: 1,
        models: new Set(models),
        lastUsedAt,
        totals: botTotals,
      });
    }
  }

  report.sessions.sort((a, b) => byUsage(a, b) || b.lastUsedAt.localeCompare(a.lastUsedAt));
  report.bots = [...botGroups.values()]
    .map((b) => ({
      agent: b.agent,
      bot: b.bot,
      botName: b.botName,
      sessionCount: b.sessionCount,
      models: [...b.models].sort(),
      lastUsedAt: b.lastUsedAt,
      ...b.totals,
    }))
    .sort((a, b) => byUsage(a, b) || b.lastUsedAt.localeCompare(a.lastUsedAt));

  return report;
}

export function formatBotUsage(report: BotUsageReport): string {
  const amount = (row: BotUsageTotals) => (row.costUsd === null ? "—" : `$${row.costUsd}`);
  const tokens = (row: BotUsageTotals) => formatSessionTokens(row.totalTokens);
  const unpriced = (row: BotUsageTotals) =>
    row.unpricedTokens ? ` · ${formatSessionTokens(row.unpricedTokens)} unpriced tokens` : "";
  const agentName = (agent: BotAgentKind) => (agent === "openclaw" ? "OpenClaw" : "Hermes");

  const lines = [
    `Local bots on this device · ${report.from} to ${report.to} (${report.timeZone})`,
    `Last collection: ${report.scannedAt}`,
    `${report.bots.length} bots · ${report.sessions.length} sessions · ${tokens(report.totals)} tokens · ${amount(report.totals)} estimated${unpriced(report.totals)}`,
  ];
  if (report.skippedLogs) lines.push(`Logs with skipped records: ${report.skippedLogs}`);
  if (!report.bots.length) return [...lines, "No recorded OpenClaw or Hermes bot usage in this range.", ""].join("\n");

  lines.push("", "Bots");
  for (const bot of report.bots) {
    const label = bot.botName && bot.botName !== bot.bot ? `${JSON.stringify(bot.botName)} (${bot.bot})` : JSON.stringify(bot.bot);
    const modelInfo = bot.models.length ? ` · ${bot.models.join(", ")}` : "";
    lines.push(
      `  ${amount(bot)} · ${tokens(bot)} tokens · ${bot.sessionCount} sessions · [${agentName(bot.agent)}] ${label}${modelInfo}${unpriced(bot)}`,
    );
  }

  lines.push("", "Sessions");
  for (const session of report.sessions) {
    const botLabel = session.botName || session.bot;
    const idLabel = JSON.stringify(session.sessionId ?? session.sessionKey ?? "Unknown session");
    const title = session.title ? ` ${JSON.stringify(session.title)}` : "";
    const models = session.models.length ? ` · ${session.models.join(", ")}` : "";
    lines.push(
      `  ${amount(session)} · ${tokens(session)} tokens · [${agentName(session.agent)} · ${botLabel}] ${idLabel}${title}${models}${unpriced(session)}`,
    );
  }
  return [...lines, ""].join("\n");
}
