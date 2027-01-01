#!/usr/bin/env node
import { runBackgroundCollector } from "./background.js";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import {
  getApiTokenStatus,
  getDeviceStatus,
  getUploadApiTokenStatus,
  ingestUsageSnapshot,
  pollDeviceFlow,
  renameDevice,
  startDeviceFlow,
  syncPing,
} from "./api.js";
import { tryOpenBrowser } from "./browser.js";
import { desktopAgentIsRunning, syncLocalUsage } from "./collector.js";
import {
  configPath,
  DEFAULT_SERVER_URL,
  normalizeServerUrl,
  readConfig,
  tokenUsageDir,
  writeConfig,
} from "./config.js";
import { collectLocalUsage } from "./file-scan.js";
import { installAutoSync } from "./scheduler.js";
import { readPricingCatalog, refreshPricingCatalog } from "./server-pricing-catalog.js";
import { formatBotUsage, readBotSessionUsage } from "./bot-usage.js";
import { formatSessionUsage, readModelTokens, readSessionUsage } from "./session-usage.js";
import { formatStatus, type UnpricedModelStatus } from "./status.js";
import {
  markSyncPlanUploaded,
  planIncrementalSync,
  readSyncState,
  writeSyncState,
} from "./sync-state.js";
import type { UsageBucket } from "./types.js";
import { resolveUpdatePackageSpec } from "./update.js";
import { desktopAction, runDesktopService } from "./desktop-service.js";
import { initializeSqliteReader } from "./sources/store-io.js";
import { aggregateEvents } from "./usage-buckets.js";

type Command = "init" | "login" | "sync" | "status" | "sessions" | "bots" | "device-name" | "update" | "logout" | "help";

export async function main(argv: string[]): Promise<void> {
  if (argv[0] === "desktop-service") return runDesktopService();
  await initializeSqliteReader();
  if (argv[0] === "collect") {
    if (argv.includes("--watch")) return runBackgroundCollector();
    await desktopAction("scan");
    return;
  }
  if (argv[0] === "--version" || argv[0] === "version") {
    const { readFile } = await import("node:fs/promises");
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    process.stdout.write(`${pkg.version}\n`); return;
  }
  const [rawCommand = "help", ...rest] = argv;
  const command = normalizeCommand(rawCommand);

  if (command === "help") {
    printHelp();
    return;
  }
  if (command === "init") return cmdInit(rest);
  if (command === "login") return cmdLogin(rest);
  if (command === "sync") return cmdSync(rest);
  if (command === "status") return cmdStatus();
  if (command === "sessions") return cmdSessions(rest);
  if (command === "bots") return cmdBots(rest);
  if (command === "device-name") return cmdDeviceName(rest);
  if (command === "update") return cmdUpdate(rest);
  if (command === "logout") return cmdLogout();
}

async function cmdInit(argv: string[]): Promise<void> {
  const options = parseOptions(argv);
  const serverUrl = normalizeServerUrl(optionString(options, "server-url"));
  const existing = await readConfig();
  const apiToken = optionString(options, "api-token");
  if (apiToken) await getUploadApiTokenStatus(serverUrl, apiToken);
  const deviceName = normalizeDeviceName(optionString(options, "device-name") || existing?.deviceName || os.hostname());
  const next = {
    serverUrl,
    deviceToken: existing?.deviceToken,
    deviceId: existing?.deviceId,
    apiToken: apiToken || existing?.apiToken,
    deviceName,
    installedAt: existing?.installedAt || new Date().toISOString(),
    lastSyncAt: existing?.lastSyncAt,
    autoSyncPaused: existing?.autoSyncPaused,
  };
  await writeConfig(next);
  const schedulerStatus = options["no-auto-sync"] ? "automatic sync skipped" : await installAutoSync(serverUrl);
  process.stdout.write(`TokenFlow configured at ${configPath()}\n`);
  process.stdout.write(`${schedulerStatus}\n`);
  if (!next.deviceToken && !next.apiToken && !options["no-login"]) {
    await cmdLogin([
      "--server-url",
      serverUrl,
      "--device-name",
      deviceName,
      ...(options["no-sync"] ? ["--no-sync"] : []),
    ]);
  }
}

