import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { CLI_REPO_NAME, webUrl, type Env } from "./repo_source.ts";
import { burrowName, envValue, suiteName } from "./env_names.ts";
import { CLI_NAME } from "./version.ts";
import { configEntry, stateBase } from "./paths.ts";
import { legacySupervisorPaths } from "./migrate.ts";

/**
 * Keeping `suite watch` running without anyone remembering to start it.
 *
 * A supervisor you have to discover is a supervisor that is not running on the
 * morning it was needed. So `suite init` installs one: a user-level service on
 * Linux, a LaunchAgent on macOS. Both are unprivileged — nothing here needs
 * root, and nothing here touches a system-wide unit directory.
 *
 * THE PATH CLAUSE IS THE POINT, not boilerplate. A service started by systemd
 * or launchd inherits a minimal PATH — on macOS that excludes Homebrew, which
 * is where tmux lives. A watcher that cannot find tmux resolves every session
 * as absent, and a sweep that finds no sessions reports success. The failure is
 * silent, total, and indistinguishable from a healthy box. This was observed
 * for real over a non-interactive ssh, which has the same minimal PATH: it
 * reported a host as having no agent sessions while that host was running two.
 */

export type SupervisorKind = "systemd" | "launchd" | "tmux" | "unsupported";

/**
 * Whether a LaunchAgent can actually be started right now.
 *
 * A LaunchAgent lives in the per-user GUI (Aqua) domain. Over SSH with nobody
 * logged in at the console there IS no such domain — `launchctl managername`
 * answers "Background", and every bootstrap fails: gui/<uid> with 125 "Domain
 * does not support specified action", user/<uid> with 5, legacy load with 134.
 * The plist is still worth writing (it loads at the next GUI login), but the
 * machine is not supervised until then, and saying otherwise would be a lie
 * told to an operator who then stops watching.
 */
export function launchdBootstrappable(managerName: string): boolean {
  return managerName.trim() === "Aqua";
}

export interface SupervisorInput {
  platform: NodeJS.Platform;
  home: string;
  /** PATH of the process installing the unit. See servicePath. */
  inheritedPath?: string;
  /** Locale of the installing process. See serviceLocale — this is load-bearing. */
  inheritedLocale?: string;
  /** Absolute path to the suite executable. Never a bare name — see above. */
  binary: string;
  /** Seconds between sweeps. */
  intervalSeconds: number;
  /**
   * The environment whose SUITE_GITHUB_OWNER names the repo in the unit's
   * `Documentation=` line. Defaults to the process environment.
   */
  env?: Env;
  /**
   * The home directory of the account this process runs as. Defaults to
   * {@link passwdHome} (the user database, never $HOME). See {@link activationAllowed}: a unit rendered
   * under any other home is written but never loaded.
   */
  accountHome?: string;
}

/** A path with symlinks resolved; the path itself when it cannot be resolved (it does not exist). */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path.replace(/\/+$/, "") || "/";
  }
}

let passwdHomeMemo: { value: string | null } | null = null;

/**
 * This uid's home from the user database, NEVER from $HOME.
 *
 * NOT `os.userInfo().homedir`: under Bun that returns $HOME (and `username`
 * returns $USER), measured on rock 2026-12-20 with `HOME=/nonexistent bun -e`.
 * A guard that compares HOME with something derived from HOME always passes.
 * `id -un` asks getpwuid for the name; `~name` (a NAMED tilde, unlike bare
 * `~`) is expanded by sh through getpwnam. Read once per process. Null when
 * either step fails, which the guard treats as a refusal.
 */
export function passwdHome(): string | null {
  if (passwdHomeMemo !== null) return passwdHomeMemo.value;
  let value: string | null = null;
  try {
    const env = { PATH: "/usr/bin:/bin" };
    const name = Bun.spawnSync(["id", "-un"], { env, stdout: "pipe", stderr: "ignore" }).stdout.toString().trim();
    if (/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(name)) {
      const home = Bun.spawnSync(["/bin/sh", "-c", `printf %s ~${name}`], { env, stdout: "pipe", stderr: "ignore" }).stdout.toString();
      if (home.startsWith("/")) value = home;
    }
  } catch {
    value = null;
  }
  passwdHomeMemo = { value };
  return value;
}

/** The account's own home: `input.accountHome`, else {@link passwdHome}. Null when unknowable. */
export function accountHomeOf(input: { accountHome?: string }): string | null {
  return input.accountHome !== undefined ? input.accountHome : passwdHome();
}

/**
 * Why activation is refused for this input, or null when it is allowed.
 *
 * THE INVARIANT: a unit rendered under one HOME is never loaded into a service
 * manager domain that belongs to another. launchd's `gui/<uid>` and systemd's
 * user manager are keyed by uid (and XDG_RUNTIME_DIR), not by HOME, so a run
 * with a throwaway HOME (a test, a script, a sudo-ish env) that bootstraps the
 * watchdog replaces THIS ACCOUNT'S real job with one whose paths point into a
 * folder that is about to be deleted. On 15 Dec 2026 that left rock's
 * burrow-watch loaded with temp-HOME paths, exiting EX_CONFIG 78, and every
 * remote terminal on the machine went absent. Files are still written (they
 * belong to that HOME); nothing is booted out, bootstrapped, enabled or
 * reloaded.
 */
export function activationRefusal(input: { home: string; accountHome?: string }): string | null {
  const account = accountHomeOf(input);
  if (account === null || account === "") return `HOME ${input.home} cannot be compared with this account's home (it is unknown)`;
  if (canonicalPath(input.home) === canonicalPath(account)) return null;
  return `HOME ${input.home} is not this account's home (${account})`;
}

/** True when a unit rendered for `input.home` may be loaded into this account's service manager. */
export function activationAllowed(input: { home: string; accountHome?: string }): boolean {
  return activationRefusal(input) === null;
}

