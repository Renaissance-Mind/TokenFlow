import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { postSourceSnapshot, requireSourceReceipts, syncPing, TokenFlowHttpError } from "./api.js";
import { tokenUsageDir } from "./config.js";
import type { CollectionResult } from "./file-scan.js";
import { toUsageSnapshotPayload } from "./ingest-payload.js";
import type { SourceReceipt, SourceSnapshot } from "./source-receipts.js";
import { ACCOUNTING_REVISION, collectCoverage, coverageFingerprint, coverageKey, readCoverageState, writeCoverageState, type Coverage, type CoverageState } from "./sync-coverage.js";
import { rebaseCoveragePrefixes } from "./sync-prefix.js";
import { bucketFingerprint, bucketSyncKey, emptySyncState, readSyncState, writeSyncState, type DayReceipt, type SyncState } from "./sync-state.js";
import type { PricingProfile, UsageBucket } from "./types.js";

interface UploadDay { key: string; input: string; hashes: Record<string, string> }
interface PendingBatch { destination: string; days: UploadDay[]; snapshot: SourceSnapshot }
interface SyncTarget { serverUrl: string; uploadToken: string; deviceName: string; apiKey: boolean }
interface SyncInput extends SyncTarget {
  collection: CollectionResult;
  pricing: PricingProfile[];
  buckets: UsageBucket[];
  home?: string;
  signal?: AbortSignal;
  checkAuthorization: () => Promise<unknown>;
}

function syncDestination(target: SyncTarget): string {
  const identity = [target.serverUrl, target.uploadToken, ...(target.apiKey ? [target.deviceName, process.platform] : [])];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function* changedBatches(
  destination: string, deviceName: string, buckets: UsageBucket[], proofs: Coverage[], receipts: Record<string, DayReceipt>,
): Generator<PendingBatch> {
  const grouped = new Map<string, UsageBucket[]>();
  for (const bucket of buckets) {
    const key = coverageKey({ agent: bucket.agent, day: bucket.bucketStart.slice(0, 10) });
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(bucket);
  }
  const byDay = new Map(proofs.map(proof => [coverageKey(proof), proof]));
  const keys = [...new Set([...grouped.keys(), ...byDay.keys()])].sort();
  function batch(days: UploadDay[]): PendingBatch {
    const snapshot = toUsageSnapshotPayload(days.flatMap(day => grouped.get(day.key) || []), { deviceName, platform: process.platform });
    const coverage = days.flatMap(day => byDay.get(day.key) || []);
    return { destination, days, snapshot: { ...snapshot, coverage, source_receipts: 1 } };
  }
  let days: UploadDay[] = [];
  for (const key of keys) {
    const hashes = Object.fromEntries((grouped.get(key) || []).map(bucket => [bucketSyncKey(bucket), bucketFingerprint(bucket)]));
    const proof = byDay.get(key);
    const input = createHash("sha256").update(JSON.stringify([ACCOUNTING_REVISION, Object.keys(hashes).sort().map(k => [k, hashes[k]])]))
      .update(proof ? coverageFingerprint(proof) : "").digest("hex");
    if (receipts[key]?.input === input) continue;
    days.push({ key, input, hashes });
    if (days.length === 20) {
      yield batch(days);
      days = [];
    }
  }
  if (days.length) yield batch(days);
}

async function savePending(file: string, batch: PendingBatch) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(batch), { mode: 0o600 });
  await fs.rename(tmp, file);
}

async function readPending(file: string, destination: string): Promise<PendingBatch | undefined> {
  const bytes = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (bytes === undefined) return;
  const batch: PendingBatch = JSON.parse(bytes);
  if (batch.destination !== destination || batch.snapshot?.source_receipts !== 1 || !Array.isArray(batch.days)) {
    throw new Error("Invalid pending source upload. The stored batch was preserved.");
  }
  return batch;
}

