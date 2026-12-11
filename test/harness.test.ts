/**
 * `burrow harness --json` and `burrow harness install`.
 *
 * Injected filesystem and runner: no real binary is probed, nothing installs,
 * and the PATH searched is exactly the one in the injected env.
 */
import { describe, expect, test } from "bun:test";
import {
  harnessDocument,
  HARNESS_KINDS,
  parseHarnessArgs,
  pathLine,
  parseVersion,
  runHarness,
  runHarnessInstall,
  whichOn,
  type HarnessDeps,
  type RunOutcome,
} from "../src/commands/harness.ts";

const HOME = "/Users/agent01a0d6b9";

function deps(opts: {
  exe: string[];
  dirs?: string[];
  path?: string;
  platform?: string;
  responses?: Record<string, Partial<RunOutcome>>;
}) {
  const ran: { argv: string[]; env: Record<string, string> }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const d: HarnessDeps = {
    env: { HOME, PATH: opts.path ?? "/usr/bin:/bin", SUITE_TOKEN: "tok-must-not-reach-a-child" },
    platform: opts.platform ?? "darwin",
    cwd: `${HOME}/agent`,
    run: async (argv, o) => {
      ran.push({ argv, env: o.env });
      const key = argv.slice(1).join(" ");
      const r = opts.responses?.[`${argv[0]} ${key}`] ?? opts.responses?.[key] ?? {};
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...r };
    },
    isExecutable: (p) => opts.exe.includes(p),
    isDirectory: (p) => (opts.dirs ?? []).includes(p),
    stdout: (t) => void out.push(t),
    stderr: (t) => void err.push(t),
  };
  return { d, ran, out, err };
}

const row = async (d: HarnessDeps, kind: string, root = `${HOME}/agent`) =>
  (await harnessDocument(d, root)).harnesses.find((r) => r.kind === kind)!;

