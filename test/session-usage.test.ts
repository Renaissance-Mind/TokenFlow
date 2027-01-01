import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { collectLocalUsage } from "../src/file-scan.js";
import { formatSessionUsage, readCodexSessionUsage, readModelTokens } from "../src/session-usage.js";
import { formatCostShare, formatSessionTokens } from "../src/session-usage-format.js";

const originalEnv = { ...process.env };
let home: string;
let codex: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "tokenflow-sessions-"));
  codex = path.join(home, ".codex");
  process.env = { PATH: originalEnv.PATH, HOME: home, USERPROFILE: home, TOKENFLOW_HOME: path.join(home, "data"), TOKENFLOW_SCAN_HOME: home };
  await fs.mkdir(path.join(codex, "sessions"), { recursive: true });
  await fs.mkdir(path.join(codex, "archived_sessions"), { recursive: true });
});

afterEach(async () => {
  process.env = { ...originalEnv };
  await fs.rm(home, { recursive: true, force: true });
});

const meta = (payload: object) => ({ type: "session_meta", timestamp: "2026-10-01T00:00:00Z", payload });
const usage = (timestamp: string, input: number, model = "gpt-5") => ({
  timestamp, type: "event_msg", payload: { type: "token_count", info: { model, last_token_usage: { input_tokens: input, output_tokens: 20, cached_input_tokens: 50, total_tokens: input + 20 } } },
});
const lines = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

