/**
 * `suite doctor` — diagnose the failures that actually happen.
 *
 * Every check in this file exists because its failure produces a CONFUSING
 * SYMPTOM rather than an error naming its cause: a channel that connects and
 * delivers nothing, a plugin path that resolves on the machine it was written
 * on and nowhere else, a tmux session whose shell is alive and whose agent is
 * not. A tool that only reports what already reports itself would be redundant.
 *
 * THE REPORT IS THE PRODUCT (design canvas 019ffe19 revision 1, binding). Four
 * rules, each enforced here rather than left to the caller's discipline:
 *
 *  (a) FAILURES KEEP THEIR POSITION. {@link runChecks} emits checks in
 *      dependency order and {@link renderReport} never sorts. Reading top-down
 *      tells you what to fix first, which is the only ordering that is also
 *      advice.
 *  (b) EVERY `✘` OWES TWO THINGS — faint consequence lines, and exactly one
 *      `→` line that is a runnable command. This is enforced by the TYPE:
 *      {@link Failure} cannot be constructed without both, so a future check
 *      that forgets does not compile.
 *  (c) A CHECK THAT COULD NOT RUN IS `⋯ skipped — <reason>`, neither green nor
 *      red. One broken thing upstream must not paint the whole report red;
 *      that is as uninformative as a doctor that is always green.
 *  (d) THE CLOSING LINE IS A COUNT AND AN INSTRUCTION. See {@link summaryLine}.
 *
 * COLOUR is from the terminal's semantic slots, never brand hex, never the sole
 * carrier of meaning: every coloured line leads with a glyph saying the same
 * thing, which is also what makes the output survive a pipe. `NO_COLOR` is
 * honoured and zero SGR bytes are emitted off a TTY.
 *
 * TWO HALVES, TWO REMEDIES. The report is split into the INSTALL CONNECTION
 * (`suite init`: which Burrow install, which runtime, which token) and the CLAUDE
 * HARNESS (`suite claude`: plugin checkout, MCP entries, session). A missing,
 * moved or unreadable Claude entry points at `suite claude`, which clones a
 * missing checkout and rewrites any entry that does not match the saved
 * connection — without asking for credentials. A credential Burrow REJECTS
 * points at `suite init`, because the fix is re-entering it; the next
 * `suite claude` then rewrites both entries with it. (The canvas's
 * `suite init --repair` was never shipped: rule (b) says a `→` must be
 * runnable, and `suite claude` is now the non-interactive repair it wanted.)
 */
import { channelRecordPath, pidAlive, readChannelRecord, readHermesChannelRecord } from "../channel_state.ts";
import { channelNewerThanGateway, liveGatewayProbeDeps, probeGateway } from "../hermes_existing.ts";
import { legacyLeftovers, type Leftover } from "../migrate.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { emptyConfig, type SuiteConfig } from "../config.ts";
import {
  agentConfig,
  agentConfigPath,
  canonicalDir,
  listAgentConnections,
  readAgentConnection,
  readAgentSecrets,
} from "../agent_connections.ts";
import { claimsPhrase, inventoryRows, parseClaudeJson, type InventoryRow, type InventorySource } from "../agent_inventory.ts";
import { localEntries, projectKeys } from "../claude_wiring.ts";
import { registeredId } from "../legacy_names.ts";
import { checkLoadedWatcher, fixCommand, isExecutableFile, type WatcherDeps } from "../supervisor.ts";
import { parseRoster, rosterPath } from "../roster.ts";
import { burrowName, suiteName, type FallbackSuffix } from "../env_names.ts";
import {
  CHANNEL_SERVER,
  PENDING_APPROVAL_REMEDY,
  TOOLS_SERVER,
  claudeJsonPath,
  parseServerStatus,
  whichBin,
  type ServerStatus,
} from "./init.ts";
import {
  LABEL_WIDTH,
  SGR,
  colorEnabled,
  glyphFor,
  paint,
  utf8Enabled,
  type CheckStatus,
} from "../ui.ts";
import {
  TMUX,
  liveTmuxDeps,
  resolveLaunchSession,
  sessionCandidatesFromConfig,
  type RunResult,
  type SessionState,
  type TmuxDeps,
} from "../tmux.ts";
import { CLI_NAME } from "../version.ts";
import type { AgentRecord } from "../agent_connections.ts";
import type { RosterEntry } from "../roster.ts";
import { connectionKind } from "../host/access.ts";
import { remoteTerminalPermission } from "../terminal/permission.ts";
import { remoteTerminalOf } from "../terminal/host.ts";
import { latestRosterEntry, machineDefaultPath, parseMachineDefault, type MachineDefault } from "../terminal/default.ts";
import { findSessionServer, otherServerText, tmuxSocketDir } from "../terminal/servers.ts";

/* ------------------------------------------------------------------------- */
/* The shape of a check result                                                */
/* ------------------------------------------------------------------------- */

interface Base {
  /** Stable identifier, for tests and for `suite status` to reuse. */
  id: string;
  /** Left column. */
  label: string;
}

export interface Pass extends Base {
  status: "pass";
  value: string;
  /** Faint trailing column: a path, a version, a bound. */
  detail?: string;
  /** Informational lines under the check, one per item (the remote-terminal folders). */
  lines?: string[];
}

export interface Failure extends Base {
  status: "fail";
  value: string;
  /**
   * One or two faint lines naming the CONSEQUENCE — what goes wrong for the
   * user — not the error text. Required by rule (b), and required by the type
   * so it cannot be forgotten.
   */
  consequence: string[];
  /** Exactly one runnable command. Rule (b). A failure is never a dead end. */
  remedy: string;
  detail?: string;
}

export interface Skipped extends Base {
  status: "skip";
  /** Why it could not run — an upstream check, named. Rule (c). */
  reason: string;
}

export type CheckResult = Pass | Failure | Skipped;

export const CHECK_IDS = [
  "install",
  "agents",
  "tmux",
  "remote-terminal",
  "watcher",
  "claude",
  "auth",
  "bun",
  "plugin",
  "credentials",
  "tokens",
  "channel",
  "tools",
  "session",
] as const;

export type CheckId = (typeof CHECK_IDS)[number];

/**
 * THE TWO HALVES OF A WORKING SETUP, reported separately so a reader can see
 * which one is missing. The INSTALL CONNECTION (which Burrow install, as which runtime,
 * with what token, plus tmux) is harness-neutral and is what `suite init`
 * sets up. The CLAUDE HARNESS is this folder's Claude Code wiring — plugin,
 * MCP entries, session — which `suite claude` sets up from the connection.
 */
export type CheckGroup = "install connection" | "claude harness";

export function groupOf(id: string): CheckGroup {
  return id === "install" || id === "agents" || id === "tmux" || id === "remote-terminal" || id === "watcher"
    ? "install connection"
    : "claude harness";
}

/* ------------------------------------------------------------------------- */
/* Pure parsing — every one of these is asserted directly                     */
/* ------------------------------------------------------------------------- */

/** The floor the plugin README states. Bumping it is a one-line change here. */
export const CLAUDE_VERSION_FLOOR = "2.1.80";

/**
 * The leading semver of `claude --version`.
 *
 * This box prints `2.1.228 (Claude Code)`; the suffix is Anthropic's to change,
 * so only the leading version is read and anything after it is ignored. Null
 * when there is no version in the output at all, which is a louder condition
 * than an old version and is reported as such.
 */
export function parseClaudeVersion(output: string): string | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(output.trim());
  return m?.[0] ?? null;
}

/** Numeric semver comparison. Missing components read as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function meetsFloor(version: string, floor: string = CLAUDE_VERSION_FLOOR): boolean {
  return compareVersions(version, floor) >= 0;
}

export interface AuthStatus {
  loggedIn: boolean;
  authMethod: string;
  apiProvider: string;
}

/**
 * Read `claude auth status --json`.
 *
 * ONLY the three fields that decide the verdict are lifted out. The real
 * payload also carries an email, an org id and an org name; this function
 * drops them on the floor deliberately, so no caller can print one and no
 * fixture in this public repository needs to contain one.
 */
export function parseAuthStatus(output: string): AuthStatus | null {
  try {
    const raw = JSON.parse(output) as Record<string, unknown>;
    if (typeof raw.loggedIn !== "boolean") return null;
    return {
      loggedIn: raw.loggedIn,
      authMethod: typeof raw.authMethod === "string" ? raw.authMethod : "",
      apiProvider: typeof raw.apiProvider === "string" ? raw.apiProvider : "",
    };
  } catch {
    return null;
  }
}

/** The auth mode Burrow channels require. Anything else is a failure. */
export const SUPPORTED_AUTH_METHOD = "claude.ai";

export function authSupported(status: AuthStatus): boolean {
  if (!status.loggedIn) return false;
  if (status.apiProvider !== "" && status.apiProvider !== "firstParty") return false;
  return status.authMethod === SUPPORTED_AUTH_METHOD;
}

