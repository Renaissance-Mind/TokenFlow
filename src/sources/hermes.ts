import fs from "node:fs/promises";
import path from "node:path";
import type { UsageEvent } from "../types.js";
import {
  makeUsageEvent,
  numberToNonNegativeInt,
  optionalDecimalString,
  timestampFromValue,
} from "./ccusage-common.js";

export interface HermesSessionRow {
  id: string;
  source?: string | null;
  title?: string | null;
  parent_session_id?: string | null;
  model: string;
  billing_provider?: string | null;
  started_at: number | string;
  ended_at?: number | string | null;
  message_count?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  reasoning_tokens?: number | null;
  estimated_cost_usd?: number | null;
  actual_cost_usd?: number | null;
}

export interface HermesStoreTarget {
  dbPath: string;
  profile: string;
}

export function hermesProfileFromPath(sourcePath: string): string {
  const parts = sourcePath.split(/[\\/]+/).filter(Boolean);
  if (parts.length >= 3 && parts[parts.length - 1] === "state.db" && parts[parts.length - 3] === "profiles") {
    return parts[parts.length - 2] || "default";
  }
  return "default";
}

export function formatHermesBot(profile: string | null | undefined, source: string | null | undefined): {
  bot: string;
  botName: string;
} {
  const cleanProfile = (profile || "").trim() || "default";
  const cleanSource = typeof source === "string" && source.trim() ? source.trim().toLowerCase() : "cli";
  return {
    bot: `${cleanProfile}/${cleanSource}`,
    botName: `${cleanProfile} / ${cleanSource}`,
  };
}

export async function discoverHermesStores(roots: string[]): Promise<HermesStoreTarget[]> {
  const targets: HermesStoreTarget[] = [];
  const seen = new Set<string>();
  const multipleRoots = roots.length > 1;

  const addCandidate = async (dbPath: string, profile: string) => {
    const resolved = path.resolve(dbPath);
    if (seen.has(resolved)) return;
    const isFile = await fs
      .stat(dbPath)
      .then((stat) => stat.isFile())
      .catch((error: NodeJS.ErrnoException) => {
        if (error?.code === "ENOENT") return false;
        throw error;
      });
    if (!isFile) return;
    seen.add(resolved);
    targets.push({ dbPath, profile });
  };

  for (const root of roots) {
    const base = path.basename(root);
    const parentBase = path.basename(path.dirname(root));
    const rootProfile =
      parentBase === "profiles"
        ? base || "default"
        : multipleRoots && base && base !== ".hermes"
          ? base
          : "default";
    await addCandidate(path.join(root, "state.db"), rootProfile);

    const profilesDir = parentBase === "profiles" ? path.dirname(root) : path.join(root, "profiles");
    const entries = await fs.readdir(profilesDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
      throw error;
    });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const profileName =
        multipleRoots && rootProfile !== "default" && parentBase !== "profiles"
          ? `${rootProfile}:${entry.name}`
          : entry.name;
      await addCandidate(path.join(profilesDir, entry.name, "state.db"), profileName);
    }
  }

  return targets;
}

export function parseHermesSessionRow(
  row: HermesSessionRow,
  sourcePath = "state.db",
  options?: { profile?: string },
): UsageEvent | null {
  const model = typeof row.model === "string" ? row.model.trim() : "";
  if (!row.id || !model) return null;

  const recordedCostUsd = optionalDecimalString(firstPositive(row.actual_cost_usd, row.estimated_cost_usd));
  const inputTokens = numberToNonNegativeInt(row.input_tokens);
  const outputTokens = numberToNonNegativeInt(row.output_tokens);
  const cachedInputTokens = numberToNonNegativeInt(row.cache_read_tokens);
  const cacheCreationTokens = numberToNonNegativeInt(row.cache_write_tokens);
  const reasoningOutputTokens = Math.min(outputTokens, numberToNonNegativeInt(row.reasoning_tokens));
  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cachedInputTokens === 0 &&
    cacheCreationTokens === 0 &&
    !recordedCostUsd
  ) {
    return null;
  }

  const { bot, botName } = formatHermesBot(options?.profile || hermesProfileFromPath(sourcePath), row.source);
  const event = makeUsageEvent({
    agent: "hermes",
    bot,
    botName,
    model,
    sessionId: row.id,
    sourcePath,
    timestamp: timestampFromValue(row.started_at),
    inputTokens,
    outputTokens: outputTokens - reasoningOutputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    reasoningOutputTokens,
    recordedCostUsd,
  });
  if (event && typeof row.billing_provider === "string" && row.billing_provider.trim()) {
    const provider = row.billing_provider.trim();
    event.pricingModel = model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
  }
  return event;
}

function firstPositive(...values: Array<number | null | undefined>): number | undefined {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return undefined;
}
