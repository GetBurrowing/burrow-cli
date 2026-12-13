/**
 * ONE CONNECTION PER AGENT FOLDER.
 *
 * A machine hosts more than one agent, and each agent folder is federated as
 * its own runtime — often on different Burrow installs. Through 0.7.0 the CLI
 * kept ONE connection per machine (`config.json` + `credentials.json`), so
 * `suite init` in a second folder silently re-pointed the first: the next
 * `suite claude` there saw its own MCP entries as "stale" against the machine
 * connection and rewrote them with the other agent's runtime, URL and token.
 *
 * So the connection is keyed by the folder:
 *
 *   <configDir>/agents/<key>.json              {dir, burrowUrl, runtimeId, headerNames, tokenEnv?, tokenRef?, keychainService?}
 *   <configDir>/agents/<key>.credentials.json  {token, headers}, mode 0600
 *
 * where key = `<sanitized basename>-<sha256(canonical dir)[0:16]>` — the same
 * readable-half-plus-digest rule tmux session names use (see tmux.ts).
 *
 * WHY ONE FILE PAIR PER FOLDER rather than a map inside config.json:
 *   - `suite init` in folder B physically cannot change folder A's bytes, so
 *     isolation is structural rather than a read-modify-write discipline;
 *   - restore and watch can start N `suite claude` at once with no lost update;
 *   - one key names both the config and the secret, so they rotate and delete
 *     together.
 *
 * BOTH FILES LIVE OUTSIDE THE AGENT FOLDER, under the user config dir, and go
 * through the same git write guard as config.json — the token is never written
 * inside an agent folder.
 *
 * The legacy machine connection in config.json / credentials.json is never
 * written or deleted here, and never used to identify or wire a folder. It is
 * read only by {@link legacyConnection}, for reporting.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { projectKeys } from "./claude_wiring.ts";
import { DEFAULT_SESSION_NAMING, emptyConfig, parseConfig, type SuiteConfig } from "./config.ts";
import { assertWritable, configEntry, configPath, gitProbe, type GitProbe } from "./paths.ts";
import { legacyFallbackDir } from "./migrate.ts";
import { LegacyNameConflict, URL_KEY, configUrl } from "./legacy_names.ts";
import { sanitizeSessionName } from "./tmux.ts";

type Env = Record<string, string | undefined>;

export const AGENTS_DIRNAME = "agents";

/** The identity of one agent folder's connection. Holds no secret, ever. */
export interface AgentRecord {
  /** The canonical folder this record belongs to. */
  dir: string;
  suiteUrl: string;
  runtimeId: string;
  headerNames: string[];
  tokenEnv?: string;
  tokenRef?: string;
  keychainService?: string;
  /**
   * Who may edit this agent's config files from the Burrow install
   * (src/host/access.ts). Absent reads as "off". Not a secret.
   */
  configAccess?: "owner_only" | "admins";
  /**
   * The agent session this folder's remote terminal is switched on for
   * (src/terminal/host.ts). Set by `burrow claude|hermes --remote-terminal`,
   * cleared by the next launch with no flag, and when that session ends unless
   * the launch asked for it (the roster's `remoteTerminal`); set again by a
   * `burrow restore` replay of a launch that asked for it. Absent is off. Not a
   * secret.
   */
  remoteTerminal?: string;
  /**
   * `joined` (0.29.0, `burrow hermes --join`): this folder's agent rides the
   * person's OWN Hermes gateway at {@link hermesHome}; Burrow runs no session
   * for it and restore never starts it. Absent: an agent Burrow runs. Not a secret.
   */
  mode?: "joined";
  /** The Hermes home a `joined` agent is added to. */
  hermesHome?: string;
}

export interface AgentSecrets {
  token: string;
  headers: Record<string, string>;
}

export interface AgentConnection {
  record: AgentRecord;
  /** The record path, `<configDir>/agents/<key>.json`. */
  path: string;
}

export interface AgentLookup {
  connection: AgentConnection | null;
  /** Record files found at a candidate's key whose stored `dir` is a different folder. Ignored. */
  mismatched: string[];
}

export function agentsDir(env: Env = process.env): string {
  return configEntry(AGENTS_DIRNAME, env);
}

