/**
 * `suite claude` — run Claude Code inside a persistent tmux session.
 *
 * WHY THE WRAPPER EXISTS AT ALL. Channel plugins must be on Anthropic's
 * allowlist to load normally; until this one is approved, every session needs
 * `--dangerously-load-development-channels server:burrow-channel`. The wrapper
 * injects it so that when the plugin IS allowlisted the flag disappears from
 * one place and nobody's muscle memory changes.
 *
 * Three rules carry the module:
 *
 *  1. PASSTHROUGH IS TOTAL. The wrapper parses the verb `new` and a single
 *     leading `--`, and nothing else. Every remaining argument reaches Claude
 *     verbatim and in order, after the injected flag — including `--resume`,
 *     `--version`, `-p`, arguments that look like wrapper flags, arguments
 *     containing spaces or quotes, and `$HOME`, which is never expanded because
 *     nothing here goes near a shell. See {@link agentArgv}.
 *  2. COMPOSITION GOES THROUGH STAGE 4. Every tmux argv is built by
 *     `src/tmux.ts` ({@link composeNewSession}, {@link attachArgv}, …). There is
 *     deliberately no second composition path here: quoting bugs are what a
 *     second path produces.
 *  3. NOTHING SILENT. A STALE session is named before it is recycled, a missing
 *     tmux is warned about by stage 4, and the `dangerously` flag is announced
 *     once per machine — see {@link NOTICE_BODY}.
 */
import { SESSION_ENV, channelKey, channelRecordPath, channelStatus, pidAlive, readChannelRecord, type ChannelStatus } from "../channel_state.ts";
import { fingerprintKey, fingerprintKeyPath, tokenFingerprint, tokenRestartDecision } from "../token_fingerprint.ts";
import { launchRemoteTerminal } from "../terminal/host.ts";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { SuiteConfig } from "../config.ts";
import { agentConfig, agentConfigFor, agentConfigPath, canonicalDir, readAgentConnection } from "../agent_connections.ts";
import { resolveTmux } from "../halt.ts";
import { configPath, statePath } from "../paths.ts";
import { createStore, spawnWithSecrets, ttyPrompter, type CredentialStore, type Prompter } from "../secrets.ts";
import { ensureConnection, ensureToken, loadSavedSecrets } from "../connection.ts";
import {
  conflictLines,
  ensureClaudeWiring,
  hasPending,
  localEntries,
  needsRegistration,
  pendingClaudeRenames,
  planMcp,
  renameClaudeNames,
  type PendingRenames,
} from "../claude_wiring.ts";
import { LegacyNameConflict, serverEntry } from "../legacy_names.ts";
import { type RestoreDeps, liveRestoreDeps, recordLaunch, recordLaunchTerminal } from "./restore.ts";
import type { RosterEntry } from "../roster.ts";
import { type SupervisorIo, ensureSupervision, installedBinary, liveSupervisorIo } from "../supervisor.ts";
import { CHANNEL_SERVER, TOOLS_SERVER, confirm, defaultCheckout, type InstallPlan, type Runner } from "./init.ts";
import { CLAUDE_CODE_URL } from "./doctor.ts";
import { colorEnabled } from "../ui.ts";
import { answerLaunchDialogs, liveDialogIo, sessionLogPath, type AnswerResult, type DialogIo } from "../claude_dialogs.ts";
import { launchRecordPath, readLaunchRecord, writeLaunchRecord, type LaunchRecord } from "../claude_launch.ts";
import { classifyPane, dialogCaptureArgv, exactTarget } from "../claude_dialogs.ts";
import { consentPath, launchConsentRecord, writeConsent as writeConsentFile, type ConsentRecord } from "../launch_consent.ts";
import { paneStatus, type PaneStatus } from "../claude_login.ts";
import type { HumanStep } from "../stamp_result.ts";
import type { DetachBase } from "../detach_document.ts";
import { parseTokenRef, resolveTokenRef, type TokenRef } from "../token_ref.ts";
import { TOKEN_KEY } from "../secrets.ts";
import { liveSecurityExec } from "./secret.ts";
import { authError } from "../claude_login.ts";
import { isUnattended, seedLogLine, seedOnboarding, type SeedOutcome } from "../claude_onboarding.ts";
import { claudeJsonPath } from "./init.ts";
import {
  attachArgv,
  composeNewSession,
  detectState,
  hasSessionArgv,
  killSessionArgv,
  liveTmuxDeps,
  nestingPlan,
  CONTINUE_WRAPPER_NAME,
  planLaunch,
  quoteArgv,
  sessionOptionsArgv,
  resolveLaunchSession,
  sessionCandidatesFromConfig,
  sessionNameFromConfig,
  TMUX,
  type NestingPlan,
  type SessionState,
  type TmuxDeps,
} from "../tmux.ts";
import { CLI_NAME } from "../version.ts";

/* ------------------------------------------------------------------------- */
/* 1. The argv delivered to Claude                                            */
/* ------------------------------------------------------------------------- */

export const AGENT = "claude";

/**
 * How this machine installs Claude Code, or null when we have no path we trust.
 *
 * MECHANISM, verified against https://code.claude.com/docs/en/setup on
 * 2026-08-14 (docs.claude.com redirects there): the recommended install for
 * macOS, Linux and WSL is `curl -fsSL https://claude.ai/install.sh | bash`,
 * which puts a launcher at `~/.local/bin/claude` with versions under
 * `~/.local/share/claude/versions/`. It is USER-OWNED and needs no sudo.
 *
 * DECISION — the native installer, not brew and not npm. Homebrew
 * (`brew install --cask claude-code`) and npm
 * (`npm install -g @anthropic-ai/claude-code`) both exist and both work, but
 * each covers only part of our audience and each adds a second thing that can
 * be missing. One mechanism spans macOS and Linux, so one is what we offer.
 * `sudo npm install -g` is not offered at all: the docs warn against it.
 *
 * Windows returns null — the Windows install is a different script
 * (`install.ps1` / `install.cmd`) run from a different shell, and guessing
 * which one the user is sitting in is how you print a command that cannot run.
 */
export function claudeInstallPlan(deps: Pick<ClaudeDeps, "platform">): InstallPlan | null {
  if (deps.platform !== "darwin" && deps.platform !== "linux") return null;
  return { manager: "claude.ai", argv: ["sh", "-c", "curl -fsSL https://claude.ai/install.sh | bash"] };
}

/**
 * What the installer itself needs. It fetches with curl and runs under bash;
 * on a box missing either, curl's own error is not the whole story, so we name
 * the missing tool and refuse rather than letting a pipe fail obscurely. Same
 * posture as the bun offer's precondition check in `init.ts`.
 */
export const CLAUDE_INSTALL_REQUIRED_TOOLS = ["curl", "bash"] as const;

export function missingClaudeInstallTools(deps: Pick<ClaudeDeps, "tmux">): string[] {
  return CLAUDE_INSTALL_REQUIRED_TOOLS.filter((tool) => deps.tmux.which(tool) === null);
}

/** Exit code when the agent is missing and was not installed. Non-zero, always. */
export const MISSING_AGENT_EXIT = 4;

/** The session was created and did not survive. Distinct so scripts can tell. */
export const SESSION_DIED_EXIT = 5;

/** Claude Code's Burrow wiring (plugin, MCP entries, CLAUDE.md) could not be set up. */
export const WIRING_FAILED_EXIT = 6;

/**
 * The 0.11.0 rename was refused: something holds an old name beside its new
 * one, or a second session was asked for beside a live agent that still runs
 * on the old names. Nothing was renamed and nothing was started.
 */
export const RENAME_REFUSED_EXIT = 7;

/**
 * How long to let a freshly created agent settle before judging it.
 *
 * Measured against the real failure: Claude printed its refusal and exited
 * about half a second in. A check with no wait at all reads the pane during the
 * window where every launch looks identical.
 */
export const SETTLE_MS = 1500;

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * The offer, printed BEFORE the question — so a user who declines has already
 * read it.
 *
 * LOGIN IS NOT OURS. We install a binary; we never touch anybody's
 * authentication. Saying so at the moment of the offer is the difference
 * between a tool that set you up and a tool that left you at a login screen
 * you did not expect.
 */
export function installOfferLines(plan: InstallPlan): string[] {
  return [
    `${AGENT} is not on PATH. ${CLAUDE_CODE_URL}`,
    `  ${CLI_NAME} can install it with the ${plan.manager} installer (no sudo; it lands in ~/.local/bin).`,
    `  you will still have to log in yourself: running ${AGENT} opens the browser login.`,
  ];
}

/** Said when the agent is still missing — refused, unavailable, or failed. */
export function missingAgentMessage(detail: string): string {
  return `${AGENT} is not installed: ${detail}. see ${CLAUDE_CODE_URL} — and note that logging in stays your step.`;
}

