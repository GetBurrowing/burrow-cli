/**
 * `suite codex` — run a Codex agent federated into Burrow, through
 * `codex app-server` (JSON-RPC over stdio), under the same tmux / watchdog /
 * restore supervision as `suite claude`.
 *
 * Two processes, one verb:
 *
 *   burrow codex                 (outer) connection, login, then tmux
 *     └ burrow codex --no-session (in the pane) the bridge: runtime socket ⇄ app-server
 *         └ codex app-server      with the Burrow MCP servers as `-c` overrides
 *             └ burrow codex --reply-mcp the `burrow-channel` MCP server (burrow_reply …)
 *
 * FOUR RULES:
 *
 *  1. CODEX OWNS ITS LOGIN. When Codex is not logged in, the outer process
 *     runs `codex login --device-auth` in the terminal — Codex's own flow, a
 *     code to enter on another device, so it works over ssh — and this CLI
 *     never sees a token. ChatGPT subscription login is that flow's default.
 *     Off a terminal there is nobody to enter the code, so it refuses and says
 *     how to log in.
 *  2. THE AGENT'S CODEX HOME. `CODEX_HOME` defaults to `<root>/.codex`, not
 *     `~/.codex`: the agent's login, threads and config are the agent's, and a
 *     person's own Codex sessions on the same account never mix with it.
 *     `--codex-home DIR` points elsewhere deliberately.
 *  3. MCP BY OVERRIDE, NOT BY EDITING CONFIG. The Burrow servers are passed as
 *     `-c mcp_servers.…` on the app-server argv, so nothing is written into
 *     any config.toml and nothing outlives the process. The runtime token
 *     reaches Codex only as the environment variable its
 *     `bearer_token_env_var` names — Codex's one route for an MCP bearer token —
 *     and never in an argv (asserted).
 *  4. THE SAME SESSION MACHINERY. tmux session `burrow-<agent>`, recorded for
 *     `suite restore`, watchdog ensured on create; `--no-session` is what the
 *     pane and a service manager run.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SuiteConfig } from "../config.ts";
import { agentConfig, readAgentConnection } from "../agent_connections.ts";
import { createStore, TOKEN_KEY, assertNoSecretsInArgv, ttyPrompter, type Prompter } from "../secrets.ts";
import { ensureConnection, ensureToken, hasConnection } from "../connection.ts";
import { harnessChildEnv } from "../harness_env.ts";
import { detectState, liveTmuxDeps, nameDigest, type SessionState, type TmuxDeps } from "../tmux.ts";
import { parseTokenRef, resolveTokenRef, type TokenRef } from "../token_ref.ts";
import type { HumanStep } from "../stamp_result.ts";
import type { DetachBase } from "../detach_document.ts";
import { liveSecurityExec } from "./secret.ts";
import { channelWsUrl, toolsHttpUrl } from "./init.ts";
import { agentNameFromRuntimeId, liveDeepseekDeps, loadCredentials, runInSession, selfArgv, sessionNameForAgent, type DeepseekDeps } from "./deepseek.ts";
import { liveRestoreDeps, loadRoster, recordLaunch, recordLaunchTerminal, type RestoreDeps } from "./restore.ts";
import { launchRemoteTerminal } from "../terminal/host.ts";
import { ensureSupervision, installedBinary, liveSupervisorIo, type SupervisorIo } from "../supervisor.ts";
import { VERSION, CLI_NAME } from "../version.ts";
import { migrateAgentRootOrSay } from "../agent_root_names.ts";
import { AppServerClient, processTransport } from "../codex/app_server.ts";
import { CodexBridge, type ApprovalPolicy, type SandboxChoice } from "../codex/bridge.ts";
import { PhoenixChannel, socketUrl, type SocketLike } from "../codex/phoenix.ts";
import { BRIDGE_SOCKET_ENVS, listenBridgeSocket, runReplyMcp } from "../codex/reply_mcp.ts";
import type { InitializeResponse } from "../codex/protocol.ts";
import { liveClock, probeTools, toolsRequest } from "../tools_ready.ts";

export const AGENT = "codex";
export const CODEX_INSTALL_HINT = "install it with `npm install -g @openai/codex` (or see https://github.com/openai/codex)";
export const MISSING_CODEX_EXIT = 4;
export const NOT_LOGGED_IN_EXIT = 7;

/** The env var Codex reads the Burrow MCP bearer token from (rule 3). Not SUITE_*: see harness_env.ts. */
export const MCP_TOKEN_ENV = "CODEX_SUITE_MCP_BEARER";
/** Env vars carrying the operator's extra headers, one per configured header name. */
export const headerEnvName = (i: number): string => `CODEX_SUITE_MCP_HEADER_${i}`;

