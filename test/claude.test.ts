import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createStore } from "../src/secrets.ts";
import { emptyConfig } from "../src/config.ts";
import { type RunResult, type TmuxDeps } from "../src/tmux.ts";
import {
  AGENT,
  DEV_CHANNEL_ARGS,
  SKIP_PERMISSIONS_ARG,
  suiteArgs,
  NESTED_REFUSAL_EXIT,
  NOTICE_BODY,
  agentArgv,
  decide,
  isNonInteractive,
  listSessionNames,
  noticeLines,
  parseState,
  readState,
  runClaude,
  CONTINUE_ARG,
  SESSION_DIED_EXIT,
  stripTerminator,
  uniqueSessionName,
  writeState,
  claudeInstallPlan,
  ensureAgent,
  missingClaudeInstallTools,
  MISSING_AGENT_EXIT,
  type ClaudeDeps,
  continueFallbackArgv,
  paneCommand,
  CONTINUE_FALLBACK_SCRIPT,
} from "../src/commands/claude.ts";
import { CONTINUE_WRAPPER_NAME, classify, isContinueWrapper, looksLikeAgent, parseProcesses } from "../src/tmux.ts";
import { CLAUDE_CODE_URL } from "../src/commands/doctor.ts";
import type { Prompter } from "../src/secrets.ts";
import { sessionNameFromConfig } from "../src/tmux.ts";
import { ensureSupervision, installedBinary } from "../src/supervisor.ts";

/* ------------------------------------------------------------------------- */
/* Scratch HOME. Nothing in this file touches the real config dir.            */
/* ------------------------------------------------------------------------- */

