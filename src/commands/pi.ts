/**
 * `burrow pi --no-session` — run the managed `openai_compatible` agent: the pi
 * coding agent (`pi --mode rpc`) against any OpenAI-compatible endpoint,
 * federated into Burrow (core ADR 0063).
 *
 * Processes, and which side of the sandbox each is on:
 *
 *   burrow pi --no-session              OUTSIDE: runtime socket, token, endpoint key,
 *   │                                   model.sock + mcp.sock, the status file
 *   └ [sandbox exec] burrow pi --engine-exec   INSIDE: the loopback shim (./pi/shim.ts)
 *       └ pi --mode rpc --no-session            INSIDE: the engine; no secret, no route out
 *
 * RULES (stage 2 of core task 01a2337d):
 *
 *  1. ONE REPLY PATH. No reply tool exists for the engine; the bridge posts the
 *     turn's final text once (./pi/bridge.ts, ./pi/proxy.ts).
 *  2. CLEAN ENV. The engine's environment is built from {@link ENGINE_ENV_ALLOWED}
 *     plus this verb's own settings, never by spreading `process.env`; the MCP
 *     and runtime-socket URLs come from the agent folder's saved connection,
 *     never from an inherited `BURROW_MCP_URL` / `SUITE_MCP_URL` / `*_WS_URL`.
 *  3. CREDENTIALS STAY OUT. The runtime token and the endpoint key are held
 *     here; the engine's argv, env and config files carry neither (asserted
 *     before spawn).
 *  4. CONFIG CHECKED BEFORE BOOT. `pi --list-models` loads the generated
 *     config before the first launch; all its output is captured, redacted
 *     line by line, and only that reaches the log and the status file.
 *  5. ENDPOINT DOWN IS A STATE, NOT A CRASH. The status file says
 *     `endpoint_unreachable`, each turn gets one honest line, nothing exits.
 *  6. TOOLS BEFORE TURNS. pi loads its MCP tools once, at its start. The runtime
 *     socket is joined only when the engine has listed them, so no turn can run
 *     without. An engine that does not get them is replaced ONCE, when Burrow
 *     answers again (../tools_ready.ts); if the second gets none either, the
 *     agent joins anyway, so that it answers, and the tools state file says so.
 *
 * The endpoint comes from `--base-url` / `--model`, or from
 * `OPENAI_COMPATIBLE_BASE_URL` / `OPENAI_COMPATIBLE_MODEL`; the key ONLY from
 * `OPENAI_COMPATIBLE_API_KEY` (the agent host's env file), and it is optional.
 *
 * The wire is OpenAI's chat completions unless `--api` or
 * `OPENAI_COMPATIBLE_API` says `google-generative-ai`: Google's own API, which
 * is how a Gemini model on Burrow credits is reached (./pi/api.ts). Over
 * Google's OpenAI-compatible endpoint the engine loses Gemini's thought
 * signatures, and a tool call without them is refused.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createStore, assertNoSecretsInArgv } from "../secrets.ts";
import { nameDigest } from "../tmux.ts";
import { channelWsUrl, toolsHttpUrl } from "./init.ts";
import { selfArgv } from "./deepseek.ts";
import { CLI_NAME, VERSION } from "../version.ts";
import { processTransport } from "../codex/app_server.ts";
import { PhoenixChannel, socketUrl, type SocketLike } from "../codex/phoenix.ts";
import {
  BURROW_DESCRIPTION,
  GOOGLE_API,
  GOOGLE_CONTEXT_WINDOW,
  GOOGLE_ENDPOINT_TIMEOUT_MS,
  GOOGLE_ENGINE_IDLE_TIMEOUT_MS,
  GOOGLE_MAX_TOKENS,
  GOOGLE_THINKING_LEVEL,
  GOOGLE_THINKING_LEVEL_MAP,
  MAX_CUT_OFF_TOOL_CALLS,
  MODEL_APIS,
  OPENAI_API,
  TOOL_SEARCH,
  type ModelApi,
} from "../pi/api.ts";
import { HARNESS, JOIN_FEATURES, PiBridge, type StatusRecord } from "../pi/bridge.ts";
import { startMcpProxy, startModelProxy, type FetchLike, type Served } from "../pi/proxy.ts";
import { makeRedactor, type Redactor } from "../pi/redact.ts";
import { PiRpcClient } from "../pi/rpc.ts";
import {
  agentAccess,
  clearToolsState,
  liveClock,
  probeTools,
  toolsRequest,
  waitForTools,
  writeToolsState,
  type AgentAccess,
  type Clock,
  type ToolsState,
} from "../tools_ready.ts";
import { DEFAULT_MCP_PORT, DEFAULT_MODEL_PORT, MCP_SOCKET, MODEL_SOCKET, startShim } from "../pi/shim.ts";

export const PI_BIN = "pi";
export const PI_INSTALL_HINT = "install it with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.7.0`";
export const MISSING_PI_EXIT = 4;
export const CONFIG_INVALID_EXIT = 3;
/** The provider name the generated models.json declares. Not a vendor. */
export const PROVIDER = HARNESS;
/** pi's own built-ins this agent gets (core's Harness.OpenaiCompatible default) plus the install's MCP tools. */
export const DEFAULT_TOOLS = "read,bash,edit,write,mcp__burrow__*";
export const DEFAULT_ENDPOINT_TIMEOUT_MS = 120_000;
/**
 * How long a new engine gets to load its Burrow tools. pi 1.7.0 asks within
 * half a second of its start, on both wires, tries three times in 1.5 s and
 * then never again (measured); the rest is room for a slow machine.
 */
