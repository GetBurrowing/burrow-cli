import { describe, expect, test } from "bun:test";
import {
  LAUNCHD_LABEL,
  RSS_CEILING_BYTES,
  SERVICE_NAME,
  type SupervisorIo,
  burrowBinaryFor,
  installedBinary,
  installSupervisor,
  SUPERVISED_ENV,
  launchdBootstrappable,
  launchdPlist,
  tmuxSupervisorArgv,
  parseEnvFile,
  readTelemetryAuth,
  resolveSelfBinary,
  restoreLaunchdPlist,
  restoreUnit,
  restoreUnitPlan,
  serviceLocale,
  servicePath,
  supervisorPlan,
  systemdUnit,
} from "../src/supervisor.ts";

// accountHome = home: these fakes model the account whose own home this is (see supervisor_domain_guard.test.ts).
const base = { home: "/home/q", accountHome: "/home/q", binary: installedBinary("/home/q"), intervalSeconds: 60 };

describe("the PATH clause", () => {
  /**
   * The whole reason the supervisor sets PATH explicitly. A service started by
   * systemd or launchd inherits a minimal PATH; on macOS that excludes
   * Homebrew, where tmux lives. A watcher that cannot find tmux resolves every
   * session as absent, and "no sessions" is reported as a healthy sweep — a
   * silent, total failure that looks exactly like success.
   */
  test("includes both Homebrew prefixes and the suite install dir", () => {
    const p = servicePath("/home/q");
    expect(p).toContain("/opt/homebrew/bin");
    expect(p).toContain("/home/linuxbrew/.linuxbrew/bin");
    expect(p).toContain("/usr/local/bin");
    expect(p).toContain("/home/q/.local/bin");
  });

  test("both unit kinds carry it", () => {
    expect(systemdUnit({ ...base, platform: "linux" })).toContain("/opt/homebrew/bin");
    expect(launchdPlist({ ...base, platform: "darwin" })).toContain("/opt/homebrew/bin");
  });
});

describe("units never carry credentials", () => {
  /**
   * A systemd unit is world-readable and a LaunchAgent plist is readable by
   * anything running as the user. The telemetry credential is referenced by
   * file, not embedded, and the reference is optional so an absent file cannot
   * stop the service starting.
   */
  test("systemd sources an optional env file rather than inlining a token", () => {
    const unit = systemdUnit({ ...base, platform: "linux" });
    expect(unit).toContain("EnvironmentFile=-/home/q/.config/burrow/watch.env");
    expect(unit).not.toContain("SUITE_TELEMETRY_AUTH=");
    expect(unit).not.toContain("BURROW_TELEMETRY_AUTH=");
  });

  test("units mark the daemon under BOTH names, so old and new binaries see it", () => {
    const unit = systemdUnit({ ...base, platform: "linux" });
    expect(unit).toContain("Environment=BURROW_WATCH_SUPERVISED=1\n");
    expect(unit).toContain("Environment=SUITE_WATCH_SUPERVISED=1\n");
    const plist = launchdPlist({ ...base, platform: "darwin" });
    expect(plist).toContain("<key>BURROW_WATCH_SUPERVISED</key><string>1</string>");
    expect(plist).toContain("<key>SUITE_WATCH_SUPERVISED</key><string>1</string>");
  });

  test("launchd plist embeds no credential either", () => {
    expect(launchdPlist({ ...base, platform: "darwin" })).not.toContain("SUITE_TELEMETRY_AUTH");
  });
});