export interface SupervisorPlan {
  kind: SupervisorKind;
  /** Where the unit is written. Empty when unsupported. */
  path: string;
  /** Unit file contents. Empty when unsupported. */
  contents: string;
  /** Commands that make it live, in order. */
  activate: string[][];
  /** Shown to the operator; the reason when unsupported. */
  summary: string;
  /**
   * Headless fallback, used when `activate` cannot work in this context.
   * On macOS with no GUI session this is the only thing that actually runs —
   * and it is the same mechanism already keeping the agents on that box alive.
   */
  fallback?: { argv: string[][]; summary: string };
  /**
   * Asks the service manager whether the watchdog is ALREADY loaded (exit 0:
   * yes). Read-only. A failed activation with the unit loaded is not a reason
   * to start the tmux fallback beside it: that is how a machine ends up with
   * two watchdogs.
   */
  loadedProbe?: string[];
  /**
   * Set when {@link activationAllowed} refuses this input: the unit is written
   * and NOTHING is run, not activate, not the probe, not the tmux fallback
   * (the default tmux socket is keyed by uid too).
   */
  notActivated?: string;
}

/** Detached tmux session running the watcher; survives logout, needs no GUI. */
export function tmuxSupervisorArgv(binary: string, intervalSeconds: number): string[][] {
  return [
    ["tmux", "kill-session", "-t", SERVICE_NAME],
    [
      "tmux",
      "new-session",
      "-d",
      "-s",
      SERVICE_NAME,
      "-e",
      `${SUPERVISED_ENV_BURROW}=1`,
      "-e",
      `${SUPERVISED_ENV}=1`,
      "-e",
      `LANG=${serviceLocale(process.env.LANG)}`,
      binary,
      "watch",
      "--interval",
      String(intervalSeconds),
    ],
  ];
}

/**
 * The watchdog unit (systemd) and tmux fallback session. The 0.8 `suite-watch`
 * is swapped for it once, by migrate.ts, which stops the old one before it
 * starts this one: the two never run at once.
 */
export const SERVICE_NAME = "burrow-watch";

/**
 * Set in the unit, read by the command.
 *
 * `suite watch` installs its own service so no separate setup step exists to
 * forget. The service then runs `suite watch` — which would install it again,
 * every restart, forever. This variable is how the process knows it IS the
 * daemon and should get on with sweeping rather than re-installing itself.
 */
export const SUPERVISED_ENV = suiteName("WATCH_SUPERVISED");

/**
 * The marker is written under BOTH names: the BURROW one so this CLI's own
 * read does not report a deprecation for a value it wrote itself, the SUITE one
 * so an older `suite` binary the unit happens to run still sees it.
 */
export const SUPERVISED_ENV_BURROW = burrowName("WATCH_SUPERVISED");

/** Is this process the supervised daemon? Reads BURROW_ then SUITE_WATCH_SUPERVISED. */
export const isSupervised = (env: Record<string, string | undefined>): boolean =>
  envValue(env, "WATCH_SUPERVISED") === "1";

/**
 * Self-imposed ceiling, in bytes.
 *
 * systemd enforces MemoryMax for us; launchd offers no hard memory cap at all,
 * so on macOS this in-process check IS the limit rather than a backstop. Either
 * way the process exits and is restarted clean, which turns an unbounded leak
 * into a bounded restart. Stated rather than assumed: the two platforms are NOT
 * equally protected by the unit files alone.
 */
export const RSS_CEILING_BYTES = 512 * 1024 * 1024;
export const LAUNCHD_LABEL = "technology.milvenan.burrow-watch";

/**
 * PATH given to the service.
 *
 * Homebrew's two prefixes are listed explicitly (Apple silicon and Intel)
 * because the whole failure mode this guards against is a PATH that lacks
 * them. `~/.local/bin` carries the suite install itself.
 */
