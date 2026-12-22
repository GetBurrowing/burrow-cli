#!/usr/bin/env bun
/**
 * burrow — connects a machine to a Burrow install, then sets up and runs
 * whichever agent harness you use there (Claude Code, DeepSeek, Hermes, OpenClaw).
 * It was named `suite` before 0.8.0; 0.10.0 removed that alias.
 *
 * Argument passthrough for `burrow claude` is deliberately total: the wrapper
 * parses nothing beyond the verb, so a user flag can never be eaten by us.
 */
import { HostManager } from "./host/manager.ts";
import { liveHostDeps } from "./host/live.ts";
import { parseAccess, setConfigAccess } from "./host/access.ts";
import { runRemoteTerminalDefault } from "./terminal/default.ts";
import { VERSION, CLI_NAME } from "./version.ts";
import { row, nextCommand } from "./ui.ts";
import { liveDeps, runInit } from "./commands/init.ts";
import { isNonInteractiveInit, liveInitRefDeps, runInitRef } from "./commands/init_ref.ts";
import { runSecret } from "./commands/secret.ts";
import { liveConsentDeps, runConsent } from "./commands/consent.ts";
import { liveHarnessDeps, runHarness } from "./commands/harness.ts";
import { liveLoginDeps, runLogin } from "./commands/login.ts";
import { liveClaudeDeps, restoreWirer, runClaude } from "./commands/claude.ts";
import { liveDoctorDeps, runDoctor } from "./commands/doctor.ts";
import { hostname } from "node:os";
import {
  legacyLine,
  liveStatusDeps,
  liveStatusJsonInput,
  parseStatusArgs,
  renderStatusDocument,
  runStatus,
  statusDocument,
} from "./commands/status.ts";
import { divertStdout } from "./stamp_result.ts";
import { liveTmuxDeps } from "./tmux.ts";
import { resolve as resolvePath } from "node:path";
import {
  forceRecover,
  liveWatchDeps,
  overCeiling,
  parseWatchArgs,
  runWatch,
  shouldSelfInstall,
  watchPass,
} from "./commands/watch.ts";
import { liveRestoreDeps, runRestore } from "./commands/restore.ts";
import {
  installSupervisor,
  liveSupervisorIo,
  liveWatcherDeps,
  readTelemetryAuth,
  resolveSelfBinary,
  supervisorPlan,
} from "./supervisor.ts";
import { readFileSync as readFileForAuth } from "node:fs";

/** Telemetry auth from env or the 0600 env file; absent is a valid answer. */
function telemetryAuth(): string | null {
  return readTelemetryAuth(process.env, (p) => {
    try {
      return readFileForAuth(p, "utf8");
    } catch {
      return null;
    }
  });
}
import { emptyConfig, readConfig } from "./config.ts";
import { liveDeepseekDeps, runDeepseek } from "./commands/deepseek.ts";
import { liveHermesDeps, runHermes } from "./commands/hermes.ts";
import { liveOpenclawDeps, runOpenclaw } from "./commands/openclaw.ts";
import { liveUpdateDeps, runUpdate } from "./commands/update.ts";
import { liveCodexDeps, runCodex } from "./commands/codex.ts";
import { livePiDeps, runPi } from "./commands/pi.ts";
import { ttyPrompter } from "./secrets.ts";
import { liveMigrateDeps, migrateLegacyState, type MigrateDeps } from "./migrate.ts";
import { wantsDetachJson as hermesDetachJson, wantsStampOnly as hermesStampOnly } from "./commands/hermes.ts";
import { wantsStampOnly as openclawStampOnly } from "./commands/openclaw.ts";
import { livePaneStatusDeps, runPaneStatus } from "./commands/pane_status.ts";
import { liveChannelRunDeps, runChannelRun } from "./channel_run.ts";
import { liveToolsReadyDeps, runToolsReady } from "./commands/tools_ready.ts";

export type Verb =
  | "init"
  | "claude"
  | "claude new"
  | "deepseek"
  | "hermes"
  | "openclaw"
  | "codex"
  | "pi"
  | "doctor"
  | "status"
  | "update"
  | "watch"
  | "config-access"
  | "remote-terminal"
  | "restore"
  | "pane-status"
  | "secret"
  | "harness"
  | "login"
  | "consent"
  | "channel-run"
  | "tools-ready";

