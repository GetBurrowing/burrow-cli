/**
 * `burrow init --burrow-url URL --runtime-id ID --token-ref REF
 *              [--keychain-service SVC] [--dir PATH] [--json] [--no-supervisor]`
 *
 * The NON-INTERACTIVE init: what a machine caller (the Mac app) runs to
 * connect ONE AGENT FOLDER without a terminal. Ported from the 0.8.0 desktop
 * branch (01a0d6b9, 054671a2) onto the per-folder store. The prompt mode
 * (`burrow init` with none of these flags) is unchanged; see init.ts.
 *
 * ONE FOLDER, NEVER THE MACHINE. The connection is saved as `--dir`'s record
 * (default: the working directory) through src/agent_connections.ts, exactly
 * where the prompt mode saves it. The machine-wide `config.json` is never
 * written: since 0.7.1 a connection saved there wires no folder (project page
 * clients/mac-app.md, "rebase hazard"), and `init` in folder B must not be able
 * to change folder A.
 *
 * THE TOKEN IS A REF, NEVER A VALUE. The record carries `tokenRef` and
 * `keychainService`. A token an earlier init saved beside the record is
 * blanked (operator header values are kept), because a stored token wins over
 * the ref wherever a token is looked up. A literal is refused with exit 2 in
 * every spelling — `--token`, `--token=`, `--token-stdin`, a `--token-ref` that
 * is not a ref, and data on stdin — because argv is world-readable through `ps`.
 *
 * NOTHING IS SAVED UNTIL BURROW HAS ACCEPTED THE CREDENTIAL. The ref is
 * resolved IN MEMORY and used for the same authenticated `tools/list` call
 * `burrow doctor` makes. A rejected credential and an unreachable URL both
 * exit 1, with distinct `error.code`s (`credential_rejected`,
 * `suite_unreachable`), and leave every record byte-for-byte as it was.
 *
 * `--json` prints ONE document on stdout and every human line on stderr:
 *
 *   {contract_version: 1, ok, changed,
 *    connection: {suite_url, runtime_id, token_ref, keychain_service, dir},
 *    deps: {bun, tmux}, watchdog, human_steps, error}
 *
 * Exit codes are the stamp contract's (stamp_result.ts): 0 ok, 1 failed,
 * 2 refused, 3 blocked on a human. human_steps kinds: keychain_unlock,
 * keychain_item_missing, install_tmux (install_bun comes from the POSIX
 * launcher, before any TypeScript runs). Each carries the exact command and an
 * official URL. This init runs NO package manager.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  agentConfigPath,
  agentCredentialsPath,
  canonicalDir,
  clearAgentToken,
  readAgentRecordExact,
  readAgentSecrets,
  writeAgentRecord,
} from "../agent_connections.ts";
import {
  CONTRACT_VERSION,
  EXIT_BLOCKED,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_REFUSED,
  StampFailure,
  divertStdout,
  redact,
  refused,
  type HumanStep,
  type StampIO,
} from "../stamp_result.ts";
import {
  installSupervisor,
  installedBinary,
  restoreUnitPlan,
  supervisorPlan,
  writeRestoreUnit,
  type SupervisorIo,
} from "../supervisor.ts";
import {
  keychainHumanStep,
  parseTokenRef,
  probeStdin,
  refuseStdinData,
  resolveTokenRef,
  takeTokenRefFlags,
  validateTokenRef,
  type ResolveDeps,
  type StdinState,
} from "../token_ref.ts";
import { row } from "../ui.ts";
import { CLI_NAME } from "../version.ts";
import { TOOLS_LIST_BODY, classifyProbe, toolCount, type ProbeRequest, type ProbeResult } from "./doctor.ts";
import { channelWsUrl, toolsHttpUrl, whichBin } from "./init.ts";
import { liveSecurityExec } from "./secret.ts";

type Env = Record<string, string | undefined>;

/** How long the credential check may take. The same bound `burrow doctor` puts on its probe. */
export const CREDENTIAL_PROBE_TIMEOUT_MS = 5_000;

