/**
 * Reading where a Claude Code pane stands — ready, at a dialog, or waiting for
 * a login — and writing that down as a machine-readable STATUS FILE.
 *
 * WHO READS IT. Burrow's agent host runs native agents with no terminal
 * attached. It cannot look at a pane, and it must not have its own pane
 * classifier: there is ONE, and it is this CLI's (`claude_dialogs.ts` for the
 * dialogs, this module for the login screens). The host runs
 * `suite pane-status --session NAME` as the agent's own user and reads the
 * JSON it prints and writes.
 *
 * LOGIN IS ANTHROPIC'S, NOT OURS. This module only RECOGNISES the login
 * screens. It never chooses a login method, never types into a login screen,
 * and never reads, stores or relays a credential, a login code or a session
 * token. The one value it reports from a login screen is the sign-in URL
 * Claude Code itself prints for a person to open — Anthropic's own flow, which
 * the person completes on Anthropic's site. Whether a login is needed, and
 * that URL, are all a status file may say about a login.
 *
 * Recognition follows the dialog module's first rule: a screen is known only
 * by its exact text. The screens were captured from Claude Code 2.1.295 and
 * 2.1.354 on Linux at 80 and 120 columns (fixtures under
 * test/fixtures/claude-code-2.1.295-login/, with the URL's `state` and
 * `code_challenge` values overwritten, and claude-code-2.1.354-login/, with
 * the URL's whole query overwritten). When Claude Code rewords one, it stops
 * being recognised and reads `unknown`, never a guess. A new wording is added
 * beside the old one: machines run many Claude Code versions.
 */
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stateEntry } from "./paths.ts";
import { classifyPane, type DialogContext, type DialogName } from "./claude_dialogs.ts";
import type { LaunchRecord } from "./claude_launch.ts";

export type LoginStep = "login_method" | "login_url" | "api_key_confirm" | "auth_error" | "not_logged_in";

export interface LoginScreen {
  step: LoginStep;
  /** Only for `login_url`: the sign-in URL Claude Code printed, re-joined across wrapped lines. */
  url?: string;
}

/** The login-method chooser, word for word (the cursor may be on any option). Each option: up to 2.1.295, then 2.1.354. */
export const LOGIN_METHOD_INTRO =
  "Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.";
export const LOGIN_METHOD_HEADING = "Select login method:";
export const LOGIN_METHOD_OPTIONS: readonly (readonly string[])[] = [
  [
    "1. Claude account with subscription · Pro, Max, Team, or Enterprise",
    "1. Claude account with subscription · Individual, Team, or Enterprise",
  ],
  ["2. Anthropic Console account · API usage billing"],
  [
    "3. 3rd-party platform · Amazon Bedrock, Microsoft Foundry, Google Vertex AI",
    "3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI",
  ],
];

/** The sign-in screen: this line, then the URL, then the paste prompt. Each: up to 2.1.295, then 2.1.354. */
export const LOGIN_URL_LEADS: readonly string[] = [
  "Browser didn't open? Use the url below to sign in (c to copy)",
  "Browser didn't open? Use the URL below to sign in (c to copy)",
];
export const LOGIN_URL_PREFIXES: readonly string[] = [
  "https://claude.com/cai/oauth/authorize?",
  "https://claude.ai/oauth/authorize?",
];
/** The paste prompt's lines: one up to 2.1.295, two in 2.1.354. */
export const LOGIN_PASTE_PROMPTS: readonly (readonly string[])[] = [
  ["Paste code here if prompted >"],
  ["Paste code here if prompted", ">"],
];

/** The API-key confirmation Claude Code shows when ANTHROPIC_API_KEY is set. */
export const API_KEY_HEADING = "Detected a custom API key in your environment";
export const API_KEY_QUESTION = "Do you want to use this API key?";

const CURSOR = "❯";
const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

function nonBlank(pane: string): string[] {
  return pane
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "");
}

