import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { decompress } from "fzstd";
import { afterEach, describe, expect, it } from "vitest";
import { formatBotUsage, readBotSessionUsage } from "../src/bot-usage.js";
import { collectLocalUsage } from "../src/file-scan.js";
import { toUsageSnapshotPayload } from "../src/ingest-payload.js";
import { dashboardCache, localDashboardApi } from "../src/local-dashboard.js";
import { formatSessionUsage, readSessionUsage } from "../src/session-usage.js";
import { initializeSqliteReader } from "../src/sources/store-io.js";
import { aggregateEvents } from "../src/usage-buckets.js";

function zstdRawFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length >= 65536) throw new Error("Test helper supports up to 64 KiB");
  const header = Buffer.alloc(4 + 1 + 2 + 3);
  header.set([0x28, 0xb5, 0x2f, 0xfd], 0);
  // Single_Segment_Flag = 1 (bit 5), FCS_Field_Size = 2 bytes (bits 7..6 = 1 -> +256 offset)
  header[4] = 0x60;
  const fcs = Math.max(0, payload.length - 256);
  if (payload.length < 256) {
    const shortHeader = Buffer.alloc(4 + 1 + 1 + 3);
    shortHeader.set([0x28, 0xb5, 0x2f, 0xfd], 0);
    shortHeader[4] = 0x20;
    shortHeader[5] = payload.length;
    const blockHeader = (payload.length << 3) | 0x01;
    shortHeader[6] = blockHeader & 0xff;
    shortHeader[7] = (blockHeader >> 8) & 0xff;
    shortHeader[8] = (blockHeader >> 16) & 0xff;
    return Buffer.concat([shortHeader, payload]);
  }
  header.writeUInt16LE(fcs, 5);
  const blockHeader = (payload.length << 3) | 0x01;
  header[7] = blockHeader & 0xff;
  header[8] = (blockHeader >> 8) & 0xff;
  header[9] = (blockHeader >> 16) & 0xff;
  return Buffer.concat([header, payload]);
}

function sqlite(file: string, sql: string): void {
  execFileSync("sqlite3", [file, sql]);
}

const roots: string[] = [];
const originalEnv = { ...process.env };

