import { syncSourceUsage } from "./source-sync.js";
import { publishLocalCache } from "./local-cache.js";
import type { ScanProgress } from "./scan-progress.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { lock } from "proper-lockfile";
import { normalizeServerUrl, readConfig, tokenUsageDir, writeConfig } from "./config.js";
import { collectLocalUsage, type CollectionResult } from "./file-scan.js";
import { refreshPricingCatalog } from "./server-pricing-catalog.js";
import { aggregateEvents } from "./usage-buckets.js";
import type { UsageBucket } from "./types.js";

export interface SyncResult {
  events: number;
  collection: CollectionResult;
  buckets: UsageBucket[];
  sources: CollectionResult["sources"];
  uploaded: number;
  updated: number;
  lastSyncAt: string;
  warning?: string;
}
export interface SyncOptions {
  signal?: AbortSignal;
  serverUrl?: string;
  home?: string;
  onProgress?: (progress: ScanProgress) => void;
  onPhase?: (phase: "scan" | "pricing" | "upload") => void;
  onCollected?: (collection: CollectionResult) => Promise<void>;
}

export async function acquireSyncLock(wait = false): Promise<(() => Promise<void>) | null> {
  await fs.mkdir(tokenUsageDir(), { recursive: true });
  return lock(path.join(tokenUsageDir(), "sync"), { realpath: false, retries: wait ? { retries: 120, minTimeout: 100, maxTimeout: 500 } : 0, stale: 120_000, update: 30_000 })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ELOCKED") return null;
      throw error;
    });
}

export async function desktopAgentIsRunning(): Promise<boolean> {
  const raw = await fs.readFile(path.join(tokenUsageDir(), "desktop-agent.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!raw) return false;
  const marker = JSON.parse(raw) as { pid: number; updatedAt: string };
  if (Date.now() - Date.parse(marker.updatedAt) > 120_000) return false;
  try { process.kill(marker.pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}

export async function syncLocalUsage(options: SyncOptions = {}): Promise<SyncResult | null> {
  const release = await acquireSyncLock();
  if (!release) return null;
  try { return await syncLocalUsageWithHeldLock(options); }
  finally { await release(); }
}

// Desktop holds the lock in the parent process so stopping its worker releases
// only its own lock, without leaving a stale lock or disturbing a running CLI.
export async function syncLocalUsageWithHeldLock(options: SyncOptions = {}): Promise<SyncResult> {
  const config = await readConfig();
  const uploadToken = config?.apiToken || config?.deviceToken;
  if (!config || !uploadToken) throw new Error("Not logged in. Run tokenflow login first.");
  const configuredServer = config.serverUrl;
  const serverUrl = normalizeServerUrl(options.serverUrl || configuredServer);
  const deviceName = config.deviceName || os.hostname();
  options.onPhase?.("scan");
  const collection = await collectLocalUsage(options.home, options.onProgress, options.signal);
  await publishLocalCache(collection, config);
  await options.onCollected?.(collection);
  options.signal?.throwIfAborted();
  options.onPhase?.("pricing");
  const pricing = await refreshPricingCatalog(serverUrl);
  const profiles = [...pricing.catalog?.profiles || [], ...collection.pricingProfiles];
  const buckets = aggregateEvents(collection.events, profiles);
  await publishLocalCache(collection, config, buckets);
  async function checkAuthorization() {
    options.signal?.throwIfAborted();
    const current = await readConfig();
    if (!current || (current.apiToken || current.deviceToken) !== uploadToken || current.serverUrl !== configuredServer
      || (current.apiToken && (current.deviceName || os.hostname()) !== deviceName)) {
      throw new Error("Collector authorization changed during sync. Retry with the current account.");
    }
    return current;
  }
  await checkAuthorization();
  options.onPhase?.("upload");
  const result = await syncSourceUsage({ serverUrl, uploadToken, deviceName, apiKey: Boolean(config.apiToken), collection, buckets,
    pricing: profiles, home: options.home, signal: options.signal, checkAuthorization });
  const latest = await checkAuthorization();
  const lastSyncAt = new Date().toISOString();
  await writeConfig({ ...latest, serverUrl, lastSyncAt });
  return { events: collection.events.length, collection, buckets, sources: collection.sources, uploaded: result.accepted,
    updated: result.updated, lastSyncAt,
    warning: [result.warning, pricing.warning, ...collection.sources.flatMap(source => source.warnings || [])].filter(Boolean).join("\n") || undefined };
}