describe("plan per platform", () => {
  test("linux gets a user service, never a system one", () => {
    const plan = supervisorPlan({ ...base, platform: "linux" });
    expect(plan.kind).toBe("systemd");
    expect(plan.path).toBe(`/home/q/.config/systemd/user/${SERVICE_NAME}.service`);
    for (const argv of plan.activate) expect(argv).toContain("--user");
  });

  test("darwin gets a LaunchAgent under the user's home", () => {
    const plan = supervisorPlan({ ...base, platform: "darwin" });
    expect(plan.kind).toBe("launchd");
    expect(plan.path).toBe(`/home/q/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`);
  });

  /**
   * A container with neither init system is a legitimate host for the CLI.
   * `init` must not fail there — it must say plainly that nothing is watching.
   */
  test("an unsupported platform is an outcome, not an error", () => {
    const plan = supervisorPlan({ ...base, platform: "win32" });
    expect(plan.kind).toBe("unsupported");
    expect(plan.activate).toEqual([]);
    expect(plan.summary).toContain("burrow watch");
  });

  test("the unit invokes an absolute binary, never a bare name", () => {
    expect(systemdUnit({ ...base, platform: "linux" })).toContain(
      "ExecStart=/home/q/.local/bin/burrow watch",
    );
  });
});

describe("every unit invokes burrow, not the suite alias", () => {
  const bin = installedBinary("/home/q");

  test("the installed binary is ~/.local/bin/burrow", () => {
    expect(bin).toBe("/home/q/.local/bin/burrow");
  });

  test("systemd watch and restore units", () => {
    const watch = systemdUnit({ ...base, binary: bin, platform: "linux" });
    const restore = restoreUnit({ ...base, binary: bin, platform: "linux" });
    expect(watch).toContain("ExecStart=/home/q/.local/bin/burrow watch");
    expect(restore).toContain("ExecStart=/home/q/.local/bin/burrow restore");
    expect(`${watch}${restore}`).not.toContain("/bin/suite");
  });

  test("launchd watch and restore plists", () => {
    const watch = launchdPlist({ ...base, binary: bin, platform: "darwin" });
    const restore = restoreLaunchdPlist({ ...base, binary: bin, platform: "darwin" });
    expect(watch).toContain("<string>/home/q/.local/bin/burrow</string>");
    expect(restore).toContain("<string>/home/q/.local/bin/burrow</string>");
    expect(`${watch}${restore}`).not.toContain("/bin/suite");
  });

  test("the tmux fallback carries it", () => {
    const argv = tmuxSupervisorArgv(bin, 60).flat();
    expect(argv.some((a) => a.includes("/home/q/.local/bin/burrow"))).toBe(true);
    expect(argv.some((a) => a.includes("/bin/suite"))).toBe(false);
  });

  test("burrowBinaryFor maps a path named exactly suite to its burrow sibling, and nothing else", () => {
    expect(burrowBinaryFor("/home/q/.local/bin/suite")).toBe("/home/q/.local/bin/burrow");
    expect(burrowBinaryFor("/opt/x/suite")).toBe("/opt/x/burrow");
    expect(burrowBinaryFor("/home/q/.local/bin/burrow")).toBe("/home/q/.local/bin/burrow");
    expect(burrowBinaryFor("/opt/x/suite-old")).toBe("/opt/x/suite-old");
    expect(burrowBinaryFor("/opt/suite/bin/runner")).toBe("/opt/suite/bin/runner");
    expect(burrowBinaryFor("/opt/x/mysuite")).toBe("/opt/x/mysuite");
  });
});

function recordingIo(codes: number[] = []): { io: SupervisorIo; calls: string[] } {
  const calls: string[] = [];
  let i = 0;
  return {
    calls,
    io: {
      mkdirp: (d) => calls.push(`mkdirp ${d}`),
      writeFile: (p) => calls.push(`write ${p}`),
      run: async (argv) => {
        calls.push(argv.join(" "));
        return { exitCode: codes[i++] ?? 0 };
      },
    },
  };
}

