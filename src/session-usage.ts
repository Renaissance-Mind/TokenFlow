import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { readCollectionSnapshot } from "./collection-cache.js";
import { normalizeServerUrl, readConfig } from "./config.js";
import { collectCodexUsage, collectLocalUsage } from "./file-scan.js";
import { formatCostShare, formatSessionTokens } from "./session-usage-format.js";
import { readPricingCatalog } from "./server-pricing-catalog.js";
import { expandSourcePath, readSourceInput } from "./source-input.js";
import { initialCodexSessionRecord } from "./sources/codex-reader.js";
import { sqliteRows, tableColumns } from "./sources/store-io.js";
import type { UsageEvent } from "./types.js";
import { addUsdStrings, aggregateEvents } from "./usage-buckets.js";
import { usageRange } from "./usage-calendar.js";

export interface SessionUsageOptions {
  days?: number;
  from?: string;
  to?: string;
  timeZone?: string;
}

export interface MultiSessionUsageOptions extends SessionUsageOptions {
  agent?: string;
  allAgents?: boolean;
}

interface ReportTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  unpricedTokens: number;
  costUsd: string | null;
}

interface SessionMetadata {
  sessionId: string | null;
  projectPath: string | null;
  parentSessionId: string | null;
  nickname: string | null;
  title?: string | null;
}

interface ModelCost {
  model: string;
  costUsd: string | null;
  costSharePercent: number | null;
}

export interface SessionRow extends Omit<SessionMetadata, "nickname" | "title">, ReportTotals {
  agent?: string;
  title: string | null;
  models: string[];
  modelCosts: ModelCost[];
  firstUsedAt: string;
  lastUsedAt: string;
}

export interface ProjectRow extends ReportTotals {
  projectPath: string | null;
  sessionCount: number;
  agents?: string[];
}

export interface SessionUsageReport {
  agent: string;
  from: string;
  to: string;
  timeZone: string;
  scannedAt: string;
  totals: ReportTotals;
  skippedLogs: number;
  sessions: SessionRow[];
  projects: ProjectRow[];
}

function emptyTotals(): ReportTotals {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0, unpricedTokens: 0, costUsd: null };
}

function addTotals(totals: ReportTotals, row: ReportTotals): void {
  totals.inputTokens += row.inputTokens;
  totals.cachedInputTokens += row.cachedInputTokens;
  totals.outputTokens += row.outputTokens;
  totals.reasoningOutputTokens += row.reasoningOutputTokens;
  totals.totalTokens += row.totalTokens;
  totals.unpricedTokens += row.unpricedTokens;
  totals.costUsd = addUsdStrings(totals.costUsd ?? undefined, row.costUsd ?? undefined) ?? null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function singleLineTitle(value: string | null): string | null {
  if (!value) return null;
  const cleaned = value.replace(/\s+/gu, " ").trim();
  if (!cleaned || cleaned.startsWith("<local-command") || cleaned.startsWith("<command-name>")) return null;
  return cleaned.length > 96 ? `${cleaned.slice(0, 93)}...` : cleaned;
}

async function codexSessionMetadata(file: string): Promise<SessionMetadata> {
  const row = await readSourceInput(file, () => initialCodexSessionRecord(file), null);
  const payload = record(row?.payload);
  const spawn = record(record(record(payload?.source)?.subagent)?.thread_spawn);
  return {
    sessionId: text(payload?.id) || text(payload?.session_id),
    projectPath: text(payload?.cwd),
    parentSessionId: text(payload?.parent_thread_id) || text(spawn?.parent_thread_id) || text(payload?.forked_from_id),
    nickname: text(payload?.agent_nickname) || text(spawn?.agent_nickname),
  };
}

function claudeParentFromPath(file: string): string | null {
  const parts = file.split(path.sep);
  const subagents = parts.lastIndexOf("subagents");
  if (subagents > 0) {
    const candidate = parts[subagents - 1];
    return candidate && candidate !== "projects" ? candidate : null;
  }
  return null;
}

function extractClaudePromptText(message: Record<string, unknown> | undefined): string | null {
  if (!message || message.role !== "user") return null;
  if (typeof message.content === "string") return singleLineTitle(message.content);
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      const obj = record(part);
      if (obj?.type === "text" && typeof obj.text === "string") {
        const candidate = singleLineTitle(obj.text);
        if (candidate) return candidate;
      }
    }
  }
  return null;
}

