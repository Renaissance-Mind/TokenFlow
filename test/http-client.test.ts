import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const execute = promisify(execFile);
const runtime = process.env.TOKENFLOW_HTTP_TEST_NODE || process.execPath;
const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tlsFixtures = path.join(repo, "test", "fixtures", "http-client");

async function listen(server: http.Server | http2.Http2SecureServer): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  return address.port;
}

async function probe(script: string, origin: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<any> {
  // Compile the real transport source for a child process so the local test
  // CA is trusted at Node startup, without relaxing TLS certificate checks.
  const dir = await fs.mkdtemp(path.join(repo, "node_modules", ".tokenflow-http-test-"));
  try {
    const source = await fs.readFile(path.join(repo, "src", "http-client.ts"), "utf8");
    const client = path.join(dir, "http-client.mjs");
    await fs.writeFile(client, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if (/^(http_proxy|https_proxy|no_proxy|all_proxy|node_options|node_use_env_proxy|node_tls_reject_unauthorized|node_extra_ca_certs)$/i.test(name)) delete env[name];
    }
    const code = `const [moduleUrl, origin] = process.argv.slice(1);
      const { tokenFlowFetch, getHttpClient, setHttpClient } = await import(moduleUrl);
      ${script}`;
    const { stdout } = await execute(runtime, ["--input-type=module", "--eval", code, pathToFileURL(client).href, origin], {
      env: { ...env, NODE_EXTRA_CA_CERTS: path.join(tlsFixtures, "ca.pem"), ...extraEnv },
      timeout: 20_000,
    });
    return JSON.parse(stdout);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function withTlsServer<T>(action: (origin: string, port: number, protocols: string[]) => Promise<T>): Promise<T> {
  const protocols: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = http2.createSecureServer({
    allowHTTP1: true,
    key: await fs.readFile(path.join(tlsFixtures, "localhost-key.pem")),
    cert: await fs.readFile(path.join(tlsFixtures, "localhost.pem")),
    ALPNProtocols: ["h2", "http/1.1"],
  }, (request, response) => {
    protocols.push(request.httpVersion);
    if (request.url === "/drop") { request.socket.destroy(); return; }
    if (request.url === "/hang") return;
    if (request.url === "/close" && request.httpVersionMajor === 1) response.setHeader("Connection", "close");
    const parts: Buffer[] = [];
    request.on("data", (chunk: Buffer) => parts.push(chunk));
    request.on("end", () => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ protocol: request.httpVersion, auth: request.headers.authorization, body: Buffer.concat(parts).toString() }));
    });
  });
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  try {
    const port = await listen(server);
    return await action(`https://127.0.0.1:${port}`, port, protocols);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

describe("standalone TokenFlow HTTP transport", () => {
  it("negotiates HTTP/1.1 even on a dual-protocol TLS server and recovers from closed and aborted connections", async () => {
    await withTlsServer(async (origin, _port, protocols) => {
      const session = http2.connect(origin, {
        ca: await fs.readFile(path.join(tlsFixtures, "ca.pem")), servername: "localhost",
      });
      try {
        const protocol = await new Promise<string>((resolve, reject) => {
          session.once("error", reject);
          const request = session.request({ ":path": "/status" });
          request.once("error", reject);
          let raw = "";
          request.setEncoding("utf8");
          request.on("data", chunk => { raw += chunk; });
          request.once("end", () => resolve(JSON.parse(raw).protocol));
          request.end();
        });
        expect(protocol).toBe("2.0");
      } finally { session.destroy(); }
      const result = await probe(`
        const read = async (path, init) => (await tokenFlowFetch(origin + path, init)).json();
        const versions = [];
        let dropped = false, aborted = false;
        for (let i = 0; i < 4; i++) {
          versions.push((await read("/close")).protocol);
          try { await read("/drop", { method: "POST", body: "{}" }); } catch { dropped = true; }
          versions.push((await read("/status")).protocol);
          try { await read("/hang", { signal: AbortSignal.timeout(100) }); } catch { aborted = true; }
          versions.push((await read("/status")).protocol);
        }
        const post = await read("/status", { method: "POST", headers: { Authorization: "Bearer fixture" }, body: '{"tokens":12}' });
        const parallel = await Promise.all([read("/status"), read("/status"), read("/status")]);
        console.log(JSON.stringify({ versions, dropped, aborted, post, parallel: parallel.map(r => r.protocol) }));
      `, origin);
      expect(result.dropped).toBe(true);
      expect(result.aborted).toBe(true);
      expect(result.versions).toEqual(Array(12).fill("1.1"));
      expect(result.parallel).toEqual(["1.1", "1.1", "1.1"]);
      expect(result.post).toEqual({ protocol: "1.1", auth: "Bearer fixture", body: '{"tokens":12}' });
      expect(protocols[0]).toBe("2.0");
      expect(protocols.slice(1).every(protocol => protocol === "1.1")).toBe(true);
    });
  }, 25_000);

  it("preserves the explicitly injected HTTP client used by the desktop bridge", async () => {
    await withTlsServer(async (origin, _port, protocols) => {
      const result = await probe(`
        const standalone = getHttpClient();
        const native = await (await fetch(origin + "/status")).json();
        setHttpClient((url, init) => fetch(url, init));
        const injected = await (await tokenFlowFetch(origin + "/status")).json();
        setHttpClient(standalone);
        const restored = await (await tokenFlowFetch(origin + "/status")).json();
        console.log(JSON.stringify({ native: native.protocol, injected: injected.protocol, restored: restored.protocol }));
      `, origin);
      expect(result.injected).toBe(result.native);
      expect(result.restored).toBe("1.1");
      expect(protocols).toEqual([result.native, result.injected, "1.1"]);
    });
  }, 25_000);

  it("respects the environment proxy opt-in and NO_PROXY while retaining HTTP/1.1", async () => {
    await withTlsServer(async (origin, port, protocols) => {
      const sockets = new Set<net.Socket>();
      let connections = 0;
      const proxy = http.createServer();
      proxy.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
      proxy.on("connect", (request, client, head) => {
        // Only tunnel to the local test TLS server.
        if (request.url !== `127.0.0.1:${port}`) { client.destroy(); return; }
        connections++;
        const upstream = net.connect(port, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client); client.pipe(upstream);
        });
        sockets.add(upstream);
        upstream.once("close", () => sockets.delete(upstream));
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
      });
      try {
        const proxyPort = await listen(proxy);
        const env = { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "" };
        const script = `const response = await tokenFlowFetch(origin + "/status"); console.log(JSON.stringify(await response.json()));`;
        expect((await probe(script, origin, { ...env, NODE_USE_ENV_PROXY: "1" })).protocol).toBe("1.1");
        expect(connections).toBe(1);
        expect((await probe(script, origin, { ...env, NODE_USE_ENV_PROXY: "1", NO_PROXY: "127.0.0.1" })).protocol).toBe("1.1");
        expect(connections).toBe(1);
        // Proxy variables on their own must not change the native CLI policy.
        expect((await probe(script, origin, env)).protocol).toBe("1.1");
        expect(connections).toBe(1);
        const { stdout: proxyFlag } = await execute(runtime, ["-p", 'String(process.allowedNodeEnvironmentFlags.has("--use-env-proxy"))']);
        if (proxyFlag.trim() === "true") {
          expect((await probe(script, origin, { ...env, NODE_OPTIONS: "--use-env-proxy" })).protocol).toBe("1.1");
          expect(connections).toBe(2);
          expect((await probe(script, origin, { ...env, NODE_OPTIONS: '"--use_env_proxy"' })).protocol).toBe("1.1");
          expect(connections).toBe(3);
          expect((await probe(script, origin, { ...env, NODE_USE_ENV_PROXY: "1", NODE_OPTIONS: "--no-use-env-proxy" })).protocol).toBe("1.1");
          expect(connections).toBe(3);
        }
        expect(protocols.every(protocol => protocol === "1.1")).toBe(true);
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()));
      }
    });
  }, 25_000);
});
