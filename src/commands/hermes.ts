/**
 * `suite hermes` — stamp a Hermes Agent root Burrow-ready, then run its gateway
 * in a persistent tmux session.
 *
 * A sibling of `suite deepseek` in shape: an agent owns a ROOT, the harness
 * state lives under it (`HERMES_HOME` defaults to `<root>/.hermes`, NEVER
 * `~/.hermes`), and the long-lived process runs in tmux `burrow-<name>` through
 * a `--no-session` relaunch of this CLI.
 *
 * `--stamp-only` is the stage-1 machine contract (src/stamp_result.ts): one
 * JSON document on stdout, exit 0/1/2/3, and no session started.
 *
 * WHAT THIS VERB OWNS, AND WHAT IT DOES NOT. The Burrow channel for
 * Hermes is installed by THAT plugin's own `install.sh`, pinned at
 * {@link HERMES_CHANNEL_REF}. The installer owns the 0600 token file, the
 * `.env` keys, the plugin install/enable and the stdio `mcp_servers` bridge;
 * none of it is reimplemented here. This verb owns only what the installer
 * does not: the harness binary (optionally), the mcp SDK in the managed env,
 * and the model block of config.yaml.
 *
 * FIVE RULES:
 *
 *  1. EVERY Hermes-side child is spawned through `spawnHarness` with a
 *     `harnessChildEnv` environment, so no child inherits SUITE_* / HERMES_* /
 *     OPENCLAW_* and an argv carrying a known secret throws before the child
 *     exists. The one exception is the foreground gateway (`gateway run`),
 *     which needs the terminal's stdio; it gets the same `harnessChildEnv` and
 *     the same argv check, but through the session exec.
 *  2. THE TOKEN. A `file:` ref is passed to the installer as `--token-file
 *     <path>`: the value never enters this process. A `keychain:` ref is
 *     resolved in memory and written to the installer's STDIN pipe. The
 *     installer then holds it in `$HERMES_HOME/mcp-tokens/...runtime-token`,
 *     mode 0600 — the one sanctioned copy, recorded as its own action. The
 *     Hermes plugin has no keychain resolver yet (follow-up).
 *  3. config.yaml IS READ BY PARSING IT, never with `hermes config get --raw`,
 *     which expands `${VAR}` from the environment. Writes go through
 *     `hermes config set`, and only for keys whose value differs. The one
 *     exception: a start that fails after renaming a pre-0.12.0 home writes
 *     config.yaml's snapshot bytes back (hermes_home_snapshot.ts), putting
 *     back bytes Hermes itself wrote.
 *  4. NEVER `hermes setup` (its --non-interactive only prints guidance), and
 *     NEVER `hermes gateway start|restart|install` (they install systemd
 *     units; systemd --user is per UID, not per HOME).
 *  5. IDEMPOTENT. A re-run with identical inputs makes zero `config set`
 *     calls, finds the installer reporting "already", and returns
 *     `changed:false`. The installer's own outcomes are MEASURED (a
 *     fingerprint of each file it owns, before and after), not predicted. *
 * `--join` (0.29.0) points all of this at the person's OWN Hermes home
 * instead of one under the root, with three differences: no model key and no
 * whole-Hermes setting is planned or written (a guard, {@link joinGuard},
 * puts config.yaml back if anything changes them anyway); no gateway, session
 * or restore-roster entry is ever made, because the agent rides THEIR
 * gateway; and `--dry-run` prints a receipt of exactly what would change.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createRequire } from "node:module";

// `yaml` is loaded lazily, on the first config.yaml read. cli.ts imports every
// command module at startup, so a top-level import made EVERY verb (`suite
// claude` included) fail with "ENOENT while resolving package 'yaml'" on an
// install whose dependencies were not installed. Only the hermes verb needs it.
const requireLazy = createRequire(import.meta.url);
function parseYaml(text: string): unknown {
  const { parse } = requireLazy("yaml") as { parse: (t: string) => unknown };
  return parse(text);
}
import { harnessChildEnv, spawnHarness } from "../harness_env.ts";
import { dataEntry } from "../paths.ts";
import { assertNoSecretsInArgv, createStore } from "../secrets.ts";
import {
  canonicalJson,
  readStampRecord,
  runStamp,
  stampCommand,
  STAMP_FILE,
  type HarnessWriter,
  type StampDeps,
  type StampInputs,
  type StampRequest,
} from "../stamp.ts";
import {
  EXIT_FAILED,
  EXIT_REFUSED,
  StampFailure,
  planned,
  redact,
  refused,
  type HumanStep,
  type StampAction,
  type StampError,
  type StampIO,
  type ValidationCheck,
  type ValidationVerdict,
  type Verdict,
} from "../stamp_result.ts";
import {
  parseTokenRef,
  resolveTokenRef,
  takeTokenRefFlags,
  type ResolveDeps,
  type StdinState,
  type TokenRef,
} from "../token_ref.ts";
import { derivedCandidates, detectState, liveTmuxDeps, resolveLaunchSession, sessionLiveness, type SessionState, type TmuxDeps } from "../tmux.ts";
import { httpsCloneUrl } from "../repo_source.ts";
import { classifyPullFailure, noGitPrompt, pullRemedyLines } from "./init.ts";
import { loadRoster, recordLaunch, recordLaunchTerminal, liveRestoreDeps, type RestoreDeps } from "./restore.ts";
import { readAgentRecordExact, writeAgentRecord } from "../agent_connections.ts";
import { childLastLines, scrubContext, scrubText } from "../scrub.ts";
import {
  existingLaunchers,
  MANAGED_HERMES_BIN_REL,
  envNonSecretValues,
  liveGatewayProbeDeps,
  modelBlockComments,
  probeGateway,
  type GatewayInfo,
  type GatewayProbeDeps,
} from "../hermes_existing.ts";
import { parseConfig } from "../config.ts";
import { IDENTITY_FILE } from "../stamp.ts";
import { launchRemoteTerminal } from "../terminal/host.ts";
import {
  liveDeepseekDeps,
  runInSession,
  runtimeWsUrl,
  selfArgv,
  sessionNameForAgent,
  type DeepseekDeps,
} from "./deepseek.ts";
import { CLI_NAME } from "../version.ts";
import { SUITE_PREFIX } from "../env_names.ts";
import { legacyNamesIn, migrateAgentRootOrSay } from "../agent_root_names.ts";
import {
  HERMES_PLUGIN_RENAME,
  HERMES_TOKEN_RENAME,
  LegacyNameConflict,
  hermesLegacyNames,
  pendingHermesRenames,
  renameHermesHome,
  type HermesRename,
} from "../legacy_names.ts";
import { snapshotHermesHome, type HermesHomeSnapshot } from "../hermes_home_snapshot.ts";
import { RENAME_REFUSED_EXIT } from "./claude.ts";
import type { DetachBase } from "../detach_document.ts";
import { runJoinRemove, runJoinRestart } from "./hermes_join.ts";

type Env = Record<string, string | undefined>;

/* ------------------------------------------------------------------------- */
/* Pins and names                                                             */
/* ------------------------------------------------------------------------- */

/**
 * DEPLOYER: BUMP THIS BEFORE burrow-cli MERGES.
 *
 * burrow-channel-hermes v0.7.1 (b4ce52dc, #18, on its main): task-router,
 * role and scheduled dispatches reach the model as work instructions, not
 * as untrusted content. Before: v0.7.0 (96d37dcf, #17): tool progress
 * as temporary steps. It reads private Hermes internals: every Hermes pin
 * bump re-runs its drift guards. Install scripts, burrow_client.py, folded
 * log lines as v0.5.2. Before: 6b7a2f1f (v0.6.1, owner /approve, /deny),
 * 01fc729d (v0.6.0, owner /new /reset /model), d0ab0b0b (v0.5.2; Hermes
 * 1.0.x needs it: 1.0 refused v0.5.1's `burrow_*` metadata keys), 71a14f11
 * (v0.5.1, #12: dropped `gateway.status.is_gateway_running`, removed by
 * Hermes 2026-09-14, for which Hermes refused to load v0.5.0 at all).
 * v0.5.0 (1df1199f, #11) registered the platform as `burrow` (legacy:
 * `startup_suite`) and ships the `platform_rename` module this verb runs on
 * start (legacy_names.ts "0.20.0"). Before:
 * 189683ae (v0.4.1, #10), 4d640067 (v0.4.0, #9: MCP id, plugin name and
 * token path, see legacy_names.ts "Hermes"), 36e3d539 (v0.3.1), f1399d77
 * (v0.3.0), 71041456 (v0.2.0), d9918533 (#3: `--python`, which this verb
 * always passes, so the pin cannot move older). Pin a commit on main,
 * never a branch tip: a squash merge deletes the branch.
 */
export const HERMES_CHANNEL_REF = "b4ce52dcb671f4d17a7c0fe77ed2fb23c1b80418";
/** The channel repo's name. Its owner comes from repo_source.ts (SUITE_GITHUB_OWNER). */
// The repo's own name since Burrow rename C. Its old name, hermes-suite-channel, redirects; nothing relies on that.
export const HERMES_CHANNEL_REPO_NAME = "burrow-channel-hermes";

export function hermesChannelRepo(env: Env = process.env): string {
  return httpsCloneUrl(HERMES_CHANNEL_REPO_NAME, env);
}

/** The hermes-agent commit the config shape below was measured against. */
export const HERMES_AGENT_REF = "fdec926ef54391edcf6caad5f7f6761fdcccdaa2";
export const HERMES_INSTALLER_URL = `https://raw.githubusercontent.com/NousResearch/hermes-agent/${HERMES_AGENT_REF}/scripts/install.sh`;

/**
 * The harness version this writer reports is the LOCAL commit of the install,
 * 8 hex characters: the one its config shape was measured against.
 */
export const MEASURED_HERMES_VERSIONS = [HERMES_AGENT_REF.slice(0, 8)] as const;

export const WRITER_VERSION = 1;

/**
 * The measured version of the MCP SDK Hermes's MCP client needs. At
 * fdec926e the deps are declared only for python >= 3.14, so a 3.12 env gets
 * none of them.
 */
export const MCP_SDK_PIN = "mcp==2.0.0";

/**
 * The names burrow-channel-hermes v0.4.0 and later install ({@link HERMES_CHANNEL_REF}).
 * A home an older installer wrote is moved to these on the start path; the old
 * spellings live only in legacy_names.ts.
 */
export const MCP_SERVER_NAME = "burrow";
export const PLUGIN_NAME = "burrow-platform";
export const TOKEN_RELPATH = join("mcp-tokens", "burrow-platform.runtime-token");
/** The stamp error code for a home holding a pre-0.12.0 name beside its new one. */
export const LEGACY_CONFLICT_CODE = "legacy_name_conflict";

/** The channel installer's last stdout line on success. */
export const INSTALLER_RESULT_LINE = "burrow-channel-hermes: installed";

/**
 * The gateway's program name as `ps` reports it. MEASURED: hermes_cli/main.py
 * `_set_process_title` sets PR_SET_NAME to `hermes` on Linux, and the console
 * script is itself named `hermes`; a sampled process reported `comm=hermes`
 * with args `<venv>/bin/python <venv>/bin/hermes ...`. `looksLikeAgent`
 * matches either, so a JS-style launcher reporting `comm=python3.14` still
 * reads as live through its args.
 */
export const HERMES_AGENT_COMM = "hermes";

/** The .env variable the optional model key is stored under, named by `model.key_env`. */
export const MODEL_KEY_ENV = "CUSTOM_MODEL_API_KEY";
/**
 * The detach document's warning code for a model key written to
 * `$HERMES_HOME/.env`, where Hermes's children can read it (an upstream
 * defect). Stable: the desktop app discloses it by this code.
 */
export const MODEL_KEY_IN_ENV_WARNING = "model_key_in_env";

/**
 * The gateway platform key burrow-channel-hermes registers (`PLATFORM_NAME`,
 * hermes_burrow_channel/adapter.py at {@link HERMES_CHANNEL_REF}; it was
 * the legacy key `startup_suite` before the plugin's v0.5.0, and a home keyed on that is
 * moved on the start path: legacy_names.ts "0.20.0").
 */
export const PLATFORM_NAME = "burrow";

/**
 * The Burrow channel platform's toolset key. The gateway reads
 * `platform_toolsets.<name>` per turn (`_get_platform_tools`,
 * hermes_cli/tools_config.py at fdec926e).
 */
export const TOOLSET_KEY = `platform_toolsets.${PLATFORM_NAME}`;

/** The plugin module that moves a home's session state to {@link PLATFORM_NAME} (run with Hermes's interpreter). */
export const PLATFORM_RENAME_MODULE = "hermes_burrow_channel.platform_rename";

/**
 * The managed headless default for that key. `suite hermes` is an unattended
 * coding harness, not a chat-only webhook: without terminal + file it resorts
 * to application-specific escape hatches (the originating incident used
 * Godot's OS.exec) and cannot maintain its own workspace. Keep the list
 * explicit so a small-context model does not receive every Hermes tool.
 * `--full-toolset` still opts out to Hermes's own platform default.
 */
export const HEADLESS_TOOLSET: readonly string[] = ["hermes-webhook", "terminal", "file", "todo", "skills", "web"];
export const LEGACY_LEAN_TOOLSET: readonly string[] = ["hermes-webhook"];

/** Persistent equivalents of `--yolo --accept-hooks` for gateway turns. */
export const HEADLESS_CONFIG_DEFAULTS: readonly (readonly [string, string])[] = [
  ["approvals.mode", "off"],
  ["hooks_auto_accept", "true"],
] as const;

/** Whether a config.yaml value is exactly the managed headless default. */
export function isHeadlessToolset(value: unknown): boolean {
  return Array.isArray(value) && value.length === HEADLESS_TOOLSET.length && value.every((v, i) => v === HEADLESS_TOOLSET[i]);
}

/** Includes the old chat-only list so a repeat stamp upgrades it once. */
export function isManagedToolset(value: unknown): boolean {
  const same = (wanted: readonly string[]) =>
    Array.isArray(value) && value.length === wanted.length && value.every((v, i) => v === wanted[i]);
  return same(HEADLESS_TOOLSET) || same(LEGACY_LEAN_TOOLSET);
}

/**
 * The toolset key's planned outcome. An operator's own value is never
 * rewritten. Default mode upgrades the old managed list; `--full-toolset`
 * removes either managed list and leaves Hermes to choose its platform default.
 */
export function toolsetOutcome(current: unknown, fullToolset: boolean, absent: "written" | "repaired"): "written" | "repaired" | "unchanged" {
  const unset = current === undefined || current === null;
  if (fullToolset) return isManagedToolset(current) ? "repaired" : "unchanged";
  if (unset) return absent;
  return isManagedToolset(current) && !isHeadlessToolset(current) ? "repaired" : "unchanged";
}

/** Whether `current` is an operator's own toolset value, preserved as-is. */
export function isOperatorToolset(current: unknown): boolean {
  return current !== undefined && current !== null && !isManagedToolset(current);
}

/** Where `--install-hermes` leaves the launcher, relative to HERMES_HOME. */
export const MANAGED_HERMES_BIN = MANAGED_HERMES_BIN_REL;

/** The stamp/detach error code for a separate install refused because a launcher already exists (hermes_existing.ts existingLaunchers). */
export const LAUNCHER_EXISTS_CODE = "launcher_exists";
export { existingLaunchers };

/** What the upstream installer writes outside HERMES_HOME (install.sh:628-649, _launchers.py:549). */
export const OUTSIDE_HOME_WRITES =
  "shell rc PATH lines (~/.bashrc and ~/.profile, ~/.zshrc and ~/.zprofile, or fish config.fish, per $SHELL; " +
  "upstream install.sh:628-649) and the ~/.local/bin/{hermes,hermes-agent,hermes-acp} launchers";

/* ------------------------------------------------------------------------- */
/* Options                                                                    */
/* ------------------------------------------------------------------------- */