async function claudeSessionMetadata(file: string, signal?: AbortSignal): Promise<SessionMetadata> {
  const meta: SessionMetadata = {
    sessionId: null,
    projectPath: null,
    parentSessionId: claudeParentFromPath(file),
    nickname: null,
    title: null,
  };
  let fallbackTitle: string | null = null;
  await readSourceInput(file, async () => {
    const input = createReadStream(file);
    const lines = createInterface({ input, crlfDelay: Infinity });
    let count = 0;
    try {
      for await (const line of lines) {
        signal?.throwIfAborted();
        count += 1;
        let row: Record<string, unknown> | undefined;
        try { row = record(JSON.parse(line)); } catch { continue; }
        if (!row) continue;
        meta.sessionId ??= text(row.sessionId) || text(row.session_id);
        meta.projectPath ??= text(row.cwd);
        const forked = text(record(row.forkedFrom)?.sessionId);
        if (forked && forked !== meta.sessionId) meta.parentSessionId ??= forked;
        if (row.type === "custom-title" || row.type === "summary") {
          meta.title = singleLineTitle(text(row.customTitle) || text(row.summary) || text(row.title)) ?? meta.title;
        }
        if (!fallbackTitle && row.type === "user") {
          fallbackTitle = extractClaudePromptText(record(row.message));
        }
        if (count >= 120 && meta.sessionId && meta.projectPath && (meta.title || fallbackTitle)) break;
      }
    } finally {
      lines.close();
      input.destroy();
    }
  }, undefined);
  meta.title ??= fallbackTitle;
  return meta;
}

async function piSessionMetadata(file: string, signal?: AbortSignal): Promise<SessionMetadata> {
  const meta: SessionMetadata = {
    sessionId: null,
    projectPath: null,
    parentSessionId: null,
    nickname: null,
    title: null,
  };
  await readSourceInput(file, async () => {
    const input = createReadStream(file);
    const lines = createInterface({ input, crlfDelay: Infinity });
    let count = 0;
    try {
      for await (const line of lines) {
        signal?.throwIfAborted();
        count += 1;
        if (!line.includes('"session"') && !line.includes('"title"') && count > 20) continue;
        let row: Record<string, unknown> | undefined;
        try { row = record(JSON.parse(line)); } catch { continue; }
        if (!row) continue;
        if (row.type === "session") {
          meta.sessionId ??= text(row.id);
          meta.projectPath ??= text(row.cwd);
          meta.parentSessionId ??= text(row.parentSession) || text(row.parentSessionId);
        } else if (row.type === "title") {
          meta.title = singleLineTitle(text(row.title)) ?? meta.title;
        }
      }
    } finally {
      lines.close();
      input.destroy();
    }
  }, undefined);
  return meta;
}

