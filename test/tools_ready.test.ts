/** The readiness wait (src/tools_ready.ts) and its verb, `burrow tools-ready`. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeAgentConnection } from "../src/agent_connections.ts";
import { TOOLS_LIST_BODY } from "../src/commands/doctor.ts";
import { runToolsReady } from "../src/commands/tools_ready.ts";
import { baselinePath } from "../src/host/live.ts";
import { snapshotTools } from "../src/host/tools.ts";
import { clearToolsState, LISTED_AT_META, probeTools, retryDelay, toolsStatePath, waitForTools, writeToolsState, type FetchLike, type ToolsAnswer } from "../src/tools_ready.ts";
import { canary, scanText } from "./leak-scan.ts";

const HOUR = 3_600_000;
const URL_ = "https://suite.example/mcp";
const ready: ToolsAnswer = { state: "ready", tools: 3 };
const refused: ToolsAnswer = { state: "refused" };
const away: ToolsAnswer = { state: "away", why: "unreachable" };

const unauthorized = () => Response.json({ code: -32000, message: "unauthorized" }, { status: 401 });
const list = (result: Record<string, unknown> = {}) => Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "tasks_list" }], ...result } });

let tmp = "";
beforeAll(() => void (tmp = mkdtempSync(join(tmpdir(), "btr-"))));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** A clock that only moves when somebody sleeps. */
function fakeClock(random: () => number = () => 0.5) {
  let t = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => t,
    random,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
      // A wait that should have ended fails its test instead of spinning for ever.
      if (t > 48 * HOUR) throw new Error("still waiting after two days");
    },
  };
}

/** Wait on a clock, answered by what `answer` says at that time. */
async function wait(answer: (now: number, n: number) => ToolsAnswer, random?: () => number) {
  const clock = fakeClock(random);
  const lines: string[] = [];
  let n = 0;
  const result = await waitForTools({ ...clock, log: (l) => void lines.push(l), probe: async () => answer(clock.now(), n++) });
  return { result, lines, at: clock.now(), sleeps: clock.sleeps, tries: n };
}

/** A connected agent folder with canary credentials, and the verb run in it. */
function folder(fetch: FetchLike) {
  const home = mkdtempSync(join(tmp, "h-"));
  const root = join(home, "agent");
  mkdirSync(root);
  const token = canary("runtime-token");
  const header = canary("extra-header");
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), BURROW_MCP_URL: "http://wrong.invalid/mcp" };
  writeAgentConnection(env, root, { suiteUrl: "https://suite.example", runtimeId: "burrow-t", headerNames: ["X-Front"] }, { token, headers: { "X-Front": header } });
  const out: string[] = [];
  const err: string[] = [];
  const run = (...args: string[]) => runToolsReady(args, { env, cwd: root, out: (l) => void out.push(l), err: (l) => void err.push(l), clock: fakeClock(), fetch });
  return { env, root, token, header, out, err, run };
}