/**
 * Detect the agent; when it is absent, offer, install, and RE-DETECT.
 *
 * Returns null to mean "carry on" and an exit code to mean "stop". Nothing is
 * half-done: either `claude` answers `which` at the end of this function, or
 * the caller returns non-zero having said which thing is missing. This mirrors
 * the bun offer in `runInit` deliberately — a second style of asking would be a
 * second style to get wrong.
 *
 * NOTE it is called once, before EITHER exec path. The `-p` caller is a script
 * and reaches the direct exec without touching tmux; it must hit the same gate.
 */
export async function ensureAgent(deps: ClaudeDeps): Promise<number | null> {
  if (deps.tmux.which(AGENT) !== null) return null;

  const plan = claudeInstallPlan(deps);
  if (plan === null) {
    deps.err(missingAgentMessage(`no install path I know of for ${deps.platform}`));
    return MISSING_AGENT_EXIT;
  }

  const missing = missingClaudeInstallTools(deps);
  if (missing.length > 0) {
    // Refuse BEFORE the prompt: offering an install we already know cannot run
    // buys the user a download failure instead of an answer.
    deps.err(missingAgentMessage(`the ${plan.manager} installer needs ${missing.join(" and ")}, not on PATH`));
    return MISSING_AGENT_EXIT;
  }

  for (const line of installOfferLines(plan)) deps.out(line);
  if (!(await confirm(deps.prompter, `install ${AGENT} with the ${plan.manager} installer?`))) {
    deps.err(missingAgentMessage("declined"));
    return MISSING_AGENT_EXIT;
  }

  const r = await deps.tmux.run(plan.argv);
  if (r.exitCode !== 0) {
    deps.err(missingAgentMessage(`the ${plan.manager} installer failed: ${(r.stderr || r.stdout).trim()}`));
    return MISSING_AGENT_EXIT;
  }

  if (deps.tmux.which(AGENT) === null) {
    deps.err(missingAgentMessage("the installer reported success but it is still not on PATH"));
    return MISSING_AGENT_EXIT;
  }
  return null;
}

/**
 * The injected flag, as separate argv elements. Removed once allowlisted.
 * Its value names the channel's MCP server id, `server:burrow-channel` since
 * 0.11.0 (`server:suite-channel` before; a restore roster recorded with the
 * old value is rewritten before replay, restore.ts).
 */
export const DEV_CHANNEL_ARGS = ["--dangerously-load-development-channels", `server:${CHANNEL_SERVER}`] as const;

/**
 * The Burrow participation flags.
 *
 * WHY. A Burrow runtime is an agent nobody is sitting in front of. Without
 * `--dangerously-skip-permissions` it stops on the first tool-call prompt and
 * waits for a human who is not there — the task looks hung when it is only
 * asking. Without `--continue` every launch is a cold session, so re-attaching
 * to a runtime loses everything it knew. Both are what the live runtimes are
 * already invoked with by hand; this makes the wrapper produce that argv
 * instead of requiring everyone to remember it.
 *
 * NOT SAFE ON ITS OWN in an interactive session. `claude --continue -p …` in an
 * empty directory answers normally (Claude Code 2.1.232, 2026-08-14), but the
 * INTERACTIVE form prints "No conversation found to continue" and exits 1
 * (reproduced 2026-09-26 on 2.1.281). So an interactive launch is wrapped in
 * {@link continueFallbackArgv}, which relaunches without the flag when the
 * `--continue` attempt fails; `-p` is left bare.
 *
 * `--resume` is the one conflict: it and `--continue` both choose a session, so
 * a user who names one must not be handed the other. See {@link agentArgv}.
 */
export const CONTINUE_ARG = "--continue";
export const SKIP_PERMISSIONS_ARG = "--dangerously-skip-permissions";

/** Arguments that already choose a session, so `--continue` must stand down. */
const SESSION_SELECTORS = new Set([CONTINUE_ARG, "-c", "--resume", "-r", "--from-pr", "--teleport"]);

/**
 * Which Burrow flags still need injecting, given what the user already passed.
 *
 * Exported so the decision is asserted directly rather than through a launch:
 * a test can pin "user said --resume ⇒ no --continue" without composing tmux.
 */
export function suiteArgs(userArgs: string[]): string[] {
  const args = stripTerminator(userArgs);
  const out: string[] = [];
  if (!args.some((a) => a === SKIP_PERMISSIONS_ARG)) out.push(SKIP_PERMISSIONS_ARG);
  if (!args.some((a) => SESSION_SELECTORS.has(a))) out.push(CONTINUE_ARG);
  return out;
}

/**
 * Drop the single leading `--`, if present.
 *
 * `--` terminates wrapper options. The wrapper HAS no options today, which is
 * exactly why the terminator is honoured now: a user who writes
 * `suite claude -- --resume` must get the same result once the wrapper grows
 * one, and a user who wants to send the literal word `new` to Claude needs a
 * way to say so. Only the FIRST `--` is ours; any later one is Claude's.
 */
export function stripTerminator(args: string[]): string[] {
  return args[0] === "--" ? args.slice(1) : [...args];
}

/**
 * (user arguments) → the exact argv delivered to Claude.
 *
 * Pure, and an ARRAY: it reaches execve without a shell, so `$HOME`, quotes,
 * spaces and a leading `-` are all literal bytes. The injected flag goes first
 * so that a user argument can never be absorbed as its value.
 */
export function agentArgv(userArgs: string[]): string[] {
  return [AGENT, ...DEV_CHANNEL_ARGS, ...suiteArgs(userArgs), ...stripTerminator(userArgs)];
}

/**
 * How long a failed `--continue` attempt may have run and still be retried
 * fresh. Seconds, measured in the pane from launch to exit.
 *
 * WHY A WINDOW AT ALL. The fallback exists for "there was nothing to continue",
 * which fails as soon as Claude looks — right after any pre-launch dialog is
 * answered. An agent that ran for an hour on a continued conversation and THEN
 * exited non-zero is a crash, not a first run; relaunching it fresh would keep
 * the pane up while silently dropping the conversation, where today the session
 * ends and the next `suite claude` continues it. The window keeps that case
 * exactly as it was. Five minutes covers a human reading the development-
 * channels and workspace-trust dialogs, which `suite claude` attaches them to
 * immediately; a dialog left unanswered longer than that gets today's
 * behaviour (the session ends) and the next launch retries.
 */
export const CONTINUE_FALLBACK_WINDOW_S = 300;

/**
 * The pane command's shell program. Static text: every value it touches
 * arrives as a positional parameter, so nothing is ever interpolated into it
 * (the only interpolations are our own two constants).
 *
 *   - exit 0, or death by signal (> 128): pass the status through, no retry;
 *   - a non-zero exit after {@link CONTINUE_FALLBACK_WINDOW_S}: pass through;
 *   - otherwise drop the FIRST `--continue` — ours, since the injected flags
 *     precede every user argument — and `exec` the rest, so the relaunched
 *     claude replaces the shell and a failure there ends the pane as before.
 *
 * `date +%s` is not POSIX but is on macOS, GNU and busybox; if it yields
 * nothing, the run is treated as inside the window.
 */
export const CONTINUE_FALLBACK_SCRIPT = [
  "t0=$(date +%s 2>/dev/null)",
  '"$@"',
  "rc=$?",
  '[ "$rc" -eq 0 ] && exit 0',
  '[ "$rc" -gt 128 ] && exit "$rc"',
  "t1=$(date +%s 2>/dev/null)",
  `[ -n "$t0" ] && [ -n "$t1" ] && [ $((t1 - t0)) -ge ${CONTINUE_FALLBACK_WINDOW_S} ] && exit "$rc"`,
  "found=0",
  `for a in "$@"; do shift; if [ "$found" = 0 ] && [ "$a" = ${CONTINUE_ARG} ]; then found=1; else set -- "$@" "$a"; fi; done`,
  '[ "$found" = 1 ] || exit "$rc"',
  `echo "${CLI_NAME}: exit $rc with ${CONTINUE_ARG}; starting a fresh session (no conversation here to continue)" >&2`,
  'exec "$@"',
].join("; ");

/**
 * (agent argv) → the pane command, with the no-conversation fallback built in.
 *
 * WHY IN THE PANE, NOT IN THE WRAPPER. The first fix (PR #21) retried from
 * `runClaude` when the session was dead after SETTLE_MS. That is keyed on
 * timing, and any pre-launch dialog defeats it: Claude's development-channels
 * warning (and, in a new directory, the workspace-trust prompt) holds the
 * process alive for as long as nobody answers, so at 1.5 s the session reads
 * LIVE, the retry never fires, and the `--continue` failure comes later. The
 * shell in the pane sees the actual exit, whenever it happens.
 *
 * `sh -c SCRIPT NAME ARG…` — the argv stays an argv: each argument is a
 * positional parameter and reaches claude via `"$@"`, never through shell
 * text, so spaces, quotes and `$HOME` stay literal exactly as in the unwrapped
 * form. NAME ({@link CONTINUE_WRAPPER_NAME}) is `$0`, which is how restore's
 * adoption recognises the shell and skips it.
 *
 * Only wraps when `--continue` was injected by us: a user who chose a session
 * gets exactly what they asked for.
 */
