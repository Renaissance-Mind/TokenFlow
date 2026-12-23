import { createReadStream } from "node:fs";
import path from "node:path";
import { Decompress, decompress, type ZstdError } from "fzstd";
import { appendItems } from "../arrays.js";
import { cachedSource } from "../collection-cache.js";
import { discoveredFile, scanFile, scannedBytes } from "../scan-progress.js";
import { physicalSourcePath, readSourceInput, reportSourceIssue } from "../source-input.js";
import type { UsageEvent } from "../types.js";
import {
  baseTotalsFromRecord,
  isRecord,
  makeUsageEvent,
  optionalDecimalString,
  parseJsonlWithParser,
  recordField,
  stringField,
  timestampFromValue,
  type JsonlUsageParser,
  type ParseOptions,
} from "./ccusage-common.js";
import { optionalJson, sqliteRows, storeFiles, tableColumns } from "./store-io.js";

export interface OpenClawParseOptions extends ParseOptions {
  fallbackTimestamp?: string | null;
  sessionId?: string;
  bot?: string | null;
  botName?: string | null;
}

export function openClawBotIdFromPath(filePath: string): string {
  const parts = filePath.split(/[\\/]+/).filter(Boolean);
  for (let i = parts.length - 2; i >= 0; i--) {
    if (parts[i] === "agents" && parts[i + 1]) return parts[i + 1];
  }
  return "main";
}

export async function readOpenClawBotNames(roots: string[]): Promise<Map<string, Map<string, string>>> {
  const byRoot = new Map<string, Map<string, string>>();
  for (const root of roots) {
    const config = await optionalJson(path.join(root, "openclaw.json"));
    const names = new Map<string, string>();
    const agents = recordField(config, "agents");
    const entries = recordField(agents, "entries");
    if (entries) {
      for (const [id, raw] of Object.entries(entries)) {
        const name = isRecord(raw) ? stringField(raw, "name") || stringField(raw, "displayName") || stringField(raw, "title") : null;
        if (id.trim() && name && name !== id.trim()) names.set(id.trim(), name);
      }
    }
    const list = agents?.list;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!isRecord(item)) continue;
        const id = stringField(item, "id");
        const name = stringField(item, "name") || stringField(item, "displayName") || stringField(item, "title");
        if (id && name && name !== id) names.set(id, name);
      }
    }
    byRoot.set(path.resolve(root), names);
  }
  return byRoot;
}