export interface HermesOptions {
  root: string;
  suiteUrl?: string;
  runtimeId?: string;
  tokenRef?: string;
  keychainService?: string;
  modelBaseUrl?: string;
  /** Hermes inference provider. Defaults from the base URL when omitted. */
  modelProvider?: string;
  model?: string;
  contextLength?: number;
  modelApiKeyRef?: string;
  allowedUsers?: string;
  hermes?: string;
  installHermes: boolean;
  /** Leave `platform_toolsets.burrow` to Hermes's own default (see {@link HEADLESS_TOOLSET}). */
  fullToolset: boolean;
  hermesHome: string;
  stampOnly: boolean;
  noSession: boolean;
  /** Internal to the session relaunch: run the stamped gateway, stamp nothing. */
  gatewayOnly: boolean;
  /**
   * `--remote-terminal` (true) / `--no-remote-terminal` (false): this launch's
   * opt-in for the owner to open the `burrow-<name>` session from the web
   * (src/terminal/host.ts). Absent: the machine default decides. Per launch;
   * the flag needs a session, so it is refused with `--no-session`. Neither
   * flag reaches the gateway.
   */
  remoteTerminal?: boolean;
  /**
   * `--detach` (0.28.0): stamp, then ensure the `burrow-<name>` session and
   * exit WITHOUT attaching, even from a terminal. For a caller with no
   * terminal (the desktop app). Refused with `--no-session`,
   * `--gateway-only` and `--stamp-only`.
   */
  detach: boolean;
  /** `--detach --json` (0.28.0): ONE {@link HermesDetachDocument} on stdout. Refused without `--detach`. */
  json: boolean;
  /**
   * `--join` (0.29.0): add this agent to the person's OWN Hermes at the
   * explicit `--hermes-home`, through THEIR gateway. The model block and the
   * whole-Hermes settings are never written (a guard puts config.yaml back if
   * anything changes them), and no gateway or session is ever started.
   */
  join: boolean;
  /** `--join --dry-run [--json]` (0.29.0): plan only, write nothing, print the receipt of what a join would change. */
  dryRun: boolean;
  /** `--join --remove [--json]` (0.29.0): take Burrow back out of the person's Hermes (hermes_join.ts). */
  remove: boolean;
  /** `--join --restart-gateway [--json]` (0.29.0): restart THEIR gateway through launchd, only when that is provably safe (hermes_join.ts). */
  restartGateway: boolean;
  /** Everything after `--`, handed to `hermes gateway run`. */
  rest: string[];
  /** Our own arguments as given, minus `--stamp-only`: the session command. */
  sessionArgs: string[];
}

const VALUE_FLAGS: Record<string, keyof HermesOptions> = {
  "--root": "root",
  // `--burrow-url` is the 0.8.0 name; `--suite-url` stays accepted (stamped
  // agents' recorded session commands and core's agent-host pass it). When
  // both are given, --burrow-url wins, as BURROW_* wins over SUITE_*.
  "--burrow-url": "suiteUrl",
  "--suite-url": "suiteUrl",
  "--runtime-id": "runtimeId",
  "--model-base-url": "modelBaseUrl",
  "--model-provider": "modelProvider",
  "--model": "model",
  "--context-length": "contextLength",
  "--model-api-key-ref": "modelApiKeyRef",
  "--allowed-users": "allowedUsers",
  "--hermes": "hermes",
  "--hermes-home": "hermesHome",
};

const BOOL_FLAGS: Record<
  string,
  | "installHermes"
  | "fullToolset"
  | "stampOnly"
  | "noSession"
  | "gatewayOnly"
  | "remoteTerminal"
  | "noRemoteTerminal"
  | "detach"
  | "json"
  | "join"
  | "dryRun"
  | "remove"
  | "restartGateway"
> = {
  "--install-hermes": "installHermes",
  "--join": "join",
  "--dry-run": "dryRun",
  "--remove": "remove",
  "--restart-gateway": "restartGateway",
  "--detach": "detach",
  "--json": "json",
  "--remote-terminal": "remoteTerminal",
  "--no-remote-terminal": "noRemoteTerminal",
  "--full-toolset": "fullToolset",
  "--stamp-only": "stampOnly",
  "--no-session": "noSession",
  "--gateway-only": "gatewayOnly",
};

/** True when `flag` appears before any `--`. */
export function hasFlag(args: string[], flag: string): boolean {
  for (const a of args) {
    if (a === "--") return false;
    if (a === flag) return true;
  }
  return false;
}

/** True when `--stamp-only` appears before any `--`. Decided before parsing, so a refusal still emits JSON. */
export function wantsStampOnly(args: string[]): boolean {
  return hasFlag(args, "--stamp-only");
}

/**
 * True when `--detach` appears before any `--` (and `--stamp-only` does not).
 * Decided before parsing, so a refused flag still yields the detach document.
 */
export function wantsDetach(args: string[]): boolean {
  return !wantsStampOnly(args) && hasFlag(args, "--detach");
}

/** `--dry-run` (with `--join`): a receipt, nothing written. Decided before parsing, so a refusal still yields its document. */
export function wantsDryRun(args: string[]): boolean {
  return !wantsStampOnly(args) && hasFlag(args, "--dry-run");
}

/**
 * What `--join` refuses beside it, by flag: everything that writes the model
 * block or whole-Hermes settings, installs a Hermes, or runs a gateway.
 */
export const JOIN_CONFLICTS: readonly string[] = [
  "--install-hermes",
  "--model-base-url",
  "--model",
  "--model-provider",
  "--context-length",
  "--model-api-key-ref",
  "--full-toolset",
  "--no-session",
  "--gateway-only",
];

/** `--detach --json`: the caller reads ONE document on stdout. Decided before parsing, like {@link wantsDetach}. */
export function wantsDetachJson(args: string[]): boolean {
  return wantsDetach(args) && hasFlag(args, "--json");
}

/**
 * Parse `suite hermes` options. Throws a {@link StampFailure} (exit 2) for a
 * literal token, an unknown flag or a bad value. Scanning stops at `--`.
 * An unknown argument is never repeated in the message: it may be a value.
 */
export function parseHermesOptions(args: string[], cwd: string = process.cwd()): HermesOptions {
  const { tokenRef, keychainService, rest } = takeTokenRefFlags(args);
  const raw: Record<string, string> = {};
  const bools = {
    installHermes: false,
    fullToolset: false,
    stampOnly: false,
    noSession: false,
    gatewayOnly: false,
    remoteTerminal: false,
    noRemoteTerminal: false,
    detach: false,
    json: false,
    join: false,
    dryRun: false,
    remove: false,
    restartGateway: false,
  };
  let gatewayArgs: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (arg === "--") {
      gatewayArgs = rest.slice(i + 1);
      break;
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (flag in BOOL_FLAGS) {
      if (eq > 0) throw refused("flag_takes_no_value", `${flag} takes no value`);
      bools[BOOL_FLAGS[flag] as keyof typeof bools] = true;
      continue;
    }
    if (flag in VALUE_FLAGS) {
      const value = eq > 0 ? arg.slice(eq + 1) : rest[i + 1];
      if (eq <= 0) i++;
      if (value === undefined || value === "") throw refused("flag_value_missing", `${flag} needs a value`);
      raw[flag] = value;
      continue;
    }
    throw refused(
      "unknown_argument",
      arg.startsWith("--")
        ? `${CLI_NAME} hermes: unknown option ${flag}`
        : `${CLI_NAME} hermes: unexpected positional argument (not repeated here, in case it is a value); gateway arguments go after --`,
    );
  }
  if (bools.remoteTerminal && bools.noRemoteTerminal) {
    throw refused("flag_conflict", "--remote-terminal and --no-remote-terminal cannot be used together");
  }
  if (bools.json && !bools.detach && !bools.dryRun && !bools.remove && !bools.restartGateway) {
    throw refused("flag_conflict", "--json needs --detach, --dry-run, --remove or --restart-gateway (--stamp-only prints its own document)");
  }
  for (const [flag, on] of [
    ["--remove", bools.remove],
    ["--restart-gateway", bools.restartGateway],
  ] as const) {
    if (!on) continue;
    if (!bools.join) throw refused("flag_conflict", `${flag} needs --join`);
    const other = bools.dryRun
      ? "--dry-run"
      : bools.detach
        ? "--detach"
        : bools.stampOnly
          ? "--stamp-only"
          : flag === "--remove" && bools.restartGateway
            ? "--restart-gateway"
            : null;
    if (other !== null) throw refused("flag_conflict", `${flag} cannot be combined with ${other}`);
  }
  if (bools.join) {
    const given = (f: string): boolean =>
      f in raw || (f === "--install-hermes" && bools.installHermes) || (f === "--full-toolset" && bools.fullToolset) ||
      (f === "--no-session" && bools.noSession) || (f === "--gateway-only" && bools.gatewayOnly);
    const clash = JOIN_CONFLICTS.find(given);
    if (clash !== undefined) {
      throw refused("flag_conflict", `--join adds Burrow to your own Hermes and changes neither its model nor its gateway; it cannot be combined with ${clash}`);
    }
    if (raw["--hermes-home"] === undefined) throw refused("hermes_home_required", "--join needs an explicit --hermes-home DIR (the Hermes to add Burrow to)");
  }
  if (bools.dryRun) {
    if (!bools.join) throw refused("flag_conflict", "--dry-run needs --join");
    const clash = bools.detach ? "--detach" : bools.stampOnly ? "--stamp-only" : null;
    if (clash !== null) throw refused("flag_conflict", `--dry-run writes nothing; it cannot be combined with ${clash}`);
  }
  if (bools.detach) {
    const clash = bools.noSession ? "--no-session" : bools.gatewayOnly ? "--gateway-only" : bools.stampOnly ? "--stamp-only" : null;
    if (clash !== null) throw refused("flag_conflict", `--detach starts a persistent session; it cannot be combined with ${clash}`);
  }
  const { remoteTerminal: terminalOn, noRemoteTerminal: terminalOff, ...flags } = bools;
  const remoteTerminal = terminalOn ? true : terminalOff ? false : undefined;
  const rootArg = raw["--root"];
  if (rootArg === undefined) throw refused("root_required", "--root DIR is required");
  const root = resolve(cwd, rootArg);
  let contextLength: number | undefined;
  if (raw["--context-length"] !== undefined) {
    const s = raw["--context-length"];
    if (!/^[1-9][0-9]*$/.test(s)) throw refused("context_length_invalid", "--context-length must be a positive integer");
    contextLength = Number.parseInt(s, 10);
  }
  const hermesHome = resolve(cwd, raw["--hermes-home"] ?? join(root, ".hermes"));

  const sessionArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") {
      sessionArgs.push(...args.slice(i));
      break;
    }
    // The session command a person re-runs: never the machine-only flags.
    if (!["--stamp-only", "--detach", "--json", "--dry-run", "--remove", "--restart-gateway"].includes(args[i] ?? "")) sessionArgs.push(args[i] ?? "");
  }

  return {
    root,
    suiteUrl: raw["--burrow-url"] ?? raw["--suite-url"],
    runtimeId: raw["--runtime-id"],
    tokenRef,
    keychainService,
    modelBaseUrl: raw["--model-base-url"],
    modelProvider: raw["--model-provider"],
    model: raw["--model"],
    contextLength,
    modelApiKeyRef: raw["--model-api-key-ref"],
    allowedUsers: raw["--allowed-users"],
    hermes: raw["--hermes"],
    hermesHome,
    ...flags,
    ...(remoteTerminal === undefined ? {} : { remoteTerminal }),
    rest: gatewayArgs,
    sessionArgs,
  };
}

/** The agent's name: the root's directory name. */
export function agentNameForRoot(root: string): string {
  return basename(resolve(root));
}

/** Where the channel plugin checkout lives. Shared across agents: it is a program. */
export function channelCheckoutDir(env: Env): string {
  return dataEntry("burrow-channel-hermes", env);
}

export function tokenFilePath(hermesHome: string): string {
  return join(hermesHome, TOKEN_RELPATH);
}

/* ------------------------------------------------------------------------- */
/* Pure parsers of measured Hermes output                                     */
/* ------------------------------------------------------------------------- */

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const stripAnsi = (s: string): string => s.replace(ANSI, "");

/**
 * The version token from `hermes --version`: the LOCAL commit.
 *
 * MEASURED at fdec926e, two shapes of the first line:
 *   Hermes Agent v0.21.5+2164.gfdec926 (2026.9.24) · upstream 346c14a9
 *   Hermes Agent vgit.fdec926 (2026.9.24) · upstream fdec926e
 * `upstream <sha>` is the REMOTE tip Hermes last fetched, not what is
 * installed: on the first shape it named a commit 49 ahead of the pinned one,
 * so every run warned "config shape unverified" on the exact pinned install.
 * It is never used. The local commit is the `g<sha>` of the git-describe
 * version, or the `git.<sha>` of an untagged one; a prefix of the pinned
 * commit is reported as the pinned commit's 8-character form. Otherwise the
 * `vX` token, then the whole line.
 */
export function parseHermesVersion(stdout: string): string {
  const first = stripAnsi(stdout).split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  const local = /Hermes Agent v(?:git\.|\S*?\.g)([0-9a-f]{7,40})\b/.exec(first)?.[1];
  if (local !== undefined) return HERMES_AGENT_REF.startsWith(local) ? HERMES_AGENT_REF.slice(0, 8) : local.slice(0, 8);
  const v = /Hermes Agent v(\S+)/.exec(first);
  if (v?.[1] !== undefined) return v[1];
  return first === "" ? "unknown" : first;
}

/** The `Install directory: <path>` line of `hermes --version`, when it prints one. */
export function parseHermesInstallDir(stdout: string): string | null {
  const m = /^Install directory:\s*(\S.*?)\s*$/m.exec(stripAnsi(stdout));
  return m?.[1] ?? null;
}

/**
 * The interpreter of the dependency environment Hermes selects, from what
 * `hermes --run-module pm.environments` prints: Hermes's own activation
 * environment as JSON (pm/environments.py `__main__` at fdec926e), whose
 * PYTHONPATH is `<repo>:<venv>/lib/pythonX.Y/site-packages`. Null when the
 * output does not have that shape.
 */
export function pythonFromActivation(stdout: string): string | null {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  const pp = doc !== null && typeof doc === "object" ? (doc as Record<string, unknown>).PYTHONPATH : undefined;
  if (typeof pp !== "string") return null;
  for (const entry of pp.split(":")) {
    const m = /^(.*)\/lib\/python[0-9.]+\/site-packages\/?$/.exec(entry);
    if (m?.[1] !== undefined) return join(m[1], "bin", "python");
  }
  return null;
}

/** The PYTHONPATH of that activation environment (Hermes's repo, then its venv), or null. */
export function pythonPathFromActivation(stdout: string): string | null {
  try {
    const doc = JSON.parse(stdout.trim()) as Record<string, unknown> | null;
    return doc !== null && typeof doc === "object" && typeof doc.PYTHONPATH === "string" && doc.PYTHONPATH !== "" ? doc.PYTHONPATH : null;
  } catch {
    return null;
  }
}

export type PlatformRenameOutcome =
  | { kind: "moved"; moved: Record<string, number> }
  | { kind: "refused"; message: string }
  | { kind: "failed"; message: string };

/**
 * What `python -m hermes_burrow_channel.platform_rename` reported: ONE JSON
 * object on stdout, exit 0 moved (`moved` may be empty), 2 refused having
 * changed nothing (a running gateway, a collision), 1 anything else. A 0 whose
 * stdout is not that object is a failure, never a success.
 */
export function parsePlatformRename(exitCode: number, stdout: string): PlatformRenameOutcome {
  let doc: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(lastLine(stdout)) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
  } catch {
    doc = null;
  }
  const message = typeof doc?.error === "string" ? doc.error : "";
  if (exitCode === 2 && doc?.ok === false) return { kind: "refused", message };
  if (exitCode !== 0 || doc?.ok !== true) return { kind: "failed", message: message || (doc === null ? "no JSON result on stdout" : "") };
  const moved: Record<string, number> = {};
  const raw = doc.moved;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) if (typeof v === "number") moved[k] = v;
  }
  return { kind: "moved", moved };
}

/**
 * `hermes config check`. MEASURED at fdec926e: it always exits 0 unless
 * config.yaml fails to parse (exit 1, "Your settings file ... has a formatting
 * error"). Its body is a banner, `Config version: N ✓` (or `N → M (update
 * available)`), then `Required:` / `Optional:` groups where a missing required
 * variable prints `✗ NAME (missing)`.
 *
 *   pass         exit 0, a `Config version:` line, no `✗ ... (missing)` line
 *   fail         nonzero exit, or a missing required variable
 *   unparseable  exit 0 with no `Config version:` line
 */
export function parseConfigCheck(exitCode: number, stdout: string, stderr: string): ValidationCheck {
  const command = "hermes config check";
  const lines = stripAnsi(`${stdout}\n${stderr}`).split("\n").map((l) => l.trim());
  const firstLine = lines.find((l) => l !== "") ?? "";
  if (exitCode !== 0) return { command, exit_code: exitCode, verdict: "fail", raw: firstLine };
  const missing = lines.find((l) => /^✗\s+\S+\s+\(missing\)/.test(l));
  if (missing !== undefined) return { command, exit_code: exitCode, verdict: "fail", raw: missing };
  if (!lines.some((l) => /^Config version:\s*\d+/.test(l))) {
    return { command, exit_code: exitCode, verdict: "unparseable", raw: firstLine };
  }
  return { command, exit_code: exitCode, verdict: "pass" };
}

/**
 * `hermes mcp test <MCP_SERVER_NAME>`. MEASURED at fdec926e against a stdio
 * server (hermes_cli/mcp_config.py:783): exit 0 connected, 1 connection
 * failed, 3 no such server. Connected output carries `✓ Connected (Nms)` and
 * `✓ Tools discovered: N`.
 *
 *   pass         exit 0, Connected, N > 0
 *   fail         exit 1 or 3, or Connected with 0 tools
 *   unparseable  anything else, including exit 0 without both lines
 */
