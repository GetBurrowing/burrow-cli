/**
 * THE LOADED WATCHDOG IS THE ONE ON DISK, or restore makes it so.
 *
 * On 15 Dec 2026 rock's technology.milvenan.burrow-watch was loaded with
 * stdout/stderr paths under /private/var/folders/.../suite-persist-*\/home (a
 * test's temp HOME, since deleted), exiting EX_CONFIG 78, while the plist on
 * disk was correct. Every remote terminal on the machine went absent and
 * nothing said why. checkLoadedWatcher compares; healWatcher (from restore)
 * reloads the ON-DISK unit; doctor reports the same comparison read-only.
 *
 * EVERY CASE RUNS AGAINST test/fixtures/fake_watcher_io.ts. Nothing here
 * spawns launchctl or systemctl. The io reaches restore and doctor by
 * injection only (RestoreDeps.watcher, DoctorDeps.watcher); the last block
 * asserts that no command module builds the live one itself.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  LAUNCHD_LABEL,
  SERVICE_NAME,
  checkLoadedWatcher,
  fixCommand,
  healWatcher,
  parseLaunchctlPrint,
  parseWatcherPlist,
  type WatcherDeps,
} from "../src/supervisor.ts";
import { runRestore, type RestoreDeps } from "../src/commands/restore.ts";
import { watcherCheck } from "../src/commands/doctor.ts";
import { fakeWatcherIo, logPath, plistFor, plistPath, printedJob, unitPath, type FakeWatcherIo } from "./fixtures/fake_watcher_io.ts";

const HOME = "/Users/fake-account";
const UID = 501;
const DOMAIN = `gui/${UID}`;
/** rock's 15 Dec stdout path: inside a deleted test HOME. */
const STALE_LOG = "/private/var/folders/xy/T/suite-persist-AbC123/home/.local/state/burrow-watch.log";

const darwin = (io: FakeWatcherIo, accountHome = HOME): WatcherDeps => ({ io, platform: "darwin", uid: UID, accountHome });
const linux = (io: FakeWatcherIo, accountHome = HOME): WatcherDeps => ({ io, platform: "linux", uid: UID, accountHome });

const BOOTOUT_BOOTSTRAP = [
  ["launchctl", "bootout", `${DOMAIN}/${LAUNCHD_LABEL}`],
  ["launchctl", "bootstrap", DOMAIN, plistPath(HOME)],
];

function driftedIo(): FakeWatcherIo {
  return fakeWatcherIo({
    files: { [plistPath(HOME)]: plistFor(HOME) },
    launchctlPrint: { exitCode: 0, stdout: printedJob({ stdoutPath: STALE_LOG, state: "not running", lastExitCode: "78: EX_CONFIG" }) },
  });
}

function matchingIo(): FakeWatcherIo {
  return fakeWatcherIo({
    files: { [plistPath(HOME)]: plistFor(HOME) },
    launchctlPrint: { exitCode: 0, stdout: printedJob({}) },
  });
}

function logger(): { lines: string[]; log: (l: string) => void } {
  const lines: string[] = [];
  return { lines, log: (l) => void lines.push(l) };
}

