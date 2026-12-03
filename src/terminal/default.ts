/**
 * The machine-level remote-terminal default (task 01a23dcd), and the ONE
 * resolver every caller (launch, restore, watch) asks whether the terminal is
 * on for a folder.
 *
 * The setting lives in its own file, `<config>/burrow/remote-terminal.json`,
 * beside the `agents/` records the watch already reads:
 *
 *  - not config.json: a machine without one would gain a legacy
 *    single-connection config with an empty URL and runtime id;
 *  - not state.json: `burrow claude` rewrites it whole and would drop the key.
 *
 * The document is `{"default": "on"}` or `{"default": "off"}`. Anything else
 * (missing, unreadable, malformed, another value) reads as "off": fail closed.
 *
 * THE DEFAULT ONLY SUPPLIES THE OPT-IN. It never decides which kinds may have a
 * terminal: every "on" still goes through setRemoteTerminal (host.ts), which
 * asks remoteTerminalPermission and refuses a kind outside the enableable list.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalDir, listAgentConnections } from "../agent_connections.ts";
import { configEntry } from "../paths.ts";
import { parseRoster, rosterPath, type RosterEntry } from "../roster.ts";
import { remoteTerminalOf, setRemoteTerminal } from "./host.ts";

type Env = Record<string, string | undefined>;

export type MachineDefault = "on" | "off";

/** `<config>/burrow/remote-terminal.json`, honouring XDG_CONFIG_HOME. */
export function machineDefaultPath(env: Env = process.env): string {
  return configEntry("remote-terminal.json", env);
}

/** Parse the document. Anything but exactly `"on"` is "off". Pure. */
export function parseMachineDefault(text: string): MachineDefault {
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && (raw as { default?: unknown }).default === "on") return "on";
  } catch {
    // Malformed: off.
  }
  return "off";
}

/** Whitelisted: only the `default` key is ever written. */
export function serializeMachineDefault(value: MachineDefault): string {
  const out: Record<string, unknown> = {};
  for (const key of ["default"] as const) {
    if (key === "default") out[key] = value === "on" ? "on" : "off";
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** The machine default. Never throws; a missing or unreadable file is "off". */
export function readMachineDefault(env: Env = process.env): MachineDefault {
  try {
    return parseMachineDefault(readFileSync(machineDefaultPath(env), "utf8"));
  } catch {
    return "off";
  }
}

/** Write the machine default: tmp file plus rename, mode 0600. Returns the path. */
export function writeMachineDefault(env: Env, value: MachineDefault): string {
  const path = machineDefaultPath(env);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, serializeMachineDefault(value), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return path;
}

export type RemoteTerminalWhy = "flag" | "explicit off" | "machine default" | "none";

export interface RemoteTerminalInputs {
  /** This launch's explicit flag: `--remote-terminal` (true), `--no-remote-terminal` (false), neither (undefined). */
  launch: boolean | undefined;
  /** The folder's roster entry: `true`, `false`, or absent (follow the default). */
  roster: boolean | undefined;
  machineDefault: MachineDefault;
}

/**
 * Is the terminal on? Pure. Precedence: this launch's explicit flag, then the
 * roster entry's explicit value, then the machine default, then off.
 *
 * This is the OPT-IN only. Permission is not decided here.
 */
export function resolveRemoteTerminal(i: RemoteTerminalInputs): { on: boolean; why: RemoteTerminalWhy } {
  if (i.launch === true) return { on: true, why: "flag" };
  if (i.launch === false) return { on: false, why: "explicit off" };
  if (i.roster === true) return { on: true, why: "flag" };
  if (i.roster === false) return { on: false, why: "explicit off" };
  if (i.machineDefault === "on") return { on: true, why: "machine default" };
  return { on: false, why: "none" };
}

/** The most recent roster entry launched in `dir`, or null. Pure. */
export function latestRosterEntry(entries: RosterEntry[], dir: string): RosterEntry | null {
  const canon = canonicalDir(dir);
  const here = entries.filter((e) => canonicalDir(e.cwd) === canon);
  here.sort((a, b) => (a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : 0));
  return here.at(-1) ?? null;
}

function readRosterQuiet(env: Env): RosterEntry[] {
  try {
    return parseRoster(readFileSync(rosterPath(env.HOME ?? "", env), "utf8"));
  } catch {
    return [];
  }
}

/**
 * `burrow remote-terminal default [on|off]`.
 *
 *  - no argument: print the current value and the file path;
 *  - `on`: write the file, nothing else (no folder record, no roster);
 *  - `off`: write the file, then clear the marker of every folder whose latest
 *    roster entry is not explicitly `remoteTerminal: true`, naming each one. A
 *    folder launched with the flag keeps its terminal.
 */
export function runRemoteTerminalDefault(
  env: Env,
  args: string[],
  io: { out(line: string): void; err(line: string): void },
  name = "burrow",
): number {
  const [sub, value, ...extra] = args;
  if (sub !== "default" || extra.length > 0 || (value !== undefined && value !== "on" && value !== "off")) {
    io.err(`${name} remote-terminal: usage: ${name} remote-terminal default [on|off]`);
    return 2;
  }
  if (value === undefined) {
    io.out(`${readMachineDefault(env)}\t${machineDefaultPath(env)}`);
    return 0;
  }
  let path: string;
  try {
    path = writeMachineDefault(env, value);
  } catch (error) {
    io.err(`${name} remote-terminal: could not write ${machineDefaultPath(env)}: ${(error as Error).message}`);
    return 1;
  }
  io.out(`${name} remote-terminal: default ${value} (${path})`);
  if (value === "on") return 0;
  const roster = readRosterQuiet(env);
  for (const conn of listAgentConnections(env)) {
    if (remoteTerminalOf(conn.record) === null) continue;
    if (latestRosterEntry(roster, conn.record.dir)?.remoteTerminal === true) continue;
    const res = setRemoteTerminal(env, conn.record.dir, null);
    if (res.ok) io.out(`${name} remote-terminal: switched off ${conn.record.dir}`);
    else io.err(`${name} remote-terminal: could not switch off ${conn.record.dir}: ${res.reason}`);
  }
  return 0;
}