/** The folder as the store keys it: symlinks resolved when it exists, else just absolute. */
export function canonicalDir(dir: string): string {
  const abs = resolve(dir);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function agentKey(dir: string): string {
  const canon = canonicalDir(dir);
  return `${sanitizeSessionName(basename(canon))}-${createHash("sha256").update(canon).digest("hex").slice(0, 16)}`;
}

export function agentConfigPath(env: Env, dir: string): string {
  return resolve(agentsDir(env), `${agentKey(dir)}.json`);
}

export function agentCredentialsPath(env: Env, dir: string): string {
  return resolve(agentsDir(env), `${agentKey(dir)}.credentials.json`);
}

/**
 * A second agents directory to read single records from, or null. Only ever
 * the pre-0.9.0 one, and only while the migration says it can still hold a
 * record 0.9 must read: a record it refused to move, or, before the migration
 * has run at all, any record (see migrate.ts legacyFallbackDir).
 */
function legacyAgentsDir(env: Env): string | null {
  return legacyFallbackDir("config", AGENTS_DIRNAME, env);
}

/**
 * The directory that holds `dir`'s record for READING: the resolved agents dir
 * when the record is there, else the pre-0.9.0 one when only it has the key.
 * READ-ONLY: a legacy record is never copied, moved or rewritten from here; migrate.ts moves it. The
 * record and its credentials are read from the same directory, so a key's pair
 * is never split across the two.
 */
function agentsDirForRead(env: Env, dir: string): string {
  const primary = agentsDir(env);
  const name = `${agentKey(dir)}.json`;
  if (existsSync(resolve(primary, name))) return primary;
  const legacy = legacyAgentsDir(env);
  if (legacy !== null && existsSync(resolve(legacy, name))) return legacy;
  return primary;
}

/** Where `dir`'s record is read from (see {@link agentsDirForRead}); writes always use {@link agentConfigPath}. */
export function agentConfigReadPath(env: Env, dir: string): string {
  return resolve(agentsDirForRead(env, dir), `${agentKey(dir)}.json`);
}

/** Where `dir`'s credentials are read from: beside the record that is read. */
export function agentCredentialsReadPath(env: Env, dir: string): string {
  return resolve(agentsDirForRead(env, dir), `${agentKey(dir)}.credentials.json`);
}

/* ------------------------------------------------------------------------- */
/* Serialisation — a whitelist, so no secret can land in the record           */
/* ------------------------------------------------------------------------- */

const isEnvName = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v);
const isRefString = (v: unknown): v is string =>
  typeof v === "string" && (v.startsWith("file:") || v.startsWith("keychain:"));