export function continueFallbackArgv(command: string[], injected: boolean): string[] {
  if (!injected || !command.includes(CONTINUE_ARG)) return [...command];
  return ["/bin/sh", "-c", CONTINUE_FALLBACK_SCRIPT, CONTINUE_WRAPPER_NAME, ...command];
}

/** The pane command for an interactive launch. */
export function paneCommand(userArgs: string[]): string[] {
  return continueFallbackArgv(agentArgv(userArgs), suiteArgs(userArgs).includes(CONTINUE_ARG));
}

/**
 * Is this a one-shot, non-interactive call?
 *
 * DECISION, stated rather than implicit: `-p` / `--print` BYPASSES tmux and
 * execs Claude directly. `suite claude -p '…'` is a scripted call whose output
 * the caller captures; forcing it through an interactive attach hands it a
 * terminal it does not want, hides its stdout inside a pane, and leaves a
 * session behind for a process that had nothing to persist. There is no session
 * to keep alive, so there is nothing for tmux to buy.
 *
 * The scan covers arguments after `--` too, because Claude reads them as print
 * mode regardless of where they sit; the wrapper's job is to agree with the
 * program it is wrapping, not with its own parser.
 */
export function isNonInteractive(userArgs: string[]): boolean {
  return stripTerminator(userArgs).some((a) => a === "-p" || a === "--print");
}

/* ------------------------------------------------------------------------- */
/* 2. The first-run notice                                                    */
/* ------------------------------------------------------------------------- */

/**
 * ONE line, once per machine.
 *
 * A wrapper that silently hides a flag containing the word "dangerously"
 * trains people not to look at the next one. So it is said out loud — once,
 * and then never again, because a warning repeated on every run is a warning
 * nobody reads.
 *
 * DESIGN (design canvas revision 1, binding): a leading `!` in attention yellow
 * (ANSI 3), body at default weight, then one blank line and silence forever.
 * NO BOX, NO BORDER, NO RULE — a box is recurring chrome and reads as a
 * permanent banner; this appears once in the life of the machine and should
 * look like something that HAPPENED, not something that LIVES there. Yellow is
 * reserved for this notice and is used nowhere else in `suite claude`.
 */
export const NOTICE_BODY =
  "loading a development channel plugin that is not yet on Anthropic's allowlist, via --dangerously-load-development-channels, and running with --dangerously-skip-permissions so an unattended Burrow runtime does not stop on a tool-call prompt nobody is there to answer.";

const YELLOW = "[33m";
const RESET = "[0m";

/** The notice as printed. Trailing blank line included; no box characters. */
export function noticeLines(color: boolean): string[] {
  const bang = color ? `${YELLOW}!${RESET}` : "!";
  return [`${bang} ${NOTICE_BODY}`, ""];
}

export interface ClaudeState {
  /** True once the first-run notice has been shown on this machine. */
  noticeSeen: boolean;
}

const STATE_KEY = "claudeNoticeSeen";

export function parseState(text: string): ClaudeState {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    return { noticeSeen: raw[STATE_KEY] === true };
  } catch {
    // A corrupt state file means "not seen": showing the notice once more is
    // harmless, while crashing the launcher over a scratch file is not.
    return { noticeSeen: false };
  }
}

export function serializeState(state: ClaudeState): string {
  return `${JSON.stringify({ [STATE_KEY]: state.noticeSeen }, null, 2)}\n`;
}

/**
 * The seen-flag lives in the user config dir (`state.json`), NOT in the repo:
 * it is a property of this machine, it is not repeatable-install input, and a
 * file written into a checkout is a file that gets committed.
 */
export async function readState(path: string): Promise<ClaudeState> {
  const file = Bun.file(path);
  if (!(await file.exists())) return { noticeSeen: false };
  return parseState(await file.text());
}

/** The one line `runClaude` prints when the notice-seen flag cannot be written. */
export function noticeWriteFailedLine(path: string, error: unknown): string {
  const code =
    typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : error instanceof Error
        ? error.message
        : String(error);
  return `burrow: could not record that the notice was shown (${code} on ${path}); it will show again next launch`;
}

export async function writeState(path: string, state: ClaudeState): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await Bun.write(path, serializeState(state));
}

/* ------------------------------------------------------------------------- */
/* 3. The plan                                                                */
/* ------------------------------------------------------------------------- */

/**
 * What a STALE session gets, and why it is not an attach.
 *
 * DECISION: stale sessions are RECYCLED — killed by name and recreated — and
 * the recycle is announced. Attaching to the corpse would present a dead agent
 * as a healthy one (the user sees a shell prompt, Burrow sees nothing). Leaving
 * it alone and creating a second session under a derived name would break the
 * one property the naming rule exists to give: one context, one session.
 * `tmux kill-session -t <name>` is scoped to that single name — never
 * `kill-server`, which would take down every other agent on the box.
 */
export function staleNotice(session: string): string {
  return [
    `stale session ${session}: the shell is alive but Claude is not.`,
    `  recycling it — the old session is killed and a fresh agent starts.`,
  ].join("\n");
}

export function attachedNotice(session: string): string {
  return `attaching to ${session} — detach with your prefix key then d; the agent keeps running.`;
}

export function createdNotice(session: string): string {
  return `started ${session} — it survives this terminal; ${CLI_NAME} claude re-attaches.`;
}

/**
 * A name not already taken. Used ONLY by the explicit `suite claude new`.
 *
 * The derived name is deliberately stable everywhere else; forcing a second
 * agent in one context is the one case where a different name is the request,
 * so the suffix is applied here and nowhere else.
 */
export function uniqueSessionName(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.includes(candidate)) return candidate;
  }
  throw new Error(`cannot find a free session name based on ${base}`);
}

export interface DecideInput {
  session: string;
  userArgs: string[];
  cwd: string;
  state: SessionState;
  /** `suite claude new`: create regardless of what exists. */
  force: boolean;
  env: Record<string, string | undefined>;
  store: CredentialStore;
}

export interface ClaudePlan {
  /** Lines printed on stdout before anything runs. Never empty for STALE. */
  notes: string[];
  /** Printed only once the created session is confirmed alive. */
  created?: string;
  /** `tmux kill-session` argv, when a stale session is recycled. */
  kill?: string[];
  /** `tmux new-session -d` argv, when a session must be created. */
  create?: string[];
  /**
   * `tmux set-option` argvs applied to a freshly created session.
   *
   * Only ever set alongside {@link ClaudePlan.create}: an existing session the
   * user has been working in keeps whatever options it has, so reattaching
   * never silently re-configures a session under them.
   */
  configure?: string[][];
  /** How to reach the session once it exists. */
  enter?: NestingPlan;
  /** Direct exec: `-p`, or tmux absent. No session, no attach. */
  direct?: string[];
  /** Warning emitted when persistence is lost (tmux absent). */
  warning?: string;
}

/**
 * Decide everything before doing anything.
 *
 * Sync and side-effect free apart from `deps.which`, so every branch — live,
 * stale, none, forced, nested, tmux-absent — is asserted directly instead of
 * through a test that launches an agent.
 */
export function decide(input: DecideInput, deps: TmuxDeps): ClaudePlan {
  if (isNonInteractive(input.userArgs)) {
    return { notes: [], direct: agentArgv(input.userArgs) };
  }
  // Interactive: tmux or not, the pane (or the direct exec) carries the
  // no-conversation fallback. See continueFallbackArgv.
  const command = paneCommand(input.userArgs);

  const notes: string[] = [];
  const wantsExisting = !input.force && input.state === "live";

  if (wantsExisting) {
    notes.push(attachedNotice(input.session));
    return { notes, enter: nestingPlan(input.session, input.env) };
  }

  const kill = !input.force && input.state === "stale" ? killSessionArgv(input.session) : undefined;
  if (kill !== undefined) notes.push(staleNotice(input.session));

  const warnings: string[] = [];
  const launch = planLaunch(
    {
      session: input.session,
      command,
      cwd: input.cwd,
      // The channel (channel_run.ts) keys its state file by this name.
      env: { [SESSION_ENV]: input.session },
      warn: (line) => warnings.push(line),
      store: input.store,
    },
    deps,
  );

  if (launch.kind === "direct") {
    return { notes, kill, direct: launch.argv, warning: launch.warning };
  }

  // NOT pushed into `notes`. Notes are printed before the plan is executed, so
  // announcing the start there says "started" before anything has been tried —
  // which is how a real host got "started suite-… — it survives this terminal"
  // one line above tmux reporting no such session. This one is held back until
  // the session is confirmed to exist.
  return {
    notes,
    kill,
    created: createdNotice(input.session),
    create: launch.argv,
    configure: sessionOptionsArgv(input.session),
    enter: nestingPlan(input.session, input.env),
  };
}

