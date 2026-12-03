/**
 * `burrow codex` and the remote terminal (task 01a23dcd stage 3): the same
 * tri-state opt-in as `burrow claude` — `--remote-terminal`, `--no-remote-terminal`,
 * or neither (the machine default) — applied by the OUTER launch only.
 *
 * Every home here is a mkdtemp with its own XDG_CONFIG_HOME/XDG_STATE_HOME, the
 * tmux is a fake (no real tmux server is touched), and no `supervisorIo` is
 * given, so no launchd/systemd job is ever installed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseCodexOptions, runCodex, type BridgeInput, type CodexDeps } from "../src/commands/codex.ts";
import { liveRestoreDeps, runRestore, type RestoreDeps } from "../src/commands/restore.ts";
import { parseRoster, rosterPath, type RosterEntry } from "../src/roster.ts";
import { readAgentRecordExact, writeAgentConnection } from "../src/agent_connections.ts";
import { remoteTerminalOf, setRemoteTerminal } from "../src/terminal/host.ts";

const TMP = mkdtempSync(join(tmpdir(), "codex-rt-"));
const savedXdg = process.env.XDG_CONFIG_HOME;
afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
});

const SESSION = "burrow-oddjob";

/** Written with RAW fs, as stage 2's test does: the file format, not the module, is the contract. */
function machineDefault(env: { XDG_CONFIG_HOME: string }, value: "on" | "off"): void {
  const p = join(env.XDG_CONFIG_HOME, "burrow", "remote-terminal.json");
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `{"default": "${value}"}\n`);
}

/**
 * A connected codex agent folder and fake deps. The fake tmux has no session
 * until a `new-session` creates one; after that the pane runs codex, so the
 * next launch ATTACHES (live) rather than creating.
 */
function codexAgent() {
  const home = mkdtempSync(join(TMP, "home-"));
  const agent = join(home, "codexer");
  mkdirSync(agent, { recursive: true });
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_DATA_HOME: join(home, ".local", "share"),
  };
  writeAgentConnection(
    env,
    agent,
    { suiteUrl: "https://one.example.invalid", runtimeId: "oddjob-codex", headerNames: [] },
    { token: `tok-${crypto.randomUUID()}`, headers: {} },
    { probe: { repoRoot: () => null, isIgnored: () => false } },
  );
  // The shared credentials loader reads process.env (see codex_parts.test.ts).
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  const tmuxCalls: string[][] = [];
  const err: string[] = [];
  const bridges: BridgeInput[] = [];
  const written: Record<string, string> = {};
  let live: string | null = null;
  const tmux = {
    env: {},
    which: (n: string) => `/usr/bin/${n}`,
    run: async (argv: string[]) => {
      tmuxCalls.push(argv);
      const ok = { exitCode: 0, stdout: "", stderr: "" };
      if (argv.includes("new-session")) live = argv[argv.indexOf("-s") + 1] ?? null;
      if (argv.includes("list-panes")) return live === null ? { ...ok, exitCode: 1 } : { ...ok, stdout: `${live}\t4242\tzsh\n` };
      if (argv[0] === "ps") return { ...ok, stdout: "  4242     1 zsh              -zsh\n  4243  4242 codex            codex app-server\n" };
      if (argv.includes("has-session")) return { ...ok, exitCode: live === null ? 1 : 0 };
      return ok;
    },
  };
  const restore: RestoreDeps = {
    tmux,
    readRoster: (p) => written[p] ?? null,
    writeRoster: (p, c) => void (written[p] = c),
    now: () => new Date("2026-12-03T00:00:00Z"),
    log: () => {},
  };
  const d: CodexDeps = {
    env,
    cwd: () => agent,
    isTTY: () => false,
    which: (b) => (b === "codex" ? "/usr/bin/codex" : null),
    run: async () => 0,
    capture: async () => ({ exitCode: 0, stdout: "" }),
    stderr: { write: (t) => void err.push(t) },
    session: { isTTY: () => false, exec: async () => 0, stderr: { write: (t: string) => void err.push(t) } },
    tmux,
    restore,
    platform: "linux",
    runBridge: async (input) => {
      bridges.push(input);
      return 0;
    },
  };
  const marker = () => {
    const found = readAgentRecordExact(env, agent);
    return found === null ? null : remoteTerminalOf(found.record);
  };
  const entry = (): RosterEntry | undefined => parseRoster(written[rosterPath(home)] ?? "")[0];
  const creates = () => tmuxCalls.filter((a) => a.includes("new-session"));
  /** The session went away (a reboot): the next launch creates it again. */
  const kill = () => void (live = null);
  return { d, env, agent, home, err, bridges, written, marker, entry, creates, kill };
}

