/**
 * A CHANGED TOKEN RESTARTS a live session on a detached start (task 01a23862
 * stage 2, part A), and a `-p` call from inside an agent's pane leaves that
 * agent's channel file alone.
 *
 * TICKET TEST: a changed token restarts the session. The sponsor's Start
 * reused a live session in 7 ms and the token saved minutes earlier never
 * reached it; nothing compared the token a session started with.
 *
 * tmux is a fake behind the TmuxDeps seam that keeps its sessions between
 * runs; the folder is connected by `init --token-ref keychain:<item>` against
 * a fake keychain whose item is overwritten between starts (same ref, new
 * value); the fingerprint key and launch records are real files under a
 * throwaway HOME. Tokens are random sentinels.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { agentConfigFor, canonicalDir } from "../src/agent_connections.ts";
import { launchRecordPath, readLaunchRecord, writeLaunchRecord } from "../src/claude_launch.ts";
import { seedOnboarding } from "../src/claude_onboarding.ts";
import { liveTokenCheck, runClaude, type ClaudeDeps, type DetachDocument } from "../src/commands/claude.ts";
import { claudeJsonPath, defaultCheckout } from "../src/commands/init.ts";
import { liveInitRefDeps, runInitRef } from "../src/commands/init_ref.ts";
import { createStore, spawnWithSecrets, type Prompter } from "../src/secrets.ts";
import { fingerprintKey, fingerprintKeyPath, tokenFingerprint, tokenRestartDecision } from "../src/token_fingerprint.ts";
import { resolveTokenRef, type TokenRef } from "../src/token_ref.ts";
import type { RunResult, TmuxDeps } from "../src/tmux.ts";
import { cleanupCleanEnvs, createCleanEnv, stubsFor, type CleanEnv } from "./clean-env/fixture.ts";
import { canary, scanText, scanTree } from "./leak-scan.ts";

afterEach(cleanupCleanEnvs);

const STUB = resolve(import.meta.dir, "fixtures", "stub_claude_local_scope.ts");
const READY = readFileSync(resolve(import.meta.dir, "fixtures", "claude-code-2.1.295-onboarding", "input-box.120.txt"), "utf8");
const SERVICE = `burrow-cli-test-${process.pid}`;
const ITEM = "RUNTIME_TOKEN.rt-restart";

/* A stub Burrow for init's credential probe: accepts whatever the keychain holds now. */
let server: ReturnType<typeof Bun.serve>;
let keychainValue = "";
beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${keychainValue}`) return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "a" }] } });
    },
  });
});
afterAll(() => server.stop(true));

/** The keychain item, overwritten in place: the ref string never changes. */
const fakeKeychain = async (_bin: string, a: string[]) =>
  a[2] === SERVICE && a[4] === ITEM ? { exitCode: 0, stdout: `${keychainValue}\n` } : { exitCode: 44, stdout: "" };
const resolveRef = (ref: TokenRef) => resolveTokenRef(ref, { platform: "darwin", exec: fakeKeychain });

interface Box {
  fx: CleanEnv;
  dir: string;
  tmux: ReturnType<typeof persistentTmux>;
  outputs: string[];
}

/** A tmux whose sessions outlive one run: new-session adds (a new pane pid), kill-session removes. */
function persistentTmux() {
  const sessions = new Map<string, number>();
  let nextPid = 5000;
  const calls: string[][] = [];
  const tmux: TmuxDeps = {
    env: {},
    which: (name) => (["tmux", "claude"].includes(name) ? `/fixture/bin/${name}` : null),
    run: async (argv): Promise<RunResult> => {
      calls.push(argv);
      const verb = argv[1];
      const target = (argv[argv.indexOf(verb === "new-session" ? "-s" : "-t") + 1] ?? "").replace(/^=/, "").replace(/:.*$/, "");
      const ok = (stdout = ""): RunResult => ({ exitCode: 0, stdout, stderr: "" });
      if (verb === "new-session") {
        sessions.set(target, nextPid++);
        return ok();
      }
      if (verb === "kill-session") return sessions.delete(target) ? ok() : { exitCode: 1, stdout: "", stderr: "no such session" };
      if (verb === "list-panes") return ok([...sessions].map(([s, pid]) => `${s}\t${pid}\tclaude\n`).join(""));
      if (verb === "has-session") return sessions.has(target) ? ok() : { exitCode: 1, stdout: "", stderr: "" };
      if (verb === "capture-pane") return sessions.size === 0 ? { exitCode: 1, stdout: "", stderr: "" } : ok(READY);
      return ok();
    },
  };
  return { tmux, calls, sessions };
}

const mute: Prompter = {
  ask: async () => {
    throw new Error("never prompt");
  },
  askSecret: async () => {
    throw new Error("never prompt");
  },
  say: () => {},
};

async function box(): Promise<Box> {
  const fx = createCleanEnv({ label: "token-restart", bodies: stubsFor(["git", "bun", "tmux"]) });
  fx.env.TMUX_TMPDIR = resolve(fx.root, "tmux");
  mkdirSync(fx.env.TMUX_TMPDIR, { recursive: true });
  writeFileSync(resolve(fx.bin, "claude"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(STUB)} "$@"\n`, { mode: 0o755 });
  const checkout = defaultCheckout(fx.env);
  for (const d of [".git", "src", "node_modules"]) mkdirSync(resolve(checkout, d), { recursive: true });
  writeFileSync(resolve(checkout, "src/index.ts"), "");
  const dir = resolve(fx.root, "agents", "a");
  mkdirSync(dir, { recursive: true });
  const bx: Box = { fx, dir: canonicalDir(dir), tmux: persistentTmux(), outputs: [] };
  const sink = { stdout: (t: string) => void bx.outputs.push(t), stderr: (t: string) => void bx.outputs.push(t) };
  const code = await runInitRef(
    ["--burrow-url", `http://127.0.0.1:${server.port}`, "--runtime-id", "rt-restart", "--token-ref", `keychain:${ITEM}`, "--keychain-service", SERVICE, "--dir", bx.dir, "--json", "--no-supervisor"],
    {
      ...liveInitRefDeps({ ...fx.env, PATH: fx.bin }),
      platform: "darwin",
      cwd: bx.dir,
      stdin: async () => "none",
      tmuxVersion: async () => "3.5a",
      resolve: { platform: "darwin" as const, exec: fakeKeychain },
    },
    sink,
  );
  expect(code).toBe(0);
  return bx;
}

