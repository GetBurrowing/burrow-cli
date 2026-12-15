/**
 * `burrow hermes --join --remove` and `burrow hermes --join --restart-gateway`
 * (0.29.0): the two operations on an agent JOINED to a person's own Hermes
 * (hermes.ts `--join`) besides the join itself.
 *
 * Burrow rides the person's OWN gateway. Nothing here starts, stops,
 * replaces or `--replace`s a gateway, and nothing here signals a process:
 *
 *  - RESTART runs `launchctl kickstart -k gui/<uid>/<label>`, the person's
 *    own service restarted by its own supervisor, and only when stage 1's
 *    three launchd checks hold again at call time (hermes_existing.ts
 *    `launchdCheck`). Anything else is refused `restart_not_safe` with the
 *    reason, having done nothing.
 *  - REMOVE is the exact reversal of a join, and the only one: joined mode has
 *    no Stop, because Burrow did not start the person's gateway and stopping
 *    it would stop every platform it serves. Remove never stops or restarts
 *    the gateway; it reports `restart_needed` instead.
 */
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { canonicalDir, readAgentRecordExact } from "../agent_connections.ts";
import { parseConfig } from "../config.ts";
import { harnessChildEnv, spawnHarness } from "../harness_env.ts";
import {
  envNonSecretValues,
  launchdCheck,
  liveGatewayProbeDeps,
  looksLikeGateway,
  probeGateway,
  readGatewayPid,
  type GatewayInfo,
  type LaunchdReason,
} from "../hermes_existing.ts";
import { canonicalJson, IDENTITY_FILE } from "../stamp.ts";
import { StampFailure, type HumanStep, type StampError } from "../stamp_result.ts";
import { childLastLines, scrubContext, scrubText, type ScrubContext } from "../scrub.ts";
import { CLI_NAME } from "../version.ts";
import {
  JOIN_PRIOR_FILE,
  MCP_SDK_PIN,
  MCP_SERVER_NAME,
  PLUGIN_NAME,
  TOOLSET_KEY,
  TRUSTED_USER_IDS_ENV,
  envFileWithKey,
  envFileWithoutKey,
  findHermesPython,
  hasFlag,
  hermesWriter,
  lookupKey,
  parseHermesOptions,
  pythonFromActivation,
  readHermesConfig,
  readJoinRecord,
  resolveHermesBin,
  tokenFilePath,
  type HermesDeps,
  type HermesOptions,
} from "./hermes.ts";

/** The channel uninstaller's last stdout line on success (burrow-channel-hermes uninstall.sh). */
export const UNINSTALLER_RESULT_LINE = "burrow-channel-hermes: uninstalled";

/**
 * The .env names that are Burrow's: the channel uninstaller's ENV_KEYS (BURROW_ and legacy SUITE_),
 * plus BURROW_TRUSTED_USER_IDS, which a join writes (task 01a27a49) and Remove itself takes back out,
 * because the uninstaller at the pinned ref does not.
 */
export const CHANNEL_ENV_NAMES = /^(?:(?:BURROW|SUITE)_(?:URL|RUNTIME_ID|RUNTIME_TOKEN_FILE|RUNTIME_TOKEN|ALLOW_ALL_USERS|ALLOWED_USERS)|BURROW_TRUSTED_USER_IDS)$/;

/**
 * Whether a channel .env name is Burrow's to remove for this join. The trusted list is the person's
 * own unless this join added it or saved its prior value: one they set themselves is not Burrow's.
 */
function burrowsEnvName(name: string, touched: ReadonlySet<string>): boolean {
  return CHANNEL_ENV_NAMES.test(name) && (name !== TRUSTED_USER_IDS_ENV || touched.has(name));
}

/** How long a restart waits for each of: a new gateway pid, then the channel's join line. */
export const RESTART_WAIT_MS = 60_000;
const RESTART_STEP_MS = 500;

/* ------------------------------------------------------------------------- */
/* Documents                                                                  */
/* ------------------------------------------------------------------------- */

