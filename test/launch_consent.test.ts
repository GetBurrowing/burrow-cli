/**
 * CONSENT TO THE LAUNCH WARNINGS (01a22e1d stage 6; src/launch_consent.ts).
 *
 * On a fresh Mac (wind, 2026-12-01) the desktop app's Start reported failure,
 * and then the CLI answered Claude Code's Bypass Permissions warning and its
 * development-channels warning by itself, in the background. Nobody had said
 * yes. These tests pin the rule that replaced that:
 *
 *  - a detached start WITHOUT `--accept-launch-warnings` stops at the screen,
 *    sends NO key, and says which question waits (exit 3,
 *    `claude_first_run_question`); the watchdog's sweep sends none either;
 *  - WITH it, both screens are answered and the start waits for the input box;
 *  - a second start on a live (or parked) session reuses it: never
 *    "duplicate session", never "tmux could not create";
 *  - a session tmux has but the process list misses is not reported as an
 *    agent that "exited immediately".
 *
 * A real tmux on a private socket directory and a fake `claude`
 * (test/fixtures/fake-claude-first-run) that draws the recorded 2.1.288
 * screens and logs every key it receives.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { answerOnce, classifyPane, liveDialogIo } from "../src/claude_dialogs.ts";
import { writeLaunchRecord } from "../src/claude_launch.ts";
import { runClaude, type ClaudeDeps, type DetachDocument } from "../src/commands/claude.ts";
import { runConsent } from "../src/commands/consent.ts";
import { emptyConfig } from "../src/config.ts";
import { consentPath, launchConsentRecord, readConsent, writeConsent } from "../src/launch_consent.ts";
import { createStore } from "../src/secrets.ts";
import { detectState, killSessionArgv, liveTmuxDeps, sessionNameFromConfig, type TmuxDeps } from "../src/tmux.ts";

const ROOT = mkdtempSync(resolve(tmpdir(), "burrow-consent-"));
const SOCKET_DIR = resolve(ROOT, "sock");
const BIN = resolve(ROOT, "bin");
const HOME = resolve(ROOT, "home");
for (const d of [SOCKET_DIR, BIN, HOME]) mkdirSync(d);

const FAKE = resolve(import.meta.dir, "fixtures", "fake-claude-first-run", "claude.js");
const DIALOGS = resolve(import.meta.dir, "fixtures", "claude-code-2.1.288-dialogs");
writeFileSync(resolve(BIN, "claude"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`);
chmodSync(resolve(BIN, "claude"), 0o755);

const BASE_ENV: Record<string, string | undefined> = {
  ...process.env,
  HOME,
  PATH: `${BIN}:${process.env.PATH ?? ""}`,
  TMUX_TMPDIR: SOCKET_DIR,
  TMUX: "",
};
const tmux = liveTmuxDeps(BASE_ENV);
const HAVE_TMUX = tmux.which("tmux") !== null;
const sessions = new Set<string>();

afterAll(async () => {
  for (const s of sessions) await tmux.run(killSessionArgv(s));
  await tmux.run(["tmux", "kill-server"]);
  rmSync(ROOT, { recursive: true, force: true });
});

interface Agent {
  cwd: string;
  session: string;
  keys: string;
  env: Record<string, string | undefined>;
}

let n = 0;
function agent(): Agent {
  const cwd = resolve(ROOT, `agent-${++n}`);
  mkdirSync(cwd);
  const keys = resolve(cwd, ".fake-claude-keys.log");
  const session = sessionNameFromConfig(emptyConfig(), cwd);
  sessions.add(session);
  return { cwd, session, keys, env: { ...BASE_ENV } };
}

const keysOf = (a: Agent): string[] => (existsSync(a.keys) ? readFileSync(a.keys, "utf8").trim().split("\n").filter((l) => l !== "") : []);

/** A tmux whose `list-panes` never lists anything: the process-list miss seen on wind. */
function blindTmux(env: Record<string, string | undefined>): TmuxDeps {
  const live = liveTmuxDeps(env);
  return {
    ...live,
    run: async (argv) => (argv[1] === "list-panes" ? { exitCode: 0, stdout: "", stderr: "" } : live.run(argv)),
  };
}

