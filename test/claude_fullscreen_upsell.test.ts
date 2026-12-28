/**
 * Claude Code 2.1.354's "Try the new fullscreen renderer?" question (core task
 * 01a2b81c). A new agent met it on its first three starts; burrow claude did
 * not know it, waited 60 s for the input box and restarted each time.
 *
 * Fixtures: test/fixtures/claude-code-2.1.354-dialogs/fullscreen-upsell.*,
 * real `tmux capture-pane -p` output of 2.1.354 on Linux x86_64 (tmux, a pane
 * 50 rows tall), launched the way `burrow claude` launches:
 * --dangerously-skip-permissions, --dangerously-load-development-channels
 * server:burrow-channel, hasCompletedOnboarding seeded, a throwaway HOME. The
 * login was a FAKE subscription login (.credentials.json) against a local stub;
 * nothing was ever signed in. The folder is $HOME/work, so the banner reads
 * ~/work; no text was edited. The banner's "no MCP server configured" line is
 * there because the rig had no channel server; it sits above the question.
 *
 * HOW THE QUESTION WAS MADE TO SHOW. Not by the natural route: a fresh HOME
 * never showed it offline, with an API key or a fake subscription login, with
 * every tengu_* flag in the binary seeded true, 3, "upsell" or {enabled:true}
 * into cachedGrowthBookFeatures (that cache is read: seeding tengu_harbor
 * alone turns channels on), with numStartups 20 and an old firstStartTime, and
 * with --debug-file on or off. Whatever gates it in production is not
 * reachable offline. These captures were made with
 * CLAUDE_CODE_FORCE_FULLSCREEN_UPSELL=1, an env var named in the binary, which
 * shows the same screen. The title matches the production log word for word.
 *
 * THE SCREEN. Title `Try the new fullscreen renderer?`; three lines starting
 * `· ` (0xB7 in the binary): "Flicker-free output: no more flashing during
 * long responses", "Mouse support: click to move your cursor or expand
 * results", "Selected text auto-copies to your clipboard"; options
 * `1. Yes, try it` and `2. Not now`; footer `enter to confirm · esc to
 * cancel`. THE CURSOR STARTS ON `1. Yes, try it`, so Enter alone accepts.
 * The text is identical at 80 and 120 columns; only the banner wraps.
 *
 * WHAT EACH ANSWER DOES (measured, .claude.json and settings.json diffed):
 *  - The count goes up when the question is SHOWN, before any answer:
 *    absent -> 1, 2 -> 3, and 3 stays 3 (under the force variable).
 *  - `Not now` (Down then Enter), the digit `2` alone, and Esc all close it,
 *    set fullscreenUpsellSeenCount to 3, and change nothing else: settings.json
 *    is untouched (no `tui` key), and the session goes on to its input box in
 *    the same process.
 *  - `Yes, try it` relaunches Claude Code in a new process in the fullscreen
 *    renderer as a trial (.claude.json gains fullscreenBootPending with the
 *    machine's hostname; settings.json not changed at that point). Never
 *    choose it for an agent: the pane changes renderer under burrow-cli.
 *  So declining needs one cursor move plus Enter (or the single key `2`), and
 *  does not change the renderer setting.
 *
 * THE SHOW CONDITION, FROM THE BINARY. 2.1.354 ships its code as JSC bytecode;
 * there is no readable source. fullscreenUpsellSeenCount appears once, at byte
 * 99460491, in the property-name table; the title at 109755749 next to
 * `Yes, try it` (109755826) and the events tengu_fullscreen_upsell_dialog_shown
 * (109755837) / _dismissed (102435980) / _accepted (109758466).
 * CLAUDE_CODE_FORCE_FULLSCREEN_UPSELL is at 99395337. The threshold 3, the
 * flag that gates the question, and any TTY gate cannot be read from strings.
 * What is measured: declining writes 3 at once, showing never takes the count
 * past 3, and the ticket saw the question stop after the third showing. A
 * fresh HOME with the count seeded at 3 could not be shown to stay quiet,
 * because a fresh HOME without it does not show the question offline either;
 * the force variable shows it whatever the count is.
 *
 * NO OFFICIAL OFF SWITCH FOUND. Under the force variable the question still
 * showed with CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1, CLAUDE_CODE_NO_FLICKER=0
 * or =1, CLAUDE_CODE_ACCESSIBILITY=1, and settings `tui: "default"` (what
 * `/tui classic` writes) or `"fullscreen"`. `tui: "classic"` is not a valid
 * value: Claude Code drops the whole settings file. The force variable may
 * override a switch that works in production; that was not measurable.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { answerLaunchDialogs, classifyPane, DIALOGS, type DialogIo } from "../src/claude_dialogs.ts";
import { paneStatus } from "../src/claude_login.ts";
import type { RunResult } from "../src/tmux.ts";

const DIR = resolve(import.meta.dir, "fixtures/claude-code-2.1.354-dialogs");
const read = (name: string): string => readFileSync(resolve(DIR, `fullscreen-upsell.${name}.txt`), "utf8");
const lines = (pane: string): string[] => pane.split("\n").map((l) => l.trimEnd());

describe("2.1.354 fullscreen-renderer question: the recorded screens", () => {
  for (const width of [80, 120]) {
    test(`fullscreen-upsell.${width}: title, options, cursor on Yes, footer`, () => {
      const l = lines(read(`${width}`));
      expect(l).toContain("  Try the new fullscreen renderer?");
      expect(l).toContain("  ❯ 1. Yes, try it");
      expect(l).toContain("    2. Not now");
      expect(l).toContain("  enter to confirm · esc to cancel");
    });
    test(`fullscreen-upsell.${width}.cursor-not-now: cursor on Not now`, () => {
      const l = lines(read(`${width}.cursor-not-now`));
      expect(l).toContain("    1. Yes, try it");
      expect(l).toContain("  ❯ 2. Not now");
    });
  }

  test("no capture names a home folder, a user or a host", () => {
    for (const name of ["80", "120", "80.cursor-not-now", "120.cursor-not-now"]) {
      expect(read(name)).not.toMatch(/\/home\/|\/tmp\/|\/Users\/|@/);
    }
  });
});

/* ------------------------------------------------------------------------- */
/* Stage 2: recognised word for word, and declined                            */
/* ------------------------------------------------------------------------- */

