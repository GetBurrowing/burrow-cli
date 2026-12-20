/**
 * `suite restore` — bring recorded agents back up.
 *
 * Safe to run at any time: it starts only sessions that are absent, so on a
 * healthy box it does nothing at all. That property is what lets it be both the
 * boot action and something an operator can run by hand without thinking about
 * whether it is a good moment.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  type RosterEntry,
  type RunningSession,
  adoptEntries,
  bareGatewayKind,
  forgetEntry,
  parseRoster,
  restorePlan,
  rosterPath,
  serializeRoster,
  stampRelaunchKind,
  upsertEntry,
} from "../roster.ts";
import {
  CONTINUE_WRAPPER_NAME,
  LEGACY_SESSION_PREFIX,
  type TmuxDeps,
  currentPrefixName,
  descendants,
  hasOwnPrefix,
  isContinueWrapper,
  liveTmuxDeps,
  looksLikeAgent,
  parsePanes,
  parseProcesses,
} from "../tmux.ts";
import { resolveTmux } from "../halt.ts";
import { runsUnmanagedCli } from "../migrate.ts";
import { answerLaunchDialogs, liveDialogIo, type AnswerResult, type DialogIo } from "../claude_dialogs.ts";
import { CLI_NAME } from "../version.ts";
import { isLegacyContinueWrapper, renamedLaunchArgv } from "../legacy_names.ts";
import { CHANNEL_SERVER } from "./init.ts";
import { launchRemoteTerminal } from "../terminal/host.ts";
import { readAgentRecordExact } from "../agent_connections.ts";
import { healWatcher, type WatcherDeps } from "../supervisor.ts";

export interface RestoreDeps {
  tmux: TmuxDeps;
  readRoster(path: string): string | null;
  writeRoster(path: string, contents: string): void;
  now(): Date;
  log(line: string): void;
  /**
   * Answers Claude Code's pre-launch dialogs in each restored `claude` session.
   * Optional: a caller that supplies nothing answers nothing (the tests).
   */
  dialogs?: DialogIo;
  /**
   * Puts a recorded `claude` agent's MCP entries right from its folder's saved
   * connection before the replay, as `suite claude` would (claude.ts
   * restoreWirer). Null to go ahead; an exit code to leave that agent down.
   * Optional: a caller that supplies nothing replays unchecked.
   */
  wire?(entry: RosterEntry): Promise<number | null>;
  /**
   * Makes a started entry's folder's remote-terminal opt-in match the entry:
   * on for an entry launched with `--remote-terminal`, off for one launched
   * with `--no-remote-terminal`, and the machine default for one with neither
   * (as a plain launch does). Returns a note for the log, or null.
   * Optional: a caller that supplies nothing leaves the opt-in alone.
   */
  remoteTerminal?(entry: RosterEntry): string | null;
  /**
   * 0.29.0: whether a folder's agent is JOINED to the person's own Hermes
   * (`burrow hermes --join`). Its gateway is theirs: restore never starts it,
   * even from a roster entry left over from before the join. Default: the
   * folder's agent record says `mode: joined`.
   */
  joined?(cwd: string): boolean;
  /**
   * The watchdog check ({@link healWatcher}): when the LOADED burrow-watch job
   * is not the unit on disk under `home` (paths into a deleted temp HOME, dead
   * with a non-zero exit, or not loaded), restore reloads the on-disk unit and
   * says so in one line. INJECTED, never built here: only cli.ts passes the
   * live service manager, so a test or a reviewer drives
   * this with a fake `capture`/`run` and nothing is spawned. Optional: absent,
   * restore does not look at the watchdog. Goes through activationAllowed
   * first: a HOME that is not this account's heals nothing.
   */
  watcher?: WatcherDeps;
}

export function liveRestoreDeps(env = process.env): RestoreDeps {
  return {
    tmux: liveTmuxDeps(env),
    readRoster: (p) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return null;
      }
    },
    writeRoster: (p, contents) => {
      mkdirSync(p.slice(0, p.lastIndexOf("/")), { recursive: true });
      writeFileSync(p, contents);
    },
    now: () => new Date(),
    log: (line) => console.log(`${CLI_NAME} restore: ${line}`),
    dialogs: liveDialogIo(liveTmuxDeps(env), env.HOME ?? "", (line) => console.log(`${CLI_NAME} restore: ${line}`)),
    // Tri-state: an entry with no flag follows the machine default again.
    remoteTerminal: (entry) => launchRemoteTerminal(env, entry.cwd, entry.session, entry.remoteTerminal),
  };
}

/** Read the roster, tolerating absence — an empty roster is not an error. */
export function loadRoster(deps: RestoreDeps, home: string): RosterEntry[] {
  const text = deps.readRoster(rosterPath(home));
  return text === null ? [] : parseRoster(text);
}