function loginMethod(lines: string[]): LoginScreen | null {
  const h = lines.findIndex((l) => l.trim() === LOGIN_METHOD_HEADING);
  if (h === -1) return null;
  // The intro wraps at narrow widths: compare it re-joined.
  const intro = squash(lines.slice(Math.max(0, h - 2), h).join(" "));
  if (!intro.endsWith(LOGIN_METHOD_INTRO)) return null;
  const options = lines.slice(h + 1, h + 1 + LOGIN_METHOD_OPTIONS.length);
  if (options.length !== LOGIN_METHOD_OPTIONS.length) return null;
  let cursors = 0;
  for (let i = 0; i < options.length; i++) {
    let text = options[i]!.trim();
    if (text.startsWith(`${CURSOR} `)) {
      cursors++;
      text = text.slice(CURSOR.length).trim();
    }
    if (!LOGIN_METHOD_OPTIONS[i]!.includes(text)) return null;
  }
  return cursors === 1 ? { step: "login_method" } : null;
}

function loginUrl(lines: string[]): LoginScreen | null {
  const lead = lines.findIndex((l) => LOGIN_URL_LEADS.includes(l.trim()));
  if (lead === -1) return null;
  const prompt = lines.findIndex(
    (_, i) => i > lead && LOGIN_PASTE_PROMPTS.some((p) => p.every((want, k) => lines[i + k]?.trim() === want)),
  );
  if (prompt === -1) return null;
  // The URL is hard-wrapped by Claude Code itself at the pane width, so it is
  // re-joined from every line between the lead and the prompt. A URL has no
  // whitespace; a segment that has some is not part of one.
  const segments = lines.slice(lead + 1, prompt).map((l) => l.trim());
  if (segments.length === 0 || segments.some((s) => /\s/.test(s))) return null;
  const url = segments.join("");
  if (!LOGIN_URL_PREFIXES.some((p) => url.startsWith(p))) return null;
  return { step: "login_url", url };
}

function apiKeyConfirm(lines: string[]): LoginScreen | null {
  const h = lines.findIndex((l) => l.trim() === API_KEY_HEADING);
  if (h === -1) return null;
  const rest = lines.slice(h + 1).map((l) => l.trim().replace(new RegExp(`^${CURSOR}\\s*`), ""));
  // Heading, the key line (masked by Claude Code), the question, Yes, No.
  if (!/^ANTHROPIC_API_KEY: \S+$/.test(rest[0] ?? "")) return null;
  if (rest[1] !== API_KEY_QUESTION) return null;
  if (rest[2] !== "Yes" || rest[3] !== "No (recommended)") return null;
  return { step: "api_key_confirm" };
}

/* ------------------------------------------------------------------------- */
/* A turn that failed for want of a working credential                        */
/* ------------------------------------------------------------------------- */

/**
 * Claude Code 2.1.295's auth failures, as it prints them under the turn that
 * failed (`  ⎿  <text>`). The first was MEASURED on moon with a well-formed
 * invalid ANTHROPIC_API_KEY (fixtures claude-code-2.1.295-onboarding/
 * invalid-key-turn.*): Claude reaches its input box (the key is not checked at
 * launch) and the first turn prints it. The rest are the sibling constants
 * next to it in the 2.1.295 binary; recognised word for word, never guessed.
 */
export const AUTH_ERRORS = [
  "Invalid API key · Fix external API key",
  "Invalid auth token · Fix external auth token",
  "Not logged in · Please run /login",
  "Authentication required · Sign in again to continue",
  "OAuth token revoked · Please run /login",
  "Login expired · Please run /login",
] as const;

export interface AuthError {
  error: (typeof AUTH_ERRORS)[number];
  /** The failed turn's lines (the line before, the error, the "✻ … done" line), trimmed, for the launch baseline. */
  signature: string;
}

const RULE_LINE = /^─{10,}$/;
const ERROR_LINE = /^⎿\s+(.+)$/;

/**
 * The auth error of the LAST turn above Claude's input box, or null. Only the
 * last turn counts: once a later prompt (`❯ ` at column 0) or a reply (`●`)
 * follows the error, it is history. Pure.
 */
