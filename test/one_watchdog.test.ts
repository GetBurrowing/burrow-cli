/**
 * ONE WATCHDOG PER MACHINE (task 01a23862 stage 2, part B).
 *
 * A sponsor's Mac ran two `burrow watch` watchdogs at once: the LaunchAgent
 * and the `burrow-watch` tmux fallback. These tests drive the real
 * installSupervisor against a RECORDING `launchctl` (and `systemctl`) and a
 * fake `tmux`, each a stub that keeps its state in files under a throwaway
 * root. Every command is resolved to the stub directory by hand, and refused
 * otherwise: the real launchctl never runs against this machine's gui domain.
 *
 * The two orders that produce two watchdogs (reproduced on d38d83ed):
 *   1. a first install whose bootstrap fails takes the tmux fallback; a later
 *      install whose bootstrap succeeds loads the LaunchAgent and leaves the
 *      tmux session running;
 *   2. the LaunchAgent is already loaded (RunAtLoad at login) and an install
 *      runs where bootout and bootstrap both fail: the fallback starts beside it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { installSupervisor, supervisorPlan, type SupervisorIo } from "../src/supervisor.ts";
import { cleanupCleanEnvs, createCleanEnv, type CleanEnv } from "./clean-env/fixture.ts";

afterEach(() => cleanupCleanEnvs());

/** A launchctl that keeps one label's load state in $FAKE_STATE/loaded. */
const LAUNCHCTL = `
case "$1" in
  print) [ -f "$FAKE_STATE/loaded" ] && exit 0; exit 113 ;;
  bootout)
    [ -f "$FAKE_STATE/bootout_fail" ] && exit 5
    [ -f "$FAKE_STATE/loaded" ] || exit 3
    rm -f "$FAKE_STATE/loaded"; exit 0 ;;
  bootstrap)
    [ -f "$FAKE_STATE/bootstrap_fail" ] && exit 5
    [ -f "$FAKE_STATE/loaded" ] && exit 5
    : > "$FAKE_STATE/loaded"; exit 0 ;;
esac
exit 64
`;

/** A systemctl --user with the same model: enable --now loads, is-active probes. */
const SYSTEMCTL = `
shift
case "$1" in
  daemon-reload) [ -f "$FAKE_STATE/bootstrap_fail" ] && exit 1; exit 0 ;;
  enable) [ -f "$FAKE_STATE/bootstrap_fail" ] && exit 1; : > "$FAKE_STATE/loaded"; exit 0 ;;
  is-active) [ -f "$FAKE_STATE/loaded" ] && exit 0; exit 3 ;;
esac
exit 64
`;

/** A tmux that keeps sessions as files in $FAKE_STATE/tmux/. */
const TMUX = `
mkdir -p "$FAKE_STATE/tmux"
name=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-t" ] || [ "$prev" = "-s" ]; then name="$a"; fi
  prev="$a"
done
name="\${name#=}"
case "$1" in
  has-session) [ -f "$FAKE_STATE/tmux/$name" ] && exit 0; exit 1 ;;
  kill-session) [ -f "$FAKE_STATE/tmux/$name" ] || exit 1; rm -f "$FAKE_STATE/tmux/$name"; exit 0 ;;
  new-session) [ -f "$FAKE_STATE/tmux/$name" ] && exit 1; : > "$FAKE_STATE/tmux/$name"; exit 0 ;;
esac
exit 0
`;

interface Rig {
  fx: CleanEnv;
  state: string;
  io: SupervisorIo;
  set(flag: "bootstrap_fail" | "bootout_fail" | "loaded", on: boolean): void;
  loaded(): boolean;
  tmuxWatch(): boolean;
  watchdogs(): number;
  calls(): string[];
}

function rig(): Rig {
  const fx = createCleanEnv({ label: "one-watchdog", bodies: { launchctl: LAUNCHCTL, systemctl: SYSTEMCTL, tmux: TMUX } });
  const state = resolve(fx.root, "fake-state");
  mkdirSync(state, { recursive: true });
  const env = { PATH: fx.bin, HOME: fx.home, FAKE_STATE: state, STUB_LOG: fx.env.STUB_LOG ?? "" };
  const io: SupervisorIo = {
    mkdirp: (d) => void mkdirSync(d, { recursive: true }),
    writeFile: (p, c) => void writeFileSync(p, c),
    exists: (p) => existsSync(p),
    async run(argv) {
      const bin = resolve(fx.bin, argv[0] ?? "");
      // The real launchctl / systemctl / tmux must never run here.
      if (!existsSync(bin)) throw new Error(`refusing to run ${argv[0]}: not a stub`);
      const p = Bun.spawnSync([bin, ...argv.slice(1)], { env, stdout: "ignore", stderr: "ignore" });
      return { exitCode: p.exitCode ?? 1 };
    },
  };
  const flag = (f: string) => resolve(state, f);
  const loaded = () => existsSync(flag("loaded"));
  const tmuxWatch = () => existsSync(resolve(state, "tmux", "burrow-watch"));
  return {
    fx,
    state,
    io,
    set: (f, on) => (on ? writeFileSync(flag(f), "") : existsSync(flag(f)) && Bun.spawnSync(["/bin/rm", "-f", flag(f)])),
    loaded,
    tmuxWatch,
    watchdogs: () => (loaded() ? 1 : 0) + (tmuxWatch() ? 1 : 0),
    calls: () => fx.log(),
  } as Rig;
}