export const TOOLS_GRACE_MS = 20_000;
/** How long an engine gets to end before it is killed. */
const ENGINE_END_MS = 5_000;
export const STATE_DIR = ".burrow-pi";
export const STATUS_FILE = "status.json";
/** Relative to the agent root (the engine's cwd), so it resolves inside the sandbox too. */
export const AGENT_DIR = `${STATE_DIR}/agent`;
/** Not a key: what the generated models.json names so pi has a value. The bridge injects the real one. */
export const PLACEHOLDER_KEY = "injected-by-the-bridge";

export const KEY_ENV = "OPENAI_COMPATIBLE_API_KEY";
export const BASE_URL_ENV = "OPENAI_COMPATIBLE_BASE_URL";
export const MODEL_ENV = "OPENAI_COMPATIBLE_MODEL";
export const API_ENV = "OPENAI_COMPATIBLE_API";

/**
 * The ONLY names the engine inherits from this process (requirement 6). Every
 * other variable the engine sees is set by {@link engineEnv} itself.
 */
export const ENGINE_ENV_ALLOWED = ["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "TMPDIR"] as const;

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const TOOLS = /^[A-Za-z0-9_*,.-]{1,512}$/;

export interface PiOptions {
  root?: string;
  noSession: boolean;
  engineExec: boolean;
  baseUrl?: string;
  model?: string;
  /** The wire the engine speaks to the endpoint. */
  api: ModelApi;
  piBin?: string;
  sandboxExec?: string;
  socketDir?: string;
  /** Where the socket dir is seen from inside the sandbox; defaults to the same path. */
  sandboxSocketDir?: string;
  modelPort: number;
  mcpPort: number;
  tools: string;
  endpointTimeoutMs: number;
  /** After `--` in `--engine-exec`: the engine argv. */
  rest: string[];
}

/** An endpoint base URL: http or https, no userinfo, trimmed. Returns the normalised string or throws. */
export function checkBaseUrl(raw: string): string {
  const v = raw.trim();
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error("--base-url must be an http or https URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("--base-url must be an http or https URL");
  if (u.username !== "" || u.password !== "") throw new Error("--base-url must not carry a user or password; the key goes in OPENAI_COMPATIBLE_API_KEY");
  return v.replace(/\/+$/, "");
}

function modelApi(v: string): ModelApi {
  const known = MODEL_APIS.find((a) => a === v);
  if (known === undefined) throw new Error(`--api (or ${API_ENV}) must be ${MODEL_APIS.join(" or ")}, got ${JSON.stringify(v)}`);
  return known;
}

function port(v: string, flag: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${flag} must be a port number, got ${JSON.stringify(v)}`);
  return n;
}

export function parsePiOptions(args: string[], env: Record<string, string | undefined> = {}): PiOptions {
  const out: PiOptions = {
    noSession: false,
    engineExec: false,
    api: OPENAI_API,
    modelPort: DEFAULT_MODEL_PORT,
    mcpPort: DEFAULT_MCP_PORT,
    tools: DEFAULT_TOOLS,
    endpointTimeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS,
    rest: [],
  };
  let api: ModelApi | undefined;
  let endpointTimeoutMs: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = (): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--") {
      out.rest = args.slice(i + 1);
      break;
    } else if (a === "--root") out.root = resolve(value());
    else if (a === "--no-session") out.noSession = true;
    else if (a === "--engine-exec") out.engineExec = true;
    else if (a === "--base-url") out.baseUrl = checkBaseUrl(value());
    else if (a === "--model") out.model = value();
    else if (a === "--api") api = modelApi(value());
    else if (a === "--pi") out.piBin = value();
    else if (a === "--sandbox-exec") out.sandboxExec = value();
    else if (a === "--socket-dir") out.socketDir = resolve(value());
    else if (a === "--sandbox-socket-dir") out.sandboxSocketDir = value();
    else if (a === "--model-port") out.modelPort = port(value(), a);
    else if (a === "--mcp-port") out.mcpPort = port(value(), a);
    else if (a === "--tools") {
      const v = value();
      if (!TOOLS.test(v)) throw new Error(`--tools must be a comma-separated tool list, got ${JSON.stringify(v)}`);
      out.tools = v;
    } else if (a === "--endpoint-timeout-ms") {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1000) throw new Error("--endpoint-timeout-ms must be an integer of at least 1000");
      endpointTimeoutMs = n;
    } else throw new Error(`unknown option ${a}`);
  }
  if (out.baseUrl === undefined && env[BASE_URL_ENV] !== undefined && env[BASE_URL_ENV] !== "") out.baseUrl = checkBaseUrl(env[BASE_URL_ENV]);
  if (out.model === undefined && env[MODEL_ENV] !== undefined && env[MODEL_ENV] !== "") out.model = env[MODEL_ENV];
  if (api === undefined && env[API_ENV] !== undefined && env[API_ENV] !== "") api = modelApi(env[API_ENV]);
  if (api !== undefined) out.api = api;
  if (out.api === GOOGLE_API) {
    out.endpointTimeoutMs = GOOGLE_ENDPOINT_TIMEOUT_MS;
    // Without it the engine has no way to reach the deferred Burrow tools.
    if (!out.tools.split(",").includes(TOOL_SEARCH)) out.tools = `${out.tools},${TOOL_SEARCH}`;
  }
  if (endpointTimeoutMs !== undefined) out.endpointTimeoutMs = endpointTimeoutMs;
  if (out.model !== undefined && !MODEL_ID.test(out.model)) throw new Error(`--model must be a model id, got ${JSON.stringify(out.model)}`);
  return out;
}

/**
 * The engine's whole environment (requirement 6): the allow-listed names from
 * `parent`, then this verb's own settings. Pure. NEVER `{ ...parent }`.
 */
export function engineEnv(parent: Record<string, string | undefined>, own: { model: string; modelPort: number }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ENGINE_ENV_ALLOWED) {
    const v = parent[name];
    if (v !== undefined) out[name] = v;
  }
  // pi's own settings: no update check, no telemetry call out of a sandbox with no route.
  out.PI_OFFLINE = "1";
  // The endpoint as the engine sees it: the loopback shim, never the real URL or key.
  out[BASE_URL_ENV] = `http://127.0.0.1:${own.modelPort}`;
  out[MODEL_ENV] = own.model;
  return out;
}

/** A model entry for Google's wire. Spelled out, so the engine never falls back on its defaults for an id it does not know. */
function googleModel(id: string): Record<string, unknown> {
  return {
    id,
    reasoning: true,
    thinkingLevelMap: GOOGLE_THINKING_LEVEL_MAP,
    // The gateway refuses images.
    input: ["text"],
    contextWindow: GOOGLE_CONTEXT_WINDOW,
    maxTokens: GOOGLE_MAX_TOKENS,
  };
}

/** The generated models.json: the shim as the base URL, a placeholder for the key. */
export function modelsJson(model: string, modelPort: number, api: ModelApi = OPENAI_API): string {
  return `${JSON.stringify(
    {
      providers: {
        [PROVIDER]: {
          baseUrl: `http://127.0.0.1:${modelPort}`,
          api,
          apiKey: PLACEHOLDER_KEY,
          models: [api === GOOGLE_API ? googleModel(model) : { id: model }],
        },
      },
    },
    null,
    2,
  )}\n`;
}

/**
 * The generated mcp.json. `exposure: "direct"` because pi 1.7.0's default
 * (`codemode`) hides MCP tools behind a scripting tool and the model never
 * sees `mcp__burrow__*` (measured, stage 1). No header: mcp.sock adds the token.
 *
 * On Google's wire the exposure is `deferred`: the model is told what the
 * server is for and loads a tool with `tool_search` when it needs one, so not
 * every Burrow tool schema is paid for in every request. The real Gemini models
 * found and used the right tool this way 5 times out of 5.
 */
export function mcpJson(mcpPort: number, api: ModelApi = OPENAI_API): string {
  const how = api === GOOGLE_API ? { exposure: "deferred", description: BURROW_DESCRIPTION } : { exposure: "direct" };
  return `${JSON.stringify({ mcpServers: { burrow: { url: `http://127.0.0.1:${mcpPort}/mcp`, ...how } } }, null, 2)}\n`;
}

/** The generated settings.json, on Google's wire only (null: none is written). */
export function settingsJson(api: ModelApi): string | null {
  return api === GOOGLE_API ? `${JSON.stringify({ httpIdleTimeoutMs: GOOGLE_ENGINE_IDLE_TIMEOUT_MS }, null, 2)}\n` : null;
}

/** The engine's argv after the sandbox prefix and the shim. Holds no secret. */
export function engineArgv(piBin: string, model: string, tools: string, api: ModelApi = OPENAI_API): string[] {
  const argv = [piBin, "--mode", "rpc", "--no-session", "--agent-dir", AGENT_DIR, "--provider", PROVIDER, "--model", model, "--tools", tools];
  return api === GOOGLE_API ? [...argv, "--thinking", GOOGLE_THINKING_LEVEL] : argv;
}

/** The socket directory: per-user runtime dir (0700 by spec) or a 0700 dir under tmp; short, for the ~104-byte cap. */
export function defaultSocketDir(root: string, env: Record<string, string | undefined>): string {
  const base = env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR !== "" ? env.XDG_RUNTIME_DIR : join(tmpdir(), `burrow-pi-${process.getuid?.() ?? "u"}`);
  return join(base, `burrow-pi-${nameDigest(resolve(root))}`);
}

export function statusPath(root: string): string {
  return join(root, STATE_DIR, STATUS_FILE);
}

/** Write the status file the agent host reads (`agent.check_auth`). Atomic; the detail is already redacted. */
export function writeStatusFile(root: string, status: StatusRecord, now: () => Date = () => new Date()): void {
  const dir = join(root, STATE_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = statusPath(root);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ harness: HARNESS, state: status.state, detail: status.detail, updated_at: now().toISOString() })}\n`, { mode: 0o600 });
  renameSync(tmp, p);
}

