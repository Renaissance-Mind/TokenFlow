import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectPiStores, parsePiJsonl } from "../src/sources/pi.js";
import { aggregateEvents } from "../src/usage-buckets.js";

const timestamp = "2026-12-17T00:00:00.000Z";
const forkTime = "2026-12-17T01:00:00.000Z";
const session = (id: string) => ({ type: "session", version: 3, id, timestamp });
const rootEntry = { type: "message", id: "root", parentId: null, timestamp, message: { role: "user", content: "hello" } };
const usage = (input: number, cost: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input, cost: { total: cost } });
const assistant = (id: string, parentId: string, input: number, cost: number) => ({
  type: "message", id, parentId, timestamp,
  message: { role: "assistant", model: "gpt-5", usage: usage(input, cost) },
});
const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join("\n");
const temp: string[] = [];
afterEach(async () => {
  for (const dir of temp.splice(0)) await fs.rm(dir, { force: true, recursive: true });
});
async function collect(journals: Record<string, object[]>) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tokenflow-pi-"));
  temp.push(home);
  const dir = path.join(home, "sessions");
  await fs.mkdir(dir);
  for (const [name, rows] of Object.entries(journals)) await fs.writeFile(path.join(dir, name), jsonl(...rows));
  return (await collectPiStores(home, [dir])).events;
}