export function resolveOpenClawBotName(
  filePath: string,
  bot: string,
  namesByRoot?: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string | undefined {
  if (!namesByRoot?.size) return undefined;
  const resolved = path.resolve(filePath);
  for (const [root, names] of namesByRoot) {
    if (resolved === root || resolved.startsWith(root + path.sep)) {
      return names.get(bot);
    }
  }
  for (const names of namesByRoot.values()) {
    const found = names.get(bot);
    if (found) return found;
  }
  return undefined;
}

export function parseOpenClawJsonl(jsonl: string, options: OpenClawParseOptions): UsageEvent[] {
  return parseJsonlWithParser(jsonl, createOpenClawJsonlParser(options));
}

export function createOpenClawJsonlParser(options: OpenClawParseOptions, saved?: unknown): JsonlUsageParser {
  const checkpoint = saved as { events: UsageEvent[]; currentModel: string | null } | undefined;
  const events: UsageEvent[] = checkpoint?.events || [];
  const sessionId = options.sessionId || openClawSessionIdFromPath(options.sourcePath);
  const bot = options.bot?.trim() || openClawBotIdFromPath(options.sourcePath);
  const botName = options.botName?.trim() || undefined;
  let currentModel: string | null = checkpoint?.currentModel || null;

  return {
    snapshot: () => ({ events, currentModel }),
    pushLine(line: string): void {
      if (!line.includes("\"model_change\"") && !line.includes("\"model-snapshot\"") && !line.includes("\"usage\"")) {
        return;
      }
      const value = JSON.parse(line) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      const record = value as Record<string, unknown>;

      if (isModelChange(record)) {
        const source = recordField(record, "data") || record;
        currentModel = stringField(source, "modelId") || stringField(source, "model") || currentModel;
        return;
      }

      if (stringField(record, "type") !== "message") return;
      const message = recordField(record, "message");
      if (stringField(message, "role") !== "assistant") return;
      const usage = recordField(message, "usage");
      if (!usage) return;

      const totals = baseTotalsFromRecord(usage, {
        input: "input",
        output: "output",
        cacheRead: "cacheRead",
        cacheCreation: "cacheWrite",
        total: "totalTokens",
      });
      const cost = recordField(usage, "cost");
      const recordedTotal = Number(cost?.total);
      const event = makeUsageEvent({
        agent: "openclaw",
        bot,
        botName,
        model: stringField(message, "modelId") || stringField(message, "model") || currentModel || "unknown",
        sessionId,
        sourcePath: options.sourcePath,
        timestamp: timestampFromValue(message?.timestamp ?? record.timestamp ?? options.fallbackTimestamp),
        ...totals,
        recordedCostUsd: Number.isFinite(recordedTotal) && recordedTotal > 0 ? optionalDecimalString(cost?.total) : undefined,
      });
      if (event) {
        event.messageId = stringField(record, "id") || stringField(message, "id") || undefined;
        events.push(event);
      }
    },

    finish(): UsageEvent[] {
      for (const event of events) {
        event.bot = bot;
        if (botName) event.botName = botName;
        else delete event.botName;
      }
      return events;
    },
  };
}

export async function readOpenClawCompressedJsonlEvents(
  filePath: string,
  options: OpenClawParseOptions,
): Promise<UsageEvent[]> {
  return readSourceInput(
    filePath,
    async () => {
      const parser = createOpenClawJsonlParser(options);
      const stream = createReadStream(physicalSourcePath(filePath));
      const utf8 = new TextDecoder("utf-8", { fatal: true });
      const chunks: Uint8Array[] = [];
      const decoder = new Decompress((chunk) => chunks.push(chunk));
      let consumed = 0;
      let line = "";
      let oversized = false;
      const pushText = (text: string) => {
        let start = 0;
        while (start < text.length) {
          const newline = text.indexOf("\n", start);
          const end = newline < 0 ? text.length : newline;
          if (!oversized) {
            line += text.slice(start, end);
            if (line.length > 16 * 1024 * 1024) {
              line = "";
              oversized = true;
            }
          }
          if (newline < 0) break;
          const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
          if (!oversized && trimmed.trim()) {
            try {
              parser.pushLine(trimmed);
            } catch {
              reportSourceIssue(filePath, "invalid JSON or UTF-8");
            }
          }
          line = "";
          oversized = false;
          start = newline + 1;
        }
      };
      try {
        for await (const raw of stream) {
          const buf = raw as Buffer;
          consumed += buf.byteLength;
          scannedBytes(filePath, consumed);
          decoder.push(buf);
          for (const part of chunks.splice(0)) pushText(utf8.decode(part, { stream: true }));
        }
        try {
          decoder.push(new Uint8Array(), true);
        } catch (error) {
          if ((error as ZstdError).code !== 5) throw error;
        }
        for (const part of chunks.splice(0)) pushText(utf8.decode(part, { stream: true }));
        const tail = utf8.decode();
        if (tail) pushText(tail);
        if (!oversized && line.trim()) {
          const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
          try {
            parser.pushLine(trimmed);
          } catch {
            reportSourceIssue(filePath, "invalid JSON or UTF-8");
          }
        }
      } finally {
        stream.destroy();
      }
      return parser.finish();
    },
    [],
  );
}

function migrationKey(event: UsageEvent): string {
  return [event.sessionId, event.timestamp, event.model, event.inputTokens, event.outputTokens,
    event.cachedInputTokens, event.cacheCreationTokens, event.extraTotalTokens || 0].join("|");
}

export function mergeOpenClawStores(jsonl: UsageEvent[], database: UsageEvent[]): UsageEvent[] {
  const entries = new Map<string, UsageEvent>();
  for (const event of jsonl) {
    const key = `${migrationKey(event)}|${event.recordedCostUsd || ""}`;
    if (!entries.has(key)) entries.set(key, event);
  }
  const ids = new Set<string>();
  const retained: UsageEvent[] = [];
  for (const event of database) {
    const id = event.messageId ? `${event.sessionId}|${event.messageId}` : migrationKey(event);
    if (ids.has(id)) continue;
    ids.add(id);
    for (const [key, old] of entries) {
      if (migrationKey(old) === migrationKey(event) || (event.messageId && old.sessionId === event.sessionId && old.messageId === event.messageId)) entries.delete(key);
    }
    retained.push(event);
  }
  return [...entries.values(), ...retained];
}

function decodeHexBlobText(blobHex: string, forceZstd = false): string | null {
  if (!blobHex) return null;
  const bytes = Buffer.from(blobHex, "hex");
  if (!bytes.length) return null;
  const isZstd =
    forceZstd ||
    (bytes.length >= 4 &&
      bytes[0] === 0x28 &&
      bytes[1] === 0xb5 &&
      bytes[2] === 0x2f &&
      bytes[3] === 0xfd);
  try {
    const raw = isZstd ? decompress(bytes) : bytes;
    return new TextDecoder("utf-8", { fatal: false }).decode(raw);
  } catch {
    return null;
  }
}

function pushArchiveLines(parser: JsonlUsageParser, text: string, fallbackTimestamp?: string | null): void {
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (!trimmed.includes("\"model_change\"") && !trimmed.includes("\"model-snapshot\"") && !trimmed.includes("\"usage\"")) {
      continue;
    }
    if (fallbackTimestamp && !trimmed.includes("\"timestamp\"")) {
      try {
        const value = JSON.parse(trimmed) as unknown;
        if (isRecord(value) && !value.timestamp) {
          value.timestamp = fallbackTimestamp;
          parser.pushLine(JSON.stringify(value));
          continue;
        }
      } catch {
        continue;
      }
    }
    try {
      parser.pushLine(trimmed);
    } catch {
      continue;
    }
  }
}