describe("the wait", () => {
  test("no answer waits, however long", async () => {
    const whys = ["unreachable", "gateway-challenge", "unreadable"] as const;
    const w = await wait((now, n) => (now < 24 * HOUR ? { state: "away", why: whys[n % 3]! } : ready));
    expect(w.result).toEqual(ready);
    expect(w.at).toBeGreaterThanOrEqual(24 * HOUR);
    // 2 minutes, then every 10; the first line and the last around them.
    expect(w.lines[0]).toBe("waiting for Burrow (unreachable)");
    expect(w.lines[1]).toStartWith("still waiting for Burrow after 2 min (");
    expect(w.lines[2]).toStartWith("still waiting for Burrow after 12 min (");
    expect(w.lines.at(-1)).toBe("Burrow answered after 24 h 0 min");
    expect(w.lines.length).toBe(2 + 1 + 143);
  });

  test("three refusals over 30 s end the wait", async () => {
    const w = await wait(() => refused);
    expect(w.result).toEqual({ state: "refused" });
    expect(w.at).toBeGreaterThanOrEqual(30_000);
    expect(w.at).toBeLessThan(40_000);
    // The same through the real probe: an install that is up and refuses this token.
    const f = folder(async (_u, init) => (String(init.body).includes("tools/list") ? unauthorized() : Response.json({ status: "ok" })));
    expect(await f.run("--wait")).toBe(3);
    expect(f.out).toEqual(['{"state":"refused"}']);
  });

  test("refusals that are not in a row do not end the wait", async () => {
    const w = await wait((now, n) => (now > HOUR ? ready : n % 4 === 3 ? away : refused));
    expect(w.result).toEqual(ready);
  });

  test("two 401s then ready is ready", async () => {
    let n = 0;
    const f = folder(async () => (++n <= 2 ? unauthorized() : list()));
    expect(await f.run("--wait")).toBe(0);
    expect(n).toBe(3);
    expect(f.out).toEqual(['{"state":"ready","tools":1}']);
  });

  test("many waiters do not try in step", async () => {
    const waiters = await Promise.all(Array.from({ length: 10 }, () => wait((now) => (now < 10 * 60_000 ? away : ready), Math.random)));
    // From the same moment: after a minute no two of them ask at the same tenth of a second more than by chance.
    const times = waiters.map((w) => {
      let t = 0;
      return w.sleeps.map((s) => Math.round((t += s) / 100)).filter((x) => x > 600);
    });
    const shared = times[0]!.filter((x) => times[1]!.includes(x)).length;
    expect(shared).toBeLessThan(times[0]!.length / 4);
    // Ten together: about two and a half tries per second, never one long gap.
    const tries = times.flat().length / (600 - 60);
    expect(tries).toBeGreaterThan(1.5);
    expect(tries).toBeLessThan(3.5);
    // 1 s growing to 5 s, each times 0.5 to 1.5.
    expect([0, 1, 2, 3, 4, 50].map((i) => retryDelay(i, 0.5))).toEqual([1000, 1500, 2250, 3375, 5000, 5000]);
    expect([retryDelay(0, 0), retryDelay(50, 1)]).toEqual([500, 7500]);
  });

  test("a bounded wait gives up on time", async () => {
    const clock = fakeClock();
    expect(await waitForTools({ ...clock, log: () => {}, probe: async () => away }, 120_000)).toEqual({ state: "timeout" });
    expect(clock.now()).toBe(120_000);
  });
});

