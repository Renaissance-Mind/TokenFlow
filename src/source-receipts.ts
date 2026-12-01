import type { UsageSnapshotPayload } from "./ingest-payload.js";
import { coverageKey, type Coverage } from "./sync-coverage.js";
import type { SourceAnchor } from "./sync-prefix.js";

export interface SourceSnapshot extends UsageSnapshotPayload {
  source_receipts: 1;
  coverage: Coverage[];
}
export interface RetainedSource { agent: string; day: string; id: string | null }
export interface SourceReceipt {
  accepted: number;
  updated: number;
  conflicts: SourceAnchor[];
  protected: RetainedSource[];
}

export function parseSourceReceipt(reply: Record<string, unknown>, snapshot: SourceSnapshot): SourceReceipt {
  const invalid = () => new Error("Invalid source receipt from TokenFlow server. The upload is still pending.");
  const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (reply.source_receipts !== 1 || !count(reply.accepted) || !count(reply.updated)
    || !Array.isArray(reply.conflicts) || !Array.isArray(reply.protected)) throw invalid();

  const submitted = new Map(snapshot.coverage.map(proof => [coverageKey(proof), new Map(proof.sources.map(s => [s.id, s.bytes]))]));
  const days = new Set([...snapshot.daily.map(coverageKey), ...submitted.keys()]);
  const seen = new Set<string>();
  function member(value: unknown): RetainedSource {
    if (!value || typeof value !== "object" || !("agent" in value) || typeof value.agent !== "string"
      || !("day" in value) || typeof value.day !== "string" || !("id" in value)) throw invalid();
    const { agent, day, id } = value;
    const key = coverageKey({ agent, day });
    if (!days.has(key) || (id !== null && (typeof id !== "string" || !submitted.get(key)?.has(id)))) throw invalid();
    const identity = JSON.stringify([agent, day, id]);
    if (seen.has(identity)) throw invalid();
    seen.add(identity);
    return { agent, day, id };
  }
  const conflicts = reply.conflicts.map((value: unknown): SourceAnchor => {
    const { agent, day, id } = member(value);
    if (id === null || !value || typeof value !== "object" || !("bytes" in value) || !count(value.bytes)
      || value.bytes >= submitted.get(coverageKey({ agent, day }))!.get(id)!
      || !("digest" in value) || typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest)) throw invalid();
    return { agent, day, id, bytes: value.bytes, digest: value.digest };
  });
  return { accepted: reply.accepted, updated: reply.updated, conflicts, protected: reply.protected.map(member) };
}