export function authError(pane: string): AuthError | null {
  const lines = pane.split("\n").map((l) => l.trimEnd());
  // The input box: `❯` at column 0 between two rules. Search from the bottom.
  const box = inputBox(lines);
  if (box === null) return null;
  const top = box.top;
  for (let e = top - 1; e >= 0; e--) {
    const line = lines[e]!;
    if (line.startsWith("❯ ") || line.trim().startsWith("●")) return null;
    const m = ERROR_LINE.exec(line.trim());
    if (m === null) continue;
    const error = AUTH_ERRORS.find((a) => a === m[1]!.trim());
    if (error === undefined) return null;
    let before = "";
    for (let b = e - 1; b >= 0; b--) {
      if (lines[b]!.trim() !== "") {
        before = lines[b]!.trim();
        break;
      }
    }
    const done = lines.slice(e + 1, top).find((l) => l.trim().startsWith("✻"));
    return { error, signature: [before, line.trim(), (done ?? "").trim()].join("\n") };
  }
  return null;
}

/**
 * The input box's status line when Claude has no credential at all (measured
 * on 2.1.295 in Burrow's agent host, `hasCompletedOnboarding` seeded, no key:
 * the onboarding's login-method step is skipped, so this is where it shows).
 * 2.1.354 lower-cased the "run"; both are exact.
 */
export const NOT_LOGGED_IN_MARKS: readonly string[] = ["Not logged in · Run /login", "Not logged in · run /login"];

/**
 * The startup notice 2.1.295 shows when the credential it was given is
 * REJECTED: its remote managed-settings fetch gets a 401 (measured on moon with
 * a well-formed invalid ANTHROPIC_API_KEY, in Burrow's agent host). Claude then
 * holds the development channel "waiting for your organization's policy" and
 * DROPS every inbound message, so no turn ever runs and the per-turn error
 * below never appears. This notice is the only sign. It belongs to the running
 * process, not the transcript, so `--continue` does not re-render it.
 * 2.1.354 draws the same line (measured with a fake key at 80 and 120 columns).
 */
export const AUTH_REJECTED_NOTICE = "⚠ Remote managed settings failed to load (authentication rejected (401))";

function inputBox(lines: string[]): { top: number; bottom: number } | null {
  for (let i = lines.length - 2; i >= 1; i--) {
    if (lines[i]!.startsWith("❯") && RULE_LINE.test(lines[i - 1]!.trim()) && RULE_LINE.test(lines[i + 1]!.trim())) {
      return { top: i - 1, bottom: i + 1 };
    }
  }
  return null;
}

/** True when the input box's status area says Claude has no credential. Pure. */
export function notLoggedIn(pane: string): boolean {
  const lines = pane.split("\n").map((l) => l.trimEnd());
  const box = inputBox(lines);
  if (box === null) return false;
  return lines.slice(box.bottom + 1).some((l) => NOT_LOGGED_IN_MARKS.some((m) => l.trim().endsWith(m)));
}

/** True when this process's startup notice says its credential was rejected. Pure. */
export function authRejected(pane: string): boolean {
  const lines = pane.split("\n").map((l) => l.trimEnd());
  const box = inputBox(lines);
  if (box === null) return false;
  const head = lines.slice(0, box.top);
  for (let i = 0; i < head.length; i++) {
    if (!head[i]!.startsWith("⚠ ")) continue;
    // The notice wraps at the pane width; its continuation lines are indented.
    let text = head[i]!;
    for (let j = i + 1; j < head.length && /^\s+\S/.test(head[j]!); j++) text += ` ${head[j]!.trim()}`;
    if (text.replace(/\s+/g, " ").startsWith(AUTH_REJECTED_NOTICE)) return true;
  }
  return false;
}

/** (captured pane) → the login screen it shows, or null. Pure. */
export function classifyLogin(pane: string): LoginScreen | null {
  const lines = nonBlank(pane);
  return loginMethod(lines) ?? loginUrl(lines) ?? apiKeyConfirm(lines);
}

/* ------------------------------------------------------------------------- */
/* The status document                                                        */
/* ------------------------------------------------------------------------- */

