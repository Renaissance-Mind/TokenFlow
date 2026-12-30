import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectGrok } from "../src/sources/grok.js";
import { collectZcode } from "../src/sources/zcode.js";
import { collectAntigravity, decodeProto, parseAntigravityMetadata } from "../src/sources/antigravity.js";
import {
  collectOpenClawDatabases,
  mergeOpenClawStores,
  parseOpenClawJsonl,
} from "../src/sources/openclaw.js";
import { parseKimiWireJsonl } from "../src/sources/kimi.js";
import { parseCodexJsonl } from "../src/sources/codex.js";
import { dedupeCodexSessions } from "../src/sources/codex-replay.js";
import { collectPiStores } from "../src/sources/pi.js";
import { collectLocalUsage } from "../src/file-scan.js";
import {
  parseGeminiSession,
  createGeminiJsonlParser,
} from "../src/sources/gemini.js";
import { aggregateEvents } from "../src/usage-buckets.js";
import { toUsageSnapshotPayload } from "../src/ingest-payload.js";
import { normalizeAgentModelForUsage } from "../src/pricing.js";
import { optionalDecimalString } from "../src/sources/ccusage-common.js";
import { emptySyncState, markSyncPlanUploaded, planIncrementalSync } from "../src/sync-state.js";

// Schemas and wire fields from ccusage bb24af0 rust/adapters/{grok,zcode,antigravity,openclaw,kimi,codex,pi} tests.
const originalEnv = { ...process.env };
const temporary: string[] = [];
afterEach(async () => {
  process.env = { ...originalEnv };
  for (const root of temporary.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});
async function root() {
  const result = await fs.mkdtemp(path.join(os.tmpdir(), "tokenflow-harness-"));
  temporary.push(result);
  return result;
}
async function put(file: string, value: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, value);
}
function sqlite(file: string, sql: string) {
  execFileSync("sqlite3", [file, sql]);
}
const jsonl = (...rows: object[]) =>
  rows.map((row) => JSON.stringify(row)).join("\n");