function recordReceipt(batch: PendingBatch, receipt: SourceReceipt, state: SyncState, receipts: Record<string, DayReceipt>, known: Map<string, Coverage>) {
  const uploadedAt = new Date().toISOString();
  const proofs = new Map(batch.snapshot.coverage.map(proof => [coverageKey(proof), proof]));
  const rejected = new Map<string, Set<string | null>>();
  const retry = new Set(receipt.conflicts.map(coverageKey));
  for (const item of [...receipt.conflicts, ...receipt.protected]) {
    const key = coverageKey(item);
    if (!rejected.has(key)) rejected.set(key, new Set());
    rejected.get(key)!.add(item.id);
  }
  for (const day of batch.days) {
    const refused = rejected.get(day.key);
    if (retry.has(day.key)) delete receipts[day.key];
    else receipts[day.key] = refused ? { input: day.input, retained: refused.size } : { input: day.input };
    for (const [key, hash] of Object.entries(day.hashes)) {
      if (refused) delete state.buckets[key];
      else state.buckets[key] = { hash, uploadedAt };
    }
    const proof = proofs.get(day.key);
    if (!proof || refused?.has(null)) continue;
    const sources = new Map(known.get(day.key)?.sources.map(source => [source.id, source]));
    for (const source of proof.sources) {
      if (refused?.has(source.id)) sources.delete(source.id);
      else sources.set(source.id, source);
    }
    if (sources.size) known.set(day.key, { ...proof, sources: [...sources.values()] });
    else known.delete(day.key);
  }
}

export async function syncSourceUsage(input: SyncInput): Promise<{ accepted: number; updated: number; warning?: string }> {
  const { serverUrl, uploadToken, deviceName, collection, signal } = input;
  const destination = syncDestination(input);
  const file = path.join(tokenUsageDir(), `sync-pending-${destination}.json`);
  const previous = await readSyncState();
  const state = previous.sourceReceipts?.destination === destination ? previous : emptySyncState();
  const coverageState = await readCoverageState();
  const known = new Map((!coverageState.destination || coverageState.destination === destination ? coverageState.scopes : []).map(proof => [coverageKey(proof), proof]));
  const receipts = coverageState.destination === destination ? state.sourceReceipts?.days || {} : {};
  state.sourceReceipts = { destination, days: receipts };
  const currentCoverage = (): CoverageState => ({ revision: ACCOUNTING_REVISION, destination, scopes: [...known.values()] });
  const scannedFiles = collection.scannedFiles || [];
  let sent = false, accepted = 0, updated = 0;
  const unresolved = new Set<string>();

  async function send(snapshot: SourceSnapshot) {
    try { return await postSourceSnapshot(serverUrl, uploadToken, snapshot, input.checkAuthorization); }
    catch (error) {
      // A rejected payload must be rebuilt from current inputs. An ambiguous delivery must be replayed verbatim.
      if (error instanceof TokenFlowHttpError && [400, 413, 422].includes(error.status)) await fs.unlink(file);
      throw error;
    }
  }

  async function deliver(batch: PendingBatch) {
    await input.checkAuthorization();
    if (!sent) await requireSourceReceipts(serverUrl);
    sent = true;
    let receipt = await send(batch.snapshot);
    if (receipt.conflicts.length) {
      const rebased = await rebaseCoveragePrefixes(batch.snapshot.coverage, receipt.conflicts, scannedFiles, signal);
      if (rebased.unresolved.length < receipt.conflicts.length) {
        batch.snapshot = { ...batch.snapshot, coverage: rebased.coverage };
        await input.checkAuthorization();
        await savePending(file, batch);
        receipt = await send(batch.snapshot);
      }
    }
    await input.checkAuthorization();
    recordReceipt(batch, receipt, state, receipts, known);
    for (const day of batch.days) unresolved.delete(day.key);
    for (const conflict of receipt.conflicts) unresolved.add(coverageKey(conflict));
    await writeCoverageState(currentCoverage());
    await writeSyncState(state);
    await fs.unlink(file);
    accepted += receipt.accepted;
    updated += receipt.updated;
  }

  const pending = await readPending(file, destination);
  if (pending) await deliver(pending);
  const coverage = await collectCoverage(
    collection.events, scannedFiles, currentCoverage(), input.pricing, input.home, collection.sourceAccountingRevisions,
  );
  for (const batch of changedBatches(destination, deviceName, input.buckets, coverage, receipts)) {
    await input.checkAuthorization();
    await savePending(file, batch);
    await deliver(batch);
  }
  if (unresolved.size) throw new Error(`The server retained usage for ${unresolved.size} agent/day scope(s) whose file prefix could not be verified. The collector will retry.`);
  if (!sent) {
    await input.checkAuthorization();
    await syncPing(serverUrl, uploadToken, { deviceName, platform: process.platform });
  }
  const retained = Object.values(receipts).reduce((sum, day) => sum + (day.retained || 0), 0);
  const warning = retained ? `The server kept its existing history for ${retained} source or day record(s).` : undefined;
  return { accepted, updated, warning };
}
