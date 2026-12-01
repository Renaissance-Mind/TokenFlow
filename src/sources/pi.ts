import { readIncrementalJsonl, type CheckpointParser } from "../incremental-jsonl.js";
import { cachedSource } from "../collection-cache.js";
import { outputTokensForReplay } from "../token-totals.js";
import { scanFile } from "../scan-progress.js";
import path from "node:path";

import {
  baseTotalsFromRecord,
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
import { optionalJson, readStoreLines, storeFiles } from "./store-io.js";

export function parsePiJsonl(
  jsonl: string,
  options: ParseOptions,
): UsageEvent[] {
  return parseJsonlWithParser(jsonl, createPiJsonlParser(options));
}

export function createPiJsonlParser(
  options: ParseOptions & { agent?: AgentSource },
  saved?: unknown,
): JsonlUsageParser {
  const checkpoint = saved as {events:UsageEvent[];sessionId:string|null} | undefined;
  const events: UsageEvent[] = checkpoint?.events || [];
  let sessionId = checkpoint?.sessionId || piSessionIdFromPath(options.sourcePath);

  return {
    snapshot: () => ({ events, sessionId }),
    pushLine(line: string): void {
      if (line.includes('"session"')) {
        const header = JSON.parse(line) as Record<string, unknown>;
        if (header.type === "session") {
          sessionId = stringField(header, "id") || sessionId;
          return;
        }
      }
      if (!line.includes('"usage"') || !line.includes('"message"')) return;
      const value = JSON.parse(line) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      const record = value as Record<string, unknown>;
      const type = stringField(record, "type");
      if (type && type !== "message") return;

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
      const event = makeUsageEvent({
        agent: options.agent || "pi",
        model: stringField(message, "model"),
        sessionId,
        sourcePath: options.sourcePath,
        timestamp: timestampFromValue(record.timestamp),
        ...totals,
        recordedCostUsd: optionalDecimalString(cost?.total),
      });
      if (event) {
        event.messageId = stringField(record, "id") || undefined;
        events.push(event);
      }
    },

    finish(): UsageEvent[] {
      return events;
    },
  };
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
  const planned = await Promise.all(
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
  return {
    files: planned.flatMap((store) => store.files),
    collect: async () => {
      const events: UsageEvent[] = [];
      const sources = [];
      for (const store of planned) {
        const files = store.files;
        const sessions = new Map<
          string,
          {
            events: UsageEvent[];
            replay: UsageEvent[] | null;
            parent?: string;
            time?: string;
          }
        >();
        for (const file of files) {
          const session = await scanFile(file, () => cachedSource("pi", [file], async () => {
            type SessionState = { parser: unknown; links: Array<{ id?: string; parentId?: string }>; parent?: string; time?: string };
            const create = (saved?: unknown): CheckpointParser => {
              const checkpoint = saved as SessionState | undefined;
              const parser = createPiJsonlParser({ sourcePath: file, agent: store.name as AgentSource }, checkpoint?.parser);
              const links = checkpoint?.links || [];
              let parent = checkpoint?.parent, time = checkpoint?.time;
              return {
                pushLine(line) {
                  const row = JSON.parse(line) as Record<string, unknown>;
                  if (row.type === "session") {
                    if (typeof row.parentSession === "string") parent = path.resolve(path.dirname(file), row.parentSession.replace(/^~(?=\/|$)/, home));
                    time = timestampFromValue(row.timestamp) || undefined;
                  } else links.push({ id: stringField(row, "id") || undefined, parentId: stringField(row, "parentId") || undefined });
                  parser.pushLine(line);
                },
                finish: () => parser.finish(),
                snapshot: () => ({ parser: parser.snapshot!(), links, parent, time }),
              };
            };
            const result = await readIncrementalJsonl(file, create, [store.name, home]);
            const state = result.state as SessionState;
            return { events: result.events, replay: piReplayPath(result.events, state.links), parent: state.parent, time: state.time };
          }, [store.name, home]));
          sessions.set(path.resolve(file), session);
        }
        const seen = new Map<string, number>();
        const key = (event: UsageEvent) =>
          [
            event.timestamp,
            event.model,
            event.inputTokens,
            outputTokensForReplay(event),
            event.cachedInputTokens,
            event.cacheCreationTokens,
            event.totalTokens,
            event.recordedCostUsd,
          ].join("|");
        for (const [file, session] of sessions) {
          const ancestry = new Set([file]);
          let ancestor = session.parent;
          let valid = session.replay !== null;
          while (ancestor) {
            if (
              ancestry.has(ancestor) ||
              !sessions.has(ancestor) ||
              sessions.get(ancestor)?.replay === null
            ) {
              valid = false;
              break;
            }
            ancestry.add(ancestor);
            ancestor = sessions.get(ancestor)?.parent;
          }
          const prefix =
            valid && session.parent && session.time
              ? sessions
                  .get(session.parent)
                  ?.replay?.filter(
                    (event) => event.timestamp <= session.time!,
                  ) || []
              : [];
          let index = 0;
          for (const event of session.events) {
            if (prefix[index] && key(event) === key(prefix[index])) {
              index++;
              continue;
            }
            index = prefix.length;
            const identity = `${event.sessionId}|${key(event)}`;
            const previous = seen.get(identity);
            if (previous === undefined) {
              seen.set(identity, events.length);
              events.push(event);
            } else if (event.outputTokens > events[previous].outputTokens) {
              events[previous] = event;
            }
          }
        }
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

function piReplayPath(
  events: UsageEvent[],
  links: Array<{ id?: string; parentId?: string }>,
): UsageEvent[] | null {
  if (links.every((link) => !link.id && !link.parentId)) return events;
  const parents = new Map<string, string | undefined>();
  let leaf: string | undefined;
  for (const link of links) {
    if (!link.id || parents.has(link.id)) return null;
    parents.set(link.id, link.parentId);
    leaf = link.id;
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
  const byId = new Map(
    events
      .filter((event) => event.messageId)
      .map((event) => [event.messageId!, event]),
  );
  const active: UsageEvent[] = [];
  while (leaf) {
    const event = byId.get(leaf);
    if (event) active.push(event);
    leaf = parents.get(leaf);
  }
  return active.reverse();
}

function piSessionIdFromPath(filePath: string): string | null {
  const filename = path.basename(filePath, path.extname(filePath));
  if (!filename) return null;
  return filename.includes("_")
    ? filename.slice(filename.indexOf("_") + 1)
    : filename;
}

export async function collectPiStores(home: string, defaultRoots: string[]) { return (await planPiStores(home, defaultRoots)).collect(); }