export interface Dispatch {
  verb: Verb | null;
  /** Arguments after the verb, verbatim and in order. */
  args: string[];
}

const VERBS = new Set(["init", "claude", "deepseek", "hermes", "openclaw", "codex", "pi", "doctor", "status", "update", "watch", "restore", "pane-status", "config-access", "remote-terminal", "secret", "harness", "login", "consent", "channel-run", "tools-ready"]);

/**
 * Pure: map argv to a verb plus untouched passthrough arguments.
 * `claude new` is the single explicit force-new form.
 */
export function parse(argv: string[]): Dispatch {
  const [head, ...rest] = argv;
  if (head === undefined || !VERBS.has(head)) return { verb: null, args: argv };
  if (head === "claude" && rest[0] === "new") {
    return { verb: "claude new", args: rest.slice(1) };
  }
  return { verb: head as Verb, args: rest };
}

/**
 * The ONE option `suite claude` owns: `--session NAME`.
 *
 * Passthrough is otherwise still total. This is the case the `--` terminator
 * was written for in advance — "a user who writes `suite claude -- --resume`
 * must get the same result once the wrapper grows an option". So the scan
 * STOPS at the first `--`: after it, `--session` is Claude's argument and is
 * left alone, exactly as it was before the wrapper owned the name.
 *
 * WHY IT IS A FLAG AND NOT A CONFIG KEY: asking for a second agent HERE, now,
 * is a different request from changing the naming rule for every future run —
 * see `sessionNameFromConfig`. It was already honoured all the way down; it
 * had simply never been parsed, so `suite claude --session x` sent the flag to
 * Claude, which has no such option. The README documented it regardless.
 *
 * Returns the name plus the arguments with the pair removed, because a flag we
 * consumed must not ALSO reach Claude.
 */
export function parseClaudeOptions(args: string[]): {
  session?: string;
  /** `--remote-terminal` (true), `--no-remote-terminal` (false), neither (absent: the machine default). */
  remoteTerminal?: boolean;
  detach?: true;
  json?: true;
  acceptLaunchWarnings?: true;
  /** A refusal (exit 2): both terminal flags at once. */
  error?: string;
  rest: string[];
} {
  const rest: string[] = [];
  let session: string | undefined;
  let terminalOn = false;
  let terminalOff = false;
  // `--detach` (and `--json`, ONLY beside `--detach`) are ours too, before a
  // `--`. A lone `--json` stays Claude's: it is a wrapper flag only when the
  // caller asked for the machine form of a detached start.
  const terminator = args.indexOf("--");
  const head = terminator === -1 ? args : args.slice(0, terminator);
  const detach = head.includes("--detach");
  let json = false;
  let acceptLaunchWarnings = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      // Everything from here is Claude's, terminator included.
      rest.push(...args.slice(i));
      break;
    }
    // Ours too, and likewise never Claude's: the remote-terminal opt-in, and
    // its explicit off. Neither: the machine default (src/terminal/default.ts).
    if (arg === "--remote-terminal") {
      terminalOn = true;
      continue;
    }
    if (arg === "--no-remote-terminal") {
      terminalOff = true;
      continue;
    }
    if (arg === "--detach") continue;
    // The person's consent to the launch warnings (launch_consent.ts). Ours,
    // never Claude's.
    if (arg === "--accept-launch-warnings") {
      acceptLaunchWarnings = true;
      continue;
    }
    if (arg === "--json" && detach) {
      json = true;
      continue;
    }
    const next = args[i + 1];
    if (arg === "--session" && next !== undefined) {
      session = next;
      i++;
      continue;
    }
    if (arg !== undefined) rest.push(arg);
  }
  const remoteTerminal = terminalOn ? true : terminalOff ? false : undefined;
  return {
    ...(session === undefined ? {} : { session }),
    ...(remoteTerminal === undefined ? {} : { remoteTerminal }),
    ...(terminalOn && terminalOff ? { error: "--remote-terminal and --no-remote-terminal cannot be used together" } : {}),
    ...(detach ? { detach: true as const } : {}),
    ...(acceptLaunchWarnings ? { acceptLaunchWarnings: true as const } : {}),
    ...(json ? { json: true as const } : {}),
    rest,
  };
}

