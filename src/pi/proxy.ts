/**
 * The two credential-holding forwarders the bridge serves on unix sockets
 * (requirement 7). The engine never holds a secret: it talks plain HTTP to a
 * loopback shim (./shim.ts), the shim relays bytes to these sockets, and these
 * add the credential on the way out.
 *
 *   model.sock → the configured base URL ONLY, with `Authorization: Bearer <key>`
 *   mcp.sock   → this install's own MCP endpoint ONLY, with the runtime token
 *
 * "ONLY" is structural: the target is built from the configured origin and the
 * request's path; the request's Host, absolute-form URL or any header cannot
 * move it. Whatever Authorization the engine sends is dropped and replaced.
 *
 * mcp.sock also REFUSES every tool that posts into a space (requirement 1).
 * The bridge's push of the turn's final text is the only post a turn makes,
 * so a reply-shaped tool must not exist for the model, wherever it comes from:
 * it is filtered out of `tools/list` and a `tools/call` for it is answered
 * with a JSON-RPC error without reaching the install.
 */
import { chmodSync, existsSync, rmSync } from "node:fs";
import { toolsListResult } from "../tools_ready.ts";
import { GOOGLE_API, GOOGLE_DROP_HEADERS, GOOGLE_KEY_PARAM, type ModelApi } from "./api.ts";

/** Tools that would post into a space beside the bridge's own reply. Never offered, never forwarded. */
export const POSTING_TOOLS = [
  "burrow_reply",
  "burrow_reply_with_media",
  "burrow_reply_chunk",
  "burrow_typing",
  "suite_reply",
  "suite_reply_with_media",
  "suite_reply_chunk",
  "suite_typing",
  "send_media",
  "meeting_say",
] as const;

const isPostingTool = (name: unknown): boolean => typeof name === "string" && (POSTING_TOOLS as readonly string[]).includes(name);

/** Request headers never forwarded: hop-by-hop, the engine's own credentials, and Host. */
const DROP_REQUEST = new Set(["host", "authorization", "proxy-authorization", "cookie", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "accept-encoding"]);
/** Response headers never relayed: the body is re-framed (and fetch has already decoded it). */
const DROP_RESPONSE = new Set(["content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive", "set-cookie"]);

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface Served {
  socketPath: string;
  stop(): void;
}

function forwardHeaders(req: Request, inject: Record<string, string>, alsoDrop: readonly string[] = []): Headers {
  const h = new Headers();
  req.headers.forEach((v, k) => {
    if (!DROP_REQUEST.has(k.toLowerCase()) && !alsoDrop.includes(k.toLowerCase())) h.set(k, v);
  });
  h.set("accept-encoding", "identity");
  for (const [k, v] of Object.entries(inject)) h.set(k, v);
  return h;
}

function relayHeaders(res: Response): Headers {
  const h = new Headers();
  res.headers.forEach((v, k) => {
    if (!DROP_RESPONSE.has(k.toLowerCase())) h.set(k, v);
  });
  return h;
}

function serveUnix(socketPath: string, fetch: (req: Request) => Promise<Response>): Served {
  if (existsSync(socketPath)) rmSync(socketPath);
  const server = Bun.serve({ unix: socketPath, fetch, idleTimeout: 0 } as unknown as Parameters<typeof Bun.serve>[0]);
  try {
    chmodSync(socketPath, 0o600);
  } catch {
    /* the directory's 0700 is the real guard */
  }
  return {
    socketPath,
    stop: () => {
      server.stop(true);
      try {
        rmSync(socketPath);
      } catch {
        /* gone */
      }
    },
  };
}

/** An error that means "the endpoint is not there", as opposed to "it answered badly". */
export function isUnreachable(error: unknown): boolean {
  const e = error as { name?: string; code?: string; message?: string } | null;
  if (e === null || typeof e !== "object") return false;
  if (e.name === "AbortError" || e.name === "TimeoutError") return true;
  const code = String(e.code ?? "");
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ConnectionRefused|FailedToOpenSocket|ConnectionClosed/i.test(code)) return true;
  return /ECONNREFUSED|Unable to connect|connection refused|timed out|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND/i.test(String(e.message ?? ""));
}

