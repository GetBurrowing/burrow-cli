/**
 * OPT-IN LIVE TEST: what a space sees when the model relay fails a Codex turn.
 *
 * The real `codex app-server` (logged in with a dummy API key in a throwaway
 * CODEX_HOME) talks to a Bun.serve stub standing in for the Responses
 * endpoint; the real CodexBridge and the real reply MCP server (over the unix
 * socket) carry the turn; a recording fake channel stands in for core's
 * runtime channel. That recording IS the space: every `reply`, `reply_chunk`
 * and `reply_with_media` push is a post in the agent's name.
 *
 *  a. stub 500                       → one post, the fixed line; raw error in the log
 *  b. stub 400 invalid_request JSON  → one post, the fixed line; JSON in the log
 *  c. stub 402 out_of_credits        → one post, the fixed line; raw error in the log
 *  d. stub 200, empty completed      → zero posts (core posts its own notice)
 *  e. control: burrow_reply call     → exactly the agent's reply, no fixed line
 *  f. every answer cut at the limit  → one POST, one post, the line for it; then
 *     another message is answered
 *  g. a whole tool call, then the cut → by its effect the tool ran once, not six times
 *  h. a cut for another reason       → Codex's own tries, the fixed line
 *  i. the same tool call twice, meant → it runs twice, nothing is interrupted, no post
 *  j. the end core gives a cut answer → one POST, zero posts (core tells the person)
 *
 * Runs only when `BURROW_CODEX_RELAY_FAILURE_BIN` names a codex binary;
 * otherwise it says it was skipped. The POST count per case is printed, not
 * asserted: how often Codex retries is Codex's and the relay's business.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AppServerClient, processTransport } from "../src/codex/app_server.ts";
import { CodexBridge, CUT_OFF_REPLY, FAILED_TURN_REPLY } from "../src/codex/bridge.ts";
import type { Payload } from "../src/codex/phoenix.ts";
import { listenBridgeSocket } from "../src/codex/reply_mcp.ts";
import { appServerArgv, CHANNEL_MCP, codexEnv } from "../src/commands/codex.ts";
import { envValue } from "../src/env_names.ts";

const CODEX = envValue(process.env, "CODEX_RELAY_FAILURE_BIN") || null;
const SPACE = "019f0000-0000-7000-8000-0000000000bb";
const POST_EVENTS = new Set(["reply", "reply_chunk", "reply_with_media"]);
const CASE_MS = 150_000;
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "burrow-codex-relay-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }), 30_000);

test("the relay-failure live test says when it is skipped", () => {
  if (CODEX === null) console.warn("BURROW_CODEX_RELAY_FAILURE_BIN is not set: the codex relay-failure live test is skipped");
  expect(true).toBe(true);
});

type Answer = (body: any, n: number) => Response;

const sse = (events: Record<string, unknown>[]): Response =>
  new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
/** Core's current answer to a known usage refusal: a stream that completes with nothing in it. */
const emptyCompleted = (n: number): Response =>
  sse([
    { type: "response.created", response: { id: `resp_${n}` } },
    { type: "response.completed", response: { id: `resp_${n}`, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } },
  ]);
const status = (code: number, statusText: string, body: string): Response =>
  new Response(body, { status: code, statusText, headers: { "content-type": "application/json", "x-request-id": "req_relay123" } });

/** The burrow_reply tool as Codex advertised it in a recorded request: its name, and its namespace if any. */
function findReplyTool(body: any): { name: string; namespace?: string } | null {
  for (const t of body?.tools ?? []) {
    if (t?.type === "namespace" && Array.isArray(t.tools)) {
      for (const inner of t.tools) if (inner?.name === "burrow_reply") return { name: inner.name, namespace: t.name };
    }
    const name = String(t?.name ?? "");
    if (name.endsWith("burrow_reply") && name.includes(CHANNEL_MCP.replace(/-/g, "_"))) return { name };
    if (name === `mcp__${CHANNEL_MCP}__burrow_reply`) return { name };
  }
  return null;
}

interface Run {
  posts: { event: string; payload: Payload }[];
  logs: string[];
  bodies: any[];
  replyTool: { name: string; namespace?: string } | null;
}

