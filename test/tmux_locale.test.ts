/**
 * Task 01a22e1d v2 stage 3: a running agent read as STALE when the CLI had no
 * UTF-8 locale.
 *
 * The desktop app runs `burrow status --json` under launchd, which sets no
 * LANG. tmux (3.7b on rock, 3.8 on wind) then writes the TAB in `-F` output as
 * an underscore, `parsePanes` finds no session, and status says `stale` for an
 * agent that is live. These tests run a REAL tmux on a private socket with
 * every locale variable removed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { detectState, killSessionArgv, liveTmuxDeps, parsePanes, utf8TmuxArgv } from "../src/tmux.ts";

// Short on purpose: tmux's socket is <TMUX_TMPDIR>/tmux-<uid>/default, and a
// unix socket path over 104 bytes (macOS) fails new-session outright.
const ROOT = mkdtempSync(resolve(tmpdir(), "bl-"));
const SOCKET_DIR = resolve(ROOT, "sock");
mkdirSync(SOCKET_DIR);

/** The environment launchd hands a GUI app's child: no LANG, LC_ALL or LC_CTYPE. */
const NO_LOCALE: Record<string, string | undefined> = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  TMPDIR: process.env.TMPDIR,
  TMUX_TMPDIR: SOCKET_DIR,
};
const tmux = liveTmuxDeps(NO_LOCALE);
const HAVE_TMUX = tmux.which("tmux") !== null;
const SESSION = "burrow-locale-01a22e1d";

afterAll(async () => {
  if (HAVE_TMUX) await tmux.run(killSessionArgv(SESSION));
  rmSync(ROOT, { recursive: true, force: true });
});

describe("utf8TmuxArgv", () => {
  test("adds -u to a tmux argv, once", () => {
    expect(utf8TmuxArgv(["tmux", "list-panes", "-a"])).toEqual(["tmux", "-u", "list-panes", "-a"]);
    expect(utf8TmuxArgv(["/opt/homebrew/bin/tmux", "list-panes"])).toEqual(["/opt/homebrew/bin/tmux", "-u", "list-panes"]);
    expect(utf8TmuxArgv(["tmux", "-u", "list-panes"])).toEqual(["tmux", "-u", "list-panes"]);
  });

  test("leaves every other program alone", () => {
    expect(utf8TmuxArgv(["ps", "-Ao", "pid="])).toEqual(["ps", "-Ao", "pid="]);
    expect(utf8TmuxArgv([])).toEqual([]);
  });
});

describe.skipIf(!HAVE_TMUX)("a real tmux with no locale", () => {
  test("detectState reads a live session as live (it read stale)", async () => {
    const bin = tmux.which("tmux") as string;
    const made = await tmux.run([bin, "-f", "/dev/null", "new-session", "-d", "-s", SESSION, "sleep", "300"]);
    expect(made.exitCode).toBe(0);
    // The parser sees the session, so the tab survived.
    const panes = await tmux.run([bin, "list-panes", "-a", "-F", "#{session_name}\t#{pane_pid}\t#{pane_current_command}"]);
    expect(parsePanes(panes.stdout).map((p) => p.session)).toContain(SESSION);
    expect(await detectState(SESSION, tmux, "sleep")).toBe("live");
  });

  test("control: without -u the same tmux does mangle the tab (the bug is real here)", async () => {
    const bin = tmux.which("tmux") as string;
    const proc = Bun.spawn([bin, "list-panes", "-a", "-F", "#{session_name}\t#{pane_pid}"], {
      env: NO_LOCALE as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(out).toContain(`${SESSION}_`);
    expect(out).not.toContain(`${SESSION}\t`);
  });
});