describe("burrow harness --json", () => {
  test("one row per kind, in a fixed order", async () => {
    const t = deps({ exe: [] });
    const doc = await harnessDocument(t.d, `${HOME}/agent`);
    expect(doc.contract_version).toBe(1);
    expect(doc.harnesses.map((r) => r.kind)).toEqual([...HARNESS_KINDS]);
  });

  test("MISSING: claude absent everywhere → found false, no probe run, install mode auto", async () => {
    const t = deps({ exe: [] });
    const r = await row(t.d, "claude");
    expect(r).toMatchObject({ found: false, found_off_path: false, path: null, path_line: null, version: null, logged_in: "unknown", suite_ready: false });
    expect(r.install).toEqual({ mode: "auto", command: "curl -fsSL https://claude.ai/install.sh | bash", url: "https://code.claude.com/docs/en/setup" });
    expect(t.ran).toEqual([]);
  });

  test("FOUND_OFF_PATH: ~/.local/bin/claude exists but PATH lacks it → found false, found_off_path, the exact PATH line", async () => {
    const t = deps({
      exe: [`${HOME}/.local/bin/claude`],
      responses: { "--version": { stdout: "2.1.289 (Claude Code)\n" }, "auth status --json": { exitCode: 1, stdout: '{"loggedIn": false, "authMethod": "none"}' } },
    });
    const r = await row(t.d, "claude");
    expect(r.found).toBe(false);
    expect(r.found_off_path).toBe(true);
    expect(r.path).toBe(`${HOME}/.local/bin/claude`);
    expect(r.path_line).toBe(`export PATH="${HOME}/.local/bin:$PATH"`);
    expect(r.version).toBe("2.1.289");
    expect(r.logged_in).toBe(false);
    expect(r.suite_ready).toBe(false);
  });

  test("FOUND (positive control): on PATH and logged in → suite_ready", async () => {
    const t = deps({
      exe: ["/opt/homebrew/bin/claude"],
      path: "/opt/homebrew/bin:/usr/bin",
      responses: { "--version": { stdout: "2.1.289 (Claude Code)\n" }, "auth status --json": { stdout: '{"loggedIn": true, "authMethod": "claude.ai"}' } },
    });
    const r = await row(t.d, "claude");
    expect(r).toMatchObject({ found: true, found_off_path: false, path: "/opt/homebrew/bin/claude", path_line: null, logged_in: true, suite_ready: true });
  });

  test("only the GIVEN PATH is searched: the same binary in a directory not on it is not 'found'", () => {
    const exe = ["/opt/homebrew/bin/codex"];
    expect(whichOn("codex", "/usr/bin:/bin", (p) => exe.includes(p))).toBeNull();
    expect(whichOn("codex", "/usr/bin:/opt/homebrew/bin", (p) => exe.includes(p))).toBe("/opt/homebrew/bin/codex");
    expect(whichOn("codex", "", (p) => exe.includes(p))).toBeNull();
  });

  test("codex: login status runs with CODEX_HOME=<root>/.codex, and a missing home is logged out without asking", async () => {
    const root = `${HOME}/SuiteAgents/quasar`;
    const t = deps({ exe: ["/usr/local/bin/codex"], path: "/usr/local/bin", dirs: [`${root}/.codex`], responses: { "login status": { exitCode: 1, stderr: "Not logged in\n" } } });
    const r = await row(t.d, "codex", root);
    expect(r.logged_in).toBe(false);
    const status = t.ran.find((x) => x.argv[1] === "login")!;
    expect(status.env.CODEX_HOME).toBe(`${root}/.codex`);

    const none = deps({ exe: ["/usr/local/bin/codex"], path: "/usr/local/bin" });
    const r2 = await row(none.d, "codex", root);
    expect(r2.logged_in).toBe(false);
    expect(none.ran.some((x) => x.argv[1] === "login")).toBe(false);
    expect(r2.install).toEqual({ mode: "command", command: "npm install -g @openai/codex", url: "https://github.com/openai/codex" });
  });

  test("no probe child receives a SUITE_* variable", async () => {
    const t = deps({ exe: ["/usr/bin/claude", "/usr/bin/codex"], dirs: [`${HOME}/agent/.codex`] });
    await harnessDocument(t.d, `${HOME}/agent`);
    expect(t.ran.length).toBeGreaterThan(0);
    for (const r of t.ran) expect(Object.keys(r.env).filter((k) => k.startsWith("SUITE_"))).toEqual([]);
  });

  test("openclaw / hermes / deepseek: logged_in unknown, a `burrow <verb>` command, never actionable here", async () => {
    const t = deps({ exe: ["/usr/bin/hermes"] });
    const doc = await harnessDocument(t.d, `${HOME}/agent`);
    const h = doc.harnesses.find((r) => r.kind === "hermes")!;
    expect(h).toMatchObject({ found: true, logged_in: "unknown", suite_ready: true });
    expect(h.install.command).toBe("burrow hermes --root DIR");
    expect(doc.harnesses.find((r) => r.kind === "deepseek")!.install.command).toBe("burrow deepseek");
  });

  test("helpers", () => {
    expect(pathLine("/a/b/claude")).toBe('export PATH="/a/b:$PATH"');
    expect(parseVersion("codex-cli 0.157.0\n")).toBe("0.157.0");
    expect(parseVersion("")).toBeNull();
    expect(parseHarnessArgs(["install", "claude", "--yes", "--json"])).toEqual({ json: true, install: "claude", yes: true, forApp: false });
    expect(parseHarnessArgs(["--json", "--root", "/r"])).toEqual({ json: true, root: "/r", yes: false, forApp: false });
    expect(parseHarnessArgs(["--json", "--for-app"])).toEqual({ json: true, yes: false, forApp: true });
    expect(parseHarnessArgs(["--bogus"]).error).toContain("unknown option");
  });

  test("runHarness --json prints exactly one JSON document on stdout", async () => {
    const t = deps({ exe: [] });
    expect(await runHarness(["--json"], t.d)).toBe(0);
    expect(t.out.length).toBe(1);
    expect(JSON.parse(t.out[0]!).harnesses.length).toBe(5);
  });
});