export function parseMcpTest(exitCode: number, stdout: string, stderr: string): ValidationCheck {
  const command = `hermes mcp test ${MCP_SERVER_NAME}`;
  const lines = stripAnsi(`${stdout}\n${stderr}`).split("\n").map((l) => l.trim());
  const pick = (re: RegExp): string | undefined => lines.find((l) => re.test(l));
  const firstLine = lines.find((l) => l !== "") ?? "";
  if (exitCode === 1 || exitCode === 3) {
    return { command, exit_code: exitCode, verdict: "fail", raw: pick(/^✗/) ?? firstLine };
  }
  if (exitCode !== 0) return { command, exit_code: exitCode, verdict: "unparseable", raw: firstLine };
  const connected = pick(/^✓?\s*Connected\s*\(/);
  const toolsLine = pick(/Tools discovered:\s*\d+/);
  const n = toolsLine === undefined ? Number.NaN : Number.parseInt(/Tools discovered:\s*(\d+)/.exec(toolsLine)?.[1] ?? "", 10);
  if (connected === undefined || !Number.isInteger(n)) {
    return { command, exit_code: exitCode, verdict: "unparseable", raw: toolsLine ?? connected ?? firstLine };
  }
  if (n === 0) return { command, exit_code: exitCode, verdict: "fail", raw: toolsLine };
  return { command, exit_code: exitCode, verdict: "pass" };
}

/**
 * A failed `hermes mcp test` that is a CONNECT TIMEOUT, and nothing else.
 * Hermes bounds the stdio connect (bridge spawn, `initialize`, `tools/list`)
 * by `connect_timeout`, 30 s; a timeout prints, MEASURED on rock at fdec926e
 * (task 01a15abb, a dingus dry run on 0.12.2):
 *
 *   ✗ Connection failed (32.1s): Connecting to MCP server 'burrow' timed out
 *     after 30s (bounded by connect_timeout; an OAuth login also by
 *     oauth.timeout); CancelledError
 *
 * In that run no request reached the Burrow endpoint (its log holds no
 * `POST /mcp` for the whole 30 s), and the 21 other tests in that procedure
 * all passed, the 14 that printed a time connecting in 1.2 to 1.6 s. So a
 * timeout is a transient stall on the way out, worth one more try. An auth error, a closed connection, a missing
 * server (exit 3) or 0 tools is an answer, and retrying it would only hide it.
 */
export function isTimeoutClassMcpFailure(check: ValidationCheck): boolean {
  if (check.verdict !== "fail" || check.exit_code !== 1 || check.raw === undefined) return false;
  return /^✗\s*Connection failed \([\d.]+s\):.*(?:timed out after \d+(?:\.\d+)?s|\bCancelledError\b)/.test(check.raw);
}

/* ------------------------------------------------------------------------- */
/* config.yaml, read by parsing                                               */
/* ------------------------------------------------------------------------- */

export function readHermesConfig(hermesHome: string): Record<string, unknown> | null {
  const path = join(hermesHome, "config.yaml");
  if (!existsSync(path)) return null;
  let data: unknown;
  try {
    data = parseYaml(readFileSync(path, "utf8"));
  } catch {
    throw new StampFailure(
      EXIT_FAILED,
      "hermes_config_unparseable",
      `${path} is not valid YAML; \`hermes config check\` names the line to fix`,
    );
  }
  return data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {};
}

export function lookupKey(data: Record<string, unknown> | null, key: string): unknown {
  let node: unknown = data;
  for (const part of key.split(".")) {
    if (node === null || typeof node !== "object" || !(part in (node as Record<string, unknown>))) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

export const CODEX_BACKEND_BASE_URL = "https://chatgpt.com/backend-api/codex";

/**
 * The official Codex OAuth endpoint is not an OpenAI-compatible chat-completions
 * endpoint. Hermes openai-codex provider owns its Responses transport and
 * OAuth token handling; stamping it as custom makes Hermes append
 * /chat/completions and every turn fails with HTTP 404.
 *
 * Keep custom as the general endpoint default, but recognize the one canonical
 * provider-specific URL. An explicit flag wins for operators with a proxy or a
 * future provider implementation.
 */
export function modelProviderFor(opts: HermesOptions): string {
  if (opts.modelProvider !== undefined) return opts.modelProvider;
  const baseUrl = (opts.modelBaseUrl ?? "").replace(/\/+$/, "");
  return baseUrl === CODEX_BACKEND_BASE_URL ? "openai-codex" : "custom";
}

/** The model keys this verb manages, in write order. Values are never secret. */
export function desiredModelKeys(opts: HermesOptions): [string, string][] {
  const out: [string, string][] = [
    ["model.provider", modelProviderFor(opts)],
    ["model.base_url", opts.modelBaseUrl ?? ""],
    ["model.default", opts.model ?? ""],
  ];
  if (opts.contextLength !== undefined) out.push(["model.context_length", String(opts.contextLength)]);
  if (opts.modelApiKeyRef !== undefined) out.push(["model.key_env", MODEL_KEY_ENV]);
  return out;
}

/** Hermes coerces a digits-only value to an integer; compare the way it stores. */
export function sameConfigValue(current: unknown, desired: string): boolean {
  if (current === undefined || current === null) return false;
  if (typeof current === "number") return String(current) === desired;
  if (typeof current === "boolean") return String(current) === desired;
  return typeof current === "string" && current === desired;
}

/* ------------------------------------------------------------------------- */
/* Fingerprints of what the channel installer owns                            */
/* ------------------------------------------------------------------------- */

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

export type ChannelPart = "channel_env" | "sanctioned_token_file" | "channel_plugin" | "mcp_server";

export const CHANNEL_PARTS: readonly ChannelPart[] = ["channel_env", "sanctioned_token_file", "channel_plugin", "mcp_server"];

export function channelPartTarget(part: ChannelPart, home: string): string {
  switch (part) {
    case "channel_env":
      return join(home, ".env");
    case "sanctioned_token_file":
      return tokenFilePath(home);
    case "channel_plugin":
      return join(home, "plugins", PLUGIN_NAME);
    case "mcp_server":
      return `${join(home, "config.yaml")}:mcp_servers.${MCP_SERVER_NAME}`;
  }
}

/**
 * A fingerprint per installer-owned part, or null when the part is absent.
 * The token file is fingerprinted by STAT (inode, size, mtime, mode), never by
 * content: its value must not enter this process for a `file:` ref. The
 * installer replaces it by rename only when its content changed, so a new
 * inode is a real change.
 */
export function channelFingerprints(home: string): Record<ChannelPart, string | null> {
  const envPath = join(home, ".env");
  const env = existsSync(envPath)
    ? sha(
        readFileSync(envPath, "utf8")
          .split("\n")
          .filter((l) => !new RegExp(`^\\s*(export\\s+)?${MODEL_KEY_ENV}\\s*=`).test(l))
          .join("\n"),
      )
    : null;
  let token: string | null = null;
  try {
    const st = lstatSync(tokenFilePath(home));
    token = `${st.ino}:${st.size}:${st.mtimeMs}:${st.mode}`;
  } catch {
    token = null;
  }
  let config: Record<string, unknown> | null = null;
  try {
    config = readHermesConfig(home);
  } catch {
    config = null;
  }
  const pluginDir = join(home, "plugins", PLUGIN_NAME);
  let plugin: string | null = null;
  if (existsSync(pluginDir)) {
    const build = join(pluginDir, "hermes_suite_channel", "_build.py");
    const enabled = lookupKey(config, "plugins.enabled");
    plugin = sha(
      `${existsSync(build) ? readFileSync(build, "utf8") : ""}\0${Array.isArray(enabled) && enabled.includes(PLUGIN_NAME)}`,
    );
  }
  const mcp = lookupKey(config, `mcp_servers.${MCP_SERVER_NAME}`);
  return {
    channel_env: env,
    sanctioned_token_file: token,
    channel_plugin: plugin,
    mcp_server: mcp === undefined ? null : sha(canonicalJson(mcp)),
  };
}

/* ------------------------------------------------------------------------- */
/* Dependencies                                                               */
/* ------------------------------------------------------------------------- */

export interface HermesDeps {
  /** The environment children are built from (through harnessChildEnv). */
  env: Env;
  which(bin: string): string | null;
  stderr(text: string): void;
  /** Channel plugin source. Tests point these at a local fixture repo. */
  channelRepo?: string;
  channelRef?: string;
  /** Upstream hermes-agent installer: an https URL or an absolute file path. */
  hermesInstaller?: string;
  resolve?: ResolveDeps;
  stdin?: () => Promise<StdinState>;
  /** How the session is entered. */
  session: Pick<DeepseekDeps, "isTTY" | "exec" | "stderr">;
  tmux?: TmuxDeps;
  /** Records launches for restore-on-boot. Absent in tests: nothing recorded. */
  restore?: RestoreDeps;
  /** How to invoke this CLI again. */
  self?: string[];
  /** `--detach --json`: where the ONE document goes. Absent: process.stdout. */
  stdout?(text: string): void;
  /** Injected so a detached start's settle wait is instant in tests. Absent: real time. */
  sleep?(ms: number): Promise<void>;
  /** How `--join` reads the person's gateway (src/hermes_existing.ts). Absent: real `ps` and `launchctl`. */
  gatewayProbe?: GatewayProbeDeps;
  /** How `--join` asks core whose runtime this is ({@link fetchRuntimeOwner}). Absent: the global fetch. */
  fetch?: typeof fetch;
}

/* ------------------------------------------------------------------------- */
/* --join: the receipt, the guard, the prior values                           */
/* ------------------------------------------------------------------------- */

/** One thing a join changes (or, in a dry run, would change). Paths and NAMES only: never a value. */
export type JoinReceiptKind =
  | "channel_plugin"
  | "token_file"
  | "env_keys"
  | "mcp_server"
  | "toolset"
  | "mcp_package"
  | "replaces_env_key"
  | "install_record"
  | "hermes_backups"
  | "restart";

export interface JoinReceiptEntry {
  kind: JoinReceiptKind;
  path: string;
  /** config.yaml keys or .env NAMES, when the entry is part of a file. */
  keys?: string[];
  /** `token_file` only: the mode the file is held at. */
  mode?: "0600";
  /** `mcp_package` only: the package pin installed into `path` (the interpreter). */
  package?: string;
}

/** What a join never changes, by name (`wont_change`). */
export const JOIN_WONT_CHANGE = ["model_settings", "whole_hermes_settings", "launchers"] as const;

/** The whole-Hermes settings the join guard watches (never written in join mode). */
export const WHOLE_HERMES_KEYS: readonly string[] = HEADLESS_CONFIG_DEFAULTS.map(([k]) => k);

/** Where a join saves the .env values it replaced, for Remove (stage 2): under the agent root, mode 0600. */
export const JOIN_PRIOR_FILE = ".burrow-hermes-join.json";

/** The .env names whose prior values a join saves. Never a *TOKEN* name. */
export const JOIN_PRIOR_ENV = /^(?:BURROW|SUITE)_(?:URL|RUNTIME_ID|ALLOW_ALL_USERS|ALLOWED_USERS|TRUSTED_USER_IDS)$/;

/* ------------------------------------------------------------------------- */
/* --join: trust the runtime's owner (task 01a27a49)                          */
/* ------------------------------------------------------------------------- */

/**
 * The .env name the channel reads its trusted Burrow user ids from (a comma
 * list; burrow-channel-hermes config.py, env first). Messages from those ids
 * arrive as owner instructions instead of inside the untrusted envelope. A
 * join writes only this BURROW_ name, never the legacy SUITE_ one.
 */
export const TRUSTED_USER_IDS_ENV = "BURROW_TRUSTED_USER_IDS";
const LEGACY_TRUSTED_USER_IDS_ENV = `${SUITE_PREFIX}TRUSTED_USER_IDS`;

/** Core's answer to "whose runtime is this", keyed on the runtime token (core task 01a27a49 stage 1). */
export const RUNTIME_SELF_PATH = "/api/runtime/self";
export const RUNTIME_SELF_TIMEOUT_MS = 5_000;

/**
 * Why the owner was not trusted: `not_deployed` (404: core predates the
 * route), `no_owner` (the runtime has none), `unauthorized` (401/403),
 * `unreachable` (network, timeout, any other status), `bad_shape` (the
 * answer is not a UUID), `token_unavailable` (the runtime token could not be
 * read for the request), `env_value_unwritable` (the existing trusted list
 * holds a value .env cannot carry unquoted, so it is left alone).
 */
export type OwnerTrustReason = "not_deployed" | "no_owner" | "unreachable" | "unauthorized" | "bad_shape" | "token_unavailable" | "env_value_unwritable";

export type RuntimeOwner = { ok: true; owner: string } | { ok: false; reason: OwnerTrustReason };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `GET <suite origin>/api/runtime/self` with the runtime token as the bearer:
 * the owner's Burrow user id (lower case), or a typed reason. Core is the
 * authority on who owns the runtime; nothing here trusts a display name.
 * Bounded (5 s), follows no redirect, and never puts the token in a returned
 * value: every failure is a reason code, not an error string.
 */
export async function fetchRuntimeOwner(
  suiteUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = RUNTIME_SELF_TIMEOUT_MS,
): Promise<RuntimeOwner> {
  let url: string;
  try {
    const origin = new URL(suiteUrl.replace(/^ws(s?):/i, "http$1:")).origin;
    if (!/^https?:/.test(origin)) return { ok: false, reason: "unreachable" };
    url = `${origin}${RUNTIME_SELF_PATH}`;
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (res.status === 404) return { ok: false, reason: "not_deployed" };
  if (res.status === 401 || res.status === 403) return { ok: false, reason: "unauthorized" };
  if (res.status !== 200) return { ok: false, reason: "unreachable" };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, reason: "bad_shape" };
  }
  if (body === null || typeof body !== "object" || !("owner_user_id" in body)) return { ok: false, reason: "bad_shape" };
  const owner = (body as Record<string, unknown>).owner_user_id;
  if (owner === null) return { ok: false, reason: "no_owner" };
  if (typeof owner !== "string") return { ok: false, reason: "bad_shape" };
  const lower = owner.trim().toLowerCase();
  if (!UUID_RE.test(lower)) return { ok: false, reason: "bad_shape" };
  return { ok: true, owner: lower };
}

/**
 * The trusted list after a join: the ids already in BURROW_TRUSTED_USER_IDS
 * (or, when only the legacy SUITE_ name is set, its ids), in their order, plus
 * the owner when not already there. Never narrows a person's own list. Null
 * when an existing entry cannot be written back unquoted (left alone).
 */
export function trustedUserIdsUnion(burrow: string | undefined, legacy: string | undefined, owner: string): string | null {
  const base = burrow !== undefined && burrow.trim() !== "" ? burrow : (legacy ?? "");
  const items: string[] = [];
  for (const raw of base.split(",")) {
    const item = raw.trim();
    if (item === "" || items.some((i) => i.toLowerCase() === item.toLowerCase())) continue;
    if (/[\s#"'\\]/.test(item)) return null;
    items.push(item);
  }
  if (!items.some((i) => i.toLowerCase() === owner)) items.push(owner);
  return items.join(",");
}

/** `<root>/.burrow-hermes-join.json`: the .env values a join replaced, the names it added, and the toolset value it wrote. Never a token. */
export interface JoinRecord {
  hermes_home: string;
  prior: Record<string, string>;
  /** .env names that did not exist before the join and that the join itself wrote (Remove deletes them). */
  added_env: string[];
  toolset?: unknown;
}

/** The join record under a root, or null when absent or unreadable. Prior values of a TOKEN name are dropped. */
export function readJoinRecord(root: string): JoinRecord | null {
  try {
    const doc = JSON.parse(readFileSync(join(root, JOIN_PRIOR_FILE), "utf8")) as Record<string, unknown>;
    const prior: Record<string, string> = {};
    const raw = doc.prior !== null && typeof doc.prior === "object" ? (doc.prior as Record<string, unknown>) : {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && JOIN_PRIOR_ENV.test(k)) prior[k] = v;
    const added = Array.isArray(doc.added_env) ? doc.added_env.filter((k): k is string => typeof k === "string" && JOIN_PRIOR_ENV.test(k) && !(k in prior)) : [];
    return {
      hermes_home: typeof doc.hermes_home === "string" ? doc.hermes_home : "",
      prior,
      added_env: [...new Set(added)],
      ...("toolset" in doc ? { toolset: doc.toolset } : {}),
    };
  } catch {
    return null;
  }
}

/** The receipt kinds that are part of the channel: a change to any of them needs the running gateway restarted. */
export const CHANNEL_RECEIPT_KINDS: readonly JoinReceiptKind[] = ["token_file", "env_keys", "channel_plugin", "mcp_server", "toolset", "mcp_package"];

/** The .env keys the pinned channel installer writes for these inputs, BURROW_ and legacy SUITE_ alike (its install.sh header). */
export function joinExpectedEnv(inputs: Pick<StampInputs, "suiteUrl" | "runtimeId">, opts: Pick<HermesOptions, "allowedUsers" | "hermesHome">): Record<string, string> {
  const out: Record<string, string> = {};
  const both = (suffix: string, value: string) => {
    out[`BURROW_${suffix}`] = value;
    out[`SUITE_${suffix}`] = value;
  };
  both("URL", runtimeWsUrl(inputs.suiteUrl));
  both("RUNTIME_ID", inputs.runtimeId);
  both("RUNTIME_TOKEN_FILE", tokenFilePath(opts.hermesHome));
  if (opts.allowedUsers !== undefined) both("ALLOWED_USERS", opts.allowedUsers);
  else both("ALLOW_ALL_USERS", "true");
  return out;
}

function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** A digest of one path, for telling what changed. Never reads a token file's content (its stat only). */
function pathDigest(path: string, statOnly = false): string {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return "absent";
  }
  if (statOnly) return `${st.ino}:${st.size}:${st.mtimeMs}:${st.mode}`;
  if (st.isDirectory()) {
    const parts: string[] = [];
    for (const name of readdirSync(path).sort()) parts.push(`${name}=${pathDigest(join(path, name))}`);
    return sha(`dir\0${parts.join("\0")}`);
  }
  if (st.isFile()) return sha(`file\0${readFileSync(path, "utf8")}`);
  return `other:${st.mode}`;
}

/**
 * The digest of what one receipt entry covers: a file or tree, the listed
 * config.yaml keys, or the listed .env names (non-secret values only). Never a
 * token's content.
 */
function receiptDigest(entry: JoinReceiptEntry, home: string): string {
  if (entry.kind === "token_file") return pathDigest(entry.path, true);
  if (entry.keys !== undefined && entry.path === join(home, ".env")) {
    const { names, values } = envNonSecretValues(readTextOrNull(entry.path));
    return sha(canonicalJson(entry.keys.map((k) => [names.includes(k), values[k] ?? null])));
  }
  if (entry.keys !== undefined && entry.path === join(home, "config.yaml")) {
    let config: Record<string, unknown> | null = null;
    try {
      config = readHermesConfig(home);
    } catch {
      return "unparseable";
    }
    return sha(canonicalJson(entry.keys.map((k) => lookupKey(config, k) ?? null)));
  }
  return pathDigest(entry.path);
}

/**
 * What the join guard compares: the parsed `model` value plus the comment
 * texts inside the model block (never the bytes: Hermes's round-trip writer
 * normalises spacing on every write, MEASURED at fdec926e and 0d114654:
 * `default:   'x'   #   c` comes back `default: 'x'     #   c`), and the
 * parsed whole-Hermes values.
 */
export function guardReading(home: string): { model: string; whole: string } {
  const text = readTextOrNull(join(home, "config.yaml"));
  let data: Record<string, unknown> | null;
  try {
    const parsed = text === null ? null : (parseYaml(text) as unknown);
    data = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return { model: "unparseable", whole: "unparseable" };
  }
  const model = canonicalJson([lookupKey(data, "model") ?? null, modelBlockComments(text)]);
  const whole = canonicalJson(WHOLE_HERMES_KEYS.map((k) => lookupKey(data, k) ?? null));
  return { model, whole };
}

/**
 * The join guard. Hermes's writer is a round-trip (ruamel at fdec926e,
 * hermes_cli/config.py:2049) and `plugins enable` rewrites the whole file, so
 * skipping OUR model writes proves nothing about the person's settings. The
 * guard snapshots config.yaml before anything is written; after the installer
 * and after every `config set` it compares the model settings (parsed values)
 * and their comments' texts, and the whole-Hermes values. Spacing is not
 * compared: Hermes may normalise it on any write, the person's own included.
 * On a mismatch it writes the snapshot bytes back and fails.
 */
export interface JoinGuard {
  check(): void;
}

export function joinGuard(home: string, fail: (code: string, message: string) => StampFailure, onRestore: () => void = () => {}): JoinGuard {
  const path = join(home, "config.yaml");
  let bytes: Buffer | null = null;
  let mode = 0o600;
  try {
    bytes = readFileSync(path);
    mode = statSync(path).mode & 0o777;
  } catch {
    bytes = null;
  }
  const before = guardReading(home);
  const restore = (): void => {
    if (bytes === null) rmSync(path, { force: true });
    else {
      writeFileSync(path, bytes);
      chmodSync(path, mode);
    }
    onRestore();
  };
  return {
    check() {
      const now = guardReading(home);
      if (now.model !== before.model) {
        restore();
        throw fail("model_block_changed", `something changed the model settings in ${path} while Burrow was being added; config.yaml was put back as it was, and nothing about your model changed`);
      }
      if (now.whole !== before.whole) {
        restore();
        throw fail(
          "whole_hermes_setting_changed",
          `something changed ${WHOLE_HERMES_KEYS.join(" or ")} in ${path} while Burrow was being added; config.yaml was put back as it was`,
        );
      }
    },
  };
}

/* ------------------------------------------------------------------------- */
/* The writer                                                                 */
/* ------------------------------------------------------------------------- */

interface WriterState {
  opts: HermesOptions | null;
  bin: string | null;
  installedNow: boolean;
  python: string | null;
  /** Hermes's own PYTHONPATH (`pm.environments`), when it answered; the platform rename imports Hermes through it. */
  pythonPath: string | null;
  /** The Hermes install directory `--version` names, for a Hermes that gave no PYTHONPATH. */
  installDir: string | null;
  modelKey?: string;
  before: Record<ChannelPart, string | null> | null;
  /** Whether this root carried a stamp record before this run: an absent part is then a repair. */
  stampedBefore: boolean;
  channelActions: Map<ChannelPart, StampAction>;
  /** The earlier names this start moves (legacy_names.ts "Hermes", 0.12.0 and 0.20.0), and their actions. */
  renames: HermesRename[];
  renameActions: StampAction[];
  warnings: string[];
  /** Each warning's stable code, by its message: the detach document reports `{code, message}`. */
  warningCodes: Map<string, string>;
  secrets: string[];
  /** `--join`: the planned receipt (no `restart`; the runner adds it), and each entry's digest before apply. */
  receipt: JoinReceiptEntry[];
  receiptBefore: string[] | null;
  /** `--join`: the .env names a join would change, and those of them whose existing value it replaces. */
  joinEnvChanges: string[];
  joinEnvReplaced: string[];
  /** `--join`: core's answer for the runtime's owner, asked once per run (null until asked). */
  owner: RuntimeOwner | null;
}

function childEnvFor(deps: HermesDeps, home: string): Record<string, string> {
  return harnessChildEnv(deps.env, { HERMES_HOME: home });
}

function gitEnv(deps: HermesDeps): Record<string, string> {
  // SSH_AUTH_SOCK is not on the allowlist, and a private repo over ssh needs it.
  const env = harnessChildEnv(deps.env, {
    SSH_AUTH_SOCK: deps.env.SSH_AUTH_SOCK,
    GIT_SSH_COMMAND: deps.env.GIT_SSH_COMMAND,
  });
  return noGitPrompt(env) as Record<string, string>;
}

function lastLine(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  return lines[lines.length - 1] ?? "";
}

function isExecutable(path: string): boolean {
  try {
    return statSync(path).isFile() && (statSync(path).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function resolveHermesBin(opts: HermesOptions, deps: Pick<HermesDeps, "which">): string | null {
  if (opts.hermes !== undefined) {
    if (isAbsolute(opts.hermes) || opts.hermes.includes("/")) {
      const p = resolve(opts.hermes);
      if (!isExecutable(p)) throw refused("hermes_not_found", `--hermes ${p} is not an executable file`);
      return p;
    }
    const found = deps.which(opts.hermes);
    if (found === null) throw refused("hermes_not_found", `--hermes ${opts.hermes} is not on PATH`);
    return found;
  }
  const managed = join(opts.hermesHome, MANAGED_HERMES_BIN);
  if (isExecutable(managed)) return managed;
  return deps.which("hermes");
}

/**
 * The interpreter Hermes's MCP client runs in, when Hermes itself cannot be
 * asked (see `pythonFromActivation`, which is tried first): the per-home
 * managed env (`installs/<id>/environments/<id>/venv`, newest first), else a
 * PYTHON launcher's shebang (through `env` when it uses one), else python3 on
 * PATH. A launcher whose shebang is a shell is a wrapper, not an interpreter:
 * at fdec926e every Hermes launcher is `#!/bin/sh`, and running
 * `/bin/sh -c 'import sys'` is how the channel installer failed.
 */
export function findHermesPython(home: string, bin: string, deps: Pick<HermesDeps, "which">): string {
  const installs = join(home, "installs");
  const managed: { path: string; mtime: number }[] = [];
  if (existsSync(installs)) {
    for (const a of readdirSync(installs)) {
      const envs = join(installs, a, "environments");
      if (!existsSync(envs)) continue;
      for (const b of readdirSync(envs)) {
        const py = join(envs, b, "venv", "bin", "python");
        if (existsSync(py)) managed.push({ path: py, mtime: statSync(join(envs, b)).mtimeMs });
      }
    }
  }
  managed.sort((x, y) => y.mtime - x.mtime || (x.path < y.path ? -1 : 1));
  if (managed[0] !== undefined) return managed[0].path;
  try {
    const first = readFileSync(bin, "utf8").split("\n")[0] ?? "";
    if (first.startsWith("#!")) {
      const words = first.slice(2).trim().split(/\s+/);
      let interp = words[0] ?? "";
      if (basename(interp) === "env" && words[1] !== undefined) interp = deps.which(words[1]) ?? "";
      if (interp !== "" && /^python/.test(basename(interp)) && isExecutable(interp)) return interp;
    }
  } catch {
    // unreadable launcher: fall through
  }
  return deps.which("python3") ?? "python3";
}

/** A value .env can hold unquoted, the way Hermes's own writer keeps it one line. */
function assertEnvValue(name: string, value: string): void {
  if (value === "" || /[\s#"'\\]/.test(value)) {
    throw refused(
      "env_value_unwritable",
      `${name} is empty or contains whitespace, '#', a quote or a backslash; refusing to write it to .env`,
    );
  }
}

/** `text` without any line setting `key` (the inverse of {@link envFileWithKey}); unchanged when no line names it. */
export function envFileWithoutKey(text: string | null, key: string): string | null {
  if (text === null) return null;
  const re = new RegExp(`^\\s*(export\\s+)?${key}\\s*=`);
  const lines = text.split("\n");
  const kept = lines.filter((line) => !re.test(line));
  return kept.length === lines.length ? text : kept.join("\n");
}

export function envFileWithKey(text: string | null, key: string, value: string): string {
  const re = new RegExp(`^\\s*(export\\s+)?${key}\\s*=`);
  const lines = text === null || text === "" ? [] : text.replace(/\n$/, "").split("\n");
  let found = false;
  const out: string[] = [];
  for (const line of lines) {
    if (re.test(line)) {
      if (!found) out.push(`${key}=${value}`);
      found = true;
    } else out.push(line);
  }
  if (!found) out.push(`${key}=${value}`);
  return `${out.join("\n")}\n`;
}

function envKeyValue(text: string | null, key: string): string | undefined {
  if (text === null) return undefined;
  const re = new RegExp(`^\\s*(export\\s+)?${key}\\s*=(.*)$`);
  for (const line of text.split("\n")) {
    const m = re.exec(line);
    if (m !== null) return (m[2] ?? "").trim();
  }
  return undefined;
}

/** A command line a human can paste. Quotes only what needs quoting. */
export function shellJoin(argv: string[]): string {
  return argv.map((a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

export type HermesWriter = HarnessWriter & {
  state: WriterState;
  /** The shared channel checkout at the pinned ref (clone, fetch, refuse a dirty one). For `--join --remove`. */
  ensureChannelCheckout(): Promise<string>;
  /** `--join`: the planned receipt (a dry run), or what this run changed (`applied`). Never a `restart` entry. */
  joinReceipt(applied: boolean): JoinReceiptEntry[];
};

export function hermesWriter(ctx: { opts: HermesOptions | null }, deps: HermesDeps): HermesWriter {
  const state: WriterState = {
    opts: null,
    bin: null,
    installedNow: false,
    python: null,
    pythonPath: null,
    installDir: null,
    before: null,
    stampedBefore: false,
    channelActions: new Map(),
    renames: [],
    renameActions: [],
    warnings: [],
    warningCodes: new Map(),
    secrets: [],
    receipt: [],
    receiptBefore: null,
    joinEnvChanges: [],
    joinEnvReplaced: [],
    owner: null,
  };
  /** One warning, with the stable code the detach document carries for it. */
  const warn = (code: string, message: string): void => {
    state.warnings.push(message);
    state.warningCodes.set(message, code);
  };
  const opts = (): HermesOptions => {
    if (ctx.opts === null) throw new Error("hermes writer used before its options were parsed");
    return ctx.opts;
  };
  const channelRef = deps.channelRef ?? HERMES_CHANNEL_REF;
  const channelRepo = deps.channelRepo ?? hermesChannelRepo(deps.env);
  const checkout = (): string => channelCheckoutDir(deps.env);
  const fail = (code: string, message: string): StampFailure =>
    new StampFailure(EXIT_FAILED, code, redact(scrubText(message, scrubContext(state.secrets, ctx.opts?.hermesHome)), state.secrets));
  /**
   * A failure that came from a child tool: the message, plus `last_lines`
   * (its last 8 non-empty stderr+stdout lines, ANSI stripped and scrubbed).
   */
  const failChild = (code: string, message: string, r: { stdout: string; stderr: string }): StampFailure => {
    const sc = scrubContext(state.secrets, ctx.opts?.hermesHome);
    return new StampFailure(EXIT_FAILED, code, redact(scrubText(message, sc), state.secrets), [], {
      last_lines: childLastLines(r.stderr, r.stdout, sc).map((l) => redact(l, state.secrets)),
    });
  };

  const spawn = async (argv: string[], extra: { cwd?: string; stdinSecret?: string; env?: Record<string, string> } = {}) =>
    await spawnHarness(argv, {
      cwd: extra.cwd,
      env: extra.env ?? childEnvFor(deps, opts().hermesHome),
      stdinSecret: extra.stdinSecret,
      secrets: state.secrets,
    });

  async function installHermes(): Promise<void> {
    // NO-CLOBBER, before anything is fetched or written: the upstream installer publishes
    // ~/.local/bin/{hermes,hermes-agent,hermes-acp}, and a person's own launcher there is never
    // replaced, moved or renamed to make room (see existingLaunchers).
    const blocking = existingLaunchers(deps.env);
    if (blocking.length > 0) {
      throw new StampFailure(
        EXIT_REFUSED,
        LAUNCHER_EXISTS_CODE,
        `a separate Hermes copy would publish its own launchers, and these already exist: ${blocking.join(", ")}. ` +
          `Nothing was fetched or written. Use your existing Hermes instead (--join), or remove those launchers yourself first.`,
        [],
        { paths: blocking },
      );
    }
    const home = opts().hermesHome;
    const source = deps.hermesInstaller ?? HERMES_INSTALLER_URL;
    const dir = dataEntry("hermes-agent", deps.env);
    const script = join(dir, `install-${HERMES_AGENT_REF.slice(0, 12)}.sh`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(script)) {
      if (/^https:\/\//.test(source)) {
        const res = await fetch(source);
        if (!res.ok) throw fail("hermes_installer_fetch_failed", `could not fetch ${source}: HTTP ${res.status}`);
        writeFileSync(`${script}.tmp`, await res.text(), { mode: 0o700 });
        renameSync(`${script}.tmp`, script);
      } else {
        copyFileSync(source, script);
        chmodSync(script, 0o700);
      }
    }
    mkdirSync(home, { recursive: true, mode: 0o700 });
    deps.stderr(
      `${CLI_NAME}: installing Hermes Agent ${HERMES_AGENT_REF.slice(0, 8)} into ${home} with its upstream installer (--non-interactive)\n` +
        `${CLI_NAME}: note: that installer also writes OUTSIDE ${home}: ${OUTSIDE_HOME_WRITES}\n`,
    );
    const r = await spawn(["bash", script, "--non-interactive", "--commit", HERMES_AGENT_REF, "--hermes-home", home], {
      cwd: home,
    });
    if (r.stderr !== "") deps.stderr(r.stderr.endsWith("\n") ? r.stderr : `${r.stderr}\n`);
    if (r.stdout !== "") deps.stderr(r.stdout.endsWith("\n") ? r.stdout : `${r.stdout}\n`);
    if (r.exitCode !== 0) {
      throw failChild("hermes_install_failed", `the upstream Hermes installer exited ${r.exitCode}: ${lastLine(r.stderr || r.stdout)}`, r);
    }
    state.installedNow = true;
    warn("installer_wrote_outside_home", `the upstream Hermes installer wrote outside HERMES_HOME: ${OUTSIDE_HOME_WRITES}`);
  }

  async function gitHead(): Promise<string | null> {
    if (!existsSync(join(checkout(), ".git"))) return null;
    const r = await spawn(["git", "-C", checkout(), "rev-parse", "HEAD"], { env: gitEnv(deps) });
    return r.exitCode === 0 ? r.stdout.trim() : "";
  }

  /**
   * Refuse a shared channel checkout holding an edit to a TRACKED file.
   * `git checkout --detach <ref>` is not a dirty check: it aborts only when a
   * modified file DIFFERS between HEAD and the ref, and otherwise silently
   * carries the edit into the new ref. Untracked files (an installer's or
   * pip's __pycache__, egg-info) are not an edit and do not refuse. The edit
   * is never reset, stashed or discarded: refusing is the whole behaviour.
   */
  async function refuseDirtyCheckout(): Promise<void> {
    const dir = checkout();
    if (!existsSync(join(dir, ".git"))) return;
    const r = await spawn(["git", "-C", dir, "status", "--porcelain", "--untracked-files=no"], { env: gitEnv(deps) });
    if (r.exitCode !== 0) {
      throw refused(
        "plugin_checkout_unreadable",
        `could not tell whether the channel checkout ${dir} holds local edits (git status exited ${r.exitCode}: ${lastLine(r.stderr || r.stdout)}); nothing was written`,
      );
    }
    const modified = r.stdout
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => l.slice(3));
    if (modified.length === 0) return;
    throw refused(
      "plugin_checkout_dirty",
      [
        `the shared channel checkout ${dir} has local edits to tracked files, which \`git checkout\` would carry into the pinned ref:`,
        ...modified.map((p) => `  ${p}`),
        `Nothing was written. Inspect them with: git -C ${dir} diff`,
        `then commit, move or discard them yourself (this command never does), and run it again.`,
      ].join("\n"),
    );
  }

  async function ensureCheckout(): Promise<void> {
    const dir = checkout();
    const env = gitEnv(deps);
    // plan() refused a dirty checkout already; plan and apply are separate steps, so ask again.
    await refuseDirtyCheckout();
    if (!existsSync(join(dir, ".git"))) {
      mkdirSync(dirname(dir), { recursive: true });
      const r = await spawn(["git", "clone", "--quiet", channelRepo, dir], { env });
      if (r.exitCode !== 0) throw failChild("plugin_clone_failed", `git clone ${channelRepo} failed: ${lastLine(r.stderr || r.stdout)}`, r);
    }
    const has = await spawn(["git", "-C", dir, "cat-file", "-e", `${channelRef}^{commit}`], { env });
    if (has.exitCode !== 0) {
      const f = await spawn(["git", "-C", dir, "fetch", "--quiet", "origin"], { env });
      if (f.exitCode !== 0) {
        const detail = f.stderr || f.stdout;
        throw failChild(
          "plugin_fetch_failed",
          [`the plugin checkout at ${dir} could not fetch ${channelRef}:`, detail.trim(), ...pullRemedyLines(classifyPullFailure(detail), dir, HERMES_CHANNEL_REPO_NAME, deps.env)].join("\n"),
          f,
        );
      }
    }
    const co = await spawn(["git", "-C", dir, "checkout", "--quiet", "--detach", channelRef], { env });
    if (co.exitCode !== 0) throw failChild("plugin_checkout_failed", `git checkout ${channelRef} in ${dir} failed: ${lastLine(co.stderr)}`, co);
  }

  async function runInstaller(inputs: StampInputs): Promise<void> {
    const o = opts();
    const bin = state.bin as string;
    const argv = [
      "bash",
      join(checkout(), "install.sh"),
      "--url",
      runtimeWsUrl(inputs.suiteUrl),
      "--runtime-id",
      inputs.runtimeId,
      "--hermes-home",
      o.hermesHome,
      "--hermes",
      bin,
      // The interpreter this verb already resolved (and installs the mcp SDK
      // into). The launcher is a #!/bin/sh wrapper at fdec926e, so the
      // installer must not have to guess it from a shebang.
      "--python",
      state.python as string,
      ...(o.allowedUsers !== undefined ? ["--allowed-users", o.allowedUsers] : ["--allow-all-users"]),
      ...(inputs.tokenRef.kind === "file" ? ["--token-file", inputs.tokenRef.path] : []),
    ];
    const r = await spawn(argv, {
      cwd: checkout(),
      stdinSecret: inputs.tokenRef.kind === "keychain" ? inputs.tokenValue : undefined,
    });
    // The installer ends by suggesting `hermes gateway restart`. This verb
    // never runs that (it installs a systemd unit); say what happens instead.
    for (const line of redact(r.stderr, state.secrets).split("\n")) {
      if (line.trim() === "") continue;
      if (/gateway restart/.test(line)) {
        deps.stderr(
          o.join
            ? `${CLI_NAME}: (your own Hermes gateway loads the Burrow channel when it next starts; ${CLI_NAME} never starts or restarts it here)\n`
            : `${CLI_NAME}: (the gateway is started by \`${CLI_NAME} hermes\` with \`hermes gateway run\`; never \`gateway restart\`)\n`,
        );
        continue;
      }
      deps.stderr(`${line}\n`);
    }
    if (r.exitCode !== 0) {
      throw failChild("channel_install_failed", `the burrow-channel-hermes installer exited ${r.exitCode}: ${lastLine(r.stderr)}`, r);
    }
    if (lastLine(r.stdout) !== INSTALLER_RESULT_LINE) {
      throw failChild("channel_install_unparseable", `the burrow-channel-hermes installer did not end with "${INSTALLER_RESULT_LINE}": ${lastLine(r.stdout)}`, r);
    }
  }

  /**
   * Ask Hermes which interpreter its dependencies live in. The only answer
   * that is Hermes's own: the launcher is a shell wrapper, and the
   * environment it selects is a generation PM chooses (installs/<key>/facts.json),
   * which a directory scan can only approximate. Null when this Hermes does
   * not answer (an older or non-PM install): the caller falls back.
   * The output is Hermes's environment as JSON; only PYTHONPATH is read and
   * nothing of it is logged.
   */
  async function askHermesPython(bin: string): Promise<string | null> {
    const r = await spawn([bin, "--run-module", "pm.environments"]);
    if (r.exitCode !== 0) return null;
    const py = pythonFromActivation(r.stdout);
    if (py === null || !isExecutable(py)) return null;
    state.pythonPath = pythonPathFromActivation(r.stdout);
    return py;
  }

  /**
   * Move the home's session state from the old platform key (legacy_names.ts
   * "0.20.0"): the plugin's own module, from the pinned checkout, with
   * Hermes's interpreter and Hermes's modules importable. It refuses, having
   * changed nothing, while a gateway runs for the home or when a moved key
   * already exists; it is one state.db transaction, so a failure here leaves
   * the sessions as they were and the caller's restore puts the rest back.
   */
  async function migrateSessionRoutes(home: string): Promise<void> {
    const paths = [checkout(), ...(state.pythonPath !== null ? [state.pythonPath] : state.installDir !== null ? [state.installDir] : [])];
    const env = { ...childEnvFor(deps, home), PYTHONPATH: paths.join(":") };
    const r = await spawn([state.python as string, "-m", PLATFORM_RENAME_MODULE, "--hermes-home", home], { cwd: checkout(), env });
    const outcome = parsePlatformRename(r.exitCode, r.stdout);
    if (outcome.kind === "refused") {
      throw refused("platform_rename_refused", `could not move ${home}'s sessions to the ${PLATFORM_NAME} platform key: ${outcome.message}`);
    }
    if (outcome.kind === "failed") {
      throw fail(
        "platform_rename_failed",
        `${PLATFORM_RENAME_MODULE} exited ${r.exitCode}: ${outcome.message || lastLine(r.stderr || r.stdout)}`,
      );
    }
    const moved = Object.entries(outcome.moved);
    deps.stderr(
      moved.length === 0
        ? `${CLI_NAME}: ${home} holds no session state under the old platform key; nothing to move\n`
        : `${CLI_NAME}: moved ${home}'s sessions to the ${PLATFORM_NAME} platform key: ${moved.map(([k, n]) => `${k} ${n}`).join(", ")}\n`,
    );
  }

  async function importsMcp(py: string): Promise<boolean> {
    const r = await spawn([py, "-c", "import mcp"]);
    return r.exitCode === 0;
  }

  async function installMcp(py: string): Promise<void> {
    let r = await spawn([py, "-m", "pip", "install", "--quiet", MCP_SDK_PIN]);
    let how = `${py} -m pip`;
    // A uv-made venv has no pip (measured: the fdec926e managed env says
    // "No module named pip"); uv installs into it by interpreter path.
    if (r.exitCode !== 0 && /No module named pip/.test(r.stderr)) {
      const uv = deps.which("uv");
      if (uv !== null) {
        r = await spawn([uv, "pip", "install", "--quiet", "--python", py, MCP_SDK_PIN]);
        how = `${uv} pip --python ${py}`;
      }
    }
    if (r.exitCode !== 0 || !(await importsMcp(py))) {
      throw failChild(
        "mcp_sdk_install_failed",
        `could not install ${MCP_SDK_PIN} into ${py} (tried ${how}): ${lastLine(r.stderr || r.stdout)}. ` +
          `The venv may lack pip; install uv, or run: uv pip install --python ${py} ${MCP_SDK_PIN}`,
        r,
      );
    }
  }

  async function renameLegacyNames(home: string, bin: string): Promise<void> {
    let changes;
    try {
      changes = await renameHermesHome(home, {
        run: async (args) => await spawn([bin, ...args]),
        readConfig: () => readHermesConfig(home),
      });
    } catch (e) {
      if (e instanceof LegacyNameConflict) throw refused(LEGACY_CONFLICT_CODE, e.message);
      throw fail("legacy_rename_failed", `could not rename ${home}'s earlier names: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const c of changes) deps.stderr(`${CLI_NAME}: renamed ${c.file}: ${c.what}\n`);
    for (const a of state.renameActions) a.applied = true;
  }

  let appliedActions: StampAction[] | null = null;
  const writer: HermesWriter = {
    state,
    joinReceipt(applied) {
      return applied ? appliedReceipt(appliedActions) : [...state.receipt];
    },
    async ensureChannelCheckout() {
      await ensureCheckout();
      return checkout();
    },
    harness: "hermes",
    writerVersion: WRITER_VERSION,
    measuredHarnessVersions: MEASURED_HERMES_VERSIONS,
    pluginRef: channelRef,

    async detectVersion() {
      const o = opts();
      let bin = resolveHermesBin(o, deps);
      if (bin === null && o.installHermes) {
        await installHermes();
        bin = resolveHermesBin(o, deps);
        if (bin === null) {
          throw fail("hermes_install_failed", `the upstream installer finished but no hermes was found at ${join(o.hermesHome, MANAGED_HERMES_BIN)}`);
        }
      }
      if (bin === null) return null;
      state.bin = bin;
      const r = await spawn([bin, "--version"]);
      if (r.exitCode !== 0) throw failChild("harness_broken", `${bin} --version exited ${r.exitCode}: ${lastLine(r.stderr || r.stdout)}`, r);
      // The install's own commit, from git, when it is a git checkout; the
      // --version line's local token otherwise (never its `upstream` token).
      const dir = parseHermesInstallDir(r.stdout);
      state.installDir = dir;
      if (dir !== null && existsSync(join(dir, ".git"))) {
        const head = await spawn(["git", "-C", dir, "rev-parse", "HEAD"], { env: gitEnv(deps) });
        const sha = head.stdout.trim();
        if (head.exitCode === 0 && /^[0-9a-f]{40}$/.test(sha)) return sha.slice(0, 8);
      }
      return parseHermesVersion(r.stdout);
    },

    performed() {
      if (!state.installedNow) return [];
      const home = opts().hermesHome;
      return [
        { kind: "harness_install", target: `${join(home, "hermes-agent")}@${HERMES_AGENT_REF.slice(0, 8)}`, outcome: "written", applied: true },
        { kind: "upstream_outside_hermes_home", target: OUTSIDE_HOME_WRITES, outcome: "written", applied: true },
      ];
    },

    needsTokenValue(ref: TokenRef) {
      // A file ref goes to the installer as --token-file; only a keychain
      // item has to be read here, to be piped to the installer's stdin.
      return ref.kind === "keychain";
    },

    async plan(inputs) {
      const o = opts();
      if (inputs.tokenValue !== undefined) state.secrets.push(inputs.tokenValue);
      const actions: StampAction[] = [];
      const home = o.hermesHome;
      const bin = state.bin as string;
      // On a root that was stamped before, a part found absent was deleted:
      // restoring it is a repair, not a first write.
      state.stampedBefore = (await readStampRecord(o.root)) !== null;
      const absent = state.stampedBefore ? "repaired" : "written";

      // The pre-0.12.0 names, every place checked before anything is written
      // (the identity is written after this plan). Old beside new refuses here.
      try {
        state.renames = pendingHermesRenames(home, readHermesConfig(home));
      } catch (e) {
        if (e instanceof LegacyNameConflict) throw refused(LEGACY_CONFLICT_CODE, e.message);
        throw e;
      }
      for (const r of state.renames) {
        const a = planned("legacy_name", `${r.file}: ${r.oldName} -> ${r.newName}`, "repaired");
        state.renameActions.push(a);
        actions.push(a);
      }

      // Read-only: a checkout holding an operator's edit refuses before anything is written.
      await refuseDirtyCheckout();
      const head = await gitHead();
      actions.push(planned("plugin_checkout", `${checkout()}@${channelRef}`, head === null ? "written" : head === channelRef ? "unchanged" : "repaired"));

      state.before = channelFingerprints(home);
      for (const part of CHANNEL_PARTS) {
        const a = planned(part, channelPartTarget(part, home), state.before[part] === null ? absent : "unchanged");
        state.channelActions.set(part, a);
        actions.push(a);
      }

      const py = (await askHermesPython(bin)) ?? findHermesPython(home, bin, deps);
      state.python = py;
      actions.push(planned("mcp_sdk", `${py} ${MCP_SDK_PIN}`, (await importsMcp(py)) ? "unchanged" : absent));

      const config = readHermesConfig(home);
      // JOIN: the person's model block is theirs. Not one model key is planned.
      for (const [key, value] of o.join ? [] : desiredModelKeys(o)) {
        const current = lookupKey(config, key);
        actions.push(
          planned("config_set", key, current === undefined || current === null ? absent : sameConfigValue(current, value) ? "unchanged" : "repaired"),
        );
      }
      // A toolset list that moves from the old platform key (renameHermesHome runs before
      // the step that writes this key) is the value this key will hold.
      const movingToolsets = state.renames.find((r) => r.place === "platform_toolsets");
      const toolsets = lookupKey(config, movingToolsets !== undefined ? movingToolsets.oldName : TOOLSET_KEY);
      actions.push(planned("config_set", TOOLSET_KEY, toolsetOutcome(toolsets, o.fullToolset, absent)));
      if (isOperatorToolset(toolsets)) {
        warn(
          "operator_value_kept",
          `${TOOLSET_KEY} holds an operator-set value; left unchanged (the stamp's own default is ${JSON.stringify(HEADLESS_TOOLSET)}, and it never overwrites another value)`,
        );
      }

      // JOIN: approvals and hook consent are the person's whole-Hermes choices; never written, not even when unset.
      for (const [key, value] of o.join ? [] : HEADLESS_CONFIG_DEFAULTS) {
        const current = lookupKey(config, key);
        const unset = current === undefined || current === null;
        actions.push(planned("config_set", key, unset ? absent : "unchanged"));
        if (!unset && !sameConfigValue(current, value)) {
          warn("operator_value_kept", key + " holds an operator-set value; left unchanged (the unattended default is " + value + ")");
        }
      }

      if (o.modelApiKeyRef !== undefined) {
        const ref = parseTokenRef(o.modelApiKeyRef, { keychainService: o.keychainService });
        const value = await resolveTokenRef(ref, deps.resolve);
        state.modelKey = value;
        state.secrets.push(value);
        assertEnvValue("the model API key", value);
        const envPath = join(home, ".env");
        const current = envKeyValue(existsSync(envPath) ? readFileSync(envPath, "utf8") : null, MODEL_KEY_ENV);
        actions.push(planned("env_key", `${envPath}:${MODEL_KEY_ENV}`, current === undefined ? absent : current === value ? "unchanged" : "repaired"));
      }
      if (o.join) {
        await askOwner(inputs);
        planJoin(inputs, actions, config);
      }
      return actions;
    },

    async apply(inputs, actions) {
      const o = opts();
      const home = o.hermesHome;
      const bin = state.bin as string;
      mkdirSync(home, { recursive: true, mode: 0o700 });

      // The checkout first (0.12.2): it writes nothing in the home, so a
      // clone, fetch or checkout that fails leaves the home untouched.
      const co = actions.find((a) => a.kind === "plugin_checkout");
      if (co !== undefined && co.outcome !== "unchanged") {
        await ensureCheckout();
        co.applied = true;
      }

      // JOIN: snapshot config.yaml for the guard, and what the receipt covers, before the first write.
      appliedActions = actions;
      const guard = o.join ? joinGuard(home, fail, remeasureAfterRestore) : null;
      const priorBefore = o.join ? joinPriorValues(home) : {};
      if (o.join) state.receiptBefore = state.receipt.map((e) => receiptDigest(e, home));

      if (state.renames.length === 0) {
        await installAndConfigure(inputs, actions, guard);
        if (guard !== null) finishJoin(guard, priorBefore, actions);
        return;
      }

      // Move a pre-0.12.0 home's names BEFORE the installer, which writes only
      // the new ones: left in place, the old generation would run beside the new.
      // TRANSACTIONAL (0.12.2): everything from the rename to the end of this
      // apply runs against a snapshot (hermes_home_snapshot.ts states exactly
      // which paths it covers). A failure anywhere in it restores them, then
      // rethrows the original error; the home is never left half-moved.
      let snapshot: HermesHomeSnapshot;
      try {
        snapshot = snapshotHermesHome(home, {
          files: ["config.yaml", ".env", join("plugins", ".install-metadata.json")],
          trees: [join("plugins", HERMES_PLUGIN_RENAME[0]), join("plugins", PLUGIN_NAME)],
          tokens: [HERMES_TOKEN_RENAME[0], TOKEN_RELPATH],
        });
      } catch (e) {
        throw fail("rename_snapshot_failed", `could not snapshot ${home} before renaming its earlier names, so nothing was renamed: ${e instanceof Error ? e.message : String(e)}`);
      }
      try {
        await renameLegacyNames(home, bin);
        guard?.check();
        await installAndConfigure(inputs, actions, guard);
        // LAST: the session state is not in the snapshot. Moved only once
        // everything above held, so a restore never pairs moved sessions
        // with the old plugin it puts back.
        if (state.renames.some((r) => r.place === "session_routes")) await migrateSessionRoutes(home);
        if (guard !== null) finishJoin(guard, priorBefore, actions);
      } catch (e) {
        const failed = snapshot.restore();
        for (const a of state.renameActions) a.applied = false;
        remeasureAfterRestore();
        const original = e instanceof Error ? e.message : String(e);
        if (failed.length === 0) {
          deps.stderr(`${CLI_NAME}: the start failed after renaming ${home}'s earlier names; they were put back as they were\n`);
          throw e;
        }
        const both =
          `${original}\n` +
          `AND restoring ${home} failed, so these paths are NOT as they were before this start:\n` +
          failed.map((l) => `  ${l}`).join("\n") +
          `\nThe snapshot is kept at ${snapshot.dir}.`;
        if (e instanceof StampFailure) throw new StampFailure(e.exitCode, e.code, redact(both, state.secrets), e.humanSteps, e.extra);
        throw fail("rename_restore_failed", both);
      }
      snapshot.discard();
    },

    async validate() {
      const bin = state.bin as string;
      const cc = await spawn([bin, "config", "check"]);
      const mcpTest = async (): Promise<ValidationCheck> => {
        const mt = await spawn([bin, "mcp", "test", MCP_SERVER_NAME]);
        return parseMcpTest(mt.exitCode, mt.stdout, mt.stderr);
      };
      let mcp = await mcpTest();
      // ONE retry, for a connect timeout only (see isTimeoutClassMcpFailure).
      // The 30 s bound is Hermes's and stays as it is.
      if (isTimeoutClassMcpFailure(mcp)) {
        deps.stderr(`${CLI_NAME}: ${mcp.command} timed out (${redact(mcp.raw ?? "", state.secrets)}); retrying once\n`);
        mcp = await mcpTest();
      }
      const checks = [parseConfigCheck(cc.exitCode, cc.stdout, cc.stderr), mcp];
      for (const c of checks) if (c.raw !== undefined) c.raw = redact(c.raw, state.secrets);
      const verdict: ValidationVerdict = { verdict: "pass", checks };
      return verdict;
    },

    humanSteps(): HumanStep[] {
      // A joined agent has no session to start: it rides the person's own gateway.
      if (opts().join) return [];
      return [{ kind: "start_agent_session", text: shellJoin([CLI_NAME, "hermes", ...opts().sessionArgs]) }];
    },

    warnings() {
      return state.warnings;
    },
  };

  /**
   * `--join`: which .env values the installer will replace, the prior-values
   * file, and the receipt. Reads only: the token file by its path, never its
   * content (a `file:` ref's value never enters this process, so whether the
   * installer rewrites it cannot be predicted and the receipt always lists it).
   */
  function planJoin(inputs: StampInputs, actions: StampAction[], config: Record<string, unknown> | null): void {
    const o = opts();
    const home = o.hermesHome;
    const envPath = join(home, ".env");
    const configPath = join(home, "config.yaml");
    const { names, values: current } = envNonSecretValues(readTextOrNull(envPath));
    const expected = joinExpectedEnv(inputs, o);
    state.joinEnvChanges = Object.keys(expected).filter((k) => current[k] !== expected[k]);
    // The installer also removes a token line an older install left in .env (by name; its value is never read here).
    state.joinEnvChanges.push(...names.filter((n) => /^(?:BURROW|SUITE)_RUNTIME_TOKEN$/.test(n)));
    // The owner's id, unioned into the trusted list (by NAME in every receipt; the value is never listed).
    const trusted = trustedNext(current);
    if (trusted !== null && trusted !== current[TRUSTED_USER_IDS_ENV]) state.joinEnvChanges.push(TRUSTED_USER_IDS_ENV);
    state.joinEnvReplaced = state.joinEnvChanges.filter((k) => JOIN_PRIOR_ENV.test(k) && current[k] !== undefined);
    const toolsetPlanned = actions.some((a) => a.kind === "config_set" && a.target === TOOLSET_KEY && a.outcome !== "unchanged");
    if (state.joinEnvReplaced.length > 0 || toolsetPlanned) {
      const prior = join(o.root, JOIN_PRIOR_FILE);
      actions.push(planned("join_prior_env", prior, existsSync(prior) ? "repaired" : "written"));
    }

    const changes = (kind: ChannelPart | "toolset" | "mcp_sdk"): boolean => {
      if (kind === "toolset") return actions.some((a) => a.kind === "config_set" && a.target === TOOLSET_KEY && a.outcome !== "unchanged");
      if (kind === "mcp_sdk") return actions.some((a) => a.kind === "mcp_sdk" && a.outcome !== "unchanged");
      return state.channelActions.get(kind)?.outcome !== "unchanged";
    };
    const receipt: JoinReceiptEntry[] = [];
    if (changes("channel_plugin")) {
      receipt.push({ kind: "channel_plugin", path: join(home, "plugins", PLUGIN_NAME) });
      receipt.push({ kind: "channel_plugin", path: join(home, "plugins", ".install-metadata.json") });
      const enabled = lookupKey(config, "plugins.enabled");
      if (!(Array.isArray(enabled) && enabled.includes(PLUGIN_NAME))) receipt.push({ kind: "channel_plugin", path: configPath, keys: ["plugins.enabled"] });
    }
    receipt.push({ kind: "token_file", path: tokenFilePath(home), mode: "0600" });
    if (state.joinEnvChanges.length > 0) receipt.push({ kind: "env_keys", path: envPath, keys: [...state.joinEnvChanges] });
    if (changes("mcp_server")) receipt.push({ kind: "mcp_server", path: configPath, keys: [`mcp_servers.${MCP_SERVER_NAME}`] });
    if (changes("toolset")) receipt.push({ kind: "toolset", path: configPath, keys: [TOOLSET_KEY] });
    if (changes("mcp_sdk")) receipt.push({ kind: "mcp_package", path: state.python as string, package: MCP_SDK_PIN });
    if (state.joinEnvReplaced.length > 0) receipt.push({ kind: "replaces_env_key", path: envPath, keys: [...state.joinEnvReplaced] });
    // The installer's record of the home as it was (uninstall.sh restores config.yaml from it), written on the first install.
    if (!existsSync(join(home, ".suite-channel"))) receipt.push({ kind: "install_record", path: join(home, ".suite-channel") });
    // Hermes itself keeps a copy of config.yaml each time a changed file loads (hermes_cli/config_backups.py at fdec926e).
    if (receipt.some((r) => r.path === configPath)) receipt.push({ kind: "hermes_backups", path: join(home, "backups", "config") });
    state.receipt = receipt;
  }

  /**
   * `--join`: ask core, once per run, whose runtime this is. The token is the
   * one the stamp resolved (a keychain value already in memory), or read here
   * from its ref; it goes only into the request's Authorization header and is
   * added to the redaction list first.
   */
  async function askOwner(inputs: StampInputs): Promise<void> {
    if (state.owner !== null) return;
    let token = inputs.tokenValue;
    if (token === undefined) {
      try {
        token = await resolveTokenRef(inputs.tokenRef, deps.resolve);
      } catch {
        state.owner = { ok: false, reason: "token_unavailable" };
        return;
      }
    }
    if (token === "") {
      state.owner = { ok: false, reason: "token_unavailable" };
      return;
    }
    if (!state.secrets.includes(token)) state.secrets.push(token);
    state.owner = await fetchRuntimeOwner(inputs.suiteUrl, token, deps.fetch ?? fetch);
  }

  /** The trusted list a join writes for these current .env values, or null when the owner is unknown (or the list is unwritable). */
  function trustedNext(current: Record<string, string>): string | null {
    const owner = state.owner;
    if (owner === null || !owner.ok) return null;
    const next = trustedUserIdsUnion(current[TRUSTED_USER_IDS_ENV], current[LEGACY_TRUSTED_USER_IDS_ENV], owner.owner);
    if (next === null) state.owner = { ok: false, reason: "env_value_unwritable" };
    return next;
  }

  /**
   * `--join` apply, after the installer and before the guard's last check:
   * union the owner's id into BURROW_TRUSTED_USER_IDS in .env (0600, tmp +
   * rename). Re-read at write time, so the union is over what .env holds now.
   * Returns whether the name existed before this write.
   */
  function writeOwnerTrust(): { wrote: boolean; existed: boolean } {
    const envPath = join(opts().hermesHome, ".env");
    const text = readTextOrNull(envPath);
    const { names, values } = envNonSecretValues(text);
    const next = trustedNext(values);
    const existed = names.includes(TRUSTED_USER_IDS_ENV);
    if (next === null || next === values[TRUSTED_USER_IDS_ENV]) return { wrote: false, existed };
    assertEnvValue(TRUSTED_USER_IDS_ENV, next);
    const tmp = `${envPath}.burrow-${process.pid}`;
    writeFileSync(tmp, envFileWithKey(text, TRUSTED_USER_IDS_ENV, next), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, envPath);
    return { wrote: true, existed };
  }

  /** The prior-value names' current values in a home's .env. */
  function joinPriorValues(home: string): Record<string, string> {
    const { values } = envNonSecretValues(readTextOrNull(join(home, ".env")));
    return Object.fromEntries(Object.entries(values).filter(([k]) => JOIN_PRIOR_ENV.test(k)));
  }

  /**
   * The end of a join's apply: the guard once more, then the .env values the
   * installer replaced (MEASURED, before and after), saved for Remove. The
   * earliest saved value of a name is kept: it is the person's own.
   */
  function finishJoin(guard: JoinGuard, before: Record<string, string>, actions: StampAction[]): void {
    const trust = writeOwnerTrust();
    guard.check();
    const o = opts();
    const after = joinPriorValues(o.hermesHome);
    const existing = readJoinRecord(o.root);
    // A name an earlier join ADDED is not the person's: its value is never saved as a prior one.
    const replaced = Object.keys(before).filter((k) => after[k] !== before[k] && !(existing?.added_env ?? []).includes(k));
    const addedNow = trust.wrote && !trust.existed ? [TRUSTED_USER_IDS_ENV] : [];
    // The toolset value THIS join wrote: Remove unsets the key only while it still holds exactly this.
    const ts = actions.find((x) => x.kind === "config_set" && x.target === TOOLSET_KEY && x.applied && x.outcome !== "unchanged");
    const toolsetWritten = ts === undefined ? undefined : lookupKey(readHermesConfig(o.hermesHome), TOOLSET_KEY);
    const path = join(o.root, JOIN_PRIOR_FILE);
    if (replaced.length === 0 && addedNow.length === 0 && toolsetWritten === undefined) return;
    const prior: Record<string, string> = { ...(existing?.prior ?? {}) };
    for (const k of replaced) if (!(k in prior)) prior[k] = before[k] as string;
    const added = [...new Set([...(existing?.added_env ?? []), ...addedNow])].filter((k) => !(k in prior));
    const toolset = toolsetWritten ?? existing?.toolset;
    const body = `${JSON.stringify({ hermes_home: o.hermesHome, prior, ...(added.length > 0 ? { added_env: added } : {}), ...(toolset === undefined ? {} : { toolset }) }, null, 2)}\n`;
    mkdirSync(o.root, { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, body, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    let a = actions.find((x) => x.kind === "join_prior_env");
    if (a === undefined) {
      // Measured, not planned (the installer replaced a value the plan did not predict).
      a = planned("join_prior_env", path, "written");
      actions.push(a);
    }
    a.applied = true;
    if (replaced.length > 0) deps.stderr(`${CLI_NAME}: saved the earlier values of ${replaced.join(", ")} to ${path} (mode 0600)\n`);
  }

  /** `--join`: the receipt of what this run changed: each planned entry whose digest moved, plus the SDK when it was installed. */
  function appliedReceipt(actions: StampAction[] | null): JoinReceiptEntry[] {
    const home = opts().hermesHome;
    const before = state.receiptBefore;
    if (before === null) return [];
    return state.receipt.filter((entry, i) => {
      if (entry.kind === "mcp_package") return actions?.some((a) => a.kind === "mcp_sdk" && a.applied && a.outcome !== "unchanged") ?? false;
      if (entry.kind === "replaces_env_key") return actions?.some((a) => a.kind === "join_prior_env" && a.applied) ?? false;
      return receiptDigest(entry, home) !== before[i];
    });
  }

  /** After a restore: a channel part back at its planned-from fingerprint was not, in the end, applied. */
  function remeasureAfterRestore(): void {
    const before = state.before;
    if (before === null) return;
    const after = channelFingerprints(opts().hermesHome);
    for (const part of CHANNEL_PARTS) {
      const a = state.channelActions.get(part);
      if (a !== undefined && a.outcome !== "unchanged" && after[part] === before[part]) a.applied = false;
    }
  }

  /** The installer, the SDK and the managed config.yaml keys: everything apply does after the checkout and the rename. */
  async function installAndConfigure(inputs: StampInputs, actions: StampAction[], guard: JoinGuard | null = null): Promise<void> {
    const o = opts();
    const home = o.hermesHome;
    const bin = state.bin as string;
    // Always run: the installer is idempotent, and it IS the repair path
    // for a deleted MCP entry or a changed runtime id. Its parts are
    // MEASURED afterwards, and also when it fails part-way: a part it did
    // change is reported as changed, and a part it never reached as not
    // applied.
    const measureParts = (): void => {
      const after = channelFingerprints(home);
      const before = state.before as Record<ChannelPart, string | null>;
      for (const part of CHANNEL_PARTS) {
        const a = state.channelActions.get(part) as StampAction;
        if (after[part] !== before[part]) {
          a.outcome = before[part] === null && !state.stampedBefore ? "written" : "repaired";
          a.applied = true;
        } else if (a.outcome === "unchanged" || after[part] !== null) {
          a.outcome = "unchanged";
          a.applied = true;
        }
      }
    };
    try {
      await runInstaller(inputs);
    } finally {
      measureParts();
      guard?.check();
    }
    // Installing a plugin with Python dependencies makes Hermes commit a NEW
    // dependency venv (MEASURED on a fresh fdec926e install: the generation
    // named in installs/<key>/facts.json changed during `hermes plugins
    // install`). The MCP command registered a moment ago then names the old
    // one, and the next run would "repair" it. Ask again, and register the
    // one Hermes now selects.
    const selected = await askHermesPython(bin);
    if (selected !== null && selected !== state.python) {
      deps.stderr(`${CLI_NAME}: Hermes selected a new dependency environment while installing the plugin; registering the MCP bridge with ${selected}\n`);
      state.python = selected;
      // The SDK check moves to the new interpreter; the step below installs it if missing.
      const sdkAction = actions.find((a) => a.kind === "mcp_sdk");
      if (sdkAction !== undefined) {
        const has = await importsMcp(selected);
        sdkAction.target = `${selected} ${MCP_SDK_PIN}`;
        if (has) sdkAction.outcome = "unchanged";
        else if (sdkAction.outcome === "unchanged") sdkAction.outcome = state.stampedBefore ? "repaired" : "written";
        sdkAction.applied = has;
      }
      try {
        await runInstaller(inputs);
      } finally {
        measureParts();
        guard?.check();
      }
    }
    const tokenPath = tokenFilePath(home);
    let mode = -1;
    try {
      mode = lstatSync(tokenPath).mode & 0o777;
    } catch {
      mode = -1;
    }
    if (mode !== 0o600) {
      throw fail("token_file_mode", `the channel installer left ${tokenPath} ${mode < 0 ? "absent" : `mode 0${mode.toString(8)}`}; it must be 0600`);
    }
    deps.stderr(
      `${CLI_NAME}: the runtime token is held in ${tokenPath} (mode 0600), the one sanctioned copy; ` +
        `the Hermes channel plugin reads it from that file and has no keychain resolver yet\n`,
    );
    if (inputs.tokenRef.kind === "keychain") {
      warn(
        "token_materialised_to_file",
        `keychain ref ${inputs.tokenRef.raw} was materialised into ${tokenPath} (0600): burrow-channel-hermes has no keychain resolver (follow-up)`,
      );
    }

    const sdk = actions.find((a) => a.kind === "mcp_sdk");
    if (sdk !== undefined && sdk.outcome !== "unchanged") {
      await installMcp(state.python as string);
      sdk.applied = true;
    }

    // JOIN: no model key is wanted, so none is set or checked.
    const wanted = new Map(o.join ? [] : desiredModelKeys(o));
    for (const a of actions) {
      if (a.kind !== "config_set" || a.outcome === "unchanged" || a.target === TOOLSET_KEY || !wanted.has(a.target)) continue;
      const value = wanted.get(a.target) as string;
      const r = await spawn([bin, "config", "set", a.target, value]);
      guard?.check();
      if (r.exitCode !== 0) throw failChild("config_set_failed", `hermes config set ${a.target} exited ${r.exitCode}: ${lastLine(r.stderr || r.stdout)}`, r);
    }
    const config = readHermesConfig(home);
    for (const [key, value] of wanted) {
      if (!sameConfigValue(lookupKey(config, key), value)) {
        throw fail("config_set_ineffective", `hermes config set ${key} exited 0 but config.yaml does not hold the value`);
      }
      const a = actions.find((x) => x.kind === "config_set" && x.target === key);
      if (a !== undefined) a.applied = true;
    }

    const headlessDefaults = new Map(HEADLESS_CONFIG_DEFAULTS);
    for (const a of actions) {
      const value = headlessDefaults.get(a.target);
      if (a.kind !== "config_set" || value === undefined || a.outcome === "unchanged") continue;
      const r = await spawn([bin, "config", "set", a.target, value]);
      guard?.check();
      if (r.exitCode !== 0) throw failChild("config_set_failed", `hermes config set ${a.target} exited ${r.exitCode}: ${lastLine(r.stderr || r.stdout)}`, r);
      const now = lookupKey(readHermesConfig(home), a.target);
      if (!sameConfigValue(now, value)) throw fail("config_set_ineffective", `hermes config set ${a.target} exited 0 but config.yaml does not hold the value`);
      a.applied = true;
    }

    // The toolset key: set the managed headless list, or (--full-toolset)
    // remove a managed list a previous stamp wrote. `unset` is Hermes's own remover.
    const ts = actions.find((a) => a.kind === "config_set" && a.target === TOOLSET_KEY);
    if (ts !== undefined && ts.outcome !== "unchanged") {
      const argv = o.fullToolset ? [bin, "config", "unset", TOOLSET_KEY] : [bin, "config", "set", TOOLSET_KEY, JSON.stringify(HEADLESS_TOOLSET)];
      const r = await spawn(argv);
      guard?.check();
      if (r.exitCode !== 0) throw failChild("config_set_failed", `hermes config ${argv[2]} ${TOOLSET_KEY} exited ${r.exitCode}: ${lastLine(r.stderr || r.stdout)}`, r);
      const now = lookupKey(readHermesConfig(home), TOOLSET_KEY);
      const held = o.fullToolset ? now === undefined || now === null : isHeadlessToolset(now);
      if (!held) throw fail("config_set_ineffective", `hermes config ${argv[2]} ${TOOLSET_KEY} exited 0 but config.yaml does not reflect it`);
      ts.applied = true;
    }

    const envKey = actions.find((a) => a.kind === "env_key");
    if (envKey !== undefined && state.modelKey !== undefined) {
      if (envKey.outcome !== "unchanged") {
        const envPath = join(home, ".env");
        const next = envFileWithKey(existsSync(envPath) ? readFileSync(envPath, "utf8") : null, MODEL_KEY_ENV, state.modelKey);
        const tmp = `${envPath}.suite-${process.pid}`;
        writeFileSync(tmp, next, { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, envPath);
        envKey.applied = true;
      }
      warn(
        MODEL_KEY_IN_ENV_WARNING,
        `the model API key is stored in ${join(home, ".env")} as ${MODEL_KEY_ENV}; Hermes copies .env into os.environ ` +
          `every turn and children it spawns without a scrub inherit it (upstream defect)`,
      );
    }
  }

  return writer;
}

/* ------------------------------------------------------------------------- */
/* Running                                                                    */
/* ------------------------------------------------------------------------- */

function stampRequest(opts: HermesOptions): StampRequest {
  // JOIN: the person's own Hermes already runs on their model; no model flag is asked for (or accepted).
  if (opts.join) {
    return {
      root: opts.root,
      name: agentNameForRoot(opts.root),
      suiteUrl: opts.suiteUrl,
      runtimeId: opts.runtimeId,
      tokenRef: opts.tokenRef,
      keychainService: opts.keychainService,
      nonSecret: { join: true, hermesHome: opts.hermesHome, allowedUsers: opts.allowedUsers, hermes: opts.hermes },
    };
  }
  if (opts.modelBaseUrl === undefined) throw refused("model_base_url_required", "--model-base-url URL is required");
  if (opts.model === undefined) throw refused("model_required", "--model ID is required");
  return {
    root: opts.root,
    name: agentNameForRoot(opts.root),
    suiteUrl: opts.suiteUrl,
    runtimeId: opts.runtimeId,
    tokenRef: opts.tokenRef,
    keychainService: opts.keychainService,
    nonSecret: {
      hermesHome: opts.hermesHome,
      modelBaseUrl: opts.modelBaseUrl,
      model: opts.model,
      contextLength: opts.contextLength,
      modelApiKeyRef: opts.modelApiKeyRef,
      allowedUsers: opts.allowedUsers,
      hermes: opts.hermes,
      fullToolset: opts.fullToolset,
    },
  };
}

/** `hermes gateway run` plus the operator's arguments. Never start/restart/install. */
export function gatewayArgv(bin: string, rest: string[]): string[] {
  return [bin, "gateway", "run", ...rest];
}

/** The tmux relaunch: this CLI again, gateway only, no session. Carries no secret. */
export function relaunchArgv(self: string[], opts: HermesOptions, bin: string): string[] {
  return [
    ...self,
    "hermes",
    "--root",
    opts.root,
    "--gateway-only",
    "--no-session",
    "--hermes",
    bin,
    "--hermes-home",
    opts.hermesHome,
    "--",
    ...opts.rest,
  ];
}

/**
 * Record the stamped root as an agent folder, so `burrow watch` can serve its
 * host features, then apply this launch's remote-terminal opt-in (on with
 * `--remote-terminal`, off with `--no-remote-terminal`, the machine default
 * with neither). The record holds the identity's token REF,
 * never a value, and no credentials file is written. Never fails the launch.
 */
export function recordHostFolder(opts: HermesOptions, deps: Pick<HermesDeps, "env" | "stderr">, session: string): void {
  const say = (line: string) => deps.stderr(`${line}\n`);
  try {
    const identity = parseConfig(readFileSync(join(opts.root, IDENTITY_FILE), "utf8"));
    if (identity.suiteUrl === "" || identity.runtimeId === "" || identity.tokenRef === undefined) {
      if (opts.remoteTerminal === true) say(`remote terminal: ${join(opts.root, IDENTITY_FILE)} names no Burrow URL, runtime id and token ref; not recorded`);
      return;
    }
    // A joined folder is recorded as joined, with the home it rides: restore never starts it.
    writeAgentRecord(deps.env, opts.root, identity, opts.join ? { joined: { hermesHome: opts.hermesHome } } : {});
  } catch (e) {
    say(`${CLI_NAME} hermes: could not record ${opts.root} for \`${CLI_NAME} watch\`: ${(e as Error).message}`);
    if (opts.remoteTerminal !== true) return;
  }
  if (opts.join) {
    // No session exists for a remote terminal to serve: the agent runs in the person's own gateway.
    if (opts.remoteTerminal === true) say("remote terminal: refused: a joined agent runs in your own Hermes gateway, with no session for it to serve");
    return;
  }
  const note = launchRemoteTerminal(deps.env, opts.root, session, opts.remoteTerminal);
  if (note !== null) say(note);
}

/** The gateway's environment: the allowlist plus HERMES_HOME. No Burrow credential, by construction. */
export function gatewayEnv(deps: Pick<HermesDeps, "env">, opts: HermesOptions): Record<string, string> {
  return harnessChildEnv(deps.env, { HERMES_HOME: opts.hermesHome });
}

/**
 * The names an earlier release wrote that this root still holds: the
 * pre-0.10.2 agent-root files, and the pre-0.12.0 Hermes names in its home.
 * Read-only; an unparseable config.yaml reads as no Hermes names (the stamp
 * then reports it).
 */
export function oldNamesIn(opts: Pick<HermesOptions, "root" | "hermesHome">): string[] {
  let config: Record<string, unknown> | null = null;
  try {
    config = readHermesConfig(opts.hermesHome);
  } catch {
    config = null;
  }
  return [...legacyNamesIn(opts.root), ...hermesLegacyNames(opts.hermesHome, config)];
}

/**
 * Attach to this agent's live session WITHOUT stamping, for a root that still
 * holds names an earlier release wrote ({@link oldNamesIn}): the stamp would
 * rename them under the running agent. Returns null when tmux answered that no
 * session is live: the caller then stamps and starts as usual, and that start
 * renames. Returns RENAME_REFUSED_EXIT, having written nothing, when liveness
 * cannot be determined (tmux not on PATH, or a probe that failed): see
 * tmux.ts sessionLiveness.
 */
async function attachWithoutStamp(
  opts: HermesOptions,
  deps: HermesDeps,
  names: string[],
  report: (d: Partial<HermesDetachDocument>) => void = () => {},
): Promise<number | null> {
  const session = sessionNameForAgent(agentNameForRoot(opts.root));
  const sessionEnv = harnessChildEnv(deps.env, { HERMES_HOME: opts.hermesHome, TMUX: deps.env.TMUX });
  // UNKNOWN IS LIVE (0.12.2). With tmux off PATH, or a probe that failed,
  // this machine cannot see an agent that may be running, so it renames
  // nothing and starts nothing. Not an attach: there is no session to attach to.
  const live = await sessionLiveness(derivedCandidates(session), deps.tmux ?? liveTmuxDeps(sessionEnv), HERMES_AGENT_COMM);
  if (live.state === "unknown") {
    deps.stderr(
      `${CLI_NAME}: ${opts.root} still holds names an earlier ${CLI_NAME} wrote (${names.join(", ")}), and whether its agent is running ` +
        `cannot be told here: ${live.reason}. Refusing to rename them under an agent that may be running; nothing was written and nothing was started.\n` +
        `${CLI_NAME}: if the agent is stopped, start it in this terminal with --no-session (which renames them), or make tmux reachable and run this again.\n`,
    );
    report({ error: { code: "rename_refused", message: `whether ${session} is running cannot be told here (${live.reason}); nothing was renamed or started` } });
    return RENAME_REFUSED_EXIT;
  }
  if (live.state !== "live") return null;
  deps.stderr(
    `${CLI_NAME}: ${opts.root} still holds names an earlier ${CLI_NAME} wrote (${names.join(", ")}) and its agent is running; ` +
      `attaching without stamping. They are renamed when the agent next starts.\n`,
  );
  return await runInSession(session, [], opts.root, sessionEnv, createStore(), deps.session, {
    agentName: HERMES_AGENT_COMM,
    tmux: deps.tmux,
    // The session died between the check and the attach: starting it needs
    // the stamp this run skipped, so stop rather than start unstamped.
    beforeCreate: () => {
      deps.stderr(`${CLI_NAME}: ${session} stopped while attaching; run this again to stamp and start it\n`);
      report({ error: { code: "session_stopped", message: `${session} stopped while it was being reused; start it again` } });
      return EXIT_REFUSED;
    },
    onAttached: (name) => report({ session: name, outcome: "attached", state: "live", created: false }),
  });
}

/**
 * `--gateway-only`: exec the stamped gateway. It renames a pre-0.10.2 root's
 * files (a rename of paths only this CLI reads) but NOT a pre-0.12.0 home's
 * Hermes names: those move only together with the installer run that installs
 * the new plugin (legacy_names.ts "Hermes"), and this path runs no installer.
 * A restore of an unrenamed agent therefore starts it on its old, consistent
 * names; its next `burrow hermes` start renames them.
 */
async function runGateway(opts: HermesOptions, deps: HermesDeps): Promise<number> {
  if (!migrateAgentRootOrSay(opts.root, deps.stderr, CLI_NAME)) return EXIT_REFUSED;
  // A joined agent rides the person's own gateway: Burrow never runs one for it (a stale roster entry included).
  if (readAgentRecordExact(deps.env, opts.root)?.record.mode === "joined") {
    deps.stderr(`${CLI_NAME}: ${opts.root} is added to your own Hermes (--join); its gateway is yours, and ${CLI_NAME} never starts one for it\n`);
    return EXIT_REFUSED;
  }
  const record = await readStampRecord(opts.root);
  if (record === null || record.harness !== "hermes" || record.verdict !== "pass") {
    deps.stderr(`${CLI_NAME}: ${join(opts.root, STAMP_FILE)} records no passing hermes stamp; run ${CLI_NAME} hermes without --gateway-only first\n`);
    return EXIT_REFUSED;
  }
  const bin = resolveHermesBin(opts, deps);
  if (bin === null) {
    deps.stderr(`${CLI_NAME}: hermes is not installed; pass --hermes BIN\n`);
    return EXIT_REFUSED;
  }
  const argv = gatewayArgv(bin, opts.rest);
  assertNoSecretsInArgv(argv, createStore());
  return await deps.session.exec(argv, { cwd: opts.root, env: gatewayEnv(deps, opts) });
}

/**
 * Run the verb. Returns the process exit code.
 *
 * `--stamp-only`: the machine contract, nothing else.
 * `--gateway-only` (the relaunch inside tmux): exec `hermes gateway run`.
 * Otherwise: stamp (human lines on stderr), then start or attach to the
 * `burrow-<name>` session — or, with `--no-session`, run the gateway in the
 * foreground.
 */
function stampParts(args: string[], deps: HermesDeps, planOnly = false) {
  const ctx: { opts: HermesOptions | null } = { opts: null };
  const writer = hermesWriter(ctx, deps);
  const build = (): StampRequest => {
    ctx.opts = parseHermesOptions(args);
    return stampRequest(ctx.opts);
  };
  const stampDeps: StampDeps = { resolve: deps.resolve, stdin: deps.stdin, ...(planOnly ? { planOnly: true } : {}) };
  return { writer, build, stampDeps, ctx };
}

/** One stamp, in process, with the human lines going to `io.stderr`. Writes nothing to stdout. */
export async function stampHermes(args: string[], deps: HermesDeps, io: StampIO) {
  const { writer, build, stampDeps } = stampParts(args, deps);
  const out = await runStamp(writer, build, io, stampDeps);
  return { ...out, writer };
}

/* ------------------------------------------------------------------------- */
/* --detach --json: the desktop app's contract (0.28.0)                       */
/* ------------------------------------------------------------------------- */

/** What a detached start did with the `burrow-<name>` session; `joined` (0.29.0) when it added the agent to the person's own Hermes and ran no session. */
export type DetachOutcome = "created" | "attached" | "restarted" | "joined";

/**
 * `join` in the detach document (0.29.0, `outcome: joined`): the home, its
 * gateway as read after the join, whether that gateway must restart to load
 * the channel, and the receipt of what this run changed.
 */
export interface JoinDocumentPart {
  hermes_home: string;
  gateway: GatewayInfo;
  /** True when the gateway is running and any channel part changed: it loads the channel only at start. */
  restart_needed: boolean;
  receipt: JoinReceiptEntry[];
  /**
   * (task 01a27a49, additive) Whether the runtime's owner, as core names it,
   * is in BURROW_TRUSTED_USER_IDS after this join, so their messages arrive
   * as owner instructions. False is not a failure: the join still succeeded.
   */
  owner_trusted: boolean;
  /** Why not, when `owner_trusted` is false; null when it is true. */
  owner_trust_reason: OwnerTrustReason | null;
}

/** One stamp warning, with a stable code the app can key its copy on. */
export interface DetachWarning {
  code: string;
  message: string;
}

/**
 * The `burrow hermes --detach --json` document. Additive-only, like every
 * machine contract here; `contract_version` is 1. It extends
 * {@link DetachBase} (`session`, `state`, `created`, `human_steps`, `error`,
 * with claude's and codex's meanings); `outcome`, `stamp`, `warnings` and
 * `restarted` are Hermes's additive extras.
 *
 * - `outcome`: `created` (no live session, one was started), `attached` (a
 *   live session was left running), `restarted` (a live session was killed
 *   and started again because the runtime token it read changed; `restarted`
 *   then says why). Null when the run stopped before the session step.
 * - `stamp`: the stamp's validation verdict and whether it changed the disk.
 *   Null when the stamp never ran (a refused flag, no tmux, or a reuse of a
 *   live session whose root still holds earlier names).
 * - `warnings`: each `{code, message}`; `model_key_in_env` is the one the app
 *   must disclose. Unknown codes are to be shown by message.
 * - `error`: every stamp refusal and failure code, as `--stamp-only` reports
 *   it, except `harness_absent`, which is `hermes_not_found` here (the code a
 *   bad `--hermes` already used). Plus `tmux_missing`, `rename_refused`,
 *   `session_stopped` and `session_create_failed`.
 * - `human_steps`: never a terminal command. The app shows its own remedy for
 *   each error code, so a step here carries `kind` and `text` (and `url` when
 *   there is one) and NEVER `command`; a successful start carries none.
 */
export interface HermesDetachDocument extends DetachBase {
  contract_version: 1;
  session: string | null;
  /** The session's three-way state once the launch settled (as claude and codex); `none` when no session was reached. */
  state: SessionState;
  /** Whether THIS run created the session: true for `created` and `restarted`. */
  created: boolean;
  outcome: DetachOutcome | null;
  stamp: { verdict: Verdict; changed: boolean } | null;
  warnings: DetachWarning[];
  /** `last_lines` and `paths` (0.29.0, additive) as the stamp reports them (StampError). */
  error: StampError | null;
  human_steps: HumanStep[];
  /** Present only when a live session was restarted, and why. */
  restarted?: "token_changed";
  /** Present only for `--join` (0.29.0). */
  join?: JoinDocumentPart;
}

/**
 * `burrow hermes --join --dry-run --json` (0.29.0): what a join WOULD change,
 * with nothing written. `receipt` lists paths and names only; `wont_change`
 * names what a join never touches. contract_version 1, additive-only.
 */
export interface JoinDryRunDocument {
  contract_version: 1;
  ok: boolean;
  hermes_home: string | null;
  gateway: GatewayInfo | null;
  restart_needed: boolean;
  receipt: JoinReceiptEntry[];
  wont_change: string[];
  /** (task 01a27a49, additive) Whether the join WOULD trust the runtime's owner; see {@link JoinDocumentPart}. */
  owner_trusted: boolean;
  owner_trust_reason: OwnerTrustReason | null;
  warnings: DetachWarning[];
  /** `last_lines` and `paths` (0.29.0, additive) as the stamp reports them (StampError). */
  error: StampError | null;
}

/** Whether a receipt changes the channel itself (a running gateway must restart to load it). */
export function receiptChangesChannel(receipt: readonly JoinReceiptEntry[]): boolean {
  return receipt.some((r) => CHANNEL_RECEIPT_KINDS.includes(r.kind));
}

/** `owner_trusted` / `owner_trust_reason` from what the writer learned (a run that never asked is `unreachable`). */
export function ownerTrust(owner: RuntimeOwner | null): { owner_trusted: boolean; owner_trust_reason: OwnerTrustReason | null } {
  if (owner === null) return { owner_trusted: false, owner_trust_reason: "unreachable" };
  return owner.ok ? { owner_trusted: true, owner_trust_reason: null } : { owner_trusted: false, owner_trust_reason: owner.reason };
}

/** The one stderr line for an owner left untrusted, naming the reason. Never a value. */
export function ownerUntrustedLine(reason: OwnerTrustReason): string {
  return (
    `${CLI_NAME}: the runtime's owner was not added to ${TRUSTED_USER_IDS_ENV} (${reason}); ` +
    `their messages arrive as untrusted text until a later join can read the owner\n`
  );
}

/** The human step a joined agent leaves when the person's gateway must restart. Never a command. */
export function restartStep(home: string): HumanStep {
  return { kind: "restart_gateway", text: `Restart your Hermes gateway (${home}) so it loads the Burrow channel` };
}

/** `--join --dry-run`: plan only, write nothing, print the receipt. */
async function runJoinDryRun(args: string[], deps: HermesDeps): Promise<number> {
  const json = hasFlag(args, "--json");
  const doc: JoinDryRunDocument = {
    contract_version: 1,
    ok: false,
    hermes_home: null,
    gateway: null,
    restart_needed: false,
    receipt: [],
    wont_change: [...JOIN_WONT_CHANGE],
    owner_trusted: false,
    owner_trust_reason: null,
    warnings: [],
    error: null,
  };
  const { writer, build, stampDeps, ctx } = stampParts(args, deps, true);
  const { result, exitCode } = await runStamp(writer, build, { stdout: () => {}, stderr: deps.stderr }, stampDeps);
  doc.warnings = result.warnings.map((message) => ({ code: warningCode(message, writer.state.warningCodes), message }));
  if (result.error !== null) {
    doc.error = { code: DETACH_ERROR_CODES[result.error.code] ?? result.error.code, message: result.error.message };
  } else if (ctx.opts !== null) {
    const home = ctx.opts.hermesHome;
    doc.ok = true;
    doc.hermes_home = home;
    doc.gateway = await probeGateway(home, deps.gatewayProbe ?? liveGatewayProbeDeps(deps.env));
    doc.receipt = writer.joinReceipt(false);
    Object.assign(doc, ownerTrust(writer.state.owner));
    if (doc.owner_trust_reason !== null) deps.stderr(ownerUntrustedLine(doc.owner_trust_reason));
    doc.restart_needed = doc.gateway.state === "running" && receiptChangesChannel(doc.receipt);
    if (doc.gateway.state === "running") doc.receipt.push({ kind: "restart", path: home });
  }
  if (json) {
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    if (deps.stdout !== undefined) deps.stdout(text);
    else process.stdout.write(text);
  } else if (doc.error === null) {
    deps.stderr(`${CLI_NAME}: adding Burrow to ${doc.hermes_home} would change:\n`);
    for (const r of doc.receipt) deps.stderr(`  ${r.kind} ${r.path}${r.keys !== undefined ? ` (${r.keys.join(", ")})` : ""}\n`);
    deps.stderr(`${CLI_NAME}: and would not change: ${doc.wont_change.join(", ")}\n`);
  }
  return doc.error === null ? 0 : exitCode;
}

/** Error codes the detach document renames from the stamp's, and to what. */
export const DETACH_ERROR_CODES: Readonly<Record<string, string>> = { harness_absent: "hermes_not_found" };

/** `--detach` with no tmux: there is no session to leave behind (claude.ts's code). */
export const DETACH_NO_TMUX_EXIT = 1;

export function emptyDetachDocument(): HermesDetachDocument {
  return { contract_version: 1, session: null, state: "none", created: false, outcome: null, stamp: null, warnings: [], error: null, human_steps: [] };
}

/** Human steps for the app: the same steps, with no command a person would type in a terminal. */
export function appHumanSteps(steps: readonly HumanStep[]): HumanStep[] {
  return steps.map(({ command: _command, ...rest }) => rest);
}

/** The stable code of one stamp warning. */
export function warningCode(message: string, codes: ReadonlyMap<string, string>): string {
  const known = codes.get(message);
  if (known !== undefined) return known;
  if (message.startsWith("config shape unverified")) return "harness_version_unverified";
  return "warning";
}

/**
 * Whether this stamp rewrote the sanctioned token file: MEASURED by the
 * fingerprint of the file before and after the installer (channelFingerprints),
 * never by reading the token. A live gateway read the old token at start, so a
 * detached start then restarts it.
 */
export function tokenFileChanged(state: Pick<WriterState, "channelActions">): boolean {
  const a = state.channelActions.get("sanctioned_token_file");
  return a !== undefined && a.applied && a.outcome !== "unchanged";
}

export async function runHermes(args: string[], deps: HermesDeps): Promise<number> {
  if (wantsStampOnly(args)) {
    const { writer, build, stampDeps } = stampParts(args, deps);
    return await stampCommand(writer, build, stampDeps);
  }
  if (wantsDryRun(args)) return await runJoinDryRun(args, deps);
  if (hasFlag(args, "--remove") && !wantsStampOnly(args)) return await runJoinRemove(args, deps);
  if (hasFlag(args, "--restart-gateway") && !wantsStampOnly(args)) return await runJoinRestart(args, deps);
  if (!wantsDetach(args)) return await runHermesInner(args, deps, () => {});

  let doc = emptyDetachDocument();
  // DETACHED MEANS NEVER ATTACH. With a TTY, runInSession would exec `tmux
  // attach` after creating the session; told there is no terminal, it
  // creates (or finds) the session and returns. Overridden here, once, for
  // every path below, so no branch can fall through to an attach.
  const detached: HermesDeps = { ...deps, session: { ...deps.session, isTTY: () => false } };
  const code = await runHermesInner(args, detached, (d) => {
    doc = { ...doc, ...d };
  });
  if (doc.error !== null) doc = { ...doc, error: { ...doc.error, code: DETACH_ERROR_CODES[doc.error.code] ?? doc.error.code } };
  doc = { ...doc, human_steps: appHumanSteps(doc.human_steps) };
  if (wantsDetachJson(args)) {
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    if (deps.stdout !== undefined) deps.stdout(text);
    else process.stdout.write(text);
  }
  return code;
}

async function runHermesInner(args: string[], deps: HermesDeps, report: (d: Partial<HermesDetachDocument>) => void): Promise<number> {
  let opts: HermesOptions;
  try {
    opts = parseHermesOptions(args);
  } catch (e) {
    if (e instanceof StampFailure) {
      deps.stderr(`${CLI_NAME}: ${e.message}\n`);
      report({ error: { code: e.code, message: e.message }, human_steps: e.humanSteps });
      return e.exitCode;
    }
    throw e;
  }
  if (opts.gatewayOnly) return await runGateway(opts, deps);

  const session = sessionNameForAgent(agentNameForRoot(opts.root));
  // TMUX is not on the child allowlist, but the nesting decision reads it:
  // without it a run from inside tmux would nest an attach instead of switching.
  const sessionEnv = harnessChildEnv(deps.env, { HERMES_HOME: opts.hermesHome, TMUX: deps.env.TMUX });
  // Detached with no tmux, runInSession would run the gateway in the
  // foreground: refuse before anything is written instead.
  if (opts.detach && !opts.join && (deps.tmux ?? liveTmuxDeps(sessionEnv)).which("tmux") === null) {
    const message = "--detach needs tmux, which is not on PATH";
    deps.stderr(`${CLI_NAME} hermes: ${message}\n`);
    report({ error: { code: "tmux_missing", message } });
    return DETACH_NO_TMUX_EXIT;
  }

  // NEVER RENAME UNDER A RUNNING AGENT (0.10.3, 0.12.0). The stamp below
  // renames a pre-0.10.2 root's `suite` files and a pre-0.12.0 home's Hermes
  // names, so while this agent's session is live and the root still holds
  // any of them, neither runs: this run only attaches, and the rename waits
  // for the next start. A root already renamed is stamped as before.
  // A join runs no session, so there is no live agent to rename under.
  if (!opts.noSession && !opts.join) {
    const names = oldNamesIn(opts);
    if (names.length > 0) {
      const attach = await attachWithoutStamp(opts, deps, names, report);
      if (attach !== null) return attach;
    }
  }

  const { exitCode, writer, result } = await stampHermes(args, deps, { stdout: () => {}, stderr: deps.stderr });
  report({
    stamp: { verdict: result.validation.verdict, changed: result.changed },
    warnings: result.warnings.map((message) => ({ code: warningCode(message, writer.state.warningCodes), message })),
    ...(result.error === null ? {} : { error: result.error, human_steps: result.human_steps }),
  });
  // A name beside its new one is the rename refusal every adapter shares (claude.ts); --stamp-only keeps the contract's 2.
  if (result.error?.code === LEGACY_CONFLICT_CODE) return RENAME_REFUSED_EXIT;
  if (exitCode !== 0) return exitCode;
  if (opts.join) return await finishJoinRun(opts, deps, writer, session, report);
  const bin = writer.state.bin as string;

  if (opts.noSession) {
    if (opts.remoteTerminal === true) deps.stderr("remote terminal: refused: --no-session runs no tmux session for it to serve\n");
    const argv = gatewayArgv(bin, opts.rest);
    assertNoSecretsInArgv(argv, createStore());
    return await deps.session.exec(argv, { cwd: opts.root, env: gatewayEnv(deps, opts) });
  }

  const relaunch = relaunchArgv(deps.self ?? selfArgv(deps.env as NodeJS.ProcessEnv), opts, bin);
  const home = deps.env.HOME ?? "";
  recordHostFolder(opts, deps, session);
  // A launch that attaches to the running session records nothing new, but the
  // roster entry must still say what this launch asked for (restore and watch read it).
  if (deps.restore) recordLaunchTerminal(deps.restore, home, session, opts.remoteTerminal);
  const tmux = deps.tmux ?? liveTmuxDeps(sessionEnv);

  // A CHANGED TOKEN RESTARTS a live session on a detached start (as claude's
  // `restarted: token_changed`): the gateway read the token file once, at
  // start, so reusing it would keep the old token. Measured from the file's
  // fingerprint, never its value.
  let restarting = false;
  if (opts.detach && tokenFileChanged(writer.state)) {
    const found = await resolveLaunchSession(derivedCandidates(session), tmux, HERMES_AGENT_COMM);
    if (found.state === "live") {
      deps.stderr(`${CLI_NAME}: restarting ${found.session}: the runtime token it started with is not the token saved now\n`);
      await tmux.run(["tmux", "kill-session", "-t", found.session]);
      restarting = true;
      report({ restarted: "token_changed" });
    }
  }

  let reached = false;
  let attachedTo: string | null = null;
  const code = await runInSession(session, relaunch, opts.root, sessionEnv, createStore(), deps.session, {
    agentName: HERMES_AGENT_COMM,
    tmux: deps.tmux,
    onCreated: (createArgv) => {
      reached = true;
      report({ session, outcome: restarting ? "restarted" : "created" });
      if (deps.restore) {
        recordLaunch(deps.restore, home, {
          session,
          command: createArgv,
          cwd: opts.root,
          kind: "hermes",
          // Tri-state, as claude: absent for a plain launch (follow the default).
          ...(opts.remoteTerminal === undefined ? {} : { remoteTerminal: opts.remoteTerminal }),
        });
      }
    },
    onAttached: (name) => {
      reached = true;
      attachedTo = name;
      report({ session: name, outcome: "attached" });
    },
    wasRecorded: () => deps.restore !== undefined && loadRoster(deps.restore, home).some((e) => e.session === session),
  });
  if (!reached && code !== 0) report({ session, error: { code: "session_create_failed", message: `tmux could not create ${session}` } });
  if (opts.detach && reached) report({ state: await settledState(attachedTo ?? session, tmux, deps.sleep), created: attachedTo === null });
  return code;
}

/**
 * After a join's stamp: record the folder as joined, read the person's
 * gateway, and report. NO GATEWAY: no session, no relaunch, no `gateway run`,
 * no token-change kill, and no restore-roster entry (restore must never start
 * a joined agent).
 */
async function finishJoinRun(
  opts: HermesOptions,
  deps: HermesDeps,
  writer: HermesWriter,
  session: string,
  report: (d: Partial<HermesDetachDocument>) => void,
): Promise<number> {
  recordHostFolder(opts, deps, session);
  const home = opts.hermesHome;
  const gateway = await probeGateway(home, deps.gatewayProbe ?? liveGatewayProbeDeps(deps.env));
  const receipt = writer.joinReceipt(true);
  const restartNeeded = gateway.state === "running" && receiptChangesChannel(receipt);
  if (restartNeeded) receipt.push({ kind: "restart", path: home });
  const trust = ownerTrust(writer.state.owner);
  if (trust.owner_trust_reason !== null) deps.stderr(ownerUntrustedLine(trust.owner_trust_reason));
  report({
    session: null,
    state: "none",
    created: false,
    outcome: "joined",
    join: { hermes_home: home, gateway, restart_needed: restartNeeded, receipt, ...trust },
    human_steps: restartNeeded ? [restartStep(home)] : [],
  });
  deps.stderr(
    `${CLI_NAME}: added this agent to your Hermes at ${home}; its model and settings are unchanged, and no gateway was started\n` +
      (restartNeeded
        ? `${CLI_NAME}: your Hermes gateway (pid ${gateway.pid}) is running; restart it so it loads the Burrow channel\n`
        : gateway.state === "running"
          ? ""
          : `${CLI_NAME}: the channel goes live when your Hermes gateway next starts\n`),
  );
  return 0;
}

/** How long a detached start waits for the gateway to appear in its new session. */
export const DETACH_SETTLE_MS = 10_000;
const SETTLE_STEP_MS = 250;

/**
 * The session's three-way state once the launch settled, as claude and codex
 * report it: polled until the `hermes` process is in the pane or
 * {@link DETACH_SETTLE_MS} passes (the relaunch execs it a moment after the
 * session exists). Not settling is reported, not failed: the app reads the
 * channel from `status --json` next.
 */
async function settledState(session: string, tmux: TmuxDeps, sleep: ((ms: number) => Promise<void>) | undefined): Promise<SessionState> {
  const wait = sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let state = await detectState(session, tmux, HERMES_AGENT_COMM);
  for (let waited = 0; state !== "live" && waited < DETACH_SETTLE_MS; waited += SETTLE_STEP_MS) {
    await wait(SETTLE_STEP_MS);
    state = await detectState(session, tmux, HERMES_AGENT_COMM);
  }
  return state;
}

export function liveHermesDeps(): HermesDeps {
  return {
    env: process.env,
    which: (bin) => Bun.which(bin, { PATH: process.env.PATH ?? "" }),
    stderr: (t) => void process.stderr.write(t),
    session: liveDeepseekDeps(),
    restore: liveRestoreDeps(),
  };
}
