/**
 * THE PERSON'S CONSENT to the two Claude Code launch warnings that accept a
 * risk on their behalf (01a22e1d stage 6, the Mac app's fresh-Mac walk).
 *
 * Every `burrow claude` agent runs with `--dangerously-skip-permissions` and
 * `--dangerously-load-development-channels server:burrow-channel`. Claude Code
 * then shows two full-screen warnings:
 *
 *   bypass-permissions  "Claude Code running in Bypass Permissions mode ...
 *                        you accept all responsibility"  (once per machine)
 *   dev-channels        "Loading development channels"  (every launch)
 *
 * Answering either one accepts that risk. On a fresh Mac the CLI used to
 * answer both by itself, in the background, after the desktop app had already
 * reported the start as failed: the person never said yes. That is the defect
 * this module closes.
 *
 * THE RULE. Those two screens are answered only for a session whose consent
 * is recorded as `granted`. Consent is recorded per SESSION, beside the
 * session log, so every answerer reads the same record: the launch poll, the
 * watchdog's sweep, `burrow restore` after a reboot, and a session restart.
 *
 *   granted   `burrow claude` in a terminal (the person typed the command that
 *             names both flags, and is attached to the session), or
 *             `burrow claude --detach --accept-launch-warnings` (the desktop
 *             app passes it ONLY after the person said yes in the app).
 *   withheld  `burrow claude --detach` without that flag, or
 *             `burrow consent --withhold` (the app's Settings revoke).
 *   (none)    a session started before this release. Answered as before, so a
 *             fleet upgraded in place still comes back after a reboot. Every
 *             session started by this release has a record.
 *
 * The other screens (folder trust, theme, security notes, a project MCP
 * server, the API-key confirmation) are unchanged: see claude_dialogs.ts.
 *
 * WHY NOT `--channels`. Claude Code's approved `--channels` path registers only
 * channel PLUGINS on Anthropic's allowlist (or an organisation's
 * `allowedChannelPlugins` on Team and Enterprise plans). burrow-channel is a
 * local MCP server (`server:burrow-channel`), which `--channels` does not
 * register at all, so the dev-channels screen cannot be removed that way today:
 * it is asked about, not removed. (code.claude.com/docs/en/channels-reference,
 * "Test during the research preview", read 2026-12-01.)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stateEntry } from "./paths.ts";

/** The launch warnings that accept a risk for the person: answered only with their consent. */
export const CONSENT_DIALOGS = ["bypass-permissions", "dev-channels"] as const;

export type LaunchConsent = "granted" | "withheld";

/** Who recorded it. Words, never a secret. */
export type ConsentSource = "terminal" | "accept-launch-warnings-flag" | "detach-without-flag" | "consent-verb";

export interface ConsentRecord {
  version: 1;
  session: string;
  launch_warnings: LaunchConsent;
  by: ConsentSource;
  at: string;
}

/** `<state>/burrow/sessions/<session>.consent.json`, beside the session log and launch record. */
export function consentPath(home: string, session: string, env: Record<string, string | undefined> = process.env): string {
  return `${stateEntry("sessions", { ...env, HOME: home === "" ? "/" : home })}/${session}.consent.json`;
}

/** The recorded consent, or null when none is recorded (or it cannot be read). */
export function readConsent(path: string): LaunchConsent | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ConsentRecord>;
    return raw.launch_warnings === "granted" || raw.launch_warnings === "withheld" ? raw.launch_warnings : "withheld";
  } catch {
    // A record that exists but cannot be read is never read as consent.
    return "withheld";
  }
}

/** Atomic write (temp file, then rename), mode 0600. */
export function writeConsent(path: string, record: ConsentRecord): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** The record a launch writes, decided from how it was started. */
export function launchConsentRecord(
  session: string,
  launch: { detach: boolean; acceptLaunchWarnings: boolean },
  now: Date = new Date(),
): ConsentRecord {
  const granted = !launch.detach || launch.acceptLaunchWarnings;
  return {
    version: 1,
    session,
    launch_warnings: granted ? "granted" : "withheld",
    by: !launch.detach ? "terminal" : launch.acceptLaunchWarnings ? "accept-launch-warnings-flag" : "detach-without-flag",
    at: now.toISOString(),
  };
}

/** Whether a dialog accepts a risk for the person, and so needs their consent. */
export function needsConsent(dialog: string): boolean {
  return (CONSENT_DIALOGS as readonly string[]).includes(dialog);
}