/** The flags that select the non-interactive init. Any one of them does; `--dir` alone does not. */
const NON_INTERACTIVE_FLAGS = [
  "--token-ref",
  "--keychain-service",
  "--burrow-url",
  "--suite-url",
  "--runtime-id",
  "--json",
  "--token",
  "--token-stdin",
  "--install-bun",
];

/** True when `burrow init` was given any machine flag. Prompt mode otherwise. */
export function isNonInteractiveInit(args: string[]): boolean {
  return args.some((a) => NON_INTERACTIVE_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)));
}

export interface InitRefOptions {
  suiteUrl?: string;
  runtimeId?: string;
  tokenRef?: string;
  keychainService?: string;
  dir?: string;
  json: boolean;
  noSupervisor: boolean;
  installBun: boolean;
}

/** Parse the non-interactive flags. A literal token flag is refused here, before anything else. */
export function parseInitRefOptions(args: string[]): InitRefOptions {
  const { tokenRef, keychainService, rest } = takeTokenRefFlags(args);
  const out: InitRefOptions = { tokenRef, keychainService, json: false, noSupervisor: false, installBun: false };
  let burrowUrl: string | undefined;
  let suiteUrl: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (flag === "--json" || flag === "--no-supervisor" || flag === "--install-bun") {
      if (eq > 0) throw refused("flag_takes_no_value", `${flag} takes no value`);
      if (flag === "--json") out.json = true;
      if (flag === "--no-supervisor") out.noSupervisor = true;
      // The launcher's: by the time TypeScript runs, bun is here.
      if (flag === "--install-bun") out.installBun = true;
      continue;
    }
    if (flag === "--burrow-url" || flag === "--suite-url" || flag === "--runtime-id" || flag === "--dir" || flag === "--checkout") {
      const value = eq > 0 ? arg.slice(eq + 1) : rest[i + 1];
      if (eq <= 0) i++;
      if (value === undefined || value === "") throw refused("flag_value_missing", `${flag} needs a value`);
      if (flag === "--burrow-url") burrowUrl = value;
      if (flag === "--suite-url") suiteUrl = value;
      if (flag === "--runtime-id") out.runtimeId = value;
      if (flag === "--dir") out.dir = value;
      // --checkout: accepted and ignored, as in the prompt mode.
      continue;
    }
    throw refused(
      "unknown_argument",
      arg.startsWith("--")
        ? `${CLI_NAME} init: unknown option ${flag}`
        : `${CLI_NAME} init: unexpected positional argument (not repeated here, in case it is a value)`,
    );
  }
  // `--burrow-url` is the name; `--suite-url` stays accepted. Both given: --burrow-url wins (stamp.ts does the same).
  const url = burrowUrl ?? suiteUrl;
  if (url !== undefined) out.suiteUrl = url;
  return out;
}

export interface DepState {
  present: boolean;
  version: string | null;
  path: string | null;
}

export interface InitRefResult {
  contract_version: typeof CONTRACT_VERSION;
  ok: boolean;
  changed: boolean;
  connection: {
    suite_url: string;
    runtime_id: string;
    token_ref: string | null;
    keychain_service: string | null;
    /** The agent folder this connection is for, canonical. Empty before it is known. */
    dir: string;
  };
  deps: { bun: DepState; tmux: DepState };
  watchdog: { requested: boolean; installed: boolean | null; kind: string | null; summary: string | null };
  human_steps: HumanStep[];
  error: { code: string; message: string } | null;
}

/** Field order of the document, pinned by test and named in the README. */
export const INIT_RESULT_FIELDS = [
  "contract_version",
  "ok",
  "changed",
  "connection",
  "deps",
  "watchdog",
  "human_steps",
  "error",
] as const satisfies readonly (keyof InitRefResult)[];

