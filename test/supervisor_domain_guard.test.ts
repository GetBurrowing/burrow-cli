/**
 * A UNIT RENDERED UNDER ONE HOME IS NEVER LOADED INTO A DOMAIN THAT BELONGS TO
 * ANOTHER.
 *
 * launchd's `gui/<uid>` and systemd's user manager are keyed by uid, not HOME.
 * On 15 Dec 2026 a burrow-cli test run on rock (HOME = a mkdtemp folder) went
 * through `burrow claude` -> ensureSupervision -> installSupervisor, booted out
 * the account's real technology.milvenan.burrow-watch and bootstrapped a plist
 * whose paths pointed into the temp folder. The folder was deleted, the job
 * exited EX_CONFIG 78, and every remote terminal on the machine went absent.
 *
 * Every case here runs against a RECORDING io: nothing is ever spawned.
 * Each refusal has a positive control (home == accountHome activates), so the
 * guard cannot pass by being always off.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LAUNCHD_LABEL,
  SERVICE_NAME,
  activationAllowed,
  ensureSupervision,
  installSupervisor,
  launchdPlist,
  passwdHome,
  supervisorPlan,
  systemdUnit,
  type SupervisorIo,
} from "../src/supervisor.ts";
import { liveMigrateFs, migrateLegacyState, type CommandResult, type MigrateDeps } from "../src/migrate.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempHome(): string {
  const d = mkdtempSync(join(tmpdir(), "burrow-domain-guard-"));
  dirs.push(d);
  return d;
}

function recordingIo(): SupervisorIo & { calls: string[][]; written: Map<string, string> } {
  const calls: string[][] = [];
  const written = new Map<string, string>();
  return {
    calls,
    written,
    mkdirp: () => {},
    writeFile: (p, c) => void written.set(p, c),
    exists: () => false,
    async run(argv) {
      calls.push(argv);
      return { exitCode: 0 };
    },
  };
}

const PRODUCTION = [LAUNCHD_LABEL, `${SERVICE_NAME}.service`];
const naming = (calls: string[][]) => calls.filter((argv) => argv.some((a) => PRODUCTION.some((p) => a.includes(p))));
const input = (platform: NodeJS.Platform, home: string, accountHome?: string) => ({
  platform,
  home,
  ...(accountHome === undefined ? {} : { accountHome }),
  binary: `${home}/.local/bin/burrow`,
  intervalSeconds: 60,
});

describe("activationAllowed", () => {
  test("the account's own home is allowed, a different one is not", () => {
    expect(activationAllowed({ home: "/Users/a", accountHome: "/Users/a" })).toBe(true);
    expect(activationAllowed({ home: "/Users/a/", accountHome: "/Users/a" })).toBe(true);
    expect(activationAllowed({ home: "/tmp/x/home", accountHome: "/Users/a" })).toBe(false);
  });

  test("with no accountHome, the passwd home of this uid decides: a mkdtemp HOME is refused", () => {
    expect(activationAllowed({ home: tempHome() })).toBe(false);
    const own = passwdHome();
    expect(own).not.toBeNull();
    expect(activationAllowed({ home: own as string })).toBe(true);
  });

  /**
   * THE 15 DEC SHAPE, and the reason this is not os.userInfo(): under Bun,
   * userInfo().homedir IS $HOME, so a process started with HOME=<temp> would
   * compare <temp> with <temp> and activate. A child process with a throwaway
   * HOME must still be refused. Nothing is run but `bun -e` printing a boolean.
   */
  test("a process whose HOME is a throwaway folder is refused (not fooled by $HOME)", () => {
    const home = tempHome();
    const src = join(import.meta.dir, "..", "src", "supervisor.ts");
    const p = Bun.spawnSync(
      [process.execPath, "-e", `import { activationAllowed, accountHomeOf } from ${JSON.stringify(src)}; console.log(JSON.stringify([activationAllowed({ home: process.env.HOME }), accountHomeOf({})]));`],
      { env: { HOME: home, USER: "nobody-in-particular", PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" },
    );
    const [allowed, account] = JSON.parse(p.stdout.toString()) as [boolean, string | null];
    expect(account).not.toBe(home);
    expect(allowed).toBe(false);
  });
});