/* ------------------------------------------------------------------------- */
/* 4. Execution                                                               */
/* ------------------------------------------------------------------------- */

/** Exit code for a refusal to nest tmux inside itself. Non-zero, always. */
export const NESTED_REFUSAL_EXIT = 3;

export interface ClaudeDeps {
  tmux: TmuxDeps;
  env: Record<string, string | undefined>;
  cwd: string;
  /**
   * How launches are recorded for restore-on-boot. Optional by construction:
   * a caller that supplies nothing records nothing, which is what keeps the
   * test suite from writing a real roster into a developer's home directory.
   */
  restore?: RestoreDeps;
  /**
   * How supervision reaches the filesystem and service manager. Optional for
   * the same reason `restore` is: a caller that supplies nothing installs
   * nothing, which is what keeps the test suite from writing real units.
   */
  supervisorIo?: SupervisorIo;
  store: CredentialStore;
  config: SuiteConfig;
  statePath: string;
  color: boolean;
  /** `process.platform`, so {@link claudeInstallPlan} is decided not sniffed. */
  platform: string;
  /**
   * Used by the install offer, and — on a machine with no saved Burrow
   * connection — by the same URL / runtime id / token prompts `suite init`
   * asks. Claude Code's own login is never prompted here.
   */
  prompter: Prompter;
  /**
   * How Claude Code's Burrow wiring runs its children (git, bun, `claude mcp`).
   *
   * Optional for the same reason `restore` is: a caller that supplies nothing
   * wires nothing, which keeps the launch tests from cloning, prompting or
   * touching `~/.claude.json`. The live deps always supply it.
   */
  wiring?: WiringIo;
  /**
   * How a freshly created session's pre-launch dialogs are answered (see
   * `src/claude_dialogs.ts`). Optional for the same reason `restore` is: a
   * caller that supplies nothing answers nothing, so the launch tests never
   * poll a pane. The live deps always supply it.
   */
  dialogs?: DialogIo;
  /**
   * Seeds Claude Code's `hasCompletedOnboarding` before an UNATTENDED launch
   * (`BURROW_UNATTENDED=1`, see claude_onboarding.ts). Optional for the same
   * reason `dialogs` is: a caller that supplies nothing seeds nothing, so the
   * launch tests never write a ~/.claude.json.
   */
  seedOnboarding?(claudeJson: string): SeedOutcome;
  /**
   * Writes the session's launch record (claude_launch.ts), which pane-status
   * reads. Optional: a caller that supplies nothing records nothing.
   */
  writeLaunch?(path: string, record: LaunchRecord): void;
  /**
   * Resolves a folder record's `tokenRef` to the token, IN MEMORY, when no
   * token is saved beside the record (a folder connected by
   * `burrow init --token-ref`, the desktop app's path). Optional: absent, the
   * live resolver (`/usr/bin/security`, killed if it hangs) is used.
   */
  resolveRef?(ref: TokenRef): Promise<string>;
  /** `--detach --json`: the ONE document on stdout. Absent: `out`. */
  emitJson?(text: string): void;
  /**
   * What a detached start needs to restart a live session on a changed token
   * (token_fingerprint.ts). Optional: a caller that supplies nothing gets
   * today's reuse, and no fingerprint is recorded.
   */
  tokenCheck?: TokenCheckIo;
  /**
   * Records the person's consent to the launch warnings for this session
   * (launch_consent.ts), which every answerer reads. Optional, like
   * `writeLaunch`: a caller that supplies nothing records nothing.
   */
  writeConsent?(path: string, record: ConsentRecord): void;
  /**
   * Injected so the settle wait is instant in tests and real on a machine.
   * Optional: a caller that supplies nothing gets the real one.
   */
  sleep?(ms: number): Promise<void>;
  out(line: string): void;
  err(line: string): void;
  /**
   * Run a child with the PARENT'S stdio — the attach and the direct exec both
   * need the real TTY, or Claude renders into a pipe and reads no keys. Returns
   * the child's exit code, which is the wrapper's exit code. `env`, when
   * given, replaces the environment the child gets.
   */
  exec(argv: string[], options?: { env?: Record<string, string | undefined> }): Promise<number>;
}

/** Fingerprints, the recorded one and the channel, for {@link tokenRestartDecision}. */
export interface TokenCheckIo {
  /** The token's fingerprint, or null when no key can be had. Never the value. */
  fingerprint(token: string): string | null;
  /** The fingerprint in the session's launch record, or undefined when it has none. */
  recorded(session: string): string | undefined;
  /** The session's channel, as status --json reports it for a live session. */
  channel(session: string): ChannelStatus;
}

/** The live {@link TokenCheckIo}, over the files under `env`'s state dir. */
export function liveTokenCheck(env: Record<string, string | undefined>): TokenCheckIo {
  return {
    fingerprint: (token) => {
      const key = fingerprintKey(fingerprintKeyPath(env));
      return key === null ? null : tokenFingerprint(key, token);
    },
    recorded: (session) => readLaunchRecord(launchRecordPath(env.HOME ?? "", session, env))?.token_fp,
    channel: (session) => {
      const key = channelKey(session, undefined);
      const record = key === null || (env.HOME ?? "") === "" ? null : readChannelRecord(channelRecordPath(env, key));
      return channelStatus(record, "live", pidAlive).channel;
    },
  };
}

/**
 * The environment for a child that is NOT a `burrow claude` session (a `-p`
 * call, or a direct launch with no tmux): without BURROW_SESSION. Run from
 * inside an agent's pane, it would otherwise inherit that agent's name, and
 * its own short-lived channel would overwrite the agent's channel file.
 */
export function withoutSessionName(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  delete out[SESSION_ENV];
  return out;
}