describe("one question", () => {
  const ask = (res: () => Response) => probeTools({ url: URL_, headers: {} }, async () => res());

  test("an empty tool list is an answer", async () => {
    expect(await ask(() => list({ tools: [] }))).toEqual({ state: "ready", tools: 0 });
    const f = folder(async () => list({ tools: [] }));
    expect(await f.run("--wait")).toBe(0);
    expect(f.out).toEqual(['{"state":"ready","tools":0}']);
  });

  test("only a tool list is an answer", async () => {
    const html = () => new Response("<html>sign in</html>", { headers: { "content-type": "text/html" } });
    const moved = () => new Response(null, { status: 302, headers: { location: "https://login.example/" } });
    const cases: [() => Response, string][] = [
      [html, "gateway-challenge"],
      [moved, "unreadable"],
      [() => new Response("Bad Gateway", { status: 502 }), "unreadable"],
      [() => Response.json({ status: "ok" }), "unreadable"],
      [() => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "x" } }), "unreadable"],
      [() => new Response("denied", { status: 403 }), "unreadable"],
    ];
    for (const [res, why] of cases) expect(await ask(res)).toEqual({ state: "away", why: why as never });
    expect(await ask(unauthorized)).toEqual({ state: "refused" });
    expect(await ask(() => new Response(`event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{},{}]}}\n\n`, { headers: { "content-type": "text/event-stream" } }))).toEqual({ state: "ready", tools: 2 });
  });

  test("a server that takes the request and never answers is given up on", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
    try {
      expect(await probeTools({ url: `http://127.0.0.1:${silent.port}/mcp`, headers: {} }, undefined, 200)).toEqual({ state: "away", why: "unreachable" });
    } finally {
      void silent.stop(true);
    }
  });

  test("the question is marked as a probe, and an older install that ignores the mark answers it as is", async () => {
    // An install from before the mark: it looks at the method and nothing else.
    const bodies: unknown[] = [];
    const older = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const m = (await req.json()) as { jsonrpc: string; id?: number; method: string };
        bodies.push(m);
        return m.jsonrpc === "2.0" && m.id !== undefined && m.method === "tools/list" ? list() : new Response(null, { status: 400 });
      },
    });
    try {
      expect(await probeTools({ url: `http://127.0.0.1:${older.port}/mcp`, headers: { "content-type": "application/json" } })).toEqual({ state: "ready", tools: 1 });
      expect(bodies).toEqual([JSON.parse(TOOLS_LIST_BODY)]);
      expect(bodies).toEqual([{ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "burrow/probe": true } } }]);
    } finally {
      void older.stop(true);
    }
  });

  test("the config editor's tool listing is marked too: it uses the agent's token and is no engine", async () => {
    const root = mkdtempSync(join(tmp, "s-"));
    const asked: { method: string; params?: { _meta?: unknown } }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const m = (await req.json()) as (typeof asked)[number] & { id?: number };
        asked.push(m);
        return m.id === undefined ? new Response(null, { status: 202 }) : list();
      },
    });
    try {
      await Bun.write(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { burrow: { type: "http", url: `http://127.0.0.1:${server.port}/mcp` } } }));
      await Bun.write(join(root, ".claude/settings.json"), JSON.stringify({ enableAllProjectMcpServers: true }));
      const snap = await snapshotTools("claude_code", root, { env: { HOME: root } });
      expect(snap.tools).toContain("burrow/tasks_list");
      expect(asked.find((m) => m.method === "tools/list")?.params?._meta).toEqual({ "burrow/probe": true });
    } finally {
      void server.stop(true);
    }
  });
});

describe("listed_at", () => {
  const line = async (result: Record<string, unknown>) => {
    const f = folder(async () => list(result));
    expect(await f.run()).toBe(0);
    return JSON.parse(f.out[0]!) as Record<string, unknown>;
  };

  test("an install too old to say: the field is not there", async () => {
    expect(await line({})).toEqual({ state: "ready", tools: 1 });
    expect(await line({ _meta: { other: 1 } })).toEqual({ state: "ready", tools: 1 });
  });

  test("never listed: null", async () => {
    expect(await line({ _meta: { [LISTED_AT_META]: null } })).toEqual({ state: "ready", tools: 1, listed_at: null });
  });

  test("listed: the install's value, untouched", async () => {
    expect(await line({ _meta: { [LISTED_AT_META]: "2026-01-02T03:04:05.678901Z" } })).toEqual({ state: "ready", tools: 1, listed_at: "2026-01-02T03:04:05.678901Z" });
  });
});