async function start(bx: Box): Promise<{ code: number; doc: DetachDocument; err: string[] }> {
  const store = createStore();
  const err: string[] = [];
  let emitted = "";
  let t = 0;
  const deps: ClaudeDeps = {
    tmux: bx.tmux.tmux,
    env: bx.fx.env,
    cwd: bx.dir,
    store,
    config: agentConfigFor(bx.fx.env, bx.dir),
    statePath: resolve(bx.fx.root, "state.json"),
    color: false,
    platform: "linux",
    prompter: mute,
    sleep: async () => {},
    out: (l) => void err.push(l),
    err: (l) => void err.push(l),
    emitJson: (text) => void (emitted += text),
    exec: async () => {
      throw new Error("a detached start never attaches");
    },
    dialogs: { tmux: bx.tmux.tmux, now: () => (t += 1_000), sleep: async () => {}, log: () => {} },
    seedOnboarding: (p) => seedOnboarding(p),
    writeLaunch: writeLaunchRecord,
    tokenCheck: liveTokenCheck(bx.fx.env),
    resolveRef,
    wiring: { run: (argv, o) => spawnWithSecrets(argv, store, { ...o, env: bx.fx.env }), isTTY: false, canPrompt: false },
  };
  const code = await runClaude(deps, { userArgs: [], force: false, detach: true, json: true, acceptLaunchWarnings: true });
  bx.outputs.push(emitted, ...err);
  return { code, doc: JSON.parse(emitted) as DetachDocument, err };
}

const kills = (bx: Box, from: number) => bx.tmux.calls.slice(from).filter((c) => c[1] === "kill-session");
const creates = (bx: Box, from: number) => bx.tmux.calls.slice(from).filter((c) => c[1] === "new-session");
const fpOf = (bx: Box, session: string) => readLaunchRecord(launchRecordPath(bx.fx.home, session, bx.fx.env))?.token_fp;

describe("TICKET TEST: a changed token restarts the session", () => {
  test("start; same token: reused; the keychain item overwritten (same ref): killed, recreated, restarted: token_changed", async () => {
    const tokenA = canary("tokA");
    const tokenB = canary("tokB");
    keychainValue = tokenA;
    const bx = await box();

    const first = await start(bx);
    expect(first.code).toBe(0);
    const session = first.doc.session as string;
    expect(first.doc.created).toBe(true);
    const fpA = fpOf(bx, session);
    expect(fpA).toMatch(/^[0-9a-f]{16}$/);
    const pidA = bx.tmux.sessions.get(session);

    // Same token: reuse, exactly as today.
    let mark = bx.tmux.calls.length;
    const same = await start(bx);
    expect(same.code).toBe(0);
    expect(kills(bx, mark)).toEqual([]);
    expect(creates(bx, mark)).toEqual([]);
    expect("restarted" in same.doc).toBe(false);
    expect(bx.tmux.sessions.get(session)).toBe(pidA);
    expect(fpOf(bx, session)).toBe(fpA);

    // The person pastes a new token: the same keychain item, a new value.
    keychainValue = tokenB;
    mark = bx.tmux.calls.length;
    const changed = await start(bx);
    expect(changed.code).toBe(0);
    expect(changed.doc.restarted).toBe("token_changed");
    expect(kills(bx, mark).map((c) => c.at(-1))).toEqual([session]);
    expect(creates(bx, mark)).toHaveLength(1);
    expect(bx.tmux.sessions.get(session)).not.toBe(pidA);
    const fpB = fpOf(bx, session);
    expect(fpB).toMatch(/^[0-9a-f]{16}$/);
    expect(fpB).not.toBe(fpA);
    // Kill before create, both after the decision line names only the session.
    const order = bx.tmux.calls.slice(mark).map((c) => c[1]).filter((v) => v === "kill-session" || v === "new-session");
    expect(order).toEqual(["kill-session", "new-session"]);
    expect(changed.err.some((l) => l.includes(`restarting ${session}`))).toBe(true);

    // And it settles: the next start with B reuses.
    mark = bx.tmux.calls.length;
    const again = await start(bx);
    expect(kills(bx, mark)).toEqual([]);
    expect("restarted" in again.doc).toBe(false);

    // NO-TOKEN guard: neither sentinel in any file of ours, any output, or any tmux argv.
    // Excluded, both by design and both from before this stage: ~/.claude.json
    // (Claude Code's own config carries the channel's token, token_at_rest) and
    // the rig's log of the stub `claude mcp add` argv that writes it.
    const sanctioned = [claudeJsonPath(bx.fx.env), bx.fx.env.STUB_LOG ?? ""];
    for (const tok of [tokenA, tokenB]) {
      expect(scanTree(bx.fx.root, tok, { exclude: sanctioned })).toEqual([]);
      // Positive control: the sentinel was there to leak.
      expect(readFileSync(claudeJsonPath(bx.fx.env), "utf8").includes(tokenB)).toBe(true);
      expect(scanText("outputs", bx.outputs.join("\n"), tok)).toEqual([]);
      expect(scanText("tmux argv", bx.tmux.calls.map((c) => c.join(" ")).join("\n"), tok)).toEqual([]);
    }
  });
});