export const TOOLS_MCP = "burrow";
export const CHANNEL_MCP = "burrow-channel";

const SANDBOXES: readonly SandboxChoice[] = ["read-only", "workspace-write", "danger-full-access", "profile"];
/** A model slug as Codex's catalog spells them (`gpt-6-astra`, `gpt-5.6-sol`). */
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A reasoning effort word (`low` … `ultra`); Codex itself refuses one the model does not take. */
const EFFORT = /^[a-z]{1,16}$/;

export interface CodexOptions {
  root?: string;
  noSession: boolean;
  replyMcp: boolean;
  approvals: ApprovalPolicy;
  sandbox: SandboxChoice;
  model?: string;
  effort?: string;
  codexHome?: string;
  codexBin?: string;
  /** `--detach`: ensure the session and exit without attaching, even on a terminal; never prompts. */
  detach?: boolean;
  /** `--json` (with --detach): ONE {@link CodexDetachDocument} on stdout. */
  json?: boolean;
  /**
   * `--remote-terminal` (true) / `--no-remote-terminal` (false): this launch's
   * remote-terminal opt-in for the `burrow-<agent>` session. Absent: the
   * machine default decides (src/terminal/default.ts). Applied by the OUTER
   * launch only; neither flag is passed to the pane's `--no-session` relaunch.
   */
  remoteTerminal?: boolean;
}

/** The `burrow codex --detach --json` document: the shape of `burrow claude --detach --json`. */
export interface CodexDetachDocument extends DetachBase {
  contract_version: 1;
  session: string | null;
  state: SessionState;
  created: boolean;
  human_steps: HumanStep[];
  error: { code: string; message: string } | null;
}

/** The human step for a Codex with no login in this agent's CODEX_HOME. */
export function signInCodexStep(root: string): HumanStep {
  return {
    kind: "sign_in_codex",
    text: "Codex is not logged in for this agent. Log in with Codex's own device-code sign-in, then start the agent again.",
    command: `${CLI_NAME} login codex --root ${root}`,
    url: "https://github.com/openai/codex",
  };
}

/**
 * Ours: `--root DIR`, `--no-session`, `--approvals accept|decline`,
 * `--sandbox MODE|profile`, `--model ID`, `--effort LEVEL`, `--codex-home DIR`,
 * `--codex BIN`, `--remote-terminal` / `--no-remote-terminal` (both together is
 * an error), and the internal `--reply-mcp`. Anything else is refused by name — a typo silently ignored
 * would be an agent running with a policy nobody chose.
 *
 * DEFAULTS: `--approvals accept --sandbox danger-full-access`, the parity of
 * `suite claude`'s `--dangerously-skip-permissions`: an agent nobody sits in
 * front of must not stop to ask. (Codex's workspace-write sandbox also needs
 * unprivileged user namespaces for bubblewrap, which not every host allows.)
 *
 * `--sandbox profile` sends Codex no sandbox mode, so the `default_permissions`
 * profile in its config (under `--codex-home`) governs commands instead. Pair it
 * with `--approvals decline`: `accept` approves a command's request to leave the
 * profile. `--model` and `--effort` are sent on every thread start and resume.
 */
