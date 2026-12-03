/**
 * The machine-level remote-terminal default and its resolver (task 01a23dcd
 * stage 1). Every test runs under a mkdtemp HOME with its own XDG_* dirs: the
 * real ~/.config/burrow and the real roster are never read or written.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { agentsDir, canonicalDir, readAgentRecordExact, writeAgentConnection } from "../src/agent_connections.ts";
import { parseRoster, rosterPath, serializeRoster, type RosterEntry } from "../src/roster.ts";
import {
  latestRosterEntry,
  machineDefaultPath,
  parseMachineDefault,
  readMachineDefault,
  resolveRemoteTerminal,
  runRemoteTerminalDefault,
  serializeMachineDefault,
  writeMachineDefault,
  type MachineDefault,
} from "../src/terminal/default.ts";
import { remoteTerminalOf, setRemoteTerminal } from "../src/terminal/host.ts";

const REPO = resolve(import.meta.dir, "..");
const homes: string[] = [];
afterAll(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function tempEnv() {
  const home = mkdtempSync(resolve(tmpdir(), "rtd-home-"));
  homes.push(home);
  return {
    home,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: resolve(home, ".config"),
      XDG_STATE_HOME: resolve(home, ".local", "state"),
      XDG_DATA_HOME: resolve(home, ".local", "share"),
    } as Record<string, string | undefined>,
  };
}

/** Mirrors connectedFolder() in test/remote_terminal.test.ts. */
function connectedFolder(env: Record<string, string | undefined>, home: string, name: string): string {
  const agent = resolve(home, name);
  mkdirSync(agent);
  writeAgentConnection(
    env,
    agent,
    { suiteUrl: "https://one.example.invalid", runtimeId: `rt-${name}-00000000`, headerNames: [] },
    { token: `tok-${crypto.randomUUID()}`, headers: {} },
    { probe: { repoRoot: () => null, isIgnored: () => false } },
  );
  return canonicalDir(resolve(agent));
}

function marker(env: Record<string, string | undefined>, dir: string): string | null {
  const found = readAgentRecordExact(env, dir);
  return found === null ? null : remoteTerminalOf(found.record);
}

function writeRoster(env: Record<string, string | undefined>, home: string, entries: RosterEntry[]) {
  const p = rosterPath(home, env);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, serializeRoster(entries));
}

function entry(session: string, cwd: string, remoteTerminal: boolean | undefined, recordedAt = "2026-12-03T00:00:00.000Z"): RosterEntry {
  return {
    session,
    command: ["/usr/bin/tmux", "new-session", "-s", session],
    cwd,
    kind: "claude",
    recordedAt,
    ...(remoteTerminal === undefined ? {} : { remoteTerminal }),
  };
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir)) out[n] = readFileSync(resolve(dir, n), "utf8");
  return out;
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

/* ------------------------------------------------------------- resolver */

describe("resolveRemoteTerminal", () => {
  const launches = [true, false, undefined] as const;
  const rosters = [true, false, undefined] as const;
  const defaults: MachineDefault[] = ["on", "off"];

  function expected(launch: boolean | undefined, roster: boolean | undefined, d: MachineDefault): ReturnType<typeof resolveRemoteTerminal> {
    if (launch === true) return { on: true, why: "flag" };
    if (launch === false) return { on: false, why: "explicit off" };
    if (roster === true) return { on: true, why: "flag" };
    if (roster === false) return { on: false, why: "explicit off" };
    if (d === "on") return { on: true, why: "machine default" };
    return { on: false, why: "none" };
  }

  test("the full 3x3x2 truth table", () => {
    let n = 0;
    for (const launch of launches)
      for (const roster of rosters)
        for (const machineDefault of defaults) {
          expect({ launch, roster, machineDefault, r: resolveRemoteTerminal({ launch, roster, machineDefault }) }).toEqual({
            launch,
            roster,
            machineDefault,
            r: expected(launch, roster, machineDefault),
          });
          n++;
        }
    expect(n).toBe(18);
  });

  test("a plain launch follows the machine default", () => {
    expect(resolveRemoteTerminal({ launch: undefined, roster: undefined, machineDefault: "on" })).toEqual({ on: true, why: "machine default" });
    expect(resolveRemoteTerminal({ launch: undefined, roster: undefined, machineDefault: "off" })).toEqual({ on: false, why: "none" });
  });

  test("an explicit false beats the machine default, in the launch and in the roster", () => {
    expect(resolveRemoteTerminal({ launch: false, roster: undefined, machineDefault: "on" })).toEqual({ on: false, why: "explicit off" });
    expect(resolveRemoteTerminal({ launch: undefined, roster: false, machineDefault: "on" })).toEqual({ on: false, why: "explicit off" });
  });

  test("this launch's flag beats the roster", () => {
    expect(resolveRemoteTerminal({ launch: true, roster: false, machineDefault: "off" }).on).toBe(true);
    expect(resolveRemoteTerminal({ launch: false, roster: true, machineDefault: "on" }).on).toBe(false);
  });
});