describe("a session started before 0.26.0 (no fingerprint)", () => {
  async function legacy(channelWord: string | null) {
    keychainValue = canary("tokL");
    const bx = await box();
    const first = await start(bx);
    const session = first.doc.session as string;
    // Make it a 0.25.0 session: a launch record with no token_fp.
    writeLaunchRecord(launchRecordPath(bx.fx.home, session, bx.fx.env), { version: 1, session, outcome: "ready", started_at: "2026-12-01T00:00:00.000Z" });
    if (channelWord !== null) {
      const dir = resolve(bx.fx.home, ".local", "state", "burrow", "sessions");
      writeFileSync(
        resolve(dir, `${session}.channel.json`),
        JSON.stringify({ version: 1, state: channelWord, since: "2026-12-01T00:00:00.000Z", attempts_since_join: 0, channel_pid: process.pid, updated_at: "2026-12-01T00:00:00.000Z" }),
        { mode: 0o600 },
      );
    }
    const mark = bx.tmux.calls.length;
    const r = await start(bx);
    return { r, kills: kills(bx, mark), fp: fpOf(bx, session) };
  }

  test("channel refused: restarted, and the new launch record carries a fingerprint", async () => {
    const { r, kills: k, fp } = await legacy("refused");
    expect(r.doc.restarted).toBe("token_changed");
    expect(k).toHaveLength(1);
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
  });

  test("channel connected: reused, nothing killed", async () => {
    const { r, kills: k } = await legacy("joined");
    expect("restarted" in r.doc).toBe(false);
    expect(k).toEqual([]);
  });
});

describe("tokenRestartDecision", () => {
  const base = { live: true, detach: true, channel: "connected" as const };
  test("the rule, case by case", () => {
    expect(tokenRestartDecision({ ...base, recordedFp: "aa", currentFp: "bb" })).toBe("restart");
    expect(tokenRestartDecision({ ...base, recordedFp: "aa", currentFp: "aa" })).toBe("reuse");
    expect(tokenRestartDecision({ ...base, recordedFp: "aa", currentFp: null })).toBe("reuse");
    expect(tokenRestartDecision({ ...base, recordedFp: undefined, currentFp: "aa" })).toBe("reuse");
    expect(tokenRestartDecision({ ...base, channel: "refused", recordedFp: undefined, currentFp: "aa" })).toBe("restart");
    expect(tokenRestartDecision({ ...base, channel: "unknown", recordedFp: undefined, currentFp: null })).toBe("restart");
    // Terminal launches and sessions that are not live are unchanged.
    expect(tokenRestartDecision({ ...base, detach: false, recordedFp: "aa", currentFp: "bb" })).toBe("reuse");
    expect(tokenRestartDecision({ ...base, live: false, recordedFp: "aa", currentFp: "bb" })).toBe("reuse");
  });
});

describe("the fingerprint key", () => {
  test("32 random bytes, 0600, made once; the fingerprint is 16 hex and not the token", () => {
    const fx = createCleanEnv({ label: "fp-key" });
    const path = fingerprintKeyPath(fx.env);
    expect(path).toBe(resolve(fx.home, ".local", "state", "burrow", "fingerprint.key"));
    const k1 = fingerprintKey(path);
    const k2 = fingerprintKey(path);
    expect(k1?.length).toBe(32);
    expect(k2?.equals(k1 as Buffer)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const tok = canary("fp");
    const fp = tokenFingerprint(k1 as Buffer, tok);
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
    expect(tok.includes(fp)).toBe(false);
    // Keyed: another key gives another fingerprint for the same token.
    expect(tokenFingerprint(Buffer.alloc(32, 1), tok)).not.toBe(fp);
  });
});
