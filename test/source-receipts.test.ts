import { describe, expect, it } from "vitest";
import { parseSourceReceipt, type SourceSnapshot } from "../src/source-receipts.js";

const id = "a".repeat(64);
const digest = "b".repeat(64);
const scope = { agent: "codex", day: "2026-11-25" };
const snapshot: SourceSnapshot = { snapshot_version: "daily-v1", source_receipts: 1, daily: [],
  coverage: [{ ...scope, revision: 3, sources: [{ id, bytes: 100, digest, daily: [] }] }] };
const accepted = { accepted: 1, updated: 1, source_receipts: 1, conflicts: [], protected: [] };

describe("source upload receipts", () => {
  it("requires an explicit merge outcome even for HTTP success", () => {
    expect(() => parseSourceReceipt({ accepted: 1, updated: 1 }, snapshot)).toThrow(/receipt/i);
    expect(parseSourceReceipt(accepted, snapshot)).toMatchObject({ conflicts: [], protected: [] });
  });
  it("only accepts a retry anchor for a source and day in this batch", () => {
    const anchor = { ...scope, id, bytes: 60, digest };
    expect(parseSourceReceipt({ ...accepted, conflicts: [anchor] }, snapshot).conflicts).toEqual([anchor]);
    for (const invalid of [{ ...anchor, day: "2026-11-24" }, { ...anchor, id: "c".repeat(64) },
      { ...anchor, bytes: 101 }, { ...anchor, digest: "invalid" }]) {
      expect(() => parseSourceReceipt({ ...accepted, conflicts: [invalid] }, snapshot)).toThrow(/receipt/i);
    }
    expect(() => parseSourceReceipt({ ...accepted, conflicts: [anchor], protected: [{ ...scope, id }] }, snapshot)).toThrow(/receipt/i);
  });
});