it("exports each model in a mixed session once without session metadata or cost estimates", async () => {
  const session = lines(
    meta({ id: "private-id", cwd: "/private/project" }),
    usage("2026-10-15T00:00:00Z", 100, "gpt-5"),
    usage("2026-10-15T01:00:00Z", 90, "other-model"),
    usage("2026-10-15T01:05:00Z", 60, "gpt-5"),
    usage("2026-10-16T00:00:00Z", 500, "outside"),
  );
  await fs.writeFile(path.join(codex, "sessions", "private.jsonl"), session);
  const options = { agent: "codex", from: "2026-10-15", to: "2026-10-15", timeZone: "UTC" };
  const report = await readModelTokens(options);
  const zero = { cacheCreationTokens: 0, cacheCreation1hTokens: 0, reasoningOutputTokens: 0, extraTotalTokens: 0 };
  expect(report).toEqual({
    from: options.from, to: options.to, timeZone: "UTC", skippedLogs: 0,
    models: [
      { ...zero, agent: "codex", model: "gpt-5", inputTokens: 160, cachedInputTokens: 100, outputTokens: 40, totalTokens: 200 },
      { ...zero, agent: "codex", model: "other-model", inputTokens: 90, cachedInputTokens: 50, outputTokens: 20, totalTokens: 110 },
    ],
  });
  const original = await readCodexSessionUsage(options);
  expect(report.models.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(original.totals.totalTokens);
  expect((await readModelTokens({ ...options, agent: "claude" })).models).toEqual([]);
});

it("attributes only in-range usage to resumed, archived and forked sessions in the reporting timezone", async () => {
  const start = "2026-10-14T16:00:00Z";
  const shared = usage(start, 100);
  const projectPath = path.join(home, "a project");
  const main = lines(meta({ id: "parent", cwd: projectPath }),
    usage("2026-10-14T15:59:59Z", 200), shared, usage("2026-10-15T16:00:00Z", 200));
  await fs.writeFile(path.join(codex, "sessions", "parent.jsonl"), main);
  await fs.writeFile(path.join(codex, "archived_sessions", "parent.jsonl"), main);
  await fs.writeFile(path.join(codex, "archived_sessions", "child.jsonl"), lines(
    { ...meta({ id: "child", cwd: projectPath, forked_from_id: "parent" }), timestamp: start },
    usage("2026-10-14T15:59:59Z", 200), shared, usage("2026-10-14T16:02:00Z", 300, "unpriced-test-model"),
  ));
  await fs.writeFile(path.join(codex, "session_index.jsonl"), lines(
    { id: "parent", thread_name: "Old title" }, { id: "parent", thread_name: "Renamed session" },
  ) + '{"incomplete":');

  const report = await readCodexSessionUsage({ from: "2026-10-15", to: "2026-10-15", timeZone: "Asia/Singapore" });
  expect(report.sessions).toEqual([
    expect.objectContaining({ sessionId: "parent", title: "Renamed session", projectPath, totalTokens: 120, cachedInputTokens: 50, unpricedTokens: 0, firstUsedAt: "2026-10-14T16:00:00.000Z" }),
    expect.objectContaining({ sessionId: "child", parentSessionId: "parent", projectPath, totalTokens: 320, unpricedTokens: 320, costUsd: null }),
  ]);
  expect(report.projects).toEqual([expect.objectContaining({ projectPath, sessionCount: 2, totalTokens: 440, cachedInputTokens: 100, unpricedTokens: 320, costUsd: report.sessions[0].costUsd })]);
  expect(Number(report.totals.costUsd)).toBeGreaterThan(0);
  expect(report.totals.totalTokens).toBe(440);
  expect(report.sessions[0].modelCosts).toEqual([{ model: "gpt-5", costUsd: report.sessions[0].costUsd, costSharePercent: 100 }]);
  expect(report.sessions[1].modelCosts).toEqual([{ model: "unpriced-test-model", costUsd: null, costSharePercent: null }]);
  const display = formatSessionUsage(report);
  expect(display).toContain("0.00032M unpriced tokens");
  expect(display).toContain('"gpt-5"');
  expect(display).not.toContain("100%");
});

it("combines the cost of each model across buckets and bases shares on priced dollars", async () => {
  await fs.writeFile(path.join(codex, "sessions", "multiple.jsonl"), lines(
    meta({ id: "multiple", cwd: home }),
    usage("2026-10-15T09:01:00Z", 100, "gpt-5-mini"),
    usage("2026-10-15T09:02:00Z", 100, "gpt-5"),
    usage("2026-10-15T10:01:00Z", 200, "gpt-5-mini"),
    usage("2026-10-15T10:02:00Z", 200, "gpt-5"),
    usage("2026-10-15T10:03:00Z", 100, "unpriced-test-model"),
  ));
  const report = await readCodexSessionUsage({ from: "2026-10-15", to: "2026-10-15", timeZone: "UTC" });
  const [session] = report.sessions;
  expect(session.totalTokens).toBe(800);
  const [full, mini, unknown] = session.modelCosts;
  expect(session.modelCosts.map(line => line.model)).toEqual(["gpt-5", "gpt-5-mini", "unpriced-test-model"]);
  expect(Number(full.costUsd)).toBeGreaterThan(Number(mini.costUsd));
  const priced = Number(full.costUsd) + Number(mini.costUsd);
  expect(priced).toBeCloseTo(Number(session.costUsd), 8);
  expect(full.costSharePercent).toBeCloseTo(Number(full.costUsd) / priced * 100, 6);
  expect(mini.costSharePercent).toBeCloseTo(100 - full.costSharePercent!, 6);
  expect(unknown).toEqual({ model: "unpriced-test-model", costUsd: null, costSharePercent: null });
  expect(session.unpricedTokens).toBe(120);
  const text = formatSessionUsage(report);
  expect(text).toContain(`    "gpt-5"  ${formatCostShare(full.costSharePercent!)}\n    "gpt-5-mini"  ${formatCostShare(mini.costSharePercent!)}\n    "unpriced-test-model"  unpriced`);
});

it("uses M or B for every token count and preserves small nonzero amounts and shares", () => {
  expect([0, 1, 320, 250_000, 1_234_567, 999_999_999, 1_000_000_000, 6_080_000_000].map(formatSessionTokens))
    .toEqual(["0M", "0.000001M", "0.00032M", "0.25M", "1.23M", "1B", "1B", "6.08B"]);
  expect([0, 0.01, 12.34, 99.99, 100].map(n => formatCostShare(n))).toEqual(["0%", "<0.1%", "12.3%", ">99.9%", "100%"]);
  expect(formatCostShare(null)).toBe("—");
});

it("reads a completed collection until another pass and accounts for missing metadata on compressed rollouts", async () => {
  await fs.copyFile(new URL("fixtures/codex-compressed/rollout.jsonl.zst", import.meta.url),
    path.join(codex, "archived_sessions", "rollout.jsonl.zst"));
  await collectLocalUsage(home);
  const query = { from: "2026-10-14", to: "2026-10-14", timeZone: "UTC" };
  const completed = await readCodexSessionUsage(query);
  expect(completed.sessions).toEqual([expect.objectContaining({ sessionId: "compressed-parent", projectPath: null, totalTokens: 120 })]);
  expect(completed.projects).toEqual([expect.objectContaining({ projectPath: null, sessionCount: 1 })]);
  await fs.writeFile(path.join(codex, "sessions", "later.jsonl"), lines(
    meta({ id: "later", cwd: home }), usage("2026-10-14T12:00:00Z", 500),
  ));

  expect(await readCodexSessionUsage(query)).toEqual(completed);
  await collectLocalUsage(home);
  const updated = await readCodexSessionUsage(query);
  expect(updated.sessions.map(row => row.sessionId)).toEqual(["later", "compressed-parent"]);
  expect(updated.totals.totalTokens).toBe(640);
  expect(new Date(updated.scannedAt).getTime()).toBeGreaterThanOrEqual(new Date(completed.scannedAt).getTime());
  await expect(readCodexSessionUsage({ from: "2026-10-15", to: "2026-10-14" })).rejects.toThrow(RangeError);
});
