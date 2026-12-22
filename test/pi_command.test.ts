/**
 * `burrow pi --no-session` end to end (src/commands/pi.ts): options, the
 * clean engine env (requirement 6), credentials outside the engine
 * (requirement 7), the config check with redacted output (requirement 5), and
 * a REAL run: the bridge spawns `burrow pi --engine-exec` (the real loopback
 * shim) which spawns a scripted fake pi (test/fixtures/fake_pi.ts) that calls
 * the model and the MCP through the shim. Upstreams are an injected fetch and
 * the runtime socket is a fake, so nothing leaves the machine.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeAgentConnection } from "../src/agent_connections.ts";
import type { SocketLike } from "../src/codex/phoenix.ts";
import {
  AGENT_DIR,
  assertEngineHoldsNoSecret,
  CONFIG_INVALID_EXIT,
  DEFAULT_TOOLS,
  ENGINE_ENV_ALLOWED,
  engineArgv,
  engineEnv,
  KEY_ENV,
  livePiDeps,
  mcpJson,
  modelsJson,
  parsePiOptions,
  runPi,
  settingsJson,
  statusPath,
  type EngineProcess,
  type PiDeps,
} from "../src/commands/pi.ts";
import { GOOGLE_API, GOOGLE_ENGINE_IDLE_TIMEOUT_MS, OPENAI_API } from "../src/pi/api.ts";
import { UNREACHABLE_REPLY, type PiBridge } from "../src/pi/bridge.ts";
import type { FetchLike } from "../src/pi/proxy.ts";
import { toolsStatePath } from "../src/tools_ready.ts";
import { canary, scanText, scanTree } from "./leak-scan.ts";

const TMP = mkdtempSync(join(tmpdir(), "bpc-"));
// The shared credential loader reads XDG_CONFIG_HOME from process.env, so the
// rig sets it; put it back so later test files in this process see their own.
const SAVED_XDG = process.env.XDG_CONFIG_HOME;
afterAll(() => {
  if (SAVED_XDG === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = SAVED_XDG;
  rmSync(TMP, { recursive: true, force: true });
});
const FAKE_PI = resolve(import.meta.dir, "fixtures", "fake_pi.ts");
const SPACE = "019f0000-0000-7000-8000-00000000000a";
const SUITE_URL = "https://suite.example";
// The directory a bare `bun` resolves from (the fake engine's shebang); process.execPath may be bun.exe.
const BUN_DIR = dirname(Bun.which("bun") ?? process.execPath);

describe("options", () => {
  test("a base URL must be http(s) and carry no userinfo", () => {
    expect(() => parsePiOptions(["--base-url", "ftp://x"])).toThrow("http or https");
    expect(() => parsePiOptions(["--base-url", "http://user:pw@x/v1"])).toThrow("must not carry a user");
    expect(parsePiOptions(["--base-url", "  http://models.test/v1/  "]).baseUrl).toBe("http://models.test/v1");
  });

  test("the endpoint can come from the agent host's env; flags win", () => {
    const env = { OPENAI_COMPATIBLE_BASE_URL: "http://a.test/v1", OPENAI_COMPATIBLE_MODEL: "m-env" };
    expect(parsePiOptions([], env)).toMatchObject({ baseUrl: "http://a.test/v1", model: "m-env" });
    expect(parsePiOptions(["--model", "m-flag"], env).model).toBe("m-flag");
  });

  test("unknown options are refused by name; defaults are the bounded tool list", () => {
    expect(() => parsePiOptions(["--yolo"])).toThrow("unknown option --yolo");
    expect(parsePiOptions([]).tools).toBe(DEFAULT_TOOLS);
    expect(DEFAULT_TOOLS.split(",")).toEqual(["read", "bash", "edit", "write", "mcp__burrow__*"]);
  });

  test("without --no-session, or without an endpoint, it refuses with exit 2", async () => {
    const err: string[] = [];
    const deps = { ...livePiDeps(), env: {}, stderr: { write: (t: string) => void err.push(t) } };
    expect(await runPi([], deps)).toBe(2);
    expect(await runPi(["--no-session"], deps)).toBe(2);
    expect(err.join("")).toContain("--base-url and --model");
  });
});

describe("the wire: --api and OPENAI_COMPATIBLE_API", () => {
  test("the default is openai-completions; the flag wins over the env; an empty env value is no value", () => {
    expect(parsePiOptions([]).api).toBe(OPENAI_API);
    expect(parsePiOptions([], { OPENAI_COMPATIBLE_API: "" }).api).toBe(OPENAI_API);
    expect(parsePiOptions([], { OPENAI_COMPATIBLE_API: "google-generative-ai" }).api).toBe(GOOGLE_API);
    expect(parsePiOptions(["--api", "openai-completions"], { OPENAI_COMPATIBLE_API: "google-generative-ai" }).api).toBe(OPENAI_API);
  });

  test("anything else exits 2 and names the option, from the flag or the env", async () => {
    for (const [args, env] of [
      [["--no-session", "--api", "google"], {}],
      [["--no-session"], { OPENAI_COMPATIBLE_API: "Google-Generative-AI" }],
    ] as [string[], Record<string, string>][]) {
      const err: string[] = [];
      expect(await runPi(args, { ...livePiDeps(), env, stderr: { write: (t: string) => void err.push(t) } })).toBe(2);
      expect(err.join("")).toContain("--api (or OPENAI_COMPATIBLE_API) must be openai-completions or google-generative-ai");
    }
  });

  test("Google's wire waits 600 s for headers and adds tool_search; a flag still decides", () => {
    const google = ["--api", GOOGLE_API];
    expect(parsePiOptions([]).endpointTimeoutMs).toBe(120_000);
    expect(parsePiOptions(google).endpointTimeoutMs).toBe(600_000);
    expect(parsePiOptions(["--endpoint-timeout-ms", "5000", ...google]).endpointTimeoutMs).toBe(5_000);
    expect(parsePiOptions(google).tools).toBe(`${DEFAULT_TOOLS},tool_search`);
    expect(parsePiOptions(["--tools", "read,tool_search", ...google]).tools).toBe("read,tool_search");
    // The engine must not give up before the bridge does.
    expect(GOOGLE_ENGINE_IDLE_TIMEOUT_MS).toBeGreaterThan(600_000);
  });

  test("golden: an agent whose host sets no wire gets the same files, argv and env as before", () => {
    const { api, tools } = parsePiOptions(["--no-session"], { OPENAI_COMPATIBLE_BASE_URL: "http://models.test/v1", OPENAI_COMPATIBLE_MODEL: "m1" });
    expect(modelsJson("m1", 18431, api)).toBe(`{
  "providers": {
    "openai_compatible": {
      "baseUrl": "http://127.0.0.1:18431",
      "api": "openai-completions",
      "apiKey": "injected-by-the-bridge",
      "models": [
        {
          "id": "m1"
        }
      ]
    }
  }
}
`);
    expect(mcpJson(18432, api)).toBe(`{
  "mcpServers": {
    "burrow": {
      "url": "http://127.0.0.1:18432/mcp",
      "exposure": "direct"
    }
  }
}
`);
    expect(settingsJson(api)).toBeNull();
    expect(engineArgv("pi", "m1", tools, api).join(" ")).toBe(
      "pi --mode rpc --no-session --agent-dir .burrow-pi/agent --provider openai_compatible --model m1 --tools read,bash,edit,write,mcp__burrow__*",
    );
    expect(engineEnv({ PATH: "/bin", OPENAI_COMPATIBLE_API: "openai-completions" }, { model: "m1", modelPort: 18431 })).toEqual({
      PATH: "/bin",
      PI_OFFLINE: "1",
      OPENAI_COMPATIBLE_BASE_URL: "http://127.0.0.1:18431",
      OPENAI_COMPATIBLE_MODEL: "m1",
    });
  });

  test("on Google's wire the files say everything the engine would otherwise guess", () => {
    const provider = JSON.parse(modelsJson("gemini-4-carbon", 18431, GOOGLE_API)).providers.openai_compatible;
    expect(provider).toEqual({
      baseUrl: "http://127.0.0.1:18431",
      api: "google-generative-ai",
      apiKey: "injected-by-the-bridge",
      models: [{ id: "gemini-4-carbon", reasoning: true, thinkingLevelMap: { off: null, minimal: null }, input: ["text"], contextWindow: 1_048_576, maxTokens: 16_384 }],
    });
    expect(JSON.parse(mcpJson(18432, GOOGLE_API)).mcpServers.burrow).toEqual({
      url: "http://127.0.0.1:18432/mcp",
      exposure: "deferred",
      description: "Burrow, the team's workspace: its tasks, projects, chat messages, notes, people and files.",
    });
    expect(engineArgv("pi", "gemini-4-carbon", "read", GOOGLE_API).slice(-2)).toEqual(["--thinking", "medium"]);
  });
});

describe("requirement 6: the engine's env is built from an allow-list", () => {
  test("nothing outside the allow-list is inherited; MCP/WS URLs, tokens and the key never are", () => {
    const parent = {
      PATH: "/usr/bin",
      HOME: "/home/a",
      LANG: "C.UTF-8",
      BURROW_MCP_URL: "http://wrong.invalid",
      SUITE_MCP_URL: "http://wrong.invalid",
      BURROW_WS_URL: "ws://wrong.invalid",
      BURROW_RUNTIME_TOKEN: "tok-should-not-pass",
      [KEY_ENV]: "key-should-not-pass",
      AWS_SECRET_ACCESS_KEY: "nope",
      RANDOM_THING: "nope",
    };
    const env = engineEnv(parent, { model: "m1", modelPort: 18431 });
    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "OPENAI_COMPATIBLE_BASE_URL", "OPENAI_COMPATIBLE_MODEL", "PATH", "PI_OFFLINE"]);
    expect(env.OPENAI_COMPATIBLE_BASE_URL).toBe("http://127.0.0.1:18431");
    expect(JSON.stringify(env)).not.toContain("wrong.invalid");
    for (const n of Object.keys(env)) expect([...ENGINE_ENV_ALLOWED, "PI_OFFLINE", "OPENAI_COMPATIBLE_BASE_URL", "OPENAI_COMPATIBLE_MODEL"]).toContain(n);
  });
});

describe("requirement 7: the engine's argv, env and config hold no secret", () => {
  test("the generated argv and config files name only loopback and a placeholder", () => {
    const argv = engineArgv("pi", "m1", DEFAULT_TOOLS);
    expect(argv).toEqual(["pi", "--mode", "rpc", "--no-session", "--agent-dir", AGENT_DIR, "--provider", "openai_compatible", "--model", "m1", "--tools", DEFAULT_TOOLS]);
    const models = JSON.parse(modelsJson("m1", 18431));
    expect(models.providers.openai_compatible.baseUrl).toBe("http://127.0.0.1:18431");
    const mcp = JSON.parse(mcpJson(18432));
    expect(mcp).toEqual({ mcpServers: { burrow: { url: "http://127.0.0.1:18432/mcp", exposure: "direct" } } });
  });

  test("a secret planted in the argv, the env or a config file stops the launch", () => {
    const s = canary("secret");
    const ok = { argv: ["pi"], env: { PATH: "/bin" }, cwd: "/" };
    expect(() => assertEngineHoldsNoSecret(ok, ["{}"], [s])).not.toThrow();
    expect(() => assertEngineHoldsNoSecret({ ...ok, argv: ["pi", `--key=${s}`] }, [], [s])).toThrow();
    expect(() => assertEngineHoldsNoSecret({ ...ok, env: { X: s } }, [], [s])).toThrow("env X carries a secret");
    expect(() => assertEngineHoldsNoSecret(ok, [`{"apiKey":"${s}"}`], [s])).toThrow("config file");
  });
});

/* ------------------------------------------------------------------------- */
/* The real thing: bridge + engine-exec shim + fake pi                         */
/* ------------------------------------------------------------------------- */