/** The exact bytes of a record. Pure. */
export function serializeAgentRecord(record: AgentRecord): string {
  const out: Record<string, unknown> = {
    dir: record.dir,
    [URL_KEY]: record.suiteUrl,
    runtimeId: record.runtimeId,
    headerNames: [...record.headerNames].map((n) => n.trim()).filter((n) => n !== ""),
  };
  if (record.tokenEnv !== undefined) {
    if (!isEnvName(record.tokenEnv)) throw new Error("agent record tokenEnv must be an environment variable name");
    out.tokenEnv = record.tokenEnv;
  }
  if (record.tokenRef !== undefined) {
    if (!isRefString(record.tokenRef)) throw new Error("agent record tokenRef must be a file: or keychain: ref");
    out.tokenRef = record.tokenRef;
  }
  if (record.keychainService !== undefined && record.keychainService !== "") out.keychainService = record.keychainService;
  if (record.configAccess === "owner_only" || record.configAccess === "admins") out.configAccess = record.configAccess;
  if (typeof record.remoteTerminal === "string" && record.remoteTerminal !== "") out.remoteTerminal = record.remoteTerminal;
  if (record.mode === "joined") {
    out.mode = "joined";
    if (typeof record.hermesHome === "string" && record.hermesHome !== "") out.hermes_home = record.hermesHome;
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

/**
 * Parse a record, or null when it is not one. Never throws. A record holding
 * only the pre-0.11.0 `suiteUrl` key reads the same (it is renamed at the
 * agent's next start); one holding both `suiteUrl` and `burrowUrl` is not a
 * record — the start refuses it by name (legacy_names.ts).
 */
export function parseAgentRecord(text: string): AgentRecord | null {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof raw.dir !== "string" || raw.dir === "") return null;
  let url: unknown;
  try {
    url = configUrl(raw);
  } catch (e) {
    if (e instanceof LegacyNameConflict) return null;
    throw e;
  }
  if (typeof url !== "string" || typeof raw.runtimeId !== "string") return null;
  const names = Array.isArray(raw.headerNames) ? raw.headerNames.filter((n): n is string => typeof n === "string") : [];
  return {
    dir: raw.dir,
    suiteUrl: url,
    runtimeId: raw.runtimeId,
    headerNames: names,
    ...(isEnvName(raw.tokenEnv) ? { tokenEnv: raw.tokenEnv } : {}),
    ...(isRefString(raw.tokenRef) ? { tokenRef: raw.tokenRef } : {}),
    ...(typeof raw.keychainService === "string" && raw.keychainService !== ""
      ? { keychainService: raw.keychainService }
      : {}),
    ...(raw.configAccess === "owner_only" || raw.configAccess === "admins" ? { configAccess: raw.configAccess } : {}),
    ...(typeof raw.remoteTerminal === "string" && raw.remoteTerminal !== "" ? { remoteTerminal: raw.remoteTerminal } : {}),
    ...(raw.mode === "joined" ? { mode: "joined" as const } : {}),
    ...(raw.mode === "joined" && typeof raw.hermes_home === "string" && raw.hermes_home !== "" ? { hermesHome: raw.hermes_home } : {}),
  };
}

function parseSecrets(text: string): AgentSecrets | null {
  try {
    const raw = JSON.parse(text) as { token?: unknown; headers?: unknown };
    const headers: Record<string, string> = {};
    if (typeof raw.headers === "object" && raw.headers !== null) {
      for (const [k, v] of Object.entries(raw.headers as Record<string, unknown>)) {
        if (typeof v === "string" && v !== "") headers[k] = v;
      }
    }
    return { token: typeof raw.token === "string" ? raw.token : "", headers };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------- */
/* Write                                                                      */
/* ------------------------------------------------------------------------- */

/** Write `body` to `target` via a sibling temp file and a rename, at `mode`. */
function atomicWrite(target: string, body: string, mode: number): void {
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmp, body, { mode });
    // writeFileSync's mode applies only on create; re-apply in case it did not.
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  chmodSync(target, mode);
}

export interface AgentWriteOptions {
  probe?: GitProbe;
}

/**
 * Save `dir`'s connection: the record and its secrets. Both destinations are
 * checked by the write guard BEFORE anything is created, so a refused write
 * leaves nothing behind. Writes nothing for any other folder.
 */
export function writeAgentConnection(
  env: Env,
  dir: string,
  config: Pick<SuiteConfig, "suiteUrl" | "runtimeId" | "headerNames" | "tokenEnv" | "tokenRef" | "keychainService">,
  secrets: AgentSecrets,
  options: AgentWriteOptions = {},
): { configPath: string; credentialsPath: string } {
  const probe = options.probe ?? gitProbe;
  const canon = canonicalDir(dir);
  const recordPath = agentConfigPath(env, canon);
  const credsPath = agentCredentialsPath(env, canon);
  const previous = readAgentRecordExact(env, canon);
  assertWritable(recordPath, probe);
  assertWritable(credsPath, probe);
  const record: AgentRecord = {
    dir: canon,
    suiteUrl: config.suiteUrl,
    runtimeId: config.runtimeId,
    headerNames: config.headerNames,
    ...(config.tokenEnv !== undefined ? { tokenEnv: config.tokenEnv } : {}),
    ...(config.tokenRef !== undefined ? { tokenRef: config.tokenRef } : {}),
    ...(config.keychainService !== undefined ? { keychainService: config.keychainService } : {}),
    // Re-running init must not silently turn config editing back off (or on).
    ...(previous?.record.configAccess !== undefined ? { configAccess: previous.record.configAccess } : {}),
  };
  const recordBody = serializeAgentRecord(record);
  const credsBody = `${JSON.stringify({ token: secrets.token, headers: secrets.headers }, null, 2)}\n`;
  mkdirSync(dirname(recordPath), { recursive: true, mode: 0o700 });
  atomicWrite(credsPath, credsBody, 0o600);
  atomicWrite(recordPath, recordBody, 0o600);
  return { configPath: recordPath, credentialsPath: credsPath };
}

/**
 * Save `dir`'s record ONLY, for an agent whose identity names its token by
 * reference (a stamped root's `burrow.json`): no credentials file is written,
 * and one already there is left as it is. The opt-ins already on the record
 * (config access, the remote terminal) are kept. Written only when the bytes
 * change, through the same write guard.
 */
export function writeAgentRecord(
  env: Env,
  dir: string,
  config: Pick<SuiteConfig, "suiteUrl" | "runtimeId" | "headerNames" | "tokenRef" | "keychainService">,
  options: AgentWriteOptions & { joined?: { hermesHome: string } } = {},
): { configPath: string; changed: boolean } {
  const canon = canonicalDir(dir);
  const recordPath = agentConfigPath(env, canon);
  const previous = readAgentRecordExact(env, canon);
  const record: AgentRecord = {
    dir: canon,
    suiteUrl: config.suiteUrl,
    runtimeId: config.runtimeId,
    headerNames: config.headerNames,
    ...(config.tokenRef !== undefined ? { tokenRef: config.tokenRef } : {}),
    ...(config.keychainService !== undefined ? { keychainService: config.keychainService } : {}),
    ...(previous?.record.configAccess !== undefined ? { configAccess: previous.record.configAccess } : {}),
    ...(previous?.record.remoteTerminal !== undefined ? { remoteTerminal: previous.record.remoteTerminal } : {}),
    // A launch that is not a join turns a joined folder back into one Burrow runs.
    ...(options.joined !== undefined ? { mode: "joined" as const, hermesHome: options.joined.hermesHome } : {}),
  };
  const body = serializeAgentRecord(record);
  if (previous !== null && previous.path === recordPath && serializeAgentRecord(previous.record) === body) {
    return { configPath: recordPath, changed: false };
  }
  assertWritable(recordPath, options.probe ?? gitProbe);
  mkdirSync(dirname(recordPath), { recursive: true, mode: 0o700 });
  atomicWrite(recordPath, body, 0o600);
  return { configPath: recordPath, changed: true };
}

/**
 * Blank the token saved beside `dir`'s record, keeping its operator header
 * values. For a folder re-connected by REFERENCE (`burrow init --token-ref`):
 * a stored token wins over the record's `tokenRef` wherever a token is looked
 * up (host/manager.ts tokenOf), so a literal left from an earlier init would
 * keep the folder on the old credential. Writes nothing when there is no file
 * or its token is already empty, and nothing for any other folder. Returns
 * whether it wrote.
 */
export function clearAgentToken(env: Env, dir: string, options: AgentWriteOptions = {}): boolean {
  const canon = canonicalDir(dir);
  const saved = readAgentSecrets(env, canon);
  if (saved === null || saved.token === "") return false;
  const credsPath = agentCredentialsPath(env, canon);
  assertWritable(credsPath, options.probe ?? gitProbe);
  mkdirSync(dirname(credsPath), { recursive: true, mode: 0o700 });
  atomicWrite(credsPath, `${JSON.stringify({ token: "", headers: saved.headers }, null, 2)}\n`, 0o600);
  return true;
}

/* ------------------------------------------------------------------------- */
/* Read                                                                       */
/* ------------------------------------------------------------------------- */

/** The record stored at `dir`'s own key, if it names `dir`. No ancestor lookup. */
export function readAgentRecordExact(env: Env, dir: string): AgentConnection | null {
  const canon = canonicalDir(dir);
  const path = agentConfigReadPath(env, canon);
  if (!existsSync(path)) return null;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const record = parseAgentRecord(text);
  if (record === null || record.dir !== canon) return null;
  return { record, path };
}

/**
 * The connection the agent in `cwd` runs as.
 *
 * Candidates are the folders Claude Code keys local entries under — the folder
 * itself, then its enclosing git work tree's root (claude_wiring.ts
 * projectKeys). The first candidate whose record names exactly that candidate
 * wins. A record at a candidate's key that names some other folder is ignored
 * and reported in `mismatched`. Nothing here ever consults the legacy machine
 * connection.
 */
export function readAgentConnection(env: Env, cwd: string): AgentLookup {
  const mismatched: string[] = [];
  for (const candidate of projectKeys(canonicalDir(cwd))) {
    const path = agentConfigReadPath(env, candidate);
    if (!existsSync(path)) continue;
    let record: AgentRecord | null = null;
    try {
      record = parseAgentRecord(readFileSync(path, "utf8"));
    } catch {
      record = null;
    }
    if (record === null) continue;
    if (record.dir !== candidate) {
      mismatched.push(path);
      continue;
    }
    return { connection: { record, path }, mismatched };
  }
  return { connection: null, mismatched };
}

/** The secrets saved beside `dir`'s record, or null. Never throws. */
export function readAgentSecrets(env: Env, dir: string): AgentSecrets | null {
  const path = agentCredentialsReadPath(env, dir);
  if (!existsSync(path)) return null;
  try {
    return parseSecrets(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Every well-formed record on this machine, sorted by folder. Never throws.
 * Includes a legacy suite-dir record whose key the resolved dir lacks, by the
 * same per-file rule as {@link readAgentConnection}.
 */
export function listAgentConnections(env: Env = process.env): AgentConnection[] {
  const primary = listAgentRecordsIn(agentsDir(env));
  const legacyDir = legacyAgentsDir(env);
  if (legacyDir === null) return primary;
  const have = new Set(primary.map((c) => basename(c.path)));
  const legacy = listAgentRecordsIn(legacyDir).filter((c) => !have.has(basename(c.path)));
  return sortByDir([...primary, ...legacy]);
}

function sortByDir(list: AgentConnection[]): AgentConnection[] {
  return list.sort((x, y) => (x.record.dir < y.record.dir ? -1 : x.record.dir > y.record.dir ? 1 : 0));
}

function listAgentRecordsIn(dir: string): AgentConnection[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: AgentConnection[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith(".credentials.json")) continue;
    const path = resolve(dir, name);
    try {
      const record = parseAgentRecord(readFileSync(path, "utf8"));
      if (record === null) continue;
      // A record copied to the wrong key is not that folder's record.
      if (`${agentKey(record.dir)}.json` !== name) continue;
      out.push({ record, path });
    } catch {
      // unreadable: skipped
    }
  }
  return out.sort((x, y) => (x.record.dir < y.record.dir ? -1 : x.record.dir > y.record.dir ? 1 : 0));
}

/* ------------------------------------------------------------------------- */
/* The machine config — settings, and the legacy connection for reporting      */
/* ------------------------------------------------------------------------- */

function readMachineConfig(env: Env): SuiteConfig | null {
  const path = configPath(env);
  if (!existsSync(path)) return null;
  try {
    return parseConfig(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The single machine-level connection a CLI up to 0.7.0 saved in config.json.
 * READ-ONLY and for REPORTING ONLY: it is assigned to no folder.
 */
export function legacyConnection(env: Env = process.env): { suiteUrl: string; runtimeId: string } | null {
  const machine = readMachineConfig(env);
  if (machine === null || machine.suiteUrl === "" || machine.runtimeId === "") return null;
  return { suiteUrl: machine.suiteUrl, runtimeId: machine.runtimeId };
}

/**
 * The SuiteConfig an agent folder runs on: identity from the folder's record
 * (or none), machine-level settings (session naming, telemetry) from
 * config.json. The legacy connection fields of config.json are never copied.
 */
export function agentConfig(env: Env, record: AgentRecord | null): SuiteConfig {
  const machine = readMachineConfig(env);
  const base: SuiteConfig = {
    ...emptyConfig(),
    sessionNaming: machine?.sessionNaming ?? DEFAULT_SESSION_NAMING,
    ...(machine?.telemetry ? { telemetry: machine.telemetry } : {}),
  };
  if (record === null) return base;
  return {
    ...base,
    suiteUrl: record.suiteUrl,
    runtimeId: record.runtimeId,
    headerNames: [...record.headerNames],
    ...(record.tokenEnv !== undefined ? { tokenEnv: record.tokenEnv } : {}),
    ...(record.tokenRef !== undefined ? { tokenRef: record.tokenRef } : {}),
    ...(record.keychainService !== undefined ? { keychainService: record.keychainService } : {}),
  };
}

/** {@link agentConfig} for whatever record `cwd` resolves to. */
export function agentConfigFor(env: Env, cwd: string): SuiteConfig {
  return agentConfig(env, readAgentConnection(env, cwd).connection?.record ?? null);
}