/* --------------------------------------------------------- the file */

describe("the machine default file", () => {
  test("lives at <XDG_CONFIG_HOME>/burrow/remote-terminal.json", () => {
    const { env, home } = tempEnv();
    expect(machineDefaultPath(env)).toBe(resolve(home, ".config", "burrow", "remote-terminal.json"));
  });

  test("with XDG_CONFIG_HOME unset it falls back to ~/.config/burrow", () => {
    const { home } = tempEnv();
    const env = { HOME: home };
    expect(machineDefaultPath(env)).toBe(resolve(home, ".config", "burrow", "remote-terminal.json"));
    expect(readMachineDefault(env)).toBe("off");
    writeMachineDefault(env, "on");
    expect(readMachineDefault(env)).toBe("on");
  });

  test("a missing file reads as off", () => {
    const { env } = tempEnv();
    expect(existsSync(machineDefaultPath(env))).toBe(false);
    expect(readMachineDefault(env)).toBe("off");
  });

  test("garbage, other values and other shapes read as off", () => {
    for (const text of ["", "not json", "{", "null", "[]", '"on"', "{}", '{"default":"ON"}', '{"default":true}', '{"default":1}', '{"default":"yes"}', '["on"]']) {
      expect({ text, v: parseMachineDefault(text) }).toEqual({ text, v: "off" });
    }
    const { env } = tempEnv();
    const p = machineDefaultPath(env);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "{garbage");
    expect(readMachineDefault(env)).toBe("off");
  });

  test("an unreadable file (a directory in its place) reads as off and does not throw", () => {
    const { env } = tempEnv();
    mkdirSync(machineDefaultPath(env), { recursive: true });
    expect(readMachineDefault(env)).toBe("off");
  });

  test("write round-trips, at mode 0600, through the whitelist", () => {
    const { env } = tempEnv();
    const p = writeMachineDefault(env, "on");
    expect(p).toBe(machineDefaultPath(env));
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ default: "on" });
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(readMachineDefault(env)).toBe("on");
    writeMachineDefault(env, "off");
    expect(readMachineDefault(env)).toBe("off");
    expect(serializeMachineDefault("bogus" as MachineDefault)).toBe('{\n  "default": "off"\n}\n');
    expect(readdirSync(dirname(p)).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });
});

/* ---------------------------------------------------------- roster */

describe("roster remoteTerminal is tri-state", () => {
  test("true, false and absent round-trip; a non-boolean is dropped", () => {
    const entries = [entry("a", "/x/a", true), entry("b", "/x/b", false), entry("c", "/x/c", undefined)];
    const back = parseRoster(serializeRoster(entries));
    expect(back.map((e) => e.remoteTerminal)).toEqual([true, false, undefined]);
    expect("remoteTerminal" in back[2]!).toBe(false);
    const junk = JSON.stringify({ version: 1, agents: [{ ...entry("d", "/x/d", undefined), remoteTerminal: "yes" }, { ...entry("e", "/x/e", undefined), remoteTerminal: 0 }] });
    for (const e of parseRoster(junk)) expect("remoteTerminal" in e).toBe(false);
  });

  test("latestRosterEntry picks the most recent launch in the folder", () => {
    const list = [entry("s1", "/x/a", true, "2026-12-01T00:00:00.000Z"), entry("s2", "/x/a", false, "2026-12-02T00:00:00.000Z"), entry("s3", "/x/b", true)];
    expect(latestRosterEntry(list, "/x/a")?.session).toBe("s2");
    expect(latestRosterEntry(list, "/x/c")).toBeNull();
  });
});

/* ------------------------------------------------------------- the verb */

