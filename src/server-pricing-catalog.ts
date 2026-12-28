import fs from "node:fs/promises";
import { tokenFlowFetch, type HttpResponse } from "./http-client.js";
import os from "node:os";
import path from "node:path";
import { tokenUsageDir } from "./config.js";
import type { PricingProfile, PricingRate } from "./types.js";

export interface PricingCatalog {
  version: string;
  profiles: PricingProfile[];
}
const rateFields = [
  "inputUsdPerMillion",
  "outputUsdPerMillion",
  "cacheReadUsdPerMillion",
  "cacheCreationUsdPerMillion",
  "inputAbove200kUsdPerMillion",
  "outputAbove200kUsdPerMillion",
  "cacheReadAbove200kUsdPerMillion",
  "cacheCreationAbove200kUsdPerMillion",
  "fastMultiplier",
  "flexMultiplier",
  "ultrafastMultiplier",
  "cacheCreation1hUsdPerMillion",
  "cacheCreation1hAbove200kUsdPerMillion",
] as const;

function parseRates(row: Record<string, unknown>, requireBase: boolean): Partial<PricingRate> {
  const rates: Partial<PricingRate> = {};
  for (const [index, key] of rateFields.entries()) {
    const rate = row[key];
    if (rate === undefined && (!requireBase || index >= 4)) continue;
    if (typeof rate !== "string" || !rate.trim() || !Number.isFinite(Number(rate)) || Number(rate) < 0) {
      throw new Error(`Invalid server pricing rate: ${key}`);
    }
    rates[key] = rate;
  }
  const threshold = row.longContextThresholdTokens;
  if (threshold !== undefined) {
    if (typeof threshold !== "number" || !Number.isSafeInteger(threshold) || threshold <= 0) {
      throw new Error("Invalid server pricing context threshold");
    }
    rates.longContextThresholdTokens = threshold;
  }
  return rates;
}

function parseHistory(raw: unknown): NonNullable<PricingProfile["history"]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid server pricing history");
  const history = raw as Record<string, unknown>;
  const vendor = history.vendor;
  if ((vendor !== "openai" && vendor !== "anthropic") || !Array.isArray(history.periods) || !history.periods.length) {
    throw new Error("Invalid server pricing history");
  }
  let previous = 0;
  const periods = history.periods.map((value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid server pricing period");
    const { until, rates } = value as Record<string, unknown>;
    if (typeof until !== "number" || !Number.isSafeInteger(until) || until <= previous ||
        !rates || typeof rates !== "object" || Array.isArray(rates)) throw new Error("Invalid server pricing period");
    previous = until;
    return { until, rates: parseRates(rates as Record<string, unknown>, false) };
  });
  return { vendor, periods };
}

export function parsePricingCatalog(value: unknown): PricingCatalog {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid server pricing catalog");
  const catalog = value as Record<string, unknown>;
  if (
    typeof catalog.version !== "string" ||
    !catalog.version ||
    !Array.isArray(catalog.profiles)
  )
    throw new Error("Invalid server pricing catalog version/profiles");
  const profiles = catalog.profiles.map((raw: unknown): PricingProfile => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error("Invalid server pricing profile");
    const row = raw as Record<string, unknown>;
    if (
      typeof row.modelId !== "string" ||
      !row.modelId ||
      typeof row.displayName !== "string"
    )
      throw new Error("Invalid server pricing model identity");
    const profile: Record<string, unknown> = {
      modelId: row.modelId,
      displayName: row.displayName,
      ...parseRates(row, true),
    };
    if (row.history !== undefined) profile.history = parseHistory(row.history);
    if (row.pricingSource !== undefined) {
      if (!["litellm", "models.dev", "curated", "supplemental"].includes(String(row.pricingSource))) throw new Error("Invalid pricing source");
      profile.pricingSource = row.pricingSource;
    }
    if (row.vendorModel !== undefined) {
      if (typeof row.vendorModel !== "string" || !row.vendorModel) throw new Error("Invalid pricing vendor identity");
      profile.vendorModel = row.vendorModel;
    }
    if (row.exactOnly === true) profile.exactOnly = true;
    return profile as unknown as PricingProfile;
  });
  return { version: catalog.version, profiles };
}

function catalogPath(home: string) {
  return path.join(tokenUsageDir(home), "pricing-catalog.json");
}

export async function readPricingCatalog(
  serverUrl: string,
  home = os.homedir(),
): Promise<PricingCatalog | null> {
  const raw = await fs
    .readFile(catalogPath(home), "utf8")
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (!raw) return null;
  const stored = JSON.parse(raw) as { serverUrl?: string; catalog?: unknown };
  return stored.serverUrl === serverUrl
    ? parsePricingCatalog(stored.catalog)
    : null;
}

export async function writePricingCatalog(
  serverUrl: string,
  catalog: PricingCatalog,
  home = os.homedir(),
): Promise<void> {
  const file = catalogPath(home);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(
    temporary,
    JSON.stringify({ serverUrl, catalog: parsePricingCatalog(catalog) }),
    { mode: 0o600 },
  );
  await fs.rename(temporary, file);
}

export async function refreshPricingCatalog(
  serverUrl: string,
  home = os.homedir(),
): Promise<{ catalog: PricingCatalog | null; warning?: string }> {
  const cached = await readPricingCatalog(serverUrl, home);
  let response: HttpResponse;
  try {
    response = await tokenFlowFetch(`${serverUrl}/api/pricing/catalog`, {
      headers: cached ? { "If-None-Match": `"${cached.version}"` } : {},
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    return {
      catalog: cached,
      warning: `Server pricing catalog unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (response.status === 304 && cached) return { catalog: cached };
  if (response.status === 404) return { catalog: cached };
  if (!response.ok)
    return {
      catalog: cached,
      warning: `Server pricing catalog returned HTTP ${response.status}`,
    };
  const catalog = parsePricingCatalog(await response.json());
  await writePricingCatalog(serverUrl, catalog, home);
  return { catalog };
}
