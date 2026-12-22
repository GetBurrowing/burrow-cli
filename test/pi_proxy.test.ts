/**
 * The credential-holding forwarders and the in-sandbox loopback shim
 * (src/pi/proxy.ts, src/pi/shim.ts). Requirement 7 (credentials stay outside
 * the sandbox), requirement 1's MCP half (no posting tool reaches the
 * install) and requirement 8's detection (a refused or silent endpoint).
 *
 * Upstreams are an injected fetch: nothing here leaves the machine.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filterToolsListBody, modelTarget, POSTING_TOOLS, startMcpProxy, startModelProxy, type FetchLike, type ModelOutcome } from "../src/pi/proxy.ts";
import { startShim } from "../src/pi/shim.ts";
import { canary } from "./leak-scan.ts";

const DIR = mkdtempSync(join(tmpdir(), "bpx-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));
let n = 0;
const sock = () => join(DIR, `s${++n}.sock`);

type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
function recorder(answer: (s: Seen) => Response | Promise<Response>): { fetch: FetchLike; seen: Seen[] } {
  const seen: Seen[] = [];
  return {
    seen,
    fetch: async (url, init) => {
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((v, k) => (headers[k] = v));
      const body = init.body === undefined || init.body === null ? "" : typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as ArrayBuffer);
      const s = { url, method: String(init.method), headers, body };
      seen.push(s);
      return await answer(s);
    },
  };
}

const viaUnix = (path: string, url: string, init: RequestInit = {}) => fetch(url, { ...init, unix: path } as RequestInit);

describe("requirement 7: model.sock injects the key and reaches only the configured base URL", () => {
  test("the request goes to base URL + path with the bridge's key, whatever the engine sent", async () => {
    const key = canary("endpoint-key");
    const up = recorder(() => Response.json({ choices: [{ message: { content: "hi" } }] }));
    const outcomes: ModelOutcome[] = [];
    const p = startModelProxy({ socketPath: sock(), baseUrl: "http://models.test:8000/v1", key, timeoutMs: 5_000, onOutcome: (o) => outcomes.push(o), fetch: up.fetch });
    try {
      const r = await viaUnix(p.socketPath, "http://127.0.0.1:18431/chat/completions?x=1", {
        method: "POST",
        headers: { authorization: "Bearer engine-supplied", "content-type": "application/json", cookie: "c=1" },
        body: '{"model":"m"}',
      });
      expect(r.status).toBe(200);
      expect(up.seen).toHaveLength(1);
      expect(up.seen[0]!.url).toBe("http://models.test:8000/v1/chat/completions?x=1");
      expect(up.seen[0]!.headers.authorization).toBe(`Bearer ${key}`);
      expect(up.seen[0]!.headers.cookie).toBeUndefined();
      expect(up.seen[0]!.body).toBe('{"model":"m"}');
      expect(outcomes).toEqual([{ kind: "ok" }]);
    } finally {
      p.stop();
    }
  });

  test("an absolute-form URL or Host naming another server cannot move the target", async () => {
    const up = recorder(() => new Response("ok"));
    const p = startModelProxy({ socketPath: sock(), baseUrl: "http://models.test:8000/v1", timeoutMs: 5_000, onOutcome: () => {}, fetch: up.fetch });
    try {
      await viaUnix(p.socketPath, "http://192.168.1.10:9999/chat/completions", { headers: { host: "elsewhere.test" } });
      expect(new URL(up.seen[0]!.url).host).toBe("models.test:8000");
      expect(up.seen[0]!.headers.host).toBeUndefined();
      expect(modelTarget("http://models.test/v1/", "/../../etc/passwd")).toBe("http://models.test/v1/etc/passwd");
    } finally {
      p.stop();
    }
  });

  test("an endpoint with no key gets no Authorization at all (the engine's is dropped)", async () => {
    const up = recorder(() => new Response("ok"));
    const p = startModelProxy({ socketPath: sock(), baseUrl: "http://models.test/v1", timeoutMs: 5_000, onOutcome: () => {}, fetch: up.fetch });
    try {
      await viaUnix(p.socketPath, "http://x/models", { headers: { authorization: "Bearer engine" } });
      expect(up.seen[0]!.headers.authorization).toBeUndefined();
    } finally {
      p.stop();
    }
  });
});

describe("Google's wire: the bridge's Bearer key is the only credential sent", () => {
  const send = async (api: "openai-completions" | "google-generative-ai" | undefined) => {
    const up = recorder(() => new Response("ok"));
    const p = startModelProxy({ socketPath: sock(), baseUrl: "http://relay.test/google/v1beta", key: "relay-key-123", timeoutMs: 5_000, onOutcome: () => {}, fetch: up.fetch, ...(api !== undefined ? { api } : {}) });
    try {
      await viaUnix(p.socketPath, "http://x/models/gemini-4-carbon:streamGenerateContent?alt=sse&key=engine-key&Key=engine-key", {
        method: "POST",
        headers: { "x-goog-api-key": "engine-key", "x-goog-api-client": "google-genai-sdk/1 gl-node/22", authorization: "Bearer engine-key", "content-type": "application/json" },
        body: "{}",
      });
      return up.seen[0]!;
    } finally {
      p.stop();
    }
  };

  test("the engine's x-goog-api-key, x-goog-api-client and key parameter stop here; alt=sse goes on", async () => {
    const seen = await send("google-generative-ai");
    expect(seen.url).toBe("http://relay.test/google/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse");
    expect(Object.keys(seen.headers).filter((h) => h.startsWith("x-goog"))).toEqual([]);
    expect(seen.headers.authorization).toBe("Bearer relay-key-123");
    expect(seen.headers["content-type"]).toBe("application/json");
    expect(JSON.stringify(seen)).not.toContain("engine-key");
  });

  test("Bun's own 300 s fetch limit is off on this wire only, or a 600 s wait would never happen", async () => {
    for (const [api, timeout] of [["google-generative-ai", false], ["openai-completions", undefined]] as const) {
      let init: (RequestInit & { timeout?: unknown }) | undefined;
      const p = startModelProxy({ socketPath: sock(), baseUrl: "http://relay.test/v1beta", timeoutMs: 5_000, onOutcome: () => {}, api, fetch: async (_u, i) => ((init = i), new Response("ok")) });
      try {
        await viaUnix(p.socketPath, "http://x/models/m:streamGenerateContent", { method: "POST", body: "{}" });
        expect(init?.timeout).toBe(timeout);
      } finally {
        p.stop();
      }
    }
  });

  test("the other wire forwards what it always did", async () => {
    for (const api of [undefined, "openai-completions"] as const) {
      const seen = await send(api);
      expect(seen.url).toContain("?alt=sse&key=engine-key&Key=engine-key");
      expect(seen.headers["x-goog-api-key"]).toBe("engine-key");
    }
  });
});

describe("requirement 8: model.sock reports an unreachable endpoint", () => {
  test("a connection refusal answers 502 and reports unreachable", async () => {
    const outcomes: ModelOutcome[] = [];
    const refused: FetchLike = async () => {
      throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
    };
    const p = startModelProxy({ socketPath: sock(), baseUrl: "http://models.test/v1", timeoutMs: 5_000, onOutcome: (o) => outcomes.push(o), fetch: refused });
    try {
      const r = await viaUnix(p.socketPath, "http://x/chat/completions", { method: "POST", body: "{}" });
      expect(r.status).toBe(502);
      expect(outcomes).toEqual([{ kind: "unreachable", detail: "connection refused or unreachable" }]);
    } finally {
      p.stop();
    }
  });

  test("no response within the timeout is unreachable too", async () => {
    const outcomes: ModelOutcome[] = [];
    const silent: FetchLike = (_u, init) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    const p = startModelProxy({ socketPath: sock(), baseUrl: "http://models.test/v1", timeoutMs: 50, onOutcome: (o) => outcomes.push(o), fetch: silent });
    try {
      const r = await viaUnix(p.socketPath, "http://x/chat/completions", { method: "POST", body: "{}" });
      expect(r.status).toBe(502);
      expect(outcomes).toEqual([{ kind: "unreachable", detail: "no response within 50 ms" }]);
    } finally {
      p.stop();
    }
  });

  test("an HTTP error from a reachable endpoint is not 'unreachable'", async () => {
    const outcomes: ModelOutcome[] = [];
    const p = startModelProxy({ socketPath: sock(), baseUrl: "http://models.test/v1", timeoutMs: 5_000, onOutcome: (o) => outcomes.push(o), fetch: async () => new Response("no", { status: 401 }) });
    try {
      expect((await viaUnix(p.socketPath, "http://x/chat/completions")).status).toBe(401);
      expect(outcomes).toEqual([{ kind: "http_error", status: 401 }]);
    } finally {
      p.stop();
    }
  });
});

describe("requirement 7: mcp.sock injects the runtime token and reaches only the install's MCP", () => {
  test("the token and the operator's headers are added; the target is the configured MCP URL", async () => {
    const token = canary("runtime-token");
    const up = recorder(() => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "3 tasks" }] } }));
    const p = startMcpProxy({ socketPath: sock(), mcpUrl: "https://burrow.test/mcp", token, headers: { "X-Proxy-Id": "pid" }, log: () => {}, fetch: up.fetch });
    try {
      const r = await viaUnix(p.socketPath, "http://127.0.0.1:18432/other/path", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer engine" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks_list", arguments: {} } }),
      });
      expect(r.status).toBe(200);
      expect(up.seen[0]!.url).toBe("https://burrow.test/mcp");
      expect(up.seen[0]!.headers.authorization).toBe(`Bearer ${token}`);
      expect(up.seen[0]!.headers["x-proxy-id"]).toBe("pid");
    } finally {
      p.stop();
    }
  });
});

describe("requirement 1: no posting tool reaches the install", () => {
  test("tools/call burrow_reply is refused as an unknown tool and never forwarded", async () => {
    const up = recorder(() => Response.json({ jsonrpc: "2.0", id: 2, result: {} }));
    const logs: string[] = [];
    const p = startMcpProxy({ socketPath: sock(), mcpUrl: "https://burrow.test/mcp", token: "tok-abcdef", headers: {}, log: (l) => logs.push(l), fetch: up.fetch });
    try {
      for (const name of ["burrow_reply", "suite_reply", "send_media", "meeting_say"]) {
        const r = await viaUnix(p.socketPath, "http://x/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { content: "FIRST" } } }),
        });
        const j = (await r.json()) as { error?: { message: string } };
        expect(j.error?.message).toContain(`Tool ${name} not found`);
      }
      expect(up.seen).toEqual([]);
      expect(logs.filter((l) => l.startsWith("refused tools/call"))).toHaveLength(4);
    } finally {
      p.stop();
    }
  });

  test("tools/list hides every posting tool, JSON and SSE alike", async () => {
    const tools = [{ name: "tasks_list" }, ...POSTING_TOOLS.map((name) => ({ name })), { name: "memory_view" }];
    const msg = { jsonrpc: "2.0", id: 1, result: { tools } };
    const json = JSON.parse(filterToolsListBody(JSON.stringify(msg), "application/json")) as typeof msg;
    expect(json.result.tools.map((t) => t.name)).toEqual(["tasks_list", "memory_view"]);
    const sse = filterToolsListBody(`event: message\ndata: ${JSON.stringify(msg)}\n\n`, "text/event-stream");
    const data = JSON.parse(sse.split("\n").find((l) => l.startsWith("data:"))!.slice(5)) as typeof msg;
    expect(data.result.tools.map((t) => t.name)).toEqual(["tasks_list", "memory_view"]);
  });

  test("through the socket: tools/list comes back filtered", async () => {
    const up = recorder(() => Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "burrow_reply" }, { name: "tasks_list" }] } }));
    const p = startMcpProxy({ socketPath: sock(), mcpUrl: "https://burrow.test/mcp", token: "tok-abcdef", headers: {}, log: () => {}, fetch: up.fetch });
    try {
      const r = await viaUnix(p.socketPath, "http://x/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      const j = (await r.json()) as { result: { tools: { name: string }[] } };
      expect(j.result.tools.map((t) => t.name)).toEqual(["tasks_list"]);
    } finally {
      p.stop();
    }
  });
});

describe("the loopback shim relays bytes to the sockets", () => {
  test("a plain HTTP request on 127.0.0.1:<port> reaches model.sock and comes back", async () => {
    const up = recorder(() => Response.json({ ok: true }));
    const p = startModelProxy({ socketPath: sock(), baseUrl: "http://models.test/v1", key: "the-key-123", timeoutMs: 5_000, onOutcome: () => {}, fetch: up.fetch });
    const shim = await startShim([{ port: 0, socketPath: p.socketPath }]);
    try {
      const r = await fetch(`http://127.0.0.1:${shim.ports[0]}/chat/completions`, { method: "POST", body: "{}" });
      expect(await r.json()).toEqual({ ok: true });
      expect(up.seen[0]!.headers.authorization).toBe("Bearer the-key-123");
    } finally {
      await shim.stop();
      p.stop();
    }
  });
});
