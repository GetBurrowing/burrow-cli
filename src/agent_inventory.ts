/**
 * EVERY AGENT ON THIS MACHINE, AND WHETHER EACH IS WIRED AS ITSELF.
 *
 * One row per agent, from three sources that each know part of the answer:
 *
 *   the roster        (roster.ts)          what was started, as which kind, in which session
 *   the folder store  (agent_connections)  which runtime each folder is federated as
 *   ~/.claude.json    local-scope entries  which runtime each folder's Claude ACTUALLY joins as
 *
 * plus each folder's own `.mcp.json` and `burrow.json`, read for comparison.
 *
 * THE INVENTORY IS PURE. Everything it reads arrives in an {@link InventorySource}
 * built by {@link liveInventorySource}; nothing here touches the disk, the
 * network, tmux or `claude`. That is what lets `suite doctor` call it under its
 * read-only rule and lets the tests feed it a machine that never existed.
 *
 * NO TOKEN IS EVER HELD. {@link parseClaudeJson} and {@link parseMcpJson} lift
 * runtime ids and hosts out of files that also carry credentials, and drop the
 * credentials on the floor, so no row, verdict or report line can contain one.
 *
 * NO RUNTIME ID COMES FROM THE LEGACY CONNECTION. A row's runtime id is the
 * folder's record, else its own local Claude entry, else its own `burrow.json`.
 * The 0.7.0 machine connection identifies no folder, so it is reported beside
 * the rows (as `legacy`) and never inside one.
 *
 * `claude mcp get` / `claude mcp list` ARE NEVER RUN for this. They health-check
 * a stdio server by STARTING it, and starting the channel joins Burrow as that
 * runtime a second time.
 */
import type { GatewayInfo } from "./hermes_existing.ts";
import { join } from "node:path";
import type { AgentConnection } from "./agent_connections.ts";
import { parseConfig } from "./config.ts";
import type { RosterEntry } from "./roster.ts";
import { STAMP_FILE } from "./stamp.ts";
import { prefixTwin, sessionNameCandidates, type SessionState } from "./tmux.ts";
import { CHANNEL_SERVER, TOOLS_SERVER } from "./commands/init.ts";
import { registeredId, serverEntry } from "./legacy_names.ts";
import { entryValue } from "./env_names.ts";
import { channelKey, channelStatus, type ChannelRecord, type ChannelStatus } from "./channel_state.ts";

/** The per-folder config file stamped and DeepSeek agents carry in their root. Mirrors deepseek.ts AGENT_CONFIG_FILE. */
export const ROOT_CONFIG_FILE = "burrow.json";
export const MCP_JSON_FILE = ".mcp.json";

/* ------------------------------------------------------------------------- */
/* Shared with `suite status`                                                 */
/* ------------------------------------------------------------------------- */

/** The verbs whose agents are stamped (and so have a `.burrow-stamp.json`). */
export const STAMPED_KINDS: readonly RosterEntry["kind"][] = ["hermes", "openclaw"];

/**
 * The state of a RECORDED agent. `none` from tmux means no session by that
 * name; for an agent the roster says was started, that is an agent that died,
 * not one that never was — so it is `stale`.
 */
export function recordedState(detected: SessionState): SessionState {
  return detected === "none" ? "stale" : detected;
}

/**
 * The last stamp verdict recorded in `<root>/.burrow-stamp.json`. Only the
 * verdict is read out: the record also carries the token REF, and status has
 * no reason to print even that.
 */
export function lastVerdict(text: string | null): string {
  if (text === null) return "none";
  try {
    const v = (JSON.parse(text) as { verdict?: unknown }).verdict;
    return v === "pass" || v === "fail" || v === "unparseable" ? v : "unreadable";
  } catch {
    return "unreadable";
  }
}

/* ------------------------------------------------------------------------- */
/* What a Claude config file says, minus every secret                         */
/* ------------------------------------------------------------------------- */

