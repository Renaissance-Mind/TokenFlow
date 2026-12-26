import { discoverSourceFiles, expandSourcePath, hasSourceDiagnostics, physicalSourcePath, readSourceInput, reportSourceIssue, sourceInputCategory } from "../source-input.js";
import { cachedSource, checkCollectionCancellation } from "../collection-cache.js";
import { appendItems } from "../arrays.js";
import { scanFile, discoveredFile } from "../scan-progress.js";
import fs from "node:fs/promises";
import path from "node:path";
import { makeUsageEvent } from "./ccusage-common.js";
import {
  archivedSqliteSnapshot,
  sourceRoots,
  sqliteRows,
  tableColumns,
} from "./store-io.js";
import type { UsageEvent } from "../types.js";

type Field = number | bigint | Buffer;
type Fields = Map<number, Field[]>;

export function decodeProto(bytes: Buffer): Fields {
  const fields: Fields = new Map();
  let position = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (position >= bytes.length)
        throw new Error("Truncated Antigravity protobuf varint");
      const byte = bytes[position++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) {
        return value;
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (position < bytes.length) {
    const rawTag = varint();
    if (rawTag > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("Invalid Antigravity protobuf tag");
    const tag = Number(rawTag);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (!field) throw new Error("Invalid Antigravity protobuf field");
    let value: Field;
    if (wire === 0) {
      const scalar = varint();
      value =
        scalar <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(scalar) : scalar;
    } else if ([1, 2, 5].includes(wire)) {
      const length = wire === 2 ? Number(varint()) : wire === 1 ? 8 : 4;
      if (position + length > bytes.length)
        throw new Error("Truncated Antigravity protobuf field");
      value = bytes.subarray(position, position + length);
      position += length;
      if (wire !== 2) continue;
    } else
      throw new Error(`Unsupported Antigravity protobuf wire type ${wire}`);
    fields.set(field, [...(fields.get(field) || []), value]);
  }
  return fields;
}

const number = (fields: Fields, key: number) => {
  const value = fields.get(key)?.[0];
  if (typeof value === "bigint")
    throw new Error(`Antigravity field ${key} exceeds safe integer range`);
  return typeof value === "number" ? value : 0;
};
const bytes = (fields: Fields, key: number) =>
  fields.get(key)?.find(Buffer.isBuffer) as Buffer | undefined;
const text = (fields: Fields, key: number) =>
  bytes(fields, key)?.toString("utf8").trim() || undefined;
const nested = (fields: Fields, key: number) =>
  decodeProto(bytes(fields, key) || Buffer.alloc(0));
const timestamp = (fields: Fields) =>
  number(fields, 1) > 0
    ? new Date(
        number(fields, 1) * 1000 + Math.floor(number(fields, 2) / 1e6),
      ).toISOString()
    : undefined;

const MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-4-sonnet",
  282: "claude-4-sonnet",
  290: "claude-4-opus",
  291: "claude-4-opus",
  333: "claude-4.5-sonnet",
  334: "claude-4.5-sonnet",
  340: "claude-4.5-haiku",
  341: "claude-4.5-haiku",
  342: "gpt-oss-120b-medium",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1264: "gemini-3.6-flash-high",
  1401: "claude-opus-5-5-medium",
  1402: "claude-opus-5-5",
  1427: "gemini-4-carbon-high",
  1525: "gemini-4-hydrogen-high",
  1526: "gemini-4-hydrogen-medium",
  1527: "gemini-4-hydrogen-low",
  1528: "gemini-4-hydrogen-xhigh",
  1530: "gemini-4-hydrogen-tiered-high",
  1532: "gemini-4-neon-high",
  1533: "gemini-4-neon-medium",
  1535: "gemini-4-neon-xhigh",
  1537: "gemini-pro-orchestrator-neon",
  1669: "gemini-flash-worker-agy",
  1050: "gemini-3.1-flash-lite",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1016: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1020: "gemini-3.5-flash-medium",
};

function modelName(id: number): string | undefined {
  return id
    ? MODEL_IDS[id] ||
        (id >= 1000
          ? `model_placeholder_m${id - 1000}`
          : `antigravity-model-${id}`)
    : undefined;
}

function normalizeModel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const placeholder = /^model_placeholder_m(\d+)$/i.exec(raw);
  if (placeholder) return modelName(Number(placeholder[1]) + 1000);
  const effort = /^(gemini (?:3\.[5678] flash|[4-9][\w. -]*)) \((low|medium|high|xhigh)\)$/i.exec(raw);
  const extraLow = /^gemini 3\.5 flash \(extra low\)$/i.test(raw);
  const name = extraLow ? "gemini-3.5-flash-extra-low" : effort ? `${effort[1]}-${effort[2]}` : raw.split("(")[0].trim();
  const cleaned = name.toLowerCase().replaceAll(" ", "-");
  const aliases: Record<string, string> = {
    "gemini-pro-default": "gemini-3.1-pro",
    "gemini-pro-agent": "gemini-3.1-pro",
    "gemini-3.1-pro-high": "gemini-3.1-pro",
    "gemini-3.1-pro-low": "gemini-3.1-pro",
    "gemini-3-flash-agent": "gemini-3.5-flash-high",
    "gemini-3-flash-agent-a": "gemini-3.5-flash-high",
    "gemini-3-flash-agent-b": "gemini-3.5-flash-high",
    "gemini-3-flash-a": "gemini-3.5-flash-high",
    "gemini-3-flash-b": "gemini-3.5-flash-high",
    "gemini-3-flash-c": "gemini-3-flash-preview",
    "gemini-3-flash": "gemini-3-flash-preview",
    "gemini-3.5-flash-low": "gemini-3.5-flash-medium",
  };
  return aliases[cleaned] || cleaned.replace(/-thinking$/, "");
}