async function antigravitySessionMetadata(file: string): Promise<SessionMetadata> {
  const sessionId = path.basename(file, ".db") || null;
  let projectPath: string | null = null;
  await readSourceInput(file, async () => {
    const cols = await tableColumns(file, "trajectory_metadata_blob");
    if (!cols.has("data")) return;
    const rows = await sqliteRows<{ hex: string }>(
      file,
      "SELECT hex(data) AS hex FROM trajectory_metadata_blob ORDER BY rowid LIMIT 4;",
    );
    for (const row of rows) {
      if (!row.hex) continue;
      const decoded = Buffer.from(row.hex, "hex").toString("utf8");
      const match = /file:\/\/\/[^\x00-\x1f"'<>\\\s]+/u.exec(decoded);
      if (match?.[0]) {
        try {
          const candidate = fileURLToPath(match[0]);
          if (path.isAbsolute(candidate)) {
            projectPath = candidate;
            break;
          }
        } catch {
          // ignore malformed file URL
        }
      }
    }
  }, undefined);
  return { sessionId, projectPath, parentSessionId: null, nickname: null, title: null };
}

interface KimiLookup {
  byGroupKey: Map<string, string>;
  bySessionId: Map<string, { projectPath: string | null; title: string | null }>;
}

async function readKimiWorkspaceLookup(kimiFiles: Iterable<string>, signal?: AbortSignal): Promise<KimiLookup> {
  const byGroupKey = new Map<string, string>();
  const bySessionId = new Map<string, { projectPath: string | null; title: string | null }>();
  const roots = new Set<string>();
  for (const file of kimiFiles) {
    const parts = file.split(path.sep);
    const idx = parts.lastIndexOf("sessions");
    if (idx > 0) roots.add(parts.slice(0, idx).join(path.sep) || path.sep);
  }
  for (const root of roots) {
    await readSourceInput(path.join(root, "kimi.json"), async () => {
      const parsed = record(JSON.parse(await fs.readFile(path.join(root, "kimi.json"), "utf8")));
      if (Array.isArray(parsed?.work_dirs)) {
        for (const item of parsed.work_dirs) {
          const wd = record(item);
          const wdPath = text(wd?.path);
          if (!wdPath) continue;
          byGroupKey.set(crypto.createHash("md5").update(wdPath).digest("hex"), wdPath);
          const lastSid = text(wd?.last_session_id);
          if (lastSid && !bySessionId.has(lastSid)) bySessionId.set(lastSid, { projectPath: wdPath, title: null });
        }
      }
    }, undefined);
    for (const [fileName, prop] of [["projects.json", "projects"], ["workspaces.json", "workspaces"]] as const) {
      await readSourceInput(path.join(root, fileName), async () => {
        const parsed = record(JSON.parse(await fs.readFile(path.join(root, fileName), "utf8")));
        const map = record(parsed?.[prop]);
        if (!map) return;
        for (const [groupKey, val] of Object.entries(map)) {
          const rootPath = text(record(val)?.root);
          if (rootPath) byGroupKey.set(groupKey, rootPath);
        }
      }, undefined);
    }
    await readSourceInput(path.join(root, "session_index.jsonl"), async () => {
      const input = createReadStream(path.join(root, "session_index.jsonl"));
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          signal?.throwIfAborted();
          let row: Record<string, unknown> | undefined;
          try { row = record(JSON.parse(line)); } catch { continue; }
          const sid = text(row?.sessionId) || text(row?.id);
          const workDir = text(row?.workDir) || text(row?.cwd);
          const title = singleLineTitle(text(row?.title) || text(row?.name));
          if (sid && (workDir || title)) {
            const prev = bySessionId.get(sid);
            bySessionId.set(sid, {
              projectPath: workDir ?? prev?.projectPath ?? null,
              title: title ?? prev?.title ?? null,
            });
          }
        }
      } finally {
        lines.close();
        input.destroy();
      }
    }, undefined);
  }
  return { byGroupKey, bySessionId };
}

function kimiSessionMetadataFromLookup(file: string, lookup: KimiLookup): SessionMetadata {
  const parts = file.split(path.sep);
  const idx = parts.lastIndexOf("sessions");
  const groupKey = idx >= 0 ? parts[idx + 1] : undefined;
  const sessionDirId = idx >= 0 ? parts[idx + 2] : undefined;
  const bySid = sessionDirId ? lookup.bySessionId.get(sessionDirId) : undefined;
  const projectPath = bySid?.projectPath ?? (groupKey ? lookup.byGroupKey.get(groupKey) ?? null : null);
  return {
    sessionId: sessionDirId ?? null,
    projectPath,
    parentSessionId: null,
    nickname: null,
    title: bySid?.title ?? null,
  };
}

async function jsonHeaderSessionMetadata(file: string): Promise<SessionMetadata> {
  const meta: SessionMetadata = {
    sessionId: null,
    projectPath: null,
    parentSessionId: null,
    nickname: null,
    title: null,
  };
  if (file.endsWith(".settings.json") || (file.endsWith(".json") && !file.endsWith(".jsonl"))) {
    await readSourceInput(file, async () => {
      const content = await fs.readFile(file, "utf8");
      const parsed = record(JSON.parse(content));
      if (!parsed) return;
      meta.sessionId = text(parsed.sessionId) || text(parsed.id);
      meta.projectPath = text(parsed.cwd) || text(parsed.workingDirectory) || text(parsed.projectRoot) || text(parsed.projectPath) || text(parsed.workspace);
      meta.title = singleLineTitle(text(parsed.title) || text(parsed.name) || text(parsed.summary));
    }, undefined);
  }
  return meta;
}