/**
 * Where a credential sits at rest, decided from the SHAPE of a stored token
 * slot (a ref's scheme, an env reference, a non-empty literal). The value is
 * never kept, compared or printed. `keychain`/`file`: a ref; `env`: an
 * environment reference; `inline`: the value itself in a config file; `none`.
 */
export type TokenAtRest = "keychain" | "file" | "env" | "inline" | "none";

/** {@link TokenAtRest} of one stored token slot. Pure; keeps nothing. */
export function atRestOf(slot: string | null | undefined): TokenAtRest {
  if (slot === null || slot === undefined || slot.trim() === "") return "none";
  if (slot.startsWith("keychain:")) return "keychain";
  if (slot.startsWith("file:")) return "file";
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(slot.trim())) return "env";
  return "inline";
}

/** One folder's Burrow entries, as identity only. Never a token. */
export interface EntryIdentity {
  /** burrow-channel (or, unmigrated, suite-channel) env BURROW_RUNTIME_ID, else SUITE_RUNTIME_ID, or null. */
  runtimeId: string | null;
  /** The same entry's BURROW_URL, else SUITE_URL, or null. */
  channelUrl: string | null;
  /** The tools entry's url (`burrow`, or an unmigrated folder's old id from legacy_names.ts), or null. */
  toolsUrl: string | null;
  /**
   * The SHAPE of the channel entry's token slot (BURROW_TOKEN, else
   * SUITE_TOKEN), when it has one. Never the value. Absent: no token slot.
   */
  tokenAtRest?: TokenAtRest;
}

/** ~/.claude.json reduced to what the inventory may know. */
export interface ClaudeJsonView {
  /** Local-scope Burrow entries, by the project key Claude Code stores them under. */
  projects: Record<string, EntryIdentity>;
  /** User-scope (top-level `mcpServers`) Burrow entries: these apply to EVERY folder without local ones. */
  userScope: Array<{ name: string; runtimeId: string | null }>;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

/** The identity half of a `mcpServers` map, or null when it has no Burrow entry. Drops every token. */
function identityOf(servers: unknown): EntryIdentity | null {
  if (typeof servers !== "object" || servers === null) return null;
  const map = servers as Record<string, unknown>;
  // Either generation of ids: a folder whose agent has not restarted since 0.11.0 has the old ones.
  const channel = serverEntry(map, CHANNEL_SERVER) as { env?: Record<string, unknown> } | undefined;
  const tools = serverEntry(map, TOOLS_SERVER) as { url?: unknown } | undefined;
  const hasChannel = typeof channel === "object" && channel !== null;
  const hasTools = typeof tools === "object" && tools !== null;
  if (!hasChannel && !hasTools) return null;
  const env = hasChannel && typeof channel.env === "object" && channel.env !== null ? channel.env : {};
  // Classified here and dropped: only the shape leaves this function.
  const tokenAtRest = atRestOf(entryValue(env, "TOKEN"));
  return {
    runtimeId: entryValue(env, "RUNTIME_ID") ?? null,
    channelUrl: entryValue(env, "URL") ?? null,
    toolsUrl: hasTools ? str(tools.url) : null,
    ...(tokenAtRest === "none" ? {} : { tokenAtRest }),
  };
}

/** Parse ~/.claude.json into a {@link ClaudeJsonView}, or null when it is not JSON. Never throws. */
export function parseClaudeJson(text: string): ClaudeJsonView | null {
  let raw: { projects?: unknown; mcpServers?: unknown };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    raw = parsed as typeof raw;
  } catch {
    return null;
  }
  const projects: Record<string, EntryIdentity> = {};
  if (typeof raw.projects === "object" && raw.projects !== null) {
    for (const [key, project] of Object.entries(raw.projects as Record<string, unknown>)) {
      const id = identityOf((project as { mcpServers?: unknown } | null)?.mcpServers);
      if (id !== null) projects[key] = id;
    }
  }
  const userScope: ClaudeJsonView["userScope"] = [];
  if (typeof raw.mcpServers === "object" && raw.mcpServers !== null) {
    const top = raw.mcpServers as Record<string, unknown>;
    for (const canonical of [CHANNEL_SERVER, TOOLS_SERVER]) {
      const name = registeredId(top, canonical);
      const entry = top[name];
      if (typeof entry !== "object" || entry === null) continue;
      const env = (entry as { env?: Record<string, unknown> }).env;
      userScope.push({ name, runtimeId: canonical === CHANNEL_SERVER ? (entryValue(env, "RUNTIME_ID") ?? null) : null });
    }
  }
  return { projects, userScope };
}

