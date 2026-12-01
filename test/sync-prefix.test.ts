import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectCoverage, sourceId, type Coverage } from "../src/sync-coverage.js";
import { rebaseCoveragePrefixes, type SourceAnchor } from "../src/sync-prefix.js";
import type { UsageEvent } from "../src/types.js";

const day = "2026-11-25";
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const fixture = (name: string) => fs.readFile(new URL(`./fixtures/codex-compressed/${name}`, import.meta.url));
function event(file: string): UsageEvent {
  return { agent: "codex", model: "gpt-5", sourcePath: file, sessionId: "session", timestamp: `${day}T00:05:00Z`,
    bucketStart: `${day}T00:00:00.000Z`, inputTokens: 1, cachedInputTokens: 0, outputTokens: 0,
    reasoningOutputTokens: 0, cacheCreationTokens: 0, totalTokens: 1 };
}
function anchor(scope: Coverage, bytes: Uint8Array): SourceAnchor {
  return { agent: scope.agent, day: scope.day, id: scope.sources[0].id, bytes: bytes.length, digest: digest(bytes) };
}
function scope(file: string, bytes: Uint8Array, date = day): Coverage {
  return { agent: "codex", day: date, revision: 3, sources: [{ id: sourceId(file), bytes: bytes.length, digest: digest(bytes) }] };
}

describe("rebasing coverage to the server's confirmed prefix", () => {
  let home: string, file: string;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "tokenflow-source-anchor-"));
    file = path.join(home, "usage.jsonl");
  });
  afterEach(() => fs.rm(home, { recursive: true, force: true }));

  it("recovers the receipt lost before another append and preserves the captured contribution", async () => {
    await fs.writeFile(file, "old\n");
    const first = await collectCoverage([event(file)], [file], { revision: 0, scopes: [] }, [], home);
    await fs.appendFile(file, "more\n");
    const committed = anchor(first[0], await fs.readFile(file));
    await fs.appendFile(file, "latest\n");
    const local = await collectCoverage([event(file)], [file], { revision: 1, scopes: first }, [], home);
    expect(local[0].sources[0].prefix_bytes).toBe(first[0].sources[0].bytes);
    await fs.appendFile(file, "after the scan\n");
    const repaired = await rebaseCoveragePrefixes(local, [committed], [file]);
    expect(repaired.unresolved).toEqual([]);
    expect(repaired.coverage[0].sources[0]).toEqual({ ...local[0].sources[0], prefix_bytes: committed.bytes, prefix_digest: committed.digest });
    expect(local[0].sources[0].prefix_bytes).toBe(4);
    expect(await rebaseCoveragePrefixes(repaired.coverage, [committed], [file])).toEqual(repaired);
  });

  it("checks distinct logical byte offsets for each day across concatenated archive frames", async () => {
    const first = await fixture("rollout.jsonl"), next = await fixture("next.jsonl"), all = Buffer.concat([first, next]);
    const archive = path.join(home, "archived_sessions", "usage.jsonl.zst");
    await fs.mkdir(path.dirname(archive));
    await fs.writeFile(archive, Buffer.concat([await fixture("rollout.jsonl.zst"), await fixture("next.jsonl.zst")]));
    const plain = archive.slice(0, -4);
    const days = [scope(plain, all), scope(plain, all, "2026-11-26"), scope(plain, all, "2026-11-27")];
    const anchors = [anchor(days[0], first), anchor(days[1], all.subarray(0, first.length + 7))];
    const repaired = await rebaseCoveragePrefixes(days, anchors, [archive]);
    expect(repaired.unresolved).toEqual([]);
    expect(repaired.coverage.map(row => row.sources[0].prefix_digest)).toEqual([anchors[0].digest, anchors[1].digest, undefined]);
  });

  it("keeps unverifiable anchors unresolved and independently repairs other sources", async () => {
    const bytes = Buffer.from("abcde");
    const bad = scope(file, bytes), second = path.join(home, "ok.jsonl"), good = scope(second, bytes);
    await fs.writeFile(file, "abXYZ");
    await fs.writeFile(second, bytes);
    const right = anchor(good, bytes.subarray(0, 2));
    const overwritten = anchor(bad, bytes.subarray(0, 2));
    const missingScope = { ...right, agent: "claude" };
    const repaired = await rebaseCoveragePrefixes([{ ...bad, sources: [bad.sources[0], good.sources[0]] }], [overwritten, right, missingScope], [file, second]);
    expect(repaired.unresolved).toEqual([overwritten, missingScope]);
    expect(repaired.coverage[0].sources.map(s => s.prefix_digest)).toEqual([undefined, right.digest]);
    const wrong = { ...right, digest: digest("different cloud bytes") };
    expect((await rebaseCoveragePrefixes([good], [wrong], [second])).unresolved).toEqual([wrong]);
    await fs.truncate(second, right.bytes);
    expect((await rebaseCoveragePrefixes([good], [right], [second])).unresolved).toEqual([right]);
    await fs.unlink(second);
    expect((await rebaseCoveragePrefixes([good], [right], [second])).unresolved).toEqual([right]);
    const abort = new AbortController();
    abort.abort(new Error("sync cancelled"));
    await expect(rebaseCoveragePrefixes([good], [right], [second], abort.signal)).rejects.toThrow("sync cancelled");
  });
});