async function readSqliteSessionTableMetadata(dbFiles: Iterable<string>): Promise<Map<string, SessionMetadata>> {
  const out = new Map<string, SessionMetadata>();
  for (const file of dbFiles) {
    if (!/\.(?:db|sqlite|sqlite3)$/u.test(file)) continue;
    await readSourceInput(file, async () => {
      const sessionCols = await tableColumns(file, "session");
      if (sessionCols.has("id")) {
        const projectCols = await tableColumns(file, "project");
        const worktrees = new Map<string, string>();
        if (projectCols.has("id") && projectCols.has("worktree")) {
          const projRows = await sqliteRows<{ id: string | null; worktree: string | null }>(
            file,
            "SELECT id, worktree FROM project WHERE id IS NOT NULL;",
          );
          for (const p of projRows) {
            const id = text(p.id);
            const wt = text(p.worktree);
            if (id && wt) worktrees.set(id, wt);
          }
        }
        const select = [
          "id",
          sessionCols.has("directory") ? "directory" : "NULL AS directory",
          sessionCols.has("project_id") ? "project_id" : "NULL AS project_id",
          sessionCols.has("parent_id") ? "parent_id" : "NULL AS parent_id",
          sessionCols.has("title") ? "title" : "NULL AS title",
        ].join(", ");
        const rows = await sqliteRows<{
          id: string | null;
          directory: string | null;
          project_id: string | null;
          parent_id: string | null;
          title: string | null;
        }>(file, `SELECT ${select} FROM session WHERE id IS NOT NULL;`);
        for (const r of rows) {
          const id = text(r.id);
          if (!id) continue;
          const dir = text(r.directory) || (text(r.project_id) ? worktrees.get(text(r.project_id)!) ?? null : null);
          out.set(`${file}\0${id}`, {
            sessionId: id,
            projectPath: dir,
            parentSessionId: text(r.parent_id),
            nickname: null,
            title: singleLineTitle(text(r.title)),
          });
        }
      }
      const gooseCols = await tableColumns(file, "sessions");
      if (gooseCols.has("id") && (gooseCols.has("working_dir") || gooseCols.has("description"))) {
        const select = [
          "id",
          gooseCols.has("working_dir") ? "working_dir" : "NULL AS working_dir",
          gooseCols.has("description") ? "description" : gooseCols.has("name") ? "name AS description" : "NULL AS description",
        ].join(", ");
        const rows = await sqliteRows<{
          id: string | null;
          working_dir: string | null;
          description: string | null;
        }>(file, `SELECT ${select} FROM sessions WHERE id IS NOT NULL;`);
        for (const r of rows) {
          const id = text(r.id);
          if (!id) continue;
          out.set(`${file}\0${id}`, {
            sessionId: id,
            projectPath: text(r.working_dir),
            parentSessionId: null,
            nickname: null,
            title: singleLineTitle(text(r.description)),
          });
        }
      }
    }, undefined);
  }
  return out;
}

async function readSessionTitles(file: string, signal?: AbortSignal): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  await readSourceInput(file, async () => {
    const input = createReadStream(file);
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        signal?.throwIfAborted();
        let row: Record<string, unknown> | undefined;
        try { row = record(JSON.parse(line)); } catch { continue; }
        const id = text(row?.id);
        const title = text(row?.thread_name);
        if (id && title) titles.set(id, title);
      }
    } finally {
      lines.close();
      input.destroy();
    }
  }, undefined);
  return titles;
}

function byUsage(a: ReportTotals, b: ReportTotals): number {
  return Number(b.costUsd) - Number(a.costUsd) || b.totalTokens - a.totalTokens;
}

function isBotOnlyAgent(agent: string): boolean {
  return agent === "openclaw" || agent === "hermes";
}

export async function readCodexSessionUsage(options: SessionUsageOptions = {}, signal?: AbortSignal): Promise<SessionUsageReport> {
  return buildSessionUsageReport({ ...options, agent: "codex", allAgents: false }, true, signal);
}

function sessionOptions(options: MultiSessionUsageOptions) {
  const agent = options.agent?.trim() || "all";
  return { ...options, agent, allAgents: agent === "all" };
}