async function start(a: Agent, opts: { consent: boolean; tmux?: TmuxDeps }): Promise<{ code: number; doc: DetachDocument; err: string[] }> {
  const t = opts.tmux ?? liveTmuxDeps(a.env);
  const err: string[] = [];
  let emitted = "";
  const deps: ClaudeDeps = {
    tmux: t,
    env: a.env,
    cwd: a.cwd,
    store: createStore(),
    config: emptyConfig(),
    statePath: resolve(ROOT, "state.json"),
    color: false,
    platform: process.platform,
    prompter: {
      ask: async () => {
        throw new Error("a detached start never prompts");
      },
      askSecret: async () => "",
      say: () => {},
    },
    out: () => {},
    err: (l) => void err.push(l),
    emitJson: (text) => void (emitted += text),
    exec: async () => {
      throw new Error("a detached start never attaches");
    },
    dialogs: { ...liveDialogIo(t, HOME, () => {}), sleep: (ms) => Bun.sleep(Math.min(ms, 200)) },
    writeLaunch: writeLaunchRecord,
    writeConsent,
  };
  const code = await runClaude(deps, { userArgs: [], force: false, detach: true, json: true, acceptLaunchWarnings: opts.consent });
  return { code, doc: JSON.parse(emitted) as DetachDocument, err };
}

/* ------------------------------------------------------------------------- */
/* The rule, without a terminal                                               */
/* ------------------------------------------------------------------------- */

describe("classifyPane: the launch warnings wait for the person's consent", () => {
  const bypass = readFileSync(resolve(DIALOGS, "bypass-permissions.120.txt"), "utf8");
  const devch = readFileSync(resolve(DIALOGS, "dev-channels.80.txt"), "utf8").replace("server:suite-channel", "server:burrow-channel");
  const trust = readFileSync(resolve(DIALOGS, "trust-folder.120.txt"), "utf8");

  test("CONSENT WITHHELD: bypass-permissions and dev-channels are held, never answered", () => {
    expect(classifyPane(bypass, { consent: "withheld" })).toEqual({
      kind: "hold",
      dialog: "bypass-permissions",
      reason: "the person has not consented to it",
      consent: true,
    });
    expect(classifyPane(devch, { consent: "withheld" })).toMatchObject({ kind: "hold", dialog: "dev-channels", consent: true });
  });

  test("CONSENT GRANTED: both are answered; NO RECORD (a session from before the rule): answered as before", () => {
    expect(classifyPane(bypass, { consent: "granted" })).toEqual({ kind: "answer", dialog: "bypass-permissions", keys: ["Down"] });
    expect(classifyPane(devch, { consent: "granted" })).toEqual({ kind: "answer", dialog: "dev-channels", keys: ["1"] });
    expect(classifyPane(bypass, { consent: null })).toMatchObject({ kind: "answer" });
  });

  test("the other screens are not consent screens: folder trust is decided as before", () => {
    const step = classifyPane(trust, { cwd: "/srv/agents/work", consent: "withheld" });
    expect(step).toMatchObject({ kind: "answer", dialog: "trust-folder" });
  });

  test("a launch records granted only from a terminal or with the flag; a bare --detach records withheld", () => {
    expect(launchConsentRecord("s", { detach: false, acceptLaunchWarnings: false }).launch_warnings).toBe("granted");
    expect(launchConsentRecord("s", { detach: true, acceptLaunchWarnings: true }).launch_warnings).toBe("granted");
    expect(launchConsentRecord("s", { detach: true, acceptLaunchWarnings: false }).launch_warnings).toBe("withheld");
  });

  test("an unreadable record is never read as consent", () => {
    const path = resolve(ROOT, "garbled.consent.json");
    writeFileSync(path, "{not json");
    expect(readConsent(path)).toBe("withheld");
    expect(readConsent(resolve(ROOT, "absent.consent.json"))).toBeNull();
  });

  test("`burrow consent --withhold` records withheld for the folder's session; --grant records granted", () => {
    const cwd = resolve(ROOT, "consent-verb");
    mkdirSync(cwd);
    const out: string[] = [];
    const deps = { env: { ...BASE_ENV }, cwd, now: () => new Date(0), out: (t: string) => void out.push(t), err: () => {} };
    expect(runConsent(["--withhold", "--json"], deps)).toBe(0);
    const doc = JSON.parse(out.at(-1) ?? "{}") as { session: string; launch_warnings: string };
    expect(doc.launch_warnings).toBe("withheld");
    expect(readConsent(consentPath(HOME, doc.session, BASE_ENV))).toBe("withheld");
    expect(runConsent(["--grant", "--json"], deps)).toBe(0);
    expect(readConsent(consentPath(HOME, doc.session, BASE_ENV))).toBe("granted");
    expect(runConsent(["--grant", "--withhold"], deps)).toBe(2);
  });
});

/* ------------------------------------------------------------------------- */
/* A real tmux, a fake Claude Code                                           */
/* ------------------------------------------------------------------------- */

test("the real-tmux consent tests below are not silently skipped", () => {
  expect(HAVE_TMUX).toBe(true);
});