/**
 * Environment variables that override the stored login AT LAUNCH.
 *
 * Checked SEPARATELY from the stored credential because they win regardless of
 * it: a box with a perfectly good claude.ai login and `ANTHROPIC_API_KEY`
 * exported in a shell profile runs every agent on the API key, and the channel
 * that results connects and then delivers nothing. `claude auth status` cannot
 * see that; only the environment can.
 */
export const OVERRIDE_ENV_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

export function apiKeyOverride(env: Record<string, string | undefined>): string | null {
  for (const name of OVERRIDE_ENV_VARS) {
    const v = env[name];
    if (v !== undefined && v !== "") return name;
  }
  return null;
}

/**
 * The absolute path recorded in an MCP entry, out of `claude mcp get <name>`.
 *
 * Read tolerantly — the exact labels are Claude Code's to change — but never
 * guessed: the first absolute path on a Command/Args line wins, and null means
 * we could not read one, which the caller renders as a failure rather than as
 * a pass. Environment lines are skipped so a `SUITE_URL=file:///…` can never be
 * mistaken for the entrypoint.
 */
export function parseMcpEntryPath(output: string): string | null {
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!/^(command|args?)\s*:/i.test(trimmed)) continue;
    const m = /(\/[^\s"']+)/.exec(trimmed);
    if (m?.[1] !== undefined) return m[1];
  }
  return null;
}

/**
 * Does the entry carry a non-empty token?
 *
 * PRESENCE ONLY. The value is never returned, never rendered and never logged;
 * the boolean is the entire answer the user needs, and a function that cannot
 * return the secret cannot leak it through a careless caller.
 */
