/**
 * `burrow claude --detach --json` and `burrow codex --root R --detach --json`:
 * the desktop app's unattended starts (01a22e1d stage 2, ported from the
 * 0.8.0 desktop branch onto main's pane-status and launch record).
 *
 * tmux is a fake behind the TmuxDeps seam (no server is ever touched); the
 * wiring runs the stub `claude` against a throwaway HOME; every token is a
 * canary and is never printed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { agentConfigFor, canonicalDir } from "../src/agent_connections.ts";
import { answerLaunchDialogs, answerOnce, claimPath, fileClaims, type DialogIo } from "../src/claude_dialogs.ts";
import { seedOnboarding } from "../src/claude_onboarding.ts";
import { CLAUDE_SIGN_IN_COMMAND, DETACH_BLOCKED_EXIT, runClaude, type ClaudeDeps, type DetachDocument } from "../src/commands/claude.ts";
import { runCodex, type CodexDeps } from "../src/commands/codex.ts";
import { CHANNEL_SERVER, TOOLS_SERVER, claudeJsonPath, defaultCheckout } from "../src/commands/init.ts";
import { liveInitRefDeps, runInitRef } from "../src/commands/init_ref.ts";
import { runSecret } from "../src/commands/secret.ts";
import { runWatch, type WatchDeps } from "../src/commands/watch.ts";
import { createStore, spawnWithSecrets, type Prompter } from "../src/secrets.ts";
import { SECURITY_BIN, resolveTokenRef, type TokenRef } from "../src/token_ref.ts";
import type { RunResult, TmuxDeps } from "../src/tmux.ts";
import { cleanupCleanEnvs, createCleanEnv, stubsFor, type CleanEnv } from "./clean-env/fixture.ts";
import { canary, scanTexts } from "./leak-scan.ts";

afterEach(cleanupCleanEnvs);

const STUB = resolve(import.meta.dir, "fixtures", "stub_claude_local_scope.ts");
const PANES = resolve(import.meta.dir, "fixtures", "claude-code-2.1.295-onboarding");
const NOT_LOGGED_IN = readFileSync(resolve(PANES, "agent-host-no-key.80.txt"), "utf8");
const READY = readFileSync(resolve(PANES, "input-box.120.txt"), "utf8");

/* ------------------------------------------------------------------------- */
/* A stub Burrow for the init probe                                           */
/* ------------------------------------------------------------------------- */

let server: ReturnType<typeof Bun.serve>;
let goodToken = "";
beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname !== "/mcp") return new Response("", { status: 404 });
      if (req.headers.get("authorization") !== `Bearer ${goodToken}`) return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "a" }] } });
    },
  });
});
afterAll(() => server.stop(true));
const url = () => `http://127.0.0.1:${server.port}`;

/* ------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* ------------------------------------------------------------------------- */

interface Box {
  fx: CleanEnv;
  dir: string;
}

