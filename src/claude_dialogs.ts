/**
 * Answering Claude Code's pre-launch dialogs, so an agent comes back after a
 * restart or a reboot without anybody ssh-ing in to press Enter.
 *
 * `suite claude` launches with `--dangerously-load-development-channels`, and
 * Claude Code then shows a full-screen warning on EVERY launch. In a folder it
 * has not seen it first asks whether the folder is trusted, and on a machine
 * that has not accepted bypass-permissions mode it asks about that too. Until
 * someone answers, the process is alive and doing nothing: Burrow sees an agent
 * that never replies.
 *
 * THREE RULES CARRY THIS MODULE.
 *
 *  1. ONLY A SCREEN WE KNOW, WORD FOR WORD. A dialog is recognised by its whole
 *     text, not by a keyword: the block between the last horizontal rule and
 *     the footer ({@link DIALOG_FOOTERS}), whitespace-collapsed (the pane
 *     re-wraps it to its width), must equal a template below exactly,
 *     with a placeholder only where the text names this launch (the folder,
 *     the channel, the MCP server) — and those placeholders are checked too.
 *     The footer must be the LAST line on the screen, so an agent that merely
 *     prints a dialog's text in its transcript is not a dialog. Anything else —
 *     a new dialog, a reworded one, half a redraw — gets no keys at all, and an
 *     unrecognised dialog is logged once so the operator can see why the agent
 *     is waiting.
 *  2. THE KEY DEPENDS ON WHERE THE CURSOR IS. Two of these dialogs default to
 *     "No, exit", so a blind Enter would quit Claude. Each step reads the
 *     cursor and sends one move or one confirm, then waits for the screen to
 *     change before deciding again. A stale capture never earns a second key.
 *  3. ONE SESSION, BY EXACT NAME. Every tmux call targets `=NAME:` — tmux's
 *     exact-match form. A bare `-t NAME` falls back to a PREFIX match, which
 *     would type into `NAME-2` (another agent) if NAME were gone.
 *
 * The screens were captured from Claude Code 2.1.288 and 2.1.354 on Linux, and
 * are kept as fixtures under test/fixtures/claude-code-2.1.288-dialogs/ and
 * claude-code-2.1.354-dialogs/. When Claude Code rewords one, it stops being
 * answered (rule 1) and the fixture test says which. A NEW WORDING IS ADDED
 * BESIDE THE OLD ONE, never in its place and never as a looser match: people's
 * own machines run many Claude Code versions.
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stateEntry } from "./paths.ts";
import { TMUX, type TmuxDeps } from "./tmux.ts";
import { resolveTmux } from "./halt.ts";
import { consentPath, needsConsent, readConsent, type LaunchConsent } from "./launch_consent.ts";

/** The last line of the dialogs this module answers: up to 2.1.295, then 2.1.354. */
export const DIALOG_FOOTERS: readonly string[] = ["Enter to confirm · Esc to cancel", "enter to confirm · esc to cancel"];

/** 2.1.354 ends the MCP-server dialog, and only that one, with this instead. */
export const MCP_FOOTER = "enter to confirm · esc to reject";

/**
 * The channel `burrow claude` loads (`server:` + init.ts CHANNEL_SERVER, asserted
 * by test; a literal here because init.ts imports this module's importers).
 * The dev-channels warning must name only it: a pre-0.11.0 `server:suite-channel`
 * is NOT answered, so a session launched with the old flag holds for a human.
 */
export const BURROW_CHANNEL = "server:burrow-channel";

/** What the cursor glyph looks like in Claude Code's select lists. */
const CURSOR = "❯";

export type DialogName =
  | "trust-folder"
  | "dev-channels"
  | "bypass-permissions"
  | "mcp-server"
  | "theme"
  | "security-notes"
  | "api-key-confirm"
  | "fullscreen-upsell";

export interface DialogContext {
  /** The folder the agent was launched in. The trust dialog must name it. */
  cwd?: string;
  /** `$HOME`, so a `~/…` rendering of the folder also matches. */
  home?: string;
  /**
   * The `ANTHROPIC_API_KEY` this agent was launched with, if any. The API-key
   * confirmation is answered only when the key it shows is this one. Never
   * logged, never written anywhere: it is only compared.
   */
  apiKey?: string;
  /**
   * The person's recorded consent to the launch warnings that accept a risk
   * for them (bypass-permissions, dev-channels; launch_consent.ts). Only
   * `withheld` stops them being answered; null (no record: a session from
   * before this rule) and `granted` answer them as before.
   */
  consent?: LaunchConsent | null;
}