/** Session names currently on the tmux server. Empty when tmux is absent. */
export async function listSessionNames(deps: TmuxDeps): Promise<string[]> {
  if (deps.which(TMUX) === null) return [];
  const r = await deps.run([TMUX, "list-sessions", "-F", "#{session_name}"]);
  if (r.exitCode !== 0) return [];
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

export interface ClaudeOptions {
  userArgs: string[];
  force: boolean;
  /** `--session NAME`, honoured by stage 4's naming rule. */
  explicitSession?: string;
  /**
   * `--remote-terminal` (true) / `--no-remote-terminal` (false): this
   * launch's remote-terminal opt-in. Absent: the machine default decides.
   * Already stripped from `userArgs` by the CLI parser, so Claude never sees
   * either flag.
   */
  remoteTerminal?: boolean;
  /**
   * `--detach`: ensure the session, answer its launch dialogs, record it and
   * ensure the watchdog, then exit WITHOUT attaching. For a caller with no
   * terminal (the desktop app). An unattended start: Claude Code's onboarding
   * mark is seeded (claude_onboarding.ts), and nobody is ever prompted.
   */
  detach?: boolean;
  /** `--detach --json`: print ONE {@link DetachDocument} on stdout. */
  json?: boolean;
  /**
   * `--accept-launch-warnings`: the person consented to Claude Code's
   * Bypass Permissions and development-channels warnings being answered for
   * them (launch_consent.ts). Only meaningful beside `--detach`: the desktop
   * app passes it only after the person said yes in the app. Without it a
   * detached start answers neither screen and reports the one it waits on.
   */
  acceptLaunchWarnings?: boolean;
}

/** The `burrow claude --detach --json` document. Additive-only, like every machine contract here. */
export interface DetachDocument extends DetachBase {
  contract_version: 1;
  session: string | null;
  /** The session's three-way state once the launch settled. */
  state: SessionState;
  created: boolean;
  /** pane-status's state for the pane (claude_login.ts), or null when there is no pane to read. */
  pane_state: PaneStatus["state"] | null;
  /**
   * The Claude Code first-run screen the agent is waiting on for the person
   * (e.g. `bypass-permissions`), or null. Additive (01a22e1d stage 6).
   */
  waiting_on: string | null;
  human_steps: HumanStep[];
  error: { code: string; message: string } | null;
  /**
   * 0.26.0, additive: present only when a live session was restarted because
   * the token it started with is not the token saved now.
   */
  restarted?: "token_changed";
}

/** Claude Code's own sign-in command. A person runs it; burrow never handles the credential. */
export const CLAUDE_SIGN_IN_COMMAND = "claude auth login --claudeai";

/**
 * `--detach`: the session is up, but Claude needs a person: to sign in, or to
 * consent to a launch warning. The stamp contract's "blocked".
 */
export const DETACH_BLOCKED_EXIT = 3;
/** `--detach`: the session is up, but Claude never reached its input box. */
export const DETACH_NOT_READY_EXIT = 1;
/** `--detach` with something it cannot honour (-p). */
export const DETACH_REFUSED_EXIT = 2;

/** The human step for a Claude Code that has no working credentials. */
export function signInClaudeStep(): HumanStep {
  return {
    kind: "sign_in_claude",
    text:
      "Claude Code is not signed in. Sign in with Claude Code's own command, then start the agent again. " +
      "burrow never asks for, sees or relays a Claude sign-in.",
    command: CLAUDE_SIGN_IN_COMMAND,
    url: "https://code.claude.com/docs/en/setup",
  };
}

export async function runClaude(deps: ClaudeDeps, options: ClaudeOptions): Promise<number> {
  if (options.detach !== true) return await runClaudeInner(deps, options, () => {});
  let doc: DetachDocument = {
    contract_version: 1,
    session: null,
    state: "none",
    created: false,
    pane_state: null,
    waiting_on: null,
    human_steps: [],
    error: null,
  };
  const code = await runClaudeInner(deps, options, (d) => {
    doc = { ...doc, ...d };
  });
  if (options.json === true) {
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    if (deps.emitJson !== undefined) deps.emitJson(text);
    else deps.out(text.trimEnd());
  }
  return code;
}

async function runClaudeInner(
  deps: ClaudeDeps,
  options: ClaudeOptions,
  report: (d: Partial<DetachDocument>) => void,
): Promise<number> {
  const detach = options.detach === true;
  const fail = (code: number, errCode: string, message: string): number => {
    deps.err(`${CLI_NAME} claude: ${message}`);
    report({ error: { code: errCode, message } });
    return code;
  };
  if (detach && isNonInteractive(options.userArgs)) {
    return fail(DETACH_REFUSED_EXIT, "detach_with_print", "--detach starts a persistent session; it cannot be combined with -p/--print");
  }
  // Detached, nobody can answer an install offer: say how, and stop.
  if (detach && deps.tmux.which(AGENT) === null) {
    return fail(MISSING_AGENT_EXIT, "claude_not_found", `claude is not on PATH; install it with: ${CLI_NAME} harness install claude --yes`);
  }
  const state = await readState(deps.statePath);
  if (!state.noticeSeen) {
    for (const line of noticeLines(deps.color)) deps.out(line);
    // A refused write must not cost the user the launch: the flag only spares
    // them a repeat of the notice. A read-only config dir (a refused 0.9
    // migration leaves exactly that) crashed here with an uncaught EACCES and
    // Claude never ran. Report it once per run and carry on; nothing else in
    // the launch path swallows errors.
    try {
      await writeState(deps.statePath, { noticeSeen: true });
    } catch (e) {
      deps.err(noticeWriteFailedLine(deps.statePath, e));
    }
  }

  // The agent must exist before EITHER path execs it. Placed here, above the
  // -p branch, so the scripted caller and the tmux caller get one gate.
  const missing = await ensureAgent(deps);
  if (missing !== null) return missing;

  // Then this folder's wiring to the install, from the saved connection — or,
  // on a machine that has none, after asking for it right here. Both orders
  // work: `suite init` then `suite claude`, or `suite claude` straight away.
  let config = deps.config;
  if (deps.wiring !== undefined) {
    const wiring = detach ? { ...deps.wiring, canPrompt: false } : deps.wiring;
    const wired = await wireClaude(deps, wiring, await wireMode(deps, options));
    if (typeof wired === "number") return fail(wired, "wiring_failed", `could not set up Claude Code for Burrow in ${deps.cwd}`);
    config = wired;
  }

  // A non-interactive call touches tmux NOT AT ALL — not even to detect state.
  // Probing a server it will never use is latency a scripted caller pays for
  // nothing, and on a box without tmux it would be a spawn that cannot succeed.
  if (isNonInteractive(options.userArgs)) {
    return deps.exec(agentArgv(options.userArgs), { env: withoutSessionName(deps.env) });
  }

  // Not forced: the burrow name, or a live 0.8 `suite-` twin of it, which is
  // attached to rather than duplicated (resolveLaunchSession).
  let session: string;
  let sessionState: SessionState;
  if (options.force) {
    const base = sessionNameFromConfig(config, deps.cwd, options.explicitSession);
    session = uniqueSessionName(base, await listSessionNames(deps.tmux));
    sessionState = "none";
  } else {
    const found = await resolveLaunchSession(
      sessionCandidatesFromConfig(config, deps.cwd, options.explicitSession),
      deps.tmux,
    );
    session = found.session;
    sessionState = found.state;
    if (found.recycle !== undefined) {
      deps.out(staleNotice(found.recycle));
      await deps.tmux.run(killSessionArgv(found.recycle));
    }
    // START IS IDEMPOTENT. A session that tmux has but whose agent this
    // process could not see (wind, 2026-12-01: Claude alive at a first-run
    // screen, read as "none", so the retry's `new-session` failed with
    // "duplicate session") is reused when its pane shows Claude, and
    // replaced on purpose when it does not. Never "session exists".
    if (sessionState !== "live") sessionState = await reconcileExisting(deps, session, sessionState);
  }

  // A CHANGED TOKEN RESTARTS a live session on a detached start: reusing it
  // would keep the token it started with. Fingerprints only, never the value.
  const currentFp = currentTokenFp(deps, config);
  let restartKill: string[] | undefined;
  if (deps.tokenCheck !== undefined && sessionState === "live") {
    const decision = tokenRestartDecision({
      live: true,
      detach,
      recordedFp: deps.tokenCheck.recorded(session),
      currentFp,
      channel: deps.tokenCheck.channel(session),
    });
    if (decision === "restart") {
      deps.err(`${CLI_NAME}: restarting ${session}: the token it started with is not the token saved now`);
      restartKill = killSessionArgv(session);
      sessionState = "none";
      report({ restarted: "token_changed" });
    }
  }

  const plan = decide(
    {
      session,
      userArgs: options.userArgs,
      cwd: deps.cwd,
      state: sessionState,
      force: options.force,
      env: deps.env,
      store: deps.store,
    },
    deps.tmux,
  );

  if (plan.warning !== undefined) deps.err(plan.warning);
  for (const note of plan.notes) deps.out(note);

  if (plan.direct !== undefined) {
    // No tmux: there is no session to leave behind, so a detached start is impossible.
    if (detach) return fail(1, "tmux_missing", "--detach needs tmux, which is not on PATH");
    return deps.exec(plan.direct, { env: withoutSessionName(deps.env) });
  }
  report({ session });

  if (plan.kill !== undefined) await deps.tmux.run(plan.kill);
  // The person's consent to the launch warnings, recorded BEFORE the session
  // exists, so no answerer (the watchdog sweeps every minute) can see the
  // session without it. A detached start records it every time (granted only
  // with --accept-launch-warnings); a terminal launch on create.
  const consent = launchConsentRecord(session, { detach, acceptLaunchWarnings: options.acceptLaunchWarnings === true });
  if (detach || plan.create !== undefined) {
    try {
      deps.writeConsent?.(consentPath(deps.env.HOME ?? "", session), consent);
    } catch (error) {
      deps.err(`${CLI_NAME}: could not record consent for ${session}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // The restart's kill, after its consent is recorded and right before the
  // create below: the same kill + create a stale session's recycle runs.
  if (restartKill !== undefined) await deps.tmux.run(restartKill);
  // A detached start is unattended by definition: nobody will see the first-run screens.
  if (plan.create !== undefined && (detach || isUnattended(deps.env)) && deps.seedOnboarding !== undefined) {
    // Nobody will see Claude's first-run screens, so mark them done first.
    const claudeJson = claudeJsonPath(deps.env);
    deps.err(seedLogLine(deps.seedOnboarding(claudeJson), claudeJson));
  }
  if (plan.create !== undefined) {
    let created = await deps.tmux.run(plan.create);
    // DUPLICATE: tmux has the name although nothing above saw it (and its pane
    // shows no Claude Code, or it would have been reused). Replaced on
    // purpose, once, and said so: never a "could not create" for a session
    // that exists.
    if (created.exitCode !== 0 && /duplicate session/i.test(created.stderr)) {
      deps.err(`${CLI_NAME}: replacing ${session}: tmux already had it, with no Claude Code screen in it`);
      await deps.tmux.run(killSessionArgv(session));
      created = await deps.tmux.run(plan.create);
    }
    if (created.exitCode !== 0) {
      deps.err(`tmux could not create ${session}: ${created.stderr.trim()}`);
      report({ error: { code: "tmux_create_failed", message: `tmux could not create ${session}` } });
      return created.exitCode;
    }

    // A ZERO FROM `new-session` IS NOT A SESSION. tmux reports success once it
    // has forked and exec'd; if the agent then exits immediately the session is
    // gone a moment later, and everything after this point — the roster entry,
    // the notice, the mouse option — is written about something that no longer
    // exists. Observed on a real host as:
    //
    //     started suite-chabrielle-ecb3ba97 — it survives this terminal
    //     tmux could not apply mouse on: no such session
    //     can't find session: suite-chabrielle-ecb3ba97
    //
    // Three lines, the first of which was a lie. The cause there was a tmux
    // SERVER whose own working directory had been deleted, so every new pane
    // was born unable to getcwd() and Claude refused to start — a condition no
    // exit code from `new-session` will ever report.
    // SETTLE BEFORE ASKING, or the check proves nothing.
    //
    // The first version of this guard ran `has-session` immediately after
    // `new-session` and therefore always passed: tmux has forked, the pane
    // exists, and the agent has not got as far as failing yet. It shipped, and
    // the very next run on the affected host printed "started … survives this
    // terminal" exactly as before — a guard that fires green while the thing it
    // guards against is happening in front of it.
    //
    // So: wait, then ask whether the AGENT is running, not merely whether a
    // pane exists. `detectState` already draws that distinction — a session
    // whose agent has exited reads "stale", and a session started with a
    // command that died instantly reads "stale" or "none". This catches a
    // startup failure; an agent that dies an hour later is the watchdog's job,
    // not this one's.
    await (deps.sleep ?? realSleep)(SETTLE_MS);
    let state = await detectState(session, deps.tmux);
    // The session is still there but its agent was not recognised: Claude
    // may be up at a first-run screen. That is NOT an agent that exited; the
    // pane says what it is (finishDetached / the dialog poll). Reported as
    // "exited immediately" only when tmux no longer has the session.
    if (state !== "live" && (await paneShowsClaude(deps, session)) !== null) {
      deps.err(`${CLI_NAME}: ${session} is up and shows Claude Code, though its process was not recognised; reading its screen`);
      state = "live";
    }

    // A FIRST RUN HAS NOTHING TO CONTINUE — handled in the pane itself, not
    // here. This check used to retry without `--continue` when the session was
    // dead at SETTLE_MS, which any pre-launch dialog defeats (the process is
    // alive while the dialog is up). See continueFallbackArgv. What remains
    // here is the instant-death check, for failures that no retry can fix.
    if (state !== "live") {
      const injectedContinue = suiteArgs(options.userArgs).includes(CONTINUE_ARG);
      deps.err(
        [
          `${session} was created and exited immediately — the agent did not stay up.`,
          `  Nothing was recorded for restore-on-boot, because there is nothing running to restore.`,
          // The last thing the pane ran: without --continue when we injected it,
          // since the fallback already tried that form. Printing the --continue
          // form would send a new agent's operator to "No conversation found".
          `  Run the command by hand in this directory to see what it printed:`,
          `    ${quoteArgv(agentArgv(options.userArgs).filter((a) => !(injectedContinue && a === CONTINUE_ARG)))}`,
          `  If it says the working directory was deleted, the tmux SERVER's own cwd is gone —`,
          `  every new pane inherits it. \`tmux kill-server\` fixes that, and kills every session on this box.`,
        ].join("\n"),
      );
      report({ state, error: { code: "session_died", message: `${session} was created and exited immediately` } });
      return SESSION_DIED_EXIT;
    }
    report({ created: true });
    if (plan.created !== undefined) deps.out(plan.created);
    // Record for restore-on-boot. A by-product of launching, never a list the
    // operator maintains — a hand-curated roster is wrong exactly when needed.
    //
    // INJECTED, not imported: a caller that supplies no restore deps records
    // nothing. That is what stops the test suite writing a real roster into the
    // developer's home directory, which is exactly what it did before this.
    if (deps.restore) {
      recordLaunch(deps.restore, deps.env.HOME ?? "", {
        session,
        command: plan.create,
        cwd: deps.cwd,
        kind: "claude",
        // Tri-state: the flag (true), the off flag (false), or ABSENT for a
        // plain launch, so the entry follows the machine default rather than
        // freezing today's value into it.
        ...(options.remoteTerminal === undefined ? {} : { remoteTerminal: options.remoteTerminal }),
      });
    }

    // A session started on an unsupervised box is the one that dies quietly
    // overnight, so creating one also guarantees the watchdog exists. Only on
    // CREATE — re-attaching to a live session changes nothing about the host.
    if (deps.supervisorIo) {
      const home = deps.env.HOME ?? "";
      const sup = await ensureSupervision(deps.supervisorIo, {
        // ClaudeDeps types platform as a plain string (it is injected in tests
        // as arbitrary values); supervisorPlan only branches on darwin/linux
        // and treats anything else as unsupported, so narrowing here is safe.
        platform: deps.platform as NodeJS.Platform,
        home,
        binary: installedBinary(home),
        inheritedPath: deps.env.PATH,
        inheritedLocale: deps.env.LANG ?? deps.env.LC_ALL,
        intervalSeconds: 60,
      });
      deps.err(`watchdog: ${sup.watchdog}`);
      if (sup.restore) deps.err(`restore-on-boot written (not enabled): ${sup.restore}`);
    }
    /*
     * A display option that will not apply is not a reason to refuse the agent
     * the user asked for — but it is not allowed to fail quietly either, or the
     * next person debugging their scroll wheel has nothing to read.
     */
    for (const argv of plan.configure ?? []) {
      const set = await deps.tmux.run(argv);
      if (set.exitCode !== 0) {
        deps.err(`tmux could not apply ${argv.slice(4).join(" ")} to ${session}: ${set.stderr.trim()}`);
      }
    }
  }

  // The remote terminal is decided per launch: this launch's flag, else the
  // machine default (src/terminal/default.ts). It only records the opt-in on
  // this folder's connection, and `burrow watch` attaches it to the folder's
  // shared socket. Off clears a stale marker. The bridge only ever attaches to
  // this session; it never touches the agent.
  const terminalNote = launchRemoteTerminal(deps.env, deps.cwd, session, options.remoteTerminal);
  if (terminalNote !== null) deps.err(terminalNote);
  // Attached rather than created: the roster entry still says what the last launch asked for.
  if (deps.restore && plan.create === undefined) recordLaunchTerminal(deps.restore, deps.env.HOME ?? "", session, options.remoteTerminal);

  // ANSWER THE PRE-LAUNCH DIALOGS — only for a session this call created, and
  // CONCURRENTLY with the attach, so a person who is watching sees it happen
  // rather than staring at a delay. The attach returning (a detach, a nested
  // switch-client, or no terminal at all) does not cancel it: the dialogs are
  // there whether or not anyone is looking, which is the whole point.
  let answering: Promise<AnswerResult> | null = null;
  let answeringDone = false;
  // A DETACHED start also answers (or reports) the screens on a session it
  // reused: Start on a session parked at a first-run question must not
  // report success while Claude is not at its input box.
  if ((plan.create !== undefined || detach) && deps.dialogs !== undefined) {
    const home = deps.env.HOME ?? "";
    const recordPath = launchRecordPath(home, session);
    const startedAt = new Date().toISOString();
    // The token this session started with, as a fingerprint: the one resolved
    // now for a session this call created, else the one it was recorded with.
    const fp = plan.create !== undefined ? currentFp : (deps.tokenCheck?.recorded(session) ?? null);
    const record = (r: LaunchRecord): void => {
      if (fp !== null) r = { ...r, token_fp: fp };
      try {
        deps.writeLaunch?.(recordPath, r);
      } catch (error) {
        deps.err(`${CLI_NAME}: could not write ${recordPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    record({ version: 1, session, outcome: "pending", started_at: startedAt });
    answering = answerLaunchDialogs(deps.dialogs, {
      session,
      cwd: deps.cwd,
      home: deps.env.HOME,
      apiKey: deps.env.ANTHROPIC_API_KEY,
      consent: consent.launch_warnings,
    })
      .then((result) => {
        // What the launch saw, for pane-status: a timeout turns a lasting
        // `starting` into `stuck`; the baseline keeps a pre-restart auth error
        // (re-rendered by --continue) from reading as a new one.
        record({
          version: 1,
          session,
          outcome: result.outcome,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          answered: result.answered.map((a) => a.dialog),
          baseline: result.pane === undefined ? null : (authError(result.pane)?.signature ?? null),
        });
        return result;
      })
      .finally(() => {
        answeringDone = true;
      });
  }
  const finish = async (code: number): Promise<number> => {
    if (answering === null) return code;
    if (!answeringDone) deps.err(`${CLI_NAME}: still watching ${session} for Claude's launch dialogs…`);
    const result = await answering;
    if (result.answered.length > 0) {
      const list = result.answered.map((a) => `${a.dialog} (${a.keys.join(" ")})`).join(", ");
      deps.err(`${CLI_NAME}: answered Claude's launch dialogs in ${session}: ${list} — logged to ${sessionLogPath(deps.env.HOME ?? "", session)}`);
    }
    return code;
  };

  if (detach) return await finishDetached(deps, session, answering === null ? null : finish(0).then(() => answering!), report);

  const enter = plan.enter;
  if (enter === undefined) return finish(0);
  if (enter.kind === "refuse") {
    deps.err(enter.message);
    return finish(NESTED_REFUSAL_EXIT);
  }
  return finish(await deps.exec(enter.argv));
}

/** The fingerprint of the token this start would launch with, or null. Never the value. */
function currentTokenFp(deps: ClaudeDeps, config: SuiteConfig): string | null {
  if (deps.tokenCheck === undefined) return null;
  const token = deps.store.get(TOKEN_KEY) || (config.tokenEnv !== undefined ? deps.env[config.tokenEnv] : undefined) || "";
  return token === "" ? null : deps.tokenCheck.fingerprint(token);
}

/** After a detached start's launch dialogs: one read of the pane, as pane-status would read it. */
async function finishDetached(
  deps: ClaudeDeps,
  session: string,
  answering: Promise<AnswerResult> | null,
  report: (d: Partial<DetachDocument>) => void,
): Promise<number> {
  const result = answering === null ? null : await answering;
  const detected = await detectState(session, deps.tmux);
  const cap = await deps.tmux.run(dialogCaptureArgv(session, resolveTmux(deps.tmux.which)));
  // The pane is readable, so the session is there: what it shows decides,
  // not whether the process list happened to show the agent (see the settle
  // check in runClaudeInner).
  const shown = detected === "live" || cap.exitCode !== 0 ? null : classifyPane(cap.stdout, { cwd: deps.cwd, home: deps.env.HOME });
  const sessionState: SessionState = shown !== null && shown.kind !== "none" ? "live" : detected;
  const home = deps.env.HOME ?? "";
  const status = paneStatus(session, cap.exitCode === 0 ? cap.stdout : null, { cwd: deps.cwd, home, apiKey: deps.env.ANTHROPIC_API_KEY }, new Date(), null);
  report({ state: sessionState, pane_state: status.state === "gone" ? null : status.state });
  deps.err(`${CLI_NAME}: ${session} is running detached; attach with \`${CLI_NAME} claude\` in ${deps.cwd}`);
  if (result?.outcome === "needs_consent" && status.state !== "gone") {
    const dialog = result.waiting_on ?? status.dialog ?? "a first-run screen";
    const message =
      `Claude Code is waiting on a first-run question (${dialog}). burrow answers it only with the person's consent ` +
      `(--accept-launch-warnings); nothing was sent to it`;
    deps.err(`${CLI_NAME} claude: ${message}`);
    report({ waiting_on: dialog, error: { code: "claude_first_run_question", message }, human_steps: [consentStep(dialog)] });
    return DETACH_BLOCKED_EXIT;
  }
  if (status.state === "needs_login") {
    const message = `Claude Code is running but not signed in; a person signs in with \`${CLAUDE_SIGN_IN_COMMAND}\``;
    deps.err(`${CLI_NAME} claude: ${message}`);
    report({ error: { code: "claude_login_required", message }, human_steps: [signInClaudeStep()] });
    return DETACH_BLOCKED_EXIT;
  }
  if (sessionState !== "live" || status.state === "gone") {
    const message = `${session} is not running`;
    deps.err(`${CLI_NAME} claude: ${message}`);
    report({ error: { code: "session_died", message } });
    return SESSION_DIED_EXIT;
  }
  if (result?.outcome === "timeout" || (status.state !== "ready" && result !== null)) {
    if (status.dialog !== undefined) report({ waiting_on: status.dialog });
    const what = status.dialog !== undefined ? `it is waiting on a first-run question (${status.dialog})` : status.state;
    const message = `Claude Code did not reach its input box (${what}); see ${sessionLogPath(home, session)}`;
    deps.err(`${CLI_NAME} claude: ${message}`);
    report({ error: { code: "claude_not_ready", message } });
    return DETACH_NOT_READY_EXIT;
  }
  return 0;
}

/** The human step for a launch warning that waits for the person's consent. */
export function consentStep(dialog: string): HumanStep {
  return {
    kind: "consent_launch_warnings",
    text:
      `Claude Code is asking the ${dialog} question. The agent runs commands without asking each time, and loads ` +
      "Burrow's own development channel; burrow answers these screens only once you have agreed to that. " +
      "Agree in the Burrow app, or start it with --accept-launch-warnings.",
    url: "https://code.claude.com/docs/en/security",
  };
}

/** `tmux has-session` on the EXACT name (claude_dialogs.ts rule 3). False when tmux is absent. */
async function sessionExists(deps: Pick<ClaudeDeps, "tmux">, session: string): Promise<boolean> {
  if (deps.tmux.which(TMUX) === null) return false;
  const r = await deps.tmux.run(hasSessionArgv(exactTarget(session).slice(0, -1), resolveTmux(deps.tmux.which)));
  return r.exitCode === 0;
}

/**
 * A session tmux has, whose agent the process list did not show: reuse it
 * ("live") when its pane shows Claude (a dialog, a login screen or the input
 * box). Otherwise the state is unchanged: a stale one is replaced on purpose
 * by the plan (kill, then create), and a `new-session` that still finds the
 * name taken replaces it once (see DUPLICATE in runClaudeInner).
 */
export async function reconcileExisting(
  deps: Pick<ClaudeDeps, "tmux" | "cwd" | "env" | "err">,
  session: string,
  state: SessionState,
): Promise<SessionState> {
  if (!(await sessionExists(deps, session))) return state;
  const shown = await paneShowsClaude(deps, session);
  if (shown !== null) {
    deps.err(`${CLI_NAME}: reusing ${session}: it is up and shows Claude Code (${shown})`);
    return "live";
  }
  return state;
}

/**
 * pane-status's state when the session's pane shows a Claude Code screen (a
 * dialog, a login screen or the input box), else null: no pane, or a shell
 * with no Claude in it.
 */
async function paneShowsClaude(deps: Pick<ClaudeDeps, "tmux" | "cwd" | "env">, session: string): Promise<PaneStatus["state"] | null> {
  if (deps.tmux.which(TMUX) === null) return null;
  const cap = await deps.tmux.run(dialogCaptureArgv(session, resolveTmux(deps.tmux.which)));
  if (cap.exitCode !== 0) return null;
  const ctx = { cwd: deps.cwd, home: deps.env.HOME };
  const status = paneStatus(session, cap.stdout, ctx, new Date(), null);
  return classifyPane(cap.stdout, ctx).kind !== "none" || status.state === "needs_login" ? status.state : null;
}

/**
 * What this run will do to the folder's agent, decided BEFORE any wiring:
 *
 *   start   no live session for this folder: Claude Code is about to read its
 *           config from scratch, so the 0.11.0 rename may run;
 *   attach  a live session exists and this run attaches to it: rename nothing;
 *   beside  `burrow claude new` beside a live session: rename nothing;
 *   print   `-p`: a one-shot that never touches tmux, so it cannot know
 *           whether an agent runs here: rename nothing.
 *
 * Sessions are looked up under the names the launch itself would use (the
 * folder's saved naming), read-only: a stale twin is not recycled here.
 */
export type WireMode = "start" | "attach" | "beside" | "print";

export async function wireMode(deps: Pick<ClaudeDeps, "config" | "cwd" | "tmux">, options: ClaudeOptions): Promise<WireMode> {
  if (isNonInteractive(options.userArgs)) return "print";
  for (const name of sessionCandidatesFromConfig(deps.config, deps.cwd, options.explicitSession)) {
    if ((await detectState(name, deps.tmux)) === "live") return options.force ? "beside" : "attach";
  }
  return "start";
}

export interface WiringIo {
  run: Runner;
  /** Whether a spinner may draw (stdout AND stderr are terminals). */
  isTTY: boolean;
  /**
   * Whether there is a person to answer a prompt (stdin is a terminal). Off a
   * terminal a missing connection cannot be asked for, so Claude is launched
   * unwired with a warning — exactly what it did before wiring existed —
   * rather than failing a script, a service or a test harness.
   */
  canPrompt: boolean;
}

/**
 * Connect (if needed) and wire this folder's Claude Code to ITS install.
 *
 * The connection is THIS FOLDER's record (src/agent_connections.ts), never the
 * machine-level one: a machine hosts several agents, each federated as its own
 * runtime, and planning against one machine connection is what rewrote one
 * agent's entries with another's runtime and token.
 *
 *   (a) the folder has a record: plan against it; register what is missing or
 *       stale, from it.
 *   (b) no record, but the folder already has Burrow entries (or ~/.claude.json
 *       cannot be read): register NOTHING. Those entries may be the only
 *       correct statement of who this agent is; launch with them as they are.
 *   (c) no record, no entries, a person to ask: prompt inline, save this
 *       folder's record, wire.
 *   (d) no record, no entries, nobody to ask: launch unwired, as before.
 *
 * Returns the connection to launch with, or an exit code to stop with. All
 * output goes to stderr, so a `-p` caller's captured stdout stays Claude's.
 */
export type WireDeps = Pick<ClaudeDeps, "env" | "cwd" | "prompter" | "store" | "err" | "config" | "resolveRef">;

/** The live ref resolver: `/usr/bin/security`, killed if it hangs (secret.ts). */
export function liveResolveRef(ref: TokenRef): Promise<string> {
  return resolveTokenRef(ref, { exec: (bin, args) => liveSecurityExec(bin, args) });
}

export async function wireClaude(deps: WireDeps, wiring: WiringIo, mode: WireMode = "start"): Promise<SuiteConfig | number> {
  const io = { env: deps.env, prompter: deps.prompter, store: deps.store, out: deps.err };
  // Every unwired launch names the folder: several agents share a machine, and
  // a warning that says only "this folder" cannot be told apart in a log that
  // restore or a supervisor wrote for all of them.
  const unwired = (why: string): SuiteConfig => {
    deps.err(`${CLI_NAME}: ${why}; starting Claude Code without Burrow wiring.`);
    deps.err(`${CLI_NAME}: run \`${CLI_NAME} init\` in ${deps.cwd}, or \`${CLI_NAME} claude\` from a terminal there, to connect it.`);
    return deps.config;
  };
  try {
    const found = readAgentConnection(deps.env, deps.cwd).connection;

    // THE 0.11.0 RENAME, on a start only (legacy_names.ts). Checked before
    // anything else reads the folder, so a refusal leaves it exactly as it was.
    const configFiles = [found?.path ?? agentConfigPath(deps.env, canonicalDir(deps.cwd)), configPath(deps.env)];
    let pending: PendingRenames;
    try {
      pending = pendingClaudeRenames(deps.env, deps.cwd, configFiles);
    } catch (error) {
      if (!(error instanceof LegacyNameConflict)) throw error;
      for (const line of conflictLines(error)) deps.err(line);
      return RENAME_REFUSED_EXIT;
    }
    if (hasPending(pending)) {
      if (mode === "beside") {
        deps.err(
          `${CLI_NAME}: refusing a second session in ${deps.cwd}: its running agent still uses the pre-0.11.0 names, ` +
            `which are renamed only when it next starts. Stop it, then run ${CLI_NAME} claude.`,
        );
        return RENAME_REFUSED_EXIT;
      }
      if (mode !== "start") {
        // Attach (or -p): the running agent keeps its names until it restarts.
        // No wiring either: wiring would register the new ids beside the old.
        deps.err(`${CLI_NAME}: ${deps.cwd} still uses the pre-0.11.0 names; they are renamed at its next start, not under a running agent.`);
        return found !== null ? agentConfig(deps.env, found.record) : deps.config;
      }
      try {
        for (const line of await renameClaudeNames({ env: deps.env, run: wiring.run, cwd: deps.cwd }, configFiles)) deps.err(line);
      } catch (error) {
        if (error instanceof LegacyNameConflict) {
          for (const line of conflictLines(error)) deps.err(line);
          return RENAME_REFUSED_EXIT;
        }
        deps.err(`${CLI_NAME}: could not rename ${deps.cwd}'s pre-0.11.0 names: ${error instanceof Error ? error.message : String(error)}`);
        return WIRING_FAILED_EXIT;
      }
    }

    let config: SuiteConfig;
    let dir: string;
    if (found !== null) {
      // (a)
      config = agentConfig(deps.env, found.record);
      dir = found.record.dir;
      if (!loadSavedSecrets(deps.env, dir, config, deps.store) && config.tokenRef !== undefined) {
        // Connected by reference (`burrow init --token-ref`): resolve the ref
        // IN MEMORY. The value goes into the store, which redacts it from every
        // argv and line; it is never printed.
        const ref = parseTokenRef(config.tokenRef, config.keychainService !== undefined ? { keychainService: config.keychainService } : {});
        deps.store.set(TOKEN_KEY, await (deps.resolveRef ?? liveResolveRef)(ref));
      }
    } else {
      const entries = localEntries(deps.env, deps.cwd);
      if (entries === null || serverEntry(entries, CHANNEL_SERVER) !== undefined || serverEntry(entries, TOOLS_SERVER) !== undefined) {
        // (b)
        deps.err(
          `${CLI_NAME}: no saved connection for ${deps.cwd}; its Claude entries were left as they are. Run ${CLI_NAME} init in ${deps.cwd}`,
        );
        return deps.config;
      }
      // (d)
      if (!wiring.canPrompt) {
        return unwired(`${deps.cwd} is not connected to a Burrow install and there is no terminal to ask in`);
      }
      // (c)
      const ensured = await ensureConnection(io, deps.cwd);
      config = ensured.config;
      dir = ensured.dir;
    }
    // The token is needed only to WRITE an entry. Asked for at most once, and
    // only for a folder whose record has none — never on a wired folder.
    const plan = planMcp({ env: deps.env, cwd: deps.cwd, store: deps.store }, config, defaultCheckout(deps.env));
    if (needsRegistration(plan) && plan.want.tokenLiteral === null) {
      if (!wiring.canPrompt) return unwired(`the Claude MCP entries for ${deps.cwd} need writing and no token is saved for it`);
      config = await ensureToken(io, dir, config);
    }
    await ensureClaudeWiring(
      { env: deps.env, run: wiring.run, cwd: deps.cwd, isTTY: wiring.isTTY, store: deps.store, out: deps.err },
      config,
    );
    return config;
  } catch (error) {
    deps.err(`${CLI_NAME}: could not set up Claude Code for Burrow: ${error instanceof Error ? error.message : String(error)}`);
    return WIRING_FAILED_EXIT;
  }
}

/**
 * `suite restore`'s wiring step for one recorded `claude` agent.
 *
 * WHY RESTORE NEEDS IT. The roster records the tmux `new-session` argv, and
 * the pane in it runs `claude` itself, not `suite claude` — so replaying it
 * would start the agent on whatever its local MCP entries say, without ever
 * comparing them to the folder's saved connection. A folder a 0.7.0 CLI
 * cross-wired would come back up as the wrong runtime on every boot. So before
 * each replay restore runs exactly the check `suite claude` runs, for that
 * entry's folder, with nobody to ask (off a terminal): a recorded folder is
 * put right from ITS record; a folder with no record keeps its entries as they
 * are and is never stamped (I2).
 *
 * Returns null to go ahead, or the exit code `suite claude` would have
 * stopped with.
 */
export function restoreWirer(
  env: Record<string, string | undefined>,
  log: (line: string) => void,
  run?: Runner,
): (entry: Pick<RosterEntry, "session" | "cwd">) => Promise<number | null> {
  return async (entry) => {
    const store = createStore();
    const refuse = async (question: string): Promise<string> => {
      throw new Error(`restore cannot ask: ${question}`);
    };
    const wired = await wireClaude(
      {
        env,
        cwd: entry.cwd,
        prompter: { ask: refuse, askSecret: refuse, say: () => {} },
        store,
        err: (line) => log(`${entry.session}: ${line}`),
        config: agentConfig(env, null),
      },
      {
        run: run ?? ((argv, options) => spawnWithSecrets(argv, store, { ...options, env })),
        isTTY: false,
        canPrompt: false,
      },
    );
    return typeof wired === "number" ? wired : null;
  };
}

/* ------------------------------------------------------------------------- */
/* Live dependencies                                                          */
/* ------------------------------------------------------------------------- */

export async function liveClaudeDeps(
  env: Record<string, string | undefined> = process.env,
  prompter: Prompter = ttyPrompter(),
  mode: { json?: boolean } = {},
): Promise<ClaudeDeps> {
  // Session naming: the machine's sessionNaming, this folder's runtime id.
  const config = agentConfigFor(env, process.cwd());
  const store = createStore();
  return {
    wiring: {
      run: (argv, options) => spawnWithSecrets(argv, store, options),
      // Spinners draw on stdout; a `-p` caller capturing it must get none.
      isTTY: Boolean(process.stdout.isTTY && process.stderr.isTTY),
      canPrompt: Boolean(process.stdin.isTTY),
    },
    restore: liveRestoreDeps(),
    supervisorIo: liveSupervisorIo(),
    // File only, no echo: while the attach owns the terminal, a line on stderr
    // would draw across the tmux client. The summary is printed after it.
    dialogs: liveDialogIo(liveTmuxDeps(env), env.HOME ?? "", () => {}),
    seedOnboarding: (claudeJson) => seedOnboarding(claudeJson),
    writeLaunch: writeLaunchRecord,
    writeConsent: writeConsentFile,
    tokenCheck: liveTokenCheck(env),
    tmux: liveTmuxDeps(env),
    platform: process.platform,
    prompter,
    env,
    cwd: process.cwd(),
    store,
    config,
    statePath: statePath(env),
    color: colorEnabled(env),
    // Under --detach --json, stdout carries ONE document: every human line goes to stderr.
    out: mode.json === true ? (line) => console.error(line) : (line) => console.log(line),
    err: (line) => console.error(line),
    emitJson: (text) => void process.stdout.write(text),
    async exec(argv, options) {
      const proc = Bun.spawn(argv, {
        env: (options?.env ?? env) as Record<string, string>,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      return proc.exited;
    },
  };
}