export interface EngineSpawn {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
}

/** A spawned engine: its RPC transport, and its stderr as lines. */
export interface EngineProcess {
  stdin: { write(s: string): unknown; end?(): unknown; flush?(): unknown };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal?: NodeJS.Signals): void;
}

export interface PiDeps {
  env: Record<string, string | undefined>;
  cwd(): string;
  which(bin: string): string | null;
  stderr: { write(text: string): void };
  /** Run to completion, capturing both streams (the config check). */
  capture(spawn: EngineSpawn): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Start the engine (through the shim). */
  spawn(spawn: EngineSpawn): EngineProcess;
  socket(url: string): SocketLike;
  /** Upstream fetch for the two forwarders. Injected so tests reach stub servers. */
  fetch?: FetchLike;
  /** Instead of {@link TOOLS_GRACE_MS} and the real clock, for tests. */
  toolsGraceMs?: number;
  clock?: Clock;
  /** Called with the running bridge, for tests. */
  onBridge?(bridge: PiBridge, channel: PhoenixChannel): void;
}

/** Feed a stream's lines, redacted, to `log`. */
async function pumpLines(stream: ReadableStream<Uint8Array>, redact: Redactor, log: (line: string) => void): Promise<void> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      if (line.trim() !== "") log(redact(line));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
    }
  }
  if (buf.trim() !== "") log(redact(buf));
}