export interface InitRefDeps {
  env: Env;
  platform: NodeJS.Platform;
  /** The working directory: the agent folder when `--dir` is absent. */
  cwd: string;
  resolve?: ResolveDeps;
  stdin?: () => Promise<StdinState>;
  /** ONE authenticated tools/list POST. In-process fetch, never a spawned curl. */
  probe(request: ProbeRequest): Promise<ProbeResult>;
  /** `tmux -V` output, or null when tmux cannot be run. */
  tmuxVersion(path: string): Promise<string | null>;
  bun: DepState;
  /** Absent: the watchdog is not touched (every test). */
  supervisorIo?: SupervisorIo;
}

export const TMUX_INSTALL_URL = "https://github.com/tmux/tmux/wiki/Installing";

/** The command a human runs to install tmux here. Shown, never run. Mirrored by bin/burrow.template. */
export function tmuxInstallCommand(platform: NodeJS.Platform, env: Env): string {
  if (platform === "darwin") return "brew install tmux";
  if (whichBin("apt-get", env) !== null) return "sudo apt-get install -y tmux";
  if (whichBin("dnf", env) !== null) return "sudo dnf install -y tmux";
  if (whichBin("apk", env) !== null) return "sudo apk add tmux";
  return "install tmux with your system's package manager";
}

export function installTmuxStep(platform: NodeJS.Platform, env: Env): HumanStep {
  return {
    kind: "install_tmux",
    text: "tmux is not installed. Agents need it to outlive the app or terminal that started them. Install it, then connect again.",
    command: tmuxInstallCommand(platform, env),
    url: TMUX_INSTALL_URL,
  };
}

