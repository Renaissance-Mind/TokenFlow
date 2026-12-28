import { readIncrementalJsonl, type CheckpointParser } from "../incremental-jsonl.js";
import { cachedSource } from "../collection-cache.js";
import { applyTotalTokenFallback, outputTokensForReplay } from "../token-totals.js";
import { scanFile } from "../scan-progress.js";
import { physicalSourcePath, readSourceInput, reportSourceIssue } from "../source-input.js";
import path from "node:path";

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
import type { UsageEvent, AgentSource } from "../types.js";
import fs from "node:fs/promises";
import { optionalJson, storeFiles } from "./store-io.js";

type PiUsageCarrier = "assistant" | "toolResult" | "usage" | "model_usage" | "compaction" | "branch_summary";
const piPricingProviders = new Map([
  ["openai_codex", "openai"],
  ["google", "gemini"],
  ["google_vertex", "vertex_ai"],
  ["google_vertex_ai", "vertex_ai"],
  ["vertex", "vertex_ai"],
  ["vertexai", "vertex_ai"],
]);

interface PiUsageEntry {
  id?: string;
  carrier: PiUsageCarrier;
  timestamp: string;
  sourceTimestamp: string;
  signature: string;
  filledSignature?: string;
  replayCost: string;
  event: UsageEvent | null;
}

interface PiParserState {
  entries: PiUsageEntry[];
  sessionId: string | null;
}

interface PiJsonlParser extends JsonlUsageParser {
  pushRecord(record: Record<string, unknown>): void;
  snapshot(): PiParserState;
}

export function parsePiJsonl(
  jsonl: string,
  options: ParseOptions,
): UsageEvent[] {
  return parseJsonlWithParser(jsonl, createPiJsonlParser(options));
}

export function createPiJsonlParser(
  options: ParseOptions & { agent?: AgentSource },
  saved?: unknown,
): PiJsonlParser {
  const checkpoint = saved as PiParserState | undefined;
  const entries = checkpoint?.entries ?? [];
  let sessionId = checkpoint?.sessionId ?? piSessionIdFromPath(options.sourcePath);

  function pushRecord(record: Record<string, unknown>): void {
    if (record.type === "session") {
      sessionId = stringField(record, "id") ?? sessionId;
      return;
    }
    const entry = piUsageEntry(record, sessionId, options.agent ?? "pi", options.sourcePath);
    if (entry) entries.push(entry);
  }

  return {
    pushRecord,
    snapshot: () => ({ entries, sessionId }),
    pushLine(line) {
      if (!line.includes('"session"') && !line.includes('"usage"') && !line.includes("\\u")) return;
      const record: unknown = JSON.parse(line);
      if (isRecord(record)) pushRecord(record);
    },
    finish: () => entries.flatMap(({ event }) => event ? [event] : []),
  };
}

function piUsageCarrier(type: string | null, role: string | null): PiUsageCarrier | null {
  switch (type) {
    case null:
    case "message": return role === "assistant" || role === "toolResult" ? role : null;
    case "usage":
    case "model_usage":
    case "compaction":
    case "branch_summary": return type;
    default: return null;
  }
}

