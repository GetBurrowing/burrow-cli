/**
 * A person's OWN Hermes: finding it, reading what it runs on, and telling
 * whether its gateway is up. Read-only, all of it. Used by `burrow harness
 * --json --for-app` (the `existing` list on the hermes row) and by `burrow
 * hermes --join` (the gateway state in its documents).
 *
 * FOUR RULES:
 *
 *  1. config.yaml is read by PARSING it, never with `hermes config get --raw`
 *     (which expands `${VAR}` from the environment). `model.base_url` is never
 *     reported: it can hold credentials. A file that does not read gives a
 *     CATEGORY, never a quoted line.
 *  2. The gateway's state comes from `<home>/gateway.pid` plus the process's
 *     args. NEVER `flock` the home's `gateway.lock`: Hermes's own probe takes
 *     and releases that lock, which can race the person's gateway as it starts.
 *  3. `supervisor: launchd` only when all three hold: the LaunchAgent plist for
 *     the home's label exists, its EnvironmentVariables HERMES_HOME resolves to
 *     this home (absent means ~/.hermes), and `launchctl print` reports the
 *     pid gateway.pid names. The label is hermes-agent's
 *     (hermes_cli/gateway_launchd.py `get_launchd_label` at fdec926e):
 *     `ai.hermes.gateway` for ~/.hermes, `ai.hermes.gateway-<profile>` for
 *     ~/.hermes/profiles/<profile>, else a short hash of the path.
 *  4. Burrow's own copies are not "my Hermes": a home under a recorded Burrow
 *     agent root is left out.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";

type Env = Record<string, string | undefined>;

const requireLazy = createRequire(import.meta.url);
function parseYamlText(text: string): unknown {
  const { parse } = requireLazy("yaml") as { parse: (t: string) => unknown };
  return parse(text);
}

/** Where `--install-hermes` leaves the launcher, relative to HERMES_HOME (hermes.ts re-exports it). */
export const MANAGED_HERMES_BIN_REL = join("hermes-agent", ".hermes", "bin", "hermes");

/** The launchers the upstream installer writes into ~/.local/bin (_launchers.py:549 at fdec926e). */
export const HERMES_LAUNCHER_NAMES = ["hermes", "hermes-agent", "hermes-acp"] as const;

/* ------------------------------------------------------------------------- */
/* The model block, as bytes                                                  */
/* ------------------------------------------------------------------------- */

/** What {@link modelBlockBytes} returns for a config.yaml with no top-level `model:` key (or no file). */
export const MODEL_BLOCK_ABSENT = "\u0000model-block-absent\u0000";

/**
 * The raw bytes of config.yaml's top-level `model:` block: from the `model:`
 * line to the line before the next column-0 key, comments and blank lines
 * included. {@link MODEL_BLOCK_ABSENT} when there is no such key. Pure.
 */