/**
 * The only options `suite init` parses. Everything else the CLI takes is a
 * verb, deliberately: an option surface is a thing to keep compatible forever.
 */
export function parseInitOptions(args: string[]): {
  checkout?: string;
  tokenFromEnv?: string;
  noSupervisor?: boolean;
  dir?: string;
  fromMcpJson?: boolean;
} {
  const out: { checkout?: string; tokenFromEnv?: string; noSupervisor?: boolean; dir?: string; fromMcpJson?: boolean } = {};
  for (let i = 0; i < args.length; i++) {
    const next = args[i + 1];
    if (args[i] === "--checkout" && next !== undefined) out.checkout = next;
    if (args[i] === "--token-from-env" && next !== undefined) out.tokenFromEnv = next;
    // Opting OUT. Installing the watchdog is the default; see InitOptions.
    if (args[i] === "--no-supervisor") out.noSupervisor = true;
    // The agent folder this connection is for. Default: the working directory.
    if (args[i] === "--dir" && next !== undefined) out.dir = next;
    // Adopt <dir>/.mcp.json: the token never passes through argv or a terminal.
    if (args[i] === "--from-mcp-json") out.fromMcpJson = true;
  }
  return out;
}

export function usage(): string {
  return [
    "",
    row(CLI_NAME, VERSION),
    "",
    row("init", "connect THIS agent folder to a Burrow install (url, runtime id, token, watchdog)"),
    row("", "--dir PATH: the agent folder (default: here); --from-mcp-json: adopt PATH/.mcp.json"),
    row("", "--burrow-url URL --runtime-id ID --token-ref REF [--keychain-service S] --json: no prompts (README)"),
    row("claude", "set up Claude Code for Burrow in this folder if needed, then run it in a persistent session"),
    row("", "--remote-terminal: let the owner open this session from the web (default: this machine's"),
    row("", "`remote-terminal default`, off unless set; read-only until switched, and read-write is a shell as you)"),
    row("", "--no-remote-terminal: off for this launch, whatever the machine default"),
    row("", "--detach [--json]: start (or keep) the session without attaching, never prompting"),
    row("", "--accept-launch-warnings: with --detach, answer Claude Code's bypass and dev-channels screens (the person agreed)"),
    row("claude new", "force a new session"),
    row("deepseek", "run a DeepSeek Harness agent federated into Burrow"),
    row("hermes", "stamp a Hermes agent root and run its gateway (--stamp-only, --detach --json: JSON contracts)"),
    row("", "--remote-terminal / --no-remote-terminal: as for claude, for the burrow-<name> session (kept across restarts and restore)"),
    row("openclaw", "stamp an OpenClaw agent root and run its gateway (--stamp-only: JSON contract)"),
    row("codex", "run a Codex agent through codex app-server, federated into Burrow, in a persistent session"),
    row("", "--root DIR --detach [--json]: start (or keep) the session without attaching, never prompting"),
    row("", "--remote-terminal / --no-remote-terminal: as for claude, for the burrow-<agent> session"),
    row("pi", "run the managed openai_compatible agent (pi over RPC) under the agent host: --no-session"),
    row("doctor", "diagnose a broken setup"),
    row("status", "show every agent folder, session state and stamped agents (kind, root, live/stale, last verdict)"),
    row("", "--json [--dir PATH]: one JSON document on stdout (see README, Status contract)"),
    row("watch", "recover halted agent sessions (--dry-run, --once, --interval N, --force SESSION, --host-only)"),
    row("config-access", "let the Burrow install edit THIS agent's config files: [DIR] off|owner|admins"),
    row("remote-terminal", "default [on|off]: this machine's remote-terminal default (no argument: show it and its file)"),
    row("", "off also switches off every folder not launched with --remote-terminal"),
    row("pane-status", "one agent session's state as JSON, for a supervisor (--session NAME, --answer)"),
    row("restore", "bring recorded agents back up (--adopt, --dry-run, --forget NAME)"),
    row("update", `install the latest ${CLI_NAME} CLI`),
    row("secret", "put|delete --keychain-service S --item NAME: write a keychain item (the value on stdin only)"),
    row("harness", "which harnesses are installed and logged in (--json [--root DIR] [--for-app]); install claude --yes"),
    row("login", "run claude's or codex's OWN sign-in (claude|codex [--root DIR] --json --no-browser): NDJSON events"),
    row("channel-run", "-- COMMAND...: run the Claude channel server and record its connection state (written by init)"),
    row("tools-ready", "does Burrow list this agent folder's tools, as one JSON line; --wait: until it does (for a supervisor)"),
    row("consent", "show or record consent to Claude Code's launch warnings ([--root DIR] [--grant|--withhold] [--json])"),
    "",
    nextCommand(`${CLI_NAME} init`),
  ].join("\n");
}