export async function planOpenClawDatabases(
  roots: string[],
  namesByRoot?: ReadonlyMap<string, ReadonlyMap<string, string>>,
) {
  const configFiles = roots.map((root) => path.join(root, "openclaw.json"));
  configFiles.forEach(discoveredFile);
  const files = (
    await Promise.all(
      roots.map((root) =>
        storeFiles(
          path.join(root, "agents"),
          (file) =>
            path.basename(file) === "openclaw-agent.sqlite" &&
            path.basename(path.dirname(file)) === "agent",
        ),
      ),
    )
  ).flat();
  return {
    files,
    collect: async () => {
      const resolvedNames = namesByRoot ?? (await readOpenClawBotNames(roots));
      const events: UsageEvent[] = [];
      for (const file of files) {
        const bot = openClawBotIdFromPath(file);
        const botName = resolveOpenClawBotName(file, bot, resolvedNames);
        const rootForFile = roots.find((root) => {
          const resolvedRoot = path.resolve(root);
          const resolvedFile = path.resolve(file);
          return resolvedFile === resolvedRoot || resolvedFile.startsWith(resolvedRoot + path.sep);
        });
        const deps = [file, file + "-wal", ...(rootForFile ? [path.join(rootForFile, "openclaw.json")] : [])];
        appendItems(events, await scanFile(file, () => cachedSource("openclaw-db-v2", deps, async () => {
          const activeEvents: UsageEvent[] = [];
          const archiveEvents: UsageEvent[] = [];
          const columns = await tableColumns(file, "transcript_events");
          if (["session_id", "seq", "event_json", "created_at"].every((column) => columns.has(column))) {
            const hasZstd = columns.has("event_zstd");
            const where: string[] = [];
            if (columns.has("message_role")) {
              where.push("COALESCE(message_role, '') NOT IN ('user', 'toolResult')");
            }
            if (columns.has("navigation_custom_type")) {
              where.push("COALESCE(navigation_custom_type, '') != 'openclaw.cache-ttl'");
            }
            const rows = await sqliteRows<{
              session_id: string;
              event_json: string | null;
              event_zstd_hex: string | null;
              created_at: number;
            }>(
              file,
              `SELECT session_id, event_json, ${hasZstd ? "hex(event_zstd)" : "NULL"} AS event_zstd_hex, created_at FROM transcript_events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY session_id, seq;`,
            );
            let session = "";
            let parser: JsonlUsageParser | null = null;
            for (const row of rows) {
              if (session !== row.session_id) {
                if (parser) appendItems(activeEvents, parser.finish());
                session = row.session_id;
                parser = createOpenClawJsonlParser({
                  sourcePath: file,
                  sessionId: session,
                  bot,
                  botName,
                  fallbackTimestamp: timestampFromValue(row.created_at),
                });
              }
              const rawText =
                typeof row.event_json === "string"
                  ? row.event_json
                  : typeof row.event_zstd_hex === "string" && row.event_zstd_hex.length > 0
                    ? decodeHexBlobText(row.event_zstd_hex, true)
                    : null;
              if (rawText === null) {
                if (row.event_json !== null || (typeof row.event_zstd_hex === "string" && row.event_zstd_hex.length > 0)) {
                  reportSourceIssue(file, "invalid JSON usage record");
                }
                continue;
              }
              if (
                !rawText.includes("\"model_change\"") &&
                !rawText.includes("\"model-snapshot\"") &&
                !rawText.includes("\"usage\"")
              ) {
                continue;
              }
              let value: unknown;
              try {
                value = JSON.parse(rawText);
              } catch {
                continue;
              }
              if (!isRecord(value)) {
                reportSourceIssue(file, "invalid JSON usage record");
                continue;
              }
              if (!value.timestamp) value.timestamp = timestampFromValue(row.created_at);
              parser?.pushLine(JSON.stringify(value));
            }
            if (parser) appendItems(activeEvents, parser.finish());
          }

          const archiveColumns = await tableColumns(file, "session_transcript_archives");
          if (archiveColumns.has("session_id") && archiveColumns.has("archive_blob")) {
            const rows = await sqliteRows<{
              session_id: string;
              encoding: string;
              blob_hex: string | null;
              created_at: number | null;
            }>(
              file,
              `SELECT session_id, ${archiveColumns.has("encoding") ? "COALESCE(encoding, '')" : "''"} AS encoding, hex(archive_blob) AS blob_hex, ${archiveColumns.has("created_at") ? "created_at" : "NULL"} AS created_at FROM session_transcript_archives WHERE archive_blob IS NOT NULL;`,
            );
            for (const row of rows) {
              if (!row.blob_hex) continue;
              const text = decodeHexBlobText(row.blob_hex, row.encoding.toLowerCase() === "zstd");
              if (!text) continue;
              const fallbackTimestamp = row.created_at !== null ? timestampFromValue(row.created_at) : null;
              const parser = createOpenClawJsonlParser({
                sourcePath: file,
                sessionId: row.session_id,
                bot,
                botName,
                fallbackTimestamp,
              });
              pushArchiveLines(parser, text, fallbackTimestamp);
              appendItems(archiveEvents, parser.finish());
            }
          }

          const coldColumns = await tableColumns(file, "session_transcript_cold_archive_chunks");
          if (["session_id", "chunk_index", "archive_blob"].every((column) => coldColumns.has(column))) {
            const rows = await sqliteRows<{
              session_id: string;
              chunk_index: number;
              blob_hex: string | null;
            }>(
              file,
              "SELECT session_id, chunk_index, hex(archive_blob) AS blob_hex FROM session_transcript_cold_archive_chunks WHERE archive_blob IS NOT NULL ORDER BY session_id, chunk_index;",
            );
            let session = "";
            let parser: JsonlUsageParser | null = null;
            for (const row of rows) {
              if (!row.blob_hex) continue;
              if (session !== row.session_id) {
                if (parser) appendItems(archiveEvents, parser.finish());
                session = row.session_id;
                parser = createOpenClawJsonlParser({
                  sourcePath: file,
                  sessionId: session,
                  bot,
                  botName,
                });
              }
              const text = decodeHexBlobText(row.blob_hex);
              if (text && parser) pushArchiveLines(parser, text);
            }
            if (parser) appendItems(archiveEvents, parser.finish());
          }

          return archiveEvents.length ? mergeOpenClawStores(archiveEvents, activeEvents) : activeEvents;
        })));
      }
      return { events, files };
    },
  };
}

function isModelChange(record: Record<string, unknown>): boolean {
  return (
    stringField(record, "type") === "model_change" ||
    (stringField(record, "type") === "custom" && stringField(record, "customType") === "model-snapshot")
  );
}

function openClawSessionIdFromPath(filePath: string): string | null {
  const filename = path.basename(filePath);
  const index = filename.indexOf(".jsonl");
  if (index < 0) return filename || null;
  const stem = filename.slice(0, index);
  return stem || filename;
}

export async function collectOpenClawDatabases(roots: string[]) {
  return (await planOpenClawDatabases(roots)).collect();
}