function box(): Box {
  const fx = createCleanEnv({ label: "detach", bodies: stubsFor(["git", "bun", "tmux"]) });
  writeFileSync(resolve(fx.bin, "claude"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(STUB)} "$@"\n`, { mode: 0o755 });
  const checkout = defaultCheckout(fx.env);
  for (const d of [".git", "src", "node_modules"]) mkdirSync(resolve(checkout, d), { recursive: true });
  writeFileSync(resolve(checkout, "src/index.ts"), "");
  const dir = resolve(fx.root, "agents", "a");
  mkdirSync(dir, { recursive: true });
  return { fx, dir: canonicalDir(dir) };
}

/** A tmux with no server until `new-session`; then the session's pane runs `agent` and shows `pane`. */
function fakeTmux(pane: () => string, agent = "claude") {
  const calls: string[][] = [];
  let created: string | null = null;
  const tmux: TmuxDeps = {
    env: {},
    which: (name) => (["tmux", "claude", "codex"].includes(name) ? `/fixture/bin/${name}` : null),
    run: async (argv): Promise<RunResult> => {
      calls.push(argv);
      const verb = argv[1];
      if (verb === "new-session") {
        created = argv[argv.indexOf("-s") + 1] ?? null;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (verb === "list-panes") {
        return { exitCode: 0, stdout: created === null ? "" : `${created}\t4242\t${agent}\n`, stderr: "" };
      }
      if (verb === "has-session") return { exitCode: created === null ? 1 : 0, stdout: "", stderr: "" };
      if (verb === "capture-pane") return created === null ? { exitCode: 1, stdout: "", stderr: "" } : { exitCode: 0, stdout: pane(), stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  return { tmux, calls, created: () => created };
}

const mute: Prompter = {
  ask: async () => {
    throw new Error("a detached start must never prompt");
  },
  askSecret: async () => {
    throw new Error("a detached start must never prompt");
  },
  say: () => {},
};

function dialogs(tmux: TmuxDeps, log: string[]): DialogIo {
  let t = 0;
  return { tmux, now: () => (t += 1_000), sleep: async () => {}, log: (_s, line) => void log.push(line) };
}

interface Run {
  code: number;
  doc: DetachDocument;
  err: string[];
  out: string[];
  tmux: ReturnType<typeof fakeTmux>;
}

async function detach(
  bx: Box,
  opts: { pane: () => string; wired?: boolean; resolveRef?: (ref: TokenRef) => Promise<string>; seed?: ClaudeDeps["seedOnboarding"] },
): Promise<Run> {
  const tmux = fakeTmux(opts.pane);
  const store = createStore();
  const err: string[] = [];
  const out: string[] = [];
  const log: string[] = [];
  let emitted = "";
  const deps: ClaudeDeps = {
    tmux: tmux.tmux,
    env: bx.fx.env,
    cwd: bx.dir,
    store,
    config: agentConfigFor(bx.fx.env, bx.dir),
    statePath: resolve(bx.fx.root, "state.json"),
    color: false,
    platform: "linux",
    prompter: mute,
    sleep: async () => {},
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    emitJson: (t) => void (emitted += t),
    exec: async () => {
      throw new Error("a detached start must never attach");
    },
    dialogs: dialogs(tmux.tmux, log),
    seedOnboarding: opts.seed ?? ((p) => seedOnboarding(p)),
    ...(opts.resolveRef !== undefined ? { resolveRef: opts.resolveRef } : {}),
    ...(opts.wired === false
      ? {}
      : { wiring: { run: (argv, o) => spawnWithSecrets(argv, store, { ...o, env: bx.fx.env }), isTTY: false, canPrompt: true } }),
  };
  const code = await runClaude(deps, { userArgs: [], force: false, detach: true, json: true });
  return { code, doc: JSON.parse(emitted) as DetachDocument, err, out, tmux };
}

/** Connect `bx.dir` by REFERENCE through the real non-interactive init, against a fake keychain. */
async function initByRef(bx: Box, service: string, item: string, exec?: (bin: string, a: string[]) => Promise<{ exitCode: number; stdout: string }>) {
  const sink = { stdout: (_t: string) => {}, stderr: (_t: string) => {} };
  const code = await runInitRef(
    ["--burrow-url", url(), "--runtime-id", "rt-detach", "--token-ref", `keychain:${item}`, "--keychain-service", service, "--dir", bx.dir, "--json", "--no-supervisor"],
    {
      ...liveInitRefDeps({ ...bx.fx.env, PATH: bx.fx.bin }),
      platform: "darwin",
      cwd: bx.dir,
      stdin: async () => "none",
      tmuxVersion: async () => "3.5a",
      ...(exec === undefined ? {} : { resolve: { platform: "darwin" as const, exec } }),
    },
    sink,
  );
  expect(code).toBe(0);
}

function channelEntry(bx: Box): { env?: Record<string, string> } | undefined {
  const raw = JSON.parse(readFileSync(claudeJsonPath(bx.fx.env), "utf8")) as {
    projects?: Record<string, { mcpServers?: Record<string, { env?: Record<string, string>; headers?: Record<string, string> }> }>;
  };
  return raw.projects?.[bx.dir]?.mcpServers?.[CHANNEL_SERVER];
}

/* ------------------------------------------------------------------------- */
/* claude --detach --json                                                     */
/* ------------------------------------------------------------------------- */

describe("burrow claude --detach --json", () => {
  test("the documented document: session, state, created, pane_state, waiting_on, human_steps, error; never attaches", async () => {
    const bx = box();
    const r = await detach(bx, { pane: () => READY, wired: false });
    expect(r.code).toBe(0);
    // waiting_on: additive in 01a22e1d stage 6 (the first-run question a start waits on).
    expect(Object.keys(r.doc)).toEqual(["contract_version", "session", "state", "created", "pane_state", "waiting_on", "human_steps", "error"]);
    expect(r.doc).toMatchObject({ contract_version: 1, state: "live", created: true, pane_state: "ready", waiting_on: null, human_steps: [], error: null });
    expect(r.doc.session).toBe(r.tmux.created());
    expect(r.tmux.calls.some((c) => c[1] === "attach-session" || c[1] === "switch-client")).toBe(false);
  });

  test("SEED ONE KEY: a fresh HOME gets exactly {hasCompletedOnboarding: true} before the session is created", async () => {
    const bx = box();
    const path = claudeJsonPath(bx.fx.env);
    expect(existsSync(path)).toBe(false);
    let atCreate: string | null = null;
    const r = await detach(bx, {
      pane: () => READY,
      wired: false,
      seed: (p) => {
        const out = seedOnboarding(p);
        atCreate = readFileSync(p, "utf8");
        return out;
      },
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(atCreate ?? "null")).toEqual({ hasCompletedOnboarding: true });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ hasCompletedOnboarding: true });
  });

  test("SEED ONE KEY: an existing config gains that one key and nothing else changes", async () => {
    const bx = box();
    const path = claudeJsonPath(bx.fx.env);
    writeFileSync(path, JSON.stringify({ numStartups: 3, projects: {}, theme: "light" }), { mode: 0o600 });
    await detach(bx, { pane: () => READY, wired: false });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ numStartups: 3, projects: {}, theme: "light", hasCompletedOnboarding: true });
  });

  test("NO CREDENTIALS: Claude shows 'Not logged in' -> exit 3, claude_login_required, a sign_in_claude step; nothing typed", async () => {
    const bx = box();
    const r = await detach(bx, { pane: () => NOT_LOGGED_IN, wired: false });
    expect(r.code).toBe(DETACH_BLOCKED_EXIT);
    expect(r.code).toBe(3);
    expect(r.doc.error?.code).toBe("claude_login_required");
    expect(r.doc.pane_state).toBe("needs_login");
    expect(r.doc.human_steps).toEqual([
      {
        kind: "sign_in_claude",
        text: expect.stringContaining("not signed in") as unknown as string,
        command: CLAUDE_SIGN_IN_COMMAND,
        url: "https://code.claude.com/docs/en/setup",
      },
    ]);
    // The session stays up for the person to sign in to; no login screen was answered.
    expect(r.doc.state).toBe("live");
    expect(r.tmux.calls.filter((c) => c[1] === "send-keys")).toEqual([]);
  });

  test("-p beside --detach is refused (exit 2); claude missing is exit 4 with the install hint", async () => {
    const bx = box();
    const store = createStore();
    let emitted = "";
    const base: ClaudeDeps = {
      tmux: fakeTmux(() => READY).tmux,
      env: bx.fx.env,
      cwd: bx.dir,
      store,
      config: agentConfigFor(bx.fx.env, bx.dir),
      statePath: resolve(bx.fx.root, "state.json"),
      color: false,
      platform: "linux",
      prompter: mute,
      out: () => {},
      err: () => {},
      emitJson: (t) => void (emitted = t),
      exec: async () => 0,
    };
    expect(await runClaude(base, { userArgs: ["-p", "hi"], force: false, detach: true, json: true })).toBe(2);
    expect((JSON.parse(emitted) as DetachDocument).error?.code).toBe("detach_with_print");
    const noClaude = { ...base, tmux: { ...base.tmux, which: (n: string) => (n === "tmux" ? "/fixture/bin/tmux" : null) } };
    expect(await runClaude(noClaude, { userArgs: [], force: false, detach: true, json: true })).toBe(4);
    expect((JSON.parse(emitted) as DetachDocument).error?.code).toBe("claude_not_found");
  });
});

describe("KEYCHAIN REF: a folder connected only by `init --token-ref keychain:<item>` starts detached", () => {
  test("init --token-ref, then claude --detach --json: the ref is resolved at launch, the entries are written, never 'token missing'", async () => {
    const bx = box();
    goodToken = canary("ref");
    const service = `burrow-cli-test-${process.pid}`;
    const item = "RUNTIME_TOKEN.rt-detach";
    const keychainCalls: string[][] = [];
    const fakeKeychain = async (bin: string, a: string[]) => {
      keychainCalls.push([bin, ...a]);
      return a[2] === service && a[4] === item ? { exitCode: 0, stdout: `${goodToken}\n` } : { exitCode: 44, stdout: "" };
    };
    await initByRef(bx, service, item, fakeKeychain);
    const resolveRef = (ref: TokenRef) => resolveTokenRef(ref, { platform: "darwin", exec: fakeKeychain });

    const r = await detach(bx, { pane: () => NOT_LOGGED_IN, resolveRef });
    // Claude's OWN credentials are what is missing here, never the Burrow token.
    expect(r.code).toBe(3);
    expect(r.doc.error?.code).toBe("claude_login_required");
    const said = [...r.err, ...r.out].join("\n");
    expect(said).not.toContain("no token is saved");
    expect(said).not.toContain("without Burrow wiring");
    // The entries were written with the resolved token, by reference to nothing on disk of ours.
    expect(channelEntry(bx)?.env?.BURROW_RUNTIME_ID).toBe("rt-detach");
    expect(channelEntry(bx)?.env?.BURROW_TOKEN).toBe(goodToken);
    // The keychain read was the names-only argv; the token was printed nowhere.
    expect(keychainCalls.at(-1)).toEqual([SECURITY_BIN, "find-generic-password", "-s", service, "-a", item, "-w"]);
    expect(scanTexts({ said, doc: JSON.stringify(r.doc) }, goodToken)).toEqual([]);

    // Logged in: the same folder starts and is ready.
    const ready = await detach(bx, { pane: () => READY, resolveRef });
    expect(ready.code).toBe(0);
    expect(ready.doc.pane_state).toBe("ready");
  });

  test("positive control: without the ref resolution the same folder IS refused for want of a token", async () => {
    const bx = box();
    goodToken = canary("ref");
    const service = `burrow-cli-test-${process.pid}`;
    const fakeKeychain = async () => ({ exitCode: 0, stdout: `${goodToken}\n` });
    await initByRef(bx, service, "RUNTIME_TOKEN.rt-detach", fakeKeychain);
    // A resolver that finds nothing: the wiring cannot write entries, and says so.
    const r = await detach(bx, {
      pane: () => READY,
      resolveRef: async () => {
        throw new Error("no item");
      },
    });
    expect(r.code).not.toBe(0);
    expect(r.doc.error?.code).toBe("wiring_failed");
  });
});

/*
 * The REAL login keychain, opt-in (BURROW_TEST_REAL_KEYCHAIN=1, macOS, unlocked
 * login keychain): `burrow secret put` into a throwaway service, `init
 * --token-ref`, then `claude --detach --json` resolving through
 * /usr/bin/security. The item is deleted afterwards; existence is checked by
 * exit code only.
 */
const REAL = process.platform === "darwin" && process.env.BURROW_TEST_REAL_KEYCHAIN === "1";
describe.skipIf(!REAL)("KEYCHAIN REF against the real login keychain (opt-in)", () => {
  const service = `burrow-cli-test-${process.pid}`;
  const item = "RUNTIME_TOKEN.rt-detach-real";
  afterAll(() => {
    spawnSync(SECURITY_BIN, ["delete-generic-password", "-s", service, "-a", item], { stdio: "ignore" });
  });

  test("secret put -> init --token-ref -> claude --detach --json: starts, or exits 3 for Claude's own sign-in only", async () => {
    const bx = box();
    goodToken = canary("real");
    const sink = { stdout: (_t: string) => {}, stderr: (_t: string) => {} };
    expect(
      await runSecret(["put", "--keychain-service", service, "--item", item], { platform: "darwin", readStdin: async () => ({ tty: false, value: goodToken }) }, sink),
    ).toBe(0);
    await initByRef(bx, service, item);
    const r = await detach(bx, { pane: () => NOT_LOGGED_IN });
    expect([0, 3]).toContain(r.code);
    if (r.code === 3) expect(r.doc.error?.code).toBe("claude_login_required");
    expect(channelEntry(bx)?.env?.BURROW_TOKEN === goodToken).toBe(true);
    expect(scanTexts({ said: [...r.err, ...r.out].join("\n"), doc: JSON.stringify(r.doc) }, goodToken)).toEqual([]);
    spawnSync(SECURITY_BIN, ["delete-generic-password", "-s", service, "-a", item], { stdio: "ignore" });
    expect(spawnSync(SECURITY_BIN, ["find-generic-password", "-s", service, "-a", item], { stdio: "ignore" }).status).toBe(44);
  }, 60_000);
});

/* ------------------------------------------------------------------------- */
/* One answerer per session                                                   */
/* ------------------------------------------------------------------------- */

describe("ONE ANSWERER: the watchdog never answers a session a launch poll has claimed", () => {
  const TRUST = readFileSync(resolve(import.meta.dir, "fixtures", "claude-code-2.1.288-dialogs", "bypass-permissions.120.txt"), "utf8");

  function watchDeps(tmux: TmuxDeps, io: DialogIo): WatchDeps {
    return { tmux, dialogs: io } as unknown as WatchDeps;
  }

  function paneTmux(session: string) {
    const calls: string[][] = [];
    const tmux: TmuxDeps = {
      env: {},
      which: (n) => (n === "tmux" ? "/fixture/bin/tmux" : null),
      run: async (argv) => {
        calls.push(argv);
        if (argv[1] === "list-panes" && argv.includes("#{session_name}\t#{pane_current_path}")) {
          return { exitCode: 0, stdout: `${session}\t/fixture/agent\n`, stderr: "" };
        }
        if (argv[1] === "capture-pane") return { exitCode: 0, stdout: TRUST, stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    return { tmux, calls };
  }

  test("ONE-ANSWERER: a claimed session gets no key from the watchdog's sweep; unclaimed, it gets one", async () => {
    const session = "burrow-agent-0123abcd";
    const claimed = paneTmux(session);
    const io = (t: TmuxDeps, held: boolean): DialogIo => ({ tmux: t, now: () => 0, sleep: async () => {}, log: () => {}, isClaimed: () => held });
    try {
      await runWatch(watchDeps(claimed.tmux, io(claimed.tmux, true)), { apply: true, home: "/fixture/home" } as never);
    } catch {
      /* the rest of the sweep needs deps this fake does not carry; the answer step runs first */
    }
    expect(claimed.calls.filter((c) => c[1] === "send-keys")).toEqual([]);
    // Positive control: the same sweep, unclaimed, does answer.
    const free = paneTmux(session);
    try {
      await runWatch(watchDeps(free.tmux, io(free.tmux, false)), { apply: true, home: "/fixture/home" } as never);
    } catch {
      /* as above */
    }
    expect(free.calls.filter((c) => c[1] === "send-keys").length).toBe(1);
  });

  test("answerOnce skips a claimed session; answerLaunchDialogs holds the claim only while it polls", async () => {
    const session = "burrow-agent-0123abcd";
    const fx = createCleanEnv({ label: "claim" });
    const claims = fileClaims(fx.home);
    const { tmux, calls } = paneTmux(session);
    let heldDuringPoll = false;
    const io: DialogIo = {
      tmux: {
        ...tmux,
        run: async (argv) => {
          if (argv[1] === "capture-pane") heldDuringPoll = claims.isClaimed(session);
          // Ready at once, so the poll ends.
          return argv[1] === "capture-pane" ? { exitCode: 0, stdout: READY, stderr: "" } : tmux.run(argv);
        },
      },
      now: () => 0,
      sleep: async () => {},
      log: () => {},
      ...claims,
    };
    await answerLaunchDialogs(io, { session, cwd: "/fixture/agent" });
    expect(heldDuringPoll).toBe(true);
    expect(existsSync(claimPath(fx.home, session))).toBe(false);

    claims.claim(session);
    expect(await answerOnce({ tmux, now: () => 0, sleep: async () => {}, log: () => {}, ...claims }, { session, cwd: "/fixture/agent" })).toBeNull();
    expect(calls.filter((c) => c[1] === "send-keys")).toEqual([]);
    claims.release(session);
    expect(await answerOnce({ tmux, now: () => 0, sleep: async () => {}, log: () => {}, ...claims }, { session, cwd: "/fixture/agent" })).not.toBeNull();
  });

  test("a dead claimer's claim lapses", () => {
    const fx = createCleanEnv({ label: "claim-dead" });
    const writer = fileClaims(fx.home, 999_999, () => false);
    writer.claim("s");
    expect(fileClaims(fx.home, process.pid, () => false).isClaimed("s")).toBe(false);
    expect(fileClaims(fx.home, process.pid, () => true).isClaimed("s")).toBe(true);
  });
});

/* ------------------------------------------------------------------------- */
/* codex --root R --detach --json                                             */
/* ------------------------------------------------------------------------- */

describe("burrow codex --root R --detach --json", () => {
  async function codexDetach(bx: Box, loggedIn: boolean) {
    goodToken = canary("codex");
    const fakeKeychain = async () => ({ exitCode: 0, stdout: `${goodToken}\n` });
    await initByRef(bx, `burrow-cli-test-${process.pid}`, "RUNTIME_TOKEN.rt-detach", fakeKeychain);
    const tmux = fakeTmux(() => "", "codex");
    let emitted = "";
    const err: string[] = [];
    const deps: CodexDeps = {
      env: bx.fx.env,
      cwd: () => bx.dir,
      isTTY: () => true,
      which: (b) => (b === "codex" ? "/fixture/bin/codex" : null),
      run: async () => 0,
      capture: async () => ({ exitCode: loggedIn ? 0 : 1, stdout: "" }),
      stderr: { write: (t) => void err.push(t) },
      session: { isTTY: () => true, exec: async () => 0, stderr: { write: (t: string) => void err.push(t) } },
      tmux: tmux.tmux,
      platform: "linux",
      resolveRef: (ref) => resolveTokenRef(ref, { platform: "darwin", exec: fakeKeychain }),
      emitJson: (t) => void (emitted = t),
    };
    const code = await runCodex(["--root", bx.dir, "--detach", "--json"], deps);
    return { code, doc: JSON.parse(emitted) as Record<string, any>, err: err.join(""), tmux };
  }

  test("logged in: the session is created and live, never attached; the token is in no argv or line", async () => {
    const bx = box();
    const r = await codexDetach(bx, true);
    expect(r.code).toBe(0);
    expect(r.doc).toMatchObject({ contract_version: 1, created: true, state: "live", error: null, human_steps: [] });
    expect(r.doc.session).toBe(r.tmux.created());
    expect(r.tmux.calls.some((c) => c[1] === "attach-session")).toBe(false);
    expect(scanTexts({ argv: r.tmux.calls.map((c) => c.join(" ")).join("\n"), err: r.err, doc: JSON.stringify(r.doc) }, goodToken)).toEqual([]);
  });

  test("not logged in: exit 3, codex_login_required with the `burrow login codex` step, no session", async () => {
    const bx = box();
    const r = await codexDetach(bx, false);
    expect(r.code).toBe(3);
    expect(r.doc.error.code).toBe("codex_login_required");
    expect(r.doc.human_steps[0]).toMatchObject({ kind: "sign_in_codex", command: `burrow login codex --root ${bx.dir}` });
    expect(r.tmux.created()).toBeNull();
  });
});