/**
 * Record a launch. Called by the verbs that create sessions, so the roster is
 * a by-product of normal use rather than something an operator maintains — a
 * list that has to be curated by hand is a list that is wrong when it matters.
 */
export function recordLaunch(
  deps: RestoreDeps,
  home: string,
  entry: Omit<RosterEntry, "recordedAt">,
): void {
  try {
    const next = upsertEntry(loadRoster(deps, home), {
      ...entry,
      recordedAt: deps.now().toISOString(),
    });
    deps.writeRoster(rosterPath(home), serializeRoster(next));
  } catch {
    // Never let bookkeeping stop an agent from starting.
  }
}

/**
 * Set the tri-state `remoteTerminal` flag on `session`'s existing roster entry,
 * for a launch that attached to a running session instead of recording a new
 * one: `true` or `false` is written, `undefined` (a plain launch) removes the
 * key so the entry follows the machine default. No entry, no change. Never
 * throws.
 */
export function recordLaunchTerminal(deps: RestoreDeps, home: string, session: string, value: boolean | undefined): void {
  try {
    const entries = loadRoster(deps, home);
    const at = entries.findIndex((e) => e.session === session);
    if (at === -1 || entries[at]!.remoteTerminal === value) return;
    const { remoteTerminal: _old, ...rest } = entries[at]!;
    entries[at] = value === undefined ? rest : { ...rest, remoteTerminal: value };
    deps.writeRoster(rosterPath(home), serializeRoster(entries));
  } catch {
    // Never let bookkeeping stop an agent from starting.
  }
}

/** Session names tmux currently knows about. */
export async function liveSessions(deps: RestoreDeps): Promise<string[]> {
  const res = await deps.tmux.run([
    resolveTmux(deps.tmux.which),
    "list-panes",
    "-a",
    "-F",
    "#{session_name}\t#{pane_pid}\t#{pane_current_command}",
  ]);
  return [...new Set(parsePanes(res.stdout).map((p) => p.session))];
}

/**
 * Discover running agent sessions and the command inside each pane.
 *
 * The pane's own `pane_current_command` names the shell, not the agent — the
 * agent is a CHILD of it — so the process table is walked for a descendant that
 * looks like an agent. This is the same trap `detectState` documents.
 */
export async function runningSessions(
  deps: RestoreDeps,
  owns: (session: string) => boolean = hasOwnPrefix,
): Promise<RunningSession[]> {
  const tmux = resolveTmux(deps.tmux.which);
  const panes = await deps.tmux.run([
    tmux,
    "list-panes",
    "-a",
    "-F",
    // START path first, CURRENT path only as a fallback.
    //
    // Two reasons, and the second is why adoption silently found nothing on a
    // real host. (1) The roster records where an agent was STARTED, which is
    // what `-c` must replay; `pane_current_path` is wherever that pane's shell
    // has since cd'd to, so replaying it would resurrect the agent in a
    // directory it merely wandered into. (2) On macOS `pane_current_path` came
    // back EMPTY for every pane — tmux could not read the process's cwd, the
    // agents living on an external volume — while `pane_start_path` was
    // populated. The old code skipped any pane with no cwd and then reported
    // "no unrecorded agent sessions found", which reads as "nothing to do"
    // and was in fact "I could not see two live agents I own".
    "#{session_name}\t#{pane_pid}\t#{pane_start_path}\t#{pane_current_path}",
  ]);
  // FOUR columns, because that is what `parseProcesses` parses. This read
  // `pid=,ppid=,args=` and the mismatch was silent in the worst direction: the
  // parser's `(\S+)` group ate argv[0], so every adopted agent was recorded
  // WITHOUT the program name — `tmux new-session … -c <cwd> --dangerously-…`.
  // `looksLikeAgent` still matched (comm === "claude"), so adoption reported
  // success and the roster looked entirely plausible, while replaying it gave
  // `command new-session: invalid flag --` and no session at all. Two agents on
  // a real host were unrestorable from the day they were adopted.
  const ps = await deps.tmux.run(["ps", "-eo", "pid=,ppid=,comm=,args="]);
  const procs = parseProcesses(ps.stdout);
  const out: RunningSession[] = [];
  const seen = new Set<string>();
  for (const line of panes.stdout.split("\n")) {
    const [session, pid, startPath, currentPath] = line.split("\t");
    if (!session || !pid || seen.has(session)) continue;
    seen.add(session);
    const cwd = (startPath ?? "").trim() || (currentPath ?? "").trim();
    if (cwd === "") {
      // NEVER a silent skip for a session we own. A pane whose directory we
      // cannot read is exactly the case that must be said out loud, because
      // the alternative is a sweep that reports success having seen nothing.
      if (owns(session)) {
        deps.log(
          `${session}: cannot determine its working directory (tmux reported neither a start nor a current path) — not adopted`,
        );
      }
      continue;
    }
    // The `suite claude` fallback shell is skipped: its args are a shell script
    // plus positional arguments, and splitting them on whitespace (below) would
    // record a command that cannot be replayed. The claude process under it is
    // what gets adopted, exactly as for a pane that runs claude directly.
    const kids = descendants(procs, [Number(pid)]).filter((k) => !isContinueWrapper(k) && !isLegacyContinueWrapper(k.args));
    // The stamp relaunch first: it is the pane's own process in a `suite
    // hermes` / `suite openclaw` session, and the command that re-creates it.
    // Its gateway child is only a fallback, for a gateway started by hand.
    const argvOf = (k: { args: string }) => k.args.split(/\s+/).filter((a) => a !== "");
    const agent =
      kids.find((k) => stampRelaunchKind(argvOf(k)) !== null) ??
      kids.find((k) => looksLikeAgent(k)) ??
      kids.find((k) => bareGatewayKind(argvOf(k)) !== null) ??
      kids.find((k) => k.args.includes("dsh"));
    if (!agent) continue;
    out.push({ session, cwd, argv: agent.args.split(/\s+/).filter((a) => a !== "") });
  }
  return out;
}