describe("burrow tools-ready", () => {
  test("without --wait: one question, one line, and an exit code for each state", async () => {
    let n = 0;
    const cases: [() => Response, string, number][] = [
      [() => list(), '{"state":"ready","tools":1}', 0],
      [unauthorized, '{"state":"refused"}', 3],
      [() => new Response("no", { status: 503 }), '{"state":"unreachable"}', 4],
    ];
    for (const [res, line, code] of cases) {
      const f = folder(async () => (n++, res()));
      n = 0;
      expect(await f.run()).toBe(code);
      expect(n).toBe(1);
      expect(f.out).toEqual([line]);
      expect(f.err).toEqual([]);
    }
  });

  test("the folder's own address, token and headers, never an inherited address", async () => {
    let seen: { url: string; headers: Headers } | null = null;
    const f = folder(async (url, init) => {
      seen = { url, headers: new Headers(init.headers) };
      return list();
    });
    expect(await f.run()).toBe(0);
    expect(seen!.url).toBe(URL_);
    expect(seen!.headers.get("authorization")).toBe(`Bearer ${f.token}`);
    expect(seen!.headers.get("x-front")).toBe(f.header);
  });

  test("usage is exit 2 and a folder with no connection exit 1, with nothing on stdout", async () => {
    const f = folder(async () => list());
    expect(await f.run("--what")).toBe(2);
    const none = mkdtempSync(join(tmp, "n-"));
    expect(await runToolsReady([], { env: { HOME: none }, cwd: none, out: (l) => void f.out.push(l), err: (l) => void f.err.push(l) })).toBe(1);
    expect(f.out).toEqual([]);
    expect(f.err).toHaveLength(2);
  });

  test("the token is in no line, argument or error", async () => {
    // An install and a network that repeat every credential they were sent.
    let n = 0;
    const f: ReturnType<typeof folder> = folder(async (url, init) => {
      const all = JSON.stringify([url, [...new Headers(init.headers)]]);
      n++;
      if (n === 1) throw new Error(`could not send ${all}`);
      if (n === 2) return new Response(all, { status: 500 });
      if (n === 3) return new Response(`<html>${all}</html>`, { headers: { "content-type": "text/html" } });
      if (n < 100) return Response.json({ code: -32000, message: all }, { status: 401 });
      return list();
    });
    expect(await f.run("--wait")).toBe(3);
    await f.run(f.token.slice(0, 0) + "--bad");
    const said = [...f.out, ...f.err].join("\n");
    expect(said).toContain("waiting for Burrow (unreachable)");
    for (const secret of [f.token, f.header]) {
      expect(scanText("lines", said, secret)).toEqual([]);
      // Positive control: the same scan finds a planted one.
      expect(scanText("lines", `${said}\n${secret}`, secret)).not.toEqual([]);
    }
  });

  test("the real command: stopped during the wait it ends at once, and its arguments and output hold no credential", async () => {
    const f = folder(async () => list());
    // Nothing listens on the saved address; the name does not resolve either.
    const argv = [process.execPath, resolve(import.meta.dir, "../src/cli.ts"), "tools-ready", "--wait"];
    const p = Bun.spawn(argv, { cwd: f.root, env: { ...f.env, PATH: process.env.PATH ?? "" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const reader = p.stderr.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toStartWith("burrow tools-ready: waiting for Burrow (");
    const cmdline = existsSync(`/proc/${p.pid}/cmdline`) ? readFileSync(`/proc/${p.pid}/cmdline`, "utf8") : argv.join("\0");
    const t0 = performance.now();
    p.kill("SIGTERM");
    await p.exited;
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(await new Response(p.stdout).text()).toBe("");
    expect(cmdline).toContain("tools-ready");
    for (const secret of [f.token, f.header]) expect(scanText("process", `${cmdline}\n${first}`, secret)).toEqual([]);
  }, 20_000);
});

describe("the state file", () => {
  test("is not the tool snapshot `burrow watch` keeps for the same session", () => {
    const env = { HOME: "/home/x" };
    expect(toolsStatePath(env)).not.toBe(baselinePath(env, "suite-agent"));
    expect(dirname(toolsStatePath(env))).toBe(dirname(baselinePath(env, "suite-agent")));
  });

  test("0600, says since when, keeps that while the state stays, and is gone when all is well", () => {
    const env = { HOME: mkdtempSync(join(tmp, "f-")) };
    const path = toolsStatePath(env);
    expect(path).toBe(join(env.HOME, ".local/state/burrow/sessions/suite-agent.burrow-tools.json"));
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
    const read = () => JSON.parse(readFileSync(path, "utf8")) as unknown;
    writeToolsState(env, "waiting", at(1));
    expect(read()).toEqual({ state: "waiting", since: at(1).toISOString() });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    writeToolsState(env, "waiting", at(2));
    expect(read()).toEqual({ state: "waiting", since: at(1).toISOString() });
    writeToolsState(env, "missing", at(3));
    expect(read()).toEqual({ state: "missing", since: at(3).toISOString() });
    clearToolsState(env);
    clearToolsState(env);
    expect(existsSync(path)).toBe(false);
  });
});