export function modelBlockBytes(text: string | null): string {
  if (text === null) return MODEL_BLOCK_ABSENT;
  const lines = text.split(/(?<=\n)/);
  const start = lines.findIndex((l) => /^(?:model|"model"|'model')\s*:(?:\s|$)/.test(l));
  if (start < 0) return MODEL_BLOCK_ABSENT;
  let end = start + 1;
  while (end < lines.length && !/^[^\s#]/.test(lines[end] ?? "")) end++;
  return lines.slice(start, end).join("");
}

/** The sha256 of {@link modelBlockBytes}. */
export function modelBlockSha(text: string | null): string {
  return createHash("sha256").update(modelBlockBytes(text)).digest("hex");
}

/* ------------------------------------------------------------------------- */
/* The gateway                                                                */
/* ------------------------------------------------------------------------- */

export type GatewayState = "running" | "stopped" | "unknown";
export type Supervisor = "launchd" | "none" | "unknown";

export interface GatewayInfo {
  state: GatewayState;
  /** The gateway's pid when it is running (or when its state could not be told); null otherwise. */
  pid: number | null;
  supervisor: Supervisor;
  /** The launchd label, when a LaunchAgent plist for this home exists; null otherwise. */
  label: string | null;
}

export interface GatewayProbeDeps {
  /** The person's HOME. */
  userHome: string;
  /** Where LaunchAgent plists live (~/Library/LaunchAgents). */
  launchAgentsDir: string;
  uid: number;
  /**
   * The process's args (`ps -p PID -o args=`): a string when it runs, null
   * when there is no such process, undefined when that could not be told.
   */
  psArgs(pid: number): Promise<string | null | undefined>;
  /** `launchctl print <target>`; null when launchctl could not be run. */
  launchctlPrint(target: string): Promise<{ exitCode: number; stdout: string } | null>;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** hermes-agent's launchd label for a home (see rule 3). */
export function launchdLabelFor(hermesHome: string, userHome: string): string {
  const home = canonical(hermesHome);
  const root = canonical(join(userHome, ".hermes"));
  if (home === root) return "ai.hermes.gateway";
  if (dirname(home) === join(root, "profiles")) return `ai.hermes.gateway-${basename(home)}`;
  return `ai.hermes.gateway-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`;
}

/** The pid gateway.pid names: JSON `{pid}` or a bare integer (gateway/status.py at fdec926e). Null when absent; "unreadable" otherwise. */
export function readGatewayPid(hermesHome: string): number | null | "unreadable" {
  const path = join(hermesHome, "gateway.pid");
  let text: string;
  try {
    if (!existsSync(path)) return null;
    text = readFileSync(path, "utf8").trim();
  } catch {
    return "unreadable";
  }
  let pid: unknown = text;
  try {
    const doc = JSON.parse(text) as unknown;
    pid = doc !== null && typeof doc === "object" ? (doc as Record<string, unknown>).pid : doc;
  } catch {
    pid = text;
  }
  const n = typeof pid === "number" ? pid : typeof pid === "string" && /^[1-9][0-9]*$/.test(pid) ? Number.parseInt(pid, 10) : Number.NaN;
  return Number.isInteger(n) && n > 0 ? n : "unreadable";
}

/** The EnvironmentVariables HERMES_HOME of an XML plist, null when it names none, undefined when the plist does not read. */
export function plistHermesHome(text: string): string | null | undefined {
  if (!/<plist[\s>]/.test(text)) return undefined;
  const env = /<key>\s*EnvironmentVariables\s*<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text);
  if (env === null) return null;
  const m = /<key>\s*HERMES_HOME\s*<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(env[1] ?? "");
  if (m === null) return null;
  return (m[1] ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();
}

/** Whether a process's args are a Hermes gateway's. */
export function looksLikeGateway(args: string): boolean {
  return /hermes/.test(args) && /\bgateway\b/.test(args);
}

/** The gateway's state for one home. Read-only: never touches gateway.lock (rule 2). */
export async function probeGateway(hermesHome: string, deps: GatewayProbeDeps): Promise<GatewayInfo> {
  const recorded = readGatewayPid(hermesHome);
  let state: GatewayState;
  let pid: number | null = null;
  if (recorded === null) state = "stopped";
  else if (recorded === "unreadable") state = "unknown";
  else {
    const args = await deps.psArgs(recorded);
    if (args === undefined) {
      state = "unknown";
      pid = recorded;
    } else if (args !== null && looksLikeGateway(args)) {
      state = "running";
      pid = recorded;
    } else state = "stopped";
  }

  const label = launchdLabelFor(hermesHome, deps.userHome);
  const plist = join(deps.launchAgentsDir, `${label}.plist`);
  if (!existsSync(plist)) return { state, pid, supervisor: "none", label: null };
  let named: string | null | undefined;
  try {
    named = plistHermesHome(readFileSync(plist, "utf8"));
  } catch {
    named = undefined;
  }
  if (named === undefined) return { state, pid, supervisor: "unknown", label };
  const plistHome = named === null || named === "" ? join(deps.userHome, ".hermes") : named;
  if (canonical(plistHome) !== canonical(hermesHome)) return { state, pid, supervisor: "none", label: null };
  if (state !== "running" || pid === null) return { state, pid, supervisor: "unknown", label };
  const printed = await deps.launchctlPrint(`gui/${deps.uid}/${label}`);
  const lpid = printed !== null && printed.exitCode === 0 ? /^\s*pid = (\d+)\s*$/m.exec(printed.stdout)?.[1] : undefined;
  return { state, pid, supervisor: lpid !== undefined && Number.parseInt(lpid, 10) === pid ? "launchd" : "unknown", label };
}

/** Real `ps` and `launchctl`, through a runner (harness.ts `liveRun` shape). */
export function gatewayProbeDeps(
  env: Env,
  run: (argv: string[], opts: { env: Record<string, string>; timeoutMs: number }) => Promise<{ exitCode: number; stdout: string; timedOut: boolean }>,
  uid: number = process.getuid?.() ?? 0,
): GatewayProbeDeps {
  const userHome = env.HOME ?? "";
  const childEnv: Record<string, string> = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" };
  return {
    userHome,
    launchAgentsDir: join(userHome, "Library", "LaunchAgents"),
    uid,
    psArgs: async (pid) => {
      const r = await run(["ps", "-p", String(pid), "-o", "args="], { env: childEnv, timeoutMs: 5_000 });
      if (r.timedOut) return undefined;
      if (r.exitCode === 0 && r.stdout.trim() !== "") return r.stdout.trim();
      // `ps -p` exits 1 with no row for a pid that does not exist.
      return r.exitCode === 1 ? null : undefined;
    },
    launchctlPrint: async (target) => {
      const r = await run(["launchctl", "print", target], { env: childEnv, timeoutMs: 5_000 });
      return r.timedOut ? null : { exitCode: r.exitCode, stdout: r.stdout };
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Detection                                                                  */
/* ------------------------------------------------------------------------- */

export type ExistingSource = "default" | "login_env" | "launcher" | "profile";
export type ModelProblem = "none" | "missing" | "unreadable";
export type BurrowAdded = "none" | "same_runtime" | "other_runtime" | "token_in_env";

export interface ExistingHermes {
  hermes_home: string;
  source: ExistingSource;
  /** The install's own commit, 8 hex, from its `hermes-agent` git checkout; null when it is not one. */
  version: string | null;
  /** `model.provider` and `model.default` only; never `base_url`. Null when the file does not read. */
  model: { provider: string | null; default: string | null } | null;
  model_problem: ModelProblem;
  /** Why, when model_problem is not `none`: a category, never a quoted line. */
  model_problem_category: string | null;
  gateway: GatewayInfo;
  burrow_added: BurrowAdded;
}

export interface DetectDeps {
  env: Env;
  isExecutable(path: string): boolean;
  /** Canonical folders of the recorded Burrow agents (agent_connections.ts). */
  agentRoots: string[];
  /** The runtime id this machine connects as, when known: `same_runtime` compares against it. */
  runtimeId: string | null;
  gateway: GatewayProbeDeps;
}

export interface ExistingDocument {
  existing: ExistingHermes[];
  /** The upstream launchers present in ~/.local/bin (never modified by Burrow). */
  launchers_present: string[];
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function under(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

/**
 * The home a `hermes` launcher runs. At fdec926e every launcher is a
 * `#!/bin/sh` wrapper that `exec`s `<home>/hermes-agent/.hermes/bin/hermes`
 * (MANAGED_HERMES_BIN); the home is that path less the suffix. Null for any
 * other shape.
 */
export function launcherHome(launcher: string): string | null {
  let text: string;
  try {
    const st = statSync(launcher);
    if (!st.isFile() || st.size > 64 * 1024) return null;
    text = readFileSync(launcher, "utf8");
  } catch {
    return null;
  }
  if (!text.startsWith("#!")) return null;
  for (const line of text.split("\n")) {
    const m = /^\s*exec\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(line);
    const target = m?.[1] ?? m?.[2] ?? m?.[3];
    if (target === undefined) continue;
    const suffix = `${sep}${MANAGED_HERMES_BIN_REL}`;
    if (target.endsWith(suffix)) return target.slice(0, -suffix.length);
  }
  return null;
}

function whichOn(bin: string, path: string | undefined, isExecutable: (p: string) => boolean): string | null {
  for (const dir of (path ?? "").split(":")) {
    if (dir === "") continue;
    const p = join(dir, bin);
    if (isExecutable(p)) return p;
  }
  return null;
}

/** The candidate homes, in order, deduplicated by canonical path. */
export function candidateHomes(deps: Pick<DetectDeps, "env" | "isExecutable">): { home: string; source: ExistingSource }[] {
  const userHome = deps.env.HOME ?? "";
  const out: { home: string; source: ExistingSource }[] = [];
  const add = (home: string | null | undefined, source: ExistingSource) => {
    if (home === null || home === undefined || home === "" || !isDir(home)) return;
    if (out.some((c) => canonical(c.home) === canonical(home))) return;
    out.push({ home: resolve(home), source });
  };
  if (userHome !== "") add(join(userHome, ".hermes"), "default");
  add(deps.env.HERMES_HOME, "login_env");
  const launchers = [
    whichOn("hermes", deps.env.PATH, deps.isExecutable),
    userHome === "" ? null : join(userHome, ".local", "bin", "hermes"),
  ];
  for (const l of launchers) if (l !== null && deps.isExecutable(l)) add(launcherHome(l), "launcher");
  if (userHome !== "") {
    const profiles = join(userHome, ".hermes", "profiles");
    let names: string[] = [];
    try {
      names = readdirSync(profiles).sort();
    } catch {
      names = [];
    }
    for (const n of names) add(join(profiles, n), "profile");
  }
  return out;
}

/** The install's own commit, from `<home>/hermes-agent/.git`, without running anything. */
export function installCommit(home: string): string | null {
  const git = join(home, "hermes-agent", ".git");
  try {
    let gitDir = git;
    if (statSync(git).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, "utf8"));
      if (m?.[1] === undefined) return null;
      gitDir = resolve(dirname(git), m[1].trim());
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}$/.test(head)) return head.slice(0, 8);
    const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
    if (ref === undefined) return null;
    const loose = join(gitDir, ref);
    if (existsSync(loose)) {
      const sha = readFileSync(loose, "utf8").trim();
      return /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 8) : null;
    }
    const packed = join(gitDir, "packed-refs");
    if (!existsSync(packed)) return null;
    for (const line of readFileSync(packed, "utf8").split("\n")) {
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && sha !== undefined && /^[0-9a-f]{40}$/.test(sha)) return sha.slice(0, 8);
    }
    return null;
  } catch {
    return null;
  }
}

/** The model a home runs on, by parsing config.yaml (rule 1). */
export function readModel(home: string): Pick<ExistingHermes, "model" | "model_problem" | "model_problem_category"> {
  const path = join(home, "config.yaml");
  if (!existsSync(path)) return { model: null, model_problem: "missing", model_problem_category: "no_config" };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { model: null, model_problem: "unreadable", model_problem_category: code === "EACCES" || code === "EPERM" ? "permission" : "io_error" };
  }
  let data: unknown;
  try {
    data = parseYamlText(text);
  } catch {
    return { model: null, model_problem: "unreadable", model_problem_category: "yaml_error" };
  }
  if (data === null || data === undefined) return { model: null, model_problem: "missing", model_problem_category: "no_model_block" };
  if (typeof data !== "object" || Array.isArray(data)) return { model: null, model_problem: "unreadable", model_problem_category: "not_a_mapping" };
  const block = (data as Record<string, unknown>).model;
  if (block === undefined || block === null) return { model: null, model_problem: "missing", model_problem_category: "no_model_block" };
  // Hermes also accepts a bare string as the default model.
  if (typeof block === "string") {
    return { model: { provider: null, default: block }, model_problem: "none", model_problem_category: null };
  }
  if (typeof block !== "object" || Array.isArray(block)) return { model: null, model_problem: "unreadable", model_problem_category: "model_not_a_mapping" };
  const m = block as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  const model = { provider: str(m.provider), default: str(m.default) };
  if (model.default === null) return { model, model_problem: "missing", model_problem_category: "no_default" };
  return { model, model_problem: "none", model_problem_category: null };
}

/** The names and non-secret values of a .env's lines. A *TOKEN* value is never kept. */
export function envNonSecretValues(text: string | null): { names: string[]; values: Record<string, string> } {
  const names: string[] = [];
  const values: Record<string, string> = {};
  if (text === null) return { names, values };
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m === null) continue;
    const name = m[1] as string;
    if (names.includes(name)) continue;
    names.push(name);
    if (/TOKEN/.test(name) && !/_FILE$/.test(name)) continue;
    if (/KEY|SECRET|PASSWORD/.test(name)) continue;
    values[name] = (m[2] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return { names, values };
}

/** Whether, and as whom, Burrow is already added to a home. */
export function burrowAdded(home: string, runtimeId: string | null): BurrowAdded {
  let text: string | null = null;
  try {
    text = readFileSync(join(home, ".env"), "utf8");
  } catch {
    text = null;
  }
  const { names, values } = envNonSecretValues(text);
  if (names.some((n) => /^(?:BURROW|SUITE)_RUNTIME_TOKEN$/.test(n))) return "token_in_env";
  const rid = values.BURROW_RUNTIME_ID ?? values.SUITE_RUNTIME_ID;
  if (rid === undefined || rid === "") return "none";
  return runtimeId !== null && rid === runtimeId ? "same_runtime" : "other_runtime";
}

/** Every Hermes home on this machine that is the person's own (rule 4). */
export async function detectExistingHermes(deps: DetectDeps): Promise<ExistingDocument> {
  const roots = deps.agentRoots.map(canonical);
  const existing: ExistingHermes[] = [];
  for (const { home, source } of candidateHomes(deps)) {
    const c = canonical(home);
    if (roots.some((r) => under(c, r))) continue;
    existing.push({
      hermes_home: home,
      source,
      version: installCommit(home),
      ...readModel(home),
      gateway: await probeGateway(home, deps.gateway),
      burrow_added: burrowAdded(home, deps.runtimeId),
    });
  }
  const userHome = deps.env.HOME ?? "";
  const launchers_present =
    userHome === "" ? [] : HERMES_LAUNCHER_NAMES.map((n) => join(userHome, ".local", "bin", n)).filter((p) => existsSync(p));
  return { existing, launchers_present };
}

/** A child to completion with a hard timeout, stdin closed: the runner {@link liveGatewayProbeDeps} uses. */
export async function liveProbeRun(
  argv: string[],
  opts: { env: Record<string, string>; timeoutMs: number },
): Promise<{ exitCode: number; stdout: string; timedOut: boolean }> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, { env: opts.env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  } catch {
    return { exitCode: 127, stdout: "", timedOut: false };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, opts.timeoutMs);
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), proc.exited]);
  clearTimeout(timer);
  return { exitCode, stdout, timedOut };
}

/** Real `ps` and `launchctl`. */
export function liveGatewayProbeDeps(env: Env = process.env): GatewayProbeDeps {
  return gatewayProbeDeps(env, liveProbeRun);
}