function emptyResult(): InitRefResult {
  return {
    contract_version: CONTRACT_VERSION,
    ok: false,
    changed: false,
    connection: { suite_url: "", runtime_id: "", token_ref: null, keychain_service: null, dir: "" },
    deps: { bun: { present: false, version: null, path: null }, tmux: { present: false, version: null, path: null } },
    watchdog: { requested: false, installed: null, kind: null, summary: null },
    human_steps: [],
    error: null,
  };
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** What the probe verdict means for init. `ok` returns null. */
function probeFailure(verdict: ReturnType<typeof classifyProbe>, url: string): StampFailure | null {
  switch (verdict) {
    case "ok":
      return null;
    case "rejected":
      return new StampFailure(EXIT_FAILED, "credential_rejected", `Burrow at ${url} rejected the runtime credential the ref names. Nothing was saved.`);
    case "unreachable":
      return new StampFailure(EXIT_FAILED, "suite_unreachable", `Nothing answered at ${url} (DNS, network or URL). Nothing was saved.`);
    case "gateway-challenge":
      return new StampFailure(EXIT_FAILED, "gateway_challenge", `An access gateway in front of ${url} answered instead of Burrow. Nothing was saved.`);
    default:
      return new StampFailure(EXIT_FAILED, "suite_response_unreadable", `The response from ${url} was neither a tool list nor a refusal. Nothing was saved.`);
  }
}

async function tmuxState(deps: InitRefDeps): Promise<DepState> {
  const tmuxPath = whichBin("tmux", deps.env);
  if (tmuxPath === null) return { present: false, version: null, path: null };
  const v = await deps.tmuxVersion(tmuxPath);
  return { present: v !== null, version: v, path: tmuxPath };
}

/**
 * The run. Returns the document and the exit code; prints nothing on stdout.
 * Human lines go to `io.stderr`. `secrets` is what the renderer redacts.
 */
export async function runInitRefInner(
  args: string[],
  deps: InitRefDeps,
  io: StampIO,
): Promise<{ result: InitRefResult; exitCode: number; secrets: string[] }> {
  const result = emptyResult();
  const secrets: string[] = [];
  try {
    refuseStdinData(await (deps.stdin ?? (() => probeStdin()))());
    const opts = parseInitRefOptions(args);
    if (opts.installBun && opts.suiteUrl === undefined && opts.runtimeId === undefined && opts.tokenRef === undefined) {
      // `burrow init --install-bun --json` on its own: the launcher has just
      // installed bun (or found it). Report the deps and stop; nothing to save.
      result.deps.bun = deps.bun;
      result.deps.tmux = await tmuxState(deps);
      if (!result.deps.tmux.present) result.human_steps.push(installTmuxStep(deps.platform, deps.env));
      result.ok = true;
      return { result, exitCode: EXIT_OK, secrets };
    }
    if (opts.suiteUrl === undefined) throw refused("suite_url_required", "--burrow-url URL is required (--suite-url is accepted too)");
    if (opts.runtimeId === undefined) throw refused("runtime_id_required", "--runtime-id ID is required");
    if (opts.tokenRef === undefined) {
      throw refused("token_ref_required", "--token-ref REF is required (keychain:<item> with --keychain-service, or file:<absolute path>)");
    }
    let toolsUrl: string;
    try {
      channelWsUrl(opts.suiteUrl);
      toolsUrl = toolsHttpUrl(opts.suiteUrl);
    } catch {
      throw refused("suite_url_invalid", `${JSON.stringify(opts.suiteUrl)} is not a Burrow URL; paste the https:// address you open in a browser`);
    }
    const ref = parseTokenRef(opts.tokenRef, { keychainService: opts.keychainService });
    const dir = canonicalDir(resolve(deps.cwd, opts.dir ?? "."));
    result.connection = {
      suite_url: opts.suiteUrl,
      runtime_id: opts.runtimeId,
      token_ref: ref.raw,
      keychain_service: ref.kind === "keychain" ? ref.service : null,
      dir,
    };
    validateTokenRef(ref, deps.resolve);

    // Dependencies: checked and NAMED, never installed. Blocked before any network.
    result.deps.bun = deps.bun;
    result.deps.tmux = await tmuxState(deps);
    if (!result.deps.tmux.present) {
      const step = installTmuxStep(deps.platform, deps.env);
      throw new StampFailure(EXIT_BLOCKED, "tmux_missing", step.text, [step]);
    }

    // The credential, resolved IN MEMORY, then shown to Burrow. The keychain
    // read's exit status is kept (never its output) so a missing item gets the
    // `secret put` step and a locked keychain the unlock step.
    let securityExit: number | null = null;
    const resolveDeps: ResolveDeps = { ...deps.resolve };
    if (ref.kind === "keychain") {
      const exec = deps.resolve?.exec ?? ((bin: string, a: string[]) => liveSecurityExec(bin, a));
      resolveDeps.exec = async (bin, a) => {
        const r = await exec(bin, a);
        securityExit = r.exitCode;
        return r;
      };
    }
    let token: string;
    try {
      token = await resolveTokenRef(ref, resolveDeps);
    } catch (e) {
      if (e instanceof StampFailure && e.code === "keychain_unavailable" && ref.kind === "keychain" && securityExit !== null) {
        throw new StampFailure(e.exitCode, e.code, e.message, [keychainHumanStep(ref, securityExit)]);
      }
      throw e;
    }
    secrets.push(token);

    // Operator headers already saved for THIS folder go with the check, as doctor sends them.
    const existing = readAgentRecordExact(deps.env, dir);
    const headerNames = existing?.record.headerNames ?? [];
    const saved = readAgentSecrets(deps.env, dir);
    const operatorHeaders: Record<string, string> = {};
    for (const name of headerNames) {
      const v = saved?.headers[name];
      if (v !== undefined && v !== "") {
        operatorHeaders[name] = v;
        secrets.push(v);
      }
    }
    let probe: ProbeResult | null = null;
    try {
      probe = await deps.probe({
        url: toolsUrl,
        headers: {
          ...operatorHeaders,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
      });
    } catch {
      probe = null;
    }
    const failure = probeFailure(probe === null ? "unreachable" : classifyProbe(probe), toolsUrl);
    if (failure !== null) throw failure;
    io.stderr(`${row("burrow", "credential accepted", `${toolCount(probe?.body ?? "") ?? 0} tools`)}\n`);

    // Write THIS FOLDER's record, and say whether anything changed.
    const recordPath = agentConfigPath(deps.env, dir);
    const credPath = agentCredentialsPath(deps.env, dir);
    const beforeRecord = readOrNull(recordPath);
    const beforeCred = readOrNull(credPath);
    writeAgentRecord(deps.env, dir, {
      suiteUrl: opts.suiteUrl,
      runtimeId: opts.runtimeId,
      headerNames,
      tokenRef: ref.raw,
      ...(ref.kind === "keychain" ? { keychainService: ref.service } : {}),
    });
    clearAgentToken(deps.env, dir);
    result.changed = readOrNull(recordPath) !== beforeRecord || readOrNull(credPath) !== beforeCred;
    io.stderr(`${row("agent", dir, result.changed ? `connected as ${opts.runtimeId}` : "unchanged")}\n`);

    // The watchdog, unless declined. Never touched without an io (tests).
    result.watchdog.requested = !opts.noSupervisor;
    if (!opts.noSupervisor && deps.supervisorIo !== undefined) {
      const home = deps.env.HOME ?? "";
      const input = {
        platform: deps.platform,
        home,
        binary: installedBinary(home),
        inheritedPath: deps.env.PATH,
        inheritedLocale: deps.env.LANG ?? deps.env.LC_ALL,
        intervalSeconds: 60,
        env: deps.env,
      };
      const sup = await installSupervisor(deps.supervisorIo, supervisorPlan(input));
      result.watchdog = { requested: true, installed: sup.installed, kind: sup.kind, summary: sup.summary };
      // Restore-on-boot: written, never enabled, as in the prompt mode.
      const restore = restoreUnitPlan(input);
      if (restore) writeRestoreUnit(deps.supervisorIo, restore);
    }
    result.ok = true;
    return { result, exitCode: EXIT_OK, secrets };
  } catch (e) {
    const f = e instanceof StampFailure ? e : new StampFailure(EXIT_FAILED, "internal", e instanceof Error ? e.message : String(e));
    result.ok = false;
    result.error = { code: f.code, message: redact(f.message, secrets) };
    result.human_steps.push(...f.humanSteps);
    io.stderr(`${CLI_NAME}: ${redact(f.message, secrets)}\n`);
    return { result, exitCode: f.exitCode === EXIT_REFUSED ? EXIT_REFUSED : f.exitCode, secrets };
  }
}

/** The exact bytes of the document: field order pinned, every secret redacted as a last line. */
export function renderInitRefResult(result: InitRefResult, secrets: readonly string[]): string {
  const ordered: Record<string, unknown> = {};
  for (const key of INIT_RESULT_FIELDS) ordered[key] = result[key];
  return redact(`${JSON.stringify(ordered, null, 2)}\n`, secrets);
}

/** Entry point. `--json`: one document on stdout. Otherwise the human lines alone. */
export async function runInitRef(args: string[], deps: InitRefDeps, io?: StampIO): Promise<number> {
  const json = args.includes("--json");
  const go = async (sink: StampIO): Promise<number> => {
    const { result, exitCode, secrets } = await runInitRefInner(args, deps, sink);
    if (json) sink.stdout(renderInitRefResult(result, secrets));
    else if (result.ok) sink.stdout(`this agent folder is connected: ${result.connection.dir}\n`);
    return exitCode;
  };
  return io !== undefined ? await go(io) : await divertStdout(go);
}

/** Live dependencies. The watchdog is installed only when `supervisorIo` is passed. */
export function liveInitRefDeps(env: Env, supervisorIo?: SupervisorIo): InitRefDeps {
  return {
    env,
    platform: process.platform,
    cwd: process.cwd(),
    bun: { present: true, version: Bun.version, path: process.execPath },
    tmuxVersion: async (path) => {
      const proc = Bun.spawn([path, "-V"], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      const [out, , code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0) return null;
      return /\d+\.\d+[\w.-]*/.exec(out)?.[0] ?? out.trim();
    },
    // In-process fetch: a spawned curl would put the bearer on a command line.
    probe: async ({ url, headers }) => {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: TOOLS_LIST_BODY,
        signal: AbortSignal.timeout(CREDENTIAL_PROBE_TIMEOUT_MS),
      });
      return { status: response.status, body: await response.text(), contentType: response.headers.get("content-type") ?? "" };
    },
    ...(supervisorIo !== undefined ? { supervisorIo } : {}),
  };
}