describe("burrow harness --json --for-app (0.28.0): Hermes is set up by the app", () => {
  const tools = ["/usr/bin/bash", "/usr/bin/git", "/usr/bin/curl"];

  test("the hermes row's install is mode app with no Terminal note; openclaw and deepseek are untouched", async () => {
    const t = deps({ exe: ["/usr/bin/hermes", ...tools] });
    const doc = await harnessDocument(t.d, `${HOME}/agent`, true);
    const h = doc.harnesses.find((r) => r.kind === "hermes")!;
    expect(h.install).toEqual({ mode: "app", command: "burrow hermes --root DIR", url: "https://github.com/NousResearch/hermes-agent" });
    expect(h.notes.some((n) => /Terminal/.test(n))).toBe(false);
    for (const kind of ["openclaw", "deepseek"]) {
      const r = doc.harnesses.find((x) => x.kind === kind)!;
      expect(r.install.mode).toBe("command");
      expect(r.notes.some((n) => /set up from Terminal/.test(n))).toBe(true);
    }
  });

  test("without --for-app the hermes row is unchanged: mode command and the Terminal note", async () => {
    const t = deps({ exe: ["/usr/bin/hermes", ...tools] });
    const h = (await harnessDocument(t.d, `${HOME}/agent`)).harnesses.find((r) => r.kind === "hermes")!;
    expect(h.install.mode).toBe("command");
    expect(h.notes).toContain("set up from Terminal with `burrow hermes --root DIR`");
  });

  test("hermes_installable is true with bash, git and curl on PATH, and names what is missing otherwise", async () => {
    const ok = (await harnessDocument(deps({ exe: tools }).d, `${HOME}/agent`, true)).harnesses.find((r) => r.kind === "hermes")!;
    expect(ok).toMatchObject({ found: false, hermes_installable: true, hermes_missing_prerequisites: [] });
    const noGit = (await harnessDocument(deps({ exe: ["/usr/bin/bash", "/usr/bin/curl"] }).d, `${HOME}/agent`, true)).harnesses.find((r) => r.kind === "hermes")!;
    expect(noGit).toMatchObject({ hermes_installable: false, hermes_missing_prerequisites: ["git"] });
    // Only the hermes row carries the field.
    const doc = await harnessDocument(deps({ exe: tools }).d, `${HOME}/agent`, true);
    for (const r of doc.harnesses) if (r.kind !== "hermes") expect("hermes_installable" in r).toBe(false);
  });

  test("runHarness --json --for-app prints one document with the app mode", async () => {
    const t = deps({ exe: tools });
    expect(await runHarness(["--json", "--for-app"], t.d)).toBe(0);
    expect(t.out.length).toBe(1);
    const h = JSON.parse(t.out[0]!).harnesses.find((r: { kind: string }) => r.kind === "hermes");
    expect(h.install.mode).toBe("app");
    expect(h.hermes_installable).toBe(true);
  });
});

describe("burrow harness install", () => {
  const tools = ["/usr/bin/curl", "/usr/bin/bash"];

  test("claude --yes runs the official installer with no prompt and re-detects; installer output goes to stderr", async () => {
    let installed = false;
    const t = deps({ exe: tools });
    const baseRun = t.d.run;
    t.d.run = async (argv, o) => {
      if (argv[0] === "sh") installed = true;
      const r = await baseRun(argv, o);
      return argv[0] === "sh" ? { ...r, stdout: "Claude Code successfully installed!\n" } : r;
    };
    t.d.isExecutable = (p) => tools.includes(p) || (installed && p === `${HOME}/.local/bin/claude`);
    const { code, doc } = await runHarnessInstall(t.d, "claude", { yes: true, root: `${HOME}/agent` });
    expect(code).toBe(0);
    expect(t.ran[0]!.argv).toEqual(["sh", "-c", "curl -fsSL https://claude.ai/install.sh | bash"]);
    expect(Object.keys(t.ran[0]!.env).filter((k) => k.startsWith("SUITE_"))).toEqual([]);
    expect(doc).toMatchObject({ ok: true, kind: "claude", ran_installer: true, human_steps: [], error: null });
    // ~/.local/bin is not on the given PATH: honest about it.
    expect(doc.harness).toMatchObject({ found: false, found_off_path: true, path_line: `export PATH="${HOME}/.local/bin:$PATH"` });
    expect(t.err.join("")).toContain("successfully installed");
  });

  test("claude without --yes: refused with exit 2, nothing run", async () => {
    const t = deps({ exe: tools });
    const { code, doc } = await runHarnessInstall(t.d, "claude", { yes: false, root: "/r" });
    expect(code).toBe(2);
    expect(doc.error?.code).toBe("confirmation_required");
    expect(t.ran).toEqual([]);
  });

  test("claude with curl missing: exit 1 installer_tools_missing, nothing run", async () => {
    const t = deps({ exe: ["/usr/bin/bash"] });
    const { code, doc } = await runHarnessInstall(t.d, "claude", { yes: true, root: "/r" });
    expect(code).toBe(1);
    expect(doc.error?.code).toBe("installer_tools_missing");
    expect(t.ran).toEqual([]);
  });

  test("a failing installer is a failure, not a success", async () => {
    const t = deps({ exe: tools, responses: { "sh -c curl -fsSL https://claude.ai/install.sh | bash": { exitCode: 22 } } });
    const { code, doc } = await runHarnessInstall(t.d, "claude", { yes: true, root: "/r" });
    expect(code).toBe(1);
    expect(doc.error?.code).toBe("installer_failed");
  });

  for (const kind of ["codex", "openclaw", "hermes", "deepseek"]) {
    test(`${kind}: NO package manager runs — a human step with the official command, exit 3`, async () => {
      const t = deps({ exe: ["/usr/bin/npm", ...tools] });
      const { code, doc } = await runHarnessInstall(t.d, kind, { yes: true, root: "/r" });
      expect(code).toBe(3);
      expect(doc.human_steps.length).toBe(1);
      expect(doc.human_steps[0]).toMatchObject({ kind: "install_harness", harness: kind });
      expect(doc.ran_installer).toBe(false);
      // Not even a probe of a package manager: nothing ran except --version probes of a found binary (none here).
      expect(t.ran.filter((r) => /npm|brew|pip|sh$/.test(r.argv[0]!))).toEqual([]);
    });
  }

  test("codex's human step is the vendor's npm command and page", async () => {
    const t = deps({ exe: [] });
    const { doc } = await runHarnessInstall(t.d, "codex", { yes: true, root: "/r" });
    expect(doc.human_steps[0]).toEqual({ kind: "install_harness", harness: "codex", command: "npm install -g @openai/codex", url: "https://github.com/openai/codex" });
  });

  test("an unknown harness is refused", async () => {
    const t = deps({ exe: [] });
    expect((await runHarnessInstall(t.d, "vim", { yes: true, root: "/r" })).code).toBe(2);
  });
});

