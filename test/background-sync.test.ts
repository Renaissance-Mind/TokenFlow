import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runBackgroundCollector } from "../src/background.js";
import { acquireSyncLock } from "../src/collector.js";
import { writeConfig } from "../src/config.js";

it("tries a due sync on the next collection cycle after a busy lock is released", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tokenflow-background-schedule-"));
  const state = path.join(home, "state");
  const env = process.env;
  process.env = { PATH: env.PATH, HOME: home, CODEX_HOME: path.join(home, ".codex"), TOKENFLOW_HOME: state, TOKENFLOW_SCAN_HOME: home };
  const stop = new AbortController();
  let connections = 0;
  const network = net.createServer(socket => { connections++; socket.destroy(); });
  let unlock: (() => Promise<void>) | null = null;
  let collector: Promise<void> | undefined;
  try {
    network.listen(0, "127.0.0.1");
    await once(network, "listening");
    const address = network.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    await writeConfig({ serverUrl: `http://127.0.0.1:${address.port}`, deviceToken: "tu_dev_schedule", installedAt: new Date().toISOString() });
    unlock = await acquireSyncLock();
    if (!unlock) throw new Error("Expected an uncontended test lock");
    collector = runBackgroundCollector({ signal: stop.signal, interval: 25 });
    await vi.waitFor(() => fs.access(path.join(state, "background-status.json")), { timeout: 3000, interval: 10 });
    expect(connections).toBe(0);
    await unlock();
    unlock = null;
    await vi.waitFor(() => expect(connections).toBeGreaterThan(0), { timeout: 3000, interval: 10 });
  } finally {
    stop.abort();
    await unlock?.();
    await collector;
    await new Promise<void>(resolve => network.close(() => resolve()));
    process.env = env;
    await fs.rm(home, { recursive: true, force: true });
  }
}, 15_000);