/** A folder's own `.mcp.json` as identity, or null. Same reduction: no token survives. */
export function parseMcpJson(text: string | null): EntryIdentity | null {
  if (text === null) return null;
  try {
    return identityOf((JSON.parse(text) as { mcpServers?: unknown } | null)?.mcpServers);
  } catch {
    return null;
  }
}

/** The lowercased host of a URL, any scheme, or null. */
export function hostOf(url: string | null | undefined): string | null {
  if (url === null || url === undefined) return null;
  try {
    return new URL(url.trim()).host.toLowerCase() || null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------- */
/* Wiring: do the sources agree on which runtime this folder is?              */
/* ------------------------------------------------------------------------- */

export type Wiring = "match" | "cross_wired" | "unrecorded" | "unknown";

/** One source's claim about a folder: the runtime it names and the Burrow hosts it points at. */
export interface WiringClaim {
  source: "record" | "entry" | ".mcp.json";
  runtimeId: string | null;
  hosts: string[];
}

export interface FolderWiring {
  wiring: Wiring;
  claims: WiringClaim[];
}

function claimOf(source: WiringClaim["source"], id: EntryIdentity): WiringClaim {
  const hosts = [hostOf(id.channelUrl), hostOf(id.toolsUrl)].filter((h): h is string => h !== null);
  return { source, runtimeId: id.runtimeId, hosts };
}

/**
 * Compare what the record, the folder's local Claude entry and its `.mcp.json`
 * each say. Any two that name different runtimes, or different Burrow hosts, is
 * `cross_wired`. Pure.
 *
 *  - `entry` null means ~/.claude.json could not be read: `unknown` unless the
 *    other two already disagree.
 *  - No record and nothing disagreeing: `unrecorded`.
 *  - A record and no other source to compare against: `unknown` — nothing is
 *    wired yet, so nothing can be said to match.
 */
export function folderWiring(
  record: AgentConnection["record"] | null,
  entry: EntryIdentity | null | undefined,
  mcpJson: EntryIdentity | null,
): FolderWiring {
  const claims: WiringClaim[] = [];
  if (record !== null) {
    claims.push({
      source: "record",
      runtimeId: record.runtimeId,
      hosts: [hostOf(record.suiteUrl)].filter((h): h is string => h !== null),
    });
  }
  if (entry !== null && entry !== undefined) claims.push(claimOf("entry", entry));
  if (mcpJson !== null) claims.push(claimOf(".mcp.json", mcpJson));

  const ids = new Set(claims.map((c) => c.runtimeId).filter((v): v is string => v !== null));
  const hosts = new Set(claims.flatMap((c) => c.hosts));
  if (ids.size > 1 || hosts.size > 1) return { wiring: "cross_wired", claims };
  if (record === null) return { wiring: "unrecorded", claims };
  if (entry === null) return { wiring: "unknown", claims };
  if (claims.length < 2) return { wiring: "unknown", claims };
  return { wiring: "match", claims };
}

/* ------------------------------------------------------------------------- */
/* The inventory                                                              */
/* ------------------------------------------------------------------------- */

/** Everything the inventory reads, already read. Built live by the caller. */
export interface InventorySource {
  records: AgentConnection[];
  roster: RosterEntry[];
  /** null: ~/.claude.json exists and could not be read or parsed. Absent file: empty view. */
  claudeJson: ClaudeJsonView | null;
  /** The machine-level session naming rule (config.json), for a never-launched agent's session name. */
  sessionNaming: "cwd" | "runtime";
  /** A file's text, or null. Never throws. Used for `.mcp.json`, `burrow.json` and the stamp record. */
  readFile(path: string): string | null;
  /** The canonical form of a folder. Default: as given. */
  canon?(dir: string): string;
  /** The project keys Claude Code may store a folder's local entries under. Default: the folder alone. */
  keysFor?(dir: string): string[];
  /**
   * Whether a non-empty token is saved beside `dir`'s record. A yes/no, never
   * the value. Default: no.
   */
  tokenSaved?(dir: string): boolean;
  /**
   * The channel state file `burrow channel-run` keeps under a key (a session
   * name, or `runtime-<id>`), or null. Default: none, so every row is `unknown`.
   */
  channelRecord?(key: string): ChannelRecord | null;
  /**
   * 0.28.0: a Hermes agent's channel record, folded from its HERMES_HOME's
   * gateway log (channel_state.ts readHermesChannelRecord), or null. Read on
   * demand; nothing is written. Default: none, so Hermes rows are `unknown`.
   */
  hermesChannelRecord?(hermesHome: string): ChannelRecord | null;
  /** Whether a pid is running. Default: no. */
  pidAlive?(pid: number): boolean;
  /**
   * 0.29.0: the person's OWN gateway for a joined agent's home
   * (hermes_existing.ts probeGateway: gateway.pid plus the process's args,
   * never a lock). Default: unknown.
   */
  joinedGateway?(hermesHome: string): Promise<GatewayInfo>;
  /** 0.29.0: whether a channel part changed after that gateway started (hermes_existing.ts channelNewerThanGateway). Default: no. */
  joinedRestartNeeded?(hermesHome: string): boolean;
}

export interface InventoryRow {
  session: string;
  kind: RosterEntry["kind"] | null;
  root: string;
  runtime_id: string | null;
  suite_url: string | null;
  state: SessionState;
  /**
   * Claude rows: from the session's channel file (channel_state.ts
   * channelStatus). Hermes rows (0.28.0): from the gateway's own log, folded
   * into the same record shape and mapped the same way (the gateway's pid
   * stands in for the channel's). Every other kind, and anything this
   * machine cannot vouch for: `unknown`.
   */
  channel: ChannelStatus;
  /** When the channel entered that state, or null with `unknown`. */
  channel_since: string | null;
  verdict: string | null;
  recorded: boolean;
  wiring: Wiring;
  /**
   * Where this agent's credential sits at rest. A class, never the value.
   * Hermes rows are always `file`: whatever ref the agent was stamped with
   * (a `keychain:` ref included), the stamp materialises the token into the
   * one sanctioned 0600 file under `$HERMES_HOME/mcp-tokens`, which is what
   * the channel plugin reads (it has no keychain resolver).
   */
  token_at_rest: TokenAtRest;
  /**
   * Whether the running agent's process tree holds the token VALUE in a
   * child's environment: the Claude channel when its entry carries the token
   * (literal or env reference), the Codex bridge (CODEX_SUITE_MCP_BEARER) and
   * DeepSeek's dsh (BURROW_RUNTIME_TOKEN). Surfaced, not hidden. Hermes:
   * false; the gateway's environment is the allowlist plus HERMES_HOME, and
   * the plugin reads the token from its file.
   */
  token_in_child_env: boolean;
  /**
   * 0.28.0: where the token this agent STARTS FROM is sourced: the class of
   * the ref it was stamped or recorded with. Equal to `token_at_rest` for
   * every kind but Hermes, whose `token_at_rest` is `file` (the 0600 copy
   * the plugin reads) while its source is the `keychain:` ref the app saved.
   * A caller asking "is this agent's token in the keychain?" reads this.
   */
  token_source: TokenAtRest;
  /** Not emitted in the contract: what doctor names when it reports cross-wiring. */
  claims: WiringClaim[];
  /**
   * 0.29.0, additive, joined agents only (`burrow hermes --join`): the agent
   * rides the person's OWN Hermes gateway. `state` is that gateway's (live
   * when it runs, never stale or none for a missing Burrow session),
   * `channel` is folded from its home's gateway.log since its start, and
   * `actions` is `[remove]`: joined mode has no Stop.
   */
  mode?: "joined";
  hermes_home?: string;
  gateway_state?: GatewayInfo["state"];
  gateway_pid?: number | null;
  gateway_supervisor?: GatewayInfo["supervisor"];
  restart_needed?: boolean;
  actions?: "remove"[];
}

/** How a row's session state is found. Injected: tmux is I/O. */
export type DetectState = (session: string, kind: RosterEntry["kind"] | null) => Promise<SessionState>;

function suiteUrlFromTools(url: string | null): string | null {
  if (url === null) return null;
  try {
    const u = new URL(url);
    u.pathname = u.pathname.replace(/\/mcp\/?$/, "") || "/";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function rootConfig(src: InventorySource, dir: string): { runtimeId: string; suiteUrl: string; tokenRef: string | null } | null {
  const text = src.readFile(join(dir, ROOT_CONFIG_FILE));
  if (text === null) return null;
  try {
    const c = parseConfig(text);
    return { runtimeId: c.runtimeId, suiteUrl: c.suiteUrl, tokenRef: c.tokenRef ?? null };
  } catch {
    return null;
  }
}

/**
 * Where a folder record's credential sits: a token saved beside the record
 * first (it wins wherever a token is looked up, host/manager.ts tokenOf), then
 * the record's ref, then its env name.
 */
export function recordAtRest(record: AgentConnection["record"] | null, tokenSaved: boolean): TokenAtRest {
  if (record === null) return "none";
  if (tokenSaved) return "inline";
  if (record.tokenRef !== undefined) return atRestOf(record.tokenRef);
  if (record.tokenEnv !== undefined) return "env";
  return "none";
}

/** One row's token fields, by kind. Pure. */
export function tokenFields(
  kind: RosterEntry["kind"] | null,
  record: AgentConnection["record"] | null,
  tokenSaved: boolean,
  entry: EntryIdentity | null | undefined,
  own: { tokenRef: string | null } | null,
): { token_at_rest: TokenAtRest; token_in_child_env: boolean; token_source: TokenAtRest } {
  switch (kind) {
    case "hermes": {
      // The Hermes channel reads the sanctioned 0600 token file the stamp
      // materialises (at rest: file). The token is SOURCED from the ref the
      // stamp recorded in the root's burrow.json, else the folder record's.
      const own_ = atRestOf(own?.tokenRef);
      return { token_at_rest: "file", token_in_child_env: false, token_source: own_ !== "none" ? own_ : recordAtRest(record, tokenSaved) };
    }
    case "openclaw": {
      const t = atRestOf(own?.tokenRef);
      return { token_at_rest: t, token_in_child_env: false, token_source: t };
    }
    case "codex":
    case "deepseek": {
      const fromRecord = recordAtRest(record, tokenSaved);
      const t = fromRecord === "none" && own !== null ? atRestOf(own.tokenRef) : fromRecord;
      return { token_at_rest: t, token_in_child_env: true, token_source: t };
    }
    default: {
      // Claude, or a folder never launched: its channel entry is what runs.
      if (entry !== null && entry !== undefined && entry.tokenAtRest !== undefined) {
        const t = entry.tokenAtRest;
        return { token_at_rest: t, token_in_child_env: t === "inline" || t === "env", token_source: t };
      }
      const t = recordAtRest(record, tokenSaved);
      return { token_at_rest: t, token_in_child_env: false, token_source: t };
    }
  }
}

/** The HERMES_HOME a Hermes roster entry runs with: its relaunch's `--hermes-home`, else `<root>/.hermes`. */
export function hermesHomeOf(entry: Pick<RosterEntry, "command" | "cwd">): string {
  const i = entry.command.indexOf("--hermes-home");
  const value = i >= 0 ? entry.command[i + 1] : undefined;
  return value !== undefined && value !== "" && value !== "--" ? value : join(entry.cwd, ".hermes");
}

/**
 * A row's channel. Claude rows (a folder never launched runs Claude if
 * anything) from `channel-run`'s file: the session's own first, then the
 * runtime's (a channel started outside a `burrow claude` session). Hermes
 * rows (0.28.0) from the gateway's log under `hermesHome`. OpenClaw, Codex
 * and DeepSeek stay `unknown`.
 */
function channelOf(
  src: InventorySource,
  session: string,
  kind: RosterEntry["kind"] | null,
  runtimeId: string | null,
  state: SessionState,
  hermesHome: string | null = null,
): { channel: ChannelStatus; channel_since: string | null } {
  if (kind === "hermes") {
    const record = hermesHome === null || src.hermesChannelRecord === undefined ? null : src.hermesChannelRecord(hermesHome);
    return channelStatus(record, state, src.pidAlive ?? (() => false));
  }
  if ((kind !== null && kind !== "claude") || src.channelRecord === undefined) return channelStatus(null, state, () => false);
  const keys = [channelKey(session, undefined), runtimeId === null ? null : channelKey(undefined, runtimeId)];
  let record: ChannelRecord | null = null;
  for (const key of keys) {
    if (key === null) continue;
    record = src.channelRecord(key);
    if (record !== null) break;
  }
  return channelStatus(record, state, src.pidAlive ?? (() => false));
}

/** The names a never-launched folder's session could have: the burrow name, then its 0.8 `suite-` twin. */
function neverLaunchedCandidates(src: InventorySource, dir: string, runtimeId: string | null): string[] {
  try {
    return sessionNameCandidates({ naming: src.sessionNaming, cwd: dir, runtimeId: runtimeId ?? undefined });
  } catch {
    // `runtime` naming with no runtime id: the per-folder rule still names it.
    return sessionNameCandidates({ naming: "cwd", cwd: dir });
  }
}

/**
 * The first candidate that exists in any state, with that state; else the
 * first candidate, `none`. A live 0.8 `suite-` session is reported under its
 * own name rather than as a missing `burrow-` one.
 */
async function firstPresent(
  names: string[],
  kind: RosterEntry["kind"] | null,
  detect: DetectState,
): Promise<{ session: string; state: SessionState }> {
  for (const session of names) {
    const state = await detect(session, kind);
    if (state !== "none") return { session, state };
  }
  return { session: names[0] as string, state: "none" };
}

/**
 * Every agent: one row per roster entry, then one per folder that has a record
 * or Burrow entries in ~/.claude.json and no roster entry. Rows are ordered by
 * root, then session. `session` is always a string.
 */
export async function inventoryRows(src: InventorySource, detect: DetectState): Promise<InventoryRow[]> {
  const canon = src.canon ?? ((d: string) => d);
  const keysFor = src.keysFor ?? ((d: string) => [d]);
  const projects = src.claudeJson?.projects ?? {};

  const recordFor = new Map<string, AgentConnection["record"]>();
  for (const c of src.records) recordFor.set(canon(c.record.dir), c.record);

  // The folders: roster cwds and records first, then any project key holding
  // Burrow entries that is not already some folder's entry key.
  const folders = new Set<string>();
  for (const e of src.roster) folders.add(canon(e.cwd));
  for (const dir of recordFor.keys()) folders.add(dir);
  const claimedKeys = new Set<string>();
  const entryFor = (dir: string): { key: string; id: EntryIdentity } | null => {
    for (const key of keysFor(dir)) {
      const id = projects[key];
      if (id !== undefined) return { key, id };
    }
    return null;
  };
  for (const dir of folders) {
    const e = entryFor(dir);
    if (e !== null) claimedKeys.add(e.key);
  }
  for (const key of Object.keys(projects)) {
    if (!claimedKeys.has(key)) folders.add(canon(key));
  }

  const rows: InventoryRow[] = [];
  const rosterByDir = new Map<string, RosterEntry[]>();
  for (const e of src.roster) {
    const dir = canon(e.cwd);
    rosterByDir.set(dir, [...(rosterByDir.get(dir) ?? []), e]);
  }

  for (const dir of [...folders].sort()) {
    const record = recordFor.get(dir) ?? null;
    const entry = src.claudeJson === null ? null : (entryFor(dir)?.id ?? undefined);
    const mcpJson = parseMcpJson(src.readFile(join(dir, MCP_JSON_FILE)));
    const { wiring, claims } = folderWiring(record, entry, mcpJson);
    const own = rootConfig(src, dir);
    const runtimeId = record?.runtimeId || entry?.runtimeId || own?.runtimeId || null;
    const suiteUrl = record?.suiteUrl || own?.suiteUrl || suiteUrlFromTools(entry?.toolsUrl ?? null) || null;
    const base = { root: dir, runtime_id: runtimeId, suite_url: suiteUrl, recorded: record !== null, wiring, claims };
    const channel = (session: string, kind: RosterEntry["kind"] | null, state: SessionState, hermesHome: string | null = null) =>
      channelOf(src, session, kind, runtimeId, state, hermesHome);
    const saved = record !== null && (src.tokenSaved?.(dir) ?? false);
    const tokens = (kind: RosterEntry["kind"] | null) => tokenFields(kind, record, saved, entry, own);

    // A JOINED agent: one row, from the person's own gateway, whatever the roster says.
    if (record !== null && record.mode === "joined" && record.hermesHome !== undefined) {
      const home = record.hermesHome;
      const gw: GatewayInfo = (await src.joinedGateway?.(home)) ?? { state: "unknown", pid: null, supervisor: "unknown", label: null };
      const state: SessionState = gw.state === "running" ? "live" : "none";
      const session = neverLaunchedCandidates(src, dir, runtimeId)[0] as string;
      rows.push({
        ...base,
        ...channel(session, "hermes", state, home),
        ...tokens("hermes"),
        session,
        kind: "hermes",
        state,
        verdict: lastVerdict(src.readFile(join(dir, STAMP_FILE))),
        mode: "joined",
        hermes_home: home,
        gateway_state: gw.state,
        gateway_pid: gw.pid,
        gateway_supervisor: gw.supervisor,
        restart_needed: gw.state === "running" && (src.joinedRestartNeeded?.(home) ?? false),
        actions: ["remove"],
      });
      continue;
    }

    const launched = rosterByDir.get(dir) ?? [];
    if (launched.length === 0) {
      const { session, state } = await firstPresent(neverLaunchedCandidates(src, dir, runtimeId), null, detect);
      rows.push({ ...base, ...channel(session, null, state), ...tokens(null), session, kind: null, state, verdict: null });
      continue;
    }
    for (const e of [...launched].sort((x, y) => (x.session < y.session ? -1 : x.session > y.session ? 1 : 0))) {
      // The recorded name, then its prefix twin: an entry recorded as `suite-X`
      // whose agent was relaunched as `burrow-X` (or the reverse) is running.
      const twin = prefixTwin(e.session);
      const found = await firstPresent(twin === null ? [e.session] : [e.session, twin], e.kind, detect);
      const state = recordedState(found.state);
      rows.push({
        ...base,
        ...channel(found.session, e.kind, state, e.kind === "hermes" ? hermesHomeOf(e) : null),
        ...tokens(e.kind),
        session: found.state === "none" ? e.session : found.session,
        kind: e.kind,
        state,
        verdict: STAMPED_KINDS.includes(e.kind) ? lastVerdict(src.readFile(join(e.cwd, STAMP_FILE))) : null,
      });
    }
  }
  return rows;
}

/** A row's claims as one human phrase: `recorded rt-a, entry rt-b, .mcp.json rt-a`. Ids only. */
export function claimsPhrase(claims: WiringClaim[]): string {
  return claims
    .map((c) => {
      const what = c.source === "record" ? "recorded" : c.source;
      const id = c.runtimeId ?? "no runtime id";
      return c.hosts.length === 0 ? `${what} ${id}` : `${what} ${id} (${[...new Set(c.hosts)].join(", ")})`;
    })
    .join(", ");
}