/** At most this many lines of a failed config check reach the log. */
export const CONFIG_CHECK_LINES = 20;

/**
 * Requirement 5: load the generated config with the engine's own dry mode
 * before the first launch. Every captured line is redacted; the raw output is
 * never written anywhere. Returns null when the config loads and names the model.
 */
export async function checkEngineConfig(
  deps: Pick<PiDeps, "capture">,
  spawn: EngineSpawn,
  model: string,
  redact: Redactor,
  log: (line: string) => void,
): Promise<string | null> {
  const r = await deps.capture(spawn);
  const lines = `${r.stdout}\n${r.stderr}`
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map(redact);
  const listed = r.exitCode === 0 && r.stdout.split(/\s+/).some((w) => w === model || w.endsWith(`/${model}`));
  if (listed) return null;
  const summary = r.exitCode === 0 ? `the engine loaded its config but does not list the model ${JSON.stringify(model)}` : `the engine's config check exited ${r.exitCode}`;
  log(`config check failed: ${summary}`);
  for (const l of lines.slice(0, CONFIG_CHECK_LINES)) log(`  ${l}`);
  if (lines.length > CONFIG_CHECK_LINES) log(`  … ${lines.length - CONFIG_CHECK_LINES} more line(s) not shown`);
  return redact(`${summary}${lines.length > 0 ? `: ${lines[lines.length - 1]}` : ""}`);
}