/**
 * How Claude Code 2.1.295 shows an `ANTHROPIC_API_KEY` in its confirmation:
 * `sk-ant-...` and the key's last 20 characters (measured on moon with a fake
 * key, 2026-10-09). It shows that same `sk-ant-...` mask whatever the key's
 * actual prefix, e.g. a Burrow `brk_` key (measured on 2.1.295 by core task
 * 01a290c5 stage 3), so the mask is built from our key's last 20 characters
 * regardless of prefix. The dialog is still answered only when its masked text
 * equals OUR key's mask exactly. Null for no key, a key under 28 characters,
 * or one containing whitespace.
 */
export function maskedApiKey(key: string | undefined): string | null {
  if (key === undefined || key.length < 28 || /\s/.test(key)) return null;
  return `sk-ant-...${key.slice(-20)}`;
}

interface DialogSpec {
  name: DialogName;
  /** The whole block above the footer, whitespace-collapsed, with `{x}` placeholders. */
  template: string;
  /** The footers this dialog may end with. Default {@link DIALOG_FOOTERS}. */
  footers?: readonly string[];
  /** Every option label, in screen order. The cursor must sit on one of them. */
  options: string[];
  /** Placeholder values that must hold, or the dialog is not ours to answer. */
  check(fields: Record<string, string>, ctx: DialogContext): boolean;
  /** Keys for this cursor position, or null to send nothing. */
  keys(cursor: string): string[] | null;
}

const squash = (s: string): string => s.replace(/\s+/g, "");

/**
 * The folder in the trust dialog is the folder we launched in, or we do not
 * vouch for it. Compared with all whitespace removed, because a long path is
 * hard-wrapped across lines.
 */
function folderMatches(shown: string, ctx: DialogContext): boolean {
  if (ctx.cwd === undefined) return false;
  const want = [squash(ctx.cwd)];
  if (ctx.home && (ctx.cwd === ctx.home || ctx.cwd.startsWith(`${ctx.home}/`))) {
    want.push(squash(`~${ctx.cwd.slice(ctx.home.length)}`));
  }
  return want.includes(squash(shown));
}

/**
 * The known dialogs, exactly as Claude Code 2.1.288 and 2.1.354 draw them.
 * 2.1.354 changed the footer of all of them and the body of trust-folder only.
 *
 * Keys, and why each is the safe continue:
 *
 *  - trust-folder: the cursor starts on "No, exit". Down moves it to
 *    "Yes, I trust this folder"; Enter confirms only once it is there. The
 *    folder must be the one we launched in.
 *  - dev-channels: "1" selects "I am using this for local development"
 *    wherever the cursor is (verified: pressing 1 with the cursor on "2. Exit"
 *    continues). The channel list must be exactly suite's own channel — a
 *    second development channel is a decision for a human.
 *  - bypass-permissions: as trust-folder. `suite claude` already chose
 *    `--dangerously-skip-permissions` and says so once per machine; this
 *    accepts the consequence of that choice, it does not make it.
 *    ONLY WITH THE PERSON'S CONSENT, like dev-channels: a session whose
 *    consent is recorded as withheld (launch_consent.ts) gets no key on
 *    either screen, from any answerer.
 *  - mcp-server: "Continue without using this MCP server", the default, and
 *    only when the cursor is on it. Approving an unknown project MCP server is
 *    a grant, so it is never sent; continuing without it grants nothing.
 *    (suite registers its own MCP entries in local scope, which does not raise
 *    this dialog. With `--dangerously-skip-permissions` 2.1.288 did not show
 *    it at all; 2.1.354 DOES, before the bypass-permissions warning, so a
 *    project `.mcp.json` would park an agent.)
 *  - api-key-confirm: Claude Code asks whether to use the `ANTHROPIC_API_KEY`
 *    it found in its environment, and the cursor starts on "No (recommended)".
 *    Up moves it to "Yes"; Enter confirms only once it is there. Answered ONLY
 *    when the key it shows is the one this agent was launched with
 *    (`DialogContext.apiKey`): on a Burrow native agent that key reached the
 *    environment because a person who manages the agent saved it in Burrow for
 *    exactly this, so "Yes" carries out their choice rather than making one.
 *    It is an API key, not a Claude account login: nothing here ever touches
 *    the subscription login screens, which stay the person's, in Anthropic's
 *    own flow.
 *  - fullscreen-upsell: declines. The cursor starts on "1. Yes, try it"; Down
 *    moves it to "2. Not now"; Enter confirms only once it is there. Enter is
 *    never sent with the cursor on "Yes": that would switch the renderer.
 */