export function parseCodexOptions(args: string[]): CodexOptions {
  const out: CodexOptions = { noSession: false, replyMcp: false, approvals: "accept", sandbox: "danger-full-access" };
  let terminalOn = false;
  let terminalOff = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = (): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--root") out.root = resolve(value());
    else if (a === "--no-session") out.noSession = true;
    else if (a === "--detach") out.detach = true;
    else if (a === "--json") out.json = true;
    else if (a === "--reply-mcp") out.replyMcp = true;
    else if (a === "--remote-terminal") terminalOn = true;
    else if (a === "--no-remote-terminal") terminalOff = true;
    else if (a === "--codex-home") out.codexHome = resolve(value());
    else if (a === "--codex") out.codexBin = value();
    else if (a === "--approvals") {
      const v = value();
      if (v !== "accept" && v !== "decline") throw new Error(`--approvals must be accept or decline, got ${v}`);
      out.approvals = v;
    } else if (a === "--sandbox") {
      const v = value() as SandboxChoice;
      if (!SANDBOXES.includes(v)) throw new Error(`--sandbox must be one of ${SANDBOXES.join(", ")}, got ${v}`);
      out.sandbox = v;
    } else if (a === "--model") {
      const v = value();
      if (!MODEL_ID.test(v)) throw new Error(`--model must be a model id such as gpt-6-astra, got ${JSON.stringify(v)}`);
      out.model = v;
    } else if (a === "--effort") {
      const v = value();
      if (!EFFORT.test(v)) throw new Error(`--effort must be a reasoning effort such as medium, got ${JSON.stringify(v)}`);
      out.effort = v;
    } else throw new Error(`unknown option ${a}`);
  }
  if (terminalOn && terminalOff) throw new Error("--remote-terminal and --no-remote-terminal cannot be used together");
  if (terminalOn) out.remoteTerminal = true;
  else if (terminalOff) out.remoteTerminal = false;
  return out;
}

/** The agent name from the runtime id: a trailing `-codex` is the transport, not the agent. */
export function codexAgentName(runtimeId: string): string {
  return agentNameFromRuntimeId(runtimeId).replace(/-codex$/, "");
}

export function codexHomeFor(opts: Pick<CodexOptions, "codexHome">, root: string): string {
  return opts.codexHome ?? join(root, ".codex");
}

/**
 * Where the bridge's unix socket lives. NOT under the agent root: a unix
 * socket path is capped at ~104-108 bytes, and an agent root can be anywhere.
 * `$XDG_RUNTIME_DIR` is per-user and 0700 by spec; otherwise a 0700 directory
 * under the system tmpdir, named for the uid.
 */
export function bridgeSocketPath(root: string, env: Record<string, string | undefined>): string {
  const base = env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR !== "" ? env.XDG_RUNTIME_DIR : join(tmpdir(), `suite-codex-${process.getuid?.() ?? "u"}`);
  return join(base, `suite-codex-${nameDigest(resolve(root))}.sock`);
}

/** TOML literal for a `-c` value: JSON strings are valid TOML basic strings. */
const tomlString = (s: string): string => JSON.stringify(s);

/**
 * `codex app-server` with the two Burrow MCP servers. Pure; holds no secret —
 * only the NAMES of the env vars that carry them.
 */
