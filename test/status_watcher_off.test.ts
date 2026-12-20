/**
 * `burrow status` says when remote terminals are off because no watcher runs.
 *
 * rock, 15 Dec 2026: the burrow-watch job was LOADED (`launchctl print` exit
 * 0) at `state = spawn scheduled`, `last exit code = 78`, and status said
 * `loaded` while nothing ran and every remote terminal on the machine was
 * gone. `running` now comes from the parsed print (supervisor.ts
 * probeWatcher, the ONE probe doctor and restore also use), never from the
 * exit code.
 *
 * Nothing here spawns launchctl or systemctl: the service manager is
 * test/fixtures/fake_watcher_io.ts, and every HOME is a throwaway mkdtemp.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  WATCHER_NOT_RUNNING_LINE,
  liveStatusJsonInput,
  liveWatchdogState,
  remoteTerminalState,
  renderStatusDocument,
  runStatus,
  statusDocument,
  type StatusDeps,
} from "../src/commands/status.ts";
import { writeMachineDefault, type MachineDefault } from "../src/terminal/default.ts";
import { watcherProbeArgv, type WatcherDeps } from "../src/supervisor.ts";
import { fakeWatcherIo, plistFor, plistPath, printedJob, unitPath, type FakeWatcherIo } from "./fixtures/fake_watcher_io.ts";

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
function scratchHome(): string {
  const d = mkdtempSync(resolve(tmpdir(), "burrow-status-watcher-"));
  made.push(d);
  return d;
}

const UID = 501;
/** No `burrow-watch` tmux fallback session. */
const noTmux = { env: {}, which: () => null, run: async () => ({ exitCode: 1, stdout: "", stderr: "" }) };

/** rock's broken job: loaded, `spawn scheduled`, exit 78, no pid. */
const SPAWN_SCHEDULED = (home: string) => ({
  exitCode: 0,
  stdout: printedJob({ home, state: "spawn scheduled", lastExitCode: "78: EX_CONFIG" }),
});
const RUNNING = (home: string) => ({ exitCode: 0, stdout: printedJob({ home, state: "running", pid: 4242 }) });

function darwinWatcher(home: string, launchctlPrint: { stdout: string; exitCode: number }): { io: FakeWatcherIo; watcher: WatcherDeps } {
  const io = fakeWatcherIo({ files: { [plistPath(home)]: plistFor(home) }, launchctlPrint });
  // accountHome == home: the activation guard allows the query; it still reaches only the fake.
  return { io, watcher: { io, platform: "darwin", uid: UID, accountHome: home } };
}

/** One federated agent folder (invented values); claude and tmux absent, so nothing else is asked. */
function statusDeps(home: string, watcher: WatcherDeps, machineDefault: MachineDefault): StatusDeps & { lines: string[] } {
  const lines: string[] = [];
  const which = () => null;
  const run = async () => ({ exitCode: 1, stdout: "", stderr: "" });
  const records = [
    { record: { dir: `${home}/agent`, suiteUrl: "https://suite.example.invalid", runtimeId: "rt-fixture", headerNames: [] }, path: `${home}/rec.json` },
  ];
  return {
    env: { HOME: home },
    connections: () => ({ records, legacy: null }),
    inventorySource: () => ({ records, roster: [], claudeJson: { projects: {}, userScope: [] }, sessionNaming: "cwd", readFile: () => null }),
    cwd: home,
    home,
    readFile: () => null,
    run,
    which,
    exists: () => false,
    config: null,
    configFile: `${home}/.config/burrow/config.json`,
    tmux: { env: {}, which, run },
    probe: async () => {
      throw new Error("status does not probe the tools endpoint");
    },
    color: false,
    utf8: true,
    lines,
    out: (line) => void lines.push(line),
    watchdog: () => liveWatchdogState(home, watcher.platform, noTmux, (p) => watcher.io.readFile?.(p) ?? null, watcher),
    machineDefault: () => machineDefault,
  };
}

async function human(home: string, watcher: WatcherDeps, machineDefault: MachineDefault): Promise<string[]> {
  const deps = statusDeps(home, watcher, machineDefault);
  await runStatus(deps, 1_800_000_000);
  return deps.lines;
}

/** `status --json` through the live input, the machine default read from <config>/burrow/remote-terminal.json. */
async function json(home: string, watcher: WatcherDeps, machineDefault: MachineDefault): Promise<Record<string, any>> {
  const env = { HOME: home, XDG_CONFIG_HOME: resolve(home, ".config") };
  writeMachineDefault(env, machineDefault);
  return JSON.parse(renderStatusDocument(await statusDocument(liveStatusJsonInput(env, home, noTmux, watcher)))) as Record<string, any>;
}