export const DIALOGS: readonly DialogSpec[] = [
  {
    name: "trust-folder",
    template:
      "Accessing workspace: {folder} Quick safety check: Is this a project you created or one you trust? " +
      "(Like your own code, a well-known open source project, or work from your team). If not, take a moment " +
      "to review what's in this folder first. Claude Code'll be able to read, edit, and execute files here. " +
      "Security guide No, exit Yes, I trust this folder",
    options: ["No, exit", "Yes, I trust this folder"],
    check: (f, ctx) => folderMatches(f.folder ?? "", ctx),
    keys: (cursor) => (cursor === "No, exit" ? ["Down"] : ["Enter"]),
  },
  {
    // 2.1.354's wording of the same dialog.
    name: "trust-folder",
    template:
      "Trust this folder? {folder} Files here can run code without asking. " +
      "Learn more: https://code.claude.com/docs/en/permissions No, exit Yes, I trust this folder",
    options: ["No, exit", "Yes, I trust this folder"],
    // MUTATION-ANCHOR trust-folder-2.1.354
    check: (f, ctx) => folderMatches(f.folder ?? "", ctx),
    keys: (cursor) => (cursor === "No, exit" ? ["Down"] : ["Enter"]),
  },
  {
    // The same dialog where the terminal takes hyperlinks (tmux 3.4 and later;
    // 3.3a does not): "Learn more" is the link, and its URL is not on screen.
    name: "trust-folder",
    template: "Trust this folder? {folder} Files here can run code without asking. Learn more No, exit Yes, I trust this folder",
    options: ["No, exit", "Yes, I trust this folder"],
    // MUTATION-ANCHOR trust-folder-2.1.354-link
    check: (f, ctx) => folderMatches(f.folder ?? "", ctx),
    keys: (cursor) => (cursor === "No, exit" ? ["Down"] : ["Enter"]),
  },
  {
    name: "dev-channels",
    template:
      "WARNING: Loading development channels --dangerously-load-development-channels is for local channel " +
      "development only. Do not use this option to run channels you have downloaded off the internet. " +
      "Please use --channels to run a list of approved channels. Channels: {channels} " +
      "1. I am using this for local development 2. Exit",
    options: ["1. I am using this for local development", "2. Exit"],
    check: (f) => f.channels === BURROW_CHANNEL,
    keys: () => ["1"],
  },
  {
    name: "bypass-permissions",
    template:
      "WARNING: Claude Code running in Bypass Permissions mode In Bypass Permissions mode, Claude Code will " +
      "not ask for your approval before running potentially dangerous commands. This mode should only be used " +
      "in a sandboxed container/VM that has restricted internet access and can easily be restored if damaged. " +
      "By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode. " +
      "https://code.claude.com/docs/en/security No, exit Yes, I accept",
    options: ["No, exit", "Yes, I accept"],
    check: () => true,
    keys: (cursor) => (cursor === "No, exit" ? ["Down"] : ["Enter"]),
  },
  {
    name: "mcp-server",
    template:
      "New MCP server found in this project: {server} MCP servers may execute code or access system resources. " +
      "All tool calls require approval. Learn more in the MCP documentation. Use this MCP server " +
      "Use this and all future MCP servers in this project Continue without using this MCP server",
    footers: [...DIALOG_FOOTERS, MCP_FOOTER],
    options: ["Use this MCP server", "Use this and all future MCP servers in this project", "Continue without using this MCP server"],
    check: (f) => /^\S+$/.test(f.server ?? ""),
    keys: (cursor) => (cursor === "Continue without using this MCP server" ? ["Enter"] : null),
  },
  {
    name: "api-key-confirm",
    template:
      "Detected a custom API key in your environment ANTHROPIC_API_KEY: {masked} " +
      "Do you want to use this API key? Yes No (recommended)",
    options: ["Yes", "No (recommended)"],
    check: (f, ctx) => {
      const want = maskedApiKey(ctx.apiKey);
      return want !== null && f.masked === want;
    },
    keys: (cursor) => (cursor === "No (recommended)" ? ["Up"] : ["Enter"]),
  },
  {
    // 2.1.354's "Try the new fullscreen renderer?" (core task 01a2b81c). The
    // cursor starts on "1. Yes, try it", and accepting relaunches Claude Code
    // in the fullscreen renderer, which changes what `tmux capture-pane` sees
    // under every later screen check. So this DECLINES: Down while the cursor
    // is on "Yes", Enter only once it is on "2. Not now", and no key for any
    // other cursor. Declining (measured) sets .claude.json's
    // fullscreenUpsellSeenCount to 3 and changes no setting; the same process
    // goes on to its input box.
    //
    // The capture was FORCED with CLAUDE_CODE_FORCE_FULLSCREEN_UPSELL=1: the
    // natural show condition could not be reached offline. Only the title is
    // confirmed against production. If the production screen differs, rule 1
    // means no key is sent and the agent restarts as it did before this entry,
    // so this can fail but cannot do harm.
    name: "fullscreen-upsell",
    template:
      "Try the new fullscreen renderer? · Flicker-free output: no more flashing during long responses " +
      "· Mouse support: click to move your cursor or expand results · Selected text auto-copies to your clipboard " +
      "1. Yes, try it 2. Not now",
    options: ["1. Yes, try it", "2. Not now"],
    check: () => true,
    // MUTATION-ANCHOR fullscreen-upsell
    keys: (cursor) => (cursor === "2. Not now" ? ["Enter"] : cursor === "1. Yes, try it" ? ["Down"] : null),
  },
];

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Template → anchored regex with one named lazy group per `{placeholder}`. */
function templateRegex(template: string): RegExp {
  const parts = template.split(/(\{[a-z]+\})/);
  const body = parts
    .map((p) => {
      const m = /^\{([a-z]+)\}$/.exec(p);
      return m ? `(?<${m[1]}>.+?)` : escapeRe(p);
    })
    .join("");
  return new RegExp(`^${body}$`);
}