async function cmdLogin(argv: string[]): Promise<void> {
  const options = parseOptions(argv);
  const existing = await readConfig();
  const serverUrl = normalizeServerUrl(optionString(options, "server-url") || existing?.serverUrl);
  const deviceName = normalizeDeviceName(optionString(options, "device-name") || existing?.deviceName || os.hostname());
  const apiToken = optionString(options, "api-token");
  if (apiToken) {
    await getUploadApiTokenStatus(serverUrl, apiToken);
    await desktopAction("api-token", { serverUrl, deviceName, token: apiToken });
    process.stdout.write("Read-write API token configured for uploads.\n");
    if (!options["no-sync"]) await runInitialSync(serverUrl);
    return;
  }
  const flow = await startDeviceFlow({
    serverUrl,
    deviceName,
    platform: process.platform,
  });

  process.stdout.write(`Open this URL and sign in with GitHub or Google:\n${flow.verificationUrl}\n`);
  process.stdout.write(`Code: ${flow.userCode}\n`);
  if (!options["no-open"] && !tryOpenBrowser(flow.verificationUrl)) {
    process.stdout.write("Could not open a browser automatically; open the URL above manually.\n");
  }

  const expiresAt = new Date(flow.expiresAt).getTime();
  while (Date.now() < expiresAt) {
    await sleep(flow.pollIntervalSeconds * 1000);
    const status = await pollDeviceFlow(serverUrl, flow.deviceCode);
    if (status.status === "approved") {
      if (!status.token || !status.deviceId) throw new Error("Device approved without token");
      await desktopAction("authorize", { serverUrl, deviceName, token: status.token, deviceId: status.deviceId });
      process.stdout.write(`Device linked: ${status.deviceId}\n`);
      if (!options["no-sync"]) await runInitialSync(serverUrl);
      return;
    }
  }
  throw new Error("Login timed out before the device was approved");
}

async function cmdDeviceName(argv: string[]): Promise<void> {
  const options = parseOptions(argv);
  const config = await readConfig();
  if (!config) throw new Error("Not configured. Run tokenflow init first.");
  const deviceName = normalizeDeviceName(positionalArgs(argv).join(" ") || optionString(options, "name"));
  const serverUrl = normalizeServerUrl(optionString(options, "server-url") || config.serverUrl);
  const wantsRemote = await shouldRenameRemote(options, config);

  if (wantsRemote) {
    if (!config.deviceToken) {
      throw new Error("Remote device rename requires a device login token. Run tokenflow login or omit --remote.");
    }
    await renameDevice(serverUrl, config.deviceToken, deviceName);
  }

  await writeConfig({ ...config, serverUrl, deviceName });
  process.stdout.write(
    wantsRemote
      ? `Device name updated locally and on the server: ${deviceName}\n`
      : `Device name updated locally: ${deviceName}\n`,
  );
  if (!wantsRemote && config.apiToken && !config.deviceToken) {
    process.stdout.write("API-token uploads will use this name on future syncs; existing remote API upload devices are unchanged.\n");
  }
}

async function runInitialSync(serverUrl: string): Promise<void> {
  process.stdout.write("Running initial sync...\n");
  await cmdSync(["--server-url", serverUrl]);
}