/** Restore deps with an empty roster: only the watcher half does anything. */
function restoreDeps(watcher: WatcherDeps | undefined, lines: string[]): RestoreDeps {
  return {
    tmux: { env: {}, which: () => "/usr/bin/tmux", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    readRoster: () => null,
    writeRoster: () => {},
    now: () => new Date("2026-12-20T00:00:00.000Z"),
    log: (l) => void lines.push(l),
    ...(watcher === undefined ? {} : { watcher }),
  };
}

describe("parsing", () => {
  test("the fixture plist's paths are the ones init writes", () => {
    expect(parseWatcherPlist(plistFor(HOME))).toEqual({
      program: `${HOME}/.local/bin/burrow`,
      stdoutPath: logPath(HOME),
      stderrPath: logPath(HOME),
    });
  });

  test("launchctl print: top-level fields only, nested dictionaries ignored", () => {
    const job = parseLaunchctlPrint(printedJob({ stdoutPath: STALE_LOG, state: "not running", lastExitCode: "78: EX_CONFIG" }));
    expect(job).toEqual({
      program: `${HOME}/.local/bin/burrow`,
      stdoutPath: STALE_LOG,
      stderrPath: STALE_LOG,
      state: "not running",
      lastExitCode: 78,
      pid: null,
    });
    expect(parseLaunchctlPrint(printedJob({})).lastExitCode).toBeNull();
    expect(parseLaunchctlPrint(printedJob({ pid: 4242 })).pid).toBe(4242);
  });

  test("launchctl print with no `program` field takes the first argument", () => {
    const text = printedJob({}).replace(/^\tprogram = .*\n/m, "");
    expect(parseLaunchctlPrint(text).program).toBe(`${HOME}/.local/bin/burrow`);
  });
});

describe("restore heals (darwin)", () => {
  test("drifted paths: exactly bootout + bootstrap of the ON-DISK plist, and the line is printed", async () => {
    const io = driftedIo();
    const { lines, log } = logger();
    const res = await healWatcher({ ...darwin(io), home: HOME }, log);
    expect(res.healed).toBe(true);
    expect(io.mutating()).toEqual(BOOTOUT_BOOTSTRAP);
    expect(lines).toEqual([`watcher: loaded job pointed at ${STALE_LOG}; re-bootstrapped from ${plistPath(HOME)}`]);
  });

  test("paths match but the job is dead with a non-zero exit: re-bootstrapped", async () => {
    const io = fakeWatcherIo({
      files: { [plistPath(HOME)]: plistFor(HOME) },
      launchctlPrint: { exitCode: 0, stdout: printedJob({ state: "not running", lastExitCode: "78: EX_CONFIG" }) },
    });
    const { lines, log } = logger();
    await healWatcher({ ...darwin(io), home: HOME }, log);
    expect(io.mutating()).toEqual(BOOTOUT_BOOTSTRAP);
    expect(lines).toEqual([`watcher: loaded job pointed at ${logPath(HOME)}; re-bootstrapped from ${plistPath(HOME)}`]);
  });

  test("matching job: zero mutating calls, nothing printed", async () => {
    const io = matchingIo();
    const { lines, log } = logger();
    const res = await healWatcher({ ...darwin(io), home: HOME }, log);
    expect(res.check.kind).toBe("ok");
    expect(io.mutating()).toEqual([]);
    expect(io.queries()).toEqual([["launchctl", "print", `${DOMAIN}/${LAUNCHD_LABEL}`]]);
    expect(lines).toEqual([]);
  });

  test("a running job whose last exit was non-zero is left alone", async () => {
    const io = fakeWatcherIo({
      files: { [plistPath(HOME)]: plistFor(HOME) },
      launchctlPrint: { exitCode: 0, stdout: printedJob({ state: "running", lastExitCode: "1" }) },
    });
    await healWatcher({ ...darwin(io), home: HOME }, () => {});
    expect(io.mutating()).toEqual([]);
  });

  test("not loaded but the plist is present: bootstrap only", async () => {
    const io = fakeWatcherIo({ files: { [plistPath(HOME)]: plistFor(HOME) }, launchctlPrint: { exitCode: 113, stdout: "" } });
    const { lines, log } = logger();
    await healWatcher({ ...darwin(io), home: HOME }, log);
    expect(io.mutating()).toEqual([BOOTOUT_BOOTSTRAP[1]!]);
    expect(lines).toEqual([`watcher: job was not loaded; bootstrapped from ${plistPath(HOME)}`]);
  });

  test("no plist on disk: nothing queried, nothing run", async () => {
    const io = fakeWatcherIo({ launchctlPrint: { exitCode: 0, stdout: printedJob({ stdoutPath: STALE_LOG }) } });
    const res = await healWatcher({ ...darwin(io), home: HOME }, () => {});
    expect(res.check.kind).toBe("no-unit");
    expect(io.calls).toEqual([]);
  });

  test("HOME != accountHome: ZERO calls of any kind (stage 1's guard), and it says why", async () => {
    const io = driftedIo();
    const { lines, log } = logger();
    const res = await healWatcher({ ...darwin(io, "/Users/the-real-account"), home: HOME }, log);
    expect(res.check.kind).toBe("refused");
    expect(io.calls).toEqual([]);
    expect(lines[0]).toStartWith(`watcher: not checked: HOME ${HOME} is not this account's home`);
  });

  test("dry run: says what it would run, runs nothing", async () => {
    const io = driftedIo();
    const { lines, log } = logger();
    await healWatcher({ ...darwin(io), home: HOME }, log, { apply: false });
    expect(io.mutating()).toEqual([]);
    expect(lines[0]).toStartWith(`watcher: would run ${fixCommand(BOOTOUT_BOOTSTRAP)}`);
  });

  test("a failed bootstrap is reported as a failure, not as healed", async () => {
    const io = fakeWatcherIo({
      files: { [plistPath(HOME)]: plistFor(HOME) },
      launchctlPrint: { exitCode: 0, stdout: printedJob({ stdoutPath: STALE_LOG }) },
      runExit: (argv) => (argv[1] === "bootstrap" ? 5 : 0),
    });
    const { lines, log } = logger();
    const res = await healWatcher({ ...darwin(io), home: HOME }, log);
    expect(res.healed).toBe(false);
    expect(lines[0]).toContain("FAILED (exit 5)");
  });
});

describe("restore heals (linux)", () => {
  const show = (fragment: string, reload = "no") => ({
    exitCode: 0,
    stdout: `FragmentPath=${fragment}\nNeedDaemonReload=${reload}\nActiveState=failed\n`,
  });
  const RELOAD_RESTART = [
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "restart", `${SERVICE_NAME}.service`],
  ];

  test("FragmentPath drift: daemon-reload + restart, saying so", async () => {
    const stale = `/tmp/suite-persist-x/home/.config/systemd/user/${SERVICE_NAME}.service`;
    const io = fakeWatcherIo({ files: { [unitPath(HOME)]: "[Unit]\n" }, systemctlShow: show(stale) });
    const { lines, log } = logger();
    await healWatcher({ ...linux(io), home: HOME }, log);
    expect(io.queries()).toEqual([
      ["systemctl", "--user", "show", "-p", "FragmentPath", "-p", "NeedDaemonReload", "-p", "ActiveState", `${SERVICE_NAME}.service`],
    ]);
    expect(io.mutating()).toEqual(RELOAD_RESTART);
    expect(lines).toEqual([`watcher: loaded unit was ${stale} (FragmentPath ${stale}); daemon-reload + restart of ${unitPath(HOME)}`]);
  });

  test("NeedDaemonReload=yes: daemon-reload + restart", async () => {
    const io = fakeWatcherIo({ files: { [unitPath(HOME)]: "[Unit]\n" }, systemctlShow: show(unitPath(HOME), "yes") });
    await healWatcher({ ...linux(io), home: HOME }, () => {});
    expect(io.mutating()).toEqual(RELOAD_RESTART);
  });

  test("matching unit: zero mutating calls", async () => {
    const io = fakeWatcherIo({ files: { [unitPath(HOME)]: "[Unit]\n" }, systemctlShow: show(unitPath(HOME)) });
    await healWatcher({ ...linux(io), home: HOME }, () => {});
    expect(io.mutating()).toEqual([]);
  });

  test("HOME != accountHome: zero calls", async () => {
    const io = fakeWatcherIo({ files: { [unitPath(HOME)]: "[Unit]\n" }, systemctlShow: show("/elsewhere") });
    await healWatcher({ ...linux(io, "/home/real"), home: HOME }, () => {});
    expect(io.calls).toEqual([]);
  });
});