describe("burrow status: remote terminal off when the watcher is loaded but not running", () => {
  test("default on + spawn-scheduled exit-78 print: the line and the hint print, JSON says available:false", async () => {
    const home = scratchHome();
    const { io, watcher } = darwinWatcher(home, SPAWN_SCHEDULED(home));
    const lines = await human(home, watcher, "on");
    expect(lines).toContain(WATCHER_NOT_RUNNING_LINE);
    expect(lines).toContain("remote terminal off: watcher not running");
    expect(lines).toContain("run: burrow restore");
    const doc = await json(home, watcher, "on");
    expect(doc.remote_terminal).toEqual({ machine_default: "on", available: false, reason: "watcher not running" });
    // Compatibility: installed/loaded keep their meaning; loaded stays true for a loaded job.
    expect(doc.watchdog).toEqual({ installed: false, loaded: true, running: false }); // installed reads the real (throwaway) disk: no plist there
    // The one probe, read-only, and nothing mutating.
    expect(io.queries().every((q) => JSON.stringify(q) === JSON.stringify(watcherProbeArgv("darwin", UID)))).toBe(true);
    expect(io.queries().length).toBeGreaterThan(0);
    expect(io.mutating()).toEqual([]);
  });

  test("default on + running: no line, JSON available:true", async () => {
    const home = scratchHome();
    const { watcher } = darwinWatcher(home, RUNNING(home));
    const lines = await human(home, watcher, "on");
    expect(lines).not.toContain(WATCHER_NOT_RUNNING_LINE);
    expect(lines).not.toContain("run: burrow restore");
    const doc = await json(home, watcher, "on");
    expect(doc.remote_terminal).toEqual({ machine_default: "on", available: true, reason: null });
    expect(doc.watchdog).toEqual({ installed: false, loaded: true, running: true });
  });

  test("default off + not running: no line", async () => {
    const home = scratchHome();
    const { watcher } = darwinWatcher(home, SPAWN_SCHEDULED(home));
    const lines = await human(home, watcher, "off");
    expect(lines).not.toContain(WATCHER_NOT_RUNNING_LINE);
    expect(lines).not.toContain("run: burrow restore");
    const doc = await json(home, watcher, "off");
    expect(doc.remote_terminal).toEqual({ machine_default: "off", available: false, reason: "machine default off" });
    expect(doc.watchdog.running).toBe(false);
  });

  test("a pid line alone counts as running; a job that is not loaded is neither", async () => {
    const home = scratchHome();
    const pidOnly = darwinWatcher(home, { exitCode: 0, stdout: printedJob({ home, state: "spawn scheduled", pid: 77 }) });
    expect(await liveWatchdogState(home, "darwin", noTmux, () => "x", pidOnly.watcher)).toEqual({ installed: true, loaded: true, running: true });
    const absent = darwinWatcher(home, { exitCode: 113, stdout: "" });
    expect(await liveWatchdogState(home, "darwin", noTmux, () => null, absent.watcher)).toEqual({ installed: false, loaded: false, running: false });
  });

  test("the tmux fallback session is a running watcher", async () => {
    const home = scratchHome();
    const { watcher } = darwinWatcher(home, SPAWN_SCHEDULED(home));
    const tmuxYes = { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
    expect((await liveWatchdogState(home, "darwin", tmuxYes, () => "x", watcher)).running).toBe(true);
  });

  test("linux: ActiveState from the shared show probe decides running", async () => {
    const home = scratchHome();
    const show = (active: string) =>
      fakeWatcherIo({
        files: { [unitPath(home)]: "[Unit]\n" },
        systemctlShow: { exitCode: 0, stdout: `FragmentPath=${unitPath(home)}\nNeedDaemonReload=no\nActiveState=${active}\n` },
      });
    const failed = show("activating");
    const w = (io: FakeWatcherIo): WatcherDeps => ({ io, platform: "linux", uid: 1000, accountHome: home });
    expect(await liveWatchdogState(home, "linux", noTmux, () => "x", w(failed))).toEqual({ installed: true, loaded: true, running: false });
    expect(failed.queries()).toEqual([watcherProbeArgv("linux", 1000)!]);
    expect((await liveWatchdogState(home, "linux", noTmux, () => "x", w(show("active")))).running).toBe(true);
  });

  test("a HOME that is not this account's queries nothing", async () => {
    const home = scratchHome();
    const io = fakeWatcherIo({ launchctlPrint: RUNNING(home) });
    const s = await liveWatchdogState(home, "darwin", noTmux, () => null, { io, platform: "darwin", uid: UID, accountHome: "/Users/someone-else" });
    expect(s.running).toBe(false);
    expect(io.calls).toEqual([]);
  });

  test("remoteTerminalState: an older watchdog fake without `running` reads as not running", () => {
    expect(remoteTerminalState("on", { installed: true, loaded: true })).toEqual({ machine_default: "on", available: false, reason: "watcher not running" });
  });
});
