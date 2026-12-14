import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { deserialize, serialize } from "node:v8";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { UsageEvent } from "./types.js";

export interface Part { hash: string; count: number; bytes: number }
const partsByEvents = new WeakMap<UsageEvent[], Part[]>();
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const directory = (file: string) => path.join(path.dirname(file), "result-parts");
const PART_SIZE = 2048;
export const MIN_PARTITIONED_EVENTS = PART_SIZE * 4;
const versions = new WeakMap<Part, string>();
function version(file: string) {
  const s = statSync(file, { throwIfNoEntry: false });
  return s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
}
function intact(root: string, part: Part) {
  const stamp = versions.get(part);
  return stamp !== undefined && stamp === version(path.join(root, part.hash));
}
export function partsIntact(file: string, events?: UsageEvent[]) {
  const parts = events && partsByEvents.get(events);
  const root = directory(file);
  return !parts || parts.every(part => intact(root, part));
}
export function eventRevision(events: UsageEvent[]) {
  const parts = partsByEvents.get(events);
  return parts && digest(Buffer.from(JSON.stringify(parts)));
}

// Published parts are immutable. The atomic replacement of the manifest is
// the commit point, so a cancelled write cannot expose half of a collection.
export async function writeParts(file: string, events: UsageEvent[], previous: UsageEvent[] | undefined, signal?: AbortSignal) {
  const root = directory(file);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await fs.rm(path.join(root, "pending.tmp"), { force: true });
  const anchors = new Map<UsageEvent, { part: Part; start: number }>();
  const known = new Map<string, Part>();
  if (previous) {
    let start = 0;
    for (const part of partsByEvents.get(previous) || []) {
      anchors.set(previous[start], { part, start });
      known.set(part.hash, part);
      start += part.count;
    }
  }
  const parts: Part[] = [];
  let offset = 0;
  while (offset < events.length) {
    signal?.throwIfAborted();
    const anchor = anchors.get(events[offset]);
    if (previous && anchor) {
      const { part, start } = anchor;
      let i = 0;
      while (i < part.count && events[offset + i] === previous[start + i]) i++;
      if (i === part.count && (part.count >= PART_SIZE / 2 || offset + part.count === events.length)
        && intact(root, part)) {
        parts.push(part);
        offset += part.count;
        continue;
      }
    }
    // Resynchronize at an existing boundary after insertion or deletion.
    // A new event can push the next anchor past the normal part size.
    // Search on both sides of that size to avoid shifting the entire tail.
    let end = Math.min(events.length, offset + PART_SIZE);
    if (anchors.size) {
      const limit = Math.min(events.length, offset + PART_SIZE * 1.5);
      for (let i = offset + PART_SIZE / 2; i < limit; i++) {
        if (anchors.has(events[i])) { end = i; break; }
      }
    }
    const bytes = deflateRawSync(serialize(events.slice(offset, end)), { level: 1 });
    const hash = digest(bytes);
    // Reopening a single long transcript can recreate the objects for its
    // entire prefix. Equal serialized content can still share the old file.
    const match = known.get(hash);
    if (match && intact(root, match)) {
      parts.push(match);
      offset = end;
      continue;
    }
    const destination = path.join(root, hash);
    const tmp = path.join(root, "pending.tmp");
    await fs.writeFile(tmp, bytes, { mode: 0o600, signal, flag: "wx" });
    await fs.rename(tmp, destination);
    const part = { hash, count: end - offset, bytes: bytes.length };
    versions.set(part, version(destination)!);
    known.set(hash, part);
    parts.push(part);
    offset = end;
  }
  partsByEvents.set(events, parts);
  return parts;
}

export async function readParts(file: string, parts: Part[], budget: number): Promise<UsageEvent[] | undefined> {
  const events: UsageEvent[] = [];
  for (const part of parts) {
    if (!/^[a-f0-9]{64}$/.test(part.hash) || !(part.bytes > 0 && part.bytes <= budget)) return;
    budget -= part.bytes;
    const filename = path.join(directory(file), part.hash);
    const stamp = version(filename);
    if (!stamp) return;
    versions.set(part, stamp);
    const bytes = await fs.readFile(filename).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!bytes || bytes.length !== part.bytes || digest(bytes) !== part.hash) return;
    const items = deserialize(inflateRawSync(bytes));
    if (!Array.isArray(items) || items.length !== part.count) return;
    for (const item of items) events.push(item);
  }
  partsByEvents.set(events, parts);
  return events;
}

// Only the writer holding the shared collection lock may retire old parts.
export async function retireParts(file: string, keep: Part[]) {
  const root = directory(file);
  const retained = new Set(keep.map(p => p.hash));
  const names = await fs.readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names) {
    if (name === "pending.tmp" || (/^[a-f0-9]{64}$/.test(name) && !retained.has(name))) {
      await fs.rm(path.join(root, name), { force: true });
    }
  }
}