async function cmdSync(argv: string[]): Promise<void> {
  const options = parseOptions(argv);
  if (options.auto && await desktopAgentIsRunning()) return;
  if (options.auto && (await readConfig())?.autoSyncPaused) return;
  const result = await syncLocalUsage({ serverUrl: optionString(options, "server-url") });
  if (!result) {
    if (!options.auto) process.stdout.write("Another TokenFlow sync is already running.\n");
    return;
  }
  if (result.warning && !options.auto) process.stderr.write(`${result.warning}\n`);
  if (!options.auto) {
    process.stdout.write(`Parsed events: ${result.events}\n`);
    process.stdout.write(`Uploaded snapshot: ${result.uploaded} of ${result.buckets.length} local buckets (${result.updated} daily records)\n`);
    const unpricedBuckets = countUnpricedBuckets(result.buckets);
    if (unpricedBuckets > 0) {
      process.stdout.write(`Unpriced buckets: ${unpricedBuckets} (cost for these buckets is recorded as $0.000000)\n`);
    }
  }
}

async function cmdStatus(): Promise<void> {
  const config = await readConfig();
  const collection = await collectLocalUsage();
  const serverUrl = normalizeServerUrl(config?.serverUrl);
  const pricing = await readPricingCatalog(serverUrl);
  const buckets = aggregateEvents(collection.events, [...pricing?.profiles || [], ...collection.pricingProfiles]);
  const remoteReport = config?.apiToken
    ? await getRemoteApiTokenStatusForReport(serverUrl, config.apiToken)
    : config?.deviceToken
      ? await getRemoteStatusForReport(serverUrl, config.deviceToken)
      : {};
  process.stdout.write(
    formatStatus({
      configPath: config ? configPath() : "missing",
      serverUrl,
      deviceId: config?.deviceId,
      hasDeviceToken: Boolean(config?.deviceToken),
      hasApiToken: Boolean(config?.apiToken),
      lastSyncAt: config?.lastSyncAt,
      localEvents: collection.events.length,
      localBuckets: buckets.length,
      unpricedBuckets: countUnpricedBuckets(buckets),
      unpricedModels: summarizeUnpricedModels(buckets),
      sources: collection.sources,
      home: tokenUsageDir(),
      ...remoteReport,
    }),
  );
}

async function cmdSessions(argv: string[]): Promise<void> {
  const options = parseOptions(argv);
  if (options.help) {
    process.stdout.write("Inspect local coding session and project usage across agents (Codex, Claude Code, OpenCode, Pi, Antigravity, etc.). Defaults to the last 7 calendar days in your time zone.\n" +
      "Use --model-tokens for JSON totals by agent and model without session details.\n" +
      "Usage: tokenflow sessions [--days N | --from YYYY-MM-DD --to YYYY-MM-DD] [--time-zone IANA] [--agent <agent>] [--json] [--model-tokens]\n");
    return;
  }
  for (const key of ["days", "from", "to", "time-zone", "agent"]) {
    if (options[key] === true) throw new Error(`--${key} requires a value`);
  }
  const days = optionString(options, "days");
  const agent = optionString(options, "agent");
  const range = {
    days: days === undefined ? undefined : Number(days),
    from: optionString(options, "from"),
    to: optionString(options, "to"),
    timeZone: optionString(options, "time-zone"),
    ...(agent ? { agent } : { allAgents: true }),
  };
  if (options["model-tokens"] !== undefined) {
    if (options["model-tokens"] !== true) throw new Error("--model-tokens does not take a value");
    process.stdout.write(JSON.stringify(await readModelTokens(range), null, 2) + "\n");
    return;
  }
  const report = await readSessionUsage(range);
  process.stdout.write(options.json === true ? JSON.stringify(report, null, 2) + "\n" : formatSessionUsage(report));
}