export function appServerArgv(input: {
  codexBin: string;
  suiteUrl: string;
  headerNames: string[];
  self: string[];
  socketPath: string;
}): string[] {
  const t = `mcp_servers.${TOOLS_MCP}`;
  const c = `mcp_servers.${CHANNEL_MCP}`;
  const headers = input.headerNames.map((name, i) => `${tomlString(name)}=${tomlString(headerEnvName(i))}`).join(",");
  const [cmd, ...cmdArgs] = input.self;
  return [
    input.codexBin,
    "app-server",
    "-c",
    `${t}.url=${tomlString(toolsHttpUrl(input.suiteUrl))}`,
    "-c",
    `${t}.bearer_token_env_var=${tomlString(MCP_TOKEN_ENV)}`,
    ...(input.headerNames.length > 0 ? ["-c", `${t}.env_http_headers={${headers}}`] : []),
    "-c",
    // Our own install's tools: approved the way a Claude agent's are, rather
    // than each call stopping for a human who is not there.
    `${t}.default_tools_approval_mode="approve"`,
    "-c",
    // Without it a thread opens with no Burrow tools when Burrow is away, and
    // keeps none. With it Codex refuses to open the thread, and the bridge
    // tries again (codex/bridge.ts ensureThread).
    `${t}.required=true`,
    "-c",
    `${c}.command=${tomlString(cmd ?? CLI_NAME)}`,
    "-c",
    `${c}.args=[${[...cmdArgs, "codex", "--reply-mcp"].map(tomlString).join(",")}]`,
    "-c",
    `${c}.env={${BRIDGE_SOCKET_ENVS.map((n) => `${n}=${tomlString(input.socketPath)}`).join(",")}}`,
    "-c",
    `${c}.default_tools_approval_mode="approve"`,
  ];
}

export interface CodexDeps {
  env: Record<string, string | undefined>;
  cwd(): string;
  isTTY(): boolean;
  which(bin: string): string | null;
  /** Run a child to completion with the terminal's stdio (login). */
  run(argv: string[], opts: { env: Record<string, string> }): Promise<number>;
  /** Run a child and capture its output (login status). */
  capture(argv: string[], opts: { env: Record<string, string> }): Promise<{ exitCode: number; stdout: string }>;
  stderr: { write(text: string): void };
  prompter?: Prompter;
  session: Pick<DeepseekDeps, "isTTY" | "exec" | "stderr">;
  tmux?: TmuxDeps;
  restore?: RestoreDeps;
  supervisorIo?: SupervisorIo;
  platform: string;
  /** The bridge, for `--no-session`. Injected so the command's tests never open a socket. */
  runBridge?(input: BridgeInput): Promise<number>;
  /** Resolves a record's `tokenRef` in memory when no token is saved. Absent: the live resolver. */
  resolveRef?(ref: TokenRef): Promise<string>;
  /** `--detach --json`: the ONE document. Absent: stderr is not used for it; stdout is. */
  emitJson?(text: string): void;
}

export interface BridgeInput {
  config: SuiteConfig;
  token: string;
  headers: Record<string, string>;
  root: string;
  codexHome: string;
  codexBin: string;
  approvals: ApprovalPolicy;
  sandbox: SandboxChoice;
  model?: string;
  effort?: string;
  env: Record<string, string | undefined>;
  log(line: string): void;
}

/** Codex's own environment: the allowlist plus its home. No Burrow credential (that is added at spawn, see rule 3). */
export function codexEnv(env: Record<string, string | undefined>, codexHome: string): Record<string, string> {
  return harnessChildEnv(env, { CODEX_HOME: codexHome });
}

/** `codex login status` exits 0 when logged in, 1 when not (measured, codex-cli 0.159.2). */
export async function codexLoggedIn(deps: CodexDeps, codexBin: string, codexHome: string): Promise<boolean> {
  const r = await deps.capture([codexBin, "login", "status"], { env: codexEnv(deps.env, codexHome) });
  return r.exitCode === 0;
}