/**
 * Whether this invocation runs the one-shot state migration (migrate.ts).
 *
 * NOT for the invocations a machine reads: `--version` and `--help` (install.sh
 * reads the version), `update` (it replaces the library mid-run), the
 * `pane-status` and `tools-ready` names core's agent-host calls, and every `--stamp-only` (one
 * JSON document, read by agent-host). Those keep stdout byte-identical to 0.8
 * and touch nothing on disk; before the migration has run they resolve the old
 * paths (migrate.ts entryPath). An unknown verb only prints an error.
 */
export function shouldMigrate(argv: string[]): boolean {
  const head = argv[0];
  if (head === undefined) return false;
  if (head === "--version" || head === "-V" || head === "--help" || head === "-h") return false;
  // `channel-run` sits on Claude Code's MCP stdio stream: it touches nothing but its state file.
  if (head === "update" || head === "pane-status" || head === "channel-run" || head === "tools-ready") return false;
  const { verb, args } = parse(argv);
  if (verb === null) return false;
  if (verb === "hermes" && hermesStampOnly(args)) return false;
  if (verb === "openclaw" && openclawStampOnly(args)) return false;
  return true;
}

export async function run(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  migrateDeps: () => MigrateDeps = () => liveMigrateDeps(env),
): Promise<number> {
  // Before dispatch, so every verb below reads burrow paths. stderr only.
  if (shouldMigrate(argv)) migrateLegacyState(migrateDeps());
  if (argv[0] === "--version" || argv[0] === "-V") {
    console.log(VERSION);
    return 0;
  }
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    console.log(usage());
    return 0;
  }
  const { verb } = parse(argv);
  if (verb === null) {
    console.error(`${CLI_NAME}: unknown command "${argv[0]}"`);
    console.error(`run: ${CLI_NAME} --help`);
    return 2;
  }
  if (verb === "init" && isNonInteractiveInit(argv.slice(1))) {
    const home = env.HOME ?? "";
    const wantsWatchdog = !argv.includes("--no-supervisor") && home !== "";
    return runInitRef(argv.slice(1), liveInitRefDeps(env, wantsWatchdog ? liveSupervisorIo() : undefined));
  }
  if (verb === "channel-run") return runChannelRun(argv.slice(1), liveChannelRunDeps(env));
  if (verb === "tools-ready") return runToolsReady(argv.slice(1), liveToolsReadyDeps(env));
  if (verb === "secret") return runSecret(argv.slice(1));
  if (verb === "consent") return runConsent(argv.slice(1), liveConsentDeps(env));
  if (verb === "harness") return runHarness(argv.slice(1), liveHarnessDeps(env));
  if (verb === "login") return runLogin(argv.slice(1), liveLoginDeps(env));
  if (verb === "init") {
    const { exitCode } = await runInit(liveDeps(ttyPrompter()), parseInitOptions(argv.slice(1)));
    return exitCode;
  }
  if (verb === "claude" || verb === "claude new") {
    // Everything after the verb is Claude's, verbatim, EXCEPT `--session NAME`
    // before a `--`. That one flag is ours; see parseClaudeOptions.
    const { args } = parse(argv);
    const { session, rest, remoteTerminal, detach, json, acceptLaunchWarnings, error } = parseClaudeOptions(args);
    if (error !== undefined) {
      console.error(`${CLI_NAME} ${verb}: ${error}`);
      return 2;
    }
    const go = async (emitJson?: (text: string) => void): Promise<number> => {
      const deps = await liveClaudeDeps(env, ttyPrompter(), { json: json === true });
      return runClaude(emitJson === undefined ? deps : { ...deps, emitJson }, {
        userArgs: rest,
        ...(remoteTerminal === undefined ? {} : { remoteTerminal }),
        force: verb === "claude new",
        explicitSession: session,
        detach: detach === true,
        json: json === true,
        acceptLaunchWarnings: acceptLaunchWarnings === true,
      });
    };
    // `--detach --json`: ONE document on stdout, whatever a writer prints.
    return json === true ? divertStdout(async (io) => go(io.stdout)) : go();
  }
  if (verb === "deepseek") {
    // Ours: `--root DIR` before a `--`. Everything else reaches dsh verbatim.
    const { args } = parse(argv);
    return runDeepseek(args, liveDeepseekDeps());
  }
  if (verb === "hermes") {
    // Ours up to `--`; everything after it reaches `hermes gateway run`.
    const { args } = parse(argv);
    // `--detach --json`: ONE document on stdout, whatever a writer prints.
    if (hermesDetachJson(args)) return divertStdout(async (io) => runHermes(args, { ...liveHermesDeps(), stdout: io.stdout }));
    return runHermes(args, liveHermesDeps());
  }
  if (verb === "openclaw") {
    // Ours up to `--`; everything after it reaches `openclaw gateway run`.
    const { args } = parse(argv);
    return runOpenclaw(args, liveOpenclawDeps());
  }
  if (verb === "codex") {
    // Ours entirely: --root, --no-session, --approvals, --sandbox, --codex-home, --codex.
    const { args } = parse(argv);
    // `--detach --json`: ONE document on stdout, whatever a writer prints.
    if (args.includes("--detach") && args.includes("--json")) {
      return divertStdout(async (io) => runCodex(args, { ...liveCodexDeps(), emitJson: io.stdout }));
    }
    return runCodex(args, liveCodexDeps());
  }
  if (verb === "pi") {
    // Ours entirely: --no-session, --root, --base-url, --model, --pi, --sandbox-exec, --socket-dir, ...
    const { args } = parse(argv);
    return runPi(args, livePiDeps());
  }
  if (verb === "watch") {
    const { args } = parse(argv);
    const opts = parseWatchArgs(args);
    const deps = liveWatchDeps();

    // --host-only is a long-running host and nothing else: no forced
    // recovery and no single sweep, both of which exist to type into a pane.
    if (opts.hostOnly && (opts.force !== undefined || opts.once)) {
      console.error(`${CLI_NAME} watch: --host-only cannot be combined with --force or --once`);
      return 2;
    }

    // Forced recovery: prove the clear + reorient path on demand.
    if (opts.force) {
      const base = {
        apply: opts.apply,
        config: (await readConfig()) ?? emptyConfig(),
        auth: telemetryAuth(),
        host: hostname(),
        home: process.env.HOME ?? "",
      };
      const res = await forceRecover(deps, base, opts.force);
      console.log(`${CLI_NAME} watch: ${opts.force}: ${res.reason}`);
      if (res.prompt) console.log(`--- reorientation sent ---\n${res.prompt}`);
      return res.recovered || !opts.apply ? 0 : 1;
    }

    // Self-installing: typing `suite watch` leaves behind a service that
    // outlives the terminal, rather than a loop that dies with it. The daemon
    // it installs is marked so it does not reinstall itself on every restart.
    if (shouldSelfInstall(opts, process.env)) {
      const home = process.env.HOME ?? "";
      // A unit that names a missing executable restarts forever and logs
      // nothing useful, so no burrow executable means no unit: say so, stop.
      let binary: string;
      try {
        binary = resolveSelfBinary(process.env, process.argv);
      } catch (error) {
        console.error(`${CLI_NAME} watch: not installing the watch service: ${(error as Error).message}`);
        return 1;
      }
      const plan = supervisorPlan({
        platform: process.platform,
        home,
        binary,
        inheritedPath: process.env.PATH,
        inheritedLocale: process.env.LANG ?? process.env.LC_ALL,
        intervalSeconds: opts.intervalSeconds,
      });
      const res = await installSupervisor(liveSupervisorIo(), plan);
      console.log(
        res.installed
          ? `${CLI_NAME} watch: running as ${res.summary} — nothing further to set up`
          : `${CLI_NAME} watch: ${res.summary}`,
      );
      // One sweep now, so the operator sees the current state immediately
      // rather than waiting a full interval to learn it works.
      await runWatch(deps, {
        apply: opts.apply,
        config: (await readConfig()) ?? emptyConfig(),
        auth: telemetryAuth(),
        host: hostname(),
        home,
      });
      return res.installed ? 0 : 1;
    }
    const config = (await readConfig()) ?? emptyConfig();
    const base = {
      apply: opts.apply,
      config,
      auth: telemetryAuth(),
      host: hostname(),
      home: process.env.HOME ?? "",
    };
    if (opts.once) {
      await runWatch(deps, base);
      return 0;
    }
    // Long-running: a halt is permanent until something acts, so a missed pass
    // costs latency rather than correctness. Errors are logged and the loop
    // continues; exiting would leave every later halt unattended.
    const host = new HostManager(liveHostDeps(process.env, (line) => console.error(`${CLI_NAME} watch: ${line}`)));
    for (;;) {
      try {
        await watchPass(host, deps, base, opts.hostOnly);
      } catch (err) {
        console.error(`${CLI_NAME} watch: pass failed: ${(err as Error).message}`);
      }
      // Bounded by construction. On macOS this is the ONLY memory bound, since
      // launchd has no MemoryMax; the supervisor restarts us clean.
      const over = overCeiling(process.memoryUsage().rss);
      if (over) {
        console.error(`${CLI_NAME} watch: exiting for a clean restart — ${over}`);
        return 1;
      }
      await deps.sleep(opts.intervalSeconds * 1000);
    }
  }
  if (verb === "remote-terminal") {
    const { args } = parse(argv);
    return runRemoteTerminalDefault(env, args, { out: (l) => console.log(l), err: (l) => console.error(l) }, CLI_NAME);
  }
  if (verb === "config-access") {
    const { args } = parse(argv);
    const value = args[args.length - 1];
    const dirArg = args.length > 1 ? args[0] : ".";
    const access = value === undefined ? null : parseAccess(value);
    if (access === null) {
      console.error(`${CLI_NAME} config-access: pass off, owner or admins (optionally after the agent folder)`);
      return 2;
    }
    const res = setConfigAccess(process.env, dirArg as string, access);
    if (!res.ok) {
      console.error(`${CLI_NAME} config-access: ${res.reason}`);
      return 1;
    }
    console.log(
      access === "off"
        ? `${CLI_NAME} config-access: off. The Burrow install cannot read or edit this agent's config files.`
        : `${CLI_NAME} config-access: ${access}. \`${CLI_NAME} watch\` opens the connection on its next pass.`,
    );
    return 0;
  }
  if (verb === "restore") {
    const { args } = parse(argv);
    const i = args.indexOf("--forget");
    const forget = i === -1 ? undefined : args[i + 1];
    const res = await runRestore(
      {
        ...liveRestoreDeps(),
        wire: restoreWirer(process.env, (line) => console.error(`${CLI_NAME} restore: ${line}`)),
        watcher: liveWatcherDeps(),
      },
      process.env.HOME ?? "",
      {
        apply: !args.includes("--dry-run"),
        forget,
        adopt: args.includes("--adopt"),
      },
    );
    // Failing to restore an agent is a real failure; a fully-skipped run on a
    // healthy box is a success, which is what makes this safe to run at boot.
    return res.failed.length > 0 ? 1 : 0;
  }
  if (verb === "pane-status") {
    const { args } = parse(argv);
    return runPaneStatus(livePaneStatusDeps(), args);
  }
  if (verb === "update") return runUpdate(liveUpdateDeps());
  if (verb === "doctor") return runDoctor({ ...(await liveDoctorDeps()), watcher: liveWatcherDeps() });
  const statusArgs = parseStatusArgs(argv.slice(1));
  if (statusArgs.json) {
    // ONE document on stdout; every other write is diverted to stderr.
    return divertStdout(async (io) => {
      const dir = resolvePath(process.cwd(), statusArgs.dir ?? ".");
      const input = liveStatusJsonInput(process.env, dir, liveTmuxDeps(process.env), liveWatcherDeps());
      const doc = await statusDocument(input);
      io.stdout(renderStatusDocument(doc));
      io.stderr(`${CLI_NAME} status: ${doc.agents.length} agents\n`);
      if (input.legacy !== null) io.stderr(`${legacyLine(input.legacy)}\n`);
      return 0;
    });
  }
  return runStatus(await liveStatusDeps(process.env, liveWatcherDeps()));
}

if (import.meta.main) {
  process.exit(await run(process.argv.slice(2)));
}