function nativeModel(backend: string | undefined, label: string | undefined): string | undefined {
  const name = backend && !/^model_placeholder_m\d+$/i.test(backend) ? normalizeModel(backend) : undefined;
  const display = label && !/^model_placeholder_m\d+$/i.test(label) ? normalizeModel(label) : undefined;
  if (name && display?.startsWith(name + "-") && /-(low|medium|high|xhigh)$/.test(display)) return display;
  return name || display;
}

interface Metadata {
  model?: string;
  modelId?: number;
  nativeModel?: string;
  time?: string;
  provider: number;
  usages: Fields[];
  primaryUsage?: Fields;
  stepIndices: string[];
  index?: string;
  step?: boolean;
}
export function parseAntigravityMetadata(hex: string, step: boolean): Metadata {
  const root = decodeProto(Buffer.from(hex, "hex"));
  const fields = step ? root : nested(root, 1);
  if (!step && !bytes(root, 1))
    throw new Error("Antigravity metadata has no chat model");
  const info = step ? nested(fields, 24) : fields;
  const usage = bytes(fields, step ? 9 : 4);
  const retries = (fields.get(step ? 28 : 17) || [])
    .filter(Buffer.isBuffer)
    .map((retry) => bytes(decodeProto(retry), 2))
    .filter((retry): retry is Buffer => !!retry);
  const primary = usage ? decodeProto(usage) : undefined;
  const attempts = retries.map(decodeProto);
  // Retry lists include one primary mirror; every other attempt remains billable.
  if (primary) {
    const mirror = attempts.findIndex(retry => [1, 2, 3, 4, 5, 9, 10].every(field => number(primary, field) === number(retry, field))
      && [7, 11, 12].every(field => !text(retry, field) || text(retry, field) === text(primary, field)));
    if (mirror >= 0) attempts.splice(mirror, 1);
  }
  const modelId = number(info, step ? 1 : 3) || undefined;
  const backend = text(info, step ? 12 : 19);
  const label = text(info, step ? 8 : 21);
  const native = nativeModel(backend, label);
  return {
    modelId,
    nativeModel: native,
    model: native || normalizeModel(backend || label) || modelName(modelId || 0),
    time: step
      ? timestamp(nested(fields, bytes(fields, 8) ? 8 : 1))
      : timestamp(nested(nested(fields, 9), 4)),
    provider: step ? number(info, 7) : 0,
    usages: [...(primary ? [primary] : []), ...attempts],
    primaryUsage: primary,
    stepIndices: step ? [] : stepIndices(root),
  };
}

