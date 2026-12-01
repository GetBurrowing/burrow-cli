/**
 * `burrow consent [--root DIR] [--grant | --withhold] [--json]`
 *
 * Shows, or records, the person's consent to Claude Code's launch warnings
 * (Bypass Permissions mode and the development channel) for the agent in DIR
 * (default: the current folder). See src/launch_consent.ts for the rule.
 *
 * The desktop app's Settings "revoke" runs `--withhold`: from then on no
 * answerer (the watchdog's sweep, `burrow restore` after a reboot, a restart)
 * answers either screen for that agent until consent is granted again, which
 * the app does only after the person says yes (`burrow claude --detach
 * --accept-launch-warnings`). A running agent is left as it is.
 *
 * `--json`: ONE document on stdout, `{contract_version, session, dir,
 * launch_warnings}` with `launch_warnings` one of granted | withheld | null.
 */
import { agentConfigFor, canonicalDir } from "../agent_connections.ts";
import { consentPath, readConsent, writeConsent, type ConsentRecord, type LaunchConsent } from "../launch_consent.ts";
import { sessionNameFromConfig } from "../tmux.ts";
import { CLI_NAME } from "../version.ts";

export interface ConsentDeps {
  env: Record<string, string | undefined>;
  cwd: string;
  now(): Date;
  out(text: string): void;
  err(text: string): void;
}

export interface ConsentDocument {
  contract_version: 1;
  session: string;
  dir: string;
  launch_warnings: LaunchConsent | null;
}

export const CONSENT_USAGE = `usage: ${CLI_NAME} consent [--root DIR] [--grant | --withhold] [--json]`;

export function runConsent(args: string[], deps: ConsentDeps): number {
  let root: string | undefined;
  let change: LaunchConsent | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--root" && args[i + 1] !== undefined) {
      root = args[++i];
    } else if (a === "--grant" || a === "--withhold") {
      if (change !== undefined) {
        deps.err(`${CLI_NAME} consent: --grant and --withhold are exclusive\n${CONSENT_USAGE}\n`);
        return 2;
      }
      change = a === "--grant" ? "granted" : "withheld";
    } else if (a === "--json") {
      json = true;
    } else {
      deps.err(`${CLI_NAME} consent: unknown argument ${JSON.stringify(a)}\n${CONSENT_USAGE}\n`);
      return 2;
    }
  }
  const dir = canonicalDir(root ?? deps.cwd);
  const session = sessionNameFromConfig(agentConfigFor(deps.env, dir), dir);
  const path = consentPath(deps.env.HOME ?? "", session, deps.env);
  if (change !== undefined) {
    const record: ConsentRecord = { version: 1, session, launch_warnings: change, by: "consent-verb", at: deps.now().toISOString() };
    writeConsent(path, record);
  }
  const doc: ConsentDocument = { contract_version: 1, session, dir, launch_warnings: readConsent(path) };
  if (json) deps.out(`${JSON.stringify(doc, null, 2)}\n`);
  else deps.out(`${session}: launch warnings ${doc.launch_warnings ?? "not recorded"}\n`);
  return 0;
}

export function liveConsentDeps(env: Record<string, string | undefined> = process.env): ConsentDeps {
  return {
    env,
    cwd: process.cwd(),
    now: () => new Date(),
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
  };
}
