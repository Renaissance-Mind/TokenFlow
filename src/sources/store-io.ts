import { appendItems } from "../arrays.js";
import { discoveredFile, scannedBytes } from "../scan-progress.js";
import { execFile } from "node:child_process";
import { createReadStream, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { discoverSourceFiles, expandSourcePath, physicalSourcePath, readSourceInput, readSourceUtf8 } from "../source-input.js";

const execute = promisify(execFile);
type SqliteReader = (file: string, query: string) => Promise<object[]>;
let embeddedSqliteReader: SqliteReader | undefined;

export function setSqliteReader(reader: SqliteReader): void {
  embeddedSqliteReader = reader;
}

export async function initializeSqliteReader(): Promise<void> {
  if (embeddedSqliteReader) return;
  try {
    const sqliteModule = "node:sqlite";
    const { DatabaseSync } = await import(sqliteModule);
    setSqliteReader(async (file, query) => {
      const db = new DatabaseSync(file.startsWith("file:") ? (await import("node:url")).fileURLToPath(new URL(file)) : file, { readOnly: true, timeout: 5000 });
      try { db.exec("PRAGMA query_only=ON"); return db.prepare(query).all(); } finally { db.close(); }
    });
  } catch { /* Node 20 retains the existing sqlite3 executable reader. */ }
}

export function sourceRoots(
  name: string,
  home: string,
  defaults: string[],
): string[] {
  const configured = process.env[name]?.trim();
  return [
    ...new Set(
      configured
        ? configured
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean)
        : defaults.map((item) => path.join(home, item)),
    ),
  ].map(value => expandSourcePath(value, home));
}

export async function storeFiles(
  root: string,
  accept: (file: string) => boolean,
  maxDepth?: number,
): Promise<string[]> {
  const files = await discoverSourceFiles(root, accept, maxDepth);
  files.forEach(discoveredFile);
  return files;
}

export async function sqliteRows<T extends object>(
  file: string,
  query: string,
): Promise<T[]> {
  return readSourceInput(file, () => readSqliteRows<T>(file, query), []);
}

async function readSqliteRows<T extends object>(file: string, query: string): Promise<T[]> {
  const physical = physicalSourcePath(file);
  if (embeddedSqliteReader && typeof physical === "string") return await embeddedSqliteReader(file, query) as T[];
  const sqlitePath = Buffer.isBuffer(physical) ? "file:" + [...physical].map(byte => byte === 47 ? "/" : `%${byte.toString(16).padStart(2, "0")}`).join("") : file;
  const { stdout } = await execute(
    "sqlite3",
    [
      "-readonly",
      "-json",
      "-cmd",
      ".timeout 5000",
      sqlitePath,
      `PRAGMA query_only=ON; ${query}`,
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  return stdout.trim() ? (JSON.parse(stdout) as T[]) : [];
}

export async function archivedSqliteSnapshot(
  file: string,
): Promise<{ path: string; close: () => Promise<void> }> {
  const live = { path: file, close: async () => {} };
  const physical = physicalSourcePath(file);
  const sidecar = async (suffix: string) => {
    const file = Buffer.isBuffer(physical) ? Buffer.concat([physical, Buffer.from(suffix)]) : physical + suffix;
    return fs.stat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  };
  const state = () => Promise.all([fs.stat(physical, { bigint: true }), sidecar("-wal"), sidecar("-journal")]);
  const version = (stat: BigIntStats | null) => stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  const [database, wal, journal] = await state();
  if (wal?.size || journal) return live;

  const handle = await fs.open(physical, "r");
  const header = Buffer.alloc(20);
  try {
    await handle.read(header, 0, header.length, 0);
  } finally {
    await handle.close();
  }
  if (header[18] !== 2 || header[19] !== 2) return live;

  // A closed WAL database may retain a zero-length journal and its shared memory file.
  // Use a private snapshot when both the database and the empty WAL stay stable.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tokenflow-sqlite-"));
  const snapshot = path.join(dir, "archive.db");
  let retained = false;
  try {
    await fs.copyFile(physical, snapshot);
    const [current, currentWal, currentJournal] = await state();
    if (currentJournal || version(database) !== version(current) || version(wal) !== version(currentWal)) return live;
    retained = true;
    return {
      path: pathToFileURL(snapshot).href + "?immutable=1",
      close: () => fs.rm(dir, { recursive: true, force: true }),
    };
  } finally {
    if (!retained) await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function tableColumns(
  file: string,
  table: string,
): Promise<Set<string>> {
  if (!/^[a-z_][a-z0-9_]*$/.test(table))
    throw new Error("Invalid SQLite table name");
  const rows = await sqliteRows<{ name: string }>(
    file,
    `PRAGMA table_info(${table});`,
  );
  return new Set(rows.map((row) => row.name));
}

export async function readStoreLines(
  file: string,
  consume: (line: string) => void,
): Promise<void> {
  const stream = createReadStream(file);
  let consumed = 0;
  stream.on("data", chunk => { consumed += Buffer.byteLength(chunk); scannedBytes(file, consumed); });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) if (line.trim()) consume(line);
}

export async function initialSessionRecord(
  file: string,
): Promise<Record<string, unknown> | null> {
  const stream = createReadStream(file);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let count = 0;
  try {
    for await (const line of lines) {
      if (++count > 256) return null;
      if (!line.includes("session_meta")) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === "session_meta") return record;
    }
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
}

export async function optionalJson(file: string): Promise<Record<string, unknown> | null> {
  return readSourceInput(file, async () => {
    const stat = await fs.stat(physicalSourcePath(file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat?.isFile()) return null;
    const raw = await readSourceUtf8(file);
    return raw ? JSON.parse(raw) as Record<string, unknown> : null;
  }, null);
}