function stepIndices(root: Fields): string[] {
  const indices: string[] = [];
  const add = (value: bigint) => { if (value <= 0x7fffffffffffffffn) indices.push(String(value)); };
  for (const value of root.get(2) || []) {
    if (!Buffer.isBuffer(value)) { add(BigInt(value)); continue; }
    let current = 0n, shift = 0n;
    for (const byte of value) {
      current |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) { add(current); current = 0n; shift = 0n; }
      else { shift += 7n; if (shift >= 70n) break; }
    }
  }
  return indices;
}

interface IdentifiedUsage {
  event: UsageEvent;
  identities: string[];
  rank: number;
}
export function mergeAntigravityUsage(rows: IdentifiedUsage[]): UsageEvent[] {
  const slots: Array<IdentifiedUsage | null> = [];
  const indexes = new Map<string, number>();
  for (const row of rows) {
    const matches = [
      ...new Set(
        row.identities
          .map((id) => indexes.get(id))
          .filter((index): index is number => index !== undefined),
      ),
    ].sort((a, b) => a - b);
    const index = matches[0] ?? slots.length;
    // A merge must never mutate the records retained by the file cache.
    const target = slots[index] || { ...row, event: { ...row.event }, identities: row.identities.slice() };
    const duplicates = matches.length ? [...matches.slice(1).map((i) => slots[i]!), row] : [];
    for (const duplicate of duplicates) {
      for (const key of [
        "inputTokens",
        "cachedInputTokens",
        "cacheCreationTokens",
        "outputTokens",
        "reasoningOutputTokens",
      ] as const)
        target.event[key] = Math.max(target.event[key], duplicate.event[key]);
      if (
        duplicate.rank > target.rank ||
        (duplicate.rank === target.rank &&
          duplicate.event.timestamp < target.event.timestamp)
      ) {
        target.event.timestamp = duplicate.event.timestamp;
        target.event.bucketStart = duplicate.event.bucketStart;
        target.rank = duplicate.rank;
      }
      if (modelResolution(duplicate.event.model) > modelResolution(target.event.model)) {
        target.event.model = duplicate.event.model;
        target.event.pricingModel = duplicate.event.pricingModel;
      }
      appendItems(target.identities, duplicate.identities);
    }
    for (const i of matches.slice(1)) slots[i] = null;
    target.event.totalTokens =
      target.event.inputTokens +
      target.event.cachedInputTokens +
      target.event.cacheCreationTokens +
      target.event.outputTokens +
      target.event.reasoningOutputTokens;
    slots[index] = target;
    for (const id of target.identities) indexes.set(id, index);
  }
  return slots
    .filter((row): row is IdentifiedUsage => !!row)
    .map((row) => row.event);
}

function metadataInput(hex: string, step: boolean, file: string): Metadata | null {
  try { return parseAntigravityMetadata(hex, step); }
  catch (error) {
    const category = sourceInputCategory(error);
    if (!hasSourceDiagnostics() || !category) throw error;
    reportSourceIssue(file, category); return null;
  }
}

interface ConversationRoot {
  directory: string;
  slotSubdirectory?: string[];
}