const input = (fx: CleanEnv, platform: NodeJS.Platform) => ({ platform, home: fx.home, accountHome: fx.home, binary: `${fx.home}/.local/bin/burrow`, intervalSeconds: 60 });

describe("a second init does not load a second watchdog (launchd)", () => {
  test("REPRO 1: bootstrap failed once (tmux fallback), then succeeds: the tmux session is removed", async () => {
    const r = rig();
    r.set("bootstrap_fail", true);
    const first = await installSupervisor(r.io, supervisorPlan(input(r.fx, "darwin")));
    expect(first.kind).toBe("tmux");
    expect(r.tmuxWatch()).toBe(true);
    r.set("bootstrap_fail", false);
    const second = await installSupervisor(r.io, supervisorPlan(input(r.fx, "darwin")));
    expect(second.kind).toBe("launchd");
    expect(r.loaded()).toBe(true);
    expect(r.tmuxWatch()).toBe(false);
    expect(r.watchdogs()).toBe(1);
  });

  test("REPRO 2: the label is loaded and bootout/bootstrap both fail: no tmux new-session", async () => {
    const r = rig();
    r.set("loaded", true);
    r.set("bootout_fail", true);
    r.set("bootstrap_fail", true);
    const res = await installSupervisor(r.io, supervisorPlan(input(r.fx, "darwin")));
    expect(r.calls().some((c) => c.startsWith("tmux\tnew-session"))).toBe(false);
    expect(r.watchdogs()).toBe(1);
    expect(res.installed).toBe(true);
    expect(res.kind).toBe("launchd");
  });

  test("launchd loaded + init (the normal re-run): still exactly one, and no tmux session", async () => {
    const r = rig();
    r.set("loaded", true);
    await installSupervisor(r.io, supervisorPlan(input(r.fx, "darwin")));
    await installSupervisor(r.io, supervisorPlan(input(r.fx, "darwin")));
    expect(r.calls().some((c) => c.startsWith("tmux\tnew-session"))).toBe(false);
    expect(r.watchdogs()).toBe(1);
  });

  test("bootstrap fails twice: exactly one tmux session, not two and not none", async () => {
    const r = rig();
    r.set("bootstrap_fail", true);
    await installSupervisor(r.io, supervisorPlan(input(r.fx, "darwin")));
    const second = await installSupervisor(r.io, supervisorPlan(input(r.fx, "darwin")));
    expect(second.kind).toBe("tmux");
    expect(r.tmuxWatch()).toBe(true);
    expect(r.loaded()).toBe(false);
    expect(r.watchdogs()).toBe(1);
    expect(r.calls().filter((c) => c.startsWith("tmux\tnew-session")).length).toBe(2);
  });

  test("the recording launchctl is the only one that ran", async () => {
    const r = rig();
    await installSupervisor(r.io, supervisorPlan(input(r.fx, "darwin")));
    const launchctl = r.calls().filter((c) => c.startsWith("launchctl\t"));
    expect(launchctl.length).toBeGreaterThan(0);
    expect(readFileSync(r.fx.env.STUB_LOG ?? "", "utf8")).toContain("launchctl\tbootstrap");
  });
});

describe("the same rule under systemd", () => {
  test("fallback then success: the tmux session is removed", async () => {
    const r = rig();
    r.set("bootstrap_fail", true);
    expect((await installSupervisor(r.io, supervisorPlan(input(r.fx, "linux")))).kind).toBe("tmux");
    r.set("bootstrap_fail", false);
    expect((await installSupervisor(r.io, supervisorPlan(input(r.fx, "linux")))).kind).toBe("systemd");
    expect(r.tmuxWatch()).toBe(false);
    expect(r.watchdogs()).toBe(1);
  });

  test("the unit is active but enable fails: no fallback beside it", async () => {
    const r = rig();
    r.set("loaded", true);
    r.set("bootstrap_fail", true);
    await installSupervisor(r.io, supervisorPlan(input(r.fx, "linux")));
    expect(r.calls().some((c) => c.startsWith("tmux\tnew-session"))).toBe(false);
    expect(r.watchdogs()).toBe(1);
  });
});