export function mcpEntryHasToken(output: string): boolean {
  for (const line of output.split("\n")) {
    // Either generation's name: a 0.7.3 entry carries only SUITE_TOKEN.
    const m = /(?:BURROW|SUITE)_TOKEN\s*[=:]\s*(.*)$/.exec(line.trim());
    if (m === null) continue;
    const value = (m[1] ?? "").trim().replace(/^["']|["']$/g, "");
    if (value !== "" && value !== "${}") return true;
  }
  return false;
}

/**
 * One `Environment:` value off a stdio MCP entry, by variable name.
 *
 * THIS RETURNS RAW VALUES, AND ONE OF THEM IS A SECRET (`SUITE_TOKEN`). It sits
 * under the same restriction {@link parseMcpHeaderValue} states: its return
 * value MUST NEVER reach a `value`, `detail`, `consequence` or `remedy` field of
 * a {@link CheckResult}, and must never be logged. Its permitted callers are
 * {@link tokenFingerprint} and {@link suiteHostOf} — both of which answer a
 * question about the value without carrying any of it.
 *
 * {@link mcpEntryHasToken} stays the reader for the PRESENCE question, because a
 * function that cannot return the secret cannot leak it; this one exists only
 * because comparing two credentials requires reading both.
 *
 * Null when the variable is absent or its value is empty.
 */
export function mcpEntryEnvValue(output: string, name: string): string | null {
  const wanted = name.trim();
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m === null) continue;
    if (m[1] !== wanted) continue;
    const value = (m[2] ?? "").trim().replace(/^["']|["']$/g, "").trim();
    if (value !== "" && value !== "${}") return value;
  }
  return null;
}

/**
 * {@link mcpEntryEnvValue} for `BURROW_<suffix>`, else `SUITE_<suffix>`: the
 * entry-env precedence rule of env_names.ts, over `claude mcp get` output.
 * Same restriction: the value may be a secret and must never be rendered.
 */
export function mcpEntryEnvFirst(output: string, suffix: FallbackSuffix): string | null {
  return mcpEntryEnvValue(output, burrowName(suffix)) ?? mcpEntryEnvValue(output, suiteName(suffix));
}

/**
 * The HTTP endpoint recorded in the tools MCP entry, out of
 * `claude mcp get <name>`.
 *
 * That entry is registered by `toolsAddArgs` as `-t http <url> -H '…'`, so the
 * URL is printed on a `URL:`/`Type:` style line and NEVER on a `Command:` line
 * — a stdio entry has a command, an http entry has a URL, and reading one for
 * the other is how a check reports on an endpoint nobody talks to.
 *
 * Read tolerantly, because the exact label wording is Claude Code's to change,
 * but never guessed: null when the output carries no absolute `http(s)://`
 * URL. Null is rendered by the caller as a FAILURE, never as a pass — the same
 * rule {@link parseMcpEntryPath} states, for the same reason.
 */
export function parseMcpHttpUrl(output: string): string | null {
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (/^(command|args?)\s*:/i.test(trimmed)) continue;
    const m = /(https?:\/\/[^\s"'<>]+)/i.exec(trimmed);
    if (m?.[1] !== undefined) return m[1].replace(/[),.;]+$/, "");
  }
  return null;
}

/**
 * One `-H` header's value out of `claude mcp get <name>` — used for
 * `Authorization`.
 *
 * THIS IS THE ONE FUNCTION IN THIS FILE THAT RETURNS A SECRET. Every other
 * reader here returns a verdict (a boolean, an enum, a fingerprint) precisely
 * so that it cannot leak; this one cannot do its job that way, so the
 * restriction lives in the callers instead and is written down here:
 *
 *   Its ONLY permitted callers are (a) the probe request builder, which puts
 *   the value straight into an outbound header, and (b) {@link tokenFingerprint}.
 *   Its return value MUST NEVER reach a `value`, `detail`, `consequence` or
 *   `remedy` field of a {@link CheckResult}, and must never be logged.
 *
 * Null when the header is absent or its value is empty.
 */
export function parseMcpHeaderValue(output: string, headerName: string): string | null {
  const wanted = headerName.trim().toLowerCase();
  for (const raw of output.split("\n")) {
    // Tolerate the surrounding shapes: a bare `Name: value` line, a
    // `Headers:` block entry, and a quoted `-H 'Name: value'` argv echo.
    const line = raw.trim().replace(/^-H\s+/, "").replace(/^["']|["']$/g, "").trim();
    const m = /^([A-Za-z0-9-]+)\s*:\s*(.*)$/.exec(line);
    if (m === null) continue;
    if ((m[1] ?? "").toLowerCase() !== wanted) continue;
    const value = (m[2] ?? "").trim().replace(/^["']|["']$/g, "").trim();
    if (value !== "") return value;
  }
  return null;
}

/**
 * EVERY header recorded on an MCP entry, by name.
 *
 * Lifted GENERICALLY — whatever the operator registered — and never against a
 * hardcoded list. The `Authorization` header is ours, but a Burrow install behind an
 * identity-aware access proxy carries additional operator-specific headers whose
 * names are that operator's business; a probe that replayed only the ones we
 * happened to think of would be answered by the gateway instead of by Burrow and
 * would then blame the wrong thing.
 *
 * Only lines inside a `Headers:` block and `-H '…'` argv echoes are read, so a
 * `Type: http` or `URL: …` line can never be mistaken for a header. This
 * RETURNS SECRETS (see {@link parseMcpHeaderValue}): its only permitted caller
 * is the probe request builder, which puts the values straight into an outbound
 * request.
 */
export function parseMcpHeaders(output: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let inBlock = false;
  for (const raw of output.split("\n")) {
    const trimmed = raw.trim();
    if (trimmed === "") {
      inBlock = false;
      continue;
    }
    // A bare `Name:` line opens a section; only the headers section counts, and
    // any other section (`Environment:`) closes it.
    if (/^[A-Za-z][A-Za-z0-9 _-]*:\s*$/.test(trimmed)) {
      inBlock = /^headers?\s*:\s*$/i.test(trimmed);
      continue;
    }
    const isFlag = /^-H\s+/.test(trimmed);
    if (!isFlag && !inBlock) continue;
    const line = trimmed.replace(/^-H\s+/, "").replace(/^["']|["']$/g, "").trim();
    const m = /^([A-Za-z0-9-]+)\s*:\s*(.*)$/.exec(line);
    if (m === null) continue;
    const name = m[1] ?? "";
    const value = (m[2] ?? "").trim().replace(/^["']|["']$/g, "").trim();
    if (value !== "") headers[name] = value;
  }
  return headers;
}

/** The credential out of an `Authorization` header value, or null. */
export function bearerOf(header: string): string | null {
  const m = /^bearer\s+(.+)$/i.exec(header.trim());
  const token = m?.[1]?.trim();
  return token === undefined || token === "" ? null : token;
}

/**
 * A stable, NON-REVERSIBLE fingerprint of a secret, for equality comparison
 * only.
 *
 * The channel entry and the tools entry are supposed to carry the same token;
 * saying "they differ" requires comparing them, and comparing them must not
 * require either one to exist anywhere a human or a log can see it. sha256,
 * hex, first 8 characters — enough to distinguish two tokens, not enough to
 * be anything else.
 *
 * NEVER RENDERED. It is not a "safe prefix of the token" and must never become
 * one: a truncation of the input would leak the input's first characters, which
 * is why the tests assert the output shares no 4-character run with the input.
 */
export function tokenFingerprint(secret: string): string {
  return new Bun.CryptoHasher("sha256").update(secret).digest("hex").slice(0, 8);
}

/**
 * The lowercased host of a URL — no scheme, no path, no port cleverness beyond
 * what `URL` itself does.
 *
 * The channel entry records a WEBSOCKET url (`SUITE_URL=wss://…/socket`) and
 * the tools entry an HTTPS one (`https://…/mcp`). They point at the same Burrow install
 * or the setup is split-brained, and only the host can say so, so this must
 * return the same answer for both schemes. Null on unparseable input.
 */
export function suiteHostOf(url: string): string | null {
  try {
    return new URL(url.trim()).host.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * What a probe of the tools endpoint actually established.
 *
 * `ok` — the bearer authenticates AND the server listed tools.
 * `rejected` — the APPLICATION rejected the credential.
 * `gateway-challenge` — a fronting access proxy answered instead; the
 *   application never saw the request.
 * `unreachable` — no response at all (thrown fetch/DNS/TLS/timeout error);
 *   produced by the caller, not by {@link classifyProbe}.
 * `unreadable` — a response we cannot turn into either verdict.
 */
export type ProbeVerdict = "ok" | "rejected" | "gateway-challenge" | "unreachable" | "unreadable";

export interface ProbeResult {
  status: number;
  body: string;
  contentType: string;
}

/** One outbound probe request: a URL and the headers lifted off the entry. */
export interface ProbeRequest {
  url: string;
  headers: Record<string, string>;
}

/**
 * Marks a `tools/list` as a question from this CLI, not an engine loading its
 * tools, so Burrow does not record it as one. Older installs ignore it.
 */
export const PROBE_META = { "burrow/probe": true } as const;

/** The JSON-RPC call the probe makes. `tools/list` — the thing that was empty. */
export const TOOLS_LIST_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
  params: { _meta: PROBE_META },
});

/** How many tools a successful `tools/list` returned, or null. */
export function toolCount(body: string): number | null {
  try {
    const tools = (JSON.parse(body) as { result?: { tools?: unknown } } | null)?.result?.tools;
    return Array.isArray(tools) ? tools.length : null;
  } catch {
    return null;
  }
}

/**
 * Classify a probe response. THE LOAD-BEARING DISTINCTION OF THIS TOOL.
 *
 * "The endpoint is reachable" and "my bearer authenticates" are different
 * claims and only the second one matters, so the two ways a request fails to
 * be authorised are kept apart:
 *
 *  - A well-formed JSON-RPC error under a 401/403, JSON, no HTML, PROVES the
 *    request reached the application: the application read the credential and
 *    refused it. (Verified shape from the incident: `{"code":-32000,
 *    "message":"unauthorized"}` under a 401.) That is `rejected`.
 *  - An HTML body — at ANY status, 200 included — is an identity-aware access
 *    proxy answering a credential-less request with a login page. JSON-RPC is
 *    never HTML. That is `gateway-challenge`.
 *
 * WHY THE SPLIT EXISTS: a 401 that is really an application rejection must NOT
 * be attributed to the fronting access proxy. That misattribution sends someone
 * to rotate infrastructure credentials that were never involved, while the
 * actual wrong bearer stays wrong and the symptom does not move. The two
 * verdicts therefore get OPPOSITE remedy lines.
 *
 * `ok` requires a 2xx AND a non-empty `result.tools` array. A 200 carrying no
 * tools is NOT ok — that is exactly the incident's invisible symptom, a
 * connection that reports healthy and exposes nothing — so it is `unreadable`.
 */
export function classifyProbe(result: ProbeResult): ProbeVerdict {
  const body = result.body ?? "";
  const contentType = (result.contentType ?? "").toLowerCase();
  const head = body.trimStart().slice(0, 64).toLowerCase();

  if (contentType.includes("text/html") || head.startsWith("<!doctype") || head.startsWith("<html")) {
    return "gateway-challenge";
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }

  if (result.status === 401 || result.status === 403) {
    return isJsonRpcError(parsed) ? "rejected" : "unreadable";
  }

  if (result.status >= 200 && result.status < 300) {
    const tools = (parsed as { result?: { tools?: unknown } } | null)?.result?.tools;
    if (Array.isArray(tools) && tools.length > 0) return "ok";
    return "unreadable";
  }

  return "unreadable";
}

/** JSON-RPC-shaped error: an error object, or a bare `{code, message}`. */
function isJsonRpcError(parsed: unknown): boolean {
  if (parsed === null || typeof parsed !== "object") return false;
  const obj = parsed as Record<string, unknown>;
  const err = (typeof obj.error === "object" && obj.error !== null ? obj.error : obj) as Record<
    string,
    unknown
  >;
  return typeof err.code === "number" || typeof err.message === "string";
}

export function pathResolves(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------------- */
/* Rendering                                                                  */
/* ------------------------------------------------------------------------- */

export const VALUE_WIDTH = 19;

export interface RenderOptions {
  color: boolean;
  utf8: boolean;
}

const STATUS_COLOR: Record<CheckStatus, string> = {
  pass: SGR.green,
  fail: SGR.red,
  skip: SGR.yellow,
};

/** One check as the lines it prints. A failure block ends with a blank line. */
export function renderCheck(check: CheckResult, options: RenderOptions): string[] {
  const glyph = paint(glyphFor(check.status, options.utf8), STATUS_COLOR[check.status], options.color);
  const label = check.label.padEnd(LABEL_WIDTH, " ");

  // The arrow and the dash degrade for the same reason the glyphs do: outside
  // a UTF-8 locale they render as mojibake of unpredictable width.
  const dash = options.utf8 ? "—" : "--";
  const arrow = options.utf8 ? "→" : "->";

  if (check.status === "skip") {
    return [`  ${glyph}  ${label}${paint(`skipped ${dash} ${check.reason}`, SGR.faint, options.color)}`.trimEnd()];
  }

  const detail = check.detail ?? "";
  const pad = check.value.length >= VALUE_WIDTH ? `${check.value}  ` : check.value.padEnd(VALUE_WIDTH, " ");
  const value = detail === "" ? check.value : pad;
  const head = `  ${glyph}  ${label}${value}${paint(detail, SGR.faint, options.color)}`.trimEnd();
  if (check.status === "pass") return [head, ...(check.lines ?? []).map((l) => `     ${paint(l, SGR.faint, options.color)}`)];

  const lines = [head];
  for (const line of check.consequence) lines.push(`     ${paint(line, SGR.faint, options.color)}`);
  lines.push(`     ${paint(`${arrow} ${check.remedy}`, SGR.faint, options.color)}`);
  lines.push("");
  return lines;
}

/**
 * The closing line: a COUNT and an INSTRUCTION, never a paragraph (rule (d)).
 * The instruction points at the FIRST failure because the list is in dependency
 * order — fixing anything else first may not stick.
 */
export function summaryLine(checks: CheckResult[], options: RenderOptions): string {
  const failed = checks.filter((c) => c.status === "fail").length;
  const bold = (s: string) => paint(s, SGR.bold, options.color);
  if (failed === 0) return `  ${bold(`${checks.length} checks passed.`)}`;
  return `  ${bold(`${failed} of ${checks.length} failed.`)}  Fix the first one, run ${CLI_NAME} doctor again.`;
}

export function renderReport(checks: CheckResult[], options: RenderOptions): string[] {
  // No sort. Rule (a): the order they were produced in IS the dependency order.
  const lines: string[] = [""];
  let group: CheckGroup | null = null;
  for (const check of checks) {
    // A heading wherever the half changes. Headings never reorder anything:
    // the checks are still printed exactly in the order given.
    const next = groupOf(check.id);
    if (next !== group) {
      if (group !== null && lines[lines.length - 1] !== "") lines.push("");
      lines.push(`  ${paint(next, SGR.bold, options.color)}`);
      group = next;
    }
    lines.push(...renderCheck(check, options));
  }
  if (lines[lines.length - 1] !== "") lines.push("");
  lines.push(summaryLine(checks, options));
  return lines;
}

export function exitCodeFor(checks: CheckResult[]): number {
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}

/* ------------------------------------------------------------------------- */
/* Dependencies                                                               */
/* ------------------------------------------------------------------------- */

export interface DoctorDeps {
  env: Record<string, string | undefined>;
  cwd: string;
  /** Run a child process and collect its output. */
  run(argv: string[]): Promise<RunResult>;
  /**
   * Make ONE authenticated HTTP request and return what came back.
   *
   * IN-PROCESS `fetch`, NEVER A SPAWNED `curl`. {@link DoctorDeps.run} puts its
   * argv on a command line, and a command line on this box is readable by every
   * other process through `ps`; the bearer must therefore never appear in one.
   * A test asserts that no argv `run` ever receives contains the token.
   */
  probe(request: ProbeRequest): Promise<ProbeResult>;
  which(name: string): string | null;
  /** Does this absolute path exist? Injected so a test needs no real checkout. */
  exists(path: string): boolean;
  config: SuiteConfig | null;
  configFile: string;
  /**
   * Whether `credentials.json` holds a token. Optional: absent reads as "not
   * known", and the install check then says nothing about the token.
   */
  tokenSaved?: boolean;
  /**
   * Every agent folder on this machine, ALREADY READ (records, roster,
   * ~/.claude.json reduced to identity — see agent_inventory.ts). Optional:
   * absent, the `agents` check is skipped rather than guessed.
   */
  inventory?(): InventorySource;
  /**
   * The pre-0.9.0 directories still on disk and what still uses them
   * (migrate.ts legacyLeftovers). Optional: absent, nothing is listed.
   * Informational only; it never changes the exit code.
   */
  leftovers?(): Leftover[];
  /**
   * The remote-terminal picture, ALREADY READ: every agent folder's record, the
   * roster, the machine default and where tmux keeps its sockets. Optional:
   * absent, the `remote-terminal` check is skipped. Its tmux probes go through
   * {@link DoctorDeps.tmux} and are read-only (`has-session`).
   */
  remoteTerminal?(): RemoteTerminalSource;
  /**
   * The service manager, for the `watcher` check: is the LOADED burrow-watch
   * job the unit on disk under env.HOME? READ-ONLY (supervisor.ts
   * checkLoadedWatcher); the remedy is the reload command, which `burrow
   * restore` runs. Injected, never built in liveDoctorDeps: only cli.ts passes
   * the live one. Optional: absent, the check is not listed at all.
   */
  watcher?: WatcherDeps;
  tmux: TmuxDeps;
  color: boolean;
  utf8: boolean;
  out(line: string): void;
}

/* ------------------------------------------------------------------------- */
/* The checks, in dependency order                                            */
/* ------------------------------------------------------------------------- */

const CLAUDE = "claude";

/**
 * Where a user without Claude Code is sent.
 *
 * Exported because `src/commands/claude.ts` offers the install on the launch
 * path and must name the SAME page. Two literals of one URL drift; one
 * constant cannot.
 */
export const CLAUDE_CODE_URL = "https://claude.com/product/claude-code";

export async function runChecks(deps: DoctorDeps): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];

  // 0. The install connection: harness-neutral, set up by `suite init` ---
  checks.push(installCheck(deps));

  // 0a. Every agent folder on the machine is wired as itself -------------
  checks.push(await agentsCheck(deps));

  // 0b. tmux — every harness's sessions need it -----------------------
  const tmuxPath = deps.which(TMUX);
  checks.push(
    tmuxPath === null
      ? {
          id: "tmux",
          label: "tmux",
          status: "fail",
          value: "not on PATH",
          consequence: [
            "Agents die with the terminal that started them, mid-task, and Burrow",
            "keeps waiting on a runtime that no longer exists.",
          ],
          remedy: "brew install tmux",
        }
      : {
          id: "tmux",
          label: "tmux",
          status: "pass",
          value: (await version(deps, tmuxPath, ["-V"])) ?? "present",
          detail: tmuxPath,
        },
  );

  // 0c. Per folder: is the remote terminal on, why, and where is its session.
  // Informational only: always pass or skip, never a failure.
  checks.push(await remoteTerminalCheck(deps));

  // 0d. The loaded watchdog is the one on disk ---------------------------
  if (deps.watcher !== undefined) checks.push(await watcherCheck(deps.watcher, deps.env.HOME ?? ""));

  // 1. Claude Code itself, and its version floor ------------------------
  const claudePath = deps.which(CLAUDE);
  if (claudePath === null) {
    checks.push({
      id: "claude",
      label: "claude code",
      status: "fail",
      value: "not on PATH",
      consequence: [
        "Nothing else in this tool can run: the channel, the MCP entries and",
        "every session are all things Claude Code owns.",
      ],
      remedy: CLAUDE_CODE_URL,
    });
  } else {
    const r = await deps.run([claudePath, "--version"]);
    const version = parseClaudeVersion(`${r.stdout}\n${r.stderr}`);
    if (version === null) {
      checks.push({
        id: "claude",
        label: "claude code",
        status: "fail",
        value: "version unreadable",
        detail: `${r.stdout}${r.stderr}`.trim().split("\n")[0] ?? "",
        consequence: [
          "We cannot tell whether this build is new enough for the channel, so a",
          "version-related failure would surface later as a silent one.",
        ],
        remedy: "claude update",
      });
    } else if (!meetsFloor(version)) {
      checks.push({
        id: "claude",
        label: "claude code",
        status: "fail",
        value: version,
        detail: `needs ≥ ${CLAUDE_VERSION_FLOOR}`,
        consequence: [
          "The burrow-channel plugin needs a newer Claude Code; on this build the",
          "channel loads and then never receives a message.",
        ],
        remedy: "claude update",
      });
    } else {
      checks.push({
        id: "claude",
        label: "claude code",
        status: "pass",
        value: version,
        detail: `≥ ${CLAUDE_VERSION_FLOOR}`,
      });
    }
  }

  // 2. Auth mode — the highest-value check in the tool -------------------
  checks.push(await authCheck(deps, claudePath));

  // 3. bun ---------------------------------------------------------------
  const bunPath = deps.which("bun");
  checks.push(
    bunPath === null
      ? {
          id: "bun",
          label: "bun",
          status: "fail",
          value: "not on PATH",
          consequence: [
            "The channel plugin is run by bun, so the burrow-channel MCP entry",
            "fails to start and Burrow sees this runtime as offline.",
          ],
          remedy: "curl -fsSL https://bun.sh/install | bash",
        }
      : {
          id: "bun",
          label: "bun",
          status: "pass",
          value: (await version(deps, bunPath, ["--version"])) ?? "present",
          detail: bunPath,
        },
  );

  // A folder whose agent has not restarted since 0.11.0 still has its entries
  // under the old ids (legacy_names.ts); it is checked under what it has.
  const local = localEntries(deps.env, deps.cwd);
  const channelId = registeredId(local, CHANNEL_SERVER);
  const toolsId = registeredId(local, TOOLS_SERVER);

  // 5. The plugin checkout, AND the path the MCP entry actually records ---
  const entry = claudePath === null ? null : await deps.run([claudePath, "mcp", "get", channelId]);
  checks.push(pluginCheck(deps, claudePath, entry));

  // 6-8. Credentials, their AGREEMENT, and the channel's health -----------
  const pluginOk = checks[checks.length - 1]?.status === "pass";
  checks.push(credentialsCheck(deps, claudePath, entry, pluginOk));

  // The tools entry is fetched ONCE, here, and shared with the tools check
  // below: the token comparison and the probe read the same entry, so they can
  // never disagree about what is registered.
  const toolsEntry = claudePath === null ? null : await deps.run([claudePath, "mcp", "get", toolsId]);
  checks.push(tokensCheck(claudePath, entry, toolsEntry));

  checks.push(await channelCheck(deps, claudePath, pluginOk, channelId, local?.[channelId]?.command));

  // 9. The tools endpoint — an AUTHENTICATED call, not a reachability ping ---
  checks.push(await toolsCheck(deps, claudePath, toolsEntry));

  // 10. Session health, via stage 4's three-way detection -----------------
  checks.push(await sessionCheck(deps, tmuxPath));

  return checks;
}

/**
 * Is this machine connected to a Burrow install at all? Checked FIRST and on its
 * own, because every harness depends on it and none of them owns it.
 *
 * The token is described, not judged: a machine set up by an older CLI kept
 * its token only inside Claude's MCP entries, and still works — `suite claude`
 * asks for it once, only if an entry has to be rewritten.
 */
function installCheck(deps: DoctorDeps): CheckResult {
  const config = deps.config;
  if (config === null || config.suiteUrl === "" || config.runtimeId === "") {
    return {
      id: "install",
      label: "install",
      status: "fail",
      value: "not connected",
      detail: deps.configFile,
      consequence: [
        "This folder has no saved connection, so no harness started here knows which",
        "Burrow to join or as which runtime. Connections are per agent folder.",
      ],
      remedy: `${CLI_NAME} init`,
    };
  }
  const token =
    config.tokenEnv !== undefined
      ? `token from $${config.tokenEnv}`
      : deps.tokenSaved === undefined
        ? ""
        : deps.tokenSaved
          ? "token saved"
          : `token not saved; ${CLI_NAME} claude asks once if needed`;
  return {
    id: "install",
    label: "install",
    status: "pass",
    value: config.runtimeId,
    detail: [config.suiteUrl, token].filter((x) => x !== "").join(" · "),
  };
}

/**
 * IS EVERY AGENT FOLDER ON THIS MACHINE WIRED AS ITSELF?
 *
 * The failure this exists for is silent: folder A's Claude entries name folder
 * B's runtime, so A joins Burrow as B — B's tasks land in A, and B's own socket
 * is refused as a duplicate. Every surface A can see reports healthy.
 *
 * For every folder in union(saved records, ~/.claude.json projects with Burrow
 * entries, roster cwds) it compares the runtime id and Burrow host named by the
 * folder's record, its local Claude entry and its own `.mcp.json`; any
 * disagreement is `cross-wired`, naming the folder and the ids (ids are not
 * secrets). It ALSO fails on a USER-scope Burrow entry, because that one applies
 * to every folder that has no local entry of its own.
 *
 * READ-ONLY. It reads ~/.claude.json directly, as claude_wiring.ts localEntries
 * does, and NEVER runs `claude mcp get/list` — those health-check a stdio
 * server by STARTING it, which joins Burrow as that runtime a second time. It
 * writes nothing and stamps nothing: the remedy is a command for a human.
 */
async function agentsCheck(deps: DoctorDeps): Promise<CheckResult> {
  const id = "agents";
  const label = "agents";
  if (deps.inventory === undefined) return { id, label, status: "skip", reason: "agent folders not read" };
  let source: InventorySource;
  try {
    source = deps.inventory();
  } catch {
    return { id, label, status: "skip", reason: "agent folders could not be read" };
  }
  // State is not this check's question, and tmux is not needed to answer it.
  const rows = await inventoryRows(source, async () => "none");
  return agentsVerdict(rows, source.claudeJson?.userScope ?? [], source.claudeJson === null);
}

/**
 * The `watcher` check: what launchd/systemd has LOADED for burrow-watch
 * against the unit on disk. On 15 Dec 2026 rock's job pointed into a deleted
 * temp HOME and exited 78 while its plist was correct; every remote terminal
 * on the machine went absent and nothing said why. Read-only.
 */
export async function watcherCheck(watcher: WatcherDeps, home: string): Promise<CheckResult> {
  const id = "watcher";
  const label = "watcher";
  const check = await checkLoadedWatcher({ ...watcher, home });
  switch (check.kind) {
    case "unsupported":
    case "refused":
    case "unknown":
      return { id, label, status: "skip", reason: check.reason };
    case "no-unit":
      return {
        id,
        label,
        status: "fail",
        value: "no unit on disk",
        consequence: ["nothing restarts agent sessions that die, and remote terminals go absent"],
        remedy: `${CLI_NAME} init`,
        detail: check.unitPath,
      };
    case "ok":
      return { id, label, status: "pass", value: "loaded", detail: check.detail };
    case "drift":
      return {
        id,
        label,
        status: "fail",
        value: "not the unit on disk",
        consequence: [check.reason, "remote terminals on this machine go absent while it is"],
        remedy: fixCommand(check.fix),
        detail: check.unitPath,
      };
  }
}

/** The `agents` verdict from inventory rows. Pure; exported for the tests. */
export function agentsVerdict(
  rows: InventoryRow[],
  userScope: Array<{ name: string; runtimeId: string | null }>,
  claudeJsonUnreadable: boolean,
): CheckResult {
  const id = "agents";
  const label = "agents";
  const folders = new Map<string, InventoryRow>();
  for (const r of rows) if (!folders.has(r.root)) folders.set(r.root, r);
  const crossed = [...folders.values()].filter((r) => r.wiring === "cross_wired");
  const userLines = userScope.map(
    (u) => `user-scope ${u.name}${u.runtimeId === null ? "" : ` names ${u.runtimeId}`}: applies to every folder without its own entries`,
  );

  if (crossed.length > 0) {
    const first = crossed[0] as InventoryRow;
    const hasMcpJson = first.claims.some((c) => c.source === ".mcp.json");
    return {
      id,
      label,
      status: "fail",
      value: "cross-wired",
      detail: crossed.map((r) => r.root).join(", "),
      consequence: [
        ...crossed.map((r) => `${r.root}: ${claimsPhrase(r.claims)}`),
        ...userLines,
        "A cross-wired folder joins Burrow as another agent's runtime: that agent's work lands here and its own socket is refused.",
      ],
      remedy: `cd ${first.root} && ${hasMcpJson ? `${CLI_NAME} init --from-mcp-json` : `${CLI_NAME} init`}`,
    };
  }
  if (userScope.length > 0) {
    return {
      id,
      label,
      status: "fail",
      value: "user-scope entry",
      detail: userScope.map((u) => u.name).join(", "),
      consequence: [
        ...userLines,
        `Run ${CLI_NAME} init in each agent folder first (${CLI_NAME} status lists them), then remove the user-scope entries.`,
      ],
      remedy: userScope.map((u) => `claude mcp remove ${u.name} -s user`).join(" && "),
    };
  }
  if (claudeJsonUnreadable) return { id, label, status: "skip", reason: "~/.claude.json could not be read" };
  const recorded = [...folders.values()].filter((r) => r.recorded).length;
  return {
    id,
    label,
    status: "pass",
    value: folders.size === 0 ? "none on this machine" : "each wired as itself",
    detail: folders.size === 0 ? "" : `${folders.size} folders, ${recorded} recorded`,
  };
}

/**
 * The agent inventory as this machine has it, read from disk. Never a token:
 * ~/.claude.json and `.mcp.json` are reduced to runtime ids and hosts on read.
 */
export function liveInventorySource(env: Record<string, string | undefined>): InventorySource {
  const read = (path: string): string | null => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  };
  const home = env.HOME ?? "";
  const rosterText = home === "" ? null : read(rosterPath(home));
  const claudePath = claudeJsonPath(env);
  const claudeText = read(claudePath);
  const claudeJson =
    claudeText === null ? (existsSync(claudePath) ? null : { projects: {}, userScope: [] }) : parseClaudeJson(claudeText);
  return {
    records: listAgentConnections(env),
    roster: rosterText === null ? [] : parseRoster(rosterText),
    claudeJson,
    sessionNaming: agentConfig(env, null).sessionNaming,
    readFile: read,
    canon: canonicalDir,
    keysFor: (dir) => projectKeys(dir),
    // A yes/no only: the value is compared with "" here and dropped.
    tokenSaved: (dir) => (readAgentSecrets(env, dir)?.token ?? "") !== "",
    channelRecord: (key) => (home === "" ? null : readChannelRecord(channelRecordPath(env, key))),
    // Reads Hermes's own gateway log; writes nothing (doctor and status are read-only).
    hermesChannelRecord: (hermesHome) => readHermesChannelRecord(hermesHome),
    pidAlive,
    // A joined agent's state is the person's own gateway: gateway.pid and ps, never a lock.
    joinedGateway: (hermesHome) => probeGateway(hermesHome, liveGatewayProbeDeps(env)),
    joinedRestartNeeded: channelNewerThanGateway,
  };
}

/* ------------------------------------------------------------------------- */
/* The remote terminal, per folder (task 01a23dcd)                            */
/* ------------------------------------------------------------------------- */

/** What the `remote-terminal` check reads; see {@link DoctorDeps.remoteTerminal}. */
export interface RemoteTerminalSource {
  records: AgentRecord[];
  roster: RosterEntry[];
  machineDefault: MachineDefault;
  /** `<config>/burrow/remote-terminal.json`. */
  defaultPath: string;
  /** Whether that file exists and says on/off, is missing, or could not be read as either (read as off). */
  defaultFile: "set" | "missing" | "unreadable";
  /** `${TMUX_TMPDIR:-/tmp}/tmux-<uid>`, scanned for servers other than `default`. */
  socketDir: string;
}

export interface FolderTerminalState {
  on: boolean;
  /** Every source holding it on, or the one reason it is off. */
  reasons: string[];
  /** The session it serves (the marker, else the folder's latest roster session), or null. */
  session: string | null;
}

/**
 * Whether one folder's remote terminal is on, and EVERY reason. Pure.
 *
 * On: `flag` (the latest roster entry was launched with --remote-terminal),
 * `machine default` (the default is on and that launch did not say
 * --no-remote-terminal), `marker only` (the record's marker, with neither of
 * those behind it: hand-set, or written by an older CLI). Off: `not permitted:
 * <reason>` (remoteTerminalPermission, which no opt-in overrides), `explicit
 * off` (--no-remote-terminal), `no opt-in, machine default off`.
 */
export function folderTerminalState(
  record: AgentRecord,
  entry: RosterEntry | null,
  machineDefault: MachineDefault,
  kind: string = connectionKind(record),
): FolderTerminalState {
  const marker = remoteTerminalOf(record);
  const session = marker ?? entry?.session ?? null;
  const permission = remoteTerminalPermission(kind, true);
  if (!permission.enabled) return { on: false, reasons: [`not permitted: ${permission.reason}`], session };
  const reasons: string[] = [];
  if (entry?.remoteTerminal === true) reasons.push("flag");
  if (machineDefault === "on" && entry?.remoteTerminal !== false && session !== null) reasons.push("machine default");
  if (marker !== null && reasons.length === 0) reasons.push("marker only");
  if (reasons.length > 0) return { on: true, reasons, session };
  if (entry?.remoteTerminal === false) return { on: false, reasons: ["explicit off"], session };
  if (machineDefault === "off") return { on: false, reasons: ["no opt-in, machine default off"], session };
  return { on: false, reasons: ["machine default on, but no launch recorded"], session };
}

/** Where a session is, as the doctor line says it. Read-only probes through `deps.tmux`. */
async function whereIs(deps: DoctorDeps, session: string, socketDir: string): Promise<string> {
  const found = await findSessionServer(session, deps.env, (argv) => deps.tmux.run(argv), socketDir);
  if (found.where === "default") return "on the default tmux server";
  if (found.where === "other") return otherServerText(found.server);
  return "not running";
}

async function remoteTerminalCheck(deps: DoctorDeps): Promise<CheckResult> {
  const id = "remote-terminal";
  const label = "remote terminal";
  if (deps.remoteTerminal === undefined) return { id, label, status: "skip", reason: "agent folders not read" };
  let source: RemoteTerminalSource;
  try {
    source = deps.remoteTerminal();
  } catch {
    return { id, label, status: "skip", reason: "agent folders could not be read" };
  }
  const fileNote = source.defaultFile === "missing" ? " (no file: off)" : source.defaultFile === "unreadable" ? " (unreadable or malformed: read as off)" : "";
  const lines = [`machine default: ${source.machineDefault}${fileNote}  ${source.defaultPath}`];
  let on = 0;
  for (const record of source.records) {
    const state = folderTerminalState(record, latestRosterEntry(source.roster, record.dir), source.machineDefault);
    if (state.on) on++;
    const where = state.session === null ? "" : ` ${await whereIs(deps, state.session, source.socketDir)}`;
    lines.push(`${record.dir}  ${state.on ? "on" : "off"}  why: ${state.reasons.join(", ")}  session: ${state.session ?? "none"}${where}`);
  }
  return {
    id,
    label,
    status: "pass",
    value: `default ${source.machineDefault}`,
    detail: `${source.records.length} folders, ${on} on`,
    lines,
  };
}

/** The remote-terminal source as this machine has it, read from disk. Never a token. */
export function liveRemoteTerminalSource(env: Record<string, string | undefined>): RemoteTerminalSource {
  const defaultPath = machineDefaultPath(env);
  let defaultFile: RemoteTerminalSource["defaultFile"] = "missing";
  let machineDefault: MachineDefault = "off";
  if (existsSync(defaultPath)) {
    try {
      const text = readFileSync(defaultPath, "utf8");
      machineDefault = parseMachineDefault(text);
      const raw = JSON.parse(text) as { default?: unknown };
      defaultFile = raw?.default === "on" || raw?.default === "off" ? "set" : "unreadable";
    } catch {
      defaultFile = "unreadable";
    }
  }
  const home = env.HOME ?? "";
  let roster: RosterEntry[] = [];
  try {
    roster = home === "" ? [] : parseRoster(readFileSync(rosterPath(home, env), "utf8"));
  } catch {
    roster = [];
  }
  return {
    records: listAgentConnections(env).map((c) => c.record),
    roster,
    machineDefault,
    defaultPath,
    defaultFile,
    socketDir: tmuxSocketDir(env),
  };
}

/** First version-looking token of a `--version` style probe. */
async function version(deps: DoctorDeps, path: string, args: string[]): Promise<string | null> {
  const r = await deps.run([path, ...args]);
  const first = `${r.stdout}${r.stderr}`.trim().split("\n")[0] ?? "";
  return /\d+\.\d+[\w.-]*/.exec(first)?.[0] ?? (first === "" ? null : first);
}

async function authCheck(deps: DoctorDeps, claudePath: string | null): Promise<CheckResult> {
  const override = apiKeyOverride(deps.env);
  if (override !== null) {
    // Reported even when the stored login is fine: the variable WINS at launch,
    // so a green "claude.ai login" here would be a true statement about the
    // wrong thing.
    return {
      id: "auth",
      label: "auth mode",
      status: "fail",
      value: "API key in env",
      detail: `${override} is set`,
      consequence: [
        `${override} overrides your stored login for every agent launched from`,
        "this shell. The channel then connects and silently delivers nothing.",
      ],
      remedy: `unset ${override}`,
    };
  }
  if (claudePath === null) {
    return { id: "auth", label: "auth mode", status: "skip", reason: "needs the claude cli" };
  }
  const r = await deps.run([claudePath, "auth", "status", "--json"]);
  const status = parseAuthStatus(r.stdout.trim() === "" ? r.stderr : r.stdout);
  if (status === null) {
    return {
      id: "auth",
      label: "auth mode",
      status: "fail",
      value: "unreadable",
      consequence: [
        "We could not read how this machine is authenticated, and an API-key",
        "login yields a channel that connects and delivers nothing.",
      ],
      remedy: "claude auth status",
    };
  }
  if (!status.loggedIn) {
    return {
      id: "auth",
      label: "auth mode",
      status: "fail",
      value: "not logged in",
      consequence: [
        "Nothing authenticates: agents cannot start and the channel cannot open.",
      ],
      remedy: "claude /login",
    };
  }
  if (!authSupported(status)) {
    return {
      id: "auth",
      label: "auth mode",
      status: "fail",
      value: describeAuth(status),
      consequence: [
        "Channels need a claude.ai login. On an API key the channel connects and",
        "then delivers nothing, naming no cause.",
      ],
      remedy: "claude /login",
    };
  }
  return { id: "auth", label: "auth mode", status: "pass", value: "claude.ai login" };
}

/** A human phrase for an unsupported auth mode. Carries no account identity. */
export function describeAuth(status: AuthStatus): string {
  if (status.authMethod === "" && status.apiProvider === "") return "unknown";
  if (/api ?key/i.test(status.authMethod)) return "API key";
  return status.authMethod || status.apiProvider;
}

function pluginCheck(deps: DoctorDeps, claudePath: string | null, entry: RunResult | null): CheckResult {
  if (claudePath === null || entry === null) {
    return { id: "plugin", label: "plugin", status: "skip", reason: "needs the claude cli" };
  }
  const output = `${entry.stdout}\n${entry.stderr}`;
  if (entry.exitCode !== 0) {
    return {
      id: "plugin",
      label: "plugin",
      status: "fail",
      value: "not registered",
      consequence: [
        `No ${CHANNEL_SERVER} MCP entry exists, so this runtime never joins the`,
        "channel and Burrow shows it as offline.",
      ],
      remedy: `${CLI_NAME} claude`,
    };
  }
  const path = parseMcpEntryPath(output);
  if (path === null) {
    // Unparseable is a LOUD failure printing the raw line, never a quiet pass:
    // "assume it is fine" would turn every future format change into a green
    // run against a broken setup.
    return {
      id: "plugin",
      label: "plugin",
      status: "fail",
      value: "entry unreadable",
      detail: compact(output),
      consequence: [
        "We could not find the plugin path in the MCP entry, so we cannot tell",
        "whether the channel will start at all.",
      ],
      remedy: `${CLI_NAME} claude`,
    };
  }
  if (!deps.exists(path)) {
    return {
      id: "plugin",
      label: "plugin",
      status: "fail",
      value: "path does not resolve",
      detail: path,
      consequence: [
        "The MCP entry points at a checkout that has moved or been deleted, so",
        "the channel fails to start and no error names the path.",
      ],
      // The canvas said `suite init --repair`; that flag does not exist. `suite
      // claude` re-resolves the checkout and rewrites a stale entry — see the
      // module docstring.
      remedy: `${CLI_NAME} claude`,
    };
  }
  return { id: "plugin", label: "plugin", status: "pass", value: "checkout resolves", detail: path };
}

function credentialsCheck(
  deps: DoctorDeps,
  claudePath: string | null,
  entry: RunResult | null,
  pluginOk: boolean,
): CheckResult {
  if (claudePath === null || entry === null) {
    return { id: "credentials", label: "credentials", status: "skip", reason: "needs the claude cli" };
  }
  if (!pluginOk) {
    return { id: "credentials", label: "credentials", status: "skip", reason: "needs a working plugin path" };
  }
  // Presence only. The value is never read out of the parser, so it cannot be
  // printed by accident here or by any future caller.
  if (!mcpEntryHasToken(`${entry.stdout}\n${entry.stderr}`)) {
    return {
      id: "credentials",
      label: "credentials",
      status: "fail",
      value: "no token in the entry",
      consequence: [
        "The channel authenticates with nothing and is rejected by Burrow, which",
        "looks exactly like a network problem from this side.",
      ],
      remedy: `${CLI_NAME} init`,
    };
  }
  const runtimeId = deps.config?.runtimeId ?? "";
  return {
    id: "credentials",
    label: "credentials",
    status: "pass",
    value: "set",
    detail: runtimeId === "" ? "" : `runtime ${runtimeId}`,
  };
}

/**
 * DO THE TWO ENTRIES CARRY THE SAME CREDENTIAL?
 *
 * ONE RUNTIME CREDENTIAL NORMALLY SERVES BOTH SERVERS. The channel entry keeps
 * it in `SUITE_TOKEN`, the tools entry in an `Authorization: Bearer` header, and
 * when the two disagree on one Burrow host at least one of them is wrong — which
 * produces a server that REGISTERS AND EXPOSES NOTHING.
 *
 * WHY SO CHEAP A CHECK EARNS ITS LINE: the broken configuration LOOKS PLAUSIBLE.
 * Two servers, two credentials, both entries present, nothing visibly wrong on
 * any surface a human can see. That is precisely why the real failure survived
 * an evening. Failures that announce themselves do not need a doctor.
 *
 * COMPARED BY FINGERPRINT, never by value, and the verdict names only the two
 * ENTRIES — never any part of either credential. The shipped convention for a
 * credential is presence-only (see {@link credentialsCheck}, which renders
 * `set`), and this check does not weaken it.
 *
 * DIFFERENT HOSTS IS A SKIP, NOT A FAILURE. Two Burrow deployments on one box —
 * a production federation and a local one — is a legitimate configuration, and
 * two credentials for two hosts is then exactly right. This check has nothing to
 * say about it, so it says nothing rather than inventing a verdict. Same for an
 * entry or a token we could not read: `⋯` with the reason named.
 */
function tokensCheck(
  claudePath: string | null,
  channelEntry: RunResult | null,
  toolsEntry: RunResult | null,
): CheckResult {
  const id = "tokens";
  const label = "token match";
  if (claudePath === null || channelEntry === null || toolsEntry === null) {
    return { id, label, status: "skip", reason: "needs the claude cli" };
  }
  if (channelEntry.exitCode !== 0) {
    return { id, label, status: "skip", reason: `${CHANNEL_SERVER} is not registered` };
  }
  if (toolsEntry.exitCode !== 0) {
    return { id, label, status: "skip", reason: `${TOOLS_SERVER} is not registered` };
  }

  const channelOut = `${channelEntry.stdout}\n${channelEntry.stderr}`;
  const toolsOut = `${toolsEntry.stdout}\n${toolsEntry.stderr}`;

  const channelToken = mcpEntryEnvFirst(channelOut, "TOKEN");
  if (channelToken === null) {
    return { id, label, status: "skip", reason: `no ${burrowName("TOKEN")} or ${suiteName("TOKEN")} on the ${CHANNEL_SERVER} entry` };
  }
  const authorization = parseMcpHeaderValue(toolsOut, "Authorization");
  const toolsToken = authorization === null ? null : bearerOf(authorization);
  if (toolsToken === null) {
    return { id, label, status: "skip", reason: `no bearer on the ${TOOLS_SERVER} entry` };
  }

  const channelUrl = mcpEntryEnvFirst(channelOut, "URL");
  const toolsUrl = parseMcpHttpUrl(toolsOut);
  const channelHost = channelUrl === null ? null : suiteHostOf(channelUrl);
  const toolsHost = toolsUrl === null ? null : suiteHostOf(toolsUrl);
  if (channelHost === null || toolsHost === null) {
    return { id, label, status: "skip", reason: "could not read both entry urls" };
  }
  if (channelHost !== toolsHost) {
    // Legitimate: two Suites. Nothing to compare, so nothing is claimed.
    return { id, label, status: "skip", reason: "the entries point at different suites" };
  }

  if (tokenFingerprint(channelToken) !== tokenFingerprint(toolsToken)) {
    return {
      id,
      label,
      status: "fail",
      value: "entries disagree",
      detail: channelHost,
      consequence: [
        // Two lines, per rule (b). The first says WHAT is wrong and why that is
        // a verdict rather than an observation.
        `The ${CHANNEL_SERVER} and ${TOOLS_SERVER} entries carry different credentials for one Burrow host, and one runtime credential normally serves both, so at least one of the two is wrong.`,
        // The second says why nothing else will tell you.
        "The wrong one produces a server that registers and exposes nothing at all: no error, no missing entry, just silence — which is why this configuration looks plausible from every surface you can see.",
      ],
      remedy: `${CLI_NAME} init`,
    };
  }
  return { id, label, status: "pass", value: "both entries agree", detail: channelHost };
}

async function channelCheck(
  deps: DoctorDeps,
  claudePath: string | null,
  pluginOk: boolean,
  channelId: string = CHANNEL_SERVER,
  entryCommand?: string,
): Promise<CheckResult> {
  if (claudePath === null) {
    return { id: "channel", label: "channel", status: "skip", reason: "needs the claude cli" };
  }
  if (!pluginOk) {
    return { id: "channel", label: "channel", status: "skip", reason: "needs a working plugin path" };
  }
  // The entry's command is what Claude spawns. One that does not exist (the
  // 0.26.0 `~/.local/bin/burrow` on a host whose launcher lives elsewhere)
  // fails at spawn, and nothing else names the path.
  if (entryCommand !== undefined && entryCommand.startsWith("/") && !isExecutableFile(entryCommand)) {
    return {
      id: "channel",
      label: "channel",
      status: "fail",
      value: "command missing",
      detail: entryCommand,
      consequence: [
        `the ${CHANNEL_SERVER} entry runs a command that does not exist or is not`,
        "executable, so Claude Code cannot start the channel.",
      ],
      remedy: `${CLI_NAME} claude (its next start rewrites the entry)`,
    };
  }
  const status = await channelStatus(deps, claudePath, channelId);
  if (status.state === "connected") {
    return { id: "channel", label: "channel", status: "pass", value: "connected" };
  }
  if (status.state === "pending") {
    // NEITHER RED NOR GREEN, rule (c). `⏸ Pending approval` is a statement
    // about this PROJECT's approval of a user-scope server, not about the
    // channel's health — a pending channel is routinely delivering messages —
    // so calling it a failure prints red for something that works, and calling
    // it connected asserts something we did not observe.
    return {
      id: "channel",
      label: "channel",
      status: "skip",
      // The remedy rides in the reason: `Skipped` carries no `remedy` field on
      // purpose, because rule (b)'s single `→` belongs to failures only.
      reason: `awaiting project approval; ${PENDING_APPROVAL_REMEDY}`,
    };
  }
  if (status.state === "missing") {
    return {
      id: "channel",
      label: "channel",
      status: "fail",
      value: "not registered",
      consequence: [
        `claude mcp list does not list ${CHANNEL_SERVER}, so nothing carries`,
        "Burrow's messages to this machine.",
      ],
      remedy: `${CLI_NAME} claude`,
    };
  }
  if (status.state === "unparseable") {
    return {
      id: "channel",
      label: "channel",
      status: "fail",
      value: "status unreadable",
      detail: status.raw,
      consequence: [
        "We cannot tell whether the channel is connected, and reading an",
        "unfamiliar status as healthy is how a broken setup reports green.",
      ],
      remedy: "claude mcp list",
    };
  }
  return {
    id: "channel",
    label: "channel",
    status: "fail",
    value: "not connected",
    detail: status.raw,
    consequence: [
      "Burrow cannot reach this runtime: tasks routed here are never delivered",
      "and the router keeps waiting.",
    ],
    remedy: "claude mcp list",
  };
}

/**
 * The channel's health out of `claude mcp list`, via stage 3's parser.
 *
 * That parser is reused rather than re-derived because it already encodes the
 * trap: an unapproved user-scope server prints `⏸ Pending approval`, and a
 * parser looking only for `✘` reads that as green. Anything not positively
 * readable AS CONNECTED is not-connected or unparseable.
 */
export async function channelStatus(deps: DoctorDeps, claudePath: string, id: string = CHANNEL_SERVER): Promise<ServerStatus> {
  const r = await deps.run([claudePath, "mcp", "list"]);
  return parseServerStatus(`${r.stdout}\n${r.stderr}`, id);
}

export async function toolsStatus(deps: DoctorDeps, claudePath: string, id: string = TOOLS_SERVER): Promise<ServerStatus> {
  const r = await deps.run([claudePath, "mcp", "list"]);
  return parseServerStatus(`${r.stdout}\n${r.stderr}`, id);
}

/**
 * Does the tools MCP entry's credential ACTUALLY AUTHENTICATE?
 *
 * WHY THIS CHECK EXISTS. A 401 on the tools HTTP MCP entry is INVISIBLE FROM
 * THE CLAUDE SIDE. The server registers, `claude mcp list` shows the entry as
 * content, and it simply EXPOSES NO TOOLS. It presents as SILENCE, NOT AN
 * ERROR — which is how a real runtime spent an evening receiving work it had no
 * tool to answer with, while every surface it could see reported healthy.
 *
 * So this check makes an AUTHENTICATED CALL and asserts a successful tools
 * response. "The endpoint is reachable" and "the entry is registered" are
 * different and near-worthless claims: both are true in exactly the failure
 * this exists to catch.
 *
 * The request is built here from the entry's own headers — every one of them,
 * whatever the operator registered — and issued through {@link DoctorDeps.probe},
 * which is in-process `fetch`. Never a spawned command: an argv is world-
 * readable through `ps`.
 */
async function toolsCheck(
  deps: DoctorDeps,
  claudePath: string | null,
  entry: RunResult | null,
): Promise<CheckResult> {
  const id = "tools";
  const label = "tools api";
  if (claudePath === null || entry === null) {
    return { id, label, status: "skip", reason: "needs the claude cli" };
  }
  const output = `${entry.stdout}\n${entry.stderr}`;
  if (entry.exitCode !== 0) {
    return {
      id,
      label,
      status: "fail",
      value: "not registered",
      consequence: [
        `No ${TOOLS_SERVER} MCP entry exists, so this runtime has no Burrow tools`,
        "at all and cannot answer the work the channel delivers.",
      ],
      remedy: `${CLI_NAME} claude`,
    };
  }
  const url = parseMcpHttpUrl(output);
  if (url === null) {
    return {
      id,
      label,
      status: "fail",
      value: "entry unreadable",
      detail: compact(output),
      consequence: [
        "We could not find the endpoint URL in the MCP entry, so we cannot tell",
        "whether this runtime's credential is accepted by Burrow.",
      ],
      remedy: `${CLI_NAME} claude`,
    };
  }

  // Headers verbatim off the entry — the secret goes straight into the request
  // and is never held anywhere it could be rendered.
  const headers = {
    ...parseMcpHeaders(output),
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };

  let result: ProbeResult | null = null;
  try {
    result = await deps.probe({ url, headers });
  } catch {
    result = null;
  }
  const verdict: ProbeVerdict = result === null ? "unreachable" : classifyProbe(result);

  if (verdict === "ok") {
    const count = toolCount(result?.body ?? "") ?? 0;
    // The count is the proof the call succeeded, and it is not a secret.
    return { id, label, status: "pass", value: "authenticated", detail: `${count} tools` };
  }
  if (verdict === "rejected") {
    return {
      id,
      label,
      status: "fail",
      value: "credential rejected",
      consequence: [
        // Two lines, per rule (b). The first fixes BLAME — the request reached
        // the application, so the gateway's credentials are not implicated.
        "The request reached Burrow and Burrow refused the credential: the entry stays registered and reachable and exposes no Burrow tools at all,",
        // The second is the advice. An expired credential and one that was never
        // valid present identically from here, so this points at re-entering the
        // credential known to work rather than at minting a new one.
        "so this runtime receives work it cannot answer and nothing anywhere prints an error. Re-enter the credential you know works — the same one normally serves both entries — rather than minting a new one.",
      ],
      remedy: `${CLI_NAME} init`,
    };
  }
  if (verdict === "gateway-challenge") {
    return {
      id,
      label,
      status: "fail",
      value: "blocked before Burrow",
      consequence: [
        "The gateway in front of Burrow answered instead, so the request never reached the application",
        "and the credential was not even evaluated: what is wrong is the additional headers, not the token.",
      ],
      remedy: `${CLI_NAME} init`,
    };
  }
  if (verdict === "unreachable") {
    return {
      id,
      label,
      status: "fail",
      value: "unreachable",
      detail: url,
      consequence: [
        "Nothing answered at all: the endpoint URL, DNS or this network is wrong, so no statement",
        "about the credential can be made in either direction.",
      ],
      remedy: `claude mcp get ${TOOLS_SERVER}`,
    };
  }
  return {
    id,
    label,
    status: "fail",
    value: "response unreadable",
    detail: compact(`${result?.status ?? ""} ${result?.body ?? ""}`),
    consequence: [
      "We got a response we can read as neither a tool list nor a refusal, so the tools this runtime",
      "actually has are unknown — and a 200 carrying no tools lands here and is never green.",
    ],
    remedy: `claude mcp get ${TOOLS_SERVER}`,
  };
}

async function sessionCheck(deps: DoctorDeps, tmuxPath: string | null): Promise<CheckResult> {
  if (tmuxPath === null) {
    return { id: "session", label: "session", status: "skip", reason: "needs tmux" };
  }
  const config = deps.config ?? emptyConfig();
  // The burrow name, or a 0.8 `suite-` twin still running (or stale) under its old name.
  const found = await resolveLaunchSession(sessionCandidatesFromConfig(config, deps.cwd), deps.tmux);
  const name = found.recycle ?? found.session;
  const state: SessionState = found.recycle !== undefined ? "stale" : found.state;
  if (state === "live") {
    return { id: "session", label: "session", status: "pass", value: "agent running", detail: name };
  }
  if (state === "none") {
    // Not a failure: no session for this directory is the ordinary state of a
    // healthy machine you have not started an agent on yet.
    return { id: "session", label: "session", status: "pass", value: "none for this directory", detail: name };
  }
  // STALE renders as ✘, never as ⋯: `⋯` means could-not-run, and a stale
  // session ran and died. Reporting it as healthy is the failure that matters —
  // the shell answers `has-session` yes while the agent is gone.
  return {
    id: "session",
    label: "session",
    status: "fail",
    value: "stale",
    detail: name,
    consequence: [
      "The tmux session is alive but Claude inside it is not, so attaching shows",
      "a shell prompt while Burrow waits on an agent that already died.",
    ],
    remedy: `${CLI_NAME} claude`,
  };
}

/**
 * The raw output on ONE faint line, so an unreadable entry shows exactly what
 * we could not read. Truncated, because a remedy the user has to scroll past a
 * screen of output to reach is a remedy they do not see.
 */
function compact(text: string, limit = 160): string {
  const joined = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .join(" · ");
  return joined.length <= limit ? joined : `${joined.slice(0, limit - 1)}…`;
}

/* ------------------------------------------------------------------------- */
/* Entry points                                                               */
/* ------------------------------------------------------------------------- */

/**
 * The leftovers section: each old directory, and the live processes still
 * using it. The migration never deletes one; this is how an operator learns
 * when removing it by hand is safe. Empty when there are none.
 */
export function renderLeftovers(list: Leftover[]): string[] {
  if (list.length === 0) return [];
  const lines = ["", "  directories from before 0.9.0 (never deleted automatically)"];
  for (const l of list) {
    lines.push(`    ${l.path}`);
    if (l.users.length === 0) lines.push("      no running process uses it; safe to remove by hand");
    for (const u of l.users) lines.push(`      in use: ${u}`);
  }
  return lines;
}

export async function runDoctor(deps: DoctorDeps): Promise<number> {
  const checks = await runChecks(deps);
  for (const line of renderReport(checks, { color: deps.color, utf8: deps.utf8 })) deps.out(line);
  for (const line of renderLeftovers(deps.leftovers?.() ?? [])) deps.out(line);
  return exitCodeFor(checks);
}

export async function liveDoctorDeps(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): Promise<DoctorDeps> {
  const tmux = liveTmuxDeps(env);
  // THIS folder's record: identity never comes from the legacy machine connection.
  const own = readAgentConnection(env, cwd).connection;
  return {
    env,
    cwd,
    which: (name) => whichBin(name, env),
    exists: pathResolves,
    config: agentConfig(env, own?.record ?? null),
    configFile: own?.path ?? agentConfigPath(env, cwd),
    tokenSaved: own === null ? false : (readAgentSecrets(env, own.record.dir)?.token ?? "") !== "",
    inventory: () => liveInventorySource(env),
    leftovers: () => legacyLeftovers(env),
    remoteTerminal: () => liveRemoteTerminalSource(env),
    tmux,
    color: colorEnabled(env),
    utf8: utf8Enabled(env),
    out: (line) => console.log(line),
    run: (argv) => tmux.run(argv),
    // In-process fetch, deliberately: a spawned curl would put the bearer on a
    // command line, and a command line is readable by every process on the box.
    probe: async ({ url, headers }) => {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: TOOLS_LIST_BODY,
        signal: AbortSignal.timeout(5_000),
      });
      return {
        status: response.status,
        body: await response.text(),
        contentType: response.headers.get("content-type") ?? "",
      };
    },
  };
}

/** Exported for `suite status`, which resolves the same paths. */
export function checkoutIndexPath(dir: string): string {
  return resolve(dir, "src", "index.ts");
}