export async function readSessionUsage(options: MultiSessionUsageOptions = {}, signal?: AbortSignal): Promise<SessionUsageReport> {
  const resolved = sessionOptions(options);
  return buildSessionUsageReport(resolved, resolved.agent === "codex" && options.allAgents !== true, signal);
}

async function sessionWindow(options: ReturnType<typeof sessionOptions>, signal?: AbortSignal) {
  const home = process.env.TOKENFLOW_SCAN_HOME || os.homedir();
  const params = new URLSearchParams({ time_zone: options.timeZone || new Intl.DateTimeFormat().resolvedOptions().timeZone });
  if (options.days !== undefined) {
    if (!Number.isInteger(options.days) || options.days < 1) throw new RangeError("Days must be a positive integer");
    params.set("days", String(options.days));
  }
  if (options.from !== undefined) params.set("from", options.from);
  if (options.to !== undefined) params.set("to", options.to);
  const { fromDate, toDate, timeZone, start, end } = usageRange(params, new Date(), 7);
  const codexHome = expandSourcePath(process.env.CODEX_HOME || path.join(home, ".codex"), home);
  const snapshot = await readCollectionSnapshot(home, codexHome);
  const { events, sources } = snapshot?.collection
    ?? (options.agent === "codex" && !options.allAgents
      ? await collectCodexUsage(home, codexHome, signal)
      : await collectLocalUsage(home, undefined, signal));
  signal?.throwIfAborted();

  const matchesAgent = (agent: string) =>
    options.allAgents ? !isBotOnlyAgent(agent) : agent === options.agent;

  const skippedLogs = sources
    .filter(source => matchesAgent(source.agent))
    .reduce((sum, source) => sum + (source.skippedFiles?.length ?? 0), 0);

  const inWindow = (event: UsageEvent) => {
    if (!matchesAgent(event.agent)) return false;
    const at = Date.parse(event.timestamp);
    return at >= start && at <= end;
  };
  return { events, inWindow, fromDate, toDate, timeZone, skippedLogs, codexHome, snapshot };
}

const modelTokenFields = [
  "inputTokens", "cachedInputTokens", "cacheCreationTokens", "cacheCreation1hTokens",
  "outputTokens", "reasoningOutputTokens", "extraTotalTokens", "totalTokens",
] as const;

type ModelTokenRow = Pick<UsageEvent, "agent" | "model"> & Record<typeof modelTokenFields[number], number>;

// Sum the individual events before a mixed-model session loses its token breakdown.
// Do not read titles or include file, project, request or session identifiers.
export async function readModelTokens(options: MultiSessionUsageOptions = {}, signal?: AbortSignal) {
  const { events, inWindow, fromDate, toDate, timeZone, skippedLogs } = await sessionWindow(sessionOptions(options), signal);
  const rows = new Map<string, ModelTokenRow>();
  for (const event of events) {
    if (!inWindow(event)) continue;
    const { agent, model } = event;
    const key = JSON.stringify([agent, model]);
    const row = rows.get(key) ?? {
      agent, model, inputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 0,
      outputTokens: 0, reasoningOutputTokens: 0, extraTotalTokens: 0, totalTokens: 0,
    };
    for (const field of modelTokenFields) row[field] += event[field] ?? 0;
    rows.set(key, row);
  }
  const models = [...rows.values()].sort((a, b) => a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model));
  return { from: fromDate, to: toDate, timeZone, skippedLogs, models };
}