export async function runCodex(args: string[], deps: CodexDeps): Promise<number> {
  let opts: CodexOptions;
  try {
    opts = parseCodexOptions(args);
  } catch (error) {
    deps.stderr.write(`${CLI_NAME} codex: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (opts.replyMcp) return await runReplyMcp(deps.env, VERSION);
  if (opts.detach !== true) return await runCodexInner(opts, deps, () => {});
  if (opts.noSession) {
    deps.stderr.write(`${CLI_NAME} codex: --detach starts a persistent session; it cannot be combined with --no-session\n`);
    return 2;
  }
  let doc: CodexDetachDocument = { contract_version: 1, session: null, state: "none", created: false, human_steps: [], error: null };
  // Detached: nobody to prompt, nothing to attach to.
  const detachedDeps: CodexDeps = {
    ...deps,
    isTTY: () => false,
    prompter: undefined,
    session: { ...deps.session, isTTY: () => false },
  };
  const code = await runCodexInner(opts, detachedDeps, (d) => {
    doc = { ...doc, ...d };
  });
  if (opts.json === true) (deps.emitJson ?? ((t: string) => void process.stdout.write(t)))(`${JSON.stringify(doc, null, 2)}\n`);
  return code;
}

/** The live ref resolver: `/usr/bin/security`, killed if it hangs (secret.ts). */
function liveResolveRef(ref: TokenRef): Promise<string> {
  return resolveTokenRef(ref, { exec: (bin, a) => liveSecurityExec(bin, a) });
}

async function runCodexInner(opts: CodexOptions, deps: CodexDeps, report: (d: Partial<CodexDetachDocument>) => void): Promise<number> {
  const fail = (code: number, errCode: string, message: string, steps: HumanStep[] = []): number => {
    report({ error: { code: errCode, message }, ...(steps.length > 0 ? { human_steps: steps } : {}) });
    return code;
  };

  // The connection: the one `suite init` saved, or the init questions asked
  // right here from a terminal — the same as `suite claude`.
  // THIS AGENT FOLDER's connection (the --root, else the cwd), never the
  // machine-level one: see src/agent_connections.ts.
  const agentDir = opts.root ?? deps.cwd();
  const found = readAgentConnection(deps.env, agentDir).connection;
  let config: SuiteConfig | null = found === null ? null : agentConfig(deps.env, found.record);
  let connDir = found?.record.dir ?? agentDir;
  const interactive = deps.prompter !== undefined && deps.isTTY();
  const say = (line: string) => deps.stderr.write(`${line}\n`);
  if (!hasConnection(config) && interactive) {
    const ensured = await ensureConnection({ env: deps.env, prompter: deps.prompter as Prompter, store: createStore(), out: say }, agentDir);
    config = ensured.config;
    connDir = ensured.dir;
  }
  if (!hasConnection(config)) {
    deps.stderr.write(
      `${CLI_NAME} codex: ${agentDir} is not connected to Burrow yet, and there is no terminal to ask in.\n` +
        `${CLI_NAME} codex: run \`${CLI_NAME} init --dir ${agentDir}\`, or this command from a terminal.\n`,
    );
    return fail(1, "not_connected", `${agentDir} is not connected to Burrow; run ${CLI_NAME} init --dir ${agentDir}`);
  }
  const store = createStore();
  for (const [k, v] of Object.entries(await loadCredentials(config, {} as DeepseekDeps, connDir, deps.env))) store.set(k, v);
  if (store.get(TOKEN_KEY) === undefined && config.tokenRef !== undefined) {
    // Connected by reference (`burrow init --token-ref`): resolved IN MEMORY, never printed.
    try {
      const ref = parseTokenRef(config.tokenRef, config.keychainService !== undefined ? { keychainService: config.keychainService } : {});
      store.set(TOKEN_KEY, await (deps.resolveRef ?? liveResolveRef)(ref));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.stderr.write(`${CLI_NAME} codex: ${message}\n`);
      return fail(3, "keychain_unavailable", message);
    }
  }
  if (store.get(TOKEN_KEY) === undefined && interactive) {
    config = await ensureToken({ env: deps.env, prompter: deps.prompter as Prompter, store, out: say }, connDir, config);
  }
  const token = store.get(TOKEN_KEY);
  if (token === undefined) {
    deps.stderr.write(`${CLI_NAME} codex: no runtime token found. Run \`${CLI_NAME} init\` to capture one.\n`);
    return fail(1, "token_missing", "no runtime token found for this agent folder");
  }

  const codexBin = opts.codexBin ?? deps.which(AGENT);
  if (codexBin === null) {
    deps.stderr.write(`${CLI_NAME} codex: codex is not installed; ${CODEX_INSTALL_HINT}.\n`);
    return fail(MISSING_CODEX_EXIT, "codex_not_found", `codex is not installed; ${CODEX_INSTALL_HINT}`);
  }

  const root = opts.root ?? deps.cwd();
  const codexHome = codexHomeFor(opts, root);
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });

  if (!(await codexLoggedIn(deps, codexBin, codexHome))) {
    if (opts.noSession || !deps.isTTY()) {
      deps.stderr.write(
        `${CLI_NAME} codex: Codex is not logged in (CODEX_HOME=${codexHome}). Log in from a terminal with\n` +
          `${CLI_NAME} codex:   CODEX_HOME=${codexHome} codex login --device-auth\n` +
          `${CLI_NAME} codex: or run \`${CLI_NAME} codex\` from a terminal, which runs that for you.\n`,
      );
      if (opts.detach === true) {
        return fail(3, "codex_login_required", `Codex is not logged in (CODEX_HOME=${codexHome})`, [signInCodexStep(root)]);
      }
      return NOT_LOGGED_IN_EXIT;
    }
    deps.stderr.write(`${CLI_NAME} codex: Codex is not logged in here (CODEX_HOME=${codexHome}). Starting Codex's own login — this CLI never sees the token.\n`);
    await deps.run([codexBin, "login", "--device-auth"], { env: codexEnv(deps.env, codexHome) });
    if (!(await codexLoggedIn(deps, codexBin, codexHome))) {
      deps.stderr.write(`${CLI_NAME} codex: still not logged in; stopping.\n`);
      return NOT_LOGGED_IN_EXIT;
    }
  }

  const headers: Record<string, string> = {};
  for (const name of config.headerNames) {
    const v = store.get(name);
    if (v !== undefined) headers[name] = v;
  }

  if (opts.noSession) {
    // The pane's own process (or a service manager's): there is no tmux
    // session of its own for a terminal to serve, so the opt-in is never
    // touched here; the outer launch that started the pane applied it.
    if (opts.remoteTerminal === true) deps.stderr.write("remote terminal: refused: --no-session runs no tmux session for it to serve\n");
    // Only the bridge process renames the root's pre-0.10.2 names: it is the
    // one that writes `.burrow-codex/`, and an attaching run must not move the
    // directory out from under a bridge already running in this root.
    const record = readAgentConnection(deps.env, root).connection?.path;
    if (!migrateAgentRootOrSay(root, (line) => deps.stderr.write(line), `${CLI_NAME} codex`, record === undefined ? [] : [record])) return 2;
    const run = deps.runBridge ?? runBridge;
    return await run({
      config,
      token,
      headers,
      root,
      codexHome,
      codexBin,
      approvals: opts.approvals,
      sandbox: opts.sandbox,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
      env: deps.env,
      log: (line) => deps.stderr.write(`${CLI_NAME} codex: ${line}\n`),
    });
  }

  // WHAT TMUX RUNS IS THIS CLI AGAIN (see deepseek.ts): the pane re-reads the
  // 0600 credential file itself, so no secret is in an argv or tmux's env.
  const name = codexAgentName(config.runtimeId);
  const session = sessionNameForAgent(name);
  const relaunch = [
    ...selfArgv(deps.env as NodeJS.ProcessEnv),
    "codex",
    "--root",
    root,
    "--no-session",
    "--approvals",
    opts.approvals,
    "--sandbox",
    opts.sandbox,
    ...(opts.model !== undefined ? ["--model", opts.model] : []),
    ...(opts.effort !== undefined ? ["--effort", opts.effort] : []),
    ...(opts.codexHome ? ["--codex-home", opts.codexHome] : []),
    ...(opts.codexBin ? ["--codex", opts.codexBin] : []),
  ];
  assertNoSecretsInArgv(relaunch, store);
  const home = deps.env.HOME ?? "";
  const sessionEnv = harnessChildEnv(deps.env, { TMUX: deps.env.TMUX });
  let createdName: string | null = null;
  // THE REMOTE TERMINAL, as `burrow claude` decides it: this launch's flag,
  // else the machine default (src/terminal/default.ts). Only this OUTER launch
  // applies it, once the session exists; the opt-in rides `burrow watch`'s
  // shared socket and never touches the agent.
  const applyTerminal = (name: string, created: boolean): void => {
    const note = launchRemoteTerminal(deps.env, root, name, opts.remoteTerminal);
    if (note !== null) say(note);
    // Attached rather than created: the roster entry still says what the last launch asked for.
    if (!created && deps.restore) recordLaunchTerminal(deps.restore, home, name, opts.remoteTerminal);
  };
  const code = await runInSession(session, relaunch, root, sessionEnv, store, deps.session, {
    agentName: AGENT,
    tmux: deps.tmux,
    onCreated: (createArgv) => {
      createdName = createArgv[createArgv.indexOf("-s") + 1] ?? session;
      if (deps.restore) {
        recordLaunch(deps.restore, home, {
          session,
          command: createArgv,
          cwd: root,
          kind: "codex",
          // Tri-state, as claude: absent for a plain launch (follow the default).
          ...(opts.remoteTerminal === undefined ? {} : { remoteTerminal: opts.remoteTerminal }),
        });
      }
      applyTerminal(createdName, true);
      if (deps.supervisorIo) {
        void ensureSupervision(deps.supervisorIo, {
          platform: deps.platform as NodeJS.Platform,
          home,
          binary: installedBinary(home),
          inheritedPath: deps.env.PATH,
          inheritedLocale: deps.env.LANG ?? deps.env.LC_ALL,
          intervalSeconds: 60,
        }).then((sup) => deps.stderr.write(`${CLI_NAME} codex: watchdog: ${sup.watchdog}\n`));
      }
    },
    wasRecorded: () => deps.restore !== undefined && loadRoster(deps.restore, home).some((e) => e.session === session),
    onAttached: (attached) => applyTerminal(attached, false),
  });
  if (opts.detach === true) {
    const name = createdName ?? session;
    const tmux = deps.tmux ?? liveTmuxDeps(sessionEnv);
    const state = await detectState(name, tmux, AGENT);
    report({ session: name, created: createdName !== null, state });
    if (code === 0 && state !== "live") return fail(SESSION_DIED_CODEX_EXIT, "session_died", `${name} is not running`);
    if (code !== 0) return fail(code, "session_failed", `could not start ${name}`);
  }
  return code;
}