async function freePort(): Promise<number> {
  return await new Promise((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => r(typeof a === "object" && a !== null ? a.port : 0));
    });
  });
}

/** A runtime socket that joins and acks every push, and lets the test send attentions. */
class FakeSocket implements SocketLike {
  static last: FakeSocket | null = null;
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  readonly frames: unknown[][] = [];
  topic = "";
  constructor(readonly url: string) {
    FakeSocket.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({});
    }, 0);
  }
  send(data: string | Uint8Array): void {
    const f = JSON.parse(String(data)) as unknown[];
    this.frames.push(f);
    const [joinRef, ref, topic, event] = f as [string, string, string, string];
    if (event === "heartbeat") return;
    if (event === "phx_join") this.topic = topic;
    setTimeout(() => this.onmessage?.({ data: JSON.stringify([joinRef, ref, topic, "phx_reply", { status: "ok", response: {} }]) }), 0);
  }
  close(): void {}
  attention(content: string): void {
    this.onmessage?.({ data: JSON.stringify([null, null, this.topic, "attention", { signal: { space_id: SPACE, message_id: `m-${content}` }, message: { content, author: "ryan" } }]) });
  }
  pushes(event: string): Record<string, unknown>[] {
    return this.frames.filter((f) => f[3] === event).map((f) => f[4] as Record<string, unknown>);
  }
}