export interface JoinRemoveEntry {
  kind: string;
  path: string;
  keys?: string[];
  package?: string;
}

/** `--join --remove --json`. contract_version 1, additive-only. */
export interface JoinRemoveDocument {
  contract_version: 1;
  ok: boolean;
  hermes_home: string | null;
  /** What Remove took out, by path (and .env/config NAMES). */
  removed: JoinRemoveEntry[];
  /** Saved .env values written back, by NAME. */
  restored_env_keys: string[];
  /**
   * What became of config.yaml (null until Remove got that far):
   * `restored`: byte-equal to the pre-install copy the installer took before
   * the join wrote anything. `kept_your_edits`: it was edited while joined, so
   * the uninstaller kept it as it is and removed only Burrow's keys; Remove
   * still succeeds once none of Burrow's parts remain.
   */
  config: "restored" | "kept_your_edits" | null;
  /** Hermes's own files Remove leaves in place: the mcp package in its Python, and its config backups. */
  left: JoinRemoveEntry[];
  gateway: GatewayInfo | null;
  /** The person's gateway is running and still has the channel loaded: it unloads at its next start. */
  restart_needed: boolean;
  human_steps: HumanStep[];
  /** `last_lines` (0.29.0) is present for a failure from a child tool: scrubbed. */
  error: StampError | null;
}

export type RestartOutcome = "restarted" | "refused" | "timed_out";

/** `--join --restart-gateway --json`. contract_version 1, additive-only. */
export interface JoinRestartDocument {
  contract_version: 1;
  ok: boolean;
  hermes_home: string | null;
  restart: {
    outcome: RestartOutcome;
    new_pid: number | null;
    /** Why it was refused: a launchd check's reason, or `kickstart_unavailable` / `kickstart_failed`. */
    reason?: LaunchdReason | "kickstart_unavailable" | "kickstart_failed";
    /** What a timed-out restart was still waiting for. */
    waiting_for?: "new_pid" | "joined";
  } | null;
  /** `last_lines` (0.29.0): launchctl's output, or gateway.log since the restart, scrubbed. */
  error: StampError | null;
}

function emit(deps: HermesDeps, json: boolean, doc: unknown): void {
  if (!json) return;
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  if (deps.stdout !== undefined) deps.stdout(text);
  else process.stdout.write(text);
}

function parseOr(args: string[], deps: HermesDeps): HermesOptions | StampFailure {
  try {
    return parseHermesOptions(args);
  } catch (e) {
    if (e instanceof StampFailure) {
      deps.stderr(`${CLI_NAME}: ${e.message}\n`);
      return e;
    }
    throw e;
  }
}

