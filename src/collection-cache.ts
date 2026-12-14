import { AsyncLocalStorage } from "node:async_hooks";
import { serialize, deserialize } from "node:v8";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { statSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { MIN_PARTITIONED_EVENTS, eventRevision, partsIntact, readParts, retireParts, writeParts, type Part } from "./collection-parts.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lock } from "proper-lockfile";
import { tokenUsageDir } from "./config.js";
import { BUNDLED_PRICING_VERSION } from "./ccusage-pricing-data.js";
import type { CollectionResult } from "./file-scan.js";
import { pruneLegacyCollectionResults } from "./legacy-collection-results.js";
import { physicalSourcePath, restoreSourceIssues, sourceIssueMarker, sourceIssuesSince, type SourceIssue } from "./source-input.js";

export interface FileVersion { file: string; dev: number; ino: number; size: number; mtime: number; ctime: number }
export interface CachedSource<T> { files: Array<FileVersion | null>; value: T; diagnostics?: SourceIssue[] }
interface Entry<T> extends CachedSource<T> { key: string; parts?: Part[] }
const context = new AsyncLocalStorage<CollectionCache>();
const depth = new AsyncLocalStorage<number>();
const memory = new Map<string, Map<string, { entry: Entry<unknown>; version: FileVersion | null }>>();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const RESULT_FILE = "collection-result.bin";
const MAX_RESULT_BYTES = 256 * 1024 * 1024;
let parserRevision: Promise<string> | undefined;

async function readText(file: string): Promise<string | null> {
  const handle = await fs.open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return null;
  try { return await handle.readFile("utf8"); } finally { await handle.close(); }
}
async function revision(): Promise<string> {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const files = ["file-scan", "pricing", "pricing-resolver", "pricing-data", "usage-buckets", "arrays", "time", "token-totals", "incremental-jsonl", "source-input", "collection-cache", "collection-parts"];
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const sources = (await fs.readdir(path.join(root, "sources"))).filter(file => file.endsWith(extension)).sort();
  const content = await Promise.all([...files.map(file => path.join(root, file + extension)), ...sources.map(file => path.join(root, "sources", file))].map(readText));
  return hash(JSON.stringify([3, BUNDLED_PRICING_VERSION, ...content]));
}
export async function fileVersion(file: string): Promise<FileVersion | null> {
  const stat = await fs.stat(physicalSourcePath(file)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return stat ? { file, dev: stat.dev, ino: stat.ino, size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs } : null;
}

function sameVersion(a: FileVersion | null, b: FileVersion | null) {
  return a === b || !!a && !!b && a.file === b.file && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtime === b.mtime && a.ctime === b.ctime;
}
function sameInputs(a: Array<FileVersion | null>, b: Array<FileVersion | null>) {
  return a.length === b.length && a.every((v, i) => sameVersion(v, b[i]));
}

// A single scan has thousands of short metadata reads. Avoid dispatching one
// worker-pool job and waking the event loop for each stat. Yield between batches.
async function versionsOf(files: string[], signal?: AbortSignal) {
  const versions: Array<FileVersion | null> = [];
  for (const file of files) {
    if (versions.length && versions.length % 256 === 0) {
      await setImmediate();
      signal?.throwIfAborted();
    }
    const stat = statSync(physicalSourcePath(file), { throwIfNoEntry: false });
    versions.push(stat ? { file, dev: stat.dev, ino: stat.ino, size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs } : null);
  }
  return versions;
}

async function hydrate<T>(file: string, entry: Entry<T>, size: number): Promise<Entry<T> | undefined> {
  if (!entry.parts) return entry;
  const events = await readParts(file, entry.parts, MAX_RESULT_BYTES - size);
  if (!events) return;
  return { ...entry, value: { ...entry.value, events } };
}

async function readEntry<T>(file: string, key: string, inputDigest?: Buffer): Promise<Entry<T> | undefined> {
  const handle = await fs.open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return;
  let bytes: Buffer;
  try {
    if (inputDigest) {
      const stored = Buffer.alloc(inputDigest.length);
      const { bytesRead } = await handle.read(stored);
      if (bytesRead !== stored.length || !stored.equals(inputDigest)) return;
    }
    bytes = await handle.readFile();
  } finally { await handle.close(); }
  const entry = decodeEntry<T>(bytes);
  if (entry?.key === key) return hydrate(file, entry, bytes.length + (inputDigest?.length || 0));
}

function decodeEntry<T>(bytes: Buffer): Entry<T> | undefined {
  const payload = bytes.subarray(32);
  if (!payload.length || !createHash("sha256").update(payload).digest().equals(bytes.subarray(0, 32))) return;
  let entry: Entry<T>;
  try { entry = deserialize(payload); }
  catch (error) {
    if (!(error instanceof Error) || !/deserializ|version|buffer/i.test(error.message)) throw error;
    return;
  }
  if (typeof entry?.key === "string" && Array.isArray(entry.files) && "value" in entry) return entry;
}

export async function readCollectionSnapshot(home: string, codexHome: string): Promise<{ collection: CollectionResult; scannedAt: string } | undefined> {
  const file = path.join(tokenUsageDir(home), "collection-cache", RESULT_FILE);
  // A concurrent writer can retire old parts after we open the manifest.
  // In that case reopen the new manifest before falling back to a source scan.
  return await readSnapshot(file, home, codexHome) ?? readSnapshot(file, home, codexHome);
}

async function readSnapshot(file: string, home: string, codexHome: string) {
  const handle = await fs.open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return;
  try {
    const stat = await handle.stat();
    if (stat.size > MAX_RESULT_BYTES) return;
    // Each result is replaced atomically. The input digest is for validating
    // a cache hit; a report reads the last completed result from this inode.
    const inputDigest = Buffer.alloc(32);
    if ((await handle.read(inputDigest)).bytesRead !== inputDigest.length) return;
    const entry = decodeEntry<CollectionResult>(await handle.readFile());
    if (!entry) return;
    const [kind, , settings] = JSON.parse(entry.key);
    if (kind !== "collection-result" || settings?.home !== home || settings?.codexHome !== codexHome) return;
    const collection = (await hydrate(file, entry, stat.size))?.value;
    if (Array.isArray(collection?.events) && Array.isArray(collection.sources) && Array.isArray(collection.pricingProfiles)) {
      return { collection, scannedAt: stat.mtime.toISOString() };
    }
  } finally { await handle.close(); }
}

async function writeEntry<T>(file: string, entry: Entry<T>, inputDigest?: Buffer, signal?: AbortSignal, previous?: Entry<unknown>): Promise<boolean> {
  const collection = entry.value as Partial<CollectionResult> | undefined;
  let stored = entry;
  if (inputDigest && Array.isArray(collection?.events) && collection.events.length >= MIN_PARTITIONED_EVENTS) {
    const parts = await writeParts(file, collection.events, (previous?.value as CollectionResult | undefined)?.events, signal);
    stored = { ...entry, parts, value: { ...entry.value, events: undefined } };
  }
  const bytes = serialize(stored);
  const partBytes = stored.parts?.reduce((sum, p) => sum + p.bytes, 0) || 0;
  if (inputDigest && inputDigest.length + 32 + bytes.length + partBytes > MAX_RESULT_BYTES) {
    signal?.throwIfAborted();
    await fs.rm(file, { force: true });
    await retireParts(file, []);
    return false;
  }
  const checksum = createHash("sha256").update(bytes).digest();
  const tmp = inputDigest ? file + ".tmp" : `${file}.${process.pid}.tmp`;
  const handle = await fs.open(tmp, inputDigest ? "wx" : "w", 0o600);
  try {
    await fs.writeFile(handle, inputDigest ? [inputDigest, checksum, bytes] : [checksum, bytes], { signal })
      .finally(() => handle.close());
    signal?.throwIfAborted();
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
  if (inputDigest) await retireParts(file, stored.parts || []);
  return true;
}

class CollectionCache {
  private roots: string[] = [];
  private inputs = new Map<string, FileVersion | null>();
  private reuse = false;
  private groups = new Map<string, Entry<unknown>>();
  private memory: Map<string, { entry: Entry<unknown>; version: FileVersion | null }>;
  constructor(private directory: string, readonly signal?: AbortSignal) {
    if (!memory.has(directory)) memory.set(directory, new Map());
    this.memory = memory.get(directory)!;
  }
  revision(events?: CollectionResult["events"]): string {
    return hash(JSON.stringify([this.directory, (events && eventRevision(events)) ?? this.roots.sort()]));
  }
  // Independent parsers can reuse the last committed scan in this process.
  // No new cache files, and no reuse after a concurrent or interrupted scan.
  async group<T>(name: string, files: string[], settings: unknown, load: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([files, settings]);
    const versions = files.map(file => this.inputs.get(file)!);
    const previous = this.reuse && this.memory.get(name)?.entry;
    if (previous && previous.key === key && sameInputs(previous.files, versions)) {
      restoreSourceIssues(previous.diagnostics);
      return previous.value as T;
    }
    const marker = sourceIssueMarker();
    const value = await load();
    this.groups.set(name, { key, files: versions, value, diagnostics: sourceIssuesSince(marker) });
    return value;
  }

  async read<T>(kind: string, files: string[], load: (previous?: CachedSource<T>) => Promise<T>, settings: unknown, snapshotVersions?: (value: T) => Array<FileVersion | null>): Promise<T> {
    this.signal?.throwIfAborted();
    const isResult = kind === "collection-result";
    const directory = isResult ? path.dirname(this.directory) : this.directory;
    const finishMigration = isResult ? await pruneLegacyCollectionResults(directory, this.signal) : undefined;
    const level = depth.getStore() || 0;
    const versions = level && files.every(f => this.inputs.has(f))
      ? files.map(f => this.inputs.get(f)!) : await versionsOf(files, this.signal);
    if (isResult) files.forEach((f, i) => this.inputs.set(f, versions[i]));
    const inputs = !level || isResult ? hash(JSON.stringify([kind, files, settings, versions])) : "";
    if (!level) this.roots.push(inputs);
    // The digest already covers all filenames and versions. Keeping them again
    // in the result manifest costs several MB for a single appended record.
    const inputDigest = isResult ? createHash("sha256").update(this.directory).update(inputs).digest() : undefined;
    const key = JSON.stringify(isResult ? [kind, [], settings, inputs] : [kind, files, settings]);
    const name = isResult ? RESULT_FILE : hash(key) + ".bin";
    const file = path.join(directory, name);
    const remembered = this.memory.get(name);
    if (level && this.reuse && remembered?.entry.key === key && sameInputs(remembered.entry.files, versions)) {
      restoreSourceIssues(remembered.entry.diagnostics);
      return remembered.entry.value as T;
    }
    const diskVersion = await fileVersion(file);
    const current = remembered && sameVersion(remembered.version, diskVersion) ? remembered.entry : undefined;
    const intact = !isResult || partsIntact(file, (current?.value as CollectionResult | undefined)?.events);
    if (current?.key === key && intact && (isResult || sameInputs(current.files, versions))) {
      restoreSourceIssues(current.diagnostics);
      await finishMigration?.();
      return current.value as T;
    }
    const previous = current?.key === key && intact ? current as Entry<T> :
      diskVersion && (!isResult || diskVersion.size <= MAX_RESULT_BYTES) ? await readEntry<T>(file, key, inputDigest) : undefined;
    if (previous && (isResult || sameInputs(previous.files, versions))) {
      // Also collect leftovers from a writer killed before the atomic rename.
      if (isResult) await retireParts(file, previous.parts || []);
      this.memory.set(name, { entry: previous, version: diskVersion });
      restoreSourceIssues(previous.diagnostics);
      await finishMigration?.();
      return previous.value;
    }
    if (isResult) this.reuse = !!current;
    const marker = sourceIssueMarker();
    const loaded = await depth.run(level + 1, () => load(previous));
    // Many transcript appends only record tool traffic. Preserve the identity
    // of an unchanged session so replay and snapshot blocks can be reused.
    const value = kind === "codex-session" && previous && isDeepStrictEqual(previous.value, loaded) ? previous.value : loaded;
    const diagnostics = sourceIssuesSince(marker);
    this.signal?.throwIfAborted();
    // Ordinary readers cache only stable inputs. Bounded JSONL readers commit
    // their captured prefix version so concurrent appends resume at its offset.
    if (!diagnostics.some(issue => issue.category.startsWith("unreadable"))
      && (snapshotVersions || sameInputs(versions, await versionsOf(files, this.signal)))) {
      const entry = { key, files: isResult ? [] : snapshotVersions ? snapshotVersions(value) : versions, value, diagnostics };
      const persisted = await writeEntry(file, entry, inputDigest, this.signal, current);
      this.memory.set(name, { entry, version: persisted ? await fileVersion(file) : null });
      if (isResult) for (const [group, data] of this.groups) this.memory.set(group, { entry: data, version: null });
      await finishMigration?.();
    }
    return value;
  }

}

export function checkCollectionCancellation(): void { context.getStore()?.signal?.throwIfAborted(); }

export function collectionRevision(events?: CollectionResult["events"]): string | undefined { return context.getStore()?.revision(events); }

export function cachedGroup<T>(name: string, files: string[], settings: unknown, load: () => Promise<T>): Promise<T> {
  return context.getStore()?.group(name, files, settings, load) ?? load();
}

export function cachedSource<T>(kind: string, files: string[], load: (previous?: CachedSource<T>) => Promise<T>, settings: unknown = null, snapshotVersions?: (value: T) => Array<FileVersion | null>): Promise<T> {
  return context.getStore()?.read(kind, files, load, settings, snapshotVersions) ?? load();
}
export async function withCollectionCache<T>(home: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const root = path.join(tokenUsageDir(home), "collection-cache");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  // One writer across App, manual CLI commands, and the background collector.
  const release = await lock(path.join(root, "writer"), { realpath: false, stale: 30_000, update: 5_000, retries: { retries: 120, minTimeout: 100, maxTimeout: 500 } });
  try {
    signal?.throwIfAborted();
    await fs.rm(path.join(root, RESULT_FILE + ".tmp"), { force: true });
    const parser = await (parserRevision ??= revision());
    const directory = path.join(root, "sources-" + parser);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const cache = new CollectionCache(directory, signal);
    const result = await context.run(cache, action);
    return result;
  } finally { await release(); }
}