const CTX = { cwd: "/srv/agent/work" };
const NOW = new Date("2026-12-28T02:00:00.000Z");
const DECLINE_FROM_YES = ["Down"];
const DECLINE_FROM_NOT_NOW = ["Enter"];
const ALL = ["80", "120", "80.cursor-not-now", "120.cursor-not-now"];
const ready = (width: string): string => readFileSync(resolve(DIR, `ready.${width}.txt`), "utf8");

describe("2.1.354 fullscreen-renderer question: declined", () => {
  const cases: [string, string[]][] = [
    ["80", DECLINE_FROM_YES],
    ["120", DECLINE_FROM_YES],
    ["80.cursor-not-now", DECLINE_FROM_NOT_NOW],
    ["120.cursor-not-now", DECLINE_FROM_NOT_NOW],
  ];
  for (const [name, keys] of cases) {
    test(`fullscreen-upsell.${name} → ${keys.join(" ")}`, () => {
      expect(classifyPane(read(name), CTX)).toEqual({ kind: "answer", dialog: "fullscreen-upsell", keys });
    });
  }

  test("cursor on `Yes, try it` never yields Enter, from any answerer", () => {
    for (const width of ["80", "120"]) {
      const step = classifyPane(read(width), CTX);
      expect(step.kind).toBe("answer");
      expect(step.kind === "answer" ? step.keys : []).not.toContain("Enter");
    }
    const spec = DIALOGS.find((d) => d.name === "fullscreen-upsell");
    expect(spec?.keys("1. Yes, try it")).toEqual(["Down"]);
  });

  test("cursor on a line that is not an option: hold, no key", () => {
    const pane = read("80.cursor-not-now")
      .replace("  ❯ 2. Not now", "    2. Not now")
      .replace("  · Mouse support", "  ❯ · Mouse support");
    expect(classifyPane(pane, CTX)).toEqual({ kind: "hold", dialog: "fullscreen-upsell", reason: "no cursor on a known option" });
  });

  test("no cursor at all: hold, no key", () => {
    const pane = read("80").replace("  ❯ 1. Yes, try it", "    1. Yes, try it");
    expect(classifyPane(pane, CTX).kind).toBe("hold");
  });

  test("a one-word rewording of the title is unknown, and its title is reported", () => {
    for (const name of ALL) {
      const pane = read(name).replace("Try the new fullscreen renderer?", "Try the new fullscreen display?");
      expect(classifyPane(pane, CTX)).toEqual({ kind: "unknown", title: "Try the new fullscreen display?" });
      expect(paneStatus("s", pane, CTX, NOW)).toMatchObject({ state: "unknown_dialog", title: "Try the new fullscreen display?" });
    }
  });

  test("a missing option is unknown", () => {
    for (const [name, line] of [
      ["80", "    2. Not now\n"],
      ["80.cursor-not-now", "    1. Yes, try it\n"],
    ] as const) {
      const pane = read(name).replace(line, "");
      expect(pane).not.toBe(read(name));
      expect(classifyPane(pane, CTX)).toEqual({ kind: "unknown", title: "Try the new fullscreen renderer?" });
    }
  });

  test("a missing bullet line is unknown (whole block, not a prefix)", () => {
    const pane = read("120").replace("  · Selected text auto-copies to your clipboard\n", "");
    expect(classifyPane(pane, CTX).kind).toBe("unknown");
  });

  test("pane status: a dialog this CLI answers", () => {
    expect(paneStatus("s", read("80"), CTX, NOW)).toMatchObject({ state: "dialog", dialog: "fullscreen-upsell" });
  });

  for (const width of ["80", "120"]) {
    test(`answerLaunchDialogs at ${width}: upsell, upsell with the cursor moved, input box → ready, declined`, async () => {
      const frames = [read(width), read(`${width}.cursor-not-now`), ready(width)];
      let i = 0;
      let clock = 0;
      const sent: string[] = [];
      const log: string[] = [];
      const run = async (argv: string[]): Promise<RunResult> => {
        if (argv[1] === "capture-pane") return { exitCode: 0, stdout: frames[Math.min(i, frames.length - 1)]!, stderr: "" };
        sent.push(argv.slice(4).join(" "));
        i++;
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const io: DialogIo = {
        tmux: { run, which: () => "tmux" } as unknown as DialogIo["tmux"],
        now: () => clock,
        sleep: async (ms) => void (clock += ms),
        log: (_s, line) => void log.push(line),
      };
      const result = await answerLaunchDialogs(io, { session: "agent", cwd: CTX.cwd });
      expect(result.outcome).toBe("ready");
      expect(sent).toEqual(["Down", "Enter"]);
      expect(result.answered).toEqual([
        { dialog: "fullscreen-upsell", keys: ["Down"] },
        { dialog: "fullscreen-upsell", keys: ["Enter"] },
      ]);
      expect(log).toEqual([
        "launch dialogs: answered fullscreen-upsell with Down",
        "launch dialogs: answered fullscreen-upsell with Enter",
      ]);
    });
  }

  test("answerLaunchDialogs on a reworded question: no key, logged once as unrecognised", async () => {
    const pane = read("80").replace("Try the new fullscreen renderer?", "Try the new fullscreen display?");
    let clock = 0;
    const sent: string[] = [];
    const log: string[] = [];
    const io: DialogIo = {
      tmux: {
        run: async (argv: string[]): Promise<RunResult> => {
          if (argv[1] !== "capture-pane") sent.push(argv.slice(4).join(" "));
          return { exitCode: 0, stdout: pane, stderr: "" };
        },
        which: () => "tmux",
      } as unknown as DialogIo["tmux"],
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
      log: (_s, line) => void log.push(line),
    };
    const result = await answerLaunchDialogs(io, { session: "agent", cwd: CTX.cwd, windowMs: 5000 });
    expect(result.outcome).toBe("timeout");
    expect(sent).toEqual([]);
    expect(log[0]).toBe('launch dialogs: NOT answering unrecognised dialog "Try the new fullscreen display?"');
    expect(log.filter((l) => l.startsWith("launch dialogs: NOT answering"))).toHaveLength(1);
  });
});