describe("burrow remote-terminal default [on|off]", () => {
  test("no argument prints the current value and the file path", () => {
    const { env } = tempEnv();
    const r = io();
    expect(runRemoteTerminalDefault(env, ["default"], r.io)).toBe(0);
    expect(r.out).toEqual([`off\t${machineDefaultPath(env)}`]);
    writeMachineDefault(env, "on");
    const r2 = io();
    runRemoteTerminalDefault(env, ["default"], r2.io);
    expect(r2.out).toEqual([`on\t${machineDefaultPath(env)}`]);
  });

  test("bad arguments exit 2 and write nothing", () => {
    const { env } = tempEnv();
    for (const args of [[], ["default", "maybe"], ["default", "on", "extra"], ["on"]]) {
      const r = io();
      expect(runRemoteTerminalDefault(env, args, r.io)).toBe(2);
      expect(r.err.join("\n")).toContain("remote-terminal default [on|off]");
    }
    expect(existsSync(machineDefaultPath(env))).toBe(false);
  });

  test("on writes the file and nothing else: no folder record, no roster", () => {
    const { env, home } = tempEnv();
    const a = connectedFolder(env, home, "a");
    const b = connectedFolder(env, home, "b");
    writeRoster(env, home, [entry("burrow-a", a, undefined), entry("burrow-b", b, false)]);
    const rosterBefore = readFileSync(rosterPath(home, env), "utf8");
    const agentsBefore = snapshot(agentsDir(env));
    const r = io();
    expect(runRemoteTerminalDefault(env, ["default", "on"], r.io)).toBe(0);
    expect(readMachineDefault(env)).toBe("on");
    expect(marker(env, a)).toBeNull();
    expect(marker(env, b)).toBeNull();
    expect(snapshot(agentsDir(env))).toEqual(agentsBefore);
    expect(readFileSync(rosterPath(home, env), "utf8")).toBe(rosterBefore);
  });

  test("off clears a default-only marker, keeps a roster-true folder, and names what it switched off", () => {
    const { env, home } = tempEnv();
    const byDefault = connectedFolder(env, home, "bydefault");
    const byFlag = connectedFolder(env, home, "byflag");
    const handSet = connectedFolder(env, home, "handset");
    const relaunched = connectedFolder(env, home, "relaunched");
    expect(setRemoteTerminal(env, byDefault, "burrow-bydefault").ok).toBe(true);
    expect(setRemoteTerminal(env, byFlag, "burrow-byflag").ok).toBe(true);
    expect(setRemoteTerminal(env, handSet, "burrow-handset").ok).toBe(true);
    expect(setRemoteTerminal(env, relaunched, "burrow-relaunched").ok).toBe(true);
    writeRoster(env, home, [
      entry("burrow-bydefault", byDefault, undefined),
      entry("burrow-byflag", byFlag, true),
      // An older true, then a later plain launch: the LATEST entry decides.
      entry("burrow-relaunched", relaunched, true, "2026-12-01T00:00:00.000Z"),
      entry("burrow-relaunched-2", relaunched, undefined, "2026-12-02T00:00:00.000Z"),
    ]);
    writeMachineDefault(env, "on");
    const r = io();
    expect(runRemoteTerminalDefault(env, ["default", "off"], r.io)).toBe(0);
    expect(readMachineDefault(env)).toBe("off");
    expect(marker(env, byDefault)).toBeNull();
    expect(marker(env, handSet)).toBeNull();
    expect(marker(env, relaunched)).toBeNull();
    expect(marker(env, byFlag)).toBe("burrow-byflag");
    const said = r.out.join("\n");
    expect(said).toContain(`switched off ${byDefault}`);
    expect(said).toContain(`switched off ${handSet}`);
    expect(said).toContain(`switched off ${relaunched}`);
    expect(said).not.toContain(byFlag);
    expect(r.err).toEqual([]);
  });

  test("through the CLI entry point, under a temp HOME", () => {
    const { env } = tempEnv();
    const run = (args: string[]) =>
      spawnSync("bun", [resolve(REPO, "src/cli.ts"), "remote-terminal", ...args], {
        env: { PATH: process.env.PATH, ...env, TMUX: "" },
        encoding: "utf8",
        timeout: 30_000,
      });
    const on = run(["default", "on"]);
    expect(on.status).toBe(0);
    expect(readMachineDefault(env)).toBe("on");
    const show = run(["default"]);
    expect(show.status).toBe(0);
    expect(show.stdout.trim()).toBe(`on\t${machineDefaultPath(env)}`);
    expect(run(["default", "sideways"]).status).toBe(2);
  });
});

/* ------------------------------------------------- the permission rule */

describe("the permission rule is untouched", () => {
  test("git diff origin/main -- src/terminal/permission.ts is empty", () => {
    const has = spawnSync("git", ["rev-parse", "--verify", "--quiet", "origin/main"], { cwd: REPO, encoding: "utf8" });
    if (has.status !== 0) return; // a checkout without the remote ref (e.g. a tarball)
    const diff = spawnSync("git", ["diff", "origin/main", "--", "src/terminal/permission.ts"], { cwd: REPO, encoding: "utf8" });
    expect(diff.status).toBe(0);
    expect(diff.stdout).toBe("");
  });
});