export type PaneState =
  /** Claude's input box is up. */
  | "ready"
  /** A launch dialog this CLI knows (and answers when asked to). */
  | "dialog"
  /** A login screen: a person has to log in through Anthropic's flow. */
  | "needs_login"
  /** Something with a dialog footer this CLI does not know. Nobody answers it. */
  | "unknown_dialog"
  /**
   * The launch poll gave up (its record says `timeout`) and the pane is STILL
   * not usable: no input box, no login screen, nothing this CLI will answer.
   * Terminal until something changes; `reason` says what is on screen.
   */
  | "stuck"
  /** Still drawing, or a screen nothing here recognises. */
  | "starting"
  /** No such tmux session. */
  | "gone";

export interface PaneStatus {
  version: 1;
  session: string;
  state: PaneState;
  /** For `dialog`: which one. */
  dialog?: DialogName;
  /** For `unknown_dialog`: its first line, so an operator can see why the agent waits. */
  title?: string;
  /** For `needs_login`. */
  login?: LoginScreen;
  /** For `stuck`: what the pane shows instead of Claude's input box. */
  reason?: string;
  observed_at: string;
}

/**
 * (captured pane, or null when the session is gone) → status. Pure.
 *
 * `launch` is the session's launch record (claude_launch.ts), when there is
 * one: it turns a lasting `starting` into `stuck` after the launch timed out,
 * and holds the auth-error baseline.
 */
export function paneStatus(
  session: string,
  pane: string | null,
  ctx: DialogContext,
  now: Date,
  launch: LaunchRecord | null = null,
): PaneStatus {
  const base = { version: 1 as const, session, observed_at: now.toISOString() };
  if (pane === null) return { ...base, state: "gone" };
  const login = classifyLogin(pane);
  const step = classifyPane(pane, ctx);
  // The API-key confirmation for the key this agent was launched with is a
  // dialog the CLI answers (claude_dialogs.ts), not a login a person owes.
  // Any other login screen, or that confirmation for a different key, is.
  const ownKey = login?.step === "api_key_confirm" && step.kind === "answer" && step.dialog === "api-key-confirm";
  if (login !== null && !ownKey) return { ...base, state: "needs_login", login };
  // This launch's credential was rejected at startup (the record keeps it
  // once seen, so a scrolled-off notice does not read as recovered), or there
  // is no credential at all.
  if (launch?.auth_rejected === true || authRejected(pane)) {
    return { ...base, state: "needs_login", login: { step: "auth_error" } };
  }
  if (notLoggedIn(pane)) return { ...base, state: "needs_login", login: { step: "not_logged_in" } };
  // A turn that failed for want of a working credential, unless it is the one
  // that was already on screen when this launch's input box came up.
  const auth = authError(pane);
  if (auth !== null && auth.signature !== (launch?.baseline ?? null)) {
    return { ...base, state: "needs_login", login: { step: "auth_error" } };
  }
  const timedOut = launch?.outcome === "timeout";
  switch (step.kind) {
    case "ready":
      return { ...base, state: "ready" };
    case "answer":
      return { ...base, state: "dialog", dialog: step.dialog };
    case "hold":
      if (timedOut) return { ...base, state: "stuck", dialog: step.dialog, reason: `${step.dialog}: ${step.reason}` };
      return { ...base, state: "dialog", dialog: step.dialog };
    case "unknown":
      if (timedOut) return { ...base, state: "stuck", title: step.title, reason: `an unrecognised screen: ${step.title}` };
      return { ...base, state: "unknown_dialog", title: step.title };
    default:
      if (timedOut) return { ...base, state: "stuck", reason: "Claude's input box did not appear" };
      return { ...base, state: "starting" };
  }
}

/** Next to the session log: `<state>/burrow/sessions/<session>.status.json` (claude_dialogs.ts sessionLogPath). */
export function sessionStatusPath(home: string, session: string, env: Record<string, string | undefined> = process.env): string {
  return `${stateEntry("sessions", { ...env, HOME: home === "" ? "/" : home })}/${session}.status.json`;
}

/**
 * Write the status atomically (temp file, then rename), mode 0600, so a reader
 * never sees half a document.
 */
export function writePaneStatus(path: string, status: PaneStatus): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(status)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