function piUsageEntry(record: Record<string, unknown>, sessionId: string | null, agent: AgentSource, sourcePath: string): PiUsageEntry | null {
  const message = recordField(record, "message");
  const carrier = piUsageCarrier(stringField(record, "type"), stringField(message, "role"));
  if (!carrier) return null;
  const source = carrier === "assistant" || carrier === "toolResult" ? message! : record;
  const usage = recordField(source, "usage");
  if (!usage && source.usage !== undefined && source.usage !== null) {
    reportSourceIssue(sourcePath, "Pi usage is not an object");
    return null;
  }
  // Oh My Pi fills an assistant's absent usage when it copies the journal.
  if (!usage && carrier !== "assistant") return null;
  const rawTotals = baseTotalsFromRecord(usage, {
    input: "input", output: "output", cacheRead: "cacheRead", cacheCreation: "cacheWrite", total: "totalTokens",
  });
  const totals = applyTotalTokenFallback(rawTotals, rawTotals.totalTokens);
  if (!Number.isSafeInteger(totals.totalTokens)) {
    reportSourceIssue(sourcePath, "invalid Pi token total");
    return null;
  }
  const timestamp = timestampFromValue(record.timestamp);
  const cost = recordField(usage, "cost");
  if (cost && ["total", "input", "output", "cacheRead", "cacheWrite"].some(key =>
    typeof cost[key] === "number" && !Number.isFinite(cost[key]))) {
    reportSourceIssue(sourcePath, "invalid Pi usage cost");
    return null;
  }
  const reportedCost = cost?.total;
  const recordedCostUsd = typeof reportedCost === "number" || typeof reportedCost === "string"
    ? optionalDecimalString(reportedCost) : undefined;
  if (!timestamp) {
    if (totals.totalTokens || Number(recordedCostUsd) > 0) reportSourceIssue(sourcePath, "invalid usage timestamp");
    return null;
  }
  const id = stringField(record, "id") ?? undefined;
  const model = stringField(source, "model");
  const event = makeUsageEvent({ agent, model, sessionId, sourcePath, timestamp, ...totals, recordedCostUsd });
  if (event) {
    if (id) event.messageId = id;
    const provider = stringField(source, "provider")?.trim().toLowerCase().replaceAll("-", "_");
    if (model && provider && provider !== "unknown" && /^[a-z0-9][a-z0-9_.-]*$/.test(provider)) {
      const prefix = piPricingProviders.get(provider) ?? provider;
      const slash = model.indexOf("/");
      const owner = slash > 0 && slash < model.length - 1 ? model.slice(0, slash).toLowerCase().replaceAll("-", "_") : "";
      const directModel = owner === prefix || owner === provider ? model.slice(slash + 1) : model;
      event.pricingModel = `${prefix}/${directModel}`;
    }
  }
  const fillsUsage = carrier === "assistant" &&
    (["input", "output", "cacheRead", "cacheWrite", "totalTokens"].some(key => usage?.[key] === undefined) ||
     ["input", "output", "cacheRead", "cacheWrite", "total"].some(key => cost?.[key] === undefined));
  // The fork copy can fill a missing total using the original cost components.
  const filledCost = fillsUsage && cost && cost.total == null
    ? ["input", "output", "cacheRead", "cacheWrite"].reduce((sum, key) => sum + (typeof cost[key] === "number" ? cost[key] : 0), 0)
    : 0;
  // Pi uses the timestamp written in the journal as part of the call identity.
  const sourceTimestamp = typeof record.timestamp === "string" ? record.timestamp : timestamp;
  const signatureFor = (counts: typeof totals) => JSON.stringify([model, counts.inputTokens, outputTokensForReplay(counts),
    counts.cachedInputTokens, counts.cacheCreationTokens, counts.totalTokens]);
  const orchestration = recordField(usage, "orchestration");
  const extra = fillsUsage && usage?.totalTokens == null
    ? ["input", "cacheRead", "output"].reduce((sum, key) => {
      const value = orchestration?.[key];
      return sum + (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);
    }, 0) : 0;
  const filledSignature = extra && Number.isSafeInteger(totals.totalTokens + extra)
    ? signatureFor(applyTotalTokenFallback(totals, totals.totalTokens + extra)) : undefined;
  return { id, carrier, timestamp, sourceTimestamp, signature: signatureFor(totals), filledSignature,
    replayCost: recordedCostUsd ?? optionalDecimalString(filledCost) ?? "0", event };
}