export function servicePath(home: string, inherited?: string): string {
  // The INHERITED PATH goes first and is the important half. The operator's own
  // shell is live proof of where their tools actually are; a hardcoded list is
  // a guess. Guessing failed for real here — a Linux box had tmux under
  // Linuxbrew at /home/linuxbrew/.linuxbrew/bin, which no plausible default
  // list contained, and the service died on every sweep.
  const dirs = [
    ...(inherited ? inherited.split(":") : []),
    `${home}/.local/bin`,
    "/home/linuxbrew/.linuxbrew/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return [...new Set(dirs.filter((d) => d !== ""))].join(":");
}

/**
 * Optional environment file, sourced only if the operator created it.
 *
 * Credentials never go in the unit: a systemd unit is world-readable and a
 * LaunchAgent plist is readable by anything running as the user. The env file
 * is the operator's to create and chmod; its absence must not stop the service
 * from starting, which is why systemd gets the `-` prefix and launchd is given
 * no reference to it at all.
 */
/**
 * Locale for the service, and it is NOT cosmetic.
 *
 * With no locale set, tmux substitutes the TAB in `-F` format output with an
 * underscore. Every parser in this CLI splits those rows on tab, so they all
 * yield nothing — `list-panes` appears to return no sessions, the sweep finds
 * nothing to do, and the watchdog reports a clean box forever. Measured on a
 * real host: byte 23 of the same command is 9 under a normal shell and 95 under
 * `env -i`, and setting either LANG or LC_ALL restores it.
 *
 * launchd and systemd both hand a service a minimal environment with no locale,
 * so a supervisor installed without this is silently blind from the moment it
 * starts — which is the exact failure it exists to catch.
 */
export function serviceLocale(inherited?: string): string {
  return inherited && inherited !== "" && inherited !== "C" && inherited !== "POSIX"
    ? inherited
    : "en_US.UTF-8";
}

/** `<state>/<name>.log`: a service's log, beside the burrow state directory rather than in it. */
export function serviceLogPath(home: string, name: string, env: Record<string, string | undefined> = process.env): string {
  return `${stateBase({ ...env, HOME: home === "" ? "/" : home })}/${name}.log`;
}

/** `<config>/burrow/watch.env`. `home` wins over env.HOME; the XDG variables come from `env`. */
export function envFilePath(home: string, env: Record<string, string | undefined> = process.env): string {
  return configEntry("watch.env", { ...env, HOME: home === "" ? "/" : home });
}

/**
 * In both units: a stop kills the unit's main process and nothing else. The
 * default (control-group) kills the whole cgroup, and a tmux server started
 * from a unit lives in that unit's cgroup.
 */
export const KILL_MODE_LINE = "KillMode=process";

export function systemdUnit(input: SupervisorInput): string {
  return `[Unit]
Description=Burrow agent session watchdog
Documentation=${webUrl(CLI_REPO_NAME, input.env)}
After=default.target

[Service]
Type=simple
Environment=PATH=${servicePath(input.home, input.inheritedPath)}
Environment=HOME=${input.home}
Environment=LANG=${serviceLocale(input.inheritedLocale)}
Environment=${SUPERVISED_ENV_BURROW}=1
Environment=${SUPERVISED_ENV}=1
EnvironmentFile=-${envFilePath(input.home, input.env)}
ExecStart=${input.binary} watch --interval ${input.intervalSeconds}
Restart=always
RestartSec=30
# Stopping the watchdog stops the watchdog and nothing else. The default
# (control-group) kills every process in the unit's cgroup, and a tmux server
# the sweep happened to start lives there: one systemctl stop would take
# every agent on the host down with it.
${KILL_MODE_LINE}

# A watchdog must be incapable of harming the host it watches. Without these a
# leak in the sweep is indistinguishable from a leak anywhere else on the box,
# and the operator finds out by power-cycling. The cap is generous next to a
# healthy sweep (~110MB) and far below anything that could hurt a host.
MemoryMax=512M
MemorySwapMax=0
CPUQuota=25%

[Install]
WantedBy=default.target
`;
}

export function launchdPlist(input: SupervisorInput): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${input.binary}</string>
    <string>watch</string>
    <string>--interval</string>
    <string>${input.intervalSeconds}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${servicePath(input.home, input.inheritedPath)}</string>
    <key>HOME</key><string>${input.home}</string>
    <key>LANG</key><string>${serviceLocale(input.inheritedLocale)}</string>
    <key>${SUPERVISED_ENV_BURROW}</key><string>1</string>
    <key>${SUPERVISED_ENV}</key><string>1</string>
  </dict>
  <key>Nice</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${serviceLogPath(input.home, SERVICE_NAME, input.env)}</string>
  <key>StandardErrorPath</key><string>${serviceLogPath(input.home, SERVICE_NAME, input.env)}</string>
</dict>
</plist>
`;
}

/**
 * What installing the supervisor on this machine involves.
 *
 * Unsupported is a first-class outcome, not a failure: a container with neither
 * init system is a legitimate place to run the CLI, and `init` must not fail
 * there. The operator is told plainly that nothing is watching.
 */
export function supervisorPlan(input: SupervisorInput): SupervisorPlan {
  if (input.platform === "darwin") {
    const path = `${input.home}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`;
    return {
      kind: "launchd",
      path,
      contents: launchdPlist(input),
      // `bootout` first so a re-run replaces cleanly rather than erroring on an
      // already-loaded label; it is allowed to fail on the first install.
      activate: [
        ["launchctl", "bootout", `gui/${process.getuid?.() ?? 501}/${LAUNCHD_LABEL}`],
        ["launchctl", "bootstrap", `gui/${process.getuid?.() ?? 501}`, path],
      ],
      summary: `LaunchAgent ${LAUNCHD_LABEL}`,
      ...refusalOf(input),
      loadedProbe: ["launchctl", "print", `gui/${process.getuid?.() ?? 501}/${LAUNCHD_LABEL}`],
      fallback: {
        argv: tmuxSupervisorArgv(input.binary, input.intervalSeconds),
        summary: `tmux session ${SERVICE_NAME} (no GUI session; LaunchAgent will also load at next login)`,
      },
    };
  }
  if (input.platform === "linux") {
    const path = `${input.home}/.config/systemd/user/${SERVICE_NAME}.service`;
    return {
      kind: "systemd",
      path,
      contents: systemdUnit(input),
      activate: [
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "--now", `${SERVICE_NAME}.service`],
      ],
      summary: `systemd user service ${SERVICE_NAME}.service`,
      ...refusalOf(input),
      loadedProbe: ["systemctl", "--user", "is-active", "--quiet", `${SERVICE_NAME}.service`],
      // Not every Linux has a user systemd instance — containers, Alpine, WSL
      // without systemd, a box with no user session bus. Without this, those
      // hosts write a unit that never starts and get NO supervision at all,
      // while macOS (which has the same problem for a different reason) falls
      // back fine. Same escape hatch for both.
      fallback: {
        argv: tmuxSupervisorArgv(input.binary, input.intervalSeconds),
        summary: `tmux session ${SERVICE_NAME} (no user systemd; unit written for when there is one)`,
      },
    };
  }
  return {
    kind: "unsupported",
    path: "",
    contents: "",
    activate: [],
    summary: `no supported service manager on ${input.platform}; run "${CLI_NAME} watch" yourself`,
  };
}

function refusalOf(input: SupervisorInput): { notActivated?: string } {
  const reason = activationRefusal(input);
  return reason === null ? {} : { notActivated: `written, not activated: ${reason}` };
}

export interface SupervisorIo {
  mkdirp(dir: string): void;
  writeFile(path: string, contents: string): void;
  run(argv: string[]): Promise<{ exitCode: number }>;
  /**
   * Whether a path exists. Used for one question: is a pre-0.9 unit or plist
   * still installed? An io without it (a test's fake) is taken to have none.
   */
  exists?(path: string): boolean;
  /**
   * Run a READ-ONLY query and collect its stdout (`launchctl print`,
   * `systemctl --user show`). Used by {@link checkLoadedWatcher} only. An io
   * without it cannot inspect the loaded job, and the check says so.
   */
  capture?(argv: string[]): Promise<{ stdout: string; exitCode: number }>;
  /** A file's text, or null when it cannot be read. Used to read the on-disk unit. */
  readFile?(path: string): string | null;
}

export interface SupervisorResult {
  kind: SupervisorKind;
  installed: boolean;
  summary: string;
  /**
   * True when nothing was written because the 0.8 unit is still installed and
   * migrate.ts has not swapped it yet. Not "not running": the old one may be.
   */
  deferred?: boolean;
}

/**
 * The pre-0.9 unit or plist this plan's kind would sit beside, when it is
 * still installed. While it is, installing ours would run two watchdogs (or,
 * for launchd, load two at the next login), so the swap is left to
 * migrate.ts, which stops the old one first.
 */
function legacyStillInstalled(io: SupervisorIo, kind: SupervisorKind, unitPath: string, which: "watch" | "agents"): string | null {
  if (io.exists === undefined || (kind !== "systemd" && kind !== "launchd")) return null;
  // Every unit path this module writes is `<home>/.config/systemd/user/...` or `<home>/Library/LaunchAgents/...`.
  const marker = kind === "launchd" ? "/Library/LaunchAgents/" : "/.config/systemd/user/";
  const at = unitPath.indexOf(marker);
  if (at < 0) return null;
  const legacy = legacySupervisorPaths(kind === "launchd" ? "darwin" : "linux", unitPath.slice(0, at))[which];
  return legacy !== null && io.exists(legacy) ? legacy : null;
}

/**
 * Write the unit and make it live. Idempotent: `init` is re-runnable, so this
 * overwrites its own unit and re-activates rather than detecting and skipping.
 *
 * Activation failure is reported, never thrown. A box where the service manager
 * refuses (no user session bus, an unusual container) still gets a working CLI
 * and an operator who has been told the watchdog is not running — which is the
 * honest outcome, and better than an init that aborts halfway.
 */
export async function installSupervisor(
  io: SupervisorIo,
  plan: SupervisorPlan,
): Promise<SupervisorResult> {
  if (plan.kind === "unsupported") {
    return { kind: plan.kind, installed: false, summary: plan.summary };
  }
  const legacy = legacyStillInstalled(io, plan.kind, plan.path, "watch");
  if (legacy !== null) {
    return {
      kind: plan.kind,
      installed: false,
      deferred: true,
      summary: `${legacy} is still installed; the next burrow run outside the watch daemon swaps it for ${plan.summary}`,
    };
  }
  const dir = plan.path.slice(0, plan.path.lastIndexOf("/"));
  io.mkdirp(dir);
  io.writeFile(plan.path, plan.contents);
  if (plan.notActivated !== undefined) {
    return { kind: plan.kind, installed: false, summary: plan.notActivated };
  }

  let ok = true;
  for (const [index, argv] of plan.activate.entries()) {
    const { exitCode } = await io.run(argv);
    // The first launchd step is a teardown of a possibly-absent label; only a
    // later step failing means the service did not come up.
    const teardown = plan.kind === "launchd" && index === 0;
    if (exitCode !== 0 && !teardown) ok = false;
  }
  // ONE WATCHDOG. The service manager now runs it, so a tmux fallback an
  // earlier install started (its bootstrap failed then) must go, or both run.
  if (ok) {
    const removed = await removeFallbackSession(io);
    return { kind: plan.kind, installed: ok, summary: removed ? `${plan.summary} (replaced the ${SERVICE_NAME} tmux fallback)` : plan.summary };
  }

  // Activation failed, but the unit may still be loaded (a LaunchAgent loaded
  // at login, and an install from a context whose bootout and bootstrap both
  // fail). Then it IS running: no fallback beside it.
  if (plan.loadedProbe !== undefined && (await runQuietly(io, plan.loadedProbe)) === 0) {
    const removed = await removeFallbackSession(io);
    return {
      kind: plan.kind,
      installed: true,
      summary: `${plan.summary} (already loaded${removed ? `; replaced the ${SERVICE_NAME} tmux fallback` : ""})`,
    };
  }

  // Activation failed. Rather than report a machine as supervised when nothing
  // is running, try the headless fallback and say which one actually took.
  if (plan.fallback) {
    let fb = true;
    for (const [index, argv] of plan.fallback.argv.entries()) {
      const { exitCode } = await io.run(argv);
      if (exitCode !== 0 && index !== 0) fb = false; // first is a teardown
    }
    if (fb) return { kind: "tmux", installed: true, summary: plan.fallback.summary };
  }
  return { kind: plan.kind, installed: false, summary: `${plan.summary} — written but not started` };
}

/** Run one command; a spawn that throws (the tool is absent) reads as a failure. */
async function runQuietly(io: SupervisorIo, argv: string[]): Promise<number> {
  try {
    return (await io.run(argv)).exitCode;
  } catch {
    return 127;
  }
}

/** Remove the `burrow-watch` tmux fallback session if it exists. True when one was removed. */
async function removeFallbackSession(io: SupervisorIo): Promise<boolean> {
  if ((await runQuietly(io, ["tmux", "has-session", "-t", `=${SERVICE_NAME}`])) !== 0) return false;
  return (await runQuietly(io, ["tmux", "kill-session", "-t", `=${SERVICE_NAME}`])) === 0;
}

/** Where install.sh puts the burrow executable, and so what every unit invokes. */
export function installedBinary(home: string): string {
  return `${home}/.local/bin/burrow`;
}

/**
 * The legacy mapping, and the only place a `suite` executable is named: a
 * path whose basename is exactly `suite` (the 0.8 binary, and the alias 0.8-0.9
 * installed, e.g. ~/.local/bin/suite) maps to its sibling `burrow`. Anything else
 * is returned unchanged.
 */
export function burrowBinaryFor(binary: string): string {
  const slash = binary.lastIndexOf("/");
  if (binary.slice(slash + 1) !== "suite") return binary;
  return `${binary.slice(0, slash + 1)}burrow`;
}

/**
 * Whether `path` names a regular file this process may execute. Follows
 * symlinks (a per-home `~/.local/bin/burrow` link to the image's launcher
 * counts), so a dangling link is NOT executable. Never throws.
 */
export function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export interface SelfBinaryDeps {
  /** The executable check. Defaults to {@link isExecutableFile}; injected so unit tests stay pure. */
  isExecutable?: (path: string) => boolean;
}

/** The env var the rendered launcher (bin/burrow.template) exports: its own absolute path. */
export const BURROW_SELF_ENV = "BURROW_SELF";

/**
 * Absolute path of the running burrow executable, for baking into a unit and
 * into the Claude channel entry (`<this> channel-run -- bun <index>`).
 *
 * A service gets a minimal PATH, so a bare `burrow` fails to start with
 * nothing useful in the log. Candidates, in order:
 *
 *   (a) `argv[1]` when it is absolute and ends `/burrow` (a source checkout's
 *       bin); one ending `/suite` maps to its `burrow` sibling. Unchanged.
 *   (b) `BURROW_SELF`, which the installed launcher renders to its own final
 *       path, when absolute and executable. Under the launcher `argv[1]` is
 *       `<lib>/src/cli.ts`, so (a) never matches an installed CLI.
 *   (c) the default install location `~/.local/bin/burrow`, when executable.
 *   (d) the first absolute `PATH` entry holding an executable `burrow`.
 *   (e) otherwise THROW, naming every candidate tried.
 *
 * 0.26.0 returned (c) unconditionally. An image that installs the launcher
 * elsewhere (XDG_BIN_HOME=/usr/local/bin) then baked a path that does not
 * exist into every channel entry, and Claude could not spawn the channel.
 * A path that fails the executable check is never returned.
 */
export function resolveSelfBinary(
  env: Record<string, string | undefined>,
  argv: string[],
  deps: SelfBinaryDeps = {},
): string {
  const isExecutable = deps.isExecutable ?? isExecutableFile;
  const self = argv[1];
  if (self && self.startsWith("/")) {
    if (self.endsWith("/burrow")) return self;
    if (self.endsWith("/suite")) return burrowBinaryFor(self);
  }
  const tried: string[] = [];
  const consider = (label: string, path: string | undefined): string | null => {
    if (path === undefined || path === "") return null;
    if (!path.startsWith("/")) {
      tried.push(`${label} ${path} (not absolute)`);
      return null;
    }
    if (isExecutable(path)) return path;
    tried.push(`${label} ${path} (missing or not executable)`);
    return null;
  };
  const fromEnv = consider(BURROW_SELF_ENV, env[BURROW_SELF_ENV]);
  if (fromEnv !== null) return fromEnv;
  const home = env.HOME ?? "";
  if (home !== "") {
    const installed = consider("install location", installedBinary(home));
    if (installed !== null) return installed;
  }
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!dir.startsWith("/")) continue;
    const found = consider("PATH", `${dir.replace(/\/+$/, "")}/burrow`);
    if (found !== null) return found;
  }
  if (self) tried.unshift(`argv[1] ${self} (not an absolute burrow executable)`);
  if (home === "") tried.push("install location (HOME is not set)");
  throw new Error(
    `cannot find the burrow executable to run (tried: ${tried.length > 0 ? tried.join("; ") : "nothing"}). ` +
      `Reinstall the CLI, or put burrow on PATH.`,
  );
}

/**
 * Read `KEY=value` pairs from the optional watch env file.
 *
 * systemd can source this itself via EnvironmentFile; launchd has NO such
 * mechanism, and the only launchd-native alternative is embedding the value in
 * the plist — a file readable by anything running as that user. Reading it in
 * the process keeps the credential in one 0600 file and behaves identically on
 * both platforms, which is the whole point of the CLI being portable.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Telemetry credential, from the environment if present, else the env file.
 * Absent is fine — telemetry is optional and detection still works without it.
 */
export function readTelemetryAuth(
  env: Record<string, string | undefined>,
  readFile: (p: string) => string | null,
): string | null {
  const direct = envValue(env, "TELEMETRY_AUTH");
  if (direct) return direct;
  const contents = readFile(envFilePath(env.HOME ?? "", env));
  if (contents === null) return null;
  // The env file is read with the same precedence as the environment: a
  // BURROW_TELEMETRY_AUTH line wins, a SUITE_ one still works.
  return envValue(parseEnvFile(contents), "TELEMETRY_AUTH") ?? null;
}

/** The real filesystem and service manager. */
export function liveSupervisorIo(): SupervisorIo {
  return {
    mkdirp: (dir) => void mkdirSync(dir, { recursive: true }),
    writeFile: (path, contents) => void writeFileSync(path, contents),
    exists: (path) => existsSync(path),
    async run(argv) {
      const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
      return { exitCode: await proc.exited };
    },
    async capture(argv) {
      const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
      const stdout = await new Response(proc.stdout).text();
      return { stdout, exitCode: await proc.exited };
    },
    readFile(path) {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Is the LOADED watchdog the one on disk? (doctor reports, restore heals)    */
/* ------------------------------------------------------------------------- */

/**
 * What {@link checkLoadedWatcher} and {@link healWatcher} need besides HOME.
 * `io` is ALWAYS injected: the commands take it from their deps, and only
 * cli.ts builds the live one ({@link liveWatcherDeps}). A test or a reviewer
 * drives the whole path with a fake `capture`/`run` and nothing is spawned.
 */
export interface WatcherDeps {
  io: SupervisorIo;
  platform: NodeJS.Platform;
  /** The uid whose launchd domain is `gui/<uid>`. */
  uid: number;
  /** As {@link SupervisorInput.accountHome}: defaults to the user database. */
  accountHome?: string;
}

export interface WatcherInput extends WatcherDeps {
  home: string;
}

/** The live wiring. Built in cli.ts only, never inside a command. */
export function liveWatcherDeps(): WatcherDeps {
  return { io: liveSupervisorIo(), platform: process.platform, uid: process.getuid?.() ?? 501 };
}

/** The fields of `launchctl print gui/<uid>/<label>` that say what is actually loaded. */
export interface LoadedLaunchdJob {
  program: string | null;
  stdoutPath: string | null;
  stderrPath: string | null;
  state: string | null;
  /** Null when it never exited or the field is absent. */
  lastExitCode: number | null;
  /** The running process's pid (`pid = N`), or null when none is running. */
  pid: number | null;
}

/**
 * Parse `launchctl print`. Top-level fields are ONE tab deep (`\tkey = value`);
 * nested dictionaries (environment, endpoints) are deeper and ignored. When
 * there is no `program` field, the first entry of `arguments` is the program.
 */
export function parseLaunchctlPrint(text: string): LoadedLaunchdJob {
  const fields = new Map<string, string>();
  let firstArgument: string | null = null;
  let inArguments = false;
  for (const line of text.split("\n")) {
    if (inArguments) {
      const arg = /^\t\t(\S.*)$/.exec(line);
      if (arg && firstArgument === null) firstArgument = arg[1]!.trim();
      if (/^\t\}/.test(line)) inArguments = false;
      continue;
    }
    const m = /^\t([a-z][a-z ]*?) = (.*)$/.exec(line);
    if (!m) continue;
    if (m[1] === "arguments" && m[2]!.trim() === "{") {
      inArguments = true;
      continue;
    }
    if (!fields.has(m[1]!)) fields.set(m[1]!, m[2]!.trim());
  }
  const code = /^(-?\d+)/.exec(fields.get("last exit code") ?? "");
  const pid = /^(\d+)$/.exec(fields.get("pid") ?? "");
  return {
    program: fields.get("program") ?? firstArgument,
    stdoutPath: fields.get("stdout path") ?? null,
    stderrPath: fields.get("stderr path") ?? null,
    state: fields.get("state") ?? null,
    lastExitCode: code ? Number(code[1]) : null,
    pid: pid ? Number(pid[1]) : null,
  };
}

function xmlText(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** ProgramArguments[0], StandardOutPath and StandardErrorPath of an XML plist. */
export function parseWatcherPlist(text: string): { program: string | null; stdoutPath: string | null; stderrPath: string | null } {
  const program = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(text);
  const out = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
  const err = /<key>StandardErrorPath<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
  return {
    program: program ? xmlText(program[1]!) : null,
    stdoutPath: out ? xmlText(out[1]!) : null,
    stderrPath: err ? xmlText(err[1]!) : null,
  };
}

/** `systemctl --user show -p ...` as a map. */
export function parseSystemctlShow(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

export type WatcherCheck =
  /** No service manager this module drives. */
  | { kind: "unsupported"; reason: string }
  /** {@link activationRefusal}: a foreign HOME. Nothing was queried. */
  | { kind: "refused"; reason: string }
  /** No unit on disk: nothing to compare with (`burrow init` writes one). */
  | { kind: "no-unit"; unitPath: string }
  /** The io cannot query the service manager. */
  | { kind: "unknown"; unitPath: string; reason: string }
  | { kind: "ok"; unitPath: string; detail: string }
  /**
   * The loaded job is not the unit on disk, or it is dead, or it is not loaded.
   * `fix` is the exact sequence that reloads the ON-DISK unit; `line` is the
   * sentence restore prints after running it.
   */
  | { kind: "drift"; unitPath: string; reason: string; fix: string[][]; line: string };

/**
 * THE read-only query of what the service manager has loaded for the
 * watchdog, or null where there is none. The one definition: the loaded-job
 * check below and `burrow status` ({@link probeWatcher}) both ask through it.
 * `launchctl print` exits 0 for any LOADED job, running or not (rock, 15 Dec
 * 2026: `state = spawn scheduled`, `last exit code = 78`, exit 0), so its
 * output is parsed, never just its exit code.
 */
export function watcherProbeArgv(platform: NodeJS.Platform, uid: number): string[] | null {
  if (platform === "darwin") return ["launchctl", "print", `gui/${uid}/${LAUNCHD_LABEL}`];
  if (platform === "linux") {
    return ["systemctl", "--user", "show", "-p", "FragmentPath", "-p", "NeedDaemonReload", "-p", "ActiveState", `${SERVICE_NAME}.service`];
  }
  return null;
}

/**
 * Is the watchdog loaded, and is it RUNNING? From {@link watcherProbeArgv}'s
 * output: on darwin `state = running` or a `pid = N` line
 * ({@link parseLaunchctlPrint}); on linux `ActiveState=active` (what
 * `systemctl --user is-active` reports) with loaded = a FragmentPath.
 * READ-ONLY, never heals. Null when nothing was (or could be) asked: an
 * unsupported platform, a HOME {@link activationRefusal} refuses (the
 * `gui/<uid>` domain is not that HOME's), an io without `capture`, or a
 * query that threw.
 */
export async function probeWatcher(input: WatcherInput): Promise<{ loaded: boolean; running: boolean } | null> {
  const argv = watcherProbeArgv(input.platform, input.uid);
  if (argv === null || activationRefusal(input) !== null || input.io.capture === undefined) return null;
  let out: { stdout: string; exitCode: number };
  try {
    out = await input.io.capture(argv);
  } catch {
    return null;
  }
  if (input.platform === "darwin") {
    if (out.exitCode !== 0) return { loaded: false, running: false };
    const job = parseLaunchctlPrint(out.stdout);
    return { loaded: true, running: job.state === "running" || job.pid !== null };
  }
  if (out.exitCode !== 0) return { loaded: false, running: false };
  const props = parseSystemctlShow(out.stdout);
  return { loaded: (props.FragmentPath ?? "") !== "", running: props.ActiveState === "active" };
}

/** A shell-ready rendering of `fix`, for doctor's remedy. */
export function fixCommand(fix: string[][]): string {
  return fix.map((argv) => argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ")).join(" && ");
}

/**
 * Compare what the service manager has LOADED for the watchdog with the unit
 * on disk under `input.home`. READ-ONLY: the only commands run are
 * `launchctl print` / `systemctl --user show`, through `input.io.capture`.
 *
 * Goes through {@link activationRefusal} FIRST: for a HOME that is not this
 * account's, the domain is not that HOME's, so nothing is even queried.
 */
export async function checkLoadedWatcher(input: WatcherInput): Promise<WatcherCheck> {
  if (input.platform !== "darwin" && input.platform !== "linux") {
    return { kind: "unsupported", reason: `no supported service manager on ${input.platform}` };
  }
  const refusal = activationRefusal(input);
  if (refusal !== null) return { kind: "refused", reason: refusal };
  const { io } = input;
  const unitPath =
    input.platform === "darwin"
      ? `${input.home}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`
      : `${input.home}/.config/systemd/user/${SERVICE_NAME}.service`;
  const onDisk = io.readFile?.(unitPath) ?? null;
  if (onDisk === null) return { kind: "no-unit", unitPath };
  if (io.capture === undefined) return { kind: "unknown", unitPath, reason: "this io cannot query the service manager" };

  if (input.platform === "darwin") {
    const domain = `gui/${input.uid}`;
    const fix = [
      ["launchctl", "bootout", `${domain}/${LAUNCHD_LABEL}`],
      ["launchctl", "bootstrap", domain, unitPath],
    ];
    let printed: { stdout: string; exitCode: number };
    try {
      printed = await io.capture(watcherProbeArgv("darwin", input.uid)!);
    } catch (err) {
      return { kind: "unknown", unitPath, reason: `launchctl print failed: ${(err as Error).message}` };
    }
    if (printed.exitCode !== 0) {
      return {
        kind: "drift",
        unitPath,
        reason: `${LAUNCHD_LABEL} is not loaded`,
        fix: [fix[1]!],
        line: `watcher: job was not loaded; bootstrapped from ${unitPath}`,
      };
    }
    const loaded = parseLaunchctlPrint(printed.stdout);
    const want = parseWatcherPlist(onDisk);
    const differs: string[] = [];
    const same = (a: string | null, b: string | null) => (a === null || b === null ? a === b : canonicalPath(a) === canonicalPath(b));
    if (!same(loaded.program, want.program)) differs.push(`program ${loaded.program ?? "(none)"} (unit: ${want.program ?? "(none)"})`);
    if (!same(loaded.stdoutPath, want.stdoutPath)) differs.push(`stdout path ${loaded.stdoutPath ?? "(none)"} (unit: ${want.stdoutPath ?? "(none)"})`);
    if (!same(loaded.stderrPath, want.stderrPath)) differs.push(`stderr path ${loaded.stderrPath ?? "(none)"} (unit: ${want.stderrPath ?? "(none)"})`);
    const dead = loaded.state !== "running" && loaded.lastExitCode !== null && loaded.lastExitCode !== 0;
    if (differs.length === 0 && !dead) {
      return { kind: "ok", unitPath, detail: `loaded from ${unitPath}${loaded.state === null ? "" : `, ${loaded.state}`}` };
    }
    const reason = differs.length > 0 ? `loaded job differs from ${unitPath}: ${differs.join("; ")}` : `loaded job is ${loaded.state ?? "not running"} with last exit code ${loaded.lastExitCode}`;
    return {
      kind: "drift",
      unitPath,
      reason,
      fix,
      line: `watcher: loaded job pointed at ${loaded.stdoutPath ?? "(no stdout path)"}; re-bootstrapped from ${unitPath}`,
    };
  }

  const unit = `${SERVICE_NAME}.service`;
  let shown: { stdout: string; exitCode: number };
  try {
    shown = await io.capture(watcherProbeArgv("linux", input.uid)!);
  } catch (err) {
    return { kind: "unknown", unitPath, reason: `systemctl show failed: ${(err as Error).message}` };
  }
  if (shown.exitCode !== 0) return { kind: "unknown", unitPath, reason: `systemctl --user show exited ${shown.exitCode}` };
  const props = parseSystemctlShow(shown.stdout);
  const fragment = props.FragmentPath ?? "";
  const needReload = props.NeedDaemonReload === "yes";
  if (fragment === "") {
    return {
      kind: "drift",
      unitPath,
      reason: `${unit} is not loaded`,
      fix: [
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "--now", unit],
      ],
      line: `watcher: ${unit} was not loaded; daemon-reload + enable --now of ${unitPath}`,
    };
  }
  const moved = canonicalPath(fragment) !== canonicalPath(unitPath);
  if (!moved && !needReload) {
    return { kind: "ok", unitPath, detail: `loaded from ${unitPath}${props.ActiveState ? `, ${props.ActiveState}` : ""}` };
  }
  const why = [moved ? `FragmentPath ${fragment}` : null, needReload ? "NeedDaemonReload=yes" : null].filter((x) => x !== null).join(", ");
  return {
    kind: "drift",
    unitPath,
    reason: `loaded unit differs from ${unitPath}: ${why}`,
    fix: [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "restart", unit],
    ],
    line: `watcher: loaded unit was ${fragment} (${why}); daemon-reload + restart of ${unitPath}`,
  };
}

/**
 * Restore's half: {@link checkLoadedWatcher}, then, on drift, run its `fix`
 * through `input.io.run` and log ONE line. Same bootout-then-bootstrap order
 * as {@link supervisorPlan}'s activation, so there is one recipe. `apply:
 * false` (restore --dry-run) logs what it would do and runs nothing.
 * Never throws.
 */
export async function healWatcher(
  input: WatcherInput,
  log: (line: string) => void,
  opts: { apply: boolean } = { apply: true },
): Promise<{ check: WatcherCheck; healed: boolean }> {
  let check: WatcherCheck;
  try {
    check = await checkLoadedWatcher(input);
  } catch (err) {
    check = { kind: "unknown", unitPath: "", reason: (err as Error).message };
  }
  if (check.kind === "refused") {
    log(`watcher: not checked: ${check.reason}`);
    return { check, healed: false };
  }
  if (check.kind !== "drift") return { check, healed: false };
  if (!opts.apply) {
    log(`watcher: would run ${fixCommand(check.fix)} (${check.reason})`);
    return { check, healed: false };
  }
  let ok = true;
  for (const [index, argv] of check.fix.entries()) {
    let exitCode: number;
    try {
      exitCode = (await input.io.run(argv)).exitCode;
    } catch {
      exitCode = 127;
    }
    // A bootout of a label launchd no longer has is allowed to fail, as in installSupervisor.
    const teardown = argv[0] === "launchctl" && argv[1] === "bootout" && index === 0;
    if (exitCode !== 0 && !teardown) {
      ok = false;
      log(`watcher: ${argv.join(" ")} FAILED (exit ${exitCode}); ${check.reason}`);
      break;
    }
  }
  if (ok) log(check.line);
  return { check, healed: ok };
}

/* ------------------------------------------------------------------------- */
/* Agent restore on boot — written, never enabled                             */
/* ------------------------------------------------------------------------- */

export const RESTORE_SERVICE_NAME = "burrow-agents";
export const RESTORE_LAUNCHD_LABEL = "technology.milvenan.burrow-agents";

/**
 * Unit that brings recorded agents back after a reboot.
 *
 * WRITTEN BY `init`, NOT ENABLED BY IT. Starting agent processes unattended is
 * a per-machine decision an operator makes deliberately — a host came back from
 * a power cycle with an agent silently missing, which is the problem this
 * solves, but the fix must not itself be a surprise. `init` prints the one
 * command that turns it on.
 *
 * `oneshot`, not `simple`: restore runs, starts what is absent, and exits. It
 * is not a daemon, and marking it one would have systemd restart it forever.
 */
export function restoreUnit(input: SupervisorInput): string {
  return `[Unit]
Description=Restore Burrow agent sessions after boot
Documentation=${webUrl(CLI_REPO_NAME, input.env)}
After=default.target

[Service]
Type=oneshot
RemainAfterExit=yes
Environment=PATH=${servicePath(input.home, input.inheritedPath)}
Environment=HOME=${input.home}
Environment=LANG=${serviceLocale(input.inheritedLocale)}
ExecStart=${input.binary} restore
# restore starts tmux, so the tmux server it forks lands in THIS unit's cgroup.
# Under the default KillMode a stop of this unit would kill every agent.
${KILL_MODE_LINE}

[Install]
WantedBy=default.target
`;
}

export function restoreLaunchdPlist(input: SupervisorInput): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${RESTORE_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${input.binary}</string>
    <string>restore</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${servicePath(input.home, input.inheritedPath)}</string>
    <key>HOME</key><string>${input.home}</string>
    <key>LANG</key><string>${serviceLocale(input.inheritedLocale)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StandardErrorPath</key><string>${serviceLogPath(input.home, RESTORE_SERVICE_NAME, input.env)}</string>
</dict>
</plist>
`;
}

