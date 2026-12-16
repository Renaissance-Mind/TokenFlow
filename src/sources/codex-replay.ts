import type { UsageEvent } from "../types.js";

export interface CodexSession {
  id: string;
  parent?: string;
  forkTime?: string;
  rewrittenBurst?: string | null;
  spawnedRecordIndex?: number;
  events: UsageEvent[];
  compactions: Map<string, string>;
}

function usageKey(event: UsageEvent): string {
  return [
    event.inputTokens,
    event.cachedInputTokens,
    event.cacheCreationTokens,
    event.outputTokens,
    event.reasoningOutputTokens,
    event.totalTokens,
  ].join("|");
}

interface ReplayStep {
  session: CodexSession;
  parent?: CodexSession;
  start: number;
  keys: string[];
  replacements: Array<[number, UsageEvent]>;
}

// The replay rules can affect earlier rows (request IDs and service tiers).
// Keep an undo log so a changed or deleted session only replays its suffix.
// The parent might sort after its child, so it is part of the dependency too.
export class CodexReplay {
  private steps: ReplayStep[] = [];
  private output: UsageEvent[] = [];
  private seen = new Map<string, number>();

  collect(sessions: CodexSession[]): UsageEvent[] {
    const byId = new Map(sessions.map(session => [session.id, session]));
    const parentOf = (s: CodexSession) => s.parent ? byId.get(s.parent) : undefined;
    let common = 0;
    while (common < sessions.length && common < this.steps.length) {
      const step = this.steps[common], session = sessions[common];
      if (step.session !== session || step.parent !== parentOf(session)) break;
      common++;
    }
    while (this.steps.length > common) {
      const step = this.steps.pop()!;
      this.output.length = step.start;
      for (const key of step.keys) this.seen.delete(key);
      for (let i = step.replacements.length - 1; i >= 0; i--) {
        const [index, event] = step.replacements[i];
        this.output[index] = event;
      }
    }
    for (let i = common; i < sessions.length; i++) this.append(sessions[i], parentOf(sessions[i]));
    return this.output.slice();
  }

  private append(session: CodexSession, parent?: CodexSession) {
    const { output, seen } = this;
    const step: ReplayStep = { session, parent, start: output.length, keys: [], replacements: [] };
    this.steps.push(step);
    const remember = (key: string, index: number) => {
      step.keys.push(key);
      seen.set(key, index);
    };
    const replace = (index: number, event: UsageEvent) => {
      if (index < step.start) step.replacements.push([index, output[index]]);
      output[index] = event;
    };
    const prefix =
      parent?.events.filter(
        (event) =>
          !event.messageId &&
          (!session.forkTime || event.timestamp <= session.forkTime),
      ) || [];
    const normal = session.events.filter((event) => !event.messageId);
    let replayIndex = 0;
    let matching = !!session.parent;
    let burstEnd: number | null = null;
    // Equal usage at one timestamp may describe multiple requests in one file.
    const occurrences = new Map<string, number>();
    for (const [eventIndex, event] of session.events.entries()) {
      if (session.spawnedRecordIndex !== undefined && eventIndex >= session.spawnedRecordIndex) {
        matching = false; burstEnd = null;
      }
      if (event.messageId) {
        const inherited = parent?.compactions.get(event.messageId);
        if (inherited && (!session.forkTime || inherited <= session.forkTime))
          continue;
      } else if (matching) {
        if (
          prefix[replayIndex] &&
          usageKey(event) === usageKey(prefix[replayIndex])
        ) {
          replayIndex++;
          continue;
        }
        matching = false;
        if (replayIndex === 0 && session.rewrittenBurst) {
          burstEnd = Date.parse(session.rewrittenBurst);
        } else if (
          replayIndex === 0 && session.rewrittenBurst === undefined &&
          normal.length > 1 &&
          (!session.forkTime || Math.abs(Date.parse(normal[0].timestamp) - Date.parse(session.forkTime)) <= 1000) &&
          Date.parse(normal[1].timestamp) >= Date.parse(normal[0].timestamp) &&
          Date.parse(normal[1].timestamp) - Date.parse(normal[0].timestamp) <=
            1000
        )
          burstEnd = Date.parse(normal[0].timestamp);
      }
      if (!event.messageId && burstEnd !== null) {
        const time = Date.parse(event.timestamp);
        if (time >= burstEnd && time - burstEnd <= 1000) {
          burstEnd = time;
          continue;
        }
        burstEnd = null;
      }
      const baseKey = `${session.id}|${event.timestamp}|${event.model}|${usageKey(event)}`;
      const occurrence = occurrences.get(baseKey) || 0;
      if (!event.messageId) occurrences.set(baseKey, occurrence + 1);
      const key = event.messageId || event.codexRequestId
        ? `request|${event.messageId || event.codexRequestId}`
        : `${baseKey}|${occurrence}`;
      const legacyKey = `${baseKey}|${occurrence}`;
      let previousIndex = seen.get(key);
      if (previousIndex === undefined && event.codexRequestId) {
        const standIn = seen.get(legacyKey);
        if (standIn !== undefined && !output[standIn].codexRequestId && output[standIn].sourcePath !== event.sourcePath) {
          replace(standIn, event); remember(key, standIn); continue;
        }
      }
      if (previousIndex === undefined && !event.messageId && !event.codexRequestId) previousIndex = seen.get(legacyKey);
      if (previousIndex === undefined) {
        remember(key, output.length);
        output.push(event);
        if (event.codexRequestId && !seen.has(legacyKey)) remember(legacyKey, output.length - 1);
      } else {
        const existing = output[previousIndex];
        if (existing.codexRequestId && !event.codexRequestId && !event.messageId) continue;
        const priority = { standard: 4, ultrafast: 3, fast: 2, flex: 1 };
        const previous = existing.recordedServiceTier ? priority[existing.recordedServiceTier] : 0;
        const incoming = event.recordedServiceTier ? priority[event.recordedServiceTier] : 0;
        if (incoming > previous) {
          replace(previousIndex, { ...existing, serviceTier: event.serviceTier,
            recordedServiceTier: event.recordedServiceTier, costMultiplier: event.costMultiplier });
        }
      }
    }
  }
}

export function dedupeCodexSessions(sessions: CodexSession[]): UsageEvent[] {
  return new CodexReplay().collect(sessions);
}