export async function planPiStores(home: string, defaultRoots: string[]) {
  const stores: Array<{
    name: string;
    roots: string[];
  }> = [{ name: "pi", roots: defaultRoots }];
  let config: Record<string, unknown> | null = null;
  for (const file of [
    path.join(process.cwd(), ".ccusage", "ccusage.json"),
    path.join(home, ".config", "claude", "ccusage.json"),
    path.join(home, ".claude", "ccusage.json"),
  ]) {
    config = await optionalJson(file);
    if (config) break;
  }
  const pi = recordField(config, "pi");
  const defaults = recordField(pi, "defaults");
  if (
    !process.env.PI_AGENT_DIR?.trim() &&
    typeof defaults?.piPath === "string"
  ) {
    stores[0].roots = [];
    for (const candidate of defaults.piPath
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)) {
      const stat = await fs
        .stat(candidate)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      if (stat?.isDirectory()) stores[0].roots.push(candidate);
    }
  }
  const reserved = new Set([
    "codex",
    "claude",
    "gemini",
    "opencode",
    "kimi",
    "qwen",
    "amp",
    "codebuff",
    "droid",
    "goose",
    "hermes",
    "kilo",
    "openclaw",
    "pi",
    "dsh",
    "grok",
    "zcode",
    "antigravity",
    "unknown",
  ]);
  const names = new Set(reserved);
  const canonical = await Promise.all(
    stores[0].roots.map((root) => fs.realpath(root)),
  );
  for (const raw of Array.isArray(pi?.stores) ? pi.stores : []) {
    if (!raw || typeof raw !== "object")
      throw new Error("Invalid ccusage Pi store");
    const store = raw as Record<string, unknown>;
    if (
      typeof store.name !== "string" ||
      !/^[a-z][a-z0-9_-]{0,31}$/.test(store.name) ||
      names.has(store.name) ||
      typeof store.path !== "string"
    )
      throw new Error("Invalid or duplicate ccusage Pi store name/path");
    names.add(store.name);
    const roots: string[] = [];
    for (const item of store.path
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)) {
      const root = await fs
        .realpath(item.replace(/^~(?=\/|$)/, home))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      if (!root) continue;
      if (
        canonical.some(
          (old) =>
            root === old ||
            root.startsWith(`${old}${path.sep}`) ||
            old.startsWith(`${root}${path.sep}`),
        )
      )
        throw new Error("Overlapping ccusage Pi store paths");
      canonical.push(root);
      roots.push(root);
    }
    stores.push({ name: store.name, roots });
  }
  const discovered = await Promise.all(
    stores.map(async (store) => {
      const files = (
        await Promise.all(
          store.roots.map((root) =>
            storeFiles(
              root,
              (file) =>
                file.endsWith(".jsonl") &&
                !file.split(path.sep).includes("subagent-artifacts"),
            ),
          ),
        )
      ).flat();
      return { ...store, files };
    }),
  );
  const owners = new Map<string, { store: string; file: string }>();
  const journalStores = await Promise.all(discovered.map(async store => {
    const entries = await Promise.all(store.files.map(async file => ({
      file,
      stat: await readSourceInput(file, () => fs.stat(physicalSourcePath(file), { bigint: true }), null),
    })));
    return { ...store, entries };
  }));
  const planned = journalStores.map(store => {
    const files: string[] = [];
    const aliases = new Map<string, string>();
    for (const { file, stat } of store.entries) {
      const absolute = path.resolve(file);
      const key = stat?.ino ? `${stat.dev}:${stat.ino}` : absolute;
      const owner = owners.get(key);
      if (owner && owner.store !== store.name) {
        throw new Error(`Pi stores "${owner.store}" and "${store.name}" share a transcript`);
      }
      if (owner) aliases.set(absolute, owner.file);
      else {
        owners.set(key, { store: store.name, file: absolute });
        files.push(file);
      }
    }
    return { name: store.name, roots: store.roots, files, aliases };
  });
  return {
    // Retain alias paths in source coverage so a previous scan can clear their duplicate usage.
    files: discovered.flatMap((store) => store.files),
    collect: async () => {
      const events: UsageEvent[] = [];
      const sources = [];
      for (const store of planned) {
        const files = store.files;
        const sessions = new Map<string, PiSession>();
        for (const file of files) {
          const session = await scanFile(file, () => cachedSource(
            "pi", [file], () => readPiSession(file, store.name as AgentSource), store.name,
          ));
          sessions.set(path.resolve(file), session);
        }
        const parents = piParents(sessions, home, store.aliases);
        const reported: ReportedPiUsage[] = [];
        for (const [file, session] of sessions) {
          const ancestry = new Set([file]);
          let ancestor = parents.get(file);
          let valid = session.replayRoots !== null;
          while (ancestor !== undefined) {
            if (
              ancestry.has(ancestor) ||
              sessions.get(ancestor)?.replayRoots === null
            ) {
              valid = false;
              break;
            }
            ancestry.add(ancestor);
            ancestor = parents.get(ancestor);
          }
          const parentFile = parents.get(file);
          const parent = valid && parentFile ? sessions.get(parentFile) : undefined;
          const forkAt = session.header?.timestamp;
          const copied = parent && forkAt ? piReplayPrefix(session, parent, forkAt) : 0;
          const fileIds = new Set(session.entryIds);
          for (const entry of session.entries.slice(copied)) {
            if (!entry.event) continue;
            const event = entry.event;
            const usage = JSON.stringify([event.sessionId, entry.carrier, entry.sourceTimestamp, entry.signature, event.pricingModel, event.recordedCostUsd]);
            reported.push({ event, usage, fileIds });
          }
        }
        appendPiUsage(events, reported);
        sources.push({
          agent: store.name,
          path: store.roots.join(","),
          files: files.length,
          exists: store.roots.length > 0,
        });
      }
      return { events, sources };
    },
  };
}