interface Rig {
  root: string;
  home: string;
  env: Record<string, string>;
  token: string;
  key: string;
  err: string[];
  seen: { url: string; headers: Record<string, string>; body: string }[];
  modelDown: boolean;
  /** Answers the MCP instead of the default when it returns something. */
  mcp: (msg: { id: number; method: string; params?: unknown }) => Response | null | Promise<Response | null>;
  sockets: FakeSocket[];
  spawns: number;
  deps: PiDeps;
  bridge: () => PiBridge | null;
  proc: () => EngineProcess | null;
  engineSeen(): { argv: string[]; env: Record<string, string>; models: string; mcp: string }[];
}

async function rig(script: Record<string, unknown>): Promise<Rig> {
  const home = mkdtempSync(join(TMP, "h-"));
  const root = join(home, "agent");
  mkdirSync(root, { recursive: true });
  const token = canary("runtime-token");
  const key = canary("endpoint-key");
  const xdg = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  writeAgentConnection(xdg, root, { suiteUrl: SUITE_URL, runtimeId: "burrow-oc", headerNames: [] }, { token, headers: {} });
  process.env.XDG_CONFIG_HOME = xdg.XDG_CONFIG_HOME;
  writeFileSync(join(root, "fake-pi.json"), JSON.stringify(script));
  const env: Record<string, string> = {
    ...xdg,
    PATH: `${BUN_DIR}:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    // Requirement 6's trap: an inherited URL that must NOT be used.
    BURROW_MCP_URL: "http://wrong.invalid/mcp",
    SUITE_MCP_URL: "http://wrong.invalid/mcp",
    BURROW_WS_URL: "ws://wrong.invalid/runtime/ws",
    [KEY_ENV]: key,
    UNRELATED_SECRET: "unrelated-parent-value",
  };
  const r: Partial<Rig> & { seen: Rig["seen"]; err: string[]; modelDown: boolean; mcp: Rig["mcp"]; sockets: FakeSocket[]; spawns: number } = {
    root, home, env, token, key, err: [], seen: [], modelDown: false, mcp: () => null, sockets: [], spawns: 0,
  };
  const upstream: FetchLike = async (url, init) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const body = init.body ? (typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as ArrayBuffer)) : "";
    r.seen.push({ url, headers, body });
    if (url.startsWith("http://models.test/")) {
      if (r.modelDown) throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
      return Response.json({ choices: [{ message: { content: "<think>inline-hidden</think>ANSWER", reasoning_content: "REASONING-FIELD" } }] });
    }
    if (url === `${SUITE_URL}/mcp`) {
      const msg = JSON.parse(body) as { id: number; method: string; params?: unknown };
      const special = await r.mcp(msg);
      if (special !== null) return special;
      if (msg.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "burrow_reply" }, { name: "tasks_list" }, { name: "send_media" }] } });
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "3-tasks" }] } });
    }
    throw new Error(`unexpected upstream ${url}`);
  };
  let bridge: PiBridge | null = null;
  let proc: EngineProcess | null = null;
  const live = livePiDeps();
  const [mp, cp] = [await freePort(), await freePort()];
  const deps: PiDeps = {
    ...live,
    env,
    cwd: () => root,
    which: () => FAKE_PI,
    stderr: { write: (t) => void r.err.push(t) },
    spawn: (s) => (r.spawns++, (proc = live.spawn(s))),
    socket: (url) => {
      const s = new FakeSocket(url);
      r.sockets.push(s);
      return s;
    },
    fetch: upstream,
    onBridge: (b) => (bridge = b),
  };
  return Object.assign(r, {
    deps,
    bridge: () => bridge,
    proc: () => proc,
    engineSeen: () =>
      existsSync(join(root, "fake-pi-seen.jsonl"))
        ? readFileSync(join(root, "fake-pi-seen.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l))
        : [],
    ports: [mp, cp],
  }) as Rig & { ports: number[] };
}

async function until(cond: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(25);
  }
}

function args(r: Rig & { ports: number[] }): string[] {
  const sockDir = mkdtempSync(join(tmpdir(), "bps-"));
  return ["--no-session", "--base-url", "http://models.test/v1", "--model", "stub-model", "--socket-dir", sockDir, "--model-port", String(r.ports[0]), "--mcp-port", String(r.ports[1])];
}

describe("requirement 5: the config is checked before boot and its output redacted", () => {
  test("an invalid config with a planted canary key: no boot, status config_invalid, the canary in no output", async () => {
    const plantedKey = canary("planted-config-key");
    const r = (await rig({
      listModels: {
        exitCode: 1,
        stdout: `error loading models.json\n{"apiKey":"${plantedKey}"}\napiKey: ${plantedKey}\n`,
        stderr: `Authorization: Bearer ${plantedKey}\nfetch https://u:${plantedKey}@models.test/v1\nsk-${plantedKey.slice(-24)}\n`,
      },
    })) as Rig & { ports: number[] };
    // The planted value is ALSO configured as the endpoint key, so the literal rule and the shape rules both apply.
    r.env[KEY_ENV] = plantedKey;
    const code = await runPi(args(r), r.deps);
    expect(code).toBe(CONFIG_INVALID_EXIT);
    expect(r.proc()).toBeNull();
    const status = JSON.parse(readFileSync(statusPath(r.root), "utf8"));
    expect(status).toMatchObject({ harness: "openai_compatible", state: "config_invalid" });
    const log = r.err.join("");
    expect(log).toContain("config check failed");
    expect(log).toContain("[REDACTED]");
    for (const secret of [plantedKey, r.token, plantedKey.slice(-24)]) {
      expect(scanText("log", log, secret)).toEqual([]);
      expect(scanText("status", JSON.stringify(status), secret)).toEqual([]);
    }
    // Nothing the bridge wrote under the root carries it (the test's own planted script excepted).
    expect(scanTree(join(r.root, ".burrow-pi"), plantedKey)).toEqual([]);
  });
});