describe("runRestore takes the service manager by injection", () => {
  test("restore heals a drifted job through the INJECTED io and logs the line", async () => {
    const io = driftedIo();
    const lines: string[] = [];
    await runRestore(restoreDeps(darwin(io), lines), HOME);
    // If restore built its own io (liveSupervisorIo), this fake would see nothing.
    expect(io.queries()).toEqual([["launchctl", "print", `${DOMAIN}/${LAUNCHD_LABEL}`]]);
    expect(io.mutating()).toEqual(BOOTOUT_BOOTSTRAP);
    expect(lines).toContain(`watcher: loaded job pointed at ${STALE_LOG}; re-bootstrapped from ${plistPath(HOME)}`);
  });

  test("restore --dry-run reports the drift and runs nothing", async () => {
    const io = driftedIo();
    const lines: string[] = [];
    await runRestore(restoreDeps(darwin(io), lines), HOME, { apply: false });
    expect(io.mutating()).toEqual([]);
    expect(lines.some((l) => l.startsWith("watcher: would run launchctl bootout"))).toBe(true);
  });

  test("restore with a foreign HOME touches nothing", async () => {
    const io = driftedIo();
    const lines: string[] = [];
    await runRestore(restoreDeps(darwin(io, "/Users/the-real-account"), lines), HOME);
    expect(io.calls).toEqual([]);
  });

  test("restore with no watcher deps does not look at the watchdog", async () => {
    const lines: string[] = [];
    await runRestore(restoreDeps(undefined, lines), HOME);
    expect(lines.some((l) => l.startsWith("watcher:"))).toBe(false);
  });

  test("the production label reached ONLY the fake", async () => {
    const io = driftedIo();
    await runRestore(restoreDeps(darwin(io), []), HOME);
    const naming = io.calls.filter((argv) => argv.some((a) => a.includes(LAUNCHD_LABEL)));
    // Every call that named it is one this fake recorded, and there were some.
    // (the bootstrap names it through the plist path).
    expect(naming).toEqual([io.queries()[0]!, ...BOOTOUT_BOOTSTRAP]);
    expect(naming.length).toBe(3);
  });
});