export async function runPi(args: string[], deps: PiDeps): Promise<number> {
  let opts: PiOptions;
  try {
    opts = parsePiOptions(args, deps.env);
  } catch (error) {
    deps.stderr.write(`${CLI_NAME} pi: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (opts.engineExec) return await runEngineExec(opts, deps);
  if (!opts.noSession) {
    deps.stderr.write(`${CLI_NAME} pi: this verb runs under the agent host; run it as \`${CLI_NAME} pi --no-session\`.\n`);
    return 2;
  }
  if (opts.baseUrl === undefined || opts.model === undefined) {
    deps.stderr.write(`${CLI_NAME} pi: the endpoint is not configured; pass --base-url and --model (or ${BASE_URL_ENV} and ${MODEL_ENV}).\n`);
    return 2;
  }

  // THIS AGENT FOLDER's connection, never an inherited URL (rule 2).
  const root = opts.root ?? deps.cwd();
  const access = await agentAccess(deps.env, root);
  if (access === "no_connection") {
    deps.stderr.write(`${CLI_NAME} pi: ${root} is not connected to Burrow yet; run \`${CLI_NAME} init --dir ${root}\`.\n`);
    return 1;
  }
  if (access === "no_token") {
    deps.stderr.write(`${CLI_NAME} pi: no runtime token found. Run \`${CLI_NAME} init\` to capture one.\n`);
    return 1;
  }
  const piBin = opts.piBin ?? deps.which(PI_BIN);
  if (piBin === null) {
    deps.stderr.write(`${CLI_NAME} pi: pi is not installed; ${PI_INSTALL_HINT}.\n`);
    return MISSING_PI_EXIT;
  }
  const key = deps.env[KEY_ENV] !== undefined && deps.env[KEY_ENV] !== "" ? deps.env[KEY_ENV] : undefined;
  return await runPiBridge({ opts: { ...opts, baseUrl: opts.baseUrl, model: opts.model }, root, ...access, key, piBin, deps });
}

export interface PiBridgeInput extends AgentAccess {
  opts: PiOptions & { baseUrl: string; model: string };
  root: string;
  key: string | undefined;
  piBin: string;
  deps: PiDeps;
}

/** Every secret this process holds; nothing the engine gets may contain one. */
function secretValues(input: Pick<PiBridgeInput, "token" | "key" | "headers">): string[] {
  return [input.token, ...(input.key !== undefined ? [input.key] : []), ...Object.values(input.headers)].filter((s) => s.length > 0);
}

/** Refuse to start an engine whose argv, env or config carries a secret (rule 3). */
export function assertEngineHoldsNoSecret(spawn: EngineSpawn, files: string[], secrets: string[]): void {
  const store = createStore();
  secrets.forEach((s, i) => store.set(`s${i}`, s));
  assertNoSecretsInArgv(spawn.argv, store);
  for (const [name, value] of Object.entries(spawn.env)) {
    if (secrets.some((s) => value.includes(s))) throw new Error(`refusing to start the engine: its env ${name} carries a secret`);
  }
  for (const text of files) if (secrets.some((s) => text.includes(s))) throw new Error("refusing to start the engine: a generated config file carries a secret");
}

