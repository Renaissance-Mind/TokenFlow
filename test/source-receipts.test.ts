import http from "node:http";
import { once } from "node:events";
import { postSourceSnapshot } from "../src/api.js";
import { describe, expect, it } from "vitest";
import { parseSourceReceipt, type SourceSnapshot } from "../src/source-receipts.js";

const id = "a".repeat(64);
const digest = "b".repeat(64);
const scope = { agent: "codex", day: "2026-11-25" };
const snapshot: SourceSnapshot = { snapshot_version: "daily-v1", source_receipts: 1, daily: [],
  coverage: [{ ...scope, revision: 3, sources: [{ id, bytes: 100, digest, daily: [] }] }] };
const accepted = { accepted: 0, updated: 0, source_receipts: 1, conflicts: [], protected: [] };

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

it("recognizes a gateway body limit even when the response is plain text", async () => {
  const server = http.createServer((request, response) => {
    request.resume();
    const exceedsLimit = Number(request.headers["content-length"]) > 32;
    response.writeHead(exceedsLimit ? 413 : 204);
    response.end(exceedsLimit ? "Request body too large" : undefined);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    await expect(postSourceSnapshot(`http://127.0.0.1:${address.port}`, "tu_dev_test", snapshot)).rejects.toMatchObject({ status: 413 });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
