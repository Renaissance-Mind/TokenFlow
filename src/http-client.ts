import type { Dispatcher, RequestInit, Response as UndiciResponse } from "undici";

export type HttpRequestOptions = Pick<RequestInit, "method" | "headers" | "body" | "signal" | "redirect">;
export type HttpResponse = Pick<UndiciResponse, "status" | "ok" | "text" | "json">;
type HttpClient = (input: string | URL, init?: HttpRequestOptions) => Promise<HttpResponse>;

let configuredFetch: HttpClient | undefined;
type StandaloneTransport = { fetch: typeof import("undici").fetch; dispatcher: Dispatcher };
let transport: Promise<StandaloneTransport> | undefined;

function envProxyEnabled(): boolean {
  const envFlags = (process.env.NODE_OPTIONS || "").match(/(?:[^\s"]+|"(?:\\.|[^"\\])*")+/g) || [];
  const flags = [...envFlags, ...process.execArgv].map(value => value.replace(/^"|"$/g, "").replaceAll("_", "-"));
  const flag = flags.filter(value => value === "--use-env-proxy" || value === "--no-use-env-proxy").at(-1);
  return flag === undefined ? process.env.NODE_USE_ENV_PROXY === "1" : flag === "--use-env-proxy";
}

function standaloneTransport(): Promise<StandaloneTransport> {
  // Node 26's bundled Undici enables HTTP/2 by default. A long-lived
  // collector can keep failing against a destroyed HTTP/2 session even
  // when a new process can reach the server. Use one reusable HTTP/1.1
  // pool for TokenFlow requests, independent of the installed Node version.
  return transport ??= import("undici").then(({ Agent, EnvHttpProxyAgent, fetch }) => ({
    fetch,
    dispatcher: envProxyEnabled()
      ? new EnvHttpProxyAgent({ allowH2: false })
      : new Agent({ allowH2: false }),
  }));
}

// Keep fetch and the dispatcher from the same Undici version; Node 26's
// bundled fetch uses a different dispatcher handler contract from Undici 6.
// Load it only for actual node-side network requests; offline reports and
// Electron's injected HTTP bridge do not need the standalone transport.
const standaloneFetch: HttpClient = async (input, init) => {
  const { fetch, dispatcher } = await standaloneTransport();
  return fetch(input, { ...init, dispatcher });
};

// Desktop supplies its own Chromium networking client to follow OS proxy settings.
export function getHttpClient(): HttpClient { return configuredFetch || standaloneFetch; }
export function setHttpClient(client: HttpClient): void { configuredFetch = client; }
export function tokenFlowFetch(input: string | URL, init?: HttpRequestOptions): Promise<HttpResponse> {
  return getHttpClient()(input, init);
}