describe("installing", () => {
  test("creates the unit directory before writing into it", async () => {
    const { io, calls } = recordingIo();
    await installSupervisor(io, supervisorPlan({ ...base, platform: "linux" }));
    expect(calls[0]).toBe("mkdirp /home/q/.config/systemd/user");
    expect(calls[1]).toBe("write /home/q/.config/systemd/user/burrow-watch.service");
  });

  /**
   * `init` is re-runnable, so launchd's first step tears down a label that may
   * not exist yet. That failure is expected and must not be reported as a
   * broken install.
   */
  test("launchd's teardown step is allowed to fail on a first install", async () => {
    const { io } = recordingIo([1, 0]);
    const res = await installSupervisor(io, supervisorPlan({ ...base, platform: "darwin" }));
    expect(res.installed).toBe(true);
  });

  /**
   * Updated when the tmux fallback was extended to Linux: a failed systemctl
   * alone no longer means unsupervised, because the fallback takes over. Only
   * BOTH paths failing is a real failure, and that is what must be reported
   * rather than thrown.
   */
  test("a failure is reported rather than thrown when the fallback also fails", async () => {
    const io: SupervisorIo = {
      mkdirp: () => {},
      writeFile: () => {},
      run: async () => ({ exitCode: 1 }),
    };
    const res = await installSupervisor(io, supervisorPlan({ ...base, platform: "linux" }));
    expect(res.installed).toBe(false);
    expect(res.summary).toContain("not started");
  });

  test("unsupported platforms write nothing at all", async () => {
    const { io, calls } = recordingIo();
    const res = await installSupervisor(io, supervisorPlan({ ...base, platform: "win32" }));
    expect(res.installed).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("inheriting the installer's PATH", () => {
  /**
   * The hardcoded list is a guess; the installing process's PATH is evidence.
   * A real Linux host kept tmux under Linuxbrew, in a directory no plausible
   * default contained, and the service died on every sweep until its PATH was
   * taken from the shell that demonstrably could find it.
   */
  test("the inherited PATH is carried into the unit, ahead of the defaults", () => {
    const unit = systemdUnit({
      ...base,
      platform: "linux",
      inheritedPath: "/home/linuxbrew/.linuxbrew/bin:/usr/bin",
    });
    expect(unit).toContain("Environment=PATH=/home/linuxbrew/.linuxbrew/bin:/usr/bin:");
  });

  test("directories are not duplicated when they appear in both", () => {
    const p = servicePath("/home/q", "/usr/bin:/home/q/.local/bin");
    expect(p.split(":").filter((d) => d === "/usr/bin")).toHaveLength(1);
    expect(p.split(":").filter((d) => d === "/home/q/.local/bin")).toHaveLength(1);
  });

  test("works with no inherited PATH at all", () => {
    expect(servicePath("/home/q")).toContain("/usr/bin");
  });
});

describe("the watchdog cannot harm its host", () => {
  /**
   * The reason this exists: an earlier version shipped with no resource limit
   * at all, and the operator discovered that by power-cycling the machine.
   * Whatever the eventual cause, a watchdog with no ceiling is a design fault
   * on its own.
   */
  test("systemd caps memory, forbids swap, and limits CPU", () => {
    const unit = systemdUnit({ ...base, platform: "linux" });
    expect(unit).toContain("MemoryMax=512M");
    expect(unit).toContain("MemorySwapMax=0");
    expect(unit).toContain("CPUQuota=");
  });

  /**
   * launchd has NO hard memory cap, so the plist cannot carry an equivalent.
   * That asymmetry is real and is covered in-process by RSS_CEILING_BYTES
   * instead — recorded here so nobody reads the missing key as an oversight.
   */
  test("launchd deprioritises, since macOS offers no memory ceiling", () => {
    const plist = launchdPlist({ ...base, platform: "darwin" });
    expect(plist).toContain("<key>ProcessType</key><string>Background</string>");
    expect(plist).not.toContain("MemoryMax");
  });

  test("the in-process ceiling is what makes macOS bounded", () => {
    expect(RSS_CEILING_BYTES).toBeGreaterThan(0);
  });
});

describe("telemetry credential", () => {
  /**
   * systemd sources the env file itself; launchd cannot, and its only native
   * alternative is embedding the secret in a plist readable by anything running
   * as that user. Reading the file in-process keeps one 0600 file as the single
   * home for the credential and behaves the same on both platforms.
   */
  test("prefers the environment when it is set", () => {
    expect(readTelemetryAuth({ SUITE_TELEMETRY_AUTH: "Basic abc", HOME: "/h" }, () => null)).toBe(
      "Basic abc",
    );
  });

  test("falls back to the env file, which is how macOS gets it at all", () => {
    const auth = readTelemetryAuth({ HOME: "/h" }, (p) => {
      expect(p).toBe("/h/.config/burrow/watch.env");
      return "# comment\nSUITE_TELEMETRY_AUTH=Basic zzz\n";
    });
    expect(auth).toBe("Basic zzz");
  });

  test("BURROW_TELEMETRY_AUTH is read first, in the environment and in the env file", () => {
    expect(
      readTelemetryAuth({ BURROW_TELEMETRY_AUTH: "Basic new", SUITE_TELEMETRY_AUTH: "Basic old", HOME: "/h" }, () => null),
    ).toBe("Basic new");
    expect(
      readTelemetryAuth({ HOME: "/h" }, () => "SUITE_TELEMETRY_AUTH=Basic old\nBURROW_TELEMETRY_AUTH=Basic new\n"),
    ).toBe("Basic new");
  });

  test("absent everywhere is null, not a throw — telemetry is optional", () => {
    expect(readTelemetryAuth({ HOME: "/h" }, () => null)).toBeNull();
  });

  test("a value containing '=' survives parsing (base64 padding)", () => {
    expect(parseEnvFile("SUITE_TELEMETRY_AUTH=Basic YWJjOmRlZg==").SUITE_TELEMETRY_AUTH).toBe(
      "Basic YWJjOmRlZg==",
    );
  });

  test("blank lines and comments are ignored", () => {
    expect(Object.keys(parseEnvFile("\n# x\n\nA=1\n"))).toEqual(["A"]);
  });
});

describe("macOS without a GUI session", () => {
  /**
   * A LaunchAgent lives in the Aqua domain. Over SSH with nobody at the
   * console there is no such domain, and every bootstrap form fails —
   * gui/<uid> 125, user/<uid> 5, legacy load 134. Observed on a real host.
   */
  test("Aqua is required; Background is not enough", () => {
    expect(launchdBootstrappable("Aqua")).toBe(true);
    expect(launchdBootstrappable("Background")).toBe(false);
  });

  test("the darwin plan carries a headless fallback", () => {
    const plan = supervisorPlan({ ...base, platform: "darwin" });
    expect(plan.fallback).toBeDefined();
    expect(plan.fallback?.argv.some((a) => a.includes("new-session"))).toBe(true);
  });

  test("the fallback marks its child supervised, or it would reinstall forever", () => {
    const argv = tmuxSupervisorArgv("/bin/suite", 60);
    expect(argv.some((a) => a.includes(`${SUPERVISED_ENV}=1`))).toBe(true);
  });

  /**
   * The whole point: never report a machine as supervised when nothing is
   * running. Failure must either fall back to something real, or say so.
   */
  test("a failed bootstrap falls back to tmux and reports tmux, not launchd", async () => {
    const calls: string[] = [];
    let n = 0;
    const io: SupervisorIo = {
      mkdirp: () => {},
      writeFile: () => {},
      run: async (argv) => {
        calls.push(argv[0] ?? "");
        // teardown, bootstrap(fail), tmux kill(fail, absent), tmux new(ok)
        n++;
        return { exitCode: n === 2 ? 125 : n === 3 ? 1 : 0 };
      },
    };
    const res = await installSupervisor(io, supervisorPlan({ ...base, platform: "darwin" }));
    expect(res.kind).toBe("tmux");
    expect(res.installed).toBe(true);
    expect(calls).toContain("tmux");
  });

  test("if the fallback also fails, it reports not-started rather than success", async () => {
    const io: SupervisorIo = {
      mkdirp: () => {},
      writeFile: () => {},
      run: async () => ({ exitCode: 9 }),
    };
    const res = await installSupervisor(io, supervisorPlan({ ...base, platform: "darwin" }));
    expect(res.installed).toBe(false);
    expect(res.summary).toContain("not started");
  });
});

describe("Linux without user systemd", () => {
  /**
   * Not every Linux has a user systemd instance — containers, Alpine, WSL, a
   * box with no session bus. Before this, those hosts wrote a unit that never
   * started and ran nothing, while macOS fell back correctly. A supervisor
   * that silently supervises nothing is the failure this whole thing exists
   * to prevent.
   */
  test("the linux plan carries the same tmux fallback macOS has", () => {
    const plan = supervisorPlan({ ...base, platform: "linux" });
    expect(plan.fallback).toBeDefined();
    expect(plan.fallback?.argv.some((a) => a.includes("new-session"))).toBe(true);
  });

  test("a failed systemctl falls back and reports tmux, not systemd", async () => {
    let n = 0;
    const io: SupervisorIo = {
      mkdirp: () => {},
      writeFile: () => {},
      run: async () => {
        n++;
        // daemon-reload ok, enable fails, tmux kill fails (absent), new ok
        return { exitCode: n === 2 ? 1 : n === 3 ? 1 : 0 };
      },
    };
    const res = await installSupervisor(io, supervisorPlan({ ...base, platform: "linux" }));
    expect(res.kind).toBe("tmux");
    expect(res.installed).toBe(true);
  });
});

describe("locale in the service environment", () => {
  /**
   * NOT cosmetic. With no locale, tmux substitutes the TAB in `-F` output with
   * an underscore, so every tab-split parser in this CLI yields nothing:
   * list-panes appears to return no sessions and the watchdog reports a clean
   * box forever. Measured on a real host — byte 23 of the same command is 9
   * under a shell and 95 under `env -i`. launchd and systemd both supply a
   * minimal environment with no locale.
   */
  test("systemd and launchd units both carry a UTF-8 locale", () => {
    expect(systemdUnit({ ...base, platform: "linux" })).toContain("Environment=LANG=");
    expect(launchdPlist({ ...base, platform: "darwin" })).toContain("<key>LANG</key>");
  });

  test("the tmux fallback passes it to its child too", () => {
    expect(tmuxSupervisorArgv("/b/suite", 60).flat().some((a) => a.startsWith("LANG="))).toBe(true);
  });

  test("inherits the installer's locale when it is a real one", () => {
    expect(serviceLocale("en_GB.UTF-8")).toBe("en_GB.UTF-8");
  });

  /** C and POSIX are exactly the locales that trigger the substitution. */
  test("refuses C/POSIX/empty and falls back to UTF-8", () => {
    expect(serviceLocale("C")).toBe("en_US.UTF-8");
    expect(serviceLocale("POSIX")).toBe("en_US.UTF-8");
    expect(serviceLocale("")).toBe("en_US.UTF-8");
    expect(serviceLocale(undefined)).toBe("en_US.UTF-8");
  });

  /**
   * A daemon whose output goes nowhere is undebuggable: the watchdog ran for
   * minutes under launchd emitting nothing observable, and the only way to see
   * why was to give it somewhere to write. systemd captures both streams in
   * the journal; launchd captures neither unless told.
   */
  test("the launchd plist captures stdout, not only stderr", () => {
    const plist = launchdPlist({ ...base, platform: "darwin" });
    expect(plist).toContain("<key>StandardOutPath</key>");
    expect(plist).toContain("<key>StandardErrorPath</key>");
  });

  test("the restore unit carries it as well", () => {
    const plan = restoreUnitPlan({ ...base, platform: "linux" });
    expect(plan?.contents).toContain("Environment=LANG=");
  });
});

describe("resolveSelfBinary: an executable that exists, or a named failure", () => {
  /** Only the listed paths exist; every check is recorded in order. */
  function fs(...present: string[]) {
    const checked: string[] = [];
    return {
      checked,
      isExecutable: (p: string) => {
        checked.push(p);
        return present.includes(p);
      },
    };
  }
  const LAUNCHER_ARGV = ["bun", "/usr/local/share/burrow/cli/src/cli.ts"];

  test("(a) an absolute argv burrow wins without any fs check; a suite argv maps to its sibling", () => {
    const f = fs();
    expect(resolveSelfBinary({ HOME: "/h" }, ["bun", "/opt/x/burrow"], f)).toBe("/opt/x/burrow");
    expect(resolveSelfBinary({ HOME: "/h" }, ["bun", "/opt/x/suite"], f)).toBe("/opt/x/burrow");
    expect(f.checked).toEqual([]);
  });

  test("(b) under the installed launcher, BURROW_SELF wins when it is executable", () => {
    const f = fs("/usr/local/bin/burrow", "/h/.local/bin/burrow");
    expect(resolveSelfBinary({ HOME: "/h", BURROW_SELF: "/usr/local/bin/burrow" }, LAUNCHER_ARGV, f)).toBe("/usr/local/bin/burrow");
  });

  test("(b) a relative or missing BURROW_SELF is skipped", () => {
    const f = fs("/h/.local/bin/burrow");
    expect(resolveSelfBinary({ HOME: "/h", BURROW_SELF: "./burrow" }, LAUNCHER_ARGV, f)).toBe("/h/.local/bin/burrow");
    expect(resolveSelfBinary({ HOME: "/h", BURROW_SELF: "/gone/burrow" }, LAUNCHER_ARGV, f)).toBe("/h/.local/bin/burrow");
    // The unrendered template placeholder is not absolute, so it is skipped too.
    expect(resolveSelfBinary({ HOME: "/h", BURROW_SELF: "@BURROW_SELF@" }, LAUNCHER_ARGV, f)).toBe("/h/.local/bin/burrow");
  });

  test("(c) the default install location only when it exists", () => {
    const f = fs("/h/.local/bin/burrow");
    expect(resolveSelfBinary({ HOME: "/h" }, LAUNCHER_ARGV, f)).toBe("/h/.local/bin/burrow");
  });

  test("(d) a PATH lookup, absolute entries only, when nothing earlier exists", () => {
    const f = fs("rel/burrow", "/usr/local/bin/burrow", "/usr/bin/burrow");
    expect(resolveSelfBinary({ HOME: "/h", PATH: "rel:/nope:/usr/local/bin/:/usr/bin" }, LAUNCHER_ARGV, f)).toBe(
      "/usr/local/bin/burrow",
    );
    expect(f.checked).toEqual(["/h/.local/bin/burrow", "/nope/burrow", "/usr/local/bin/burrow"]);
  });

  test("(e) nothing executable: throws naming every candidate tried, never returns a dead path", () => {
    const f = fs();
    let message = "";
    try {
      resolveSelfBinary({ HOME: "/h", BURROW_SELF: "/gone/burrow", PATH: "/usr/bin" }, LAUNCHER_ARGV, f);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("cannot find the burrow executable");
    for (const p of ["/gone/burrow", "/h/.local/bin/burrow", "/usr/bin/burrow", "src/cli.ts"]) expect(message).toContain(p);
  });

  test("the default check follows the real filesystem: a missing install location is never returned", () => {
    expect(() => resolveSelfBinary({ HOME: "/nonexistent-home-for-test", PATH: "" }, ["bun", "src/cli.ts"])).toThrow(
      "cannot find the burrow executable",
    );
  });
});