export type ModelOutcome = { kind: "ok" } | { kind: "unreachable"; detail: string } | { kind: "http_error"; status: number };

export interface ModelProxyOptions {
  socketPath: string;
  /** The configured base URL, e.g. `http://10.0.0.5:8000/v1`. Requests go here and nowhere else. */
  baseUrl: string;
  /** The endpoint key; absent for an endpoint that takes none. */
  key?: string;
  /** How long to wait for the endpoint's response HEADERS before calling it unreachable. */
  timeoutMs: number;
  onOutcome(outcome: ModelOutcome): void;
  /** The wire the engine speaks. On Google's, its key header, key parameter and client telemetry are dropped too. */
  api?: ModelApi;
  fetch?: FetchLike;
}

/** The target for a request path: the configured base URL's origin and path, plus the request's path. */
export function modelTarget(baseUrl: string, reqUrl: string): string {
  const base = new URL(baseUrl);
  const req = new URL(reqUrl, "http://shim.invalid");
  const basePath = base.pathname.replace(/\/+$/, "");
  return `${base.origin}${basePath}${req.pathname}${req.search}`;
}

/** `target` without a `key` query parameter, however it is cased. Everything else stays. */
function withoutKeyParam(target: string): string {
  const u = new URL(target);
  for (const name of [...u.searchParams.keys()]) if (name.toLowerCase() === GOOGLE_KEY_PARAM) u.searchParams.delete(name);
  return u.toString();
}

export function startModelProxy(o: ModelProxyOptions): Served {
  const doFetch: FetchLike = o.fetch ?? ((input, init) => fetch(input, init));
  const google = o.api === GOOGLE_API;
  // Bun's fetch gives up after 300 s of silence by itself; on this wire timeoutMs may be longer than that.
  const patience = google ? ({ timeout: false } as RequestInit) : {};
  return serveUnix(o.socketPath, async (req) => {
    const plain = modelTarget(o.baseUrl, req.url);
    const target = google ? withoutKeyParam(plain) : plain;
    const inject: Record<string, string> = o.key !== undefined && o.key !== "" ? { authorization: `Bearer ${o.key}` } : {};
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), o.timeoutMs);
    try {
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const res = await doFetch(target, { method: req.method, headers: forwardHeaders(req, inject, google ? GOOGLE_DROP_HEADERS : []), body, signal: ctl.signal, redirect: "manual", ...patience });
      clearTimeout(timer);
      o.onOutcome(res.status >= 400 ? { kind: "http_error", status: res.status } : { kind: "ok" });
      return new Response(res.body, { status: res.status, headers: relayHeaders(res) });
    } catch (error) {
      clearTimeout(timer);
      const detail = ctl.signal.aborted ? `no response within ${o.timeoutMs} ms` : isUnreachable(error) ? "connection refused or unreachable" : "request failed";
      o.onOutcome({ kind: "unreachable", detail });
      return Response.json({ error: { message: "the model endpoint is unreachable", type: "endpoint_unreachable" } }, { status: 502 });
    }
  });
}

export interface McpProxyOptions {
  socketPath: string;
  /** This install's own MCP endpoint, from the agent root's config. */
  mcpUrl: string;
  token: string;
  /** The operator's extra headers (names from the config, values from the credential store). */
  headers: Record<string, string>;
  log(line: string): void;
  /**
   * Called when the engine asks for its tools; what it returns is called if the
   * install's answer to THAT request was a tool list. Two steps, so an answer
   * to an engine that was ended meanwhile is never taken for the next one's.
   */
  onListing?(): () => void;
  fetch?: FetchLike;
}