async function buildSessionUsageReport(
  options: MultiSessionUsageOptions & { agent: string; allAgents: boolean },
  legacyCodexShape: boolean,
  signal?: AbortSignal,
): Promise<SessionUsageReport> {
  const { events, inWindow, fromDate, toDate, timeZone, skippedLogs, codexHome, snapshot } = await sessionWindow(options, signal);
  const byFile = new Map<string, { agent: string; file: string; events: UsageEvent[] }>();
  const sqliteFiles = new Set<string>();
  const kimiFiles = new Set<string>();
  for (const event of events) {
    if (!inWindow(event)) continue;
    const fileKey = `${event.agent}\0${event.sourcePath}`;
    const group = byFile.get(fileKey);
    if (group) group.events.push(event);
    else byFile.set(fileKey, { agent: event.agent, file: event.sourcePath, events: [event] });
    if (/\.(?:db|sqlite|sqlite3)$/u.test(event.sourcePath) && event.agent !== "antigravity") {
      sqliteFiles.add(event.sourcePath);
    }
    if (event.agent === "kimi") {
      kimiFiles.add(event.sourcePath);
    }
  }

  const report: SessionUsageReport = {
    agent: legacyCodexShape ? "codex" : options.agent,
    from: fromDate,
    to: toDate,
    timeZone,
    scannedAt: snapshot?.scannedAt ?? new Date().toISOString(),
    totals: emptyTotals(),
    skippedLogs,
    sessions: [],
    projects: [],
  };
  if (!byFile.size) return report;

  const [codexTitles, sqliteMeta, kimiLookup, pricing] = await Promise.all([
    readSessionTitles(path.join(codexHome, "session_index.jsonl"), signal),
    sqliteFiles.size > 0 ? readSqliteSessionTableMetadata(sqliteFiles) : Promise.resolve(new Map<string, SessionMetadata>()),
    kimiFiles.size > 0 ? readKimiWorkspaceLookup(kimiFiles, signal) : Promise.resolve({ byGroupKey: new Map(), bySessionId: new Map() } as KimiLookup),
    readConfig().then(config => readPricingCatalog(normalizeServerUrl(config?.serverUrl))),
  ]);
  const profiles = [...(pricing?.profiles || []), ...(snapshot?.collection.pricingProfiles || [])];
  const groups = new Map<string, { agent: string; metadata: SessionMetadata; events: UsageEvent[] }>();
  const entries = [...byFile.values()];

  for (let offset = 0; offset < entries.length; offset += 16) {
    signal?.throwIfAborted();
    const batch = entries.slice(offset, offset + 16);
    const metadataList = await Promise.all(
      batch.map(async ({ agent, file }) => {
        if (agent === "codex") return codexSessionMetadata(file);
        if (agent === "claude") return claudeSessionMetadata(file, signal);
        if (agent === "pi") return piSessionMetadata(file, signal);
        if (agent === "antigravity") return antigravitySessionMetadata(file);
        if (agent === "kimi") return kimiSessionMetadataFromLookup(file, kimiLookup);
        if (agent === "droid" || agent === "gemini" || agent === "amp") return jsonHeaderSessionMetadata(file);
        return { sessionId: null, projectPath: null, parentSessionId: null, nickname: null, title: null } satisfies SessionMetadata;
      }),
    );

    for (const [index, { agent, file, events: usage }] of batch.entries()) {
      const fileMeta = metadataList[index];
      if (sqliteFiles.has(file)) {
        const bySession = new Map<string | null, UsageEvent[]>();
        for (const ev of usage) {
          const sid = ev.sessionId ?? null;
          const list = bySession.get(sid) || [];
          list.push(ev);
          bySession.set(sid, list);
        }
        for (const [sid, sessionEvents] of bySession) {
          const dbInfo = (sid && sqliteMeta.get(`${file}\0${sid}`)) || undefined;
          const info: SessionMetadata = {
            sessionId: sid,
            projectPath: dbInfo?.projectPath ?? null,
            parentSessionId: dbInfo?.parentSessionId ?? null,
            nickname: null,
            title: dbInfo?.title ?? null,
          };
          const key = legacyCodexShape
            ? (sid ? `session:${sid}` : `file:${file}`)
            : `${agent}\0${sid ? `session:${sid}` : `file:${file}`}`;
          const existing = groups.get(key);
          if (existing) {
            existing.metadata.projectPath ??= info.projectPath;
            existing.metadata.parentSessionId ??= info.parentSessionId;
            existing.metadata.title ??= info.title;
            for (const ev of sessionEvents) existing.events.push(ev);
          } else {
            groups.set(key, { agent, metadata: info, events: [...sessionEvents] });
          }
        }
        continue;
      }

      const distinctSessions = new Set(usage.map(ev => ev.sessionId).filter((id): id is string => Boolean(id)));
      if (!legacyCodexShape && distinctSessions.size > 1) {
        const bySession = new Map<string | null, UsageEvent[]>();
        for (const ev of usage) {
          const sid = ev.sessionId ?? fileMeta.sessionId ?? null;
          const list = bySession.get(sid) || [];
          list.push(ev);
          bySession.set(sid, list);
        }
        for (const [sid, sessionEvents] of bySession) {
          const info: SessionMetadata = {
            sessionId: sid,
            projectPath: fileMeta.projectPath,
            parentSessionId: fileMeta.parentSessionId,
            nickname: fileMeta.nickname,
            title: fileMeta.title ?? null,
          };
          const key = `${agent}\0${sid ? `session:${sid}` : `file:${file}`}`;
          const existing = groups.get(key);
          if (existing) {
            existing.metadata.projectPath ??= info.projectPath;
            existing.metadata.parentSessionId ??= info.parentSessionId;
            existing.metadata.nickname ??= info.nickname;
            existing.metadata.title ??= info.title;
            for (const ev of sessionEvents) existing.events.push(ev);
          } else {
            groups.set(key, { agent, metadata: info, events: [...sessionEvents] });
          }
        }
        continue;
      }

      const info: SessionMetadata = { ...fileMeta };
      info.sessionId ??= usage.find(event => event.sessionId)?.sessionId ?? null;
      const key = legacyCodexShape
        ? (info.sessionId ? `session:${info.sessionId}` : `file:${file}`)
        : `${agent}\0${info.sessionId ? `session:${info.sessionId}` : `file:${file}`}`;
      const group = groups.get(key);
      if (group) {
        group.metadata.projectPath ??= info.projectPath;
        group.metadata.parentSessionId ??= info.parentSessionId;
        group.metadata.nickname ??= info.nickname;
        group.metadata.title ??= info.title;
        for (const event of usage) group.events.push(event);
      } else {
        groups.set(key, { agent, metadata: info, events: [...usage] });
      }
    }
  }

  // Inherit parent session's projectPath within the same agent when a subagent omitted cwd.
  const sessionProjectByAgent = new Map<string, string>();
  for (const { agent, metadata } of groups.values()) {
    if (metadata.sessionId && metadata.projectPath) {
      sessionProjectByAgent.set(`${agent}\0${metadata.sessionId}`, metadata.projectPath);
    }
  }
  for (const { agent, metadata } of groups.values()) {
    if (!metadata.projectPath && metadata.parentSessionId) {
      metadata.projectPath = sessionProjectByAgent.get(`${agent}\0${metadata.parentSessionId}`) ?? null;
    }
  }

  const projects = new Map<string | null, ProjectRow & { agentSet: Set<string> }>();
  for (const { agent, metadata, events: usage } of groups.values()) {
    const { sessionId, projectPath, parentSessionId, nickname } = metadata;
    let first = Infinity, last = -Infinity;
    for (const event of usage) {
      const at = Date.parse(event.timestamp);
      first = Math.min(first, at);
      last = Math.max(last, at);
    }
    const totalsByModel = new Map<string, ReportTotals>();
    for (const bucket of aggregateEvents(usage, profiles)) {
      const modelTotals = totalsByModel.get(bucket.model) ?? emptyTotals();
      addTotals(modelTotals, {
        ...bucket,
        costUsd: bucket.pricingStatus === "priced" || bucket.recordedCostUsd !== undefined ? bucket.cost.totalUsd : null,
        unpricedTokens: bucket.pricingStatus === "unpriced" ? bucket.totalTokens - (bucket.recordedUsage?.totalTokens || 0) : 0,
      });
      totalsByModel.set(bucket.model, modelTotals);
    }
    const totals = emptyTotals();
    for (const modelTotals of totalsByModel.values()) addTotals(totals, modelTotals);
    const pricedUsd = Number(totals.costUsd);
    const modelCosts = Array.from(totalsByModel, ([model, { costUsd }]) => ({
      model, costUsd,
      costSharePercent: costUsd !== null && pricedUsd > 0 ? Number(costUsd) / pricedUsd * 100 : null,
    })).sort((a, b) => Number(b.costUsd ?? -1) - Number(a.costUsd ?? -1) || a.model.localeCompare(b.model));

    const resolvedTitle =
      (agent === "codex" && sessionId ? codexTitles.get(sessionId) : undefined)
      || metadata.title
      || nickname
      || null;

    const row: SessionRow = {
      ...(!legacyCodexShape ? { agent } : {}),
      sessionId,
      projectPath,
      parentSessionId,
      title: resolvedTitle,
      models: [...totalsByModel.keys()].sort(),
      modelCosts,
      firstUsedAt: new Date(first).toISOString(),
      lastUsedAt: new Date(last).toISOString(),
      ...totals,
    };
    report.sessions.push(row);
    const project = projects.get(projectPath) || { projectPath, sessionCount: 0, agentSet: new Set<string>(), ...emptyTotals() };
    project.sessionCount++;
    project.agentSet.add(agent);
    addTotals(project, row);
    projects.set(projectPath, project);
    addTotals(report.totals, row);
  }
  report.sessions.sort((a, b) => byUsage(a, b) || b.lastUsedAt.localeCompare(a.lastUsedAt));
  report.projects = [...projects.values()]
    .map(({ agentSet, ...rest }) => ({
      ...rest,
      ...(!legacyCodexShape ? { agents: [...agentSet].sort() } : {}),
    }))
    .sort(byUsage);
  return report;
}