describe("local harness compatibility", () => {
  it("keeps a numeric-only Neon ID as a fallback and leaves idle SQLite sidecars untouched", async () => {
    const home = await root();
    delete process.env.ANTIGRAVITY_DATA_DIR;
    const dir = path.join(home, ".gemini/antigravity/conversations");
    await fs.mkdir(dir, { recursive: true });
    const dbs = [path.join(dir, "numeric.db"), path.join(dir, "named.db")];
    for (const [index, db] of dbs.entries()) {
      const generation = (response: string, name?: string) => proto([1, proto(
        [3, 1533], [4, proto([1, 1533], [2, 1_000], [3, 200], [5, 300], [11, response])],
        [9, proto([4, proto([1, 1798506000])])], ...(name ? [[19, name] as [number, string]] : []),
      )]);
      sqlite(db, "PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);" +
        "INSERT INTO gen_metadata VALUES(1,X'" + generation("copied", index ? "gemini-4-neon-c" : undefined).toString("hex") + "');" +
        (index ? "" : "INSERT INTO gen_metadata VALUES(2,X'" + generation("numeric-only").toString("hex") + "');"));
      await fs.appendFile(db + "-wal", "");
      expect((await fs.stat(db + "-wal")).size).toBe(0);
    }
    const sidecars = () => Promise.all(dbs.flatMap(db => ["-wal", "-shm"].map(suffix =>
      fs.stat(db + suffix, { bigint: true }).then(stat => [stat.size, stat.mtimeNs], error => {
        if (error.code === "ENOENT") return null;
        throw error;
      }))));
    const before = await sidecars();
    const result = await collectAntigravity(home);
    expect(result.events.map(row => row.model).sort()).toEqual(["gemini-4-neon-c", "model_placeholder_m533"]);
    expect(result.events.map(row => row.totalTokens).sort()).toEqual([1_500, 1_500]);
    const snapshot = toUsageSnapshotPayload(aggregateEvents(result.events));
    for (const row of snapshot.daily) {
      expect(row.slots?.[0]).toMatchObject({
        pricing_model: "gemini/gemini-4-neon", total_cost_usd: "0.006045", pricing_status: "priced",
      });
    }
    expect(await sidecars()).toEqual(before);
  });

  it("uses a same-ID Antigravity row label without misattributing a different retry model", async () => {
    const home = await root(); delete process.env.ANTIGRAVITY_DATA_DIR;
    const dir = path.join(home, ".gemini/antigravity/conversations"); await fs.mkdir(dir, { recursive: true });
    const usage = proto([1, 1401], [2, 60], [3, 10], [5, 40], [11, "new-model"]);
    const retry = proto([1, 1499], [2, 5], [3, 1], [11, "other-model-retry"]);
    for (const [file, label] of [["a", "model_placeholder_m401"], ["b", "claude-opus-5-5-medium"]]) {
      const metadata = proto([1, proto([3, 1401], [19, label], [4, usage], [17, proto([2, retry])], [9, proto([4, proto([1, 1795165200])])])]);
      sqlite(path.join(dir, `${file}.db`), `CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); INSERT INTO gen_metadata VALUES(1,X'${metadata.toString("hex")}');`);
    }
    const events = (await collectAntigravity(home)).events;
    expect(events.find(event => event.totalTokens === 110)?.model).toBe("claude-opus-5-5-medium");
    expect(events.find(event => event.totalTokens === 6)?.model).toBe("model_placeholder_m499");
  });
  it("resolves an unlabelled request by its model ID and preserves the named effort", async () => {
    const home = await root(); delete process.env.ANTIGRAVITY_DATA_DIR;
    const dir = path.join(home, ".gemini/antigravity/conversations"); await fs.mkdir(dir, { recursive: true });
    const at = proto([9, proto([4, proto([1, 1795165200])])]);
    const generation = (route?: string, label?: string) => proto([1, Buffer.concat([at, proto(
      [3, 1888], [4, proto([1, 1888], [2, 14])],
      ...(route ? [[19, route] as [number, string]] : []), ...(label ? [[21, label] as [number, string]] : []),
    )])]);
    sqlite(path.join(dir, "models.db"), `CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);
      INSERT INTO gen_metadata VALUES(1,X'${generation("gemini-4-neon", "Gemini 4 Neon (XHigh)").toString("hex")}');
      INSERT INTO gen_metadata VALUES(2,X'${generation().toString("hex")}');`);
    const result = await collectAntigravity(home);
    expect(result.events.map(row => row.model)).toEqual(["gemini-4-neon-xhigh", "gemini-4-neon-xhigh"]);
  });

  it.each([false, true])("deduplicates unkeyed Antigravity step mirrors with packed indices %s", async packed => {
    const home = await root(); delete process.env.ANTIGRAVITY_DATA_DIR;
    const usage = proto([1, 1417], [2, 15027], [3, 49], [10, 49]);
    const generation = proto([1, proto([3, 1417], [4, usage], [17, proto([2, usage])], [9, proto([4, proto([1, 1795165200])])])], [2, packed ? Buffer.from([1]) : 1]);
    const step = proto([8, proto([1, 1795165200])], [9, usage], [24, proto([1, 1417])]);
    for (const name of ["antigravity", "antigravity-backup"]) {
      const dir = path.join(home, ".gemini", name, "conversations"); await fs.mkdir(dir, { recursive: true });
      sqlite(path.join(dir, "mirror.db"), `CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,metadata BLOB);
        INSERT INTO gen_metadata VALUES(1,X'${generation.toString("hex")}'); INSERT INTO steps VALUES(1,X'${step.toString("hex")}');`);
    }
    const events = (await collectAntigravity(home)).events;
    expect(events.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(15076);
  });
  it("keeps unkeyed failed retries while dropping exactly one primary mirror", async () => {
    const home = await root(); delete process.env.ANTIGRAVITY_DATA_DIR;
    const dir = path.join(home, ".gemini/antigravity/conversations"); await fs.mkdir(dir, { recursive: true });
    const primary = proto([1, 1417], [2, 100], [3, 50], [10, 50]);
    const failed = proto([1, 1417], [2, 100], [3, 10], [10, 10]);
    const generation = proto([1, proto([3, 1417], [4, primary], [17, proto([2, primary])], [17, proto([2, failed])], [9, proto([4, proto([1, 1795165200])])])]);
    sqlite(path.join(dir, "retry.db"), `CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); INSERT INTO gen_metadata VALUES(1,X'${generation.toString("hex")}');`);
    expect((await collectAntigravity(home)).events.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(260);
  });
  it("keeps dated Antigravity records beside undated and malformed metadata in one database", async () => {
    const home = await root(); process.env = { PATH: originalEnv.PATH, TMPDIR: os.tmpdir() };
    const dir = path.join(home, ".gemini/antigravity/conversations"); await fs.mkdir(dir, { recursive: true });
    const db = path.join(dir, "mixed.db");
    const usage = proto([1, 1402], [2, 10], [3, 5], [11, "retained-response"]);
    const dated = proto([1, proto([3, 1402], [4, usage], [9, proto([4, proto([1, 1795165200])])])]);
    const undated = proto([1, proto([3, 1402], [4, usage])]);
    sqlite(db, `CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); INSERT INTO gen_metadata VALUES(1,X'${dated.toString("hex")}'); INSERT INTO gen_metadata VALUES(2,X'${undated.toString("hex")}'); INSERT INTO gen_metadata VALUES(3,X'80');`);
    const result = await collectLocalUsage(home);
    expect(result.events.map(event => event.totalTokens)).toEqual([15]);
    expect(result.scannedFiles).not.toContain(db);
    expect(result.sources.find(source => source.agent === "antigravity")?.warnings?.join(" ")).toMatch(/invalid.*timestamp|encoding/);
  });
  it.each(["sqlite", "protobuf", "schema"])("keeps healthy Antigravity databases when another has invalid %s data", async kind => {
    const home = await root();
    process.env = { PATH: originalEnv.PATH, HOME: home, TMPDIR: os.tmpdir(), CODEX_HOME: path.join(home, ".codex") };
    const dir = path.join(home, ".gemini/antigravity/conversations");
    await fs.mkdir(dir, { recursive: true });
    const healthy = path.join(dir, "healthy.db"), broken = path.join(dir, "broken.db");
    const metadata = proto([1, proto([3, 1402], [4, proto([1, 1402], [2, 100], [3, 20], [11, "healthy-response"])], [9, proto([4, proto([1, 1793232000])])])]);
    sqlite(healthy, `CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); INSERT INTO gen_metadata VALUES(1,X'${metadata.toString("hex")}');`);
    if (kind === "sqlite") await fs.writeFile(broken, "not sqlite");
    else if (kind === "protobuf") sqlite(broken, "CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); INSERT INTO gen_metadata VALUES(1,X'80');");
    else sqlite(broken, "CREATE TABLE unrelated(id INTEGER PRIMARY KEY);");
    const result = await collectLocalUsage(home);
    expect(result.events.filter(event => event.agent === "antigravity").map(event => event.totalTokens)).toEqual([120]);
    const source = result.sources.find(source => source.agent === "antigravity")!;
    expect(source.warnings?.[0]).toContain(broken);
    expect(source.skippedFiles).toEqual([broken]);
    expect(result.scannedFiles).toContain(healthy);
    expect(result.scannedFiles).not.toContain(broken);
    expect((await collectLocalUsage(home)).sources.find(source => source.agent === "antigravity")?.warnings).toEqual(source.warnings);
  });
  it.each([
    [1417, undefined, "gemini-4-argon"],
    [1418, "model_placeholder_m418", "gemini-4-argon"],
    [1419, "Gemini 4 Argon", "gemini-4-argon"],
    [1050, "model_placeholder_m50", "gemini-3.1-flash-lite"],
    [1050, "Gemini 3.1 Flash Lite", "gemini-3.1-flash-lite"],
    [1532, undefined, "gemini-4-neon-high"],
    [1528, "MODEL_PLACEHOLDER_M528", "gemini-4-hydrogen-xhigh"],
    [1264, undefined, "gemini-3.6-flash-high"],
    [1901, "Gemini 3.5 Flash (Low)", "gemini-3.5-flash-medium"],
    [1902, "Gemini 3.5 Flash (Extra Low)", "gemini-3.5-flash-extra-low"],
    [1402, undefined, "claude-opus-5-5"],
    [1402, "model_placeholder_m402", "claude-opus-5-5"],
  ] as const)("attributes Antigravity model %s from native metadata", async (modelId, label, model) => {
    // Native model IDs and wire fields from ccusage c2db695 and baeb991 parser cases.
    const home = await root();
    const dir = path.join(home, ".gemini/antigravity/conversations");
    await fs.mkdir(dir, { recursive: true });
    const usage = proto([1, modelId], [2, 100], [3, 20], [11, "argon-response"]);
    const fields: Array<[number, number | string | Buffer]> = [[3, modelId], [4, usage], [9, proto([4, proto([1, 1792224000])])]];
    if (label) fields.push([19, label]);
    const generation = proto([1, proto(...fields)]);
    expect(parseAntigravityMetadata(generation.toString("hex"), false).model).toBe(model);
    const step = proto([8, proto([1, 1792224000])], [9, usage], [24, proto([1, modelId], ...(label ? [[12, label] as [number, string]] : []))]);
    expect(parseAntigravityMetadata(step.toString("hex"), true).model).toBe(model);
    sqlite(path.join(dir, "session.db"), `CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); INSERT INTO gen_metadata VALUES(1,X'${generation.toString("hex")}');`);
    delete process.env.ANTIGRAVITY_DATA_DIR;
    const { events } = await collectAntigravity(home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ model, inputTokens: 100, outputTokens: 20, totalTokens: 120 });
  });
  it("ignores fresh Antigravity summary databases without a conversations directory", async () => {
    const home = await root();
    const dir = path.join(home, ".gemini/antigravity-cli");
    await fs.mkdir(dir, { recursive: true });
    sqlite(path.join(dir, "conversation_summaries.db"), "CREATE TABLE summaries(id INTEGER PRIMARY KEY);");
    delete process.env.ANTIGRAVITY_DATA_DIR;
    const result = await collectAntigravity(home);
    expect(result.events).toEqual([]);
    expect(result.source.files).toBe(0);
  });
  it("deduplicates a Pi fork against its parent's active branch while retaining spent sibling requests", async () => {
    const home = await root(); const dir = path.join(home, "sessions");
    const header = { type: "session", id: "parent", timestamp: "2026-01-01T00:00:00Z" };
    const rootEntry = { type: "message", id: "root", parentId: null, message: { role: "user" } };
    const request = (id: string, parentId: string, input: number, timestamp: string) => ({ type: "message", id, parentId, timestamp, message: { role: "assistant", model: "gpt-5.5", usage: { input, output: 0 } } });
    const a = request("a", "root", 100, "2026-01-02T00:00:00Z");
    const b = request("b", "root", 200, "2026-01-02T00:01:00Z");
    const c = request("c", "a", 50, "2026-01-02T00:02:00Z");
    await put(path.join(dir, "parent.jsonl"), jsonl(header, rootEntry, a, b, c));
    await put(path.join(dir, "child.jsonl"), jsonl({ ...header, id: "child", parentSession: "parent.jsonl", timestamp: "2026-01-03T00:00:00Z" }, rootEntry, a, c,
      request("own", "c", 30, "2026-01-04T00:00:00Z")));
    const events = (await collectPiStores(home, [dir])).events;
    expect(events).toHaveLength(4);
    expect(events.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(380);
  });
  it("keeps same-name models with distinct provider prices separate during aggregation and sync", () => {
    const base = { agent: "claude" as const, model: "claude-opus-4-8", sourcePath: "usage.jsonl", sessionId: "s",
      timestamp: "2026-06-09T00:00:00Z", bucketStart: "2026-06-09T00:00:00.000Z", inputTokens: 1000, cachedInputTokens: 0,
      outputTokens: 0, reasoningOutputTokens: 0, cacheCreationTokens: 0, totalTokens: 1000 };
    const buckets = aggregateEvents([{ ...base, pricingModel: "claude-opus-4-8" }, { ...base, pricingModel: "stealth/claude-opus-4.8" }]);
    expect(buckets).toHaveLength(2);
    expect(buckets.reduce((sum, bucket) => sum + Number(bucket.cost.totalUsd), 0)).toBeCloseTo(0.009);
    const plan = planIncrementalSync(buckets, emptySyncState());
    expect(plan.buckets).toHaveLength(2);
    const state = markSyncPlanUploaded(emptySyncState(), plan, "2026-06-09T01:00:00Z");
    expect(planIncrementalSync(buckets, state).buckets).toHaveLength(0);
    expect(toUsageSnapshotPayload(buckets).daily[0].slots).toHaveLength(2);
  });
  it("retains future provider model identity and safely normalizes tiny recorded USD values", () => {
    expect(normalizeAgentModelForUsage("opencode", "openai/future-coding-model")).toMatchObject({ model: "future-coding-model", pricingModel: "openai/future-coding-model" });
    expect(optionalDecimalString(1e-10)).toBe("0.0000000001");
    expect(optionalDecimalString(null)).toBeUndefined();
    expect(normalizeAgentModelForUsage("opencode", "azure/future-coding-model-20261001").pricingModel).toBe("azure/future-coding-model-20261001");
  });

  it("counts a Claude provider response copied across session logs only once", async () => {
    const home = await root();
    const message = { timestamp: "2026-06-09T00:00:00Z", type: "assistant", requestId: "request-1", sessionId: "parent", message: { id: "provider-response-1", model: "claude-sonnet-4-6", usage: { input_tokens: 100, output_tokens: 20 } } };
    await put(path.join(home, ".claude/projects/project/parent.jsonl"), jsonl(message));
    await put(path.join(home, ".claude/projects/project/child.jsonl"), jsonl({ ...message, sessionId: "child" }));
    const events = (await collectLocalUsage(home)).events.filter((event) => event.agent === "claude");
    expect(events).toHaveLength(1); expect(events[0].totalTokens).toBe(120);
  });

  it("discovers existing ccusage named Pi stores and rejects overlapping roots", async () => {
    const home = await root(); const defaultRoot = path.join(home, "pi-sessions"); await fs.mkdir(defaultRoot);
    const named = path.join(home, "omp-sessions");
    await put(path.join(named, "session.jsonl"), jsonl({ type: "message", timestamp: "2026-06-09T00:00:00Z", message: { role: "assistant", model: "gpt-5.5", usage: { input: 10, output: 5 } } }));
    const config = path.join(home, ".config/claude/ccusage.json");
    await put(config, JSON.stringify({ pi: { stores: [{ name: "omp", path: named }] } }));
    expect((await collectPiStores(home, [defaultRoot])).events[0].agent).toBe("omp");
    await put(config, JSON.stringify({ pi: { stores: [{ name: "omp", path: defaultRoot }] } }));
    await expect(collectPiStores(home, [defaultRoot])).rejects.toThrow("Overlapping");
  });

  it.each(["header", "legacy", "invalid"])("handles Oh My Pi full-file forks with %s cost reset boundaries", async (marker) => {
    const home = await root();
    const dir = path.join(home, "pi-sessions");
    const title = { type: "title", v: 1, title: "fork", updatedAt: "2026-01-01T10:00:00Z", pad: "        " };
    const timestamp = "2026-01-01T10:00:05Z";
    const forkTime = "2026-01-01T11:00:00Z";
    const entry = (id: string, parentId: string, time: string, input: number, cost: number) => ({
      type: "message", id, parentId, timestamp: time,
      message: { role: "assistant", model: "gpt-5", usage: { input, output: 10, cacheRead: 20, cacheWrite: 3, totalTokens: input + 33, cost: { total: cost } } },
    });
    const user = { type: "message", id: "u1", timestamp, message: { role: "user", content: "request" } };
    const parent = { type: "session", id: "parent", version: 3, timestamp };
    const abandoned = entry("a1", user.id, timestamp, 1000, 0.25);
    const active = entry("a2", user.id, "2026-01-01T10:00:06Z", 500, 0.1);
    await put(path.join(dir, "--work--", "2026-01-01T10-00-00-000Z_parent.jsonl"), jsonl(title, parent, user, abandoned, active));
    const boundary = { type: "custom", customType: "tan-fork-boundary", id: "boundary", parentId: "a2", timestamp: forkTime };
    const through = marker === "legacy" ? {} : { inheritedThroughEntryId: marker === "invalid" ? "absent" : "a2" };
    await put(path.join(dir, "--other--", "2026-01-01T11-00-00-000Z_child.jsonl"), jsonl(
      title,
      { ...parent, id: "child", parentSession: "parent", timestamp: forkTime, ...through },
      user,
      entry("a1", user.id, timestamp, 1000, 0),
      entry("a2", user.id, active.timestamp, 500, 0),
      boundary,
      entry("own", "boundary", "2026-01-01T11:01:00Z", 200, 0.05),
    ));
    const { events } = await collectPiStores(home, [dir]);
    expect(events.filter(event => event.sessionId === "parent").map(event => event.inputTokens)).toEqual([1000, 500]);
    expect(events.filter(event => event.sessionId === "child").map(event => event.inputTokens)).toEqual(marker === "invalid" ? [1000, 500, 200] : [200]);
  });

  it("accepts a ZCode legacy ledger without optional fields and leaves incompatible schemas alone", async () => {
    const home = await root(); const dir = path.join(home, "zcode/cli/db"); await fs.mkdir(dir, { recursive: true });
    sqlite(path.join(dir, "db.sqlite"), `CREATE TABLE session(id TEXT,directory TEXT); CREATE TABLE model_usage(id TEXT,session_id TEXT,started_at INTEGER,model_id TEXT,status TEXT,input_tokens INTEGER,output_tokens INTEGER);
      INSERT INTO session VALUES('s','/project'); INSERT INTO model_usage VALUES('u','s',1786909042666,'custom-model','completed',10,5);`);
    process.env.ZCODE_HOME = path.join(home, "zcode");
    expect((await collectZcode(home)).events[0]).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  });
  it("discovers nested Kimi Code agents, project Qwen logs and Gemini JSONL", async () => {
    const home = await root();
    await put(
      path.join(
        home,
        ".kimi-code/sessions/workspace/session/agents/agent/wire.jsonl",
      ),
      jsonl({
        type: "usage.record",
        model: "kimi-code/kimi-for-coding",
        usageScope: "turn",
        time: 1782113184943,
        usage: { inputOther: 100, output: 20 },
      }),
    );
    await put(
      path.join(home, ".qwen/projects/project/conversation.jsonl"),
      jsonl({
        type: "assistant",
        model: "qwen3-coder",
        timestamp: "2026-06-09T00:00:00Z",
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      }),
    );
    await put(
      path.join(home, ".gemini/tmp/project/chats/session.jsonl"),
      jsonl({
        type: "gemini",
        id: "gemini-1",
        model: "gemini-2.5-pro",
        timestamp: "2026-06-09T00:00:00Z",
        tokens: { input: 10, output: 5 },
      }),
    );
    const result = await collectLocalUsage(home);
    expect(result.events.map((event) => event.agent).sort()).toEqual([
      "gemini",
      "kimi",
      "qwen",
    ]);
    expect(
      result.events.find((event) => event.agent === "kimi")?.sessionId,
    ).toBe("session");
  });

  it("treats typed Gemini messages as requests and keeps the final JSONL record for an id", () => {
    const row = {
      type: "gemini",
      id: "one",
      model: "gemini-2.5-pro",
      timestamp: "2026-06-09T00:00:00Z",
      tokens: {
        input: 100,
        cached: 20,
        output: 10,
        thoughts: 5,
        tool: 2,
        total: 117,
      },
    };
    const parser = createGeminiJsonlParser({ sourcePath: "session.jsonl" });
    parser.pushLine(JSON.stringify(row));
    parser.pushLine(
      JSON.stringify({
        ...row,
        tokens: { ...row.tokens, output: 15, total: 122 },
      }),
    );
    expect(parser.finish()).toHaveLength(1);
    expect(parser.finish()[0]).toMatchObject({
      inputTokens: 102,
      cachedInputTokens: 20,
      outputTokens: 15,
      reasoningOutputTokens: 5,
      totalTokens: 122,
    });
    const records = parseGeminiSession(
      JSON.stringify({
        sessionId: "session",
        messages: [row, { ...row, id: "two" }],
      }),
      { sourcePath: "session.json" },
    );
    expect(records).toHaveLength(2);
    expect(records.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(
      234,
    );
  });

  it("reads OpenCode v2 sparse fork boundaries and uses aggregates only for uncovered sessions", async () => {
    const home = await root();
    const dir = path.join(home, ".local/share/opencode");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "opencode.db");
    sqlite(
      file,
      `CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);
      CREATE TABLE session_v2(id TEXT,time_created INTEGER,cost REAL,tokens_input INTEGER,tokens_output INTEGER,tokens_cache_read INTEGER,tokens_cache_write INTEGER,model TEXT,fork_session_id TEXT,fork_boundary TEXT);
      INSERT INTO session_v2 VALUES('parent',1782113184943,0,300,0,0,0,'gpt-5.5',NULL,NULL);
      INSERT INTO session_v2 VALUES('child',1782113184943,0,99,0,0,0,'gpt-5.5','parent','{"type":"before","messageID":"p2"}');
      INSERT INTO session_v2 VALUES('solo',1782113184943,0,7,3,0,0,'gpt-5.5',NULL,NULL);`,
    );
    for (const [id, session, seq, input] of [
      ["p1", "parent", 2, 100],
      ["p2", "parent", 10, 200],
      ["copy", "child", 2, 100],
      ["own", "child", 3, 50],
    ] as const) {
      const data = JSON.stringify({
        model: { id: "gpt-5.5", providerID: "openai" },
        tokens: { input, output: 0 },
      });
      sqlite(
        file,
        `INSERT INTO session_message VALUES('${id}','${session}','assistant',${seq},1782113184943,'${data}');`,
      );
    }
    const events = (await collectLocalUsage(home)).events.filter(
      (event) => event.agent === "opencode",
    );
    expect(events).toHaveLength(4);
    expect(events.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(360);
  });

  it("uploads recorded cost subsets without losing token-priced calls in the same bucket", () => {
    const base = {
      agent: "grok" as const,
      model: "gpt-5.5",
      sourcePath: "updates.jsonl",
      sessionId: "s",
      timestamp: "2026-06-09T00:00:00Z",
      bucketStart: "2026-06-09T00:00:00.000Z",
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 100,
    };
    const buckets = aggregateEvents([
      { ...base, recordedCostUsd: "0.1" },
      base,
    ]);
    expect(buckets[0].cost.totalUsd).toBe("0.100500");
    const slot = toUsageSnapshotPayload(buckets).daily[0].slots[0];
    expect(slot).toMatchObject({
      recorded_cost_usd: "0.100000",
      recorded_usage: { input_tokens: 100, total_tokens: 100 },
    });
    expect(JSON.stringify(slot)).not.toContain("updates.jsonl");
  });
  it("reads completed Grok turns, carved cache input, recorded ticks and global event dedupe", async () => {
    const home = await root();
    process.env.GROK_HOME = path.join(home, "grok");
    const usage = {
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 10,
      cachedReadTokens: 30,
      cacheCreationTokens: 7,
      costUsdTicks: 100_000_000,
    };
    const row = {
      timestamp: 1786909042,
      params: {
        sessionId: "session-1",
        _meta: { eventId: "turn-1", agentTimestampMs: 1786909042666 },
        update: {
          sessionUpdate: "turn_completed",
          usage: { modelUsage: { "grok-4.5-build": usage } },
        },
      },
    };
    await put(
      path.join(process.env.GROK_HOME, "sessions/project/a/updates.jsonl"),
      jsonl(row, row, {
        ...row,
        params: {
          ...row.params,
          update: { sessionUpdate: "turn_started", usage },
        },
      }),
    );
    await put(
      path.join(process.env.GROK_HOME, "sessions/project/b/updates.jsonl"),
      jsonl(row),
    );
    const result = await collectGrok(home);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      inputTokens: 63,
      cachedInputTokens: 30,
      cacheCreationTokens: 7,
      outputTokens: 20,
      reasoningOutputTokens: 0,
      totalTokens: 120,
      recordedCostUsd: "0.01",
      pricingModel: "grok-4.5-build",
    });
  });

  it.each([
    ["account:zai-individual-coding-plan", "zai"],
    ["account:zai-start-plan", "zai"],
    ["builtin:zai-start-plan", "zai"],
    [" ACCOUNT:ZAI-START-PLAN ", "zai"],
    [" Z.AI ", "zai"],
    ["custom:zai-start-plan", "unpriced-zcode-custom"],
    ["account:other-plan", "unpriced-zcode-custom"],
  ])("attributes ZCode provider %s from its native ledger", async (provider, prefix) => {
    // Provider IDs and model names follow ccusage 10763b4 ZCode parser tests.
    const home = await root();
    const dir = path.join(home, ".zcode", "cli", "db");
    await fs.mkdir(dir, { recursive: true });
    sqlite(path.join(dir, "db.sqlite"), `
      CREATE TABLE session(id TEXT,directory TEXT);
      CREATE TABLE model_usage(id TEXT,session_id TEXT,started_at INTEGER,model_id TEXT,status TEXT,input_tokens INTEGER,output_tokens INTEGER,provider_id TEXT);
      INSERT INTO session VALUES('s','/project');
      INSERT INTO model_usage VALUES('u1','s',1786909042666,'GLM-5.3','completed',100,10,'${provider}');
      INSERT INTO model_usage VALUES('u2','s',1786909042666,'GLM-5.3-Flash','completed',100,10,'${provider}');
    `);
    process.env.ZCODE_HOME = path.join(home, ".zcode");
    const { events } = await collectZcode(home);
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.pricingModel)).toEqual([
      prefix === "zai" ? "zai/glm-5.3" : "unpriced-zcode-custom-glm-5.3",
      prefix === "zai" ? "zai/glm-5.3-flash" : "unpriced-zcode-custom-glm-5.3-flash",
    ]);
    expect(events[0]).toMatchObject({ inputTokens: 100, outputTokens: 10, totalTokens: 110 });
    const payload = toUsageSnapshotPayload(aggregateEvents(events));
    expect(JSON.stringify(payload)).toContain(events[0].pricingModel);
  });

  it("reads only completed ZCode ledger rows, tolerates optional schema columns and deduplicates roots", async () => {
    const home = await root();
    const dir = path.join(home, "zcode", "cli", "db");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "db.sqlite");
    sqlite(
      file,
      `CREATE TABLE session(id TEXT,directory TEXT); CREATE TABLE model_usage(id TEXT,session_id TEXT,started_at INTEGER,model_id TEXT,status TEXT,input_tokens INTEGER,output_tokens INTEGER,cache_read_input_tokens INTEGER,cache_creation_input_tokens INTEGER,computed_total_tokens INTEGER);
      INSERT INTO session VALUES('s','/project'); INSERT INTO model_usage VALUES('u','s',1786909042666,'GLM-5.3','completed',100,10,25,15,120);
      INSERT INTO model_usage VALUES('pending','s',1786909042666,'GLM-5.3','pending',100,10,0,0,110);`,
    );
    process.env.ZCODE_HOME = `${path.join(home, "zcode")},${path.join(home, "zcode")}`;
    const result = await collectZcode(home);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      inputTokens: 60,
      cachedInputTokens: 25,
      cacheCreationTokens: 15,
      outputTokens: 10,
      totalTokens: 120,
      extraTotalTokens: 10,
      pricingModel: "zai/glm-5.3",
      timestamp: "2026-08-16T19:37:22.666Z",
    });
  });

  it.each(["configured", "acp"])("decodes Antigravity %s metadata, counts retries and merges copied identities", async (mode) => {
    const home = await root();
    const dir = mode === "acp" ? path.join(home, ".gemini/antigravity-acp/conversations") : path.join(home, "antigravity", "conversations");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "session.db");
    const usage = proto(
      [1, 246],
      [2, 100],
      [3, 30],
      [5, 50],
      [9, 10],
      [10, 20],
      [11, "response-1"],
    );
    const retry = proto([1, 246], [2, 40], [3, 10], [11, "response-retry"]);
    const time = proto([1, 1786909042], [2, 666000000]);
    const generation = proto([
      1,
      proto(
        [3, 246],
        [4, usage],
        [9, proto([4, time])],
        [17, proto([2, retry])],
      ),
    ]);
    const step = proto([8, time], [9, usage], [24, proto([1, 246])]);
    sqlite(
      file,
      `CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,metadata BLOB);
      INSERT INTO gen_metadata VALUES(1,X'${generation.toString("hex")}'); INSERT INTO steps VALUES(1,X'${step.toString("hex")}');`,
    );
    await fs.copyFile(file, path.join(dir, "backup.db"));
    if (mode === "acp") delete process.env.ANTIGRAVITY_DATA_DIR;
    else process.env.ANTIGRAVITY_DATA_DIR = path.join(home, "antigravity");
    const result = await collectAntigravity(home);
    expect(result.events).toHaveLength(2);
    expect(
      result.events.reduce((sum, event) => sum + event.totalTokens, 0),
    ).toBe(230);
    expect(
      result.events.find((event) => event.inputTokens === 100),
    ).toMatchObject({
      model: "gemini-2.5-pro",
      outputTokens: 20,
      reasoningOutputTokens: 10,
    });
    expect(() => decodeProto(Buffer.from([10, 5, 0]))).toThrow("Truncated");
  });

  it("discovers Antigravity ACP usage in T3 provider profiles", async () => {
    const home = await root(); delete process.env.ANTIGRAVITY_DATA_DIR;
    const dir = path.join(home, ".t3-showai/userdata/providers/antigravity/profile-hash/antigravity-acp/conversations");
    await fs.mkdir(dir, { recursive: true });
    const usage = proto([1, 246], [2, 100], [3, 30], [11, "t3-acp-response"]);
    const metadata = proto([1, proto([3, 246], [4, usage], [9, proto([4, proto([1, 1786909042])])])]);
    sqlite(path.join(dir, "session.db"), `CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); INSERT INTO gen_metadata VALUES(1,X'${metadata.toString("hex")}');`);
    sqlite(path.join(path.dirname(dir), "conversation_summaries.db"), "CREATE TABLE conversation_summaries(id TEXT);");
    const result = await collectAntigravity(home);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ agent: "antigravity", model: "gemini-2.5-pro", totalTokens: 130 });
    expect(result.source.files).toBe(1);
    expect(result.source.warnings).toBeUndefined();
  });

  it("finds Orca, T3 Code and XDG Antigravity conversations, deduplicating linked databases", async () => {
    const home = await root();
    delete process.env.ANTIGRAVITY_DATA_DIR;
    process.env.XDG_CONFIG_HOME = path.join(home, "xdg");
    process.env.APPDATA = path.join(home, "roaming");
    process.env.ORCA_USER_DATA_PATH = path.join(home, "orca-dev");
    process.env.T3CODE_HOME = "~/t3-dev";
    const folders = [
      ".config/antigravity/conversations",
      "xdg/antigravity/conversations",
      "Library/Application Support/orca/agy-sessions/agent-a/conversations",
      "xdg/orca/agy-sessions/agent-b/conversations",
      "roaming/orca/agy-sessions/agent-c/conversations",
      "orca-dev/agy-sessions/agent-d/conversations",
      ".gemini/sessions/agent-e/conversations",
      ".t3/userdata/providers/antigravity/agent-f/antigravity-acp/conversations",
      "t3-dev/dev/providers/antigravity/agent-g/antigravity-acp/conversations",
    ];
    for (const [index, folder] of folders.entries()) {
      const dir = path.join(home, folder);
      await fs.mkdir(dir, { recursive: true });
      const usage = proto([1, 246], [2, 100], [3, 30]);
      const metadata = proto([1, proto([3, 246], [4, usage], [9, proto([4, proto([1, 1786909042])])])]);
      sqlite(path.join(dir, `session-${index}.db`), `CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); INSERT INTO gen_metadata VALUES(1,X'${metadata.toString("hex")}');`);
      sqlite(path.join(path.dirname(dir), "conversation_summaries.db"), "CREATE TABLE conversation_summaries(id TEXT);");
    }
    const link = path.join(home, "orca-dev/agy-sessions/alias");
    await fs.symlink(path.join(home, "xdg/orca/agy-sessions/agent-b"), link, "junction");
    const result = await collectAntigravity(home);
    expect(result.source).toMatchObject({ files: folders.length, exists: true });
    expect(result.source.warnings).toBeUndefined();
    expect(result.events).toHaveLength(folders.length);
    expect(result.events.every(event => event.totalTokens === 130)).toBe(true);

    process.env.ANTIGRAVITY_DATA_DIR = path.dirname(path.join(home, folders[0]));
    const configured = await collectAntigravity(home);
    expect(configured.source.files).toBe(1);
    expect(configured.source.warnings).toBeUndefined();
    expect(configured.events).toHaveLength(1);
  });

  it("lets OpenClaw SQLite win over migrated JSONL while keeping separate sessions", async () => {
    const home = await root();
    const file = path.join(home, "agents/main/agent/openclaw-agent.sqlite");
    await fs.mkdir(path.dirname(file), { recursive: true });
    const message = {
      id: "evt-1",
      type: "message",
      timestamp: "2026-01-30T06:18:55.279Z",
      message: {
        role: "assistant",
        model: "gpt-5.2",
        usage: {
          input: 1660,
          output: 55,
          cacheRead: 108928,
          cost: { total: 0.02 },
        },
      },
    };
    sqlite(
      file,
      "CREATE TABLE transcript_events(session_id TEXT,seq INTEGER,event_json TEXT,created_at INTEGER);",
    );
    sqlite(
      file,
      `INSERT INTO transcript_events VALUES('abc',1,'${JSON.stringify(message)}',1769753935279); INSERT INTO transcript_events VALUES('abc',2,'not json',1769753935279);`,
    );
    const legacy = parseOpenClawJsonl(
      jsonl({
        ...message,
        message: {
          ...message.message,
          usage: { ...message.message.usage, cost: { total: 0.01 } },
        },
      }),
      { sourcePath: "abc.jsonl" },
    );
    const stored = await collectOpenClawDatabases([home]);
    expect(mergeOpenClawStores(legacy, stored.events)).toHaveLength(1);
    expect(mergeOpenClawStores(legacy, stored.events)[0].recordedCostUsd).toBe(
      "0.02",
    );
  });

  it("accepts Kimi Code turn records and ignores cumulative session records", () => {
    const usage = {
      inputOther: 3064,
      output: 76,
      inputCacheRead: 14848,
      inputCacheCreation: 0,
    };
    const events = parseKimiWireJsonl(
      jsonl(
        {
          type: "usage.record",
          model: "kimi-code/kimi-for-coding",
          usage,
          usageScope: "turn",
          time: 1782113184943,
        },
        {
          type: "usage.record",
          model: "kimi-code/kimi-for-coding",
          usage,
          usageScope: "session",
          time: 1782113185000,
        },
      ),
      { sourcePath: "sessions/workspace/session-b/agents/agent-1/wire.jsonl" },
    );
    expect(events).toHaveLength(1);
    expect(events[0].totalTokens).toBe(17988);
  });

  it("counts remote Codex compaction once and suppresses one covered by an advancing token_count", () => {
    const context = { type: "turn_context", payload: { model: "gpt-5.5" } };
    const record = {
      timestamp: "2026-09-01T00:00:02Z",
      type: "token_usage_record",
      payload: {
        response_id: "compact-1",
        usage: {
          input_tokens: 300,
          cached_input_tokens: 200,
          output_tokens: 30,
        },
      },
    };
    const marker = {
      type: "compacted",
      payload: { compaction_response_id: "compact-1" },
    };
    expect(
      parseCodexJsonl(jsonl(context, record, marker, record), {
        sourcePath: "rollout.jsonl",
      }),
    ).toHaveLength(1);
    const count = {
      timestamp: "2026-09-01T00:00:03Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: record.payload.usage,
          total_token_usage: record.payload.usage,
        },
      },
    };
    expect(
      parseCodexJsonl(jsonl(context, record, count, marker), {
        sourcePath: "rollout.jsonl",
      }),
    ).toHaveLength(1);
    const remote = parseCodexJsonl(jsonl(context, record, marker), {
      sourcePath: "parent.jsonl",
    });
    const child = remote.map((event) => ({ ...event, sessionId: "child" }));
    expect(
      dedupeCodexSessions([
        {
          id: "parent",
          events: remote,
          compactions: new Map([["compact-1", record.timestamp]]),
        },
        {
          id: "child",
          parent: "parent",
          forkTime: "2026-09-02T00:00:00Z",
          events: child,
          compactions: new Map(),
        },
      ]),
    ).toHaveLength(1);
  });

  it("excludes Pi derived artifact transcripts and copied parent prefix", async () => {
    const home = await root();
    const dir = path.join(home, "sessions");
    const message = {
      type: "message",
      id: "entry-1",
      timestamp: "2026-01-02T00:00:00Z",
      message: {
        role: "assistant",
        model: "gpt-5.2",
        usage: { input: 100, output: 20 },
      },
    };
    await put(
      path.join(dir, "parent.jsonl"),
      jsonl(
        { type: "session", id: "parent", timestamp: "2026-01-01T00:00:00Z" },
        message,
      ),
    );
    await put(
      path.join(dir, "child.jsonl"),
      jsonl(
        {
          type: "session",
          id: "child",
          parentSession: "parent.jsonl",
          timestamp: "2026-01-03T00:00:00Z",
        },
        message,
        { ...message, id: "entry-2", timestamp: "2026-01-04T00:00:00Z" },
      ),
    );
    await put(path.join(dir, "subagent-artifacts/copy.jsonl"), jsonl(message));
    expect((await collectPiStores(home, [dir])).events).toHaveLength(2);
  });
});

function proto(...fields: Array<[number, number | string | Buffer]>): Buffer {
  const varint = (value: number): Buffer => {
    const result: number[] = [];
    let n = BigInt(value);
    do {
      result.push(Number(n & 127n) | (n > 127n ? 128 : 0));
      n >>= 7n;
    } while (n);
    return Buffer.from(result);
  };
  return Buffer.concat(
    fields.map(([key, value]) => {
      if (typeof value === "number")
        return Buffer.concat([varint(key * 8), varint(value)]);
      const data = typeof value === "string" ? Buffer.from(value) : value;
      return Buffer.concat([varint(key * 8 + 2), varint(data.length), data]);
    }),
  );
}