export interface RestoreUnitPlan {
  kind: SupervisorKind;
  path: string;
  contents: string;
  /** The exact command the operator runs to turn it on. Never run for them. */
  enableHint: string;
}

export function restoreUnitPlan(input: SupervisorInput): RestoreUnitPlan | null {
  if (input.platform === "linux") {
    return {
      kind: "systemd",
      path: `${input.home}/.config/systemd/user/${RESTORE_SERVICE_NAME}.service`,
      contents: restoreUnit(input),
      enableHint: `systemctl --user enable --now ${RESTORE_SERVICE_NAME}.service`,
    };
  }
  if (input.platform === "darwin") {
    const path = `${input.home}/Library/LaunchAgents/${RESTORE_LAUNCHD_LABEL}.plist`;
    return {
      kind: "launchd",
      path,
      contents: restoreLaunchdPlist(input),
      enableHint: `launchctl bootstrap gui/$(id -u) ${path}`,
    };
  }
  return null;
}

/**
 * Write the unit only. Enabling is the operator's, by construction. Not
 * beside a 0.8 restore unit that is still installed: migrate.ts swaps that
 * one, carrying its enablement across, and two would both run at boot.
 * Returns whether it wrote.
 */
export function writeRestoreUnit(io: SupervisorIo, plan: RestoreUnitPlan): boolean {
  if (legacyStillInstalled(io, plan.kind, plan.path, "agents") !== null) return false;
  io.mkdirp(plan.path.slice(0, plan.path.lastIndexOf("/")));
  io.writeFile(plan.path, plan.contents);
  return true;
}