afterEach(async () => {
  process.env = { ...originalEnv };
  for (const dir of roots.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tokenflow-bots-"));
  roots.push(dir);
  process.env.TOKENFLOW_HOME = path.join(dir, ".tokenusage");
  process.env.TOKENFLOW_SCAN_HOME = dir;
  process.env.CODEX_HOME = path.join(dir, ".codex");
  process.env.OPENCLAW_DIR = path.join(dir, ".openclaw");
  process.env.HERMES_HOME = path.join(dir, ".hermes");
  return dir;
}

describe("OpenClaw and Hermes bot usage accounting", () => {
  it("decompresses OpenClaw event_zstd rows, archives, and .jsonl.deleted.*.zst files while attributing bots", async () => {
    await initializeSqliteReader();
    expect(new TextDecoder().decode(decompress(zstdRawFrame("ok")))).toBe("ok");

    const home = await makeTempHome();
    const openclawRoot = path.join(home, ".openclaw");
    await fs.mkdir(openclawRoot, { recursive: true });
    await fs.writeFile(
      path.join(openclawRoot, "openclaw.json"),
      JSON.stringify({
        agents: {
          entries: {
            main: { name: "笨笨" },
            "content-ops": { name: "内容运营助理" },
          },
        },
      }),
    );

    const mainDb = path.join(openclawRoot, "agents/main/agent/openclaw-agent.sqlite");
    await fs.mkdir(path.dirname(mainDb), { recursive: true });
    sqlite(
      mainDb,
      [
        "CREATE TABLE transcript_events(session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER, event_zstd BLOB, message_role TEXT, navigation_custom_type TEXT);",
        "CREATE TABLE session_transcript_archives(session_id TEXT, encoding TEXT, archive_blob BLOB, created_at INTEGER);",
        "CREATE TABLE session_nodes(session_key TEXT, current_session_id TEXT, display_name TEXT, label TEXT, parent_session_key TEXT);",
        "INSERT INTO session_nodes VALUES('agent:main:main', 'sess-main-1', '日报汇总', NULL, NULL);",
        "INSERT INTO session_nodes VALUES('agent:main:subagent:1', 'sess-archived-1', '归档子任务', NULL, 'agent:main:main');",
      ].join(" "),
    );

    const plainEvent = JSON.stringify({
      id: "msg-plain",
      type: "message",
      timestamp: "2026-12-20T10:00:00.000Z",
      message: {
        role: "assistant",
        model: "gpt-5.2",
        usage: { input: 1000, output: 200, cacheRead: 500, totalTokens: 1700, cost: { total: 0.015 } },
      },
    });
    const compressedEvent = zstdRawFrame(
      JSON.stringify({
        id: "msg-zstd",
        type: "message",
        timestamp: "2026-12-20T10:05:00.000Z",
        message: {
          role: "assistant",
          model: "gpt-5.2",
          usage: { input: 2000, output: 400, cacheRead: 1000, totalTokens: 3400, cost: { total: 0 } },
        },
      }),
    ).toString("hex");
    const archivedSessionBlob = zstdRawFrame(
      [
        JSON.stringify({ type: "model_change", modelId: "gpt-5.2" }),
        JSON.stringify({
          id: "msg-arch",
          type: "message",
          timestamp: "2026-12-20T11:00:00.000Z",
          message: {
            role: "assistant",
            usage: { input: 500, output: 100, cacheRead: 0, totalTokens: 600, cost: { total: 0.005 } },
          },
        }),
      ].join("\n"),
    ).toString("hex");

    sqlite(
      mainDb,
      [
        `INSERT INTO transcript_events VALUES('sess-main-1', 1, '${plainEvent.replaceAll("'", "''")}', 1797760800000, NULL, 'assistant', NULL);`,
        `INSERT INTO transcript_events VALUES('sess-main-1', 2, NULL, 1797761100000, X'${compressedEvent}', 'assistant', NULL);`,
        `INSERT INTO transcript_events VALUES('sess-main-1', 3, NULL, 1797761100000, X'${zstdRawFrame('{"type":"message","message":{"role":"toolResult"}}').toString("hex")}', 'toolResult', NULL);`,
        `INSERT INTO session_transcript_archives VALUES('sess-archived-1', 'zstd', X'${archivedSessionBlob}', 1797764400000);`,
      ].join(" "),
    );

    const opsSessionsDir = path.join(openclawRoot, "agents/content-ops/sessions");
    await fs.mkdir(opsSessionsDir, { recursive: true });
    const deletedZstPath = path.join(
      opsSessionsDir,
      "sess-ops-deleted.jsonl.deleted.2026-12-20T12-00-00.000Z.deadbeef.zst",
    );
    await fs.writeFile(
      deletedZstPath,
      zstdRawFrame(
        JSON.stringify({
          id: "msg-ops-1",
          type: "message",
          timestamp: "2026-12-20T12:00:00.000Z",
          message: {
            role: "assistant",
            model: "gpt-5.2",
            usage: { input: 800, output: 200, cacheRead: 300, totalTokens: 1300, cost: { total: 0.012 } },
          },
        }) + "\n",
      ),
    );

    const collection = await collectLocalUsage(home);
    const openclawSource = collection.sources.find((s) => s.agent === "openclaw");
    expect(openclawSource?.warnings).toBeUndefined();

    const ocEvents = collection.events.filter((e) => e.agent === "openclaw");
    expect(ocEvents).toHaveLength(4);
    expect(ocEvents.filter((e) => e.bot === "main").reduce((s, e) => s + e.totalTokens, 0)).toBe(5700);
    expect(ocEvents.find((e) => e.messageId === "msg-zstd")?.recordedCostUsd).toBeUndefined();
    expect(ocEvents.find((e) => e.bot === "main")?.botName).toBe("笨笨");
    expect(ocEvents.find((e) => e.bot === "content-ops")).toMatchObject({
      bot: "content-ops",
      botName: "内容运营助理",
      totalTokens: 1300,
    });
  });

  it("discovers multiple Hermes profiles, splits by profile + channel, and emits cloud/local bot summaries and session drill-down", async () => {
    await initializeSqliteReader();
    const home = await makeTempHome();
    const hermesRoot = path.join(home, ".hermes");
    const coderProfileDir = path.join(hermesRoot, "profiles/coder");
    await fs.mkdir(coderProfileDir, { recursive: true });

    const defaultDb = path.join(hermesRoot, "state.db");
    sqlite(
      defaultDb,
      [
        "CREATE TABLE sessions(id TEXT, source TEXT, title TEXT, parent_session_id TEXT, model TEXT, billing_provider TEXT, started_at REAL, message_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL);",
        "INSERT INTO sessions VALUES('h-feishu-1', 'feishu', '飞书值班群', NULL, 'gpt-5.2', 'openai', 1797760800, 6, 2000, 500, 400, 0, 50, 0.02, 0.025);",
        "INSERT INTO sessions VALUES('h-weixin-1', 'weixin', '微信私聊', NULL, 'gpt-5.2', 'openai', 1797760900, 3, 1000, 200, 100, 0, 0, 0.01, 0);",
      ].join(" "),
    );

    const coderDb = path.join(coderProfileDir, "state.db");
    sqlite(
      coderDb,
      [
        "CREATE TABLE sessions(id TEXT, source TEXT, title TEXT, parent_session_id TEXT, model TEXT, billing_provider TEXT, started_at REAL, message_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL);",
        "INSERT INTO sessions VALUES('h-tg-1', 'telegram', 'Code Review Bot', NULL, 'gpt-5.2', 'openai', 1797760850, 4, 3000, 600, 0, 0, 0, 0.03, 0.03);",
      ].join(" "),
    );

    const collection = await collectLocalUsage(home);
    const hermesEvents = collection.events.filter((e) => e.agent === "hermes");
    expect(hermesEvents).toHaveLength(3);
    expect(hermesEvents.map((e) => [e.bot, e.botName, e.totalTokens]).sort()).toEqual([
      ["coder/telegram", "coder / telegram", 3600],
      ["default/feishu", "default / feishu", 2900],
      ["default/weixin", "default / weixin", 1300],
    ]);

    // All three bots ran in the same UTC half-hour slot (2026-12-20T10:00:00.000Z) on model gpt-5.2.
    const buckets = aggregateEvents(hermesEvents);
    expect(buckets).toHaveLength(3);

    const snapshot = toUsageSnapshotPayload(buckets, { deviceName: "Mac mini" });
    expect(snapshot.daily).toHaveLength(1);
    expect(snapshot.daily[0].total_tokens).toBe(7800);
    // Outer day slots merge colliding half-hour slots across bots so server slot keys remain unique.
    expect(snapshot.daily[0].slots).toHaveLength(1);
    expect(snapshot.daily[0].bots?.map((b) => [b.bot, b.bot_name, b.total_tokens])).toEqual([
      ["coder/telegram", "coder / telegram", 3600],
      ["default/feishu", "default / feishu", 2900],
      ["default/weixin", "default / weixin", 1300],
    ]);

    const cache = dashboardCache(buckets);
    const summary: any = localDashboardApi(
      cache,
      { deviceId: "dev-1", deviceName: "Mac mini" },
      "/api/usage/summary?from=2026-12-20&to=2026-12-20&time_zone=UTC",
    );
    expect(summary.totals.total_tokens).toBe("7800");
    expect(summary.bots).toHaveLength(3);

    const filtered: any = localDashboardApi(
      cache,
      { deviceId: "dev-1", deviceName: "Mac mini" },
      "/api/usage/summary?from=2026-12-20&to=2026-12-20&time_zone=UTC&agent=hermes&bot=coder%2Ftelegram",
    );
    expect(filtered.totals.total_tokens).toBe("3600");

    const drillDown = await readBotSessionUsage({
      from: "2026-12-20",
      to: "2026-12-20",
      timeZone: "UTC",
    });
    expect(drillDown.bots.map((b) => [b.bot, b.sessionCount, b.totalTokens])).toEqual([
      ["coder/telegram", 1, 3600],
      ["default/feishu", 1, 2900],
      ["default/weixin", 1, 1300],
    ]);
    expect(drillDown.sessions.find((s) => s.bot === "default/feishu")?.title).toBe("飞书值班群");

    const singleBot = await readBotSessionUsage({
      from: "2026-12-20",
      to: "2026-12-20",
      timeZone: "UTC",
      bot: "hermes:coder/telegram",
    });
    expect(singleBot.sessions).toHaveLength(1);
    expect(singleBot.sessions[0].title).toBe("Code Review Bot");

    const cliText = formatBotUsage(drillDown);
    expect(cliText).toContain("Local bots on this device");
    expect(cliText).toContain('[Hermes] "coder / telegram" (coder/telegram)');
    expect(cliText).toContain('"飞书值班群"');
  });

  it("attributes multi-harness coding sessions (Codex, Claude Code, Pi, OpenCode) to the same project", async () => {
    const home = await makeTempHome();
    process.env.TOKENFLOW_SCAN_HOME = home;
    process.env.TOKENFLOW_HOME = path.join(home, ".tokenusage");
    process.env.CODEX_HOME = path.join(home, ".codex");
    process.env.CLAUDE_HOME = path.join(home, ".claude");
    process.env.PI_AGENT_DIR = path.join(home, ".pi", "agent", "sessions");
    process.env.OPENCODE_DATA_DIR = path.join(home, ".local", "share", "opencode");

    const sharedRepo = path.join(home, "workspace", "shared-app");

    // 1. Codex session in sharedRepo
    await fs.mkdir(path.join(home, ".codex", "sessions"), { recursive: true });
    await fs.writeFile(
      path.join(home, ".codex", "sessions", "codex-1.jsonl"),
      [
        JSON.stringify({ type: "session_meta", timestamp: "2026-12-20T09:00:00Z", payload: { id: "codex-sess-1", cwd: sharedRepo } }),
        JSON.stringify({
          timestamp: "2026-12-20T09:01:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { model: "gpt-5", last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, total_tokens: 1100 } },
          },
        }),
      ].join("\n") + "\n",
    );

    // 2. Claude Code session in sharedRepo
    const claudeProjDir = path.join(home, ".claude", "projects", "-workspace-shared-app");
    await fs.mkdir(claudeProjDir, { recursive: true });
    await fs.writeFile(
      path.join(claudeProjDir, "claude-sess-1.jsonl"),
      [
        JSON.stringify({
          type: "user",
          sessionId: "claude-sess-1",
          cwd: sharedRepo,
          timestamp: "2026-12-20T09:10:00Z",
          message: { role: "user", content: "Fix cross-device project merging" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "claude-sess-1",
          cwd: sharedRepo,
          timestamp: "2026-12-20T09:11:00Z",
          requestId: "req_c1",
          message: {
            id: "msg_c1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 800, cache_read_input_tokens: 100, output_tokens: 200 },
          },
        }),
      ].join("\n") + "\n",
    );

    // 3. Pi session in sharedRepo
    const piProjDir = path.join(home, ".pi", "agent", "sessions", "--workspace-shared-app--");
    await fs.mkdir(piProjDir, { recursive: true });
    await fs.writeFile(
      path.join(piProjDir, "pi-sess-1.jsonl"),
      [
        JSON.stringify({ type: "session", id: "pi-sess-1", cwd: sharedRepo, timestamp: "2026-12-20T09:20:00Z" }),
        JSON.stringify({ type: "title", title: "Pi refactor pass", timestamp: "2026-12-20T09:20:05Z" }),
        JSON.stringify({
          type: "message",
          id: "pi-msg-1",
          timestamp: "2026-12-20T09:21:00Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 150, totalTokens: 650 },
          },
        }),
      ].join("\n") + "\n",
    );

    // 4. OpenCode SQLite session in sharedRepo
    const ocDir = path.join(home, ".local", "share", "opencode");
    await fs.mkdir(ocDir, { recursive: true });
    const ocDb = path.join(ocDir, "opencode.db");
    sqlite(
      ocDb,
      `
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session (id, directory, title, parent_id) VALUES ('oc-sess-1', '${sharedRepo.replaceAll("'", "''")}', 'OpenCode API wiring', NULL);
      INSERT INTO message (id, session_id, time_created, data) VALUES (
        'oc-m1',
        'oc-sess-1',
        ${Date.parse("2026-12-20T09:30:00Z")},
        '${JSON.stringify({ model: { id: "gpt-5", providerID: "openai" }, tokens: { input: 400, output: 100, reasoning: 0, cache: { read: 0, write: 0 }, total: 500 } }).replaceAll("'", "''")}'
      );
      `,
    );

    await initializeSqliteReader();
    const report = await readSessionUsage({
      from: "2026-12-20",
      to: "2026-12-20",
      timeZone: "UTC",
      allAgents: true,
    });

    expect(report.agent).toBe("all");
    expect(report.sessions).toHaveLength(4);
    expect(report.projects).toHaveLength(1);
    expect(report.projects[0]).toMatchObject({
      projectPath: sharedRepo,
      sessionCount: 4,
      agents: ["claude", "codex", "opencode", "pi"],
      totalTokens: 1100 + 1100 + 650 + 500,
    });
    expect(report.sessions.find((s) => s.agent === "claude")?.title).toBe("Fix cross-device project merging");
    expect(report.sessions.find((s) => s.agent === "pi")?.title).toBe("Pi refactor pass");
    expect(report.sessions.find((s) => s.agent === "opencode")?.title).toBe("OpenCode API wiring");

    const text = formatSessionUsage(report);
    expect(text).toContain("Local coding sessions on this device");
    expect(text).toContain("[claude, codex, opencode, pi]");
  });
});
