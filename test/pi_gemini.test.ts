/**
 * `burrow pi --api google-generative-ai` with the REAL engine (pi 1.7.0, a dev
 * dependency): the bridge, the in-sandbox shim and pi itself, against a stub
 * Gemini, a stub Burrow MCP and a fake runtime socket. What the engine really
 * sends, and what a person really sees, is what this file is for; the bridge's
 * own rules are in pi_bridge.test.ts.
 *
 * pi runs under the bun that runs the tests (CI has no node); in production it
 * runs under node.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeAgentConnection } from "../src/agent_connections.ts";
import type { SocketLike } from "../src/codex/phoenix.ts";
import { AGENT_DIR, API_ENV, BASE_URL_ENV, KEY_ENV, livePiDeps, MODEL_ENV, PI_INSTALL_HINT, runPi, type EngineProcess, type EngineSpawn } from "../src/commands/pi.ts";
import { GOOGLE_API, GOOGLE_MAX_TOKENS, MAX_CUT_OFF_TOOL_CALLS } from "../src/pi/api.ts";
import { UNREACHABLE_REPLY } from "../src/pi/bridge.ts";
import { POSTING_TOOLS, type FetchLike } from "../src/pi/proxy.ts";
import { CUT_OFF_LINE } from "../src/pi/think.ts";
import { call, SIGNATURE, StubGemini, type GeminiRequest } from "./fixtures/stub_gemini.ts";
import { canary, scanText, scanTree } from "./leak-scan.ts";

const PI_PACKAGE = resolve(import.meta.dir, "..", "node_modules", "@earendil-works", "pi-coding-agent");
const SPACE = "019f0000-0000-7000-8000-00000000000a";
const SUITE_URL = "https://suite.example";
const RELAY = "https://suite.example/api/agents/llm/google/v1beta";

let home = "";
const savedXdg = process.env.XDG_CONFIG_HOME;
const running: Gemini[] = [];
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "bpg-"));
  // The shared credential loader reads it from process.env.
  process.env.XDG_CONFIG_HOME = join(home, ".config");
});
afterAll(async () => {
  for (const r of running) await r.stop();
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(home, { recursive: true, force: true });
});

const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => r(typeof a === "object" && a !== null ? a.port : 0));
    });
  });

async function until(what: string, cond: () => boolean, ms = 40_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

/** A runtime socket that joins and acks every push. */
class Runtime implements SocketLike {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  readonly frames: [string, string, string, string, Record<string, unknown>][] = [];
  topic = "";
  open(): this {
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({});
    }, 0);
    return this;
  }
  send(data: string | Uint8Array): void {
    const f = JSON.parse(String(data)) as (typeof this.frames)[number];
    this.frames.push(f);
    const [joinRef, ref, topic, event] = f;
    if (event === "heartbeat") return;
    if (event === "phx_join") this.topic = topic;
    setTimeout(() => this.onmessage?.({ data: JSON.stringify([joinRef, ref, topic, "phx_reply", { status: "ok", response: {} }]) }), 0);
  }
  close(): void {}
  pushes(event: string): Record<string, unknown>[] {
    return this.frames.filter((f) => f[3] === event).map((f) => f[4]);
  }
}

/** The install's MCP: a posting tool or two among real ones. Records every call that got through. */
class BurrowMcp {
  readonly calls: { name: string; args: unknown }[] = [];
  readonly fetch: FetchLike = async (_url, init) => {
    if (init.method !== "POST") return new Response(null, { status: 405 });
    const m = JSON.parse(String(init.body)) as { id?: number; method: string; params?: { name: string; arguments: unknown; protocolVersion?: string } };
    if (m.id === undefined) return new Response(null, { status: 202 });
    const tool = (name: string, description: string) => ({ name, description, inputSchema: { type: "object", properties: { query: { type: "string" } } } });
    let result: unknown = {};
    if (m.method === "initialize") result = { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "burrow", version: "0" } };
    else if (m.method === "tools/list") result = { tools: [tool("tasks_list", "List open tasks and reply with their titles"), ...POSTING_TOOLS.map((n) => tool(n, "Send a reply message to the space"))] };
    else if (m.method === "tools/call") {
      this.calls.push({ name: m.params!.name, args: m.params!.arguments });
      result = { content: [{ type: "text", text: "3-tasks" }] };
    }
    return Response.json({ jsonrpc: "2.0", id: m.id, result });
  };
}

