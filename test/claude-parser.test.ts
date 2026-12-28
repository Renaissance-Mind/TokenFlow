import { describe, expect, it } from "vitest";
import { parseClaudeJsonl } from "../src/sources/claude.js";
import { aggregateEvents } from "../src/usage-buckets.js";
import { toUsageSnapshotPayload } from "../src/ingest-payload.js";

describe("Claude Code parser", () => {
  it.each([false, true])("keeps valid sibling advice beside a duplicate token field in a wrapped record %s", wrapped => {
    const path = "/tmp/claude.jsonl";
    const message = '{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":10,"output_tokens":1,"iterations":[{"type":"advisor_message","model":"claude-opus-5","input_tokens":1000,"input_tokens":8,"output_tokens":1},{"type":"advisor_message","model":"claude-opus-5","input_tokens":9,"output_tokens":2}]}}';
    const row = '{"timestamp":"2026-09-15T12:00:00Z","message":' + message + '}';
    const line = wrapped ? '{"type":"progress","data":{"message":' + row + '}}' : row;
    expect(parseClaudeJsonl(line, { sourcePath: path }).map(event => [event.inputTokens, event.outputTokens]))
      .toEqual([[10, 1], [9, 2]]);
  });

  it("uses an independent cache duration to exclude advisors copied in compaction", () => {
    const line = '{"timestamp":"2026-01-01T00:00:00Z","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":0,"output_tokens":0,"cache_creation_input_tokens":0,"iterations":[{"type":"message","cache_creation":{"ephemeral_1h_input_tokens":4,"ephemeral_5m_input_tokens":7,"ephemeral_5m_input_tokens":1}},{"type":"advisor_message","model":"claude-opus-5","input_tokens":8,"output_tokens":1}]}}}';
    expect(parseClaudeJsonl(line, { sourcePath: "/tmp/claude.jsonl" })).toEqual([]);
  });

  it("skips Agent SDK forkSession copies even when the parent transcript is absent", () => {
    // Wire fields from ccusage's Agent SDK forkSession regression.
    const timestamp = "2026-12-17T00:00:00Z";
    const message = { id: "msg_parent", model: "claude-sonnet-4-20250514", usage: { input_tokens: 100, output_tokens: 10 } };
    const forkedFrom = { sessionId: "session-parent", messageUuid: "uuid-parent" };
    const copied = { type: "assistant", timestamp, sessionId: "session-fork", forkedFrom, message };
    const options = { sourcePath: "/fixture/projects/example/session-fork.jsonl" };
    const parse = (...rows: object[]) => parseClaudeJsonl(rows.map(row => JSON.stringify(row)).join("\n"), options);
    expect(parse(copied, { ...copied, sessionId: undefined },
      { sessionId: copied.sessionId, forkedFrom, data: { message: { timestamp, message } } })).toEqual([]);
    const retained = parse({ ...copied, forkedFrom: { sessionId: "session-fork" } },
      { ...copied, forkedFrom: { sessionId: 42 }, message: { ...message, id: "msg_new" } });
    expect(retained.map(event => event.totalTokens)).toEqual([110, 110]);
  });

  it("ignores zeroed Claude Code compaction copies with retained cache splits and advisor iterations", () => {
    // Claude Code 2.1.321 assistant rows from ccusage's compaction regression.
    const split = { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 };
    const counters = { input_tokens: 4, output_tokens: 50, cache_read_input_tokens: 100, cache_creation_input_tokens: 1000 };
    const usage = {
      ...counters,
      cache_creation: split,
      iterations: [
        { type: "message", ...counters, cache_creation: split },
        { type: "advisor_message", model: "claude-opus-5", input_tokens: 500, output_tokens: 200 },
      ],
    };
    const original = {
      timestamp: "2026-12-14T01:00:00Z", sessionId: "original", requestId: "req_advisor_compacted",
      type: "assistant", message: { id: "msg_advisor_compacted", model: "claude-sonnet-4-20250514", usage },
    };
    const continued = {
      ...original, sessionId: "continued",
      message: { ...original.message, usage: { ...usage, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    };
    const parse = (...rows: object[]) => parseClaudeJsonl(rows.map(row => JSON.stringify(row)).join("\n"), { sourcePath: "/fixture/claude.jsonl" });
    expect(parse(continued)).toEqual([]);
    expect(parse(continued, original).map(event => [event.inputTokens, event.outputTokens, event.cacheCreationTokens]))
      .toEqual([[4, 50, 1000], [500, 200, 0]]);
    const advisorOnly = { ...continued, message: { ...continued.message, usage: { ...continued.message.usage, cache_creation: {}, iterations: [usage.iterations[1]] } } };
    expect(parse(advisorOnly)).toMatchObject([{ inputTokens: 500, outputTokens: 200, totalTokens: 700 }]);
  });

  it("uses the reported cache-write count with an iteration split and rejects unsafe inferred totals", () => {
    const parse = (usage: object) => parseClaudeJsonl(JSON.stringify({
      timestamp: "2026-12-14T01:00:00Z",
      message: { model: "claude-sonnet-4-20250514", usage: { input_tokens: 4, output_tokens: 50, ...usage } },
    }), { sourcePath: "/fixture/claude.jsonl" });
    const message = (oneHour: number) => ({ type: "message", cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: oneHour } });
    const iterations = [message(20), message(50)];
    expect(parse({ cache_creation_input_tokens: 100, iterations })).toMatchObject([
      { cacheCreationTokens: 100, cacheCreation5mTokens: 30, cacheCreation1hTokens: 70, totalTokens: 154 },
    ]);
    expect(parse({ iterations })).toMatchObject([
      { cacheCreationTokens: 90, cacheCreation5mTokens: 20, cacheCreation1hTokens: 70, totalTokens: 144 },
    ]);
    const overflow = [message(Number.MAX_SAFE_INTEGER), message(1)];
    expect(parse({ iterations: overflow })).toEqual([]);
    expect(parse({ cache_creation_input_tokens: 100, iterations: overflow })).toMatchObject([
      { cacheCreationTokens: 100, cacheCreation5mTokens: 0, cacheCreation1hTokens: 100, totalTokens: 154 },
    ]);
  });

  it.each([false, true])("prefers recorded Fast over a Standard copy with TTL details: %s", reverse => {
    const row = (fast: boolean) => ({ timestamp: "2026-05-22T02:34:40Z", sessionId: "s", requestId: "req-speed", message: { id: "msg_speed", model: "claude-opus-4-7", usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, speed: fast ? "fast" : "standard", ...(!fast ? { cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 60 } } : {}) } } });
    const events = parseClaudeJsonl((reverse ? [row(true), row(false)] : [row(false), row(true)]).map(row => JSON.stringify(row)).join("\n"), { sourcePath: "/fixture/speed.jsonl" });
    expect(events).toHaveLength(1); expect(events[0].recordedServiceTier).toBe("fast");
  });
  it.each([false, true])("retains TTL detail from equal native copies in either order %s", reverse => {
    const base = { timestamp: "2026-05-22T02:34:40Z", sessionId: "s", requestId: "req-ttl", message: { id: "msg_ttl", model: "claude-sonnet-4-20250514", usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100 } } };
    const split = { ...base, message: { ...base.message, usage: { ...base.message.usage, cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 60 } } } };
    const events = parseClaudeJsonl((reverse ? [split, base] : [base, split]).map(row => JSON.stringify(row)).join("\n"), { sourcePath: "/fixture/ttl.jsonl" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ inputTokens: 10, cacheCreationTokens: 100, cacheCreation5mTokens: 40, cacheCreation1hTokens: 60, totalTokens: 115 });
    expect(aggregateEvents(events)[0].cost.totalUsd).toBe("0.000615");
  });
  it("deduplicates requestless Responses IDs across content-block timestamps within a session", () => {
    // Official ccusage f49593c requestless_response_message_id_content_blocks fixture.
    const row = (timestamp: string, sessionId = "session-a", requestId?: string) => ({ timestamp, sessionId, requestId,
      message: { id: "resp_0123456789abcdef", model: "gpt-5.5", usage: { input_tokens: 100, output_tokens: 25 } } });
    const first = "2026-05-22T02:34:40.000Z", later = "2026-05-22T02:34:40.500Z";
    const parse = (rows: object[]) => parseClaudeJsonl(rows.map(row => JSON.stringify(row)).join("\n"), { sourcePath: "/fixture/claude.jsonl" });
    expect(parse([row(first), row(later)])).toHaveLength(1);
    expect(parse([row(first), row(later), row(first, "session-b")])).toHaveLength(2);
    expect(parse([row(first, "session-a", "request-a"), row(later, "session-a", "request-b")])).toHaveLength(2);
    const gateway = (timestamp: string) => ({ ...row(timestamp), message: { ...row(timestamp).message, id: "gateway-placeholder" } });
    expect(parse([gateway(first), gateway(later)])).toHaveLength(2);
  });
  it("keeps a native cost-only record for an unknown model", () => {
    const events = parseClaudeJsonl(JSON.stringify({ timestamp: "2026-09-15T12:00:00Z", costUSD: 0.5,
      message: { model: "private-model", usage: { input_tokens: 0, output_tokens: 0 } } }), { sourcePath: "/fixture/claude.jsonl" });
    expect(events).toHaveLength(1);
    expect(aggregateEvents(events)[0]).toMatchObject({ totalTokens: 0, pricingStatus: "priced", cost: { totalUsd: "0.500000" } });
  });
  it("retains upstream costUSD and prices only the unrecorded token subset", () => {
    // ccusage ea28984 claude_cli.rs auto_mode_breakdowns_report_the_stored_part_of_cost.
    const rows = [
      { timestamp: "2026-09-15T12:00:00Z", sessionId: "session-a", requestId: "request-a", message: { id: "message-a", model: "claude-sonnet-4-20250514", usage: { input_tokens: 1000, output_tokens: 100 } } },
      { timestamp: "2026-09-15T12:01:00Z", sessionId: "session-a", requestId: "request-b", costUSD: 0.5, message: { id: "message-b", model: "claude-sonnet-4-20250514", usage: { input_tokens: 500, output_tokens: 10 } } },
    ];
    const events = parseClaudeJsonl(rows.map(row => JSON.stringify(row)).join("\n"), { sourcePath: "/fixture/claude.jsonl" });
    expect(events[1].recordedCostUsd).toBe("0.5");
    const payload = toUsageSnapshotPayload(aggregateEvents(events));
    expect(payload.daily[0].total_cost_usd).toBe("0.504500");
    expect(payload.daily[0].slots[0]).toMatchObject({ recorded_cost_usd: "0.500000", recorded_usage: { input_tokens: 500, output_tokens: 10 } });
  });
  it.each([0, 0.5, -1, null, false, "0.5"])("validates recorded Claude cost %s without losing token usage", costUSD => {
    const events = parseClaudeJsonl(JSON.stringify({ timestamp: "2026-09-15T12:00:00Z", costUSD, message: { model: "private-model", usage: { input_tokens: 10, output_tokens: 1 } } }), { sourcePath: "/fixture/claude.jsonl" });
    expect(events[0].recordedCostUsd).toBe(typeof costUSD === "number" && costUSD >= 0 ? String(costUSD) : undefined);
    expect(events[0].totalTokens).toBe(11);
  });
  it("deduplicates repeated assistant usage rows by upstream message id", () => {
    const repeated = {
      timestamp: "2026-06-09T02:12:00.000Z",
      requestId: "req-1",
      message: {
        id: "msg-1",
        model: "claude-sonnet-4-6-20260217",
        usage: {
          input_tokens: 1_000,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 2_000,
          output_tokens: 300,
        },
      },
    };
    const jsonl = [JSON.stringify(repeated), JSON.stringify({ ...repeated, uuid: "outer-2" })].join(
      "\n",
    );

    const events = parseClaudeJsonl(jsonl, { sourcePath: "/tmp/claude.jsonl" });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      agent: "claude",
      model: "claude-sonnet-4-6",
      bucketStart: "2026-06-09T02:00:00.000Z",
      inputTokens: 1_000,
      cachedInputTokens: 2_000,
      outputTokens: 300,
      reasoningOutputTokens: 0,
      totalTokens: 3_400,
    });
  });

  it("labels fast usage with a display model suffix while keeping base pricing", () => {
    const jsonl = JSON.stringify({
      timestamp: "2026-06-09T02:12:00.000Z",
      requestId: "req-fast",
      message: {
        id: "msg-fast",
        model: "claude-opus-4-7",
        usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 2_000,
          output_tokens: 300,
          speed: "fast",
        },
      },
    });

    const events = parseClaudeJsonl(jsonl, { sourcePath: "/tmp/claude.jsonl" });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      agent: "claude",
      model: "claude-opus-4-7-fast",
      pricingModel: "claude-opus-4-7",
      costMultiplier: "6",
      bucketStart: "2026-06-09T02:00:00.000Z",
      inputTokens: 1_000,
      cachedInputTokens: 2_000,
      outputTokens: 300,
      totalTokens: 3_300,
    });
  });

  it("prices already-suffixed fast model names through the base model", () => {
    const jsonl = JSON.stringify({
      timestamp: "2026-06-09T02:12:00.000Z",
      requestId: "req-fast-model",
      message: {
        id: "msg-fast-model",
        model: "claude-opus-4-8-fast",
        usage: {
          input_tokens: 1_000,
          output_tokens: 300,
        },
      },
    });

    const events = parseClaudeJsonl(jsonl, { sourcePath: "/tmp/claude.jsonl" });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      model: "claude-opus-4-8-fast",
      pricingModel: "claude-opus-4-8",
      costMultiplier: "2",
    });
  });

  it("keeps fast pricing for known Claude models with display aliases", () => {
    withCcusageModelAliases("claude-opus-4-8=mythos-5", () => {
      const jsonl = JSON.stringify({
        timestamp: "2026-06-09T02:12:00.000Z",
        requestId: "req-fast-alias",
        message: {
          id: "msg-fast-alias",
          model: "claude-opus-4-8",
          usage: {
            input_tokens: 1_000,
            output_tokens: 300,
            speed: "fast",
          },
        },
      });

      const events = parseClaudeJsonl(jsonl, { sourcePath: "/tmp/claude.jsonl" });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        model: "mythos-5-fast",
        pricingModel: "claude-opus-4-8",
        costMultiplier: "2",
      });
    });
  });
});

function withCcusageModelAliases<T>(value: string, callback: () => T): T {
  const previous = process.env.CCUSAGE_MODEL_ALIASES;
  process.env.CCUSAGE_MODEL_ALIASES = value;
  try {
    return callback();
  } finally {
    if (previous === undefined) delete process.env.CCUSAGE_MODEL_ALIASES;
    else process.env.CCUSAGE_MODEL_ALIASES = previous;
  }
}
