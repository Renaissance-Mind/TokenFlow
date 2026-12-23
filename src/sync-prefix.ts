import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { Decompress, ZstdErrorCode } from "fzstd";
import { physicalSourcePath, sourceInputCategory } from "./source-input.js";
import { coverageKey, sourceId, type Coverage, type SourceProof } from "./sync-coverage.js";

export type SourceAnchor = Pick<Coverage, "agent" | "day"> & Pick<SourceProof, "id" | "bytes" | "digest">;

async function prefixDigests(file: string, lengths: number[], signal?: AbortSignal): Promise<Map<number, string>> {
  const offsets = [...new Set(lengths)].sort((a, b) => a - b);
  const digests = new Map<number, string>();
  const hash = createHash("sha256");
  let consumed = 0, next = 0;
  function consume(chunk: Uint8Array) {
    let start = 0;
    while (next < offsets.length && offsets[next] <= consumed + chunk.length) {
      const end = offsets[next] - consumed;
      hash.update(chunk.subarray(start, end));
      digests.set(offsets[next++], hash.copy().digest("hex"));
      start = end;
    }
    if (next < offsets.length) hash.update(chunk.subarray(start));
    consumed += chunk.length;
  }
  const compressed = file.endsWith(".zst") && file.includes(".jsonl");
  const nativePath = physicalSourcePath(file);
  try {
    const stat = await fs.stat(nativePath);
    if (!stat.isFile()) return digests;
    consume(new Uint8Array());
    const size = compressed ? stat.size : Math.min(stat.size, offsets[offsets.length - 1]);
    if (!size || next === offsets.length) return digests;
    const decoder = compressed ? new Decompress(consume) : null;
    for await (const bytes of createReadStream(nativePath, { end: size - 1, signal })) {
      if (decoder) decoder.push(bytes); else consume(bytes);
      if (next === offsets.length) return digests;
    }
    decoder?.push(new Uint8Array(), true);
  } catch (error) {
    signal?.throwIfAborted();
    const decodingFailure = compressed && error instanceof Error && "code" in error
      && typeof error.code === "number" && error.code >= ZstdErrorCode.InvalidData && error.code <= ZstdErrorCode.UnexpectedEOF;
    if (!decodingFailure && !sourceInputCategory(error)) throw error;
  }
  return digests;
}

export async function rebaseCoveragePrefixes(coverage: Coverage[], conflicts: SourceAnchor[], scannedFiles: string[], signal?: AbortSignal): Promise<{
  coverage: Coverage[]; unresolved: SourceAnchor[];
}> {
  signal?.throwIfAborted();
  if (!conflicts.length) return { coverage, unresolved: [] };
  const scopes = new Map(coverage.map(scope => [coverageKey(scope), new Map(scope.sources.map(source => [source.id, source]))]));
  const byId = new Map<string, Map<SourceAnchor, SourceProof>>();
  const unresolved = new Set(conflicts);
  for (const anchor of conflicts) {
    const source = scopes.get(coverageKey(anchor))?.get(anchor.id);
    if (!source || !Number.isSafeInteger(anchor.bytes) || anchor.bytes < 0 || anchor.bytes > source.bytes) continue;
    const requests = byId.get(source.id) ?? new Map<SourceAnchor, SourceProof>();
    requests.set(anchor, source);
    byId.set(source.id, requests);
  }

  const verified = new Map<string, SourceAnchor>();
  for (const file of scannedFiles) {
    if (!byId.size) break;
    const id = sourceId(file);
    const requests = byId.get(id);
    if (!requests) continue;
    signal?.throwIfAborted();
    const lengths = [...requests].flatMap(([anchor, source]) => [anchor.bytes, source.bytes]);
    const digests = await prefixDigests(file, lengths, signal);
    for (const [anchor, source] of requests) {
      if (digests.get(anchor.bytes) !== anchor.digest || digests.get(source.bytes) !== source.digest) continue;
      verified.set(`${coverageKey(anchor)}\0${id}`, anchor);
      unresolved.delete(anchor);
      requests.delete(anchor);
    }
    if (!requests.size) byId.delete(id);
  }
  signal?.throwIfAborted();
  return {
    coverage: coverage.map(scope => ({ ...scope, sources: scope.sources.map(source => {
      const anchor = verified.get(`${coverageKey(scope)}\0${source.id}`);
      return anchor ? { ...source, prefix_bytes: anchor.bytes, prefix_digest: anchor.digest } : source;
    }) })),
    unresolved: [...unresolved],
  };
}
