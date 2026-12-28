import { reportSourceIssue } from "../source-input.js";

type JsonPath = Array<string | number>;
type BillingDuplicates = { fields: Set<string>; cache: Set<string> };
interface Frame {
  path: JsonPath | null;
  array: boolean;
  index: number;
  key?: string;
  seen?: Set<string>;
}

const iterationFields = new Set(["type", "model", "input_tokens", "output_tokens", "cache_read_input_tokens",
  "cache_creation_input_tokens", "cache_creation"]);
const cacheFields = new Set(["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"]);

// The line has passed JSON.parse. Walk its keys before relying on values
// that JSON.parse would overwrite when the journal repeats a field.
export function validatedClaudeIterations(line: string, usagePath: string[], iterations: unknown[], file: string): unknown[] {
  const target = [...usagePath, "iterations"];
  const stack: Frame[] = [];
  const duplicates = new Map<number, BillingDuplicates>();
  const token = /"(?:[^"\\]|\\.)*"|[{}\[\],]/gs;
  const colon = /\s*:/y;
  for (const match of line.matchAll(token)) {
    const value = match[0];
    const frame = stack.at(-1);
    if (value === "{" || value === "[") {
      const path = !frame ? [] : frame.path && [...frame.path, frame.array ? frame.index : frame.key ?? ""];
      const relevant = path && path.length <= target.length + 2 &&
        path.slice(0, target.length).every((segment, index) => segment === target[index]);
      stack.push({ path: relevant ? path : null, array: value === "[", index: 0 });
    } else if (value === "}" || value === "]") {
      stack.pop();
    } else if (value === ",") {
      if (frame?.array) frame.index++;
    } else if (frame?.path && !frame.array) {
      colon.lastIndex = match.index + value.length;
      if (!colon.test(line)) continue;
      const key = JSON.parse(value) as string;
      frame.key = key;
      const depth = frame.path.length;
      const index = frame.path[target.length];
      const list = depth === usagePath.length && key === "iterations";
      const iteration = depth === target.length + 1 && typeof index === "number" && iterationFields.has(key);
      const cache = depth === target.length + 2 && typeof index === "number" &&
        frame.path[target.length + 1] === "cache_creation" && cacheFields.has(key);
      if (!list && !iteration && !cache) continue;
      frame.seen ??= new Set();
      if (frame.seen.has(key)) {
        if (list) {
          reportSourceIssue(file, "duplicate Claude usage iterations");
          return [];
        }
        const repeated = duplicates.get(Number(index)) ?? { fields: new Set(), cache: new Set() };
        (cache ? repeated.cache : repeated.fields).add(key);
        duplicates.set(Number(index), repeated);
      }
      frame.seen.add(key);
    }
  }
  if (!duplicates.size) return iterations;
  return iterations.map((iteration, index) => {
    const repeated = duplicates.get(index);
    if (!repeated || !iteration || typeof iteration !== "object" || Array.isArray(iteration)) return iteration;
    reportSourceIssue(file, "duplicate Claude iteration usage field");
    const row = iteration as Record<string, unknown>;
    if (row.type === "advisor_message" || repeated.fields.has("type")) return null;
    const clean = Object.fromEntries(Object.entries(row).filter(([key]) => !repeated.fields.has(key)));
    if (repeated.cache.size && clean.cache_creation && typeof clean.cache_creation === "object" && !Array.isArray(clean.cache_creation)) {
      clean.cache_creation = Object.fromEntries(Object.entries(clean.cache_creation).filter(([key]) => !repeated.cache.has(key)));
    }
    return clean;
  });
}