async function conversationRoots(home: string): Promise<ConversationRoot[]> {
  const configured = sourceRoots("ANTIGRAVITY_DATA_DIR", home, []);
  if (configured.length) return Promise.all(configured.map(async root => {
    const nested = path.join(root, "conversations");
    const containsConversations = await readSourceInput(nested, async () => {
      const stat = await fs.stat(physicalSourcePath(nested)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      });
      return stat?.isDirectory() ?? false;
    }, true);
    return { directory: containsConversations ? nested : root };
  }));

  const nodeHome = process.platform === "win32" ? process.env.USERPROFILE || home : home;
  const xdgHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  const roaming = process.env.APPDATA?.trim() || path.join(process.env.USERPROFILE || home, "AppData/Roaming");
  const orcaOverride = process.env.ORCA_USER_DATA_PATH?.trim();
  const t3Override = process.env.T3CODE_HOME?.trim();
  const t3Profile = ["antigravity-acp", "conversations"];
  const roots: ConversationRoot[] = [
    ...[
      ".gemini/antigravity/conversations",
      ".gemini/antigravity-cli/conversations",
      ".gemini/antigravity-ide/conversations",
      ".gemini/antigravity-backup/conversations",
      ".gemini/antigravity-acp/conversations",
      ".config/antigravity/conversations",
    ].map(relative => ({ directory: path.join(home, relative) })),
    { directory: path.join(home, ".t3-showai/userdata/providers/antigravity"), slotSubdirectory: t3Profile },
    { directory: path.join(nodeHome, ".config/antigravity/conversations") },
    { directory: path.join(xdgHome, "antigravity/conversations") },
    { directory: path.join(nodeHome, ".gemini/sessions"), slotSubdirectory: ["conversations"] },
  ];
  const orcaRoots = [path.join(home, "Library/Application Support/orca"), path.join(xdgHome, "orca"), path.join(roaming, "orca")];
  if (orcaOverride) orcaRoots.push(expandSourcePath(orcaOverride, nodeHome));
  for (const root of orcaRoots) roots.push({ directory: path.join(root, "agy-sessions"), slotSubdirectory: ["conversations"] });
  const t3Roots = [path.join(nodeHome, ".t3")];
  if (t3Override) t3Roots.push(expandSourcePath(t3Override.replace(/^~\\/, "~/"), nodeHome));
  for (const root of t3Roots) {
    for (const profile of ["userdata", "dev"]) {
      roots.push({ directory: path.join(root, profile, "providers/antigravity"), slotSubdirectory: t3Profile });
    }
  }
  return [...new Map(roots.map(root => [root.directory, root])).values()];
}