describe("burrow harness --json through the real entry point, on a fake PATH", () => {
  const CLI = new URL("../src/cli.ts", import.meta.url).pathname;
  async function harnessOn(withHarnesses: boolean) {
    const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "burrow-harness-path-"));
    const bin = join(root, "bin");
    const home = join(root, "home");
    mkdirSync(bin);
    mkdirSync(home);
    if (withHarnesses) {
      writeFileSync(
        join(bin, "claude"),
        `#!/bin/sh\ncase "$1" in --version) echo '2.1.311 (Claude Code)';; auth) echo '{"loggedIn": true, "authMethod": "claude.ai"}';; esac\n`,
      );
      writeFileSync(join(bin, "codex"), `#!/bin/sh\ncase "$1" in --version) echo 'codex-cli 0.159.2';; login) echo 'Not logged in' >&2; exit 1;; esac\n`);
      chmodSync(join(bin, "claude"), 0o755);
      chmodSync(join(bin, "codex"), 0o755);
    }
    const p = Bun.spawn([process.execPath, CLI, "harness", "--json", "--root", join(home, "agent")], {
      env: { HOME: home, PATH: bin, TMUX: "" },
      cwd: home,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    rmSync(root, { recursive: true, force: true });
    return { code, doc: JSON.parse(stdout) as { contract_version: number; harnesses: Array<Record<string, unknown>> } };
  }

  test("with claude and codex on PATH: found, versions read, claude logged in and ready; codex has no home yet", async () => {
    const { code, doc } = await harnessOn(true);
    expect(code).toBe(0);
    const claude = doc.harnesses.find((r) => r.kind === "claude");
    const codex = doc.harnesses.find((r) => r.kind === "codex");
    expect(claude).toMatchObject({ found: true, version: "2.1.311", logged_in: true, suite_ready: true });
    expect(codex).toMatchObject({ found: true, version: "0.159.2", logged_in: false, suite_ready: false });
  }, 30_000);

  test("without them: not found, nothing ready, an install command for each", async () => {
    const { code, doc } = await harnessOn(false);
    expect(code).toBe(0);
    for (const kind of ["claude", "codex"]) {
      const r = doc.harnesses.find((x) => x.kind === kind);
      expect(r).toMatchObject({ found: false, suite_ready: false });
      expect((r?.install as { url: string }).url).toMatch(/^https:\/\//);
    }
  }, 30_000);
});
