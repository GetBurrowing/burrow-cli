/**
 * `burrow channel-run -- <argv>` end to end, against a fake channel server
 * (test/fixtures/fake_channel_server.ts) and a stub credential endpoint on
 * 127.0.0.1, plus the wiring that puts it in the channel entry (task 01a23862
 * stage 1).
 *
 * Every run is the real CLI as a subprocess, in a throwaway HOME with its own
 * TMUX_TMPDIR and no TMUX. State files are read at the path the contract
 * names, computed here by hand.
 *
 * The token is a random SENTINEL, never a real one; the NO-TOKEN guard looks
 * for it in every file under the throwaway HOME and in all of channel-run's
 * output.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { decide } from "../src/commands/claude.ts";
import { channelAddArgs, channelWsUrl } from "../src/commands/init.ts";
import { channelState } from "../src/claude_wiring.ts";
import { createStore } from "../src/secrets.ts";
import { cleanupCleanEnvs, createCleanEnv, type CleanEnv } from "./clean-env/fixture.ts";
import { canary, scanText, scanTree } from "./leak-scan.ts";

afterEach(() => cleanupCleanEnvs());

const CLI = resolve(import.meta.dir, "..", "src", "cli.ts");
const FAKE = resolve(import.meta.dir, "fixtures", "fake_channel_server.ts");
const P = "[suite-client 2026-12-02T20:00:00.000Z] ";
const RUNTIME = "rt-chan-0001";
const SESSION = "burrow-chan-agent";

/** Lines copied from burrow-channel-claude-code src/suite-client.ts (blob b926917e at the pinned ref). */
const L = {
  connecting: (n: number) => `${P}connecting to ws://127.0.0.1/runtime/ws (attempt ${n})`,
  open: `${P}socket open`,
  joined: `${P}joined runtime:${RUNTIME}`,
  error: `${P}socket error: [object Event]`,
  closed: `${P}socket closed (code=1006 reason=n/a)`,
  joinFailed: `${P}failed to join runtime:${RUNTIME}: {"reason":"unauthorized"} — scheduling reconnect`,
  reconnect: `${P}reconnect scheduled in 1000ms (attempt 2)`,
};

/** Connect fails twice with no socket open: what a refused token looks like from the client. */
const TWO_FAILURES = [L.connecting(1), L.error, L.closed, L.reconnect, L.connecting(2), L.error, L.closed];

function machine(): CleanEnv {
  const fx = createCleanEnv({ label: "channel-run" });
  fx.env.TMUX_TMPDIR = resolve(fx.root, "tmux");
  mkdirSync(fx.env.TMUX_TMPDIR, { recursive: true });
  return fx;
}

const sessions = (fx: CleanEnv) => resolve(fx.home, ".local", "state", "burrow", "sessions");
const channelFile = (fx: CleanEnv, key: string) => resolve(sessions(fx), `${key}.channel.json`);
const readState = (fx: CleanEnv, key: string) => JSON.parse(readFileSync(channelFile(fx, key), "utf8")) as Record<string, unknown>;

/** A stub tools endpoint answering every probe with `status`/`body`. Counts requests and bearer matches. */
function stubEndpoint(token: string, status = 401) {
  const seen = { requests: 0, bearerMatched: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      seen.requests++;
      if (req.headers.get("authorization") === `Bearer ${token}`) seen.bearerMatched++;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "unauthorized" } }), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { seen, url: `ws://127.0.0.1:${server.port}/runtime/ws`, stop: () => server.stop(true) };
}

/** A port nothing listens on: bound, then released. */
function closedPortUrl(): string {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port;
  s.stop(true);
  return `ws://127.0.0.1:${port}/runtime/ws`;
}

interface RunResult {
  code: number;
  stdout: Uint8Array;
  stderr: string;
  pid: number;
}