function lastLine(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  return lines[lines.length - 1] ?? "";
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------- */
/* RESTART                                                                    */
/* ------------------------------------------------------------------------- */

/** The runtime id the channel joins as: `--runtime-id`, else the root's burrow.json. */
function runtimeIdOf(opts: HermesOptions): string | null {
  if (opts.runtimeId !== undefined) return opts.runtimeId;
  try {
    const id = parseConfig(readFileSync(join(opts.root, IDENTITY_FILE), "utf8")).runtimeId;
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

/** Whether `text` (gateway.log lines) holds the channel adapter's `Burrow: joined runtime:<id>` (any id when null). */
export function hasJoinedLine(text: string, runtimeId: string | null): boolean {
  const id = runtimeId === null ? "\\S+" : runtimeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^\\d{4}-\\d{2}-\\d{2} [\\d:,]+ [A-Z]+ hermes_plugins\\.[A-Za-z0-9_]+\\.hermes_burrow_channel\\.adapter: Burrow: joined runtime:${id}\\s*$`, "m");
  return re.test(text);
}

export async function runJoinRestart(args: string[], deps: HermesDeps): Promise<number> {
  const json = hasFlag(args, "--json");
  const doc: JoinRestartDocument = { contract_version: 1, ok: false, hermes_home: null, restart: null, error: null };
  const parsed = parseOr(args, deps);
  if (parsed instanceof StampFailure) {
    doc.error = { code: parsed.code, message: parsed.message };
    emit(deps, json, doc);
    return parsed.exitCode;
  }
  const opts = parsed;
  const home = opts.hermesHome;
  doc.hermes_home = home;
  const probe = deps.gatewayProbe ?? liveGatewayProbeDeps(deps.env);
  const sc = scrubContext([], home);
  const refuse = (
    reason: NonNullable<NonNullable<JoinRestartDocument["restart"]>["reason"]>,
    message: string,
    code = "restart_not_safe",
    exit = 2,
    lastLines?: string[],
  ): number => {
    doc.restart = { outcome: "refused", new_pid: null, reason };
    doc.error = { code, message: scrubText(message, sc), ...(lastLines !== undefined ? { last_lines: lastLines } : {}) };
    deps.stderr(`${CLI_NAME}: ${message}\n`);
    emit(deps, json, doc);
    return exit;
  };

  // Stage 1's three launchd checks, again, at call time.
  const check = await launchdCheck(home, probe);
  if (check.reason !== "ok") {
    const why: Record<Exclude<LaunchdReason, "ok">, string> = {
      not_running: "the gateway is not running (no live gateway.pid)",
      no_plist: `no LaunchAgent plist ${check.label}.plist`,
      plist_unreadable: `the LaunchAgent plist ${check.label}.plist could not be read`,
      home_mismatch: `the LaunchAgent ${check.label} runs a different HERMES_HOME`,
      pid_mismatch: `launchctl does not report gateway.pid's pid for ${check.label}`,
    };
    return refuse(check.reason, `not restarting your Hermes gateway: ${why[check.reason]}. Nothing was done; restart it yourself to load the Burrow channel`);
  }
  if (probe.launchctlKickstart === undefined) return refuse("kickstart_unavailable", "not restarting your Hermes gateway: launchctl kickstart is not available here");

  const logPath = join(home, "logs", "gateway.log");
  let offset = 0;
  try {
    offset = statSync(logPath).size;
  } catch {
    offset = 0;
  }
  const oldPid = check.pid as number;
  deps.stderr(`${CLI_NAME}: restarting your Hermes gateway through launchd (launchctl kickstart -k ${check.target})\n`);
  const kicked = await probe.launchctlKickstart(check.target);
  if (kicked.exitCode !== 0) {
    return refuse("kickstart_failed", `launchctl kickstart -k ${check.target} exited ${kicked.exitCode}`, "restart_failed", 1, childLastLines(kicked.output ?? "", "", sc));
  }

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let newPid: number | null = null;
  for (let waited = 0; ; waited += RESTART_STEP_MS) {
    const now = readGatewayPid(home);
    if (typeof now === "number" && now !== oldPid) {
      const a = await probe.psArgs(now);
      if (typeof a === "string" && looksLikeGateway(a)) {
        newPid = now;
        break;
      }
    }
    if (waited >= RESTART_WAIT_MS) break;
    await sleep(RESTART_STEP_MS);
  }
  const timedOut = (waiting: "new_pid" | "joined"): number => {
    doc.restart = { outcome: "timed_out", new_pid: newPid, waiting_for: waiting };
    const text = readText(logPath) ?? "";
    doc.error = {
      code: "restart_timed_out",
      message: waiting === "new_pid" ? "launchd was asked to restart the gateway, but no new gateway pid appeared within 60 s" : "the gateway restarted, but the Burrow channel did not report joining within 60 s",
      // What the gateway logged since the restart (scrubbed).
      last_lines: childLastLines(text.length >= offset ? text.slice(offset) : text, "", sc),
    };
    deps.stderr(`${CLI_NAME}: ${doc.error.message}\n`);
    emit(deps, json, doc);
    return 1;
  };
  if (newPid === null) return timedOut("new_pid");

  const runtimeId = runtimeIdOf(opts);
  for (let waited = 0; ; waited += RESTART_STEP_MS) {
    const text = readText(logPath) ?? "";
    // Only what was written after the restart (from the start, if the log rotated).
    const fresh = text.length >= offset ? text.slice(offset) : text;
    if (hasJoinedLine(fresh, runtimeId)) break;
    if (waited >= RESTART_WAIT_MS) return timedOut("joined");
    await sleep(RESTART_STEP_MS);
  }
  doc.ok = true;
  doc.restart = { outcome: "restarted", new_pid: newPid };
  deps.stderr(`${CLI_NAME}: your Hermes gateway restarted (pid ${newPid}) and the Burrow channel joined\n`);
  emit(deps, json, doc);
  return 0;
}

/* ------------------------------------------------------------------------- */
/* REMOVE                                                                     */
/* ------------------------------------------------------------------------- */

function recordKv(text: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (text ?? "").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export async function runJoinRemove(args: string[], deps: HermesDeps): Promise<number> {
  const json = hasFlag(args, "--json");
  const doc: JoinRemoveDocument = {
    contract_version: 1,
    ok: false,
    hermes_home: null,
    removed: [],
    restored_env_keys: [],
    config: null,
    left: [],
    gateway: null,
    restart_needed: false,
    human_steps: [],
    error: null,
  };
  const parsed = parseOr(args, deps);
  if (parsed instanceof StampFailure) {
    doc.error = { code: parsed.code, message: parsed.message };
    emit(deps, json, doc);
    return parsed.exitCode;
  }
  const opts = parsed;
  const home = opts.hermesHome;
  doc.hermes_home = home;
  let sc: ScrubContext = scrubContext([], home);
  const fail = (code: string, message: string, exit = 1, child?: { stdout: string; stderr: string }): number => {
    const clean = scrubText(message, sc);
    doc.error = { code, message: clean, ...(child !== undefined ? { last_lines: childLastLines(child.stderr, child.stdout, sc) } : {}) };
    deps.stderr(`${CLI_NAME}: ${clean}\n`);
    emit(deps, json, doc);
    return exit;
  };
  const env = harnessChildEnv(deps.env, { HERMES_HOME: home });
  const spawn = async (argv: string[], cwd?: string) => await spawnHarness(argv, { env, cwd, secrets: [] });

  try {
    if (!existsSync(home)) return fail("hermes_home_missing", `no Hermes home at ${home}`, 2);
    const bin = resolveHermesBin(opts, deps);
    if (bin === null) return fail("hermes_not_found", "hermes is not installed or not on PATH; pass --hermes BIN", 2);
    const act = await spawn([bin, "--run-module", "pm.environments"]);
    const py = (act.exitCode === 0 ? pythonFromActivation(act.stdout) : null) ?? findHermesPython(home, bin, deps);

    const checkout = await hermesWriter({ opts }, deps).ensureChannelCheckout();
    const uninstaller = join(checkout, "uninstall.sh");
    if (!existsSync(uninstaller)) return fail("uninstaller_missing", `the channel checkout ${checkout} has no uninstall.sh`);

    // What is there before, read before anything is written.
    const recordDir = join(home, ".suite-channel");
    const record = recordKv(readText(join(recordDir, "record")));
    const preCopy = join(recordDir, "config.yaml.pre-install");
    const preBytes = existsSync(preCopy) ? readFileSync(preCopy) : null;
    const joinRec = readJoinRecord(opts.root);
    const configPath = join(home, "config.yaml");
    const envPath = join(home, ".env");
    const tokenPath = tokenFilePath(home);
    const pluginDir = join(home, "plugins", PLUGIN_NAME);
    const configBefore = readHermesConfig(home);
    const added = joinRec?.added_env ?? [];
    const touched = new Set([...added, ...Object.keys(joinRec?.prior ?? {})]);
    const envBefore = envNonSecretValues(readText(envPath)).names.filter((n) => burrowsEnvName(n, touched));
    if (existsSync(tokenPath)) doc.removed.push({ kind: "token_file", path: tokenPath });
    if (existsSync(pluginDir)) doc.removed.push({ kind: "channel_plugin", path: pluginDir });
    if (lookupKey(configBefore, `mcp_servers.${MCP_SERVER_NAME}`) !== undefined) {
      doc.removed.push({ kind: "mcp_server", path: configPath, keys: [`mcp_servers.${MCP_SERVER_NAME}`] });
    }
    if (envBefore.length > 0) doc.removed.push({ kind: "env_keys", path: envPath, keys: envBefore });
    if (existsSync(recordDir)) doc.removed.push({ kind: "install_record", path: recordDir });

    // (a) FIRST the toolset key, and only while it still holds exactly what the join wrote:
    // left in place, uninstall.sh sees a key it did not add and cannot give config.yaml back byte for byte.
    const toolsetNow = lookupKey(configBefore, TOOLSET_KEY);
    if (toolsetNow !== undefined && joinRec?.toolset !== undefined && canonicalJson(toolsetNow) === canonicalJson(joinRec.toolset)) {
      const r = await spawn([bin, "config", "unset", TOOLSET_KEY]);
      if (r.exitCode !== 0) return fail("config_unset_failed", `hermes config unset ${TOOLSET_KEY} exited ${r.exitCode}: ${lastLine(r.stderr || r.stdout)}`, 1, r);
      doc.removed.push({ kind: "toolset", path: configPath, keys: [TOOLSET_KEY] });
    } else if (toolsetNow !== undefined) {
      deps.stderr(`${CLI_NAME}: ${TOOLSET_KEY} holds a value this join did not write; left as it is\n`);
    }

    // (b) The pinned channel checkout's own uninstaller. The scrub context is read first: the
    // uninstaller removes the .env values it must still be able to hide.
    sc = scrubContext([], home);
    const u = await spawn(["bash", uninstaller, "--hermes-home", home, "--hermes", bin, "--python", py], checkout);
    for (const line of u.stderr.split("\n")) {
      if (line.trim() === "" || /gateway restart/.test(line)) continue;
      deps.stderr(`${scrubText(line, sc)}\n`);
    }
    if (u.exitCode !== 0) return fail("channel_uninstall_failed", `the burrow-channel-hermes uninstaller exited ${u.exitCode}: ${lastLine(u.stderr)}`, 1, u);
    if (lastLine(u.stdout) !== UNINSTALLER_RESULT_LINE) {
      return fail("channel_uninstall_unparseable", `the burrow-channel-hermes uninstaller did not end with "${UNINSTALLER_RESULT_LINE}": ${lastLine(u.stdout)}`, 1, u);
    }

    // (c) The .env names the join added, deleted (the uninstaller does not know BURROW_TRUSTED_USER_IDS),
    // and the values it replaced, written back.
    const prior = Object.entries(joinRec?.prior ?? {});
    const before = readText(envPath);
    let text = before;
    for (const k of added) text = envFileWithoutKey(text, k);
    for (const [k, v] of prior) text = envFileWithKey(text, k, v);
    if (text !== before && text !== null) {
      if (text === "" && record.env_existed === "0") rmSync(envPath, { force: true });
      else {
        const tmp = `${envPath}.burrow-${process.pid}`;
        writeFileSync(tmp, text, { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, envPath);
      }
    }
    doc.restored_env_keys = prior.map(([k]) => k);

    // (d) Verify. Untouched, config.yaml must be the pre-install copy, byte for byte (`restored`).
    // An edit made while joined is the person's: the uninstaller kept it (it never overwrites
    // one), and Remove succeeds as long as none of Burrow's parts remain (checked below).
    const problems: string[] = [];
    const edited = /edited after the install/.test(u.stderr);
    let config: JoinRemoveDocument["config"] = null;
    if (record.config_existed === "1" || (record.config_existed === undefined && preBytes !== null)) {
      const now = existsSync(configPath) ? readFileSync(configPath) : null;
      if (preBytes === null) problems.push(`the pre-install copy ${preCopy} is missing, so ${configPath} could not be checked`);
      else if (now !== null && now.equals(preBytes)) config = "restored";
      else if (edited && now !== null) config = "kept_your_edits";
      else problems.push(`${configPath} differs from the pre-install copy`);
    } else if (record.config_existed === "0") {
      if (!existsSync(configPath)) config = "restored";
      else if (edited) config = "kept_your_edits";
      else problems.push(`${configPath} did not exist before the join and is still present`);
    } else {
      problems.push(`no install record under ${recordDir}, so ${configPath} could not be checked against its pre-install copy`);
    }
    if (existsSync(tokenPath)) problems.push(`the token file ${tokenPath} is still present`);
    if (existsSync(pluginDir)) problems.push(`the plugin ${pluginDir} is still present`);
    const configAfter = (() => {
      try {
        return readHermesConfig(home);
      } catch {
        return null;
      }
    })();
    if (lookupKey(configAfter, `mcp_servers.${MCP_SERVER_NAME}`) !== undefined) problems.push(`${configPath} still has mcp_servers.${MCP_SERVER_NAME}`);
    const toolsetAfter = lookupKey(configAfter, TOOLSET_KEY);
    if (toolsetAfter !== undefined && joinRec?.toolset !== undefined && canonicalJson(toolsetAfter) === canonicalJson(joinRec.toolset)) {
      problems.push(`${configPath} still has the ${TOOLSET_KEY} value the join wrote`);
    }
    const restored = new Set(doc.restored_env_keys);
    const leftover = envNonSecretValues(readText(envPath)).names.filter((n) => burrowsEnvName(n, new Set(added)) && !restored.has(n));
    if (leftover.length > 0) problems.push(`${envPath} still names ${leftover.join(", ")}`);
    if (problems.length > 0) {
      return fail("remove_incomplete", `Remove did not fully reverse the join (the joined record is kept, so it can be run again): ${problems.join("; ")}`, 1, u);
    }
    doc.config = config;

    // (e) Forget the join.
    const rec = readAgentRecordExact(deps.env, canonicalDir(opts.root));
    if (rec !== null && rec.record.mode === "joined") {
      rmSync(rec.path, { force: true });
      doc.removed.push({ kind: "joined_record", path: rec.path });
    }
    const joinFile = join(opts.root, JOIN_PRIOR_FILE);
    if (existsSync(joinFile)) {
      rmSync(joinFile, { force: true });
      doc.removed.push({ kind: "join_record", path: joinFile });
    }

    // Hermes's files, left in place.
    const mcp = await spawn([py, "-c", "import mcp"]);
    if (mcp.exitCode === 0) doc.left.push({ kind: "mcp_package", path: py, package: MCP_SDK_PIN });
    const backups = join(home, "backups", "config");
    if (existsSync(backups)) doc.left.push({ kind: "hermes_backups", path: backups });

    doc.gateway = await probeGateway(home, deps.gatewayProbe ?? liveGatewayProbeDeps(deps.env));
    doc.restart_needed = doc.gateway.state === "running";
    if (doc.restart_needed) {
      doc.human_steps.push({ kind: "restart_gateway", text: `Restart your Hermes gateway (${home}) so it unloads the Burrow channel` });
    }
    doc.ok = true;
    deps.stderr(
      `${CLI_NAME}: removed Burrow from your Hermes at ${home}; ` +
        (doc.config === "kept_your_edits"
          ? "config.yaml was edited while Burrow was added, so it was kept with your edits (only Burrow's keys were removed)"
          : "config.yaml is back to its pre-install copy") +
        (doc.restart_needed ? `; your gateway (pid ${doc.gateway.pid}) still has the channel loaded until it restarts` : "") +
        "\n",
    );
    emit(deps, json, doc);
    return 0;
  } catch (e) {
    if (e instanceof StampFailure) {
      doc.error = e.toError(scrubText(e.message, sc));
      deps.stderr(`${CLI_NAME}: ${doc.error.message}\n`);
      emit(deps, json, doc);
      return e.exitCode;
    }
    throw e;
  }
}
