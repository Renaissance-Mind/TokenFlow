import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { tokenUsageDir, DEFAULT_SERVER_URL, type TokenFlowConfig } from "./config.js";
import { eventRevision } from "./collection-parts.js";
import type { UsageEvent, UsageBucket, PricingProfile } from "./types.js";
import { fileVersion } from "./collection-cache.js";
import type { CollectionResult } from "./file-scan.js";
import { readPricingCatalog } from "./server-pricing-catalog.js";
import { summarizeLocal, localDate } from "./local-summary.js";
import { dashboardCache } from "./local-dashboard.js";
import { aggregateEvents } from "./usage-buckets.js";

// Buckets never cross UTC dates. Retain the previous scan's immutable events
// to reprice only dates whose inputs changed. A catalog update invalidates all.
interface DayBuckets { events: UsageEvent[]; buckets: UsageBucket[] }
let previousPricing: string | undefined;
let previousDays = new Map<string, DayBuckets>();

function aggregateLocal(events: UsageEvent[], profiles: PricingProfile[], pricing: string) {
  if (!eventRevision(events)) {
    previousDays.clear();
    return aggregateEvents(events, profiles);
  }
  const byDay = new Map<string, UsageEvent[]>();
  for (const event of events) {
    const date = event.bucketStart.slice(0, 10);
    let day = byDay.get(date);
    if (!day) byDay.set(date, day = []);
    day.push(event);
  }
  const next = new Map<string, DayBuckets>();
  const output: UsageBucket[] = [];
  for (const date of [...byDay.keys()].sort()) {
    const rows = byDay.get(date)!;
    const old = pricing === previousPricing ? previousDays.get(date) : undefined;
    const day = old && old.events.length === rows.length && rows.every((event, i) => event === old.events[i])
      ? old : { events: rows, buckets: aggregateEvents(rows, profiles) };
    next.set(date, day);
    for (const bucket of day.buckets) output.push(bucket);
  }
  previousPricing = pricing;
  previousDays = next;
  return output;
}

export async function publishLocalCache(collection: CollectionResult, config: TokenFlowConfig | null, buckets?: ReturnType<typeof aggregateEvents>) {
  const pricing = await readPricingCatalog(config?.serverUrl || DEFAULT_SERVER_URL);
  const profiles = [...pricing?.profiles || [], ...collection.pricingProfiles];
  const root = tokenUsageDir();
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const pricingKey = createHash("sha256").update(JSON.stringify(profiles)).digest("hex");
  const eventKey = collection.revision || collection.events;
  const inputRevision = createHash("sha256").update(JSON.stringify([eventKey, pricingKey, collection.sources, localDate(new Date()), new Date().getTimezoneOffset()])).digest("hex");
  const meta = await readJson(path.join(root, "local-cache-meta.json"));
  if (meta?.inputRevision === inputRevision && JSON.stringify(meta.file) === JSON.stringify(await fileVersion(path.join(root, "local-cache.json")))) return meta.summary as ReturnType<typeof summarizeLocal>;
  const summary = summarizeLocal(collection.events, profiles, collection.sources);
  const dashboard = dashboardCache(buckets || aggregateLocal(collection.events, profiles, pricingKey));
  const revision = createHash("sha256").update(JSON.stringify([dashboard.buckets, summary.sources, summary.today.date])).digest("hex");
  const snapshot = { revision, summary, dashboard };
  // Commit one canonical snapshot; keep the protocol-2 files for older Apps.
  for (const [name, value] of [["local-cache.json", snapshot], ["desktop-summary.json", summary], ["desktop-dashboard.json", dashboard]] as const) {
    const file = path.join(root, name), tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
    await fs.rename(tmp, file);
  }
  const file = path.join(root, "local-cache-meta.json"), tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ inputRevision, revision, summary, file: await fileVersion(path.join(root, "local-cache.json")) }), { mode: 0o600 });
  await fs.rename(tmp, file);
  return summary;
}

async function readJson(file: string): Promise<any | null> {
  const text = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!text) return null;
  try { return JSON.parse(text); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; return null; }
}
export async function readLocalCache(): Promise<{ summary: ReturnType<typeof summarizeLocal>; dashboard: ReturnType<typeof dashboardCache> } | null> {
  return readJson(path.join(tokenUsageDir(), "local-cache.json"));
}