const COMPILED = DIALOGS.map((d) => ({ spec: d, re: templateRegex(d.template), footers: d.footers ?? DIALOG_FOOTERS }));

/** Every footer any known dialog ends with. */
const ALL_FOOTERS: ReadonlySet<string> = new Set(COMPILED.flatMap((c) => c.footers));

const RULE = /^─{10,}$/;

export type DialogStep =
  | { kind: "answer"; dialog: DialogName; keys: string[] }
  /**
   * A known dialog in a state we will not act on (cursor elsewhere, or a
   * placeholder that did not check out). `consent`: it is one of the launch
   * warnings and the person's consent is withheld, so it waits for them.
   */
  | { kind: "hold"; dialog: DialogName; reason: string; consent?: true }
  /** Something with the dialog footer that is not one of ours. */
  | { kind: "unknown"; title: string }
  /** Claude's input box is up: there is nothing left to answer. */
  | { kind: "ready" }
  /** No dialog, no input box — still drawing, or something else entirely. */
  | { kind: "none" };

/**
 * The input box: a line starting with the cursor at column 0, between two
 * horizontal rules. Dialogs indent their cursor, so none of them looks like
 * this. If a future Claude Code draws it differently, the only cost is that
 * the poll runs to its deadline instead of stopping early.
 */
export function isReady(lines: string[]): boolean {
  for (let i = 1; i < lines.length - 1; i++) {
    if (lines[i]!.startsWith(`${CURSOR}`) && RULE.test(lines[i - 1]!.trim()) && RULE.test(lines[i + 1]!.trim())) {
      return true;
    }
  }
  return false;
}

/**
 * (captured pane) → what to do about it. Pure: every decision this module
 * makes is asserted against the recorded screens without a terminal.
 */