interface PiEntryLink {
  id?: string;
  parentId?: string;
  discardedUsage?: boolean;
  discardedEntryId?: string;
}

interface PiSessionHeader {
  id: string | null;
  parent: string | null;
  timestamp: string | null;
  inheritedThrough: string | null;
}

interface PiReplayState {
  parser?: PiParserState;
  leading: boolean;
  links: PiEntryLink[];
  header?: PiSessionHeader;
  inherited?: number;
  legacyBoundary?: number;
}

interface PiSession {
  entries: PiUsageEntry[];
  entryIds: string[];
  replayRoots: string[] | null;
  replacedEntries: Array<[string, string]>;
  header?: PiSessionHeader;
  inherited: number;
}

interface ReportedPiUsage {
  event: UsageEvent;
  usage: string;
  fileIds: Set<string>;
}

function appendPiUsage(events: UsageEvent[], records: ReportedPiUsage[]): void {
  const journalIds = new Map<string, Set<string>>();
  for (const { event, usage } of records) {
    if (!event.messageId) continue;
    const ids = journalIds.get(usage) ?? new Set<string>();
    ids.add(event.messageId);
    journalIds.set(usage, ids);
  }
  const seen = new Map<string, number>();
  for (const { event, usage, fileIds } of records) {
    // A migrated copy is identifiable only if the other journal added an ID.
    const identified = journalIds.get(usage);
    if (!event.messageId && identified && [...identified].some(id => !fileIds.has(id))) continue;
    const identity = JSON.stringify([usage, event.messageId]);
    const previous = seen.get(identity);
    if (previous === undefined) {
      seen.set(identity, events.length);
      events.push(event);
    } else if (event.outputTokens > events[previous].outputTokens) {
      events[previous] = event;
    }
  }
}

async function readPiSession(file: string, agent: AgentSource): Promise<PiSession> {
  const create = (saved?: unknown): CheckpointParser => {
    const state: PiReplayState = (saved as PiReplayState | undefined) ?? { leading: true, links: [] };
    const parser = createPiJsonlParser({ sourcePath: file, agent }, state.parser);
    const entries = parser.snapshot().entries;
    return {
      pushLine(line) {
        const row: unknown = JSON.parse(line);
        if (!isRecord(row) || row.type === "title") return;
        if (state.leading && row.type === "session") {
          state.header = {
            id: stringField(row, "id"),
            parent: stringField(row, "parentSession"),
            timestamp: timestampFromValue(row.timestamp),
            inheritedThrough: stringField(row, "inheritedThroughEntryId"),
          };
        }
        state.leading = false;
        parser.pushRecord(row);
        if (row.type === "session") return;
        const id = stringField(row, "id") ?? undefined;
        const link: PiEntryLink = { id, parentId: stringField(row, "parentId") ?? undefined };
        if (row.type === "model_usage" && row.purpose === "discarded-turn") link.discardedUsage = true;
        if (row.type === "branch_summary") {
          const details = recordField(row, "details");
          if (details?.kind === "discarded-entry-branch") {
            link.discardedEntryId = stringField(details, "discardedEntryId") ?? undefined;
          }
        }
        state.links.push(link);
        if (id && id === state.header?.inheritedThrough && state.inherited === undefined) {
          state.inherited = entries.length;
        }
        if (row.type === "custom" && row.customType === "tan-fork-boundary") {
          state.legacyBoundary = entries.length;
        }
      },
      finish: () => parser.finish(),
      snapshot: () => ({ ...state, parser: parser.snapshot() }),
    };
  };
  const { state } = await readIncrementalJsonl(file, create, agent);
  const { parser, header, links, inherited, legacyBoundary } = state as PiReplayState;
  const replacedEntries: Array<[string, string]> = [];
  for (let index = 1; index < links.length; index++) {
    const replacement = links[index - 1], marker = links[index];
    if (replacement.discardedUsage && replacement.id && marker.discardedEntryId && replacement.parentId === marker.parentId) {
      replacedEntries.push([marker.discardedEntryId, replacement.id]);
    }
  }
  return {
    entries: parser?.entries ?? [],
    entryIds: links.flatMap(({ id }) => id ? [id] : []),
    replayRoots: piReplayRoots(links),
    replacedEntries,
    header,
    inherited: (header?.inheritedThrough ? inherited : legacyBoundary) ?? 0,
  };
}

