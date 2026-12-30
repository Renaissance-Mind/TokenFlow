import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { collectLocalUsage } from "../src/file-scan.js";
import { aggregateEvents } from "../src/usage-buckets.js";
import { toUsageSnapshotPayload } from "../src/ingest-payload.js";

const originalEnv = { ...process.env };
const homes: string[] = [];
afterEach(async () => { process.env = { ...originalEnv }; for (const home of homes.splice(0)) await fs.rm(home, { recursive: true, force: true }); });

describe("Claude transcript reconciliation", () => {
  const timestamp = "2026-09-15T12:00:00Z";
  const sessionId = "session-a";
  const row = (requestId: string | undefined, output: number, sidechain = false, at = timestamp) => ({
    timestamp: at, sessionId, requestId, isSidechain: sidechain,
    message: { id: "msg-a", model: "claude-sonnet-4-20250514",
      stop_reason: sidechain ? "end_turn" : null,
      usage: { input_tokens: 100, output_tokens: output } },
  });
  async function collect(files: Record<string, object[]>) {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "tokenflow-claude-replay-"));
    homes.push(home);
    process.env = { PATH: originalEnv.PATH, TMPDIR: os.tmpdir() };
    for (const [name, rows] of Object.entries(files)) {
      const file = path.join(home, ".claude/projects/project-a", name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, rows.map(value => JSON.stringify(value)).join("\n"));
    }
    return (await collectLocalUsage(home)).events.filter(event => event.agent === "claude");
  }
  it("keeps a completed subagent response and the parent transcript's identity", async () => {
    const progress = { type: "progress", sessionId, data: { type: "agent_progress", message: row("req-a", 1) } };
    const events = await collect({
      "session-a.jsonl": [progress, row(undefined, 1)],
      "session-a/subagents/agent-a.jsonl": [row("req-a", 41, true, "2026-09-15T12:00:02Z")],
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ sessionId, inputTokens: 100, outputTokens: 41 });
    expect(events[0].sourcePath).toMatch(/project-a\/session-a\.jsonl$/);
  });
  it("links sidechain copies across sessions without dropping a separate parent request", async () => {
    const primary = { ...row("primary", 2), costUSD: 1.5 };
    const repeated = { ...row("replay", 2, true), costUSD: 3.5 };
    const events = await collect({
      "session-a.jsonl": [{ ...primary, isSidechain: true }, { ...repeated, sessionId: "session-b" }, repeated, primary, primary,
        { ...row("separate", 9, false, "2026-09-15T12:00:05Z"), costUSD: 4 }],
    });
    expect(events.map(event => [event.outputTokens, event.recordedCostUsd])).toEqual([[2, "1.5"], [9, "4"]]);
  });
  it.each([false, true])("keeps distinct prompts under a reused gateway response ID in either order %s", async reverse => {
    const call = (request: string | undefined, input: number, output: number, time: string, sidechain = false) => {
      const entry = row(request, output, sidechain, time);
      return { ...entry, message: { ...entry.message, id: "msg_gateway_reused", usage: { input_tokens: input, output_tokens: output } } };
    };
    const second = "2026-09-15T12:00:02Z", third = "2026-09-15T12:00:05Z";
    const rows = [call(undefined, 100, 10, timestamp), call(undefined, 200, 20, second),
      call("rewrite", 200, 17, second, true), call("separate", 9, 4, third, true)];
    const events = await collect({ "session-a.jsonl": reverse ? rows.reverse() : rows });
    expect(events.map(event => event.totalTokens).sort((a, b) => a - b)).toEqual([13, 110, 220]);
  });
});