/** `--detach`: the session was started (or found) and its agent is not running. */
export const SESSION_DIED_CODEX_EXIT = 5;

/* ------------------------------------------------------------------------- */
/* The bridge process (`--no-session`)                                        */
/* ------------------------------------------------------------------------- */

export const THREADS_FILE = "threads.json";
/** The bridge's own state directory inside the agent root. */
export const CODEX_STATE_DIR = ".burrow-codex";

export function threadsPath(root: string): string {
  return join(root, CODEX_STATE_DIR, THREADS_FILE);
}

export function loadThreads(root: string): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(threadsPath(root), "utf8")) as { threads?: Record<string, unknown> };
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.threads ?? {})) if (typeof v === "string") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

export function saveThreads(root: string, threads: Record<string, string>): void {
  const p = threadsPath(root);
  mkdirSync(join(root, CODEX_STATE_DIR), { recursive: true, mode: 0o700 });
  writeFileSync(p, `${JSON.stringify({ version: 1, threads }, null, 2)}\n`);
}

/**
 * Connect everything and run until the app-server exits. Returns non-zero
 * then, so the pane ends and the next `suite codex` / `suite restore` brings
 * it back, rather than a bridge idling with no Codex behind it.
 */
export async function runBridge(input: BridgeInput): Promise<number> {
  const { config, log } = input;
  const socketPath = bridgeSocketPath(input.root, input.env);
  const self = selfArgv(input.env as NodeJS.ProcessEnv);
  const argv = appServerArgv({ codexBin: input.codexBin, suiteUrl: config.suiteUrl, headerNames: Object.keys(input.headers), self, socketPath });
  const secrets = createStore({ token: input.token, headers: input.headers });
  assertNoSecretsInArgv(argv, secrets);

  const env: Record<string, string> = { ...codexEnv(input.env, input.codexHome), [MCP_TOKEN_ENV]: input.token };
  Object.values(input.headers).forEach((v, i) => (env[headerEnvName(i)] = v));
  if (!existsSync(input.root)) mkdirSync(input.root, { recursive: true });

  const proc = Bun.spawn(argv, { cwd: input.root, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  let bridge: CodexBridge | null = null;
  const exited = new Promise<string>((resolveExit) => {
    const client = new AppServerClient(processTransport(proc), {
      onNotification: (m, p) => bridge?.onNotification(m, p),
      onRequest: async (m, p) => {
        if (bridge === null) throw new Error("bridge not ready");
        return await bridge.answerServerRequest(m, p);
      },
      onClose: (reason) => resolveExit(reason),
    });
    void (async () => {
      const init = await client.request<InitializeResponse>("initialize", {
        clientInfo: { name: "suite_codex", title: "Burrow CLI", version: VERSION },
        capabilities: { experimentalApi: false, requestAttestation: false },
      });
      client.notify("initialized");
      log(`codex app-server up (${init.userAgent}; CODEX_HOME ${init.codexHome})`);

      const channel = new PhoenixChannel({
        url: socketUrl(channelWsUrl(config.suiteUrl), { runtime_id: config.runtimeId, token: input.token }),
        topic: `runtime:${config.runtimeId}`,
        // `codex_channel` is not yet in core's list of client products, so core
        // records it as "unknown" until it is added there; declaring another
        // harness's name instead would misreport what is running.
        joinPayload: { client_info: { product: "codex_channel", version: VERSION, features: ["system_event_prompt"] } },
        socket: (url) => new WebSocket(url) as unknown as SocketLike,
        log,
      });
      bridge = new CodexBridge(channel, client, {
        cwd: input.root,
        approvals: input.approvals,
        sandbox: input.sandbox,
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        log,
        secrets: [input.token],
        tools: { ...liveClock, probe: () => probeTools(toolsRequest(input)) },
        loadThreads: () => loadThreads(input.root),
        saveThreads: (t) => saveThreads(input.root, t),
      });
      const b = bridge;
      await listenBridgeSocket(socketPath, (tool, args) => b.channelTool(tool, args), log);
      channel.connect();
    })().catch((error) => {
      log(`startup failed: ${error instanceof Error ? error.message : String(error)}`);
      client.close();
    });
  });
  const reason = await exited;
  log(`codex app-server exited (${reason}); stopping the bridge`);
  return 1;
}

export function liveCodexDeps(): CodexDeps {
  const session = liveDeepseekDeps();
  return {
    env: process.env,
    cwd: () => process.cwd(),
    isTTY: () => process.stdout.isTTY === true && process.stdin.isTTY === true,
    which: (bin) => Bun.which(bin),
    run: async (argv, opts) => await Bun.spawn(argv, { env: opts.env, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited,
    capture: async (argv, opts) => {
      const p = Bun.spawn(argv, { env: opts.env, stdout: "pipe", stderr: "pipe" });
      const [stdout, exitCode] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      return { exitCode, stdout };
    },
    stderr: process.stderr,
    prompter: ttyPrompter(),
    session,
    restore: liveRestoreDeps(),
    supervisorIo: liveSupervisorIo(),
    platform: process.platform,
  };
}