export function formatSessionUsage(report: SessionUsageReport): string {
  const amount = (row: ReportTotals) => row.costUsd === null ? "—" : `$${row.costUsd}`;
  const tokens = (row: ReportTotals) => formatSessionTokens(row.totalTokens);
  const unpriced = (row: ReportTotals) => row.unpricedTokens ? ` · ${formatSessionTokens(row.unpricedTokens)} unpriced tokens` : "";
  const multi = report.agent !== "codex";
  const headingLabel = report.agent === "all"
    ? "Local coding sessions on this device"
    : report.agent === "codex"
      ? "Codex sessions on this device"
      : `${report.agent} sessions on this device`;
  const emptyLabel = report.agent === "all"
    ? "No recorded local session usage in this range."
    : report.agent === "codex"
      ? "No recorded Codex usage in this range."
      : `No recorded ${report.agent} usage in this range.`;
  const lines = [
    `${headingLabel} · ${report.from} to ${report.to} (${report.timeZone})`,
    `Last collection: ${report.scannedAt}`,
    `${report.sessions.length} sessions · ${tokens(report.totals)} tokens · ${amount(report.totals)} estimated${unpriced(report.totals)}`,
  ];
  if (report.skippedLogs) lines.push(`Logs with skipped records: ${report.skippedLogs}`);
  if (!report.sessions.length) return [...lines, emptyLabel, ""].join("\n");
  lines.push("", "Projects");
  for (const project of report.projects) {
    const agentsTag = multi && project.agents?.length ? ` · [${project.agents.join(", ")}]` : "";
    lines.push(`  ${amount(project)} · ${tokens(project)} tokens · ${project.sessionCount} sessions${agentsTag} · ${JSON.stringify(project.projectPath ?? "Unknown project")}${unpriced(project)}`);
  }
  lines.push("", "Sessions");
  for (const session of report.sessions) {
    const agentPrefix = multi && session.agent ? `[${session.agent}] ` : "";
    const title = session.title ? ` ${JSON.stringify(session.title)}` : "";
    const parent = session.parentSessionId ? ` · parent ${JSON.stringify(session.parentSessionId)}` : "";
    const singleModel = session.modelCosts.length === 1 ? ` · ${JSON.stringify(session.modelCosts[0].model)}` : "";
    lines.push(`  ${amount(session)} · ${tokens(session)} tokens · ${agentPrefix}${JSON.stringify(session.sessionId ?? "Unknown session ID")}${title} · ${JSON.stringify(session.projectPath ?? "Unknown project")}${parent}${singleModel}${unpriced(session)}`);
    if (session.modelCosts.length > 1) {
      if (session.unpricedTokens && Number(session.costUsd) > 0) lines.push("    Shares of priced cost");
      for (const { model, costUsd, costSharePercent } of session.modelCosts) {
        const share = formatCostShare(costSharePercent, costUsd === null ? "unpriced" : "—");
        lines.push(`    ${JSON.stringify(model)}  ${share}`);
      }
    }
  }
  return [...lines, ""].join("\n");
}