// Native SQLite and JSONL schemas from ccusage 72b8ad4 unified Claude Agent fixtures.
describe("OpenCode Claude Agent source deduplication", () => {
  it.each([
    ["linked", 156], ["missing", 156], ["empty", 156], ["sidechain", 187],
    ["next-day", 156], ["other-provider", 306], ["legacy", 306], ["copied-session", 156],
    ["copied-inline", 156], ["larger-copy", 256], ["main-after-sidechain", 156],
    ["parts", 156], ["parts-other-provider", 306], ["inline-before-parts", 156],
  ])("preserves accounting for %s source evidence", async (scenario, total) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "tokenflow-native-link-")); homes.push(home);
    process.env = { PATH: originalEnv.PATH, HOME: home, TMPDIR: os.tmpdir(), CODEX_HOME: path.join(home, ".codex") };
    const claudeDir = path.join(home, ".claude/projects/project-a"), data = path.join(home, ".local/share/opencode");
    await fs.mkdir(claudeDir, { recursive: true }); await fs.mkdir(data, { recursive: true });
    const row = { timestamp: "2026-01-02T00:00:00Z", sessionId: "claude-native-a", requestId: "req-a", costUSD: 0.01,
      message: { id: "msg-a", model: "claude-sonnet-4-20250514", usage: { input_tokens: 100, output_tokens: 50 } } };
    if (scenario !== "missing") await fs.writeFile(path.join(claudeDir, "a.jsonl"), JSON.stringify(scenario === "empty"
      ? { sessionId: row.sessionId, type: "user", message: { role: "user", content: "hi" } }
      : scenario === "sidechain" || scenario === "main-after-sidechain" ? { ...row, isSidechain: true, message: { ...row.message, usage: { input_tokens: 30, output_tokens: 1 } } } : row));
    if (scenario === "copied-session") await fs.writeFile(path.join(claudeDir, "b.jsonl"), JSON.stringify({ ...row, sessionId: "claude-native-b" }));
    if (["copied-inline", "larger-copy", "main-after-sidechain"].includes(scenario)) await fs.appendFile(path.join(claudeDir, "a.jsonl"), "\n" + JSON.stringify({ ...row, sessionId: "claude-native-b",
      ...(scenario === "larger-copy" ? { message: { ...row.message, usage: { input_tokens: 200, output_tokens: 50 } } } : {}) }));
    const nativeSession = ["copied-session", "copied-inline", "larger-copy", "main-after-sidechain"].includes(scenario) ? "claude-native-b" : "claude-native-a";
    const hasPartLink = scenario.startsWith("parts") || scenario === "inline-before-parts";
    const wrapper = { time: { created: Date.parse(scenario === "next-day" ? "2026-01-03T00:00:00Z" : row.timestamp) }, model: { id: "opus", providerID: scenario.endsWith("other-provider") ? "anthropic" : "claude-agent" },
      content: [null, { native: 5 }, { native: { sessionID: " " } }, { native: { sessionID: nativeSession } }], tokens: { input: 100, output: 50 }, cost: 0 };
    if (scenario.startsWith("parts")) wrapper.content = [];
    const table = scenario === "legacy" ? "message" : "session_message";
    const quote = (value: object) => JSON.stringify(value).replaceAll("'", "''");
    execFileSync("sqlite3", [path.join(data, "opencode.db"), `CREATE TABLE ${table}(id TEXT,session_id TEXT,type TEXT,time_created INTEGER,data TEXT);
      INSERT INTO ${table} VALUES('agent','oc-session','assistant',1767312000000,'${quote(wrapper)}');
      INSERT INTO ${table} VALUES('plain','plain-session','assistant',1767312000000,'${quote({ time: { created: 1767312000000 }, model: { id: "gpt-5", providerID: "openai" }, tokens: { input: 5, output: 1 } })}');`]);
    if (hasPartLink) {
      const part = quote({ native: { sessionID: scenario === "inline-before-parts" ? "other-session" : nativeSession } });
      execFileSync("sqlite3", [path.join(data, "opencode.db"), `CREATE TABLE session_part(message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
        INSERT INTO session_part VALUES('agent','oc-session',6,'text','{"native":{"sessionID":"later-session"}}');
        INSERT INTO session_part VALUES('agent','oc-session',1,'text','{');
        INSERT INTO session_part VALUES('agent','oc-session',2,'text','${quote({ native: { sessionID: "\t" } })}');
        INSERT INTO session_part VALUES('agent','oc-session',3,'text','${quote({ native: { sessionID: 123 } })}');
        INSERT INTO session_part VALUES('agent','oc-session',4,'text','${part}');`]);
    }
    const result = await collectLocalUsage(home);
    expect(result.events.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(total);
    expect((await collectLocalUsage(home)).events.reduce((sum, event) => sum + event.totalTokens, 0)).toBe(total);
    const payload = JSON.stringify(toUsageSnapshotPayload(aggregateEvents(result.events)));
    expect(payload).not.toContain("claude-native-");
    expect(payload).not.toContain("nativeClaudeSessionId");
  });
});