/**
 * The roster entry a DEAD legacy-prefixed entry is relaunched as: `suite-X`
 * becomes `burrow-X`, in its `session` field and in the `-s` argument of its
 * recorded command, and nothing else changes. Null when the entry keeps its
 * name: it is not `suite-`-prefixed, or it runs a dev checkout's cli.ts, whose
 * name an outside watchdog checks (a renamed `suite-oddjob` reads as a dead
 * Oddjob to oddjob-watchdog.service, which starts a duplicate).
 */
export function relaunchRename(entry: RosterEntry, env: Record<string, string | undefined>): RosterEntry | null {
  if (!entry.session.startsWith(`${LEGACY_SESSION_PREFIX}-`)) return null;
  if (runsUnmanagedCli(entry.command, env)) return null;
  const session = currentPrefixName(entry.session);
  const command = [...entry.command];
  const s = command.indexOf("-s");
  if (s !== -1 && command[s + 1] === entry.session) command[s + 1] = session;
  return { ...entry, session, command };
}

/**
 * The roster entry a `claude` entry recorded before 0.11.0 is replayed as: its
 * `server:suite-channel` flag value and `suite-claude-continue` wrapper name
 * replaced by today's, and nothing else changed. Null when nothing changes.
 *
 * Replayed as recorded, the old flag would name a channel server the 0.11.0
 * start (restoreWirer, which runs first) has just renamed, and the agent would
 * come up without its channel.
 */
export function relaunchArgvRename(entry: RosterEntry): RosterEntry | null {
  if (entry.kind !== "claude") return null;
  const command = renamedLaunchArgv(entry.command, `server:${CHANNEL_SERVER}`, CONTINUE_WRAPPER_NAME);
  return command.every((a, i) => a === entry.command[i]) ? null : { ...entry, command };
}

export interface RestoreResult {
  started: string[];
  skipped: string[];
  failed: string[];
  adopted?: string[];
}

