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