export async function runPiBridge(input: PiBridgeInput): Promise<number> {
  const { opts, root, config, deps } = input;
  const secrets = secretValues(input);
  const redact = makeRedactor(secrets);
  const log = (line: string) => deps.stderr.write(`${CLI_NAME} pi: ${redact(line)}\n`);
  const status = (s: StatusRecord) => writeStatusFile(root, { state: s.state, detail: redact(s.detail) });
  status({ state: "starting", detail: "" });

  // The generated engine config (no secret in either file).
  const agentDir = join(root, AGENT_DIR);
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const models = modelsJson(opts.model, opts.modelPort, opts.api);
  const mcp = mcpJson(opts.mcpPort, opts.api);
  const settings = settingsJson(opts.api);
  writeFileSync(join(agentDir, "models.json"), models, { mode: 0o600 });
  writeFileSync(join(agentDir, "mcp.json"), mcp, { mode: 0o600 });
  if (settings !== null) writeFileSync(join(agentDir, "settings.json"), settings, { mode: 0o600 });

  const env = engineEnv(deps.env, { model: opts.model, modelPort: opts.modelPort });
  const prefix = opts.sandboxExec !== undefined ? [opts.sandboxExec] : [];

  // Rule 4: the dry config load, before anything starts.
  const check: EngineSpawn = { argv: [...prefix, input.piBin, "--agent-dir", AGENT_DIR, "--list-models"], env, cwd: root };
  assertEngineHoldsNoSecret(check, [models, mcp], secrets);
  const bad = await checkEngineConfig(deps, check, opts.model, redact, log);
  if (bad !== null) {
    status({ state: "config_invalid", detail: bad });
    return CONFIG_INVALID_EXIT;
  }

  // The two credential-holding forwarders (rule 3).
  const socketDir = opts.socketDir ?? defaultSocketDir(root, deps.env);
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  let bridge: PiBridge | null = null;
  let onListed = (): void => {};
  const served: Served[] = [
    startModelProxy({
      socketPath: join(socketDir, MODEL_SOCKET),
      baseUrl: opts.baseUrl,
      ...(input.key !== undefined ? { key: input.key } : {}),
      timeoutMs: opts.endpointTimeoutMs,
      api: opts.api,
      onOutcome: (o) => {
        if (o.kind === "unreachable") log(`model endpoint unreachable: ${o.detail}`);
        if (bridge !== null) bridge.noteModelOutcome(o);
        else if (o.kind === "unreachable") status({ state: "endpoint_unreachable", detail: o.detail });
      },
      ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
    }),
    startMcpProxy({
      socketPath: join(socketDir, MCP_SOCKET),
      mcpUrl: toolsHttpUrl(config.suiteUrl),
      token: input.token,
      headers: input.headers,
      log,
      onListing: () => onListed,
      ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
    }),
  ];

  const insideDir = opts.sandboxSocketDir ?? socketDir;
  const run: EngineSpawn = {
    argv: [
      ...prefix,
      ...selfArgv(deps.env as NodeJS.ProcessEnv),
      "pi",
      "--engine-exec",
      "--socket-dir",
      insideDir,
      "--model-port",
      String(opts.modelPort),
      "--mcp-port",
      String(opts.mcpPort),
      "--",
      ...engineArgv(input.piBin, opts.model, opts.tools, opts.api),
    ],
    env,
    cwd: root,
  };
  assertEngineHoldsNoSecret(run, [models, mcp], secrets);
  if (opts.sandboxExec === undefined) log("no --sandbox-exec: the engine runs unconfined (development only)");

  /** One engine: its RPC client, its first tool list, its end. */
  const startEngine = () => {
    const proc = deps.spawn(run);
    void pumpLines(proc.stderr, redact, (l) => log(`engine: ${l}`));
    const listed = new Promise<"listed">((r) => (onListed = () => r("listed")));
    let client!: PiRpcClient;
    const exited = new Promise<string>((resolveExit) => {
      client = new PiRpcClient(processTransport(proc), {
        log,
        onClose: resolveExit,
        ...(opts.api === GOOGLE_API ? { maxCutOffToolCalls: MAX_CUT_OFF_TOOL_CALLS } : {}),
      });
    });
    return { proc, client, listed, exited };
  };
  type Engine = ReturnType<typeof startEngine>;
  /** Whether the engine listed its tools in time, never did, or ended. */
  const settle = async (engine: Engine): Promise<"listed" | "silent" | "exited"> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"silent">((r) => (timer = setTimeout(() => r("silent"), deps.toolsGraceMs ?? TOOLS_GRACE_MS)));
    const first = await Promise.race([engine.listed, late, engine.exited.then(() => "exited" as const)]);
    clearTimeout(timer);
    return first;
  };
  const toolsState = (state: ToolsState | null) => {
    try {
      if (state === null) clearToolsState(deps.env);
      else writeToolsState(deps.env, state);
    } catch {
      log("could not write the tools state file"); // never a reason to stop an agent
    }
  };

  // Rule 6: no turn before the engine has its tools.
  let engine = startEngine();
  let outcome = await settle(engine);
  if (outcome === "silent") {
    log("the engine did not load its Burrow tools; ending it, and starting it once more when Burrow answers");
    toolsState("waiting");
    await endEngine(engine.proc);
    const request = toolsRequest(input);
    const answer = await waitForTools({ ...(deps.clock ?? liveClock), probe: () => probeTools(request, deps.fetch), log });
    if (answer.state !== "ready") {
      toolsState("refused");
      for (const s of served) s.stop();
      return 1;
    }
    engine = startEngine();
    outcome = await settle(engine);
    if (outcome === "silent") {
      log("the engine did not load its Burrow tools the second time either; it answers without them");
      toolsState("missing");
    } else if (outcome === "exited") toolsState(null);
  }
  if (outcome !== "exited") {
    void engine.listed.then(() => toolsState(null));
    const channel = new PhoenixChannel({
      url: socketUrl(channelWsUrl(config.suiteUrl), { runtime_id: config.runtimeId, token: input.token }),
      topic: `runtime:${config.runtimeId}`,
      // `features` is a LIST without `meeting_voice` (requirement 3): core then
      // reads this runtime as unable to join a call and refuses an invite honestly.
      joinPayload: { client_info: { product: "openai_compatible_channel", version: VERSION, harness: HARNESS, features: [...JOIN_FEATURES] } },
      socket: deps.socket,
      log,
    });
    bridge = new PiBridge(channel, engine.client, {
      runtimeId: config.runtimeId,
      model: opts.model,
      api: opts.api,
      sessionKey: randomUUID(),
      log,
      redact,
      writeStatus: status,
    });
    status({ state: "ok", detail: "" });
    deps.onBridge?.(bridge, channel);
    channel.connect();
  }
  const reason = await engine.exited;
  log(`the engine exited (${reason}); stopping the bridge`);
  for (const s of served) s.stop();
  return 1;
}