describe.if(HAVE_TMUX)("burrow claude --detach on a fresh Mac's first-run screens (real tmux)", () => {
  test(
    "NO CONSENT: the start stops at the bypass screen, sends NO key, and names the question (exit 3)",
    async () => {
      const a = agent();
      const r = await start(a, { consent: false });
      expect(r.code).toBe(3);
      expect(r.doc.error?.code).toBe("claude_first_run_question");
      expect(r.doc.error?.message).toContain("Claude Code is waiting on a first-run question (bypass-permissions)");
      expect(r.doc.waiting_on).toBe("bypass-permissions");
      expect(r.doc.human_steps.map((s) => s.kind)).toEqual(["consent_launch_warnings"]);
      expect(r.doc.state).toBe("live");
      expect(r.doc.error?.message).not.toContain("tmux could not create");
      // Nothing was typed into Claude, and the session is left for the person.
      await Bun.sleep(500);
      expect(keysOf(a)).toEqual([]);
      expect(readConsent(consentPath(HOME, a.session, BASE_ENV))).toBe("withheld");

      // The watchdog's sweep reads the same record and sends nothing either.
      expect(await answerOnce(liveDialogIo(liveTmuxDeps(a.env), HOME, () => {}), { session: a.session, cwd: a.cwd, home: HOME })).toBeNull();
      await Bun.sleep(300);
      expect(keysOf(a)).toEqual([]);
    },
    45_000,
  );

  test(
    "WITH CONSENT (--accept-launch-warnings): both screens are answered and the start waits for the input box",
    async () => {
      const a = agent();
      const r = await start(a, { consent: true });
      expect(r.code).toBe(0);
      expect(r.doc).toMatchObject({ state: "live", created: true, pane_state: "ready", waiting_on: null, error: null });
      expect(keysOf(a)).toEqual(["bypass:Down", "bypass:Enter", 'devch:"1"']);
      expect(readConsent(consentPath(HOME, a.session, BASE_ENV))).toBe("granted");
    },
    45_000,
  );

  test(
    "IDEMPOTENT: a second start on the live session succeeds and reuses it (created false, no new keys)",
    async () => {
      const a = agent();
      expect((await start(a, { consent: true })).code).toBe(0);
      const again = await start(a, { consent: true });
      expect(again.code).toBe(0);
      expect(again.doc).toMatchObject({ session: a.session, state: "live", created: false, pane_state: "ready", error: null });
      expect(keysOf(a)).toEqual(["bypass:Down", "bypass:Enter", 'devch:"1"']);
    },
    60_000,
  );

  test(
    "IDEMPOTENT (wind): a session parked at the bypass screen is reused by the next start, which answers it once consent is given",
    async () => {
      const a = agent();
      expect((await start(a, { consent: false })).code).toBe(3);
      const again = await start(a, { consent: true });
      expect(again.err.join("\n")).not.toContain("duplicate session");
      expect(again.code).toBe(0);
      expect(again.doc).toMatchObject({ session: a.session, created: false, pane_state: "ready", error: null });
      expect(keysOf(a)).toEqual(["bypass:Down", "bypass:Enter", 'devch:"1"']);
    },
    60_000,
  );

  test(
    "PROCESS-LIST MISS: a session tmux has, whose agent `ps` does not show, is neither 'exited immediately' nor 'duplicate session'",
    async () => {
      const a = agent();
      const blind = blindTmux(a.env);
      // First start: before this fix the settle check read the miss as
      // "created and exited immediately" (exit 5) and left the session up.
      const first = await start(a, { consent: true, tmux: blind });
      expect(first.doc.error?.code ?? null).not.toBe("session_died");
      expect(first.code).toBe(0);
      expect(first.doc.pane_state).toBe("ready");
      // Second start: before this fix it ran `new-session` again -> "duplicate session".
      const again = await start(a, { consent: true, tmux: blind });
      expect(again.doc.error?.code ?? null).not.toBe("tmux_create_failed");
      expect(again.code).toBe(0);
      expect(again.doc.created).toBe(false);
      expect(await detectState(a.session, liveTmuxDeps(a.env))).toBe("live");
    },
    60_000,
  );

  test(
    "REPLACED ON PURPOSE: a same-name session with no Claude Code in it is replaced once, never 'could not create'",
    async () => {
      const a = agent();
      const live = liveTmuxDeps(a.env);
      // A leftover shell under the agent's own name, invisible to the process-list read.
      expect((await live.run(["tmux", "new-session", "-d", "-s", a.session, "sleep 300"])).exitCode).toBe(0);
      const r = await start(a, { consent: true, tmux: blindTmux(a.env) });
      expect(r.err.join("\n")).toContain(`replacing ${a.session}`);
      expect(r.doc.error?.code ?? null).not.toBe("tmux_create_failed");
      expect(r.code).toBe(0);
      expect(r.doc).toMatchObject({ created: true, pane_state: "ready" });
      expect(keysOf(a)).toEqual(["bypass:Down", "bypass:Enter", 'devch:"1"']);
    },
    60_000,
  );
});