/**
 * Make sure this machine is supervised, from any command that starts an agent.
 *
 * `suite init` wires a machine up, but a box is not necessarily initialised by
 * the person who later runs an agent on it, and a session started on an
 * unsupervised host is exactly the one that dies quietly overnight. So the
 * command that CREATES a session also guarantees the watchdog exists, rather
 * than relying on someone having run init first.
 *
 * Idempotent and non-fatal by construction: it re-writes its own unit and
 * re-activates, and a failure here must never stop an agent from starting —
 * the agent is the point, supervision is insurance.
 */
export async function ensureSupervision(
  io: SupervisorIo,
  input: SupervisorInput,
): Promise<{ watchdog: string; restore: string | null }> {
  let watchdog: string;
  try {
    const res = await installSupervisor(io, supervisorPlan(input));
    watchdog = res.installed ? res.summary : res.deferred === true ? `deferred: ${res.summary}` : `NOT running: ${res.summary}`;
  } catch (err) {
    watchdog = `NOT running: ${(err as Error).message}`;
  }

  // Restore-on-boot is written, never enabled — the operator opts in per
  // machine. Writing it here means the option exists on a box that was never
  // explicitly initialised.
  let restore: string | null = null;
  try {
    const plan = restoreUnitPlan(input);
    if (plan && writeRestoreUnit(io, plan)) restore = plan.enableHint;
  } catch {
    restore = null;
  }
  return { watchdog, restore };
}