describe("burrow codex: the remote-terminal opt-in", () => {
  test("options: tri-state, and both flags together is an error naming both", () => {
    expect(parseCodexOptions([]).remoteTerminal).toBeUndefined();
    expect(parseCodexOptions(["--remote-terminal"]).remoteTerminal).toBe(true);
    expect(parseCodexOptions(["--no-remote-terminal"]).remoteTerminal).toBe(false);
    expect(() => parseCodexOptions(["--remote-terminal", "--no-remote-terminal"])).toThrow("--remote-terminal and --no-remote-terminal");
  });

  test("both flags on the command line: exit 2, both named, nothing started", async () => {
    const t = codexAgent();
    expect(await runCodex(["--remote-terminal", "--no-remote-terminal"], t.d)).toBe(2);
    expect(t.err.join("")).toContain("--remote-terminal and --no-remote-terminal cannot be used together");
    expect(t.creates()).toHaveLength(0);
  });

  test("with the default on, a plain launch and a plain relaunch record the marker; the roster entry has NO remoteTerminal key", async () => {
    const t = codexAgent();
    machineDefault(t.env, "on");
    expect(await runCodex(["--detach"], t.d)).toBe(0);
    expect(t.creates()).toHaveLength(1);
    expect(t.marker()).toBe(SESSION);
    expect(t.entry()).toMatchObject({ session: SESSION, kind: "codex" });
    expect("remoteTerminal" in t.entry()!).toBe(false);
    expect(t.err.join("")).toContain("(machine default)");

    // Relaunch: the session is live, so this one attaches. Still on, still no key.
    expect(await runCodex(["--detach"], t.d)).toBe(0);
    expect(t.creates()).toHaveLength(1);
    expect(t.marker()).toBe(SESSION);
    expect("remoteTerminal" in t.entry()!).toBe(false);

    // A fresh create (the session died) under the default: the same.
    t.kill();
    expect(await runCodex(["--detach"], t.d)).toBe(0);
    expect(t.creates()).toHaveLength(2);
    expect(t.marker()).toBe(SESSION);
    expect(parseRoster(t.written[rosterPath(t.home)] ?? "").every((e) => !("remoteTerminal" in e))).toBe(true);
  });

  test("--remote-terminal on create writes `true` into the roster entry", async () => {
    const t = codexAgent();
    expect(await runCodex(["--remote-terminal"], t.d)).toBe(0);
    expect(t.marker()).toBe(SESSION);
    expect(t.entry()?.remoteTerminal).toBe(true);
  });

  test("--no-remote-terminal wins over the default: the roster says `false` and the marker is cleared", async () => {
    const t = codexAgent();
    machineDefault(t.env, "on");
    // On first, so the clear is observable.
    expect(await runCodex([], t.d)).toBe(0);
    expect(t.marker()).toBe(SESSION);
    // An attach with the off flag: the marker goes, the existing entry is rewritten to false.
    expect(await runCodex(["--no-remote-terminal"], t.d)).toBe(0);
    expect(t.marker()).toBeNull();
    expect(t.entry()?.remoteTerminal).toBe(false);
    // And a create with it.
    t.kill();
    setRemoteTerminal(t.env, t.agent, SESSION);
    expect(await runCodex(["--no-remote-terminal"], t.d)).toBe(0);
    expect(t.marker()).toBeNull();
    expect(parseRoster(t.written[rosterPath(t.home)] ?? "").at(-1)?.remoteTerminal).toBe(false);
  });

  test("the pane's relaunch argv carries neither terminal flag", async () => {
    for (const flag of ["--remote-terminal", "--no-remote-terminal"]) {
      const t = codexAgent();
      expect(await runCodex([flag], t.d)).toBe(0);
      const create = t.creates()[0]!;
      const tail = create.slice(create.indexOf("codex"));
      expect(tail).toEqual(["codex", "--root", t.agent, "--no-session", "--approvals", "accept", "--sandbox", "danger-full-access"]);
      expect(create).not.toContain("--remote-terminal");
      expect(create).not.toContain("--no-remote-terminal");
    }
  });

  test("the inner --no-session run never writes the marker, even with the default on", async () => {
    const t = codexAgent();
    machineDefault(t.env, "on");
    expect(await runCodex(["--no-session"], t.d)).toBe(0);
    expect(t.bridges).toHaveLength(1);
    expect(t.marker()).toBeNull();
    expect(t.err.join("")).not.toContain("remote terminal");
  });

  test("--no-session --remote-terminal is refused with hermes's wording, and nothing is recorded", async () => {
    const t = codexAgent();
    expect(await runCodex(["--no-session", "--remote-terminal"], t.d)).toBe(0);
    expect(t.err.join("")).toContain("remote terminal: refused: --no-session runs no tmux session for it to serve");
    expect(t.marker()).toBeNull();
    expect(t.bridges).toHaveLength(1);
  });

  test("a codex entry with no flag comes back on through restore under the default", async () => {
    const t = codexAgent();
    expect(await runCodex([], t.d)).toBe(0);
    expect(t.marker()).toBeNull();
    expect("remoteTerminal" in t.entry()!).toBe(false);
    machineDefault(t.env, "on");
    t.kill();
    const { dialogs: _none, ...live } = liveRestoreDeps(t.env as NodeJS.ProcessEnv);
    const res = await runRestore({ ...live, tmux: t.d.tmux!, readRoster: t.d.restore!.readRoster, writeRoster: t.d.restore!.writeRoster, now: t.d.restore!.now, log: () => {} }, t.home);
    expect(res.started).toEqual([SESSION]);
    expect(t.marker()).toBe(SESSION);
  });

  test("with no default file, a plain launch clears a stale marker (per launch, as before)", async () => {
    const t = codexAgent();
    setRemoteTerminal(t.env, t.agent, SESSION);
    expect(await runCodex([], t.d)).toBe(0);
    expect(t.marker()).toBeNull();
    expect("remoteTerminal" in t.entry()!).toBe(false);
  });
});

test("fixture sanity: the agent folder is under the temp home", () => {
  const t = codexAgent();
  expect(resolve(t.agent).startsWith(resolve(TMP))).toBe(true);
});