export async function runRestore(
  deps: RestoreDeps,
  home: string,
  opts: { apply: boolean; forget?: string; adopt?: boolean } = { apply: true },
): Promise<RestoreResult> {
  if (opts.adopt) {
    const existing = loadRoster(deps, home);
    const found = adoptEntries(await runningSessions(deps), existing, deps.now().toISOString());
    if (found.length === 0) {
      deps.log("no unrecorded agent sessions found");
      return { started: [], skipped: [], failed: [], adopted: [] };
    }
    deps.writeRoster(rosterPath(home), serializeRoster([...existing, ...found]));
    for (const e of found) deps.log(`adopted ${e.session} (${e.cwd})`);
    return { started: [], skipped: [], failed: [], adopted: found.map((e) => e.session) };
  }

  if (opts.forget) {
    const next = forgetEntry(loadRoster(deps, home), opts.forget);
    deps.writeRoster(rosterPath(home), serializeRoster(next));
    deps.log(`forgot ${opts.forget}`);
    return { started: [], skipped: [], failed: [] };
  }

  // The watchdog first: it is what keeps the agents below alive, and it is
  // independent of whether any are recorded.
  if (deps.watcher !== undefined) await healWatcher({ ...deps.watcher, home }, deps.log, { apply: opts.apply });

  const all = loadRoster(deps, home);
  if (all.length === 0) {
    deps.log("no agents recorded — nothing to restore");
    return { started: [], skipped: [], failed: [] };
  }
  // A JOINED agent rides the person's own Hermes gateway: never started here.
  const isJoined = deps.joined ?? ((cwd: string) => readAgentRecordExact({ ...deps.tmux.env, HOME: home }, cwd)?.record.mode === "joined");
  const joinedSkips = all.filter((e) => isJoined(e.cwd));
  const entries = all.filter((e) => !joinedSkips.includes(e));

  const live = await liveSessions(deps);
  const result: RestoreResult = { started: [], skipped: [], failed: [] };
  for (const e of joinedSkips) {
    result.skipped.push(e.session);
    deps.log(`${e.session}: skipped — joined to your own Hermes; its gateway is yours, and ${CLI_NAME} never starts it`);
  }
  const plan = restorePlan(entries, live);

  // A DEAD `suite-` entry comes back as `burrow-` (relaunchRename), and a dead
  // claude entry recorded before 0.11.0 with today's channel flag and wrapper
  // name (relaunchArgvRename). Every
  // rename is applied in ONE roster write, before any replay, so the roster
  // never names a session that is about to be created under another name. An
  // entry whose burrow name already has its own roster entry is superseded by
  // it and dropped, so the agent is not started twice. A dry run writes nothing.
  const env = { ...deps.tmux.env, HOME: home };
  const recorded = new Set(entries.map((e) => e.session));
  const renamed = new Map<RosterEntry, RosterEntry | "superseded">();
  for (const d of plan) {
    if (d.action !== "start") continue;
    const named = relaunchRename(d.entry, env);
    if (named !== null && recorded.has(named.session)) {
      renamed.set(d.entry, "superseded");
      continue;
    }
    const next = relaunchArgvRename(named ?? d.entry) ?? named;
    if (next === null) continue;
    renamed.set(d.entry, next);
  }
  if (opts.apply && renamed.size > 0) {
    const rewritten: RosterEntry[] = [];
    // Every entry, the skipped joined ones included: a rename pass never drops one.
    for (const e of all) {
      const r = renamed.get(e);
      if (r === "superseded") continue;
      rewritten.push(r ?? e);
    }
    deps.writeRoster(rosterPath(home), serializeRoster(rewritten));
  }
  const tmux = resolveTmux(deps.tmux.which);
  // One poll per restored Claude session, all running at once: at boot every
  // agent comes up together, and answering them one after another would make
  // the last one wait for all the others' windows.
  const answering: Promise<AnswerResult>[] = [];

  for (const { entry: recordedEntry, action, reason } of plan) {
    if (action === "skip") {
      result.skipped.push(recordedEntry.session);
      deps.log(`${recordedEntry.session}: skipped — ${reason}`);
      continue;
    }
    const r = renamed.get(recordedEntry);
    if (r === "superseded") {
      result.skipped.push(recordedEntry.session);
      deps.log(`${recordedEntry.session}: skipped — superseded by ${currentPrefixName(recordedEntry.session)}${opts.apply ? "; dropped from the roster" : ""}`);
      continue;
    }
    const entry = r ?? recordedEntry;
    const renamedSession = entry.session !== recordedEntry.session;
    const as = renamedSession ? ` as ${entry.session}` : "";
    if (!opts.apply) {
      deps.log(`${recordedEntry.session}: would start${as} (${reason})`);
      result.started.push(entry.session);
      continue;
    }
    // The recorded pane runs `claude` itself, not `suite claude`, so the replay
    // alone never compares the folder's entries to its saved connection. Do
    // that first, or a cross-wired folder comes back as the wrong runtime.
    if (entry.kind === "claude" && deps.wire !== undefined) {
      const code = await deps.wire(entry);
      if (code !== null) {
        result.failed.push(entry.session);
        deps.log(`${entry.session}: FAILED — could not check its Burrow wiring (exit ${code}); not started`);
        continue;
      }
    }
    // Replay verbatim; only the tmux binary is re-resolved, since its path can
    // differ from the machine state at record time.
    const argv = [tmux, ...entry.command.slice(1)];
    const { exitCode, stderr } = await deps.tmux.run(argv);
    if (exitCode === 0) {
      result.started.push(entry.session);
      deps.log(`${entry.session}: started in ${entry.cwd}${renamedSession ? ` (recorded as ${recordedEntry.session})` : ""}`);
      const terminalNote = deps.remoteTerminal?.(entry) ?? null;
      if (terminalNote !== null) deps.log(`${entry.session}: ${terminalNote}`);
      if (entry.kind === "claude" && deps.dialogs !== undefined) {
        answering.push(answerLaunchDialogs(deps.dialogs, { session: entry.session, cwd: entry.cwd, home }));
      }
    } else {
      result.failed.push(entry.session);
      deps.log(`${entry.session}: FAILED — ${stderr.trim().slice(0, 160)}`);
    }
  }
  await Promise.all(answering);
  return result;
}