function piParents(sessions: ReadonlyMap<string, PiSession>, home: string, aliases: ReadonlyMap<string, string>): Map<string, string> {
  const byId = new Map<string, string | null>();
  for (const [file, session] of sessions) {
    const id = session.header?.id;
    if (id) byId.set(id, byId.has(id) ? null : file);
  }
  const parents = new Map<string, string>();
  for (const [file, session] of sessions) {
    const parent = session.header?.parent;
    if (!parent) continue;
    const resolved = path.resolve(path.dirname(file), parent.replace(/^~(?=\/|$)/, home));
    const id = /^[^/\\]+$/.test(parent) ? byId.get(parent) : undefined;
    const parentFile = sessions.has(resolved) ? resolved : aliases.get(resolved) ?? id;
    if (parentFile) parents.set(file, parentFile);
  }
  return parents;
}

function piReplayPrefix(session: PiSession, parent: PiSession, forkAt: string): number {
  // A shared root establishes that journal IDs belong to the copied history.
  const sharedRoot = parent.replayRoots?.some(id => session.replayRoots?.includes(id));
  const originals = sharedRoot ? new Map(parent.entries.flatMap(entry => entry.id ? [[entry.id, entry] as const] : [])) : null;
  const replaced = new Map(parent.replacedEntries);
  let copied = 0;
  for (const copy of session.entries) {
    const replacement = originals && copy.id ? replaced.get(copy.id) : undefined;
    const original = originals
      ? (copy.id ? originals.get(copy.id) : undefined) ?? (replacement ? originals.get(replacement) : undefined)
      : parent.entries[copied];
    if (!original || original.timestamp > forkAt || original.timestamp !== copy.timestamp ||
        (original.filledSignature ?? original.signature) !== (copy.filledSignature ?? copy.signature)) break;
    const replacedTurn = replacement && original.id === replacement && original.carrier === "model_usage" && copy.carrier === "assistant";
    if (original.carrier !== copy.carrier && !replacedTurn) break;
    if (copied >= session.inherited && original.replayCost !== copy.replayCost) break;
    copied++;
  }
  return copied;
}

function piReplayRoots(links: PiEntryLink[]): string[] | null {
  if (links.every((link) => !link.id && !link.parentId)) return [];
  const parents = new Map<string, string | undefined>();
  for (const { id, parentId } of links) {
    if (!id || parents.has(id)) return null;
    parents.set(id, parentId);
  }
  const validated = new Set<string>();
  for (const start of parents.keys()) {
    const lineage = new Set<string>();
    let id: string | undefined = start;
    while (id && !validated.has(id)) {
      if (!parents.has(id) || lineage.has(id)) return null;
      lineage.add(id);
      id = parents.get(id);
    }
    for (const key of lineage) validated.add(key);
  }
  return [...parents].flatMap(([id, parentId]) => parentId ? [] : [id]);
}

function piSessionIdFromPath(filePath: string): string | null {
  const filename = path.basename(filePath, path.extname(filePath));
  if (!filename) return null;
  return filename.includes("_")
    ? filename.slice(filename.indexOf("_") + 1)
    : filename;
}

export async function collectPiStores(home: string, defaultRoots: string[]) { return (await planPiStores(home, defaultRoots)).collect(); }