export async function planAntigravity(home: string) {
  const roots = await conversationRoots(home);
  const files: string[] = [];
  const seenFiles = new Set<string>();
  for (const { directory, slotSubdirectory = [] } of roots) {
    const slotParts = (file: string) => path.relative(directory, file).split(path.sep).slice(1);
    const inConversation = (parts: string[]) => parts.slice(0, slotSubdirectory.length)
      .every((segment, index) => segment === slotSubdirectory[index]);
    const discovered = await discoverSourceFiles(directory, file => {
      if (!file.endsWith(".db")) return false;
      if (!slotSubdirectory.length) return true;
      const parts = slotParts(file);
      return parts.length > slotSubdirectory.length && inConversation(parts);
    }, Infinity, {
      seenFiles,
      descend: slotSubdirectory.length ? file => inConversation(slotParts(file)) : undefined,
    });
    discovered.forEach(discoveredFile);
    appendItems(files, discovered);
  }
  return {
    files,
    collect: async () => {
      const parsed: IdentifiedUsage[] = [];
      const warnings: string[] = [], skippedFiles: string[] = [];
      for (const file of files) {
        try {
          const result = await scanFile(file, () => cachedSource("antigravity", [file, file + "-wal"], async () => {
            const parsed: IdentifiedUsage[] = [];
            const stat = await fs.stat(physicalSourcePath(file));
            if (!stat.size) return [];
            const snapshot = await archivedSqliteSnapshot(file);
            try {
              const database = snapshot.path;
              if (!(await tableColumns(database, "gen_metadata")).has("data"))
                throw new Error("Missing Antigravity gen_metadata.data column");
              const generation = (
                await sqliteRows<{
                  hex: string;
                  idx: string;
                }>(
                  database,
                  "SELECT CAST(idx AS TEXT) AS idx, hex(data) AS hex FROM gen_metadata ORDER BY idx;",
                )
              ).flatMap(row => { const meta = metadataInput(row.hex, false, file); return meta ? [{ ...meta, index: row.idx, step: false }] : []; });
              const stepColumns = await tableColumns(database, "steps");
              const steps = stepColumns.has("metadata")
                ? (
                    await sqliteRows<{
                      hex: string;
                    idx: string;
                    }>(
                      database,
                    "SELECT CAST(idx AS TEXT) AS idx, hex(metadata) AS hex FROM steps WHERE metadata IS NOT NULL ORDER BY idx;",
                    )
                ).flatMap(row => { const meta = metadataInput(row.hex, true, file); return meta ? [{ ...meta, index: row.idx, step: true }] : []; })
                : [];
              const trajectoryColumns = await tableColumns(
                database,
                "trajectory_metadata_blob",
              );
              const trajectories = trajectoryColumns.has("data")
                ? await sqliteRows<{
                    hex: string;
                  }>(
                    database,
                    "SELECT hex(data) AS hex FROM trajectory_metadata_blob ORDER BY rowid;",
                  )
                : [];
              const trajectoryTime = trajectories
                .map((row) =>
                  timestamp(nested(decodeProto(Buffer.from(row.hex, "hex")), 2)),
                )
                .find(Boolean);
              const generationModel = [...generation]
                .reverse()
                .find((row) => row.model)?.model;
              const metadata = [...steps, ...generation];
              const names = new Map<number, string | null>();
              for (const row of metadata) {
                if (!row.modelId || !row.nativeModel) continue;
                const prior = names.get(row.modelId);
                names.set(row.modelId, prior === undefined || prior === row.nativeModel ? row.nativeModel : null);
              }
              let currentModel: string | undefined;
              for (const meta of metadata) {
                if (meta === generation[0]) currentModel = undefined;
                currentModel = meta.model || currentModel;
                for (const usage of meta.usages) {
                  const identities = (
                    [
                      [11, "response"],
                      [12, "provider"],
                      [7, "message"],
                    ] as const
                  ).flatMap(([field, name]) =>
                    text(usage, field) ? [`${name}:${text(usage, field)}`] : [],
                  );
                  if (!identities.length && usage === meta.primaryUsage) {
                    const session = path.basename(file, ".db");
                    identities.push(...(meta.step ? [`step:${session}:${meta.index}`]
                      : meta.stepIndices.length ? meta.stepIndices.map(index => `step:${session}:${index}`) : [`gen:${session}:${meta.index}`]));
                  }
                  const output = Math.max(
                    number(usage, 3),
                    number(usage, 10) + number(usage, 9),
                  );
                  const visible = Math.max(
                    number(usage, 10),
                    output - number(usage, 9),
                  );
                  const time =
                    meta.time || trajectoryTime;
                  if (!time) { reportSourceIssue(file, "invalid usage timestamp"); continue; }
                  const event = makeUsageEvent({
                    agent: "antigravity",
                    model:
                      usageModel(usage, meta, names) ||
                      currentModel ||
                      (steps.includes(meta) ? generationModel : undefined) ||
                      "gemini-internal-model",
                    sourcePath: file,
                    sessionId: path.basename(file, ".db"),
                    timestamp: time,
                    inputTokens: number(usage, 2),
                    cachedInputTokens: number(usage, 5),
                    cacheCreationTokens: number(usage, 4),
                    outputTokens: visible,
                    reasoningOutputTokens: output - visible,
                  });
                  if (event)
                    parsed.push({
                      event,
                      identities,
                      rank: meta.time ? 3 : trajectoryTime ? 1 : 0,
                    });
                }
              }
            } finally {
              await snapshot.close();
            }
            return parsed;
          }));
          appendItems(parsed, result);
        } catch (error) {
          checkCollectionCancellation();
          if (!(error instanceof Error) || !(/Antigravity|SQLite|sqlite3/.test(error.message) || ("path" in error && error.path === file))) throw error;
          reportSourceIssue(file, sourceInputCategory(error) || "unreadable Antigravity input");
          warnings.push(`Skipping unreadable Antigravity database '${file}': ${error.message}`);
          skippedFiles.push(file);
        }
      }
      return {
        events: mergeAntigravityUsage(parsed),
        source: {
          agent: "antigravity",
          path: roots.map(root => root.directory).join(","),
          files: files.length,
          exists: files.length > 0,
          ...(warnings.length ? { warnings, skippedFiles } : {}),
        },
      };
    },
  };
}

export async function collectAntigravity(home: string) { return (await planAntigravity(home)).collect(); }

function modelResolution(model: string): number {
  return model === "gemini-internal-model" ? 0 : /^(model_placeholder_m|antigravity-model-)/.test(model) ? 1 : 2;
}
function usageModel(usage: Fields, meta: Metadata, names: Map<number, string | null>): string | undefined {
  const id = number(usage, 1);
  if (!id) return undefined;
  const native = (id === meta.modelId ? meta.nativeModel : undefined) || names.get(id);
  return MODEL_IDS[id] || native || modelName(id);
}