async function cmdBots(argv: string[]): Promise<void> {
  const options = parseOptions(argv);
  if (options.help) {
    process.stdout.write("Inspect local OpenClaw and Hermes bot and session usage. Defaults to the last 7 calendar days in your time zone.\n" +
      "Usage: tokenflow bots [--days N | --from YYYY-MM-DD --to YYYY-MM-DD] [--time-zone IANA] [--agent openclaw|hermes] [--bot <id>] [--json]\n");
    return;
  }
  for (const key of ["days", "from", "to", "time-zone", "agent", "bot"]) {
    if (options[key] === true) throw new Error(`--${key} requires a value`);
  }
  const days = optionString(options, "days");
  const agent = optionString(options, "agent");
  if (agent !== undefined && agent !== "openclaw" && agent !== "hermes") {
    throw new Error("--agent for bots must be 'openclaw' or 'hermes'");
  }
  const report = await readBotSessionUsage({
    days: days === undefined ? undefined : Number(days),
    from: optionString(options, "from"),
    to: optionString(options, "to"),
    timeZone: optionString(options, "time-zone"),
    ...(agent ? { agent } : {}),
    bot: optionString(options, "bot"),
  });
  process.stdout.write(options.json === true ? JSON.stringify(report, null, 2) + "\n" : formatBotUsage(report));
}

async function cmdUpdate(argv: string[]): Promise<void> {
  const options = parseOptions(argv);
  const packageSpec = resolveUpdatePackageSpec(optionString(options, "source"));
  const currentPackage = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
  const legacySlot = path.basename(currentPackage) === "tokenusage" && path.basename(path.dirname(currentPackage)) === "@renaissancemind";
  execFileSync("npm", ["install", "-g", ...(legacySlot ? ["--force"] : []), packageSpec], { stdio: "inherit" });
  const metadata = path.join(tokenUsageDir(), "cli-installation.json");
  const selected = await fs.readFile(metadata, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  let active: { node: string; entrypoint: string } | null = null;
  if (selected) {
    const prefix = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    const packageDir = path.join(prefix, "@renaissancemind", "tokenflow");
    const pkg = JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8"));
    active = { node: process.execPath, entrypoint: path.join(packageDir, "dist", "cli.js") };
    await fs.writeFile(`${metadata}.${process.pid}.tmp`, JSON.stringify({ ...JSON.parse(selected), ...active, packageDir,
      source: "installed", version: pkg.version, compatible: pkg.tokenflow?.desktopProtocol === 2 }), { mode: 0o600 });
    await fs.rename(`${metadata}.${process.pid}.tmp`, metadata);
  }
  const config = await readConfig();
  const serverUrl = normalizeServerUrl(optionString(options, "server-url") || config?.serverUrl);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const schedulerStatus = await installAutoSync(serverUrl, os.homedir(), active ? {
    env: { ...process.env, TOKENFLOW_AUTO_SYNC_COMMAND: `${quote(active.node)} ${quote(active.entrypoint)} collect --watch` },
  } : {});
  process.stdout.write(`TokenFlow updated from ${packageSpec}.\n${schedulerStatus}\n`);
}

async function cmdLogout(): Promise<void> {
  const config = await readConfig();
  if (!config) {
    process.stdout.write("No TokenFlow config found.\n");
    return;
  }
  await desktopAction("logout");
  process.stdout.write("Local upload tokens removed.\n");
}

function normalizeCommand(command: string): Command {
  if (["init", "login", "sync", "status", "sessions", "bots", "device-name", "update", "logout"].includes(command)) {
    return command as Command;
  }
  return "help";
}

function parseOptions(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) continue;
    const key = item.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      out[key] = next;
      index += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function optionString(options: Record<string, string | boolean>, key: string): string | undefined {
  const value = options[key];
  return typeof value === "string" ? value : undefined;
}

function positionalArgs(argv: string[]): string[] {
  const args: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item.startsWith("--")) {
      const next = argv[index + 1];
      if (next && !next.startsWith("--")) index += 1;
      continue;
    }
    args.push(item);
  }
  return args;
}

function normalizeDeviceName(value: string | undefined): string {
  const name = value?.trim();
  if (!name) throw new Error("Device name is required");
  if (name.length > 120) throw new Error("Device name must be 120 characters or fewer");
  return name;
}

async function shouldRenameRemote(options: Record<string, string | boolean>, config: { deviceToken?: string }): Promise<boolean> {
  if (options.remote) return true;
  if (options["local-only"]) return false;
  if (!config.deviceToken || !process.stdin.isTTY) return false;
  const answer = await promptText("Update this device name on the TokenFlow server too? [y/N] ");
  return answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes";
}