describe("installSupervisor: launchd", () => {
  test("a throwaway HOME writes the plist and runs NOTHING", async () => {
    const home = tempHome();
    const io = recordingIo();
    const res = await installSupervisor(io, supervisorPlan(input("darwin", home, "/Users/someone")));
    expect(io.calls).toEqual([]);
    expect(naming(io.calls)).toEqual([]);
    expect(io.written.has(`${home}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`)).toBe(true);
    expect(res).toEqual({
      kind: "launchd",
      installed: false,
      summary: `written, not activated: HOME ${home} is not this account's home (/Users/someone)`,
    });
  });

  test("the default accountHome (no override) refuses a mkdtemp HOME too: the 15 Dec shape", async () => {
    const io = recordingIo();
    const res = await installSupervisor(io, supervisorPlan(input("darwin", tempHome())));
    expect(naming(io.calls)).toEqual([]);
    expect(io.calls).toEqual([]);
    expect(res.installed).toBe(false);
  });

  test("positive control: the account's own home boots out and bootstraps the production label", async () => {
    const home = tempHome();
    const io = recordingIo();
    const res = await installSupervisor(io, supervisorPlan(input("darwin", home, home)));
    const uid = process.getuid?.() ?? 501;
    expect(io.calls).toContainEqual(["launchctl", "bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
    expect(io.calls).toContainEqual(["launchctl", "bootstrap", `gui/${uid}`, `${home}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`]);
    expect(res.installed).toBe(true);
  });

  test("ensureSupervision (the path `burrow claude` takes) reports it and runs nothing", async () => {
    const io = recordingIo();
    const res = await ensureSupervision(io, input("darwin", tempHome(), "/Users/someone"));
    expect(io.calls).toEqual([]);
    expect(res.watchdog).toStartWith("NOT running: written, not activated: HOME ");
  });
});

describe("installSupervisor: systemd", () => {
  test("a throwaway HOME writes the unit and runs no daemon-reload, enable or tmux fallback", async () => {
    const home = tempHome();
    const io = recordingIo();
    const res = await installSupervisor(io, supervisorPlan(input("linux", home, "/home/someone")));
    expect(io.calls).toEqual([]);
    expect(io.written.has(`${home}/.config/systemd/user/${SERVICE_NAME}.service`)).toBe(true);
    expect(res.installed).toBe(false);
    expect(res.summary).toStartWith("written, not activated: ");
  });

  test("positive control: the account's own home runs daemon-reload and enable --now", async () => {
    const home = tempHome();
    const io = recordingIo();
    const res = await installSupervisor(io, supervisorPlan(input("linux", home, home)));
    expect(io.calls).toContainEqual(["systemctl", "--user", "daemon-reload"]);
    expect(io.calls).toContainEqual(["systemctl", "--user", "enable", "--now", `${SERVICE_NAME}.service`]);
    expect(res.installed).toBe(true);
  });
});

/* ---- migrate.ts: the 0.8 -> 0.9 unit swap --------------------------------- */

const ok: CommandResult = { exitCode: 0, stdout: "", stderr: "" };

function migrateDeps(home: string, platform: NodeJS.Platform, accountHome: string, calls: string[][]): MigrateDeps {
  return {
    env: { HOME: home },
    fs: liveMigrateFs(),
    probe: () => ({ args: [], cwds: [] }),
    platform,
    uid: 501,
    accountHome,
    // Every service-manager / tmux command is recorded; nothing is spawned.
    run: (argv) => {
      calls.push(argv);
      if (argv[0] === "systemctl" && argv.includes("is-enabled")) return { ...ok, stdout: "enabled\n" };
      if (argv[0] === "systemctl" && argv.includes("is-active")) return { ...ok, stdout: "inactive\n" };
      return argv[0] === "launchctl" || argv[0] === "systemctl" || argv[0] === "tmux" ? ok : null;
    },
    cgroupOf: () => null,
    pid: process.pid,
    pidAlive: () => false,
    now: () => new Date("2026-12-20T03:00:00.000Z"),
    stderr: () => {},
    sleep: () => {},
    lockWaitMs: 300,
  };
}

const MANAGERS = new Set(["launchctl", "systemctl", "tmux"]);
const managerCalls = (calls: string[][]) => calls.filter((a) => MANAGERS.has(a[0] ?? ""));

function seedLegacyPlist(home: string): string {
  const dir = join(home, "Library", "LaunchAgents");
  mkdirSync(dir, { recursive: true });
  const text = launchdPlist(input("darwin", home)).replaceAll("burrow-watch", "suite-watch");
  writeFileSync(join(dir, "technology.milvenan.suite-watch.plist"), text);
  return dir;
}

function seedLegacyUnit(home: string): string {
  const dir = join(home, ".config", "systemd", "user");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "suite-watch.service"), systemdUnit(input("linux", home)).replaceAll("burrow-watch", "suite-watch"));
  return dir;
}

describe("migrate: launchd swap", () => {
  test("a throwaway HOME runs no launchctl or tmux and leaves the old plist alone", () => {
    const home = tempHome();
    const dir = seedLegacyPlist(home);
    const calls: string[][] = [];
    migrateLegacyState(migrateDeps(home, "darwin", "/Users/someone", calls));
    expect(managerCalls(calls)).toEqual([]);
    expect(naming(calls)).toEqual([]);
    expect(readFileSync(join(dir, "technology.milvenan.suite-watch.plist"), "utf8")).toContain("suite-watch");
  });

  test("positive control: the account's own home bootstraps the production label", () => {
    const home = tempHome();
    const dir = seedLegacyPlist(home);
    const calls: string[][] = [];
    migrateLegacyState(migrateDeps(home, "darwin", home, calls));
    expect(calls).toContainEqual(["launchctl", "bootout", "gui/501/technology.milvenan.suite-watch"]);
    expect(calls).toContainEqual(["launchctl", "bootstrap", "gui/501", join(dir, `${LAUNCHD_LABEL}.plist`)]);
  });
});

describe("migrate: systemd swap", () => {
  test("a throwaway HOME writes burrow-watch.service and runs no systemctl or tmux", () => {
    const home = tempHome();
    const dir = seedLegacyUnit(home);
    const calls: string[][] = [];
    migrateLegacyState(migrateDeps(home, "linux", "/home/someone", calls));
    expect(managerCalls(calls)).toEqual([]);
    expect(readFileSync(join(dir, `${SERVICE_NAME}.service`), "utf8")).toContain("burrow watch");
    // Not retired: the old unit stays exactly where it was.
    expect(existsSync(join(dir, "suite-watch.service"))).toBe(true);
  });

  test("positive control: the account's own home reloads and enables burrow-watch.service", () => {
    const home = tempHome();
    seedLegacyUnit(home);
    const calls: string[][] = [];
    migrateLegacyState(migrateDeps(home, "linux", home, calls));
    expect(calls).toContainEqual(["systemctl", "--user", "daemon-reload"]);
    expect(calls).toContainEqual(["systemctl", "--user", "enable", `${SERVICE_NAME}.service`]);
  });
});
