/**
 * A FAKE service manager for the watcher heal (supervisor.ts checkLoadedWatcher
 * / healWatcher, and through them `runRestore` and doctor's `watcher` check).
 *
 * Nothing here spawns a process. `capture` answers `launchctl print` and
 * `systemctl --user show` from what the test scripted; `run` records the
 * mutating calls and exits 0 (or what `runExit` says). `readFile` serves the
 * on-disk unit from `files`. Every argv either method receives is in `calls`,
 * so a test can assert the production label reached ONLY this fake.
 *
 * THE REVIEWER'S SEAM. To drive "restore heals a drifted job" with the guard
 * off (accountHome == home) and still touch nothing real:
 *
 *   const home = "/Users/review-account";              // any path; never read from disk
 *   const io = fakeWatcherIo({
 *     files: { [plistPath(home)]: plistFor(home) },
 *     launchctlPrint: { exitCode: 0, stdout: printedJob({ stdoutPath: "/private/var/folders/x/suite-persist-1/home/.local/state/burrow-watch.log" }) },
 *   });
 *   await runRestore({ ...restoreDeps, watcher: { io, platform: "darwin", uid: 501, accountHome: home } }, home);
 *   // io.mutating() === [["launchctl","bootout","gui/501/technology.milvenan.burrow-watch"],
 *   //                    ["launchctl","bootstrap","gui/501", plistPath(home)]]
 */
import { LAUNCHD_LABEL, SERVICE_NAME, launchdPlist, type SupervisorIo } from "../../src/supervisor.ts";

export interface FakeWatcherIo extends SupervisorIo {
  /** Every argv, capture and run alike, in order. */
  calls: string[][];
  /** Only the argv passed to `run` (the ones that change the service manager). */
  mutating(): string[][];
  /** Only the argv passed to `capture` (read-only queries). */
  queries(): string[][];
}

export function fakeWatcherIo(script: {
  files?: Record<string, string>;
  launchctlPrint?: { stdout: string; exitCode: number };
  systemctlShow?: { stdout: string; exitCode: number };
  runExit?: (argv: string[]) => number;
}): FakeWatcherIo {
  const calls: string[][] = [];
  const kinds: Array<"capture" | "run"> = [];
  return {
    calls,
    mutating: () => calls.filter((_, i) => kinds[i] === "run"),
    queries: () => calls.filter((_, i) => kinds[i] === "capture"),
    mkdirp: () => {},
    writeFile: () => {},
    exists: () => false,
    readFile: (path) => script.files?.[path] ?? null,
    async capture(argv) {
      calls.push(argv);
      kinds.push("capture");
      if (argv[0] === "launchctl" && argv[1] === "print") return script.launchctlPrint ?? { stdout: "", exitCode: 113 };
      if (argv[0] === "systemctl") return script.systemctlShow ?? { stdout: "", exitCode: 1 };
      return { stdout: "", exitCode: 127 };
    },
    async run(argv) {
      calls.push(argv);
      kinds.push("run");
      return { exitCode: script.runExit?.(argv) ?? 0 };
    },
  };
}

export const plistPath = (home: string) => `${home}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`;
export const unitPath = (home: string) => `${home}/.config/systemd/user/${SERVICE_NAME}.service`;
export const logPath = (home: string) => `${home}/.local/state/burrow-watch.log`;

/** The plist `burrow init` writes for `home` (StandardOutPath = logPath(home) with no XDG_STATE_HOME). */
export function plistFor(home: string): string {
  return launchdPlist({
    platform: "darwin",
    home,
    binary: `${home}/.local/bin/burrow`,
    intervalSeconds: 60,
    env: { HOME: home },
  });
}

/** `launchctl print gui/<uid>/<label>` output, in launchd's layout (top-level fields one tab deep). */
export function printedJob(o: {
  uid?: number;
  program?: string;
  stdoutPath?: string;
  stderrPath?: string;
  state?: string;
  lastExitCode?: string;
  home?: string;
  /** A `pid = N` line, as launchd prints for a job with a live process. */
  pid?: number;
}): string {
  const home = o.home ?? "/Users/fake-account";
  const program = o.program ?? `${home}/.local/bin/burrow`;
  const out = o.stdoutPath ?? logPath(home);
  return [
    `gui/${o.uid ?? 501}/${LAUNCHD_LABEL} = {`,
    "\tactive count = 1",
    `\tpath = ${plistPath(home)}`,
    "\ttype = LaunchAgent",
    `\tstate = ${o.state ?? "running"}`,
    ...(o.pid === undefined ? [] : [`\tpid = ${o.pid}`]),
    "",
    `\tprogram = ${program}`,
    "\targuments = {",
    `\t\t${program}`,
    "\t\twatch",
    "\t\t--interval",
    "\t\t60",
    "\t}",
    "",
    `\tstdout path = ${out}`,
    `\tstderr path = ${o.stderrPath ?? out}`,
    "\tenvironment = {",
    `\t\tHOME => ${home}`,
    "\t\tstdout path = /nested/must/not/be/read",
    "\t}",
    "",
    `\tlast exit code = ${o.lastExitCode ?? "(never exited)"}`,
    "}",
    "",
  ].join("\n");
}