describe("a real run: bridge, shim and a scripted engine", () => {
  test("requirements 6 and 7: one turn answered; the engine saw neither secret nor the inherited URL; the MCP went to the config's URL", async () => {
    const leaked = `sk-${canary("leak").slice(-30)}`;
    const r = (await rig({ turn: "model", stderrOnTurn: `debug: header Authorization: Bearer ${leaked} apiKey: ${leaked}` })) as Rig & { ports: number[] };
    const running = runPi(args(r), r.deps);
    await until(() => FakeSocket.last !== null && FakeSocket.last.topic !== "" && r.bridge() !== null);
    const sock = FakeSocket.last!;
    // The socket URL is the config's, never BURROW_WS_URL.
    expect(sock.url.startsWith("wss://suite.example/runtime/ws/websocket")).toBe(true);
    const join0 = sock.frames.find((f) => f[3] === "phx_join")![4] as { client_info: { features: string[] } };
    expect(join0.client_info.features).not.toContain("meeting_voice");

    sock.attention("hello");
    await until(() => sock.pushes("reply").length === 1);
    // Requirement 2 through the whole stack: neither reasoning shape posts.
    expect(sock.pushes("reply")).toEqual([{ space_id: SPACE, content: "ANSWER" }]);
    // The bridge pushes usage_event after the reply resolves, so wait for it rather than racing it.
    await until(() => sock.pushes("usage_event").length === 1);
    expect(sock.pushes("usage_event")[0]).toMatchObject({ metadata: { harness: "openai_compatible" } });

    // The model request carried the key; the engine had sent its own placeholder.
    const modelReq = r.seen.find((s) => s.url === "http://models.test/v1/chat/completions")!;
    expect(modelReq.headers.authorization).toBe(`Bearer ${r.key}`);

    // Switch the script to an MCP turn: tools/list, burrow_reply, tasks_list.
    writeFileSync(join(r.root, "fake-pi.json"), JSON.stringify({ turn: "mcp" }));
    sock.attention("use tools");
    await until(() => sock.pushes("reply").length === 2);
    expect(sock.pushes("reply")[1]!.content).toBe("tools=tasks_list reply=refused tasks=3-tasks");
    const mcpReqs = r.seen.filter((s) => s.url.includes("/mcp"));
    // The listing at the engine's start, then the turn's own listing and one call.
    expect(mcpReqs.map((s) => s.url)).toEqual([`${SUITE_URL}/mcp`, `${SUITE_URL}/mcp`, `${SUITE_URL}/mcp`]);
    expect(mcpReqs.every((s) => s.headers.authorization === `Bearer ${r.token}`)).toBe(true);
    expect(r.seen.some((s) => s.url.includes("wrong.invalid"))).toBe(false);

    // What the engine itself was started with (argv, env, generated config).
    const seen = r.engineSeen();
    expect(seen.length).toBeGreaterThanOrEqual(2); // the config check + the run
    for (const s of seen) {
      const all = JSON.stringify(s);
      for (const secret of [r.token, r.key]) expect(scanText("engine", all, secret)).toEqual([]);
      expect(all).not.toContain("wrong.invalid");
      expect(all).not.toContain("unrelated-parent-value");
      expect(s.env.BURROW_MCP_URL).toBeUndefined();
      expect(s.env.SUITE_MCP_URL).toBeUndefined();
    }
    expect(JSON.parse(seen.at(-1)!.mcp).mcpServers.burrow.url).toBe(`http://127.0.0.1:${r.ports[1]}/mcp`);
    // No wire was named, so the run is the one it always was: the same two files and no third.
    expect(seen.at(-1)!.models).toBe(modelsJson("stub-model", r.ports[0]!));
    expect(seen.at(-1)!.argv).toEqual(engineArgv("pi", "stub-model", DEFAULT_TOOLS).slice(1));
    expect(readdirSync(join(r.root, AGENT_DIR)).sort()).toEqual(["mcp.json", "models.json"]);
    expect(scanText("log", r.err.join(""), r.token)).toEqual([]);
    expect(scanText("log", r.err.join(""), r.key)).toEqual([]);
    // Requirement 5 at run time: the engine's own stderr is redacted before it is logged.
    await until(() => r.err.join("").includes("engine: debug: header"));
    expect(scanText("log", r.err.join(""), leaked)).toEqual([]);
    expect(r.err.join("")).toContain("engine: debug: header Authorization: Bearer [REDACTED]");

    r.proc()!.kill();
    expect(await running).toBe(1);
  }, 30_000);

  test("requirement 8: endpoint down gives one honest reply per turn, no exit, and status endpoint_unreachable", async () => {
    const r = (await rig({ turn: "model" })) as Rig & { ports: number[] };
    r.modelDown = true;
    let ended = false;
    const running = runPi(args(r), r.deps).then((c) => {
      ended = true;
      return c;
    });
    await until(() => FakeSocket.last !== null && FakeSocket.last.topic !== "" && r.bridge() !== null);
    const sock = FakeSocket.last!;
    sock.attention("one");
    await until(() => sock.pushes("reply").length === 1);
    sock.attention("two");
    await until(() => sock.pushes("reply").length === 2);
    await Bun.sleep(200);
    expect(sock.pushes("reply").map((p) => p.content)).toEqual([UNREACHABLE_REPLY, UNREACHABLE_REPLY]);
    expect(JSON.parse(readFileSync(statusPath(r.root), "utf8")).state).toBe("endpoint_unreachable");
    expect(ended).toBe(false);
    // Four model attempts per turn (pi's retries) reached the forwarder; one reply each.
    expect(r.seen.filter((s) => s.url.startsWith("http://models.test/")).length).toBe(8);

    r.modelDown = false;
    sock.attention("three");
    await until(() => sock.pushes("reply").length === 3);
    expect(sock.pushes("reply")[2]!.content).toBe("ANSWER");
    expect(JSON.parse(readFileSync(statusPath(r.root), "utf8")).state).toBe("ok");

    r.proc()!.kill();
    expect(await running).toBe(1);
  }, 30_000);
});