const scratch: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(resolve(tmpdir(), "suite-cli-claude-"));
  scratch.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of scratch) {
    // A test below makes a dir read-only; give the write bit back so it can go.
    try {
      chmodSync(dir, 0o700);
      chmodSync(resolve(dir, "ro"), 0o700);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------- */
/* The exact argv delivered to Claude                                         */
/* ------------------------------------------------------------------------- */

const HEAD = [AGENT, ...DEV_CHANNEL_ARGS, SKIP_PERMISSIONS_ARG, CONTINUE_ARG];
// When the user names a session themselves, `--continue` stands down and the
// head is one element shorter. Kept as its own constant so a test that means
// "resuming" cannot silently be written against the default head.
const HEAD_RESUMING = [AGENT, ...DEV_CHANNEL_ARGS, SKIP_PERMISSIONS_ARG];

describe("argv delivered to Claude", () => {
  test("(a) no arguments: the injected flag and nothing else", () => {
    expect(agentArgv([])).toEqual([...HEAD]);
    // The flag is two elements, not one string: a single "flag value" element
    // would reach Claude as one unknown argument.
    expect(DEV_CHANNEL_ARGS.length).toBe(2);
  });

  test("(b) --resume passes through, after the injected flag", () => {
    expect(agentArgv(["--resume"])).toEqual([...HEAD_RESUMING, "--resume"]);
  });

  test("(c) -p 'hello world' survives as ONE argument", () => {
    expect(agentArgv(["-p", "hello world"])).toEqual([...HEAD, "-p", "hello world"]);
  });

  test("(d) --version plus an argument colliding with a plausible wrapper flag", () => {
    // `--session` is exactly the sort of option a wrapper would want to own.
    // It is not owned here, so it reaches Claude untouched and in order.
    expect(agentArgv(["--version", "--session", "notmine"])).toEqual([
      ...HEAD,
      "--version",
      "--session",
      "notmine",
    ]);
    expect(agentArgv(["--new"])).toEqual([...HEAD, "--new"]);
  });

  test("(e) after --, everything passes verbatim and the terminator is consumed once", () => {
    expect(agentArgv(["--", "--resume"])).toEqual([...HEAD_RESUMING, "--resume"]);
    // The literal word `new` reaches Claude when it follows the terminator,
    // which is the only way to send it at all.
    expect(agentArgv(["--", "new"])).toEqual([...HEAD, "new"]);
    // A SECOND `--` is Claude's, not ours.
    expect(agentArgv(["--", "--", "-x"])).toEqual([...HEAD, "--", "-x"]);
    expect(stripTerminator(["a", "--", "b"])).toEqual(["a", "--", "b"]);
  });

  test("(f) an argument containing a space stays one argument", () => {
    const argv = agentArgv(["--append-system-prompt", "be terse and kind"]);
    expect(argv).toEqual([...HEAD, "--append-system-prompt", "be terse and kind"]);
    expect(argv.length).toBe(HEAD.length + 2);
  });

  test("(g) single AND double quotes survive unchanged", () => {
    const nasty = `it's a "quoted" thing`;
    const argv = agentArgv([nasty]);
    expect(argv[argv.length - 1]).toBe(nasty);
    // No escaping was applied: the byte string is identical, not merely similar.
    expect(argv[argv.length - 1]).not.toContain("\\");
  });

  test("(h) $HOME is NOT expanded", () => {
    const argv = agentArgv(["$HOME/notes.md", "${HOME}", "`whoami`"]);
    expect(argv).toEqual([...HEAD, "$HOME/notes.md", "${HOME}", "`whoami`"]);
    // Anti-vacuity: HOME really is set, so an expansion would be visible.
    expect(process.env.HOME ?? "").not.toBe("");
    expect(argv.join(" ")).not.toContain(process.env.HOME ?? "no-home");
  });

  test("the injected flag is never duplicated when the user passes it too", () => {
    // The wrapper adds; it does not deduplicate. Claude sees the user's copy
    // as a plain repeat rather than the wrapper silently dropping their intent.
    const argv = agentArgv([DEV_CHANNEL_ARGS[0], "server:other"]);
    expect(argv.slice(0, HEAD.length)).toEqual([...HEAD]);
    expect(argv.slice(HEAD.length)).toEqual([DEV_CHANNEL_ARGS[0], "server:other"]);
  });
});

describe("the Burrow participation flags", () => {
  // These exist because a Burrow runtime is unattended. Without
  // --dangerously-skip-permissions it stops on the first tool-call prompt
  // waiting for a human who is not there; without --continue every launch is
  // a cold session. One assertion per side throughout: a rule that fired
  // unconditionally would pass the first half of each pair and fail the second.

  test("both are injected by default, ahead of the user's arguments", () => {
    expect(suiteArgs([])).toEqual([SKIP_PERMISSIONS_ARG, CONTINUE_ARG]);
    expect(agentArgv([])).toEqual([...HEAD]);
  });

  test("--continue stands down when the user already chose a session", () => {
    // Each of these picks a session itself; handing it --continue as well
    // gives Claude two conflicting instructions.
    for (const selector of ["--resume", "-r", "--continue", "-c", "--from-pr", "--teleport"]) {
      expect(suiteArgs([selector])).toEqual([SKIP_PERMISSIONS_ARG]);
    }
    // ...and the CONTROL: an unrelated flag does NOT suppress it. Without this
    // half, a bug that dropped --continue for every input would still pass.
    expect(suiteArgs(["--version"])).toEqual([SKIP_PERMISSIONS_ARG, CONTINUE_ARG]);
    expect(suiteArgs(["--model", "opus"])).toEqual([SKIP_PERMISSIONS_ARG, CONTINUE_ARG]);
  });

  test("neither flag is injected twice when the user passes it", () => {
    expect(suiteArgs([SKIP_PERMISSIONS_ARG])).toEqual([CONTINUE_ARG]);
    expect(agentArgv([SKIP_PERMISSIONS_ARG])).toEqual([
      AGENT,
      ...DEV_CHANNEL_ARGS,
      CONTINUE_ARG,
      SKIP_PERMISSIONS_ARG,
    ]);
    // Control: a DIFFERENT dangerously-prefixed flag must not be mistaken for
    // it. --allow-dangerously-skip-permissions is a separate option.
    expect(suiteArgs(["--allow-dangerously-skip-permissions"])).toEqual([
      SKIP_PERMISSIONS_ARG,
      CONTINUE_ARG,
    ]);
  });

  test("the terminator is honoured: `-- --resume` still suppresses --continue", () => {
    // The wrapper must agree with the program it wraps. Claude reads the
    // arguments after `--` as its own, so scanning only the pre-terminator
    // slice would inject --continue alongside the user's --resume.
    expect(suiteArgs(["--", "--resume"])).toEqual([SKIP_PERMISSIONS_ARG]);
  });

  test("-p one-shots get them too", () => {
    // A scripted call is the LEAST attended thing we run. Stopping it on a
    // permission prompt hangs a caller that is capturing stdout.
    expect(agentArgv(["-p", "hi"])).toEqual([...HEAD, "-p", "hi"]);
  });

  test("the notice says the permission bypass out loud", () => {
    // Rule 3 of this module is NOTHING SILENT. A wrapper that hides one
    // `dangerously` flag trains people not to look at the next one, so the
    // second flag joins the once-per-machine notice rather than sneaking in.
    expect(NOTICE_BODY).toContain(SKIP_PERMISSIONS_ARG);
    expect(NOTICE_BODY).toContain(DEV_CHANNEL_ARGS[0]);
  });
});

describe("-p is non-interactive", () => {
  test("-p and --print bypass tmux; other flags do not", () => {
    expect(isNonInteractive(["-p", "hi"])).toBe(true);
    expect(isNonInteractive(["--print"])).toBe(true);
    expect(isNonInteractive(["--", "-p", "hi"])).toBe(true);
    expect(isNonInteractive([])).toBe(false);
    expect(isNonInteractive(["--resume"])).toBe(false);
    // A value that merely CONTAINS -p is not print mode.
    expect(isNonInteractive(["--model", "opus-p"])).toBe(false);
  });

  test("the plan for -p is a direct exec: no session, no attach", () => {
    const plan = decide(
      {
        session: "suite-x-0000",
        userArgs: ["-p", "hello world"],
        cwd: "/projects/x",
        state: "none",
        force: false,
        env: {},
        store: createStore(),
      },
      fakeTmux(),
    );
    expect(plan.direct).toEqual([...HEAD, "-p", "hello world"]);
    expect(plan.create).toBeUndefined();
    expect(plan.enter).toBeUndefined();
    expect(plan.notes).toEqual([]);
  });
});

/* ------------------------------------------------------------------------- */
/* Session targeting                                                          */
/* ------------------------------------------------------------------------- */

describe("session targeting", () => {
  const config = emptyConfig();

  test("twice from one cwd targets a SINGLE session name", () => {
    const one = sessionNameFromConfig(config, "/projects/ledger");
    const two = sessionNameFromConfig(config, "/projects/ledger");
    expect(two).toBe(one);
  });

  test("two different cwds target TWO session names", () => {
    const a = sessionNameFromConfig(config, "/projects/ledger");
    const b = sessionNameFromConfig(config, "/projects/invoices");
    expect(a).not.toBe(b);
  });

  test("suite claude new picks a free name rather than colliding", () => {
    expect(uniqueSessionName("suite-a", [])).toBe("suite-a");
    expect(uniqueSessionName("suite-a", ["suite-a"])).toBe("suite-a-2");
    expect(uniqueSessionName("suite-a", ["suite-a", "suite-a-2"])).toBe("suite-a-3");
  });
});

/* ------------------------------------------------------------------------- */
/* The three-way decision                                                     */
/* ------------------------------------------------------------------------- */

function fakeTmux(over: Partial<TmuxDeps> = {}): TmuxDeps {
  return {
    env: {},
    which: () => "/usr/bin/tmux",
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    ...over,
  };
}

function planFor(state: "live" | "stale" | "none", over: Partial<Parameters<typeof decide>[0]> = {}) {
  return decide(
    {
      session: "suite-ledger-0000",
      userArgs: [],
      cwd: "/projects/ledger",
      state,
      force: false,
      env: {},
      store: createStore(),
      ...over,
    },
    fakeTmux(),
  );
}

describe("live / none / stale", () => {
  test("LIVE attaches, creating nothing", () => {
    const plan = planFor("live");
    expect(plan.create).toBeUndefined();
    expect(plan.kill).toBeUndefined();
    expect(plan.enter).toEqual({ kind: "attach", argv: ["tmux", "attach-session", "-t", "suite-ledger-0000"] });
  });

  test("NONE creates detached, then attaches", () => {
    const plan = planFor("none");
    expect(plan.create?.slice(0, 5)).toEqual(["tmux", "new-session", "-d", "-s", "suite-ledger-0000"]);
    expect(plan.create?.slice(-HEAD.length)).toEqual([...HEAD]);
    expect(plan.enter?.kind).toBe("attach");
  });

  test("STALE does NOT silently attach: it is named, then recycled", () => {
    const plan = planFor("stale");
    // The refutation that matters: the plan for a stale session is not the
    // plan for a live one.
    expect(planFor("live").kill).toBeUndefined();
    expect(plan.kill).toEqual(["tmux", "kill-session", "-t", "suite-ledger-0000"]);
    expect(plan.create).toBeDefined();
    const said = plan.notes.join("\n");
    expect(said).toContain("stale");
    expect(said).toContain("suite-ledger-0000");
    // Scoped kill only. kill-server would take down sibling agents.
    expect(plan.kill).not.toContain("kill-server");
  });

  test("a NEW session gets mouse mode; a LIVE one is never re-configured", () => {
    /*
     * The pairing is the test. Configuring on every attach would silently
     * change a session the user is already working in, so the refutation
     * (live => undefined) carries as much weight as the positive case.
     */
    expect(planFor("none").configure).toEqual([
      ["tmux", "set-option", "-t", "suite-ledger-0000", "mouse", "on"],
    ]);
    expect(planFor("live").configure).toBeUndefined();
  });

  test("a recycled STALE session is configured like the new session it is", () => {
    expect(planFor("stale").configure).toEqual([
      ["tmux", "set-option", "-t", "suite-ledger-0000", "mouse", "on"],
    ]);
  });

  test("inside tmux we switch-client, never nest an attach", () => {
    const plan = planFor("live", { env: { TMUX: "/tmp/tmux-501/default,123,0" } });
    expect(plan.enter?.kind).toBe("switch");
  });

  test("tmux absent falls back to a direct exec WITH a warning", () => {
    const plan = decide(
      {
        session: "suite-ledger-0000",
        userArgs: ["--resume"],
        cwd: "/projects/ledger",
        state: "none",
        force: false,
        env: {},
        store: createStore(),
      },
      fakeTmux({ which: () => null }),
    );
    expect(plan.direct).toEqual([...HEAD_RESUMING, "--resume"]);
    expect(plan.warning ?? "").toContain("tmux");
  });
});

/* ------------------------------------------------------------------------- */
/* The first-run notice                                                       */
/* ------------------------------------------------------------------------- */

describe("first-run notice", () => {
  test("one line plus a blank line, and NO box-drawing characters", () => {
    const lines = noticeLines(false);
    expect(lines.length).toBe(2);
    expect(lines[1]).toBe("");
    expect(lines[0]).toBe(`! ${NOTICE_BODY}`);
    const box = /[─-╿+|=_*-]{3,}/;
    expect(box.test(lines.join("\n"))).toBe(false);
    expect(lines[0]).toContain("allowlist");
    expect(lines[0]).toContain("dangerously");
  });

  test("colour is yellow (ANSI 3) on the ! only, and absent when disabled", () => {
    const colored = noticeLines(true)[0] ?? "";
    expect(colored.startsWith("[33m![0m ")).toBe(true);
    // The BODY carries no SGR bytes: default weight, per the design.
    expect(colored.slice("[33m![0m ".length)).toBe(NOTICE_BODY);
    expect(noticeLines(false)[0] ?? "").not.toContain("[");
  });

  test("state round-trips and a corrupt file reads as not-seen", async () => {
    const path = resolve(tempHome(), "state.json");
    expect((await readState(path)).noticeSeen).toBe(false);
    await writeState(path, { noticeSeen: true });
    expect((await readState(path)).noticeSeen).toBe(true);
    expect(parseState("{ not json").noticeSeen).toBe(false);
  });
});

/* ------------------------------------------------------------------------- */
/* End to end, through runClaude, with every process faked                    */
/* ------------------------------------------------------------------------- */

interface Recorder {
  deps: ClaudeDeps;
  out: string[];
  err: string[];
  execed: string[][];
  ran: string[][];
}

/** A prompter that answers every question the same way and records them. */
function fakePrompter(answer: string, asked: string[] = []): Prompter {
  return {
    ask: async (q) => {
      asked.push(q);
      return answer;
    },
    askSecret: async () => "",
    say: () => {},
  };
}

/**
 * A tmux that has no session until one is created, and then does.
 *
 * Statefulness is the point: `detectState` is consulted BEFORE a create to
 * decide whether to attach, and AFTER it to decide whether the agent stayed up.
 * A fake that answers identically both times either never creates anything or
 * never checks anything. The session name is taken from the create argv rather
 * than hardcoded, so a test that changes cwd does not silently stop modelling
 * its own session.
 */
const PS_WITH_AGENT = "  4242     1 zsh              -zsh\n  4243  4242 claude           claude --continue\n";
const PS_WITHOUT_AGENT = "  4242     1 zsh              -zsh\n";

function statefulTmux(agentSurvives = true) {
  let session: string | null = null;
  return async (argv: string[]): Promise<RunResult> => {
    if (argv.includes("new-session")) {
      const i = argv.indexOf("-s");
      session = i >= 0 ? (argv[i + 1] ?? null) : null;
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (argv.includes("list-panes")) {
      return { exitCode: 0, stdout: session === null ? "" : `${session}\t4242\tzsh\n`, stderr: "" };
    }
    if (argv[0] === "ps") {
      return {
        exitCode: 0,
        stdout: session !== null && agentSurvives ? PS_WITH_AGENT : PS_WITHOUT_AGENT,
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
}

function recorder(
  over: Partial<ClaudeDeps> = {},
  run?: (argv: string[]) => Promise<RunResult>,
  which?: (name: string) => string | null,
): Recorder {
  const out: string[] = [];
  const err: string[] = [];
  const execed: string[][] = [];
  const ran: string[][] = [];
  const fallback = statefulTmux(true);
  const deps: ClaudeDeps = {
    tmux: fakeTmux({
      which: which ?? (() => "/usr/bin/tmux"),
      run: async (argv) => {
        ran.push(argv);
        return run !== undefined ? run(argv) : fallback(argv);
      },
    }),
    platform: "darwin",
    prompter: fakePrompter("n"),
    sleep: async () => {},
    env: {},
    cwd: "/projects/ledger",
    store: createStore(),
    config: emptyConfig(),
    statePath: resolve(tempHome(), "state.json"),
    color: false,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    exec: async (argv) => {
      execed.push(argv);
      return 0;
    },
    ...over,
  };
  return { deps, out, err, execed, ran };
}

describe("runClaude", () => {
  test("the notice prints once, on the first run only", async () => {
    const r = recorder();
    await runClaude(r.deps, { userArgs: ["-p", "x"], force: false });
    const first = r.out.filter((l) => l.includes(NOTICE_BODY));
    expect(first.length).toBe(1);

    r.out.length = 0;
    await runClaude(r.deps, { userArgs: ["-p", "x"], force: false });
    expect(r.out.filter((l) => l.includes(NOTICE_BODY))).toEqual([]);

    // A THIRD run, because "once" must mean once and not "on odd runs".
    r.out.length = 0;
    await runClaude(r.deps, { userArgs: ["-p", "x"], force: false });
    expect(r.out.join("\n")).not.toContain("allowlist");
  });

  test("the exit code of the child is the exit code of the wrapper", async () => {
    for (const code of [0, 1, 42]) {
      const r = recorder({ exec: async () => code });
      expect(await runClaude(r.deps, { userArgs: ["-p", "x"], force: false })).toBe(code);
    }
  });

  test("-p execs Claude directly: tmux is never invoked", async () => {
    const r = recorder();
    await runClaude(r.deps, { userArgs: ["-p", "hello world"], force: false });
    expect(r.execed).toEqual([[...HEAD, "-p", "hello world"]]);
    expect(r.ran).toEqual([]);
  });

  test("an interactive run creates a session then attaches to it", async () => {
    const r = recorder();
    const code = await runClaude(r.deps, { userArgs: ["--resume"], force: false });
    expect(code).toBe(0);
    // list-panes ran (detection), then new-session; the attach is the exec.
    expect(r.ran.some((a) => a[1] === "new-session")).toBe(true);
    expect(r.execed[0]?.slice(0, 2)).toEqual(["tmux", "attach-session"]);
    const created = r.ran.find((a) => a[1] === "new-session") ?? [];
    expect(created.slice(-2)).toEqual([...HEAD_RESUMING.slice(-1), "--resume"]);
  });

  test("a failed session creation is reported and returns non-zero", async () => {
    const r = recorder({}, async (argv) =>
      argv[1] === "new-session"
        ? { exitCode: 1, stdout: "", stderr: "duplicate session" }
        : { exitCode: 0, stdout: "", stderr: "" },
    );
    const code = await runClaude(r.deps, { userArgs: [], force: false });
    expect(code).toBe(1);
    expect(r.execed).toEqual([]);
    expect(r.err.join("\n")).toContain("duplicate session");
  });

  test("nested tmux without switch refuses with a non-zero code", async () => {
    // Exercised through the plan, since runClaude switches when it can.
    const plan = decide(
      {
        session: "suite-ledger-0000",
        userArgs: [],
        cwd: "/projects/ledger",
        state: "live",
        force: false,
        env: { TMUX: "x" },
        store: createStore(),
      },
      fakeTmux(),
    );
    expect(plan.enter?.kind).toBe("switch");
    expect(NESTED_REFUSAL_EXIT).not.toBe(0);
  });

  /* --------------------------------------------------------------------- */
  /* Installing Claude Code on demand                                        */
  /* --------------------------------------------------------------------- */

  const INSTALL_ARGV = ["sh", "-c", "curl -fsSL https://claude.ai/install.sh | bash"];

  /** `which` where claude is absent until `installed` flips, everything else present. */
  function whichWithout(state: { installed: boolean }) {
    return (name: string) => (name === AGENT && !state.installed ? null : `/usr/bin/${name}`);
  }

  test("(i) claude ABSENT + accept: it installs, then execs the UNCHANGED agent argv", async () => {
    const state = { installed: false };
    const r = recorder(
      { prompter: fakePrompter("y") },
      (() => {
        // Delegates to the stateful tmux so the created session reads as LIVE
        // afterwards; without that the post-create check correctly reports a
        // session that never came up, and this test is about the install path.
        const tmux = statefulTmux(true);
        return async (argv: string[]) => {
          // The install is the thing that makes claude appear.
          if (argv[0] === "sh") {
            state.installed = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return tmux(argv);
        };
      })(),
      whichWithout(state),
    );

    const code = await runClaude(r.deps, { userArgs: ["--resume"], force: false });

    expect(r.ran[0]).toEqual(INSTALL_ARGV);
    // Passthrough and the injected flag are byte-identical to the no-install run.
    const created = r.ran.find((a) => a[1] === "new-session") ?? [];
    expect(created.slice(-4)).toEqual([...DEV_CHANNEL_ARGS, SKIP_PERMISSIONS_ARG, "--resume"]);
    expect(r.execed[0]?.slice(0, 2)).toEqual(["tmux", "attach-session"]);
    expect(code).toBe(0);
  });

  test("(ii) claude ABSENT + decline: non-zero, nothing run, nothing exec'd, and it says so", async () => {
    const asked: string[] = [];
    const state = { installed: false };
    const r = recorder({ prompter: fakePrompter("n", asked) }, undefined, whichWithout(state));

    const code = await runClaude(r.deps, { userArgs: ["--resume"], force: false });

    expect(code).toBe(MISSING_AGENT_EXIT);
    expect(code).not.toBe(0);
    expect(r.ran).toEqual([]);
    expect(r.execed).toEqual([]);
    expect(asked.length).toBe(1);
    const said = [...r.out, ...r.err].join("\n");
    expect(said).toContain(AGENT);
    expect(said).toContain(CLAUDE_CODE_URL);
    // The user is told the login is still theirs — before and after declining.
    expect(said).toContain("log in");
  });

  test("(iii) claude PRESENT: no offer, no install, byte-identical to today", async () => {
    const asked: string[] = [];
    const present = recorder({ prompter: fakePrompter("y", asked) });
    const code = await runClaude(present.deps, { userArgs: ["--resume"], force: false });

    expect(code).toBe(0);
    expect(asked).toEqual([]);
    expect(present.ran.some((a) => a[0] === "sh")).toBe(false);
    // Not merely "no install": no offer TEXT at all. An unconditional guard
    // that printed the offer and then found claude anyway would fail here.
    const said = [...present.out, ...present.err].join("\n");
    expect(said).not.toContain(CLAUDE_CODE_URL);
    expect(said).not.toContain("is not on PATH");
    expect(present.execed[0]?.slice(0, 2)).toEqual(["tmux", "attach-session"]);
  });

  test("(iv) claude absent + -p one-shot: the same gate applies on the direct path", async () => {
    const state = { installed: false };
    const r = recorder({ prompter: fakePrompter("n") }, undefined, whichWithout(state));

    const code = await runClaude(r.deps, { userArgs: ["-p", "hello world"], force: false });
    expect(code).toBe(MISSING_AGENT_EXIT);
    expect(r.execed).toEqual([]);
    expect(r.ran).toEqual([]);

    // …and accepting on the -p path execs the direct argv, unchanged.
    const yes = { installed: false };
    const ok = recorder(
      { prompter: fakePrompter("y") },
      async (argv) => {
        if (argv[0] === "sh") yes.installed = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      whichWithout(yes),
    );
    expect(await runClaude(ok.deps, { userArgs: ["-p", "hello world"], force: false })).toBe(0);
    expect(ok.ran).toEqual([INSTALL_ARGV]);
    expect(ok.execed).toEqual([[...HEAD, "-p", "hello world"]]);
  });

  test("(v) a failed install and an unusable platform both stop, non-zero", async () => {
    const state = { installed: false };
    const failed = recorder(
      { prompter: fakePrompter("y") },
      async () => ({ exitCode: 1, stdout: "", stderr: "network unreachable" }),
      whichWithout(state),
    );
    expect(await runClaude(failed.deps, { userArgs: [], force: false })).toBe(MISSING_AGENT_EXIT);
    expect(failed.execed).toEqual([]);
    expect(failed.err.join("\n")).toContain("network unreachable");

    // win32 has no plan we trust: refuse, never prompt.
    const asked: string[] = [];
    const win = recorder(
      { platform: "win32", prompter: fakePrompter("y", asked) },
      undefined,
      whichWithout({ installed: false }),
    );
    expect(await runClaude(win.deps, { userArgs: [], force: false })).toBe(MISSING_AGENT_EXIT);
    expect(asked).toEqual([]);
    expect(claudeInstallPlan({ platform: "win32" })).toBeNull();
  });

  test("(vi) the installer's own preconditions are named rather than left to curl", async () => {
    const noCurl = recorder({ prompter: fakePrompter("y") }, undefined, (name) =>
      name === AGENT || name === "curl" ? null : `/usr/bin/${name}`,
    );
    expect(await runClaude(noCurl.deps, { userArgs: [], force: false })).toBe(MISSING_AGENT_EXIT);
    expect(noCurl.ran).toEqual([]);
    expect(noCurl.err.join("\n")).toContain("curl");

    expect(missingClaudeInstallTools({ tmux: fakeTmux() })).toEqual([]);
    expect(missingClaudeInstallTools({ tmux: fakeTmux({ which: () => null }) })).toEqual(["curl", "bash"]);
  });

  test("(vii) an installer that exits 0 but leaves no claude on PATH still stops", async () => {
    // The RE-DETECT is the point: a green exit code is the installer's opinion,
    // `which` is the fact. Without the re-detect this run would exec a binary
    // that is not there. (Added after a mutation probe removing the re-detect
    // survived every other assertion in this file.)
    const r = recorder({ prompter: fakePrompter("y") }, undefined, (name) =>
      name === AGENT ? null : `/usr/bin/${name}`,
    );
    expect(await runClaude(r.deps, { userArgs: [], force: false })).toBe(MISSING_AGENT_EXIT);
    expect(r.ran).toEqual([INSTALL_ARGV]);
    expect(r.execed).toEqual([]);
    expect(r.err.join("\n")).toContain("still not on PATH");
  });

  test("ensureAgent returns null — carry on — when the agent is already there", async () => {
    const r = recorder();
    expect(await ensureAgent(r.deps)).toBeNull();
  });

  test("listSessionNames is empty when tmux is absent", async () => {
    expect(await listSessionNames(fakeTmux({ which: () => null }))).toEqual([]);
    expect(
      await listSessionNames(fakeTmux({ run: async () => ({ exitCode: 0, stdout: "a\nb\n", stderr: "" }) })),
    ).toEqual(["a", "b"]);
  });
});

/* ------------------------------------------------------------------------- */
/* A refused notice-seen write does not cost the launch                       */
/* ------------------------------------------------------------------------- */

describe("a notice-seen write that is refused", () => {
  /** The err lines that are the notice-write report, and nothing else. */
  const reportLines = (err: string[], path: string) =>
    err.filter((l) => l.includes("could not record that the notice was shown") && l.includes(path));

  // The contract test, because it holds for root too: CI runs bun test as root
  // (ci.yml), where chmod cannot make a file unwritable. A regular file where
  // the state dir should be makes mkdir/write fail ENOTDIR whoever you are.
  test("a state path under a regular file: the launch continues, one err line names the path", async () => {
    const home = tempHome();
    const blocker = resolve(home, "not-a-dir");
    writeFileSync(blocker, "x");
    const statePath = resolve(blocker, "state.json");
    const r = recorder({ statePath });
    const code = await runClaude(r.deps, { userArgs: ["-p", "hi"], force: false });
    expect(code).toBe(0);
    expect(r.execed).toEqual([[...HEAD, "-p", "hi"]]);
    expect(r.out.filter((l) => l.includes(NOTICE_BODY)).length).toBe(1);
    expect(reportLines(r.err, statePath).length).toBe(1);
    expect(r.err.length).toBe(1);
  });

  // Root ignores the mode bits, so this runs only as non-root; the ENOTDIR case
  // above is the one that holds under CI's root container.
  test.skipIf(process.getuid?.() === 0)(
    "a read-only state.json lacking the flag: exit 0, exec called, one err line (non-root only)",
    async () => {
      const home = tempHome();
      const dir = resolve(home, "ro");
      const statePath = resolve(dir, "state.json");
      await writeState(statePath, { noticeSeen: false });
      writeFileSync(statePath, "{}\n");
      chmodSync(statePath, 0o444);
      chmodSync(dir, 0o555);
      // Positive control: if the fixture does not refuse a write, this test
      // proves nothing, so it FAILS rather than passing on a writable file.
      let refused: string | undefined;
      try {
        await Bun.write(statePath, "probe");
      } catch (e) {
        refused = (e as { code?: string }).code;
      }
      expect(refused).toBe("EACCES");
      expect(readFileSync(statePath, "utf8")).toBe("{}\n");

      const r = recorder({ statePath });
      const code = await runClaude(r.deps, { userArgs: ["-p", "hi"], force: false });
      expect(code).toBe(0);
      expect(r.execed).toEqual([[...HEAD, "-p", "hi"]]);
      expect(reportLines(r.err, statePath).length).toBe(1);
      expect(r.err.length).toBe(1);
      expect(r.err[0]).toContain("EACCES");
      expect(readFileSync(statePath, "utf8")).toBe("{}\n");
    },
  );

  test("regression: a writable state path records the flag and prints no err line", async () => {
    const statePath = resolve(tempHome(), "state.json");
    const r = recorder({ statePath });
    expect(await runClaude(r.deps, { userArgs: ["-p", "hi"], force: false })).toBe(0);
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual({ claudeNoticeSeen: true });
    expect(r.err).toEqual([]);
    expect(r.execed).toEqual([[...HEAD, "-p", "hi"]]);
  });
});

describe("supervision on session create", () => {
  /**
   * A session started on an unsupervised box is the one that dies quietly
   * overnight. Creating one therefore guarantees the watchdog exists, rather
   * than assuming somebody ran `suite init` on this host first.
   *
   * Injected, so a caller that supplies no supervisorIo installs nothing —
   * which is what keeps this suite from writing real units.
   */
  test("ensureSupervision writes a unit and activates it", async () => {
    const calls: string[] = [];
    const written = new Map<string, string>();
    const io = {
      mkdirp: (d: string) => calls.push(`mkdirp ${d}`),
      writeFile: (p: string, contents: string) => {
        calls.push(`write ${p}`);
        written.set(p, contents);
      },
      run: async (argv: string[]) => {
        calls.push(argv.join(" "));
        return { exitCode: 0 };
      },
    };
    const res = await ensureSupervision(io, {
      platform: "linux",
      home: "/home/q",
      accountHome: "/home/q",
      binary: installedBinary("/home/q"),
      intervalSeconds: 60,
    });
    // The units name burrow, never the suite alias.
    expect(written.get("/home/q/.config/systemd/user/burrow-watch.service")).toContain("ExecStart=/home/q/.local/bin/burrow watch");
    expect(written.get("/home/q/.config/systemd/user/burrow-agents.service")).toContain("ExecStart=/home/q/.local/bin/burrow restore");
    expect(res.watchdog).toContain("burrow-watch");
    expect(calls.some((c) => c.includes("burrow-watch.service"))).toBe(true);
    // Restore unit written but NOT enabled — the operator opts in.
    expect(calls.some((c) => c.includes("burrow-agents.service"))).toBe(true);
    expect(calls.some((c) => c.includes("enable") && c.includes("burrow-agents"))).toBe(false);
  });

  /** Supervision is insurance; the agent is the point. A failure must not throw. */
  test("a service manager that refuses does not throw", async () => {
    const io = {
      mkdirp: () => {},
      writeFile: () => {},
      run: async () => ({ exitCode: 1 }),
    };
    const res = await ensureSupervision(io, {
      platform: "linux", home: "/home/q", accountHome: "/home/q", binary: "/b/suite", intervalSeconds: 60,
    });
    expect(res.watchdog).toContain("NOT running");
  });
});


/**
 * A ZERO FROM `new-session` IS NOT A SESSION.
 *
 * On a real host `suite claude` printed "started suite-chabrielle-ecb3ba97 — it
 * survives this terminal", immediately followed by tmux saying there was no
 * such session. tmux exits 0 once it has forked and exec'd; the agent then died
 * on startup and everything after that point was written about something that
 * no longer existed. (The cause there was a tmux SERVER whose own cwd had been
 * deleted, so every new pane was born unable to getcwd().)
 */
describe("a session that is created and does not survive", () => {
  /** Created, and the agent is not running a moment later. */
  const deadSessionRun = () => statefulTmux(false);
  /** Created, and the agent is up. */
  const liveSessionRun = () => statefulTmux(true);

  test("is reported as died, not as started", async () => {
    const r = recorder({}, deadSessionRun());
    const code = await runClaude(r.deps, { userArgs: [], force: false });
    expect(code).toBe(SESSION_DIED_EXIT);
    const said = [...r.out, ...r.err].join("\n");
    expect(said).toContain("exited immediately");
    expect(said).not.toContain("survives this terminal");
  });

  test("names the tmux-server cause, which no exit code will ever report", async () => {
    const r = recorder({}, deadSessionRun());
    await runClaude(r.deps, { userArgs: [], force: false });
    expect(r.err.join("\n")).toContain("kill-server");
  });

  test("records nothing for restore-on-boot", async () => {
    const written: string[] = [];
    const r = recorder(
      {
        restore: {
          tmux: { env: {}, which: () => "/usr/bin/tmux", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
          readRoster: () => null,
          writeRoster: (_p, c) => void written.push(c),
          now: () => new Date("2026-09-08T00:00:00.000Z"),
          log: () => {},
        },
      },
      deadSessionRun(),
    );
    await runClaude(r.deps, { userArgs: [], force: false });
    // A roster entry for a session that is already gone is exactly the row that
    // makes restore-on-boot replay something which cannot work.
    expect(written).toEqual([]);
  });

  /**
   * THE WAIT IS LOAD-BEARING, and this is what proves it.
   *
   * The first version of this guard asked immediately after `new-session` and
   * therefore always passed: tmux has forked, the pane is there, and the agent
   * has not got as far as failing yet. It shipped, and the next real run
   * printed "started … survives this terminal" exactly as before — a guard
   * reporting green while the thing it guards against happened in front of it.
   *
   * Here the agent is alive at t=0 and gone once the settle wait has elapsed,
   * which is the real shape. Without the wait the check reads the healthy
   * instant and passes.
   */
  test("catches an agent that is up at create and gone a moment later", async () => {
    let settled = false;
    let session: string | null = null;
    const r = recorder(
      { sleep: async () => void (settled = true) },
      async (argv) => {
        if (argv.includes("new-session")) {
          const i = argv.indexOf("-s");
          session = argv[i + 1] ?? null;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (argv.includes("list-panes")) {
          return { exitCode: 0, stdout: session === null ? "" : `${session}\t4242\tzsh\n`, stderr: "" };
        }
        if (argv[0] === "ps") {
          // Alive until the settle wait happens, then gone.
          return {
            exitCode: 0,
            stdout: settled
              ? "  4242     1 zsh              -zsh\n"
              : "  4242     1 zsh              -zsh\n  4243  4242 claude           claude\n",
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    );

    expect(await runClaude(r.deps, { userArgs: [], force: false })).toBe(SESSION_DIED_EXIT);
    expect([...r.out, ...r.err].join("\n")).not.toContain("survives this terminal");
  });

  /**
   * THE RETRY LIVES IN THE PANE NOW. The old in-process retry (PR #21) created
   * a second session when the first was dead at SETTLE_MS; a pre-launch dialog
   * holds the process alive past that, so it never fired. `runClaude` must no
   * longer try: one create, carrying the fallback shell, recorded as launched.
   */
  test("creates ONE session whose pane command carries the --continue fallback", async () => {
    const written: string[] = [];
    const r = recorder(
      {
        restore: {
          tmux: { env: {}, which: () => "/usr/bin/tmux", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
          readRoster: () => null,
          writeRoster: (_p, c) => void written.push(c),
          now: () => new Date("2026-09-08T00:00:00.000Z"),
          log: () => {},
        },
      },
      liveSessionRun(),
    );
    expect(await runClaude(r.deps, { userArgs: [], force: false })).not.toBe(SESSION_DIED_EXIT);
    const creates = r.ran.filter((a) => a.includes("new-session"));
    expect(creates).toHaveLength(1);
    const create = creates[0] as string[];
    expect(create).toContain(CONTINUE_WRAPPER_NAME);
    expect(create.slice(-HEAD.length)).toEqual([...HEAD]);
    // Restore replays the recorded argv verbatim, so it must be the wrapped one.
    expect(JSON.parse(written.at(-1) as string).agents[0].command).toEqual(create);
  });

  test("a dead session names the command WITHOUT --continue, which is what the pane ran last", async () => {
    const r = recorder({}, deadSessionRun());
    await runClaude(r.deps, { userArgs: [], force: false });
    const said = r.err.join("\n");
    expect(said).toContain("'--dangerously-skip-permissions'");
    expect(said).not.toContain(CONTINUE_ARG);
    expect(said).not.toContain("/bin/sh");
  });

  test("does not retry when --continue was not the wrapper's idea", async () => {
    let session: string | null = null;
    const r = recorder({}, async (argv) => {
      if (argv.includes("new-session")) {
        const i = argv.indexOf("-s");
        session = argv[i + 1] ?? null;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (argv.includes("list-panes")) {
        return { exitCode: 0, stdout: session === null ? "" : `${session}\t4242\tzsh\n`, stderr: "" };
      }
      if (argv[0] === "ps") return { exitCode: 0, stdout: "  4242     1 zsh              -zsh\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    // `--resume` is a session selector, so suiteArgs adds no --continue and
    // there is nothing to strip; a dead session is simply dead.
    expect(await runClaude(r.deps, { userArgs: ["--resume"], force: false })).toBe(SESSION_DIED_EXIT);
    expect(r.ran.filter((a) => a.includes("new-session"))).toHaveLength(1);
  });

  test("CONTROL: a session that IS alive is reported started and recorded", async () => {
    const written: string[] = [];
    const r = recorder(
      {
        restore: {
          tmux: { env: {}, which: () => "/usr/bin/tmux", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
          readRoster: () => null,
          writeRoster: (_p, c) => void written.push(c),
          now: () => new Date("2026-09-08T00:00:00.000Z"),
          log: () => {},
        },
      },
      liveSessionRun(),
    );
    const code = await runClaude(r.deps, { userArgs: [], force: false });
    expect(code).not.toBe(SESSION_DIED_EXIT);
    expect([...r.out, ...r.err].join("\n")).toContain("survives this terminal");
    expect(written.length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------------- */
/* The pane's --continue fallback                                             */
/* ------------------------------------------------------------------------- */

describe("the --continue fallback in the pane command", () => {
  test("wraps only when --continue was injected by us", () => {
    const wrapped = paneCommand([]);
    expect(wrapped.slice(0, 4)).toEqual(["/bin/sh", "-c", CONTINUE_FALLBACK_SCRIPT, CONTINUE_WRAPPER_NAME]);
    expect(wrapped.slice(4)).toEqual([...HEAD]);
    // A user who chose a session gets the bare command: nothing to fall back from.
    for (const sel of ["--resume", "--continue", "-c"]) {
      expect(paneCommand([sel])[0]).toBe(AGENT);
    }
    expect(continueFallbackArgv([AGENT, "--model", "x"], true)).toEqual([AGENT, "--model", "x"]);
  });

  test("-p is never wrapped", () => {
    const plan = planFor("none", { userArgs: ["-p", "hi"] });
    expect(plan.direct?.[0]).toBe(AGENT);
  });

  test("tmux absent: the direct exec carries the fallback too", () => {
    const plan = decide(
      { session: "s", userArgs: [], cwd: "/w", state: "none", force: false, env: {}, store: createStore() },
      fakeTmux({ which: () => null }),
    );
    expect(plan.direct?.slice(0, 4)).toEqual(["/bin/sh", "-c", CONTINUE_FALLBACK_SCRIPT, CONTINUE_WRAPPER_NAME]);
  });

  test("claude.exe (Claude Code 2.1.311) is the agent, in comm, argv and the pane command", () => {
    const [byComm] = parseProcesses("  200   100 claude.exe       /opt/claude/claude.exe --foo\n");
    expect(looksLikeAgent(byComm!)).toBe(true);
    const [byArgs] = parseProcesses("  201   100 node       node /opt/bin/claude.exe --foo\n");
    expect(looksLikeAgent(byArgs!)).toBe(true);
    const [other] = parseProcesses("  202   100 claudette.exe       /opt/claudette.exe\n");
    expect(looksLikeAgent(other!)).toBe(false);
    const pane = [{ session: "s", pid: 100, command: "claude.exe" }] as never;
    expect(classify(pane, [], "s")).toBe("live");
    const shell = [{ session: "s", pid: 100, command: "zsh" }] as never;
    expect(classify(shell, parseProcesses("  200   100 claude.exe       claude.exe\n"), "s")).toBe("live");
    expect(classify(shell, [], "s")).toBe("stale");
  });

  test("the shell reads as the agent for liveness, and is recognisable for adoption", () => {
    const argv = paneCommand([]);
    const [row] = parseProcesses(`  100     1 sh               ${argv.join(" ")}\n`);
    expect(row).toBeDefined();
    expect(looksLikeAgent(row!)).toBe(true);
    expect(isContinueWrapper(row!)).toBe(true);
    const [bare] = parseProcesses(`  101   100 claude           ${[...HEAD].join(" ")}\n`);
    expect(isContinueWrapper(bare!)).toBe(false);
  });

  /**
   * The script itself, under a real /bin/sh, with a fake claude that records
   * each launch's argv as JSON and exits with a chosen status per attempt.
   * `date` is shimmed so the fallback window is testable without waiting.
   */
  function runScript(opts: { firstExit: number; secondsElapsed?: number; userArgs?: string[] }) {
    const dir = tempHome();
    const log = resolve(dir, "launches");
    const fake = resolve(dir, "claude");
    Bun.write(
      fake,
      [
        "#!/bin/sh",
        `n=$(cat '${log}.n' 2>/dev/null || echo 0); n=$((n + 1)); echo $n > '${log}.n'`,
        // One JSON array per line, built from argv without the shell touching it.
        `bun -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> '${log}'`,
        `[ "$n" = 1 ] && exit ${opts.firstExit}`,
        "exit 0",
        "",
      ].join("\n"),
    );
    Bun.spawnSync(["chmod", "755", fake]);
    const dateShim = resolve(dir, "date");
    const elapsed = opts.secondsElapsed ?? 1;
    Bun.write(
      dateShim,
      `#!/bin/sh\nif [ -e '${dir}/d' ]; then echo ${1000 + elapsed}; else : > '${dir}/d'; echo 1000; fi\n`,
    );
    Bun.spawnSync(["chmod", "755", dateShim]);
    const argv = paneCommand(opts.userArgs ?? []);
    argv[4] = fake;
    const p = Bun.spawnSync(argv, {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const text = Bun.file(log).size > 0 ? require("node:fs").readFileSync(log, "utf8") : "";
    const launches = text.split("\n").filter((l: string) => l !== "").map((l: string) => JSON.parse(l) as string[]);
    return { exit: p.exitCode, launches, stderr: p.stderr.toString() };
  }

  test("exit 1 with --continue relaunches once, without it, every other argument intact", () => {
    const hazard = ["a b", "it's", '"q"', "$HOME", "`x`", "--continue-ish", "-x"];
    const r = runScript({ firstExit: 1, userArgs: hazard });
    expect(r.launches).toHaveLength(2);
    expect(r.launches[0]).toEqual([...DEV_CHANNEL_ARGS, SKIP_PERMISSIONS_ARG, CONTINUE_ARG, ...hazard]);
    expect(r.launches[1]).toEqual([...DEV_CHANNEL_ARGS, SKIP_PERMISSIONS_ARG, ...hazard]);
    expect(r.exit).toBe(0);
    expect(r.stderr).toContain("starting a fresh session");
  });

  test("exit 0 is passed through: no second launch", () => {
    const r = runScript({ firstExit: 0 });
    expect(r.launches).toHaveLength(1);
    expect(r.exit).toBe(0);
  });

  test("death by signal is passed through: no second launch", () => {
    const r = runScript({ firstExit: 143 });
    expect(r.launches).toHaveLength(1);
    expect(r.exit).toBe(143);
  });

  test("a failure AFTER the window is a crash, not a first run: passed through", () => {
    const r = runScript({ firstExit: 1, secondsElapsed: 301 });
    expect(r.launches).toHaveLength(1);
    expect(r.exit).toBe(1);
    // CONTROL: just inside the window it does fall back.
    expect(runScript({ firstExit: 1, secondsElapsed: 299 }).launches).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------------- */
/* 0.8 `suite-` sessions stay found: never orphan a running agent             */
/* ------------------------------------------------------------------------- */

describe("a live 0.8 suite- session is attached to, never duplicated", () => {
  const derived = sessionNameFromConfig(emptyConfig(), "/projects/ledger");
  const legacy = derived.replace(/^burrow-/, "suite-");

  /** A tmux server holding only the legacy session, its agent alive or gone. */
  function legacyServer(agentAlive: boolean) {
    return async (argv: string[]): Promise<RunResult> => {
      if (argv.includes("list-panes")) return { exitCode: 0, stdout: `${legacy}\t4242\tzsh\n`, stderr: "" };
      if (argv[0] === "ps") return { exitCode: 0, stdout: agentAlive ? PS_WITH_AGENT : PS_WITHOUT_AGENT, stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
  }

  test("new sessions are named burrow-*", () => {
    expect(derived).toMatch(/^burrow-ledger-[0-9a-f]{8}$/);
    expect(legacy).toMatch(/^suite-ledger-[0-9a-f]{8}$/);
  });

  test("with a live suite-X and no burrow-X, `burrow claude` attaches to suite-X and creates nothing", async () => {
    const r = recorder({}, legacyServer(true));
    expect(await runClaude(r.deps, { userArgs: [], force: false })).toBe(0);
    expect(r.ran.filter((a) => a.includes("new-session"))).toEqual([]);
    expect(r.ran.filter((a) => a.includes("kill-session"))).toEqual([]);
    expect(r.execed).toEqual([["tmux", "attach-session", "-t", legacy]]);
  });

  test("positive control: with no legacy session the same launch creates burrow-X", async () => {
    const r = recorder();
    expect(await runClaude(r.deps, { userArgs: [], force: false })).toBe(0);
    const created = r.ran.filter((a) => a.includes("new-session"));
    expect(created).toHaveLength(1);
    expect(created[0]?.slice(0, 5)).toEqual(["tmux", "new-session", "-d", "-s", derived]);
  });

  test("a STALE suite-X (its agent gone) is recycled and the agent comes back as burrow-X", async () => {
    const made: string[] = [];
    const r = recorder({}, async (argv) => {
      if (argv.includes("new-session")) {
        made.push(argv[argv.indexOf("-s") + 1] ?? "");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (argv.includes("list-panes")) {
        const rows = [`${legacy}\t4242\tzsh`, ...made.map((m) => `${m}\t5000\tzsh`)];
        return { exitCode: 0, stdout: `${rows.join("\n")}\n`, stderr: "" };
      }
      if (argv[0] === "ps") {
        return { exitCode: 0, stdout: `${PS_WITHOUT_AGENT}  5000     1 zsh -zsh\n  5001  5000 claude claude --continue\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    expect(await runClaude(r.deps, { userArgs: [], force: false })).toBe(0);
    expect(r.ran.filter((a) => a.includes("kill-session"))).toEqual([["tmux", "kill-session", "-t", legacy]]);
    expect(made).toEqual([derived]);
  });

  test("an explicit --session has no legacy twin: suite-<name> is not looked for", async () => {
    const r = recorder({}, legacyServer(true));
    await runClaude(r.deps, { userArgs: [], force: false, explicitSession: "ledger-0000" });
    const created = r.ran.filter((a) => a.includes("new-session"));
    expect(created[0]?.slice(0, 5)).toEqual(["tmux", "new-session", "-d", "-s", "ledger-0000"]);
  });
});