describe("doctor reports read-only", () => {
  test("drift: a failure whose remedy is the exact reload command; nothing run", async () => {
    const io = driftedIo();
    const check = await watcherCheck(darwin(io), HOME);
    expect(check.status).toBe("fail");
    if (check.status !== "fail") return;
    expect(check.remedy).toBe(fixCommand(BOOTOUT_BOOTSTRAP));
    expect(check.consequence[0]).toContain(STALE_LOG);
    expect(io.mutating()).toEqual([]);
  });

  test("matching: pass; foreign HOME: skipped with zero calls", async () => {
    expect((await watcherCheck(darwin(matchingIo()), HOME)).status).toBe("pass");
    const io = driftedIo();
    const skipped = await watcherCheck(darwin(io, "/Users/the-real-account"), HOME);
    expect(skipped.status).toBe("skip");
    expect(io.calls).toEqual([]);
  });

  test("checkLoadedWatcher never runs a mutating command", async () => {
    for (const io of [driftedIo(), matchingIo()]) {
      await checkLoadedWatcher({ ...darwin(io), home: HOME });
      expect(io.mutating()).toEqual([]);
    }
  });
});

describe("no command module builds the live service manager itself", () => {
  // restore and doctor get the io from their deps; only cli.ts wires the live one.
  for (const file of ["src/commands/restore.ts", "src/commands/doctor.ts"]) {
    test(`${file} neither imports nor calls liveSupervisorIo or liveWatcherDeps`, () => {
      const text = readFileSync(resolve(import.meta.dir, "..", file), "utf8");
      const calls = text.match(/\b(?:liveSupervisorIo|liveWatcherDeps)\s*\(/g) ?? [];
      const imports = (text.match(/import\s*\{[^}]*\}\s*from\s*"[^"]*supervisor\.ts"/g) ?? []).filter((i) => /\b(?:liveSupervisorIo|liveWatcherDeps)\b/.test(i));
      expect({ calls, imports }).toEqual({ calls: [], imports: [] });
    });
  }
});