describe("Pi and Oh My Pi usage", () => {
  it("records the provider separately from the model shown in Pi", () => {
    const events = parsePiJsonl(jsonl(
      { type: "usage", timestamp, provider: "openai-codex", model: "gpt-5.6-luna", usage: { input: 100 } },
      { type: "model_usage", timestamp, provider: "openrouter", model: "openrouter/deepseek/deepseek-v4-pro", usage: { input: 100 } },
      { type: "message", timestamp, message: { role: "assistant", provider: "google-vertex", model: "gemini-3-flash-preview", usage: { input: 100 } } },
    ), { sourcePath: "session.jsonl" });
    expect(events.map(event => event.pricingModel)).toEqual([
      "openai/gpt-5.6-luna", "openrouter/deepseek/deepseek-v4-pro", "vertex_ai/gemini-3-flash-preview",
    ]);
  });

  it("matches a fork whose copy includes orchestration in its filled total", async () => {
    const original = assistant("a", "root", 100, 0.1);
    const parent = { ...original, message: { ...original.message, usage: {
      ...original.message.usage, totalTokens: undefined, orchestration: { input: 40, cacheRead: 0, output: 4 },
    } } };
    const copy = { ...parent, message: { ...parent.message, usage: { ...parent.message.usage, totalTokens: 144 } } };
    const events = await collect({
      "parent.jsonl": [session("parent"), rootEntry, parent],
      "child.jsonl": [{ ...session("child"), parentSession: "parent", timestamp: forkTime }, rootEntry, copy,
        { ...assistant("own", "a", 180, 0.1), timestamp: forkTime }],
    });
    expect(events.filter(event => event.sessionId === "child").map(event => event.totalTokens)).toEqual([180]);
    expect(events.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(280);
  });

  it("rejects a transcript hard-linked into two separately configured stores", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "tokenflow-pi-links-"));
    temp.push(home);
    const mainStore = path.join(home, "main"), otherStore = path.join(home, "other");
    await fs.mkdir(mainStore);
    await fs.mkdir(otherStore);
    const file = path.join(mainStore, "journal.jsonl");
    await fs.writeFile(file, jsonl(session("main"), rootEntry, assistant("main", "root", 100, 0.1)));
    await fs.link(file, path.join(otherStore, "alias.jsonl"));
    const config = path.join(home, ".config/claude/ccusage.json");
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.writeFile(config, JSON.stringify({ pi: { stores: [{ name: "other", path: otherStore }] } }));
    await expect(collectPiStores(home, [mainStore])).rejects.toThrow(/share a transcript/);
  });
  it("preserves distinct journal timestamps that represent the same instant", async () => {
    const entry = { ...assistant("unused", "unused", 10, 0.1), id: undefined, parentId: undefined };
    const utc = { ...entry, timestamp: "2026-01-02T00:00:00.000Z" };
    const offset = { ...entry, timestamp: "2026-01-02T01:00:00.000+01:00" };
    const events = await collect({ "session.jsonl": [utc, offset, utc] });
    expect(events).toHaveLength(2);
    expect(events.map(event => event.timestamp)).toEqual([utc.timestamp, utc.timestamp]);
  });

  it("counts side calls, tool results, summaries and cost-only usage", () => {
    // The usage carriers from ccusage #2728 match Pi and Oh My Pi journals.
    const record = { timestamp, provider: "openai", model: "gpt-5" };
    const events = parsePiJsonl(jsonl(
      assistant("a", "root", 1, 0.1),
      { ...record, type: "usage", kind: "cache_warm", usage: usage(2, 0.2) },
      { ...record, type: "model_usage", purpose: "title", usage: usage(3, 0.3) },
      { timestamp, type: "message", message: { role: "toolResult", toolCallId: "call-1", usage: usage(4, 0.4) } },
      { timestamp, type: "compaction", firstKeptEntryId: "a", summary: "summary", usage: usage(5, 0.5) },
      { timestamp, type: "branch_summary", fromId: "a", summary: "branch", usage: usage(6, 0.6) },
      { ...record, type: "usage", kind: "extension", usage: usage(0, 0.7) },
      { ...record, type: "custom", usage: usage(99, 9) },
    ), { sourcePath: "session.jsonl" });
    expect(events.map(event => [event.totalTokens, event.recordedCostUsd])).toEqual([
      [1, "0.1"], [2, "0.2"], [3, "0.3"], [4, "0.4"], [5, "0.5"], [6, "0.6"], [0, "0.7"],
    ]);
    expect(events.slice(3, 6).map(event => event.model)).toEqual(["unknown", "unknown", "unknown"]);
    expect(aggregateEvents(events).reduce((sum, entry) => sum + Number(entry.cost.totalUsd), 0)).toBeCloseTo(2.8);
  });

  it("matches copied entry IDs on abandoned branches and keeps identical new calls", async () => {
    const abandoned = assistant("a", "root", 10, 0.1);
    const active = assistant("b", "root", 20, 0.2);
    const events = await collect({
      "parent.jsonl": [session("parent"), rootEntry, abandoned, active],
      "child.jsonl": [
        { ...session("child"), parentSession: "parent.jsonl", timestamp: forkTime },
        rootEntry, abandoned, assistant("own", "a", 20, 0.2),
      ],
    });
    expect(events.filter(event => event.sessionId === "child").map(event => event.messageId)).toEqual(["own"]);
    expect(events.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(50);
  });

  it("deduplicates a grandchild against its available parent when the root journal is missing", async () => {
    const rootCall = assistant("a", "root", 1000, 0.1);
    const forkCall = { ...assistant("b", "a", 200, 0.2), timestamp: "2026-12-17T01:00:03.000Z" };
    const childCall = { ...assistant("c", "b", 300, 0.3), timestamp: "2026-12-17T02:00:03.000Z" };
    const events = await collect({
      "fork.jsonl": [
        { ...session("fork"), parentSession: "archived-root", timestamp: forkTime },
        rootEntry, rootCall, forkCall,
      ],
      "chain.jsonl": [
        { ...session("chain"), parentSession: "fork", timestamp: "2026-12-17T02:00:00.000Z" },
        rootEntry, rootCall, forkCall, childCall,
      ],
    });
    expect(events.filter(event => event.sessionId === "chain").map(event => event.inputTokens)).toEqual([300]);
    expect(events.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(1500);
  });

  it("deduplicates /tan prefixes even when a leading cost-only call becomes free in the copy", async () => {
    const paid = { type: "usage", kind: "extension", id: "e", parentId: "root", timestamp, model: "gpt-5", usage: usage(0, 0.1) };
    const warm = { type: "usage", kind: "cache_warm", id: "w", parentId: "e", timestamp, model: "gpt-5", usage: usage(10, 0.2) };
    const events = await collect({
      "parent.jsonl": [session("parent"), rootEntry, paid, warm],
      "child.jsonl": [
        { ...session("child"), timestamp: forkTime, parentSession: "parent", inheritedThroughEntryId: "w" },
        rootEntry, { ...paid, usage: usage(0, 0) }, { ...warm, usage: usage(10, 0) }, assistant("own", "w", 20, 0.3),
      ],
    });
    expect(events.filter(event => event.sessionId === "child").map(event => event.messageId)).toEqual(["own"]);
    expect(events.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(30);
    expect(events.reduce((sum, event) => sum + Number(event.recordedCostUsd), 0)).toBeCloseTo(0.6);
  });

  it("matches forked turns that Oh My Pi later journals as discarded model usage", async () => {
    const events = await collect({
      "parent.jsonl": [
        session("parent"), rootEntry,
        { type: "model_usage", id: "replacement", parentId: "root", timestamp, purpose: "discarded-turn", model: "gpt-5", usage: usage(10, 0.1) },
        { type: "branch_summary", id: "marker", parentId: "root", timestamp, details: { kind: "discarded-entry-branch", discardedEntryId: "turn" } },
      ],
      "child.jsonl": [
        { ...session("child"), timestamp: forkTime, parentSession: "parent.jsonl" },
        rootEntry, assistant("turn", "root", 10, 0.1), assistant("own", "turn", 20, 0.2),
      ],
    });
    expect(events.map(event => event.messageId).sort()).toEqual(["own", "replacement"]);
  });

  it("preserves distinct IDs at the same timestamp and ignores an ID-less migration copy", async () => {
    const first = assistant("a", "root", 10, 0.1);
    const events = await collect({
      "migrated.jsonl": [session("same"), rootEntry, first, assistant("b", "a", 10, 0.1)],
      "legacy.jsonl": [{ ...session("same"), version: 1 }, { ...first, id: undefined, parentId: undefined }],
    });
    expect(events.map(event => event.messageId).sort()).toEqual(["a", "b"]);
  });

  it("matches separately migrated forks by order only when the carriers also match", async () => {
    const events = await collect({
      "parent.jsonl": [session("parent"), { ...rootEntry, id: "old-root" }, assistant("old-a", "old-root", 10, 0.1),
        assistant("old-b", "old-a", 20, 0.2)],
      "child.jsonl": [{ ...session("child"), timestamp: forkTime, parentSession: "parent" },
        { ...rootEntry, id: "new-root" }, { ...assistant("new-a", "new-root", 10, 0.1), timestamp: "2026-12-17T01:00:00.000+01:00" },
        { type: "model_usage", id: "new-b", parentId: "new-a", timestamp, model: "gpt-5", usage: usage(20, 0.2) }],
    });
    expect(events.filter(event => event.sessionId === "child").map(event => event.messageId)).toEqual(["new-b"]);
  });
});