async function runCase(label: string, answer: Answer, more: string[] = []): Promise<Run> {
  const dir = join(ROOT, label);
  const home = join(dir, "codex-home");
  mkdirSync(home, { recursive: true });
  const bodies: any[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      // A websocket upgrade (or any GET) is refused, so Codex falls back to HTTP.
      if (req.method !== "POST") return new Response("not found", { status: 404 });
      if (!new URL(req.url).pathname.endsWith("/responses")) return new Response("not found", { status: 404 });
      const text = await req.text();
      let body: any = null;
      try {
        body = JSON.parse(text);
      } catch {}
      bodies.push(body);
      return answer(body, bodies.length);
    },
  });
  writeFileSync(join(home, "config.toml"), `openai_base_url = "http://127.0.0.1:${server.port}/v1"\nmodel = "fake-gpt"\n`);
  const env = codexEnv(process.env, home);
  const login = Bun.spawnSync([CODEX as string, "login", "--with-api-key"], { env, stdin: new TextEncoder().encode("sk-dummy-relay-test-key\n"), stdout: "pipe", stderr: "pipe" });
  expect(login.exitCode).toBe(0);

  const socketPath = join(dir, "b.sock");
  const argv = appServerArgv({
    codexBin: CODEX as string,
    suiteUrl: "http://127.0.0.1:9",
    headerNames: [],
    self: [process.execPath, resolve(import.meta.dir, "../src/cli.ts")],
    socketPath,
  });
  const proc = Bun.spawn(argv, { cwd: dir, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const pushes: { event: string; payload: Payload }[] = [];
  const handlers = new Map<string, (p: Payload) => void>();
  const channel = {
    on: (e: string, fn: (p: Payload) => void) => void handlers.set(e, fn),
    push: async (event: string, payload: Payload) => {
      pushes.push({ event, payload });
      return { status: "ok", response: {} };
    },
  };
  const logs: string[] = [];
  let bridge: CodexBridge | null = null;
  const client = new AppServerClient(processTransport(proc), {
    onNotification: (m, p) => bridge?.onNotification(m, p),
    onRequest: (m, p) => (bridge as CodexBridge).answerServerRequest(m, p),
  });
  let listener: { close(): void } | null = null;
  try {
    await client.request("initialize", {
      clientInfo: { name: "burrow_codex_relay_test", title: null, version: "0" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    client.notify("initialized");
    bridge = new CodexBridge(channel, client, {
      cwd: dir,
      approvals: "accept",
      sandbox: "danger-full-access",
      log: (l) => logs.push(l),
      loadThreads: () => ({}),
      saveThreads: () => {},
    });
    const b = bridge;
    listener = await listenBridgeSocket(socketPath, (tool, args) => b.channelTool(tool, args), () => {});
    handlers.get("attention")?.({ signal: { reason: "mention", space_id: SPACE, message_id: `m-${label}` }, message: { content: "say hello", author: "Tester" } });
    const idle = await Promise.race([b.whenIdle().then(() => true), Bun.sleep(CASE_MS - 20_000).then(() => false)]);
    expect(idle).toBe(true);
    for (const content of more) {
      handlers.get("attention")?.({ signal: { reason: "mention", space_id: SPACE, message_id: `m-${label}-${content}` }, message: { content, author: "Tester" } });
      await b.whenIdle();
    }
  } finally {
    listener?.close();
    client.close();
    await Promise.race([proc.exited, Bun.sleep(10_000)]);
    server.stop(true);
  }
  const posts = pushes.filter((p) => POST_EVENTS.has(p.event));
  console.log(`codex relay-failure live [${label}]: ${bodies.length} POST(s) to /v1/responses, ${posts.length} post(s)`);
  for (const l of logs) if (l.includes(" failed: ")) console.log(`codex relay-failure live [${label}] log: ${l}`);
  return { posts, logs, bodies, replyTool: bodies.length > 0 ? findReplyTool(bodies[0]) : null };
}

const postText = (r: Run): string[] => r.posts.map((p) => JSON.stringify(p.payload));
const failedLog = (r: Run): string => r.logs.filter((l) => l.includes(" failed: ") || l.startsWith("codex error: ")).join("\n");

describe.if(CODEX !== null)("a relay failure, through the real codex app-server", () => {
  test(
    "a. a 500 posts the fixed line once; the URL, request id and error stay in the log",
    async () => {
      const r = await runCase("500", () => status(500, "Internal Server Error", "boom req_relay123"));
      expect(r.bodies.length).toBeGreaterThan(0);
      expect(r.posts).toEqual([{ event: "reply", payload: { space_id: SPACE, content: FAILED_TURN_REPLY } }]);
      for (const p of postText(r)) {
        expect(p).not.toContain("127.0.0.1");
        expect(p).not.toContain("req_relay123");
        expect(p).not.toContain("boom");
        expect(p).not.toContain("500");
        expect(p).not.toContain("high demand");
      }
      // Measured on codex-cli 0.162.0: Codex does not pass a 5xx body on. It
      // retries, then fails the turn with its own text and
      // codexErrorInfo=internalServerError, and that is what the log keeps.
      const log = failedLog(r);
      expect(log).toContain(`${SPACE}: turn `);
      expect(log).toMatch(/ failed: .*internalServerError/);
    },
    CASE_MS,
  );

  test(
    "b. a gateway 400 posts the fixed line once; the JSON stays in the log",
    async () => {
      const json = '{"error":{"code":"invalid_request","message":"tools of type namespace are not supported by the gateway"}}';
      const r = await runCase("400", () => status(400, "Bad Request", json));
      expect(r.posts).toEqual([{ event: "reply", payload: { space_id: SPACE, content: FAILED_TURN_REPLY } }]);
      for (const p of r.posts.map((x) => String(x.payload.content))) {
        expect(p).not.toContain("invalid_request");
        expect(p).not.toContain("namespace");
        expect(p).not.toContain("{");
      }
      expect(failedLog(r)).toContain("invalid_request");
      expect(failedLog(r)).toContain("tools of type namespace are not supported by the gateway");
    },
    CASE_MS,
  );

  test(
    "c. a raw 402 posts the fixed line once, nothing raw",
    async () => {
      const r = await runCase("402", () => status(402, "Payment Required", '{"error":{"code":"out_of_credits"}}'));
      expect(r.posts).toEqual([{ event: "reply", payload: { space_id: SPACE, content: FAILED_TURN_REPLY } }]);
      for (const p of postText(r)) {
        expect(p).not.toContain("out_of_credits");
        expect(p).not.toContain("402");
        expect(p).not.toContain("127.0.0.1");
        expect(p).not.toContain("req_relay123");
      }
      // A 4xx reaches the log whole: status, body, relay URL and request id.
      expect(failedLog(r)).toContain("out_of_credits");
      expect(failedLog(r)).toContain("url: http://127.0.0.1:");
      expect(failedLog(r)).toContain("request id: req_relay123");
    },
    CASE_MS,
  );

  test(
    "d. an empty completed stream (core's refusal answer) posts nothing",
    async () => {
      const r = await runCase("empty", (_b, n) => emptyCompleted(n));
      expect(r.bodies.length).toBeGreaterThan(0);
      expect(r.posts).toEqual([]);
      expect(r.logs.some((l) => / turn \S+ completed$/.test(l))).toBe(true);
    },
    CASE_MS,
  );

  test(
    "e. control: a burrow_reply call from the model is posted, and only it",
    async () => {
      let tool: { name: string; namespace?: string } | null = null;
      const r = await runCase("control", (body, n) => {
        if (n === 1) {
          tool = findReplyTool(body);
          if (tool === null) return emptyCompleted(n);
          const item = {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: tool.name,
            ...(tool.namespace !== undefined ? { namespace: tool.namespace } : {}),
            arguments: JSON.stringify({ space_id: SPACE, content: "hello from the stub model" }),
            status: "completed",
          };
          return sse([
            { type: "response.created", response: { id: `resp_${n}` } },
            { type: "response.output_item.done", output_index: 0, item },
            { type: "response.completed", response: { id: `resp_${n}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
          ]);
        }
        return emptyCompleted(n);
      });
      console.log(`codex relay-failure live [control]: burrow_reply advertised as ${JSON.stringify(tool)}`);
      expect(tool).not.toBeNull();
      expect(r.posts).toEqual([{ event: "reply", payload: { space_id: SPACE, content: "hello from the stub model" } }]);
      for (const p of postText(r)) expect(p).not.toContain(FAILED_TURN_REPLY);
    },
    CASE_MS,
  );

  const incomplete = (n: number, items: Record<string, unknown>[], reason = "max_output_tokens"): Response =>
    sse([
      { type: "response.created", response: { id: `resp_${n}` } },
      ...items.map((item, i) => ({ type: "response.output_item.done", output_index: i, item })),
      { type: "response.incomplete", response: { id: `resp_${n}`, status: "incomplete", incomplete_details: { reason }, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]);
  const thinking = (n: number) => ({ type: "reasoning", id: `rs_${n}`, summary: [], encrypted_content: "c3R1Yg==" });

  test(
    "f. every answer cut at the limit: one request, one line, and the next message is answered",
    async () => {
      const r = await runCase("cut", (body, n) => (JSON.stringify(body).includes("SECOND") ? emptyCompleted(n) : incomplete(n, [thinking(n)])), ["SECOND"]);
      expect(r.posts).toEqual([{ event: "reply", payload: { space_id: SPACE, content: CUT_OFF_REPLY } }]);
      expect(r.bodies.length).toBe(2);
      expect(r.logs.some((l) => / turn \S+ interrupted$/.test(l))).toBe(true);
      expect(r.logs.some((l) => / turn \S+ completed$/.test(l))).toBe(true);
    },
    CASE_MS,
  );

  test(
    "g. a whole tool call before the cut runs once, by its effect",
    async () => {
      const file = join(ROOT, "effect");
      const call = (n: number) => ({ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "exec_command", arguments: JSON.stringify({ cmd: `echo ran >> ${file}` }), status: "completed" });
      const r = await runCase("whole-call", (_b, n) => incomplete(n, [thinking(n), call(n)]));
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("ran\n");
      expect(r.bodies.length).toBe(1);
      expect(r.posts).toEqual([{ event: "reply", payload: { space_id: SPACE, content: CUT_OFF_REPLY } }]);
    },
    CASE_MS,
  );

  test(
    "i. an intended repeat, the same call in two whole answers, runs twice and is left alone",
    async () => {
      const file = join(ROOT, "repeat-effect");
      const call = (n: number) => ({ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "exec_command", arguments: JSON.stringify({ cmd: `echo ran >> ${file}` }), status: "completed" });
      const r = await runCase("repeat", (_b, n) =>
        n > 2
          ? emptyCompleted(n)
          : sse([
              { type: "response.created", response: { id: `resp_${n}` } },
              { type: "response.output_item.done", output_index: 0, item: call(n) },
              { type: "response.completed", response: { id: `resp_${n}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
            ]),
      );
      expect(readFileSync(file, "utf8")).toBe("ran\nran\n");
      expect(r.bodies.length).toBe(3);
      expect(r.posts).toEqual([]);
      expect(r.logs.some((l) => l.includes("stopping the turn") || l.endsWith(" interrupted"))).toBe(false);
      expect(r.logs.some((l) => / turn \S+ completed$/.test(l))).toBe(true);
    },
    CASE_MS,
  );

  test(
    "j. the end that core gives a cut answer: one request, and no line from here",
    async () => {
      const note = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "My last answer was cut off at the output limit, so I stopped here.", annotations: [] }] };
      const r = await runCase("core-ending", (_b, n) =>
        sse([
          { type: "response.created", response: { id: `resp_${n}` } },
          { type: "response.output_item.done", output_index: 0, item: thinking(n) },
          { type: "response.output_item.added", output_index: 1, item: { ...note, status: "in_progress", content: [] } },
          { type: "response.output_item.done", output_index: 1, item: note },
          { type: "response.completed", response: { id: `resp_${n}`, status: "completed", end_turn: true, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
        ]),
      );
      expect(r.bodies.length).toBe(1);
      expect(r.posts).toEqual([]);
    },
    CASE_MS,
  );

  test(
    "h. cut for another reason: Codex's own tries, and the fixed line",
    async () => {
      const r = await runCase("filter", (_b, n) => incomplete(n, [thinking(n)], "content_filter"));
      expect(r.bodies.length).toBeGreaterThan(1);
      expect(r.posts).toEqual([{ event: "reply", payload: { space_id: SPACE, content: FAILED_TURN_REPLY } }]);
    },
    CASE_MS,
  );
});