/** End an engine and wait until it is gone, so the next one finds its ports free. */
async function endEngine(proc: EngineProcess): Promise<void> {
  proc.kill();
  const killer = setTimeout(() => proc.kill("SIGKILL"), ENGINE_END_MS);
  await proc.exited;
  clearTimeout(killer);
}

/**
 * `--engine-exec -- <engine argv>`: the in-sandbox side. Start the loopback
 * shim, then run the engine with this process's stdio and (already clean)
 * environment, and exit with its code.
 */
export async function runEngineExec(opts: PiOptions, deps: Pick<PiDeps, "stderr">): Promise<number> {
  if (opts.socketDir === undefined || opts.rest.length === 0) {
    deps.stderr.write(`${CLI_NAME} pi: --engine-exec needs --socket-dir and an engine argv after --\n`);
    return 2;
  }
  if (!existsSync(join(opts.socketDir, MODEL_SOCKET)) || !existsSync(join(opts.socketDir, MCP_SOCKET))) {
    deps.stderr.write(`${CLI_NAME} pi: ${opts.socketDir} has no ${MODEL_SOCKET} / ${MCP_SOCKET}; is the bridge running?\n`);
    return 1;
  }
  const shim = await startShim([
    { port: opts.modelPort, socketPath: join(opts.socketDir, MODEL_SOCKET) },
    { port: opts.mcpPort, socketPath: join(opts.socketDir, MCP_SOCKET) },
  ]);
  const child = Bun.spawn(opts.rest, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
  process.on("SIGTERM", forward("SIGTERM"));
  process.on("SIGINT", forward("SIGINT"));
  const code = await child.exited;
  await shim.stop();
  return code;
}

export function livePiDeps(): PiDeps {
  return {
    env: process.env,
    cwd: () => process.cwd(),
    which: (bin) => Bun.which(bin),
    stderr: process.stderr,
    capture: async (s) => {
      const p = Bun.spawn(s.argv, { cwd: s.cwd, env: s.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { exitCode, stdout, stderr };
    },
    spawn: (s) => Bun.spawn(s.argv, { cwd: s.cwd, env: s.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" }) as unknown as EngineProcess,
    socket: (url) => new WebSocket(url) as unknown as SocketLike,
  };
}