export function classifyPane(pane: string, ctx: DialogContext = {}): DialogStep {
  const lines = pane.split("\n").map((l) => l.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return { kind: "none" };

  const theme = classifyThemePicker(lines);
  if (theme !== null) return theme;
  const notes = classifySecurityNotes(lines);
  if (notes !== null) return notes;

  const last = lines[lines.length - 1]!.trim();
  if (!ALL_FOOTERS.has(last)) return isReady(lines) ? { kind: "ready" } : { kind: "none" };

  let top = -1;
  for (let i = lines.length - 2; i >= 0; i--) {
    if (RULE.test(lines[i]!.trim())) {
      top = i;
      break;
    }
  }
  const block = lines.slice(top + 1).filter((l) => l.trim() !== "");
  const title = (block[0] ?? "").trim();
  if (top === -1) return { kind: "unknown", title };

  const cursorLines = block.filter((l) => l.trim().startsWith(`${CURSOR} `));
  const cursor = cursorLines.length === 1 ? cursorLines[0]!.trim().slice(CURSOR.length).trim() : null;
  // The footer is the last line; it is compared on its own, below.
  const text = block
    .slice(0, -1)
    .map((l) => l.replace(CURSOR, " "))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  for (const { spec, re, footers } of COMPILED) {
    if (!footers.includes(last)) continue;
    const m = re.exec(text);
    if (m === null) continue;
    if (cursor === null || !spec.options.includes(cursor)) {
      return { kind: "hold", dialog: spec.name, reason: "no cursor on a known option" };
    }
    if (!spec.check({ ...m.groups }, ctx)) {
      return { kind: "hold", dialog: spec.name, reason: "names something other than this launch" };
    }
    // MUTATION-ANCHOR launch-consent
    if (needsConsent(spec.name) && ctx.consent === "withheld") {
      return { kind: "hold", dialog: spec.name, reason: "the person has not consented to it", consent: true };
    }
    const keys = spec.keys(cursor);
    if (keys === null) return { kind: "hold", dialog: spec.name, reason: `cursor is on "${cursor}"` };
    return { kind: "answer", dialog: spec.name, keys };
  }
  return { kind: "unknown", title };
}

/* ------------------------------------------------------------------------- */
/* The first-run theme picker                                                 */
/* ------------------------------------------------------------------------- */

/**
 * The text-style picker Claude Code shows on the very FIRST launch under a
 * home it has not seen, before the login screens. It has no
 * "Enter to confirm" footer, so the dialog table above cannot see it, and an
 * agent nobody can type into (a native agent run by Burrow's agent host) would
 * sit on it forever.
 *
 * Choosing a colour scheme grants nothing and consents to nothing, so it is
 * answered: Enter, which keeps whichever entry is highlighted (the default).
 * Recognised by the same rule as every dialog here — the heading, the hint
 * line and the seven options word for word, in order, with exactly one cursor
 * on one of them. Anything else is not answered.
 *
 * Captured from Claude Code 2.1.295 at 80 and 120 columns; fixtures under
 * test/fixtures/claude-code-2.1.295-login/.
 */
export const THEME_HEADING = "Choose the text style that looks best with your terminal";
export const THEME_HINT = "To change this later, run /theme";
export const THEME_OPTIONS = [
  "Auto (match terminal)",
  "Dark mode",
  "Light mode",
  "Dark mode (colorblind-friendly)",
  "Light mode (colorblind-friendly)",
  "Dark mode (ANSI colors only)",
  "Light mode (ANSI colors only)",
] as const;

/** The check mark Claude Code puts before the currently applied theme. */
const APPLIED = "✔";

function classifyThemePicker(lines: string[]): DialogStep | null {
  const start = lines.findIndex((l) => l.trim() === THEME_HEADING);
  if (start === -1) return null;
  const rest = lines.slice(start + 1).filter((l) => l.trim() !== "");
  if (rest[0]?.trim() !== THEME_HINT) return null;
  const optionLines = rest.slice(1, 1 + THEME_OPTIONS.length);
  if (optionLines.length !== THEME_OPTIONS.length) return null;
  let cursors = 0;
  for (let i = 0; i < THEME_OPTIONS.length; i++) {
    let text = optionLines[i]!.trim();
    if (text.startsWith(`${CURSOR} `)) {
      cursors++;
      text = text.slice(CURSOR.length).trim();
    }
    if (text.startsWith(`${APPLIED} `)) text = text.slice(APPLIED.length).trim();
    if (text !== THEME_OPTIONS[i]) return null;
  }
  if (cursors !== 1) return { kind: "hold", dialog: "theme", reason: "no single cursor on a known option" };
  return { kind: "answer", dialog: "theme", keys: ["Enter"] };
}

/* ------------------------------------------------------------------------- */
/* The first-run security notes                                               */
/* ------------------------------------------------------------------------- */

/**
 * The last step of Claude Code 2.1.295's first-run onboarding, pushed with no
 * condition after theme / api-key / oauth. An unattended launch never sees it,
 * because `BURROW_UNATTENDED=1` seeds `hasCompletedOnboarding` first
 * (claude_onboarding.ts). This is the FALLBACK for a Claude Code that shows it
 * anyway (a seed that did not take, or a future CLI).
 *
 * It is a notice with one action, "Press Enter to continue…": no choice,
 * nothing granted, nothing consented to beyond reading it. Answered with
 * Enter, and only when the whole block is on screen word for word, in order,
 * with the prompt as the LAST line (so an agent quoting it in a transcript is
 * not it). Captured at 80 and 120 columns: Claude draws it 70 wide at both.
 * 2.1.354 dropped the ellipsis from the prompt and changed nothing else.
 */
export const SECURITY_NOTES_LINES = [
  "Security notes:",
  "1. Claude can make mistakes.",
  "You're responsible for Claude's actions and should always",
  "review them, especially when running code.",
  "2. Due to prompt injection risks, only use it with code you trust",
  "Learn more: https://code.claude.com/docs/en/security",
] as const;
export const SECURITY_NOTES_PROMPTS: readonly string[] = ["Press Enter to continue…", "Press Enter to continue"];

function classifySecurityNotes(lines: string[]): DialogStep | null {
  const block = lines.map((l) => l.trim()).filter((l) => l !== "");
  const prompt = block.pop();
  if (prompt === undefined || !SECURITY_NOTES_PROMPTS.includes(prompt)) return null;
  const n = SECURITY_NOTES_LINES.length;
  if (block.length < n) return null;
  const tail = block.slice(-n);
  for (let i = 0; i < n; i++) if (tail[i] !== SECURITY_NOTES_LINES[i]) return null;
  return { kind: "answer", dialog: "security-notes", keys: ["Enter"] };
}

/* ------------------------------------------------------------------------- */
/* Driving a real pane                                                        */
/* ------------------------------------------------------------------------- */

/**
 * How long to keep looking after a launch. Milliseconds.
 *
 * MEASURED on hive (Linux, load ~1.5, Claude Code 2.1.288): from
 * `tmux new-session` to Claude's input box took 2.7 s and 3.1 s for a fresh
 * folder with `--continue` — trust prompt, dev-channels warning, the
 * "No conversation found" exit, the fallback relaunch, and the dev-channels
 * warning a SECOND time. The first dialog was on screen 0.3–0.5 s in.
 *
 * 60 s is ~20× that. The slow case is a boot, when `suite restore` starts
 * every agent at once on a cold cache, each loading its MCP servers. Erring
 * long costs nothing: the poll stops as soon as the input box is up, and it
 * only ever answers exact matches. Erring short is the failure this exists to
 * remove — an agent parked at a dialog until someone ssh-es in.
 */
export const DIALOG_WINDOW_MS = 60_000;

/** Between captures. Each one is a `tmux capture-pane`; cheap. */
export const DIALOG_POLL_MS = 400;

/**
 * After sending keys, how long to wait for the screen to change before the
 * same screen may be answered again. Measured: a capture 400 ms after a Down
 * could still show the old cursor, and acting on it sent a second Down.
 */
export const DIALOG_RESEND_MS = 3_000;

export interface DialogIo {
  tmux: TmuxDeps;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** One line about this session: written to its session log. */
  log(session: string, line: string): void;
  /**
   * ONE ANSWERER PER SESSION. A launch poll ({@link answerLaunchDialogs})
   * claims its session for its whole window, and the watchdog's single look
   * ({@link answerOnce}) skips a claimed session. MEASURED live on rock
   * (Claude Code 2.1.289, 01a0d6b9 review round 2): the watchdog a detached
   * launch had just installed swept at load and sent a SECOND Enter 19 ms
   * after the poll's, onto a screen whose next frame defaults to "No, exit".
   * Absent (most tests): no claim is kept, as before.
   */
  claim?(session: string): void;
  release?(session: string): void;
  isClaimed?(session: string): boolean;
  /**
   * The session's recorded consent (launch_consent.ts), read on every look so
   * a revoke takes effect at the next sweep. Absent (most tests): null.
   */
  consent?(session: string): LaunchConsent | null;
}

export interface AnswerOptions {
  session: string;
  cwd: string;
  home?: string;
  /** See `DialogContext.apiKey`. */
  apiKey?: string;
  /** See `DialogContext.consent`. Absent: the session's record through `DialogIo.consent`. */
  consent?: LaunchConsent | null;
  windowMs?: number;
  pollMs?: number;
}

export interface Answer {
  dialog: DialogName;
  keys: string[];
}

export interface AnswerResult {
  /**
   * `needs_consent`: a launch warning is on screen and the person's consent
   * is withheld. Nothing was sent to it, and the poll stops at once rather
   * than waiting out its window: only the person can move it on.
   */
  outcome: "ready" | "timeout" | "gone" | "needs_consent";
  answered: Answer[];
  /** For `needs_consent`: the screen that waits for the person. */
  waiting_on?: DialogName;
  /** For `ready`: the frame on which the input box was seen. */
  pane?: string;
}

/** tmux's exact-match target for a session's active pane. See rule 3. */
export function exactTarget(session: string): string {
  return `=${session}:`;
}

export function dialogCaptureArgv(session: string, tmux: string = TMUX): string[] {
  return [tmux, "capture-pane", "-p", "-t", exactTarget(session)];
}

/** Key NAMES, deliberately without `-l`: "Down" and "Enter" are keys, not words. */
export function dialogKeysArgv(session: string, keys: string[], tmux: string = TMUX): string[] {
  return [tmux, "send-keys", "-t", exactTarget(session), ...keys];
}

/**
 * Watch one freshly launched session and answer the dialogs we know, until
 * Claude's input box is up, the session is gone, or the window closes.
 *
 * Never throws for a tmux failure: a capture that fails means the session is
 * gone, which is an outcome, not an error.
 */
export async function answerLaunchDialogs(io: DialogIo, opts: AnswerOptions): Promise<AnswerResult> {
  io.claim?.(opts.session);
  try {
    return await pollLaunchDialogs(io, opts);
  } finally {
    io.release?.(opts.session);
  }
}

async function pollLaunchDialogs(io: DialogIo, opts: AnswerOptions): Promise<AnswerResult> {
  const tmux = resolveTmux(io.tmux.which);
  const windowMs = opts.windowMs ?? DIALOG_WINDOW_MS;
  const pollMs = opts.pollMs ?? DIALOG_POLL_MS;
  const ctx: DialogContext = { cwd: opts.cwd, home: opts.home, apiKey: opts.apiKey, consent: consentFor(io, opts) };
  const deadline = io.now() + windowMs;
  const answered: Answer[] = [];
  let lastSent: { pane: string; at: number } | null = null;
  const reported = new Set<string>();

  for (;;) {
    const cap = await io.tmux.run(dialogCaptureArgv(opts.session, tmux));
    if (cap.exitCode !== 0) {
      io.log(opts.session, `launch dialogs: session ended (${answered.length} answered)`);
      return { outcome: "gone", answered };
    }
    // Any change since our last send means the send landed (or something else
    // happened); either way the next identical screen is a NEW screen. This is
    // what lets the dev-channels warning be answered a second time after the
    // --continue fallback relaunches Claude.
    if (lastSent !== null && cap.stdout !== lastSent.pane) lastSent = null;
    const step = classifyPane(cap.stdout, ctx);
    if (step.kind === "ready") return { outcome: "ready", answered, pane: cap.stdout };

    if (step.kind === "answer") {
      const fresh = lastSent === null || io.now() - lastSent.at >= DIALOG_RESEND_MS;
      if (fresh) {
        await io.tmux.run(dialogKeysArgv(opts.session, step.keys, tmux));
        answered.push({ dialog: step.dialog, keys: step.keys });
        io.log(opts.session, `launch dialogs: answered ${step.dialog} with ${step.keys.join(" ")}`);
        lastSent = { pane: cap.stdout, at: io.now() };
      }
    } else if (step.kind === "hold" && step.consent === true) {
      io.log(opts.session, `launch dialogs: NOT answering ${step.dialog}: ${step.reason}; it waits for the person`);
      return { outcome: "needs_consent", answered, waiting_on: step.dialog, pane: cap.stdout };
    } else if (step.kind === "unknown" || step.kind === "hold") {
      const what = step.kind === "unknown" ? `unrecognised dialog "${step.title}"` : `${step.dialog}: ${step.reason}`;
      if (!reported.has(what)) {
        reported.add(what);
        io.log(opts.session, `launch dialogs: NOT answering ${what}`);
      }
    }

    if (io.now() >= deadline) {
      io.log(
        opts.session,
        `launch dialogs: gave up after ${Math.round(windowMs / 1000)}s without seeing Claude's input box ` +
          `(${answered.length} answered); the pane is left as it is`,
      );
      return { outcome: "timeout", answered };
    }
    await io.sleep(pollMs);
  }
}

/** The consent the answer is held to: the caller's, else the session's record, else none recorded. */
function consentFor(io: DialogIo, opts: AnswerOptions): LaunchConsent | null {
  if (opts.consent !== undefined) return opts.consent;
  return io.consent?.(opts.session) ?? null;
}

/**
 * One look, one answer at most. For the watchdog's sweep, which comes round
 * again a minute later anyway — so it never needs to wait for a redraw.
 */
export async function answerOnce(io: DialogIo, opts: AnswerOptions): Promise<Answer | null> {
  // A launch poll owns this session's dialogs right now: never a second key.
  if (io.isClaimed?.(opts.session) === true) return null;
  const tmux = resolveTmux(io.tmux.which);
  const cap = await io.tmux.run(dialogCaptureArgv(opts.session, tmux));
  if (cap.exitCode !== 0) return null;
  const step = classifyPane(cap.stdout, { cwd: opts.cwd, home: opts.home, apiKey: opts.apiKey, consent: consentFor(io, opts) });
  if (step.kind !== "answer") return null;
  await io.tmux.run(dialogKeysArgv(opts.session, step.keys, tmux));
  io.log(opts.session, `launch dialogs: answered ${step.dialog} with ${step.keys.join(" ")} (watchdog)`);
  return { dialog: step.dialog, keys: step.keys };
}

/* ------------------------------------------------------------------------- */
/* The session log                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Per-session log, next to the restore roster. Every key this module sends is
 * written here, so "why did my agent trust that folder" has an answer on disk.
 */
export function sessionLogPath(home: string, session: string, env: Record<string, string | undefined> = process.env): string {
  return `${stateEntry("sessions", { ...env, HOME: home === "" ? "/" : home })}/${session}.log`;
}

/**
 * Append a timestamped line to the session log, and mirror it to `echo`
 * (stderr for the CLI). A log that cannot be written must not stop an agent,
 * so a write failure is reported through `echo` and swallowed.
 */
export function sessionLogger(
  home: string,
  echo: (line: string) => void,
  now: () => Date = () => new Date(),
): (session: string, line: string) => void {
  return (session, line) => {
    echo(`${session}: ${line}`);
    const path = sessionLogPath(home, session);
    try {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${now().toISOString()} ${line}\n`);
    } catch (error) {
      echo(`${session}: could not write ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

/** The claim file a launch poll holds for its session: its pid, one line. Beside the session log. */
export function claimPath(home: string, session: string, env: Record<string, string | undefined> = process.env): string {
  return `${stateEntry("sessions", { ...env, HOME: home === "" ? "/" : home })}/${session}.answering`;
}

/**
 * A claim counts while its pid is alive and it is younger than a poll window
 * plus a margin, so a crashed poller's claim lapses on its own and the
 * watchdog takes the session back.
 */
export const CLAIM_MAX_AGE_MS = DIALOG_WINDOW_MS + 30_000;

/** The claim as files: write our pid, remove only our own, honour a live and recent one. */
export function fileClaims(
  home: string,
  pid: number = process.pid,
  alive: (pid: number) => boolean = (p) => {
    try {
      process.kill(p, 0);
      return true;
    } catch (e) {
      return (e as { code?: string }).code === "EPERM";
    }
  },
): Required<Pick<DialogIo, "claim" | "release" | "isClaimed">> {
  return {
    claim: (session) => {
      try {
        const path = claimPath(home, session);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${pid}\n`);
      } catch {
        /* no claim: the watchdog may also look, as before */
      }
    },
    release: (session) => {
      try {
        const path = claimPath(home, session);
        if (readFileSync(path, "utf8").trim() === String(pid)) unlinkSync(path);
      } catch {
        /* already gone */
      }
    },
    isClaimed: (session) => {
      try {
        const path = claimPath(home, session);
        if (Date.now() - statSync(path).mtimeMs > CLAIM_MAX_AGE_MS) return false;
        const held = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
        return Number.isInteger(held) && held > 0 && alive(held);
      } catch {
        return false;
      }
    },
  };
}

/** Live wiring for the poll. */
export function liveDialogIo(tmux: TmuxDeps, home: string, echo: (line: string) => void): DialogIo {
  return {
    tmux,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: sessionLogger(home, echo),
    ...fileClaims(home),
    consent: (session) => readConsent(consentPath(home, session)),
  };
}