async function channelRun(
  fx: CleanEnv,
  opts: { lines: string[]; url: string; token: string; session?: string | null; stdin?: Uint8Array; exit?: number; hold?: boolean },
): Promise<{ proc: ReturnType<typeof Bun.spawn>; done: Promise<RunResult> }> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(fx.env)) if (v !== undefined) env[k] = v;
  Object.assign(env, {
    BURROW_URL: opts.url,
    BURROW_RUNTIME_ID: RUNTIME,
    BURROW_TOKEN: opts.token,
    FAKE_CHANNEL_LINES: JSON.stringify(opts.lines),
    FAKE_CHANNEL_EXIT: String(opts.exit ?? 0),
    ...(opts.hold === true ? { FAKE_CHANNEL_HOLD: "1" } : {}),
  });
  if (opts.session !== null) env.BURROW_SESSION = opts.session ?? SESSION;
  const proc = Bun.spawn([process.execPath, CLI, "channel-run", "--", process.execPath, FAKE], {
    cwd: fx.root,
    env,
    stdin: opts.stdin ?? new Uint8Array(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const done = (async () => {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream).arrayBuffer(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    return { code, stdout: new Uint8Array(stdout), stderr, pid: proc.pid };
  })();
  return { proc, done };
}

const expectedStderr = (lines: string[]) => lines.filter((l) => !l.startsWith("@sleep:")).map((l) => `${l}\n`).join("");

describe("burrow channel-run: transparent", () => {
  test("stdout is byte-identical to the child's, stderr is re-emitted unchanged, and the exit code is the child's", async () => {
    const fx = machine();
    const token = canary("chantok");
    const input = new Uint8Array(70_000);
    for (let i = 0; i < input.length; i++) input[i] = (i * 31 + 7) % 256;
    const lines = [L.connecting(1), L.open, L.joined, "an unrelated line with no newline issues"];
    const { done } = await channelRun(fx, { lines, url: closedPortUrl(), token, stdin: input, exit: 3 });
    const r = await done;
    expect(r.code).toBe(3);
    expect(Buffer.from(r.stdout).equals(Buffer.from(input))).toBe(true);
    expect(r.stderr).toBe(expectedStderr(lines));
  });

  test("without `--` and a command it refuses with exit 2 and writes nothing to stdout", () => {
    const fx = machine();
    const p = Bun.spawnSync([process.execPath, CLI, "channel-run"], { env: fx.env as Record<string, string>, stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(2);
    expect(p.stdout.toString()).toBe("");
    // The verb's own usage line, not the unknown-command refusal.
    expect(p.stderr.toString()).toContain("channel-run: usage: burrow channel-run -- <command>");
    const bare = Bun.spawnSync([process.execPath, CLI, "channel-run", "--"], { env: fx.env as Record<string, string>, stdout: "pipe", stderr: "pipe" });
    expect(bare.exitCode).toBe(2);
    expect(bare.stderr.toString()).toContain("channel-run: usage:");
  });
});

describe("burrow channel-run: the state file", () => {
  test("connect, open, join: `joined`, keyed by BURROW_SESSION, 0600, holding only words, times, a count and the pid", async () => {
    const fx = machine();
    const token = canary("chantok");
    const lines = [L.connecting(1), L.open, L.joined];
    const r = await (await channelRun(fx, { lines, url: closedPortUrl(), token })).done;
    expect(r.code).toBe(0);
    const s = readState(fx, SESSION);
    expect(s.state).toBe("joined");
    expect(s.attempts_since_join).toBe(0);
    expect(typeof s.channel_pid).toBe("number");
    expect(s.channel_pid).not.toBe(r.pid);
    expect(Object.keys(s).sort()).toEqual(["attempts_since_join", "channel_pid", "since", "state", "updated_at", "version"]);
    expect(statSync(channelFile(fx, SESSION)).mode & 0o777).toBe(0o600);
    const text = readFileSync(channelFile(fx, SESSION), "utf8");
    for (const l of lines) expect(text).not.toContain(l.replace(P, ""));
  });

  test("a join failure is recorded as the word, never the server's reason", async () => {
    const fx = machine();
    const r = await (await channelRun(fx, { lines: [L.connecting(1), L.open, L.joinFailed], url: closedPortUrl(), token: canary("t") })).done;
    expect(r.code).toBe(0);
    expect(readState(fx, SESSION).state).toBe("join_failed");
    expect(readFileSync(channelFile(fx, SESSION), "utf8")).not.toContain("unauthorized");
  });

  test("with no BURROW_SESSION the file is runtime-<runtime id>", async () => {
    const fx = machine();
    await (await channelRun(fx, { lines: [L.connecting(1), L.open, L.joined], url: closedPortUrl(), token: canary("t"), session: null })).done;
    expect(readState(fx, `runtime-${RUNTIME}`).state).toBe("joined");
    expect(existsSync(channelFile(fx, SESSION))).toBe(false);
  });

  test("REFUSED: two failed attempts, and the credential probe says rejected", async () => {
    const fx = machine();
    const token = canary("chantok");
    const stub = stubEndpoint(token, 401);
    try {
      const r = await (await channelRun(fx, { lines: TWO_FAILURES, url: stub.url, token })).done;
      expect(r.code).toBe(0);
      expect(stub.seen.requests).toBe(1);
      expect(stub.seen.bearerMatched).toBe(1);
      expect(readState(fx, SESSION).state).toBe("refused");
    } finally {
      stub.stop();
    }
  });

  test("an OUTAGE is not a refusal: the same two failures with the probe unreachable stay `closed`", async () => {
    const fx = machine();
    const r = await (await channelRun(fx, { lines: TWO_FAILURES, url: closedPortUrl(), token: canary("t") })).done;
    expect(r.code).toBe(0);
    expect(readState(fx, SESSION).state).toBe("closed");
  });

  test("one failed attempt never probes; a join after a refusal clears it", async () => {
    const fx = machine();
    const token = canary("chantok");
    const stub = stubEndpoint(token, 401);
    try {
      await (await channelRun(fx, { lines: [L.connecting(1), L.error, L.closed], url: stub.url, token })).done;
      expect(stub.seen.requests).toBe(0);
      expect(readState(fx, SESSION).state).toBe("closed");
      const lines = [...TWO_FAILURES, "@sleep:400", L.connecting(3), L.open, L.joined];
      await (await channelRun(fx, { lines, url: stub.url, token, session: "burrow-chan-two" })).done;
      expect(stub.seen.requests).toBe(1);
      expect(readState(fx, "burrow-chan-two").state).toBe("joined");
    } finally {
      stub.stop();
    }
  });

  test("the probe runs at most once per 5 minutes per runtime, across sessions", async () => {
    const fx = machine();
    const token = canary("chantok");
    const stub = stubEndpoint(token, 401);
    try {
      await (await channelRun(fx, { lines: TWO_FAILURES, url: stub.url, token, session: "burrow-a" })).done;
      await (await channelRun(fx, { lines: [...TWO_FAILURES, ...TWO_FAILURES], url: stub.url, token, session: "burrow-b" })).done;
      expect(stub.seen.requests).toBe(1);
      expect(readState(fx, "burrow-a").state).toBe("refused");
    } finally {
      stub.stop();
    }
  });

  test("SIGTERM reaches the channel server: both exit, 128+15", async () => {
    const fx = machine();
    const { proc, done } = await channelRun(fx, { lines: [L.connecting(1), L.open, L.joined], url: closedPortUrl(), token: canary("t"), hold: true, stdin: new Uint8Array([1]) });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (existsSync(channelFile(fx, SESSION)) && readState(fx, SESSION).state === "joined") break;
      await Bun.sleep(25);
    }
    const child = readState(fx, SESSION).channel_pid as number;
    proc.kill("SIGTERM"); // our own child, by its handle
    const r = await done;
    expect(r.code).toBe(143);
    let alive = true;
    try {
      process.kill(child, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});

describe("NO-TOKEN guard", () => {
  test("the sentinel token is in no file under the throwaway HOME and in none of channel-run's output", async () => {
    const fx = machine();
    const token = canary("chantok");
    const stub = stubEndpoint(token, 401);
    try {
      const runs = [
        await (await channelRun(fx, { lines: TWO_FAILURES, url: stub.url, token, session: "burrow-g1" })).done,
        await (await channelRun(fx, { lines: [L.connecting(1), L.open, L.joined], url: stub.url, token, session: "burrow-g2" })).done,
        await (await channelRun(fx, { lines: [L.connecting(1), L.open, L.joinFailed], url: closedPortUrl(), token, session: null })).done,
      ];
      // Positive control: the probe really carried it, so it was there to leak.
      expect(stub.seen.bearerMatched).toBe(1);
      expect(scanTree(fx.root, token)).toEqual([]);
      for (const [i, r] of runs.entries()) {
        expect(scanText(`run ${i} stdout`, Buffer.from(r.stdout).toString("latin1"), token)).toEqual([]);
        expect(scanText(`run ${i} stderr`, r.stderr, token)).toEqual([]);
      }
      // And the files are there to have been scanned.
      expect(existsSync(channelFile(fx, "burrow-g1"))).toBe(true);
    } finally {
      stub.stop();
    }
  });
});

describe("wiring: the channel entry runs through channel-run", () => {
  const entry = {
    suiteUrl: "https://one.example.invalid",
    runtimeId: RUNTIME,
    tokenLiteral: "${BURROW_TEST_TOKEN}",
    indexPath: "/abs/plugin/src/index.ts",
    selfBinary: "/abs/bin/burrow",
  };

  test("channelAddArgs writes `<burrow> channel-run -- bun <index>`", () => {
    const argv = channelAddArgs(entry);
    expect(argv.slice(argv.indexOf("--"))).toEqual(["--", "/abs/bin/burrow", "channel-run", "--", "bun", "/abs/plugin/src/index.ts"]);
  });

  test("an entry of the old shape (`bun <index>`) is stale, so it is rewired at the next start; the new shape is current", () => {
    const env = {
      BURROW_URL: channelWsUrl(entry.suiteUrl),
      BURROW_RUNTIME_ID: RUNTIME,
      BURROW_TOKEN: entry.tokenLiteral,
    };
    const want = { ...entry, headers: [] };
    const exists = () => true;
    expect(channelState({ type: "stdio", command: "bun", args: [entry.indexPath], env }, want, exists)).toBe("stale");
    expect(
      channelState({ type: "stdio", command: "/abs/bin/burrow", args: ["channel-run", "--", "bun", entry.indexPath], env }, want, exists),
    ).toBe("current");
    // Another burrow executable (installed vs a checkout) is still the right shape: no rewrite churn.
    expect(
      channelState({ type: "stdio", command: "/other/bin/burrow", args: ["channel-run", "--", "bun", entry.indexPath], env }, want, exists),
    ).toBe("current");
  });

  /**
   * 0.26.0 wrote `~/.local/bin/burrow` into the entry on a host whose launcher
   * lives in /usr/local/bin. The shape was right, so the entry read `current`
   * and was never rewritten. A command that does not exist is stale.
   */
  test("channelState: an entry whose command does not exist is stale, whatever its shape", () => {
    const env = { BURROW_URL: channelWsUrl(entry.suiteUrl), BURROW_RUNTIME_ID: RUNTIME, BURROW_TOKEN: entry.tokenLiteral };
    const want = { ...entry, headers: [] };
    const checked: string[] = [];
    const onlyAbs = (p: string) => {
      checked.push(p);
      return p === "/abs/bin/burrow";
    };
    const shape = ["channel-run", "--", "bun", entry.indexPath];
    expect(channelState({ type: "stdio", command: "/home/a/.local/bin/burrow", args: shape, env }, want, onlyAbs)).toBe("stale");
    expect(checked).toEqual(["/home/a/.local/bin/burrow"]);
    expect(channelState({ type: "stdio", command: "/abs/bin/burrow", args: shape, env }, want, onlyAbs)).toBe("current");
  });

  test("channelState: an existing command at a DIFFERENT path than this run would write is current (no flip-flop)", () => {
    const env = { BURROW_URL: channelWsUrl(entry.suiteUrl), BURROW_RUNTIME_ID: RUNTIME, BURROW_TOKEN: entry.tokenLiteral };
    const want = { ...entry, headers: [], selfBinary: "/usr/local/bin/burrow" };
    const shape = ["channel-run", "--", "bun", entry.indexPath];
    // A per-home ~/.local/bin/burrow that exists (the operator's symlink) stays.
    expect(channelState({ type: "stdio", command: "/home/a/.local/bin/burrow", args: shape, env }, want, () => true)).toBe("current");
  });

  test("a new tmux session carries BURROW_SESSION=<its name>, so the channel knows whose file it writes", () => {
    const plan = decide(
      { session: "burrow-ledger-0000", userArgs: [], cwd: "/projects/ledger", state: "none", force: false, env: {}, store: createStore() },
      { env: {}, which: () => "/usr/bin/tmux", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    );
    const create = plan.create ?? [];
    const i = create.indexOf("-e");
    expect(i).toBeGreaterThan(-1);
    expect(create[i + 1]).toBe("BURROW_SESSION=burrow-ledger-0000");
    // Before the pane command, among tmux's own options.
    expect(i).toBeLessThan(create.indexOf("-c"));
  });
});