describe("rule 6: no turn before the engine has its Burrow tools", () => {
  type R = Rig & { ports: number[] };
  const GRACE = 2_500;
  const start = async (): Promise<{ r: R; toolsState: () => string | null }> => {
    const r = (await rig({ turn: "model" })) as R;
    r.deps.toolsGraceMs = GRACE;
    // The real clock, twenty times as fast.
    r.deps.clock = { now: () => performance.now() * 20, sleep: (ms) => Bun.sleep(ms / 20), random: Math.random };
    const file = toolsStatePath(r.env);
    return { r, toolsState: () => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { state: string }).state : null) };
  };
  const isProbe = (msg: { params?: unknown }) => JSON.stringify(msg.params ?? {}).includes("burrow/probe");
  const down = () => new Response("no", { status: 503 });
  const joined = (r: R) => r.sockets.length === 1 && r.sockets[0]!.topic !== "";
  const end = async (r: R, running: Promise<number>) => {
    r.proc()!.kill();
    expect(await running).toBe(1);
  };

  test("the channel joins only after the engine listed its tools", async () => {
    const t = await start();
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    let asked = 0;
    t.r.mcp = async (msg) => {
      if (msg.method === "tools/list") {
        asked++;
        await held;
      }
      return null;
    };
    t.r.deps.toolsGraceMs = 20_000;
    const running = runPi(args(t.r), t.r.deps);
    await until(() => asked === 1);
    await Bun.sleep(300);
    expect(t.r.sockets).toHaveLength(0);
    release();
    await until(() => joined(t.r));
    expect(t.r.spawns).toBe(1);
    expect(t.toolsState()).toBeNull();
    await end(t.r, running);
  }, 30_000);

  test("core gone between check and connect: one respawn, then tools", async () => {
    const t = await start();
    let up = false;
    t.r.mcp = () => (up ? null : down());
    const running = runPi(args(t.r), t.r.deps);
    await until(() => t.toolsState() === "waiting" && t.r.err.join("").includes("waiting for Burrow (unreadable)"));
    await Bun.sleep(500);
    expect(t.r.spawns).toBe(1);
    expect(t.r.sockets).toHaveLength(0);
    up = true;
    await until(() => joined(t.r));
    expect(t.r.spawns).toBe(2);
    await until(() => t.toolsState() === null);
    t.r.sockets[0]!.attention("hello");
    await until(() => t.r.sockets[0]!.pushes("reply").length === 1);
    expect(t.r.sockets[0]!.pushes("reply")[0]!.content).toBe("ANSWER");
    expect(scanText("log", t.r.err.join(""), t.r.token)).toEqual([]);
    await end(t.r, running);
  }, 30_000);

  test("a second engine without tools still answers", async () => {
    const t = await start();
    // Burrow answers whoever asks whether it is there, and never the engine.
    t.r.mcp = (msg) => (isProbe(msg) ? null : down());
    const running = runPi(args(t.r), t.r.deps);
    await until(() => joined(t.r));
    expect(t.toolsState()).toBe("missing");
    t.r.sockets[0]!.attention("hello");
    await until(() => t.r.sockets[0]!.pushes("reply").length === 1);
    expect(t.r.sockets[0]!.pushes("reply")[0]!.content).toBe("ANSWER");
    await Bun.sleep(GRACE + 500);
    expect(t.r.spawns).toBe(2);
    expect(t.r.sockets).toHaveLength(1);
    await end(t.r, running);
  }, 30_000);

  test("a normal engine is not respawned when core goes away later", async () => {
    const t = await start();
    const running = runPi(args(t.r), t.r.deps);
    await until(() => joined(t.r));
    t.r.mcp = down;
    await Bun.sleep(GRACE + 500);
    t.r.sockets[0]!.attention("hello");
    await until(() => t.r.sockets[0]!.pushes("reply").length === 1);
    expect(t.r.spawns).toBe(1);
    expect(t.toolsState()).toBeNull();
    await end(t.r, running);
  }, 30_000);

  test("a token refused in between ends the bridge and says why", async () => {
    const t = await start();
    t.r.mcp = () => Response.json({ code: -32000, message: "unauthorized" }, { status: 401 });
    expect(await runPi(args(t.r), t.r.deps)).toBe(1);
    expect(t.r.spawns).toBe(1);
    expect(t.r.sockets).toHaveLength(0);
    expect(t.toolsState()).toBe("refused");
  }, 30_000);

  test("an engine that ends before it lists its tools ends the bridge, as before", async () => {
    const t = await start();
    t.r.mcp = down;
    t.r.deps.toolsGraceMs = 20_000;
    const running = runPi(args(t.r), t.r.deps);
    await until(() => t.r.seen.length > 0);
    await end(t.r, running);
    expect(t.r.spawns).toBe(1);
    expect(t.toolsState()).toBeNull();
  }, 30_000);
});