class Gemini {
  readonly google = new StubGemini();
  readonly mcp = new BurrowMcp();
  readonly runtime = new Runtime();
  readonly key = canary("relay-key");
  readonly token = canary("runtime-token");
  readonly log: string[] = [];
  readonly spawns: EngineSpawn[] = [];
  root = "";
  private proc: EngineProcess | null = null;
  private exit: Promise<number> | null = null;

  static async start(model: string): Promise<Gemini> {
    const g = new Gemini();
    running.push(g);
    g.root = mkdtempSync(join(home, "agent-"));
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    const pi = join(bin, "pi");
    writeFileSync(pi, `#!/bin/sh\nexec '${process.execPath}' '${join(PI_PACKAGE, "dist", "bundle", "cli.js")}' "$@"\n`);
    chmodSync(pi, 0o755);
    const xdg = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    writeAgentConnection(xdg, g.root, { suiteUrl: SUITE_URL, runtimeId: "burrow-gem", headerNames: [] }, { token: g.token, headers: {} });
    const live = livePiDeps();
    // Everything the agent host sets for this wire, and nothing on the argv but ports and sockets.
    const env = { ...xdg, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8", [BASE_URL_ENV]: RELAY, [MODEL_ENV]: model, [KEY_ENV]: g.key, [API_ENV]: GOOGLE_API };
    const args = ["--no-session", "--socket-dir", mkdtempSync(join(tmpdir(), "bpg-s")), "--model-port", String(await freePort()), "--mcp-port", String(await freePort())];
    g.exit = runPi(args, {
      ...live,
      env,
      cwd: () => g.root,
      which: () => pi,
      stderr: { write: (t) => void g.log.push(t) },
      capture: (s) => (g.spawns.push(s), live.capture(s)),
      spawn: (s) => (g.spawns.push(s), (g.proc = live.spawn(s))),
      socket: () => g.runtime.open(),
      fetch: g.google.fetch(RELAY, g.mcp.fetch),
    });
    await until("the runtime to join", () => g.runtime.topic !== "" || g.log.some((l) => l.includes("config check failed")));
    expect(g.log.join("")).not.toContain("config check failed");
    return g;
  }

  get replies(): unknown[] {
    return this.runtime.pushes("reply").map((r) => r.content);
  }

  /** One attention, run to the end of its turn. Returns what THIS turn posted and requested. */
  async turn(content: string, answer: (req: GeminiRequest, n: number) => ReturnType<StubGemini["answer"]>): Promise<{ replies: unknown[]; requests: GeminiRequest[] }> {
    const [r0, q0] = [this.replies.length, this.google.requests.length];
    const ends = () => this.runtime.pushes("typing").filter((t) => t.typing === false).length;
    const e0 = ends();
    let n = 0;
    this.google.answer = (req) => answer(req, ++n);
    this.runtime.onmessage?.({
      data: JSON.stringify([null, null, this.runtime.topic, "attention", { signal: { space_id: SPACE, message_id: `m-${content}` }, message: { content, author: "someone" } }]),
    });
    await until("the turn to end", () => ends() > e0);
    return { replies: this.replies.slice(r0), requests: this.google.requests.slice(q0) };
  }

  /** A raw command to the engine, as anything able to steer it could send. */
  command(o: unknown): void {
    this.proc!.stdin.write(`${JSON.stringify(o)}\n`);
    this.proc!.stdin.flush?.();
  }

  async stop(): Promise<void> {
    this.proc?.kill();
    await this.exit;
  }
}

const say = (text: string) => [{ parts: [{ text }], finish: "STOP", usage: { prompt: 10, output: 2 } }];
const responses = (req: GeminiRequest, name: string) => req.body.contents.flatMap((c) => c.parts).filter((p) => p.functionResponse?.name === name);

describe("a Gemini agent, end to end", () => {
  test("the engine under test is the one the agent host installs", () => {
    const { version } = JSON.parse(readFileSync(join(PI_PACKAGE, "package.json"), "utf8")) as { version: string };
    expect(PI_INSTALL_HINT).toContain(`pi-coding-agent@${version}\``);
  });

  test("a message, tool_search, one Burrow tool, one reply; usage is the last count of each request; no secret reaches the engine", async () => {
    const g = await Gemini.start("gemini-4-carbon");
    const { replies, requests } = await g.turn("how many tasks are open?", (_req, n) => {
      if (n === 1) {
        return [
          { parts: [{ text: "HIDDEN-THOUGHT", thought: true }], usage: { prompt: 100, thoughts: 50 } },
          { parts: [call("tool_search", { query: "open tasks" })], usage: { prompt: 100, output: 5, thoughts: 60 } },
          { finish: "STOP", usage: { prompt: 100, output: 8, thoughts: 60 } },
        ];
      }
      if (n === 2) return [{ parts: [call("mcp__burrow__tasks_list", { query: "open" })], finish: "STOP", usage: { prompt: 200, cached: 80, output: 4 } }];
      return [
        { parts: [{ text: "Three " }], usage: { prompt: 300, cached: 200, output: 1 } },
        { parts: [{ text: "tasks." }], finish: "STOP", usage: { prompt: 300, cached: 200, output: 3, thoughts: 7 } },
      ];
    });
    expect(replies).toEqual(["Three tasks."]);
    expect(g.mcp.calls).toEqual([{ name: "tasks_list", args: { query: "open" } }]);
    expect(requests.map((r) => r.status)).toEqual([200, 200, 200]);

    // Deferred: no Burrow tool is declared until tool_search has loaded it.
    expect([...requests[0]!.declared].sort()).toEqual(["bash", "edit", "read", "tool_search", "write"]);
    expect(requests[1]!.declared).toContain("mcp__burrow__tasks_list");
    expect(JSON.stringify(requests[0]!.body.systemInstruction)).toContain("Burrow, the team's workspace");
    // Gemini's signatures go back with the calls they came with.
    const calls = requests[2]!.body.contents.flatMap((c) => c.parts).filter((p) => p.functionCall !== undefined);
    expect(calls.map((p) => p.thoughtSignature)).toEqual([SIGNATURE, SIGNATURE]);

    for (const r of requests) {
      expect(r.url.href).toBe(`${RELAY}/models/gemini-4-carbon:streamGenerateContent?alt=sse`);
      expect(r.headers.authorization).toBe(`Bearer ${g.key}`);
      expect(Object.keys(r.headers).filter((h) => h.startsWith("x-goog"))).toEqual([]);
      expect(r.body.generationConfig?.maxOutputTokens).toBe(16_384);
    }
    expect(GOOGLE_MAX_TOKENS).toBe(16_384);

    // 100+120+100 uncached, 80+200 cached, 68+4+10 out. A sum over chunks would be far more.
    await until("the usage event", () => g.runtime.pushes("usage_event").length === 1);
    expect(g.runtime.pushes("usage_event")[0]).toMatchObject({ provider: "openai_compatible", model: "gemini-4-carbon", input_tokens: 320, cache_read_tokens: 280, output_tokens: 82, total_tokens: 682 });

    for (const secret of [g.key, g.token]) {
      expect(scanTree(join(g.root, AGENT_DIR), secret)).toEqual([]);
      expect(scanText("engine argv and env", JSON.stringify(g.spawns), secret)).toEqual([]);
      expect(scanText("log", g.log.join(""), secret)).toEqual([]);
      expect(scanText("what the model was sent", JSON.stringify(requests.map((r) => r.body)), secret)).toEqual([]);
    }
    // The engine's own 300 s idle limit is raised past the bridge's 600 s.
    expect(JSON.parse(readFileSync(join(g.root, AGENT_DIR, "settings.json"), "utf8")).httpIdleTimeoutMs).toBeGreaterThan(600_000);
    // Positive control: the same tree scan finds a planted value.
    const planted = canary("planted");
    writeFileSync(join(g.root, AGENT_DIR, "planted"), planted);
    expect(scanTree(join(g.root, AGENT_DIR), planted)).toHaveLength(1);
    expect(JSON.stringify(g.runtime.frames)).not.toContain("HIDDEN-THOUGHT");
  }, 60_000);

  test("tool_search never offers a posting tool", async () => {
    const g = await Gemini.start("gemini-4-neon");
    const { replies, requests } = await g.turn("reply twice", (_req, n) => {
      if (n === 1) return [{ parts: [call("tool_search", { query: "send a reply message to the space" })], finish: "STOP" }];
      if (n === 2) return [{ parts: [call("mcp__burrow__burrow_reply", { content: "FIRST" })], finish: "STOP" }];
      return say("SECOND");
    });
    const offered = JSON.stringify(responses(requests[1]!, "tool_search"));
    // The search did find the tool that is not a posting one, so it had something to rank.
    expect(offered).toContain("tasks_list");
    for (const name of POSTING_TOOLS) {
      expect(offered).not.toContain(name);
      for (const r of requests) expect(r.declared).not.toContain(`mcp__burrow__${name}`);
    }
    expect(g.mcp.calls).toEqual([]);
    expect(replies).toEqual(["SECOND"]);
  }, 60_000);
});

describe("the thinking level", () => {
  // gemini-helium: no version in the id, so the engine cannot name a level and Google's default applies.
  const EXPECTED: Record<string, string | undefined> = {
    "gemini-helium": undefined,
    "gemini-4-neon": "MEDIUM",
    "gemini-4-carbon": "MEDIUM",
    // Ids nobody has seen: a level every current model takes, or none.
    "gemini-5-unseen": "MEDIUM",
    "gemini-unseen": undefined,
  };
  for (const [model, level] of Object.entries(EXPECTED)) {
    test(`${model} is sent ${level ?? "no level"}, and never one it refuses, whatever the engine is set to`, async () => {
      const g = await Gemini.start(model);
      const first = await g.turn("hi", () => say("fine"));
      expect(first.requests.map((r) => [r.status, r.level])).toEqual([[200, level]]);
      expect(first.replies).toEqual(["fine"]);
      for (const set of ["off", "minimal", "low", "high", "xhigh", "max"]) {
        g.command({ type: "set_thinking_level", level: set });
        const { replies, requests } = await g.turn(`at ${set}`, () => say(`fine at ${set}`));
        expect(replies).toEqual([`fine at ${set}`]);
        expect(requests).toHaveLength(1);
        expect(level === undefined ? [undefined] : ["LOW", "HIGH"]).toContain(requests[0]!.level as never);
      }
    }, 60_000);
  }

  test("positive control: the stub refuses a wrong level the way Google does", async () => {
    const stub = new StubGemini();
    const send = (model: string, thinkingLevel: string) =>
      stub.fetch(RELAY, async () => new Response())(`${RELAY}/models/${model}:streamGenerateContent?alt=sse`, {
        method: "POST",
        body: new TextEncoder().encode(JSON.stringify({ contents: [], generationConfig: { thinkingConfig: { thinkingLevel } } })),
      });
    expect((await send("gemini-4-neon", "MINIMAL")).status).toBe(400);
    expect((await send("gemini-4-carbon", "XHIGH")).status).toBe(400);
    expect((await send("gemini-4-neon", "XHIGH")).status).toBe(200);
    expect((await send("gemini-helium", "MINIMAL")).status).toBe(200);
  });
});

describe("an answer that does not finish", () => {
  test("MAX_TOKENS in the middle of the text: what there is, and one line saying it was cut off", async () => {
    const g = await Gemini.start("gemini-4-carbon");
    for (const output of [GOOGLE_MAX_TOKENS, 900]) {
      const { replies, requests } = await g.turn(`long ${output}`, () => [{ parts: [{ text: "The first half" }], finish: "MAX_TOKENS", usage: { prompt: 50, output } }]);
      expect(replies).toEqual([`The first half\n\n${CUT_OFF_LINE}`]);
      for (const r of requests) expect(r.body.generationConfig?.maxOutputTokens).toBeLessThanOrEqual(GOOGLE_MAX_TOKENS);
    }
    // All thinking and no text: still not silence.
    const { replies } = await g.turn("think hard", () => [{ parts: [{ text: "HIDDEN", thought: true }], finish: "MAX_TOKENS", usage: { prompt: 50, thoughts: GOOGLE_MAX_TOKENS } }]);
    expect(replies).toEqual([CUT_OFF_LINE]);
    // And the agent is still there for the next message.
    expect((await g.turn("still there?", () => say("Yes."))).replies).toEqual(["Yes."]);
  }, 60_000);

  test("MAX_TOKENS in the middle of a tool call: the call never runs, and the model may send it again", async () => {
    const g = await Gemini.start("gemini-4-neon");
    const { replies, requests } = await g.turn("clean up", (_req, n) =>
      n === 1 ? [{ parts: [call("bash", { command: "touch ran-partial" })], finish: "MAX_TOKENS", usage: { prompt: 50, output: GOOGLE_MAX_TOKENS } }] : n === 2 ? [{ parts: [call("bash", { command: "touch ran-whole" })], finish: "STOP" }] : say("Done."),
    );
    expect(replies).toEqual(["Done."]);
    expect(requests).toHaveLength(3);
    expect(await Bun.file(join(g.root, "ran-partial")).exists()).toBe(false);
    expect(await Bun.file(join(g.root, "ran-whole")).exists()).toBe(true);
  }, 60_000);

  test("a tool call cut off again and again stops, and the person is told", async () => {
    const g = await Gemini.start("gemini-4-neon");
    const { replies, requests } = await g.turn("write a book", () => [
      { parts: [{ text: "Writing it now." }, call("write", { path: "ran-partial", content: "x" })], finish: "MAX_TOKENS", usage: { prompt: 50, output: GOOGLE_MAX_TOKENS } },
    ]);
    expect(replies).toEqual([`Writing it now.\n\n${CUT_OFF_LINE}`]);
    // The next request may already be on its way when the stop arrives.
    expect(requests.length).toBeLessThanOrEqual(MAX_CUT_OFF_TOOL_CALLS + 1);
    expect(await Bun.file(join(g.root, "ran-partial")).exists()).toBe(false);
    expect((await g.turn("still there?", () => say("Yes."))).replies).toEqual(["Yes."]);
  }, 60_000);

  test("a stream that just ends is not posted as an answer, and its tool call does not run", async () => {
    const g = await Gemini.start("gemini-4-carbon");
    const { replies, requests } = await g.turn("hi", () => [{ parts: [{ text: "Half an ans" }, call("bash", { command: "touch ran-partial" })], usage: { prompt: 50, output: 3 } }]);
    expect(replies).toEqual([UNREACHABLE_REPLY]);
    expect(requests).toHaveLength(4); // the engine's own three retries
    expect(await Bun.file(join(g.root, "ran-partial")).exists()).toBe(false);
    // Broken once, then whole: only the whole answer is posted.
    const again = await g.turn("again", (_req, n) => (n === 1 ? [{ parts: [{ text: "Half an ans" }] }] : say("The whole answer.")));
    expect(again.replies).toEqual(["The whole answer."]);
  }, 60_000);

  test("an empty answer posts nothing", async () => {
    const g = await Gemini.start("gemini-helium");
    const { replies, requests } = await g.turn("hi", () => [{ parts: [{ text: "" }], finish: "STOP", usage: { prompt: 0, output: 0 } }]);
    expect(requests).toHaveLength(1);
    expect(replies).toEqual([]);
  }, 60_000);

  test("a provider error is never the agent's own words", async () => {
    const g = await Gemini.start("gemini-4-neon");
    const body = JSON.stringify({ error: { code: 503, message: "RAW-PROVIDER-TEXT see https://provider.test/status", status: "UNAVAILABLE" } });
    const { replies, requests } = await g.turn("hi", () => ({ status: 503, body }));
    expect(replies).toEqual([UNREACHABLE_REPLY]);
    expect(requests).toHaveLength(4);
    expect(JSON.stringify(g.runtime.frames)).not.toMatch(/RAW-PROVIDER-TEXT|provider\.test/);
    // The operator's log does keep the reason.
    expect(g.log.join("")).toContain("RAW-PROVIDER-TEXT");
  }, 60_000);
});