async function promptText(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function getRemoteStatusForReport(
  serverUrl: string,
  deviceToken: string,
): Promise<
  | { remote: Awaited<ReturnType<typeof getDeviceStatus>>; remoteError?: undefined }
  | { remote?: undefined; remoteError: string }
> {
  try {
    return { remote: await getDeviceStatus(serverUrl, deviceToken) };
  } catch (error) {
    return { remoteError: error instanceof Error ? error.message : String(error) };
  }
}

async function getRemoteApiTokenStatusForReport(
  serverUrl: string,
  apiToken: string,
): Promise<
  | { remoteApiToken: Awaited<ReturnType<typeof getApiTokenStatus>>; remoteError?: undefined }
  | { remoteApiToken?: undefined; remoteError: string }
> {
  try {
    return { remoteApiToken: await getApiTokenStatus(serverUrl, apiToken) };
  } catch (error) {
    return { remoteError: error instanceof Error ? error.message : String(error) };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printHelp(): void {
  process.stdout.write(
    [
      "TokenFlow",
      "",
      "Usage:",
      "  tokenflow init --server-url https://tokenflow.renaissancemind.ai",
      "  tokenflow login --server-url https://tokenflow.renaissancemind.ai",
      "  tokenflow login --no-sync",
      "  tokenflow login --server-url https://tokenflow.renaissancemind.ai --api-token tu_api_...",
      "  tokenflow device-name \"Private Mac\"",
      "  tokenflow collect [--watch]",
      "  tokenflow sync",
      "  tokenflow status",
      "  tokenflow sessions [--days N | --from YYYY-MM-DD --to YYYY-MM-DD] [--time-zone IANA] [--agent <agent>] [--json] [--model-tokens]",
      "  tokenflow bots [--days N | --from YYYY-MM-DD --to YYYY-MM-DD] [--time-zone IANA] [--agent openclaw|hermes] [--bot <id>] [--json]",
      "  tokenflow update [--source @renaissancemind/tokenflow@latest|/path/to/TokenFlow]",
      "  tokenflow logout",
      "",
      "Compatibility: the old tokenusage command still works.",
      "Supported local agents: Codex, Claude Code, Gemini CLI, OpenCode, Kimi CLI, Qwen Code, Amp, Codebuff, Droid, Goose, Hermes, Kilo, OpenClaw, Pi, Grok Build, ZCode, Antigravity, GitHub Copilot, Cline, and DeepSeek Harness (dsh).",
      "Default server URL: https://tokenflow.renaissancemind.ai",
      "For local development, pass --server-url http://127.0.0.1:8787",
      "",
    ].join("\n"),
  );
}

function countUnpricedBuckets(buckets: Array<{ pricingStatus?: string }>): number {
  return buckets.filter((bucket) => bucket.pricingStatus === "unpriced").length;
}

function summarizeUnpricedModels(buckets: UsageBucket[]): UnpricedModelStatus[] {
  const models = new Map<string, UnpricedModelStatus>();
  for (const bucket of buckets) {
    if (bucket.pricingStatus !== "unpriced") continue;
    const key = `${bucket.agent}\t${bucket.model}`;
    const existing = models.get(key) || {
      agent: bucket.agent,
      model: bucket.model,
      buckets: 0,
      totalTokens: 0,
    };
    existing.buckets += 1;
    existing.totalTokens += bucket.totalTokens;
    models.set(key, existing);
  }
  return Array.from(models.values()).sort((a, b) => b.totalTokens - a.totalTokens);
}

if (isCliEntrypoint()) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}

function isCliEntrypoint(): boolean {
  if (!import.meta.url) return false;
  const entrypoint = process.argv[1];
  if (!entrypoint) return false;
  return realpathSync(entrypoint) === fileURLToPath(import.meta.url);
}