type RpcMsg = { jsonrpc?: string; id?: unknown; method?: string; params?: { name?: unknown }; result?: { tools?: { name?: unknown }[] } };

function refusal(id: unknown, name: string): RpcMsg & { error: { code: number; message: string } } {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code: -32601, message: `Tool ${name} not found. Your final answer is posted for you; no tool posts into the space.` },
  } as never;
}

/** Drop posting tools from one JSON-RPC message's `tools/list` result. */
function filterToolsResult(msg: RpcMsg): RpcMsg {
  if (msg?.result && Array.isArray(msg.result.tools)) {
    return { ...msg, result: { ...msg.result, tools: msg.result.tools.filter((t) => !isPostingTool(t?.name)) } };
  }
  return msg;
}

/** Filter a tools/list response body, JSON or SSE. Unparseable text passes unchanged. */
export function filterToolsListBody(body: string, contentType: string): string {
  if (contentType.includes("text/event-stream")) {
    return body
      .split("\n")
      .map((line) => {
        if (!line.startsWith("data:")) return line;
        try {
          const parsed = JSON.parse(line.slice(5).trim()) as RpcMsg | RpcMsg[];
          const out = Array.isArray(parsed) ? parsed.map(filterToolsResult) : filterToolsResult(parsed);
          return `data: ${JSON.stringify(out)}`;
        } catch {
          return line;
        }
      })
      .join("\n");
  }
  try {
    const parsed = JSON.parse(body) as RpcMsg | RpcMsg[];
    return JSON.stringify(Array.isArray(parsed) ? parsed.map(filterToolsResult) : filterToolsResult(parsed));
  } catch {
    return body;
  }
}

export function startMcpProxy(o: McpProxyOptions): Served {
  const doFetch: FetchLike = o.fetch ?? ((input, init) => fetch(input, init));
  const target = new URL(o.mcpUrl);
  return serveUnix(o.socketPath, async (req) => {
    const reqUrl = new URL(req.url, "http://shim.invalid");
    const url = `${target.origin}${target.pathname}${reqUrl.search}`;
    const body = req.method === "GET" || req.method === "HEAD" || req.method === "DELETE" ? undefined : await req.text();
    let listing = false;
    if (body !== undefined && body !== "") {
      let parsed: RpcMsg | RpcMsg[] | null = null;
      try {
        parsed = JSON.parse(body) as RpcMsg | RpcMsg[];
      } catch {
        parsed = null;
      }
      const msgs = parsed === null ? [] : Array.isArray(parsed) ? parsed : [parsed];
      const refused = msgs.filter((m) => m?.method === "tools/call" && isPostingTool(m.params?.name));
      if (refused.length > 0) {
        for (const m of refused) o.log(`refused tools/call ${String(m.params?.name)}: no tool posts into the space`);
        const answers = msgs.filter((m) => m?.id !== undefined).map((m) => refusal(m.id, String(m.params?.name ?? m.method)));
        return Response.json(Array.isArray(parsed) ? answers : answers[0] ?? refusal(null, "unknown"));
      }
      listing = msgs.some((m) => m?.method === "tools/list");
    }
    const listed = listing ? o.onListing?.() : undefined;
    const inject: Record<string, string> = { ...o.headers, authorization: `Bearer ${o.token}` };
    let res: Response;
    try {
      res = await doFetch(url, { method: req.method, headers: forwardHeaders(req, inject), body, redirect: "manual" });
    } catch (error) {
      o.log(`mcp forward failed: ${isUnreachable(error) ? "install unreachable" : "request failed"}`);
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "the install's MCP endpoint is unreachable" } }, { status: 502 });
    }
    if (!listing) return new Response(res.body, { status: res.status, headers: relayHeaders(res) });
    const text = await res.text();
    const contentType = res.headers.get("content-type") ?? "";
    if (res.ok && toolsListResult(text, contentType) !== null) listed?.();
    return new Response(filterToolsListBody(text, contentType), { status: res.status, headers: relayHeaders(res) });
  });
}
