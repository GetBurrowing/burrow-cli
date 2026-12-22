/**
 * Claude Code 2.1.354's launch and sign-in screens (core task 01a29a85).
 *
 * 2.1.354 reworded the screens this CLI matches word for word: the footer of
 * every launch dialog, the trust-folder body, the signed-out mark, the
 * login-method chooser and the sign-in URL screen. On the old wording alone an
 * unattended agent waits at the trust dialog for ever, and a signed-out agent
 * reads `ready`.
 *
 * Fixtures are real `tmux capture-pane -p` output of 2.1.354 on Linux (node:22
 * container, scratch HOME, a FAKE ANTHROPIC_API_KEY or none, no login ever
 * completed). The only edit is the sign-in URL's query, replaced by
 * `[redacted]` on each line it covers. `*-session.*` are /login typed at the
 * input box; the other login screens are the first run's. `login-url.70` is 70
 * columns wide because the 2.1.354 URL fits on one line at 80.
 * `trust-folder-link.*` is the trust dialog as drawn under tmux 3.4 and later
 * (captured with TERM_PROGRAM_VERSION=3.4; the same text was seen on tmux
 * 3.7b): "Learn more" is a hyperlink and the URL is not on screen. No other
 * screen here differs between the two renderings.
 *
 * Each screen must classify as its older counterpart does, and every older
 * fixture stays covered by claude_dialogs / claude_login / first_run tests.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { answerLaunchDialogs, classifyPane, type DialogIo, type DialogStep } from "../src/claude_dialogs.ts";
import { authError, authRejected, classifyLogin, notLoggedIn, paneStatus } from "../src/claude_login.ts";
import type { RunResult } from "../src/tmux.ts";

const read = (dir: string, name: string): string =>
  readFileSync(resolve(import.meta.dir, `fixtures/claude-code-${dir}`, `${name}.txt`), "utf8");
const dialog = (name: string): string => read("2.1.354-dialogs", name);
const login = (name: string): string => read("2.1.354-login", name);
const onboarding = (name: string): string => read("2.1.354-onboarding", name);

const OWN = `sk-ant-api03-${"x".repeat(60)}${"A".repeat(20)}`;
const OTHER = `sk-ant-api03-${"x".repeat(60)}${"B".repeat(20)}`;
const CTX = { cwd: "/srv/agents/work", home: "/home/agent", apiKey: OWN };
const NOW = new Date("2026-12-21T23:00:00.000Z");
const OLD_FOOTER = "Enter to confirm · Esc to cancel";
const NEW_FOOTER = "enter to confirm · esc to cancel";

describe("2.1.354 launch dialogs get the same keys as before", () => {
  const cases: [string, string, string[]][] = [
    ["trust-folder.120", "trust-folder", ["Down"]],
    ["trust-folder.80", "trust-folder", ["Down"]],
    ["trust-folder.120.cursor-yes", "trust-folder", ["Enter"]],
    ["trust-folder.80.cursor-yes", "trust-folder", ["Enter"]],
    ["trust-folder-link.120", "trust-folder", ["Down"]],
    ["trust-folder-link.80", "trust-folder", ["Down"]],
    ["trust-folder-link.120.cursor-yes", "trust-folder", ["Enter"]],
    ["trust-folder-link.80.cursor-yes", "trust-folder", ["Enter"]],
    ["bypass-permissions.120", "bypass-permissions", ["Down"]],
    ["bypass-permissions.80", "bypass-permissions", ["Down"]],
    ["bypass-permissions.120.cursor-yes", "bypass-permissions", ["Enter"]],
    ["bypass-permissions.80.cursor-yes", "bypass-permissions", ["Enter"]],
    ["api-key-confirm.120", "api-key-confirm", ["Up"]],
    ["api-key-confirm.80", "api-key-confirm", ["Up"]],
    ["api-key-confirm.120.cursor-yes", "api-key-confirm", ["Enter"]],
    ["dev-channels.120", "dev-channels", ["1"]],
    ["dev-channels.80", "dev-channels", ["1"]],
    ["dev-channels.120.cursor-exit", "dev-channels", ["1"]],
    ["dev-channels.80.cursor-exit", "dev-channels", ["1"]],
    ["mcp-server.120", "mcp-server", ["Enter"]],
    ["mcp-server.80", "mcp-server", ["Enter"]],
  ];
  for (const [file, name, keys] of cases) {
    test(`2.1.354 ${file} → ${name}: ${keys.join(" ")}`, () => {
      expect(classifyPane(dialog(file), CTX)).toEqual({ kind: "answer", dialog: name as never, keys });
    });
  }

  for (const width of ["120", "80"]) {
    test(`2.1.354 theme.${width} → Enter`, () => {
      expect(classifyPane(login(`theme.${width}`), CTX)).toEqual({ kind: "answer", dialog: "theme", keys: ["Enter"] });
    });
    test(`2.1.354 security-notes.${width} → Enter`, () => {
      expect(classifyPane(onboarding(`security-notes.${width}`), CTX)).toEqual({ kind: "answer", dialog: "security-notes", keys: ["Enter"] });
    });
    test(`2.1.354 ready.${width} is the input box`, () => {
      expect(classifyPane(dialog(`ready.${width}`), CTX)).toEqual({ kind: "ready" });
      expect(paneStatus("s", dialog(`ready.${width}`), CTX, NOW).state).toBe("ready");
    });
  }
});

describe("2.1.354 wording is still matched whole, and its placeholders still checked", () => {
  const kind = (pane: string, ctx: object = CTX): DialogStep["kind"] => classifyPane(pane, ctx).kind;

  test("2.1.354 trust: a different folder is held, not answered", () => {
    for (const name of ["trust-folder.80", "trust-folder.120", "trust-folder.120.cursor-yes"]) {
      expect(classifyPane(dialog(name), { ...CTX, cwd: "/srv/agents/other" })).toMatchObject({ kind: "hold", dialog: "trust-folder" });
      expect(classifyPane(dialog(name), {})).toMatchObject({ kind: "hold", dialog: "trust-folder" });
    }
  });

  test("2.1.354 trust, link rendering: a different folder is held, not answered", () => {
    for (const name of ["trust-folder-link.80", "trust-folder-link.120", "trust-folder-link.120.cursor-yes"]) {
      expect(dialog(name)).not.toContain("https://");
      expect(classifyPane(dialog(name), { ...CTX, cwd: "/srv/agents/other" })).toMatchObject({ kind: "hold", dialog: "trust-folder" });
      expect(classifyPane(dialog(name), {})).toMatchObject({ kind: "hold", dialog: "trust-folder" });
    }
  });

  test("2.1.354 api-key: a different key is held, and no key is held", () => {
    expect(kind(dialog("api-key-confirm.120"), { ...CTX, apiKey: OTHER })).toBe("hold");
    expect(kind(dialog("api-key-confirm.120"), { ...CTX, apiKey: undefined })).toBe("hold");
  });

  test("2.1.354 dev-channels: a second channel is held", () => {
    const pane = dialog("dev-channels.80").replace("Channels: server:burrow-channel", "Channels: server:burrow-channel, plugin:other@somewhere");
    expect(classifyPane(pane, CTX)).toMatchObject({ kind: "hold", dialog: "dev-channels" });
  });

  test("2.1.354 dev-channels and bypass wait when the person's consent is withheld", () => {
    for (const name of ["dev-channels.80", "bypass-permissions.80"]) {
      expect(classifyPane(dialog(name), { ...CTX, consent: "withheld" })).toMatchObject({ kind: "hold", consent: true });
    }
  });

  test("2.1.354 mcp-server: the cursor on an approval is held", () => {
    const pane = dialog("mcp-server.120")
      .replace("    Use this MCP server", "  ❯ Use this MCP server")
      .replace("  ❯ Continue without", "    Continue without");
    expect(classifyPane(pane, CTX)).toMatchObject({ kind: "hold", dialog: "mcp-server" });
  });

  test("one word changed in the new trust body is not answered", () => {
    const pane = dialog("trust-folder.80").replace("Files here can run code", "Files here may run code");
    expect(pane).not.toBe(dialog("trust-folder.80"));
    expect(classifyPane(pane, CTX)).toEqual({ kind: "unknown", title: "Trust this folder?" });
  });

  test("the footers are exact strings: another capitalisation is not a footer", () => {
    expect(dialog("trust-folder.80")).toContain(NEW_FOOTER);
    for (const f of ["ENTER TO CONFIRM · ESC TO CANCEL", "Enter to confirm · esc to cancel", "enter to confirm - esc to cancel"]) {
      expect(kind(dialog("trust-folder.80").replace(NEW_FOOTER, f))).toBe("none");
    }
    // Positive control: the older footer, on the same block, is one.
    expect(kind(dialog("trust-folder.80").replace(NEW_FOOTER, OLD_FOOTER))).toBe("answer");
  });

  test("'esc to reject' ends only the MCP dialog", () => {
    expect(dialog("mcp-server.80")).toContain("enter to confirm · esc to reject");
    expect(kind(dialog("trust-folder.80").replace(NEW_FOOTER, "enter to confirm · esc to reject"))).toBe("unknown");
  });

  test("a dialog quoted above a live input box is not a dialog", () => {
    expect(classifyPane(`${dialog("trust-folder.80")}\n\n${dialog("ready.80")}`, CTX)).toEqual({ kind: "ready" });
  });
});

describe("2.1.354 login screens", () => {
  for (const name of ["login-method.120", "login-method.80", "login-method-session.120"]) {
    test(`2.1.354 ${name} → needs_login / login_method, no keys`, () => {
      expect(classifyLogin(login(name))).toEqual({ step: "login_method" });
      expect(paneStatus("s", login(name), CTX, NOW)).toMatchObject({ state: "needs_login", login: { step: "login_method" } });
      expect(classifyPane(login(name), CTX).kind).not.toBe("answer");
    });
  }

  for (const name of ["login-url.120", "login-url.80", "login-url-session.120", "login-url.70"]) {
    test(`2.1.354 ${name} → needs_login / login_url, no keys`, () => {
      const status = paneStatus("s", login(name), CTX, NOW);
      expect(status).toMatchObject({ state: "needs_login", login: { step: "login_url" } });
      expect(status.login!.url).toStartWith("https://claude.ai/oauth/authorize?[redacted]");
      expect(status.login!.url).not.toMatch(/\s|Paste|>/);
      expect(classifyPane(login(name), CTX).kind).not.toBe("answer");
    });
  }

  test("2.1.354 login-url.70: a URL wrapped by Claude Code is re-joined", () => {
    expect(classifyLogin(login("login-url.70"))!.url).toBe("https://claude.ai/oauth/authorize?[redacted][redacted]");
  });

  test("a URL from another host is not a login URL", () => {
    expect(classifyLogin(login("login-url.120").replace("https://claude.ai/", "https://claude.ai.evil.example/"))).toBeNull();
  });

  test("the paste prompt without its '>' line is a half-drawn screen, not a login screen", () => {
    expect(classifyLogin(login("login-url.120").replace(/^ >$/m, ""))).toBeNull();
  });

  test("a reworded option is not the chooser", () => {
    expect(classifyLogin(login("login-method.120").replace("Individual, Team", "Personal, Team"))).toBeNull();
  });

  for (const width of ["120", "80"]) {
    test(`2.1.354 signed-out.${width} → needs_login / not_logged_in`, () => {
      expect(notLoggedIn(login(`signed-out.${width}`))).toBe(true);
      expect(paneStatus("s", login(`signed-out.${width}`), CTX, NOW)).toMatchObject({ state: "needs_login", login: { step: "not_logged_in" } });
    });
  }

  test("every sign-in URL in the fixtures is redacted", () => {
    for (const name of ["login-url.120", "login-url.80", "login-url-session.120", "login-url.70"]) {
      expect(login(name)).toContain("https://claude.ai/oauth/authorize?[redacted]\n");
      expect(login(name)).not.toMatch(/state=|code_challenge|client_id/);
    }
  });
});

describe("2.1.354 with a rejected key", () => {
  for (const width of ["120", "80"]) {
    test(`2.1.354 invalid-key-turn.${width}: the startup 401 notice and the turn's error are unchanged`, () => {
      const pane = onboarding(`invalid-key-turn.${width}`);
      expect(authRejected(pane)).toBe(true);
      expect(authError(pane)?.error).toBe("Invalid API key · Fix external API key");
      expect(paneStatus("s", pane, CTX, NOW)).toMatchObject({ state: "needs_login", login: { step: "auth_error" } });
    });
  }
});

describe("an unattended 2.1.354 launch", () => {
  test("walks trust, api-key, bypass and dev-channels to the input box with nobody at the keyboard", async () => {
    // The order measured on the real binary with a key in the environment.
    const frames = [
      "trust-folder.120",
      "trust-folder.120.cursor-yes",
      "api-key-confirm.120",
      "api-key-confirm.120.cursor-yes",
      "bypass-permissions.120",
      "bypass-permissions.120.cursor-yes",
      "dev-channels.120",
      "ready.120",
    ].map(dialog);
    let i = 0;
    let clock = 0;
    const sent: string[] = [];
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
      log: () => {},
    };
    const result = await answerLaunchDialogs(io, { session: "suite-agent", cwd: CTX.cwd, home: CTX.home, apiKey: OWN });
    expect(result.outcome).toBe("ready");
    expect(sent).toEqual(["Down", "Enter", "Up", "Enter", "Down", "Enter", "1"]);
  });
});
