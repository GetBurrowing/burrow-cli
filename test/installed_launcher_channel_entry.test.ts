/**
 * The Claude channel entry, written by the INSTALLED launcher (0.26.1).
 *
 * THE BUG THIS EXISTS FOR. 0.26.0 baked `~/.local/bin/burrow` into every
 * channel entry (`<burrow> channel-run -- bun <index>`) because, under the
 * rendered launcher, argv[1] is `<lib>/src/cli.ts` and resolveSelfBinary fell
 * through to the default install location without checking it existed. The
 * agent-host image installs the launcher to /usr/local/bin, so Claude Code was
 * handed a command that did not exist and the channel never spawned. Every
 * earlier test ran the CLI as `bun src/cli.ts` from the worktree, never through
 * the launcher install.sh renders, so none of them could see it.
 *
 * So these tests install the CLI with install.sh exactly as the image does
 * (XDG_BIN_HOME / XDG_DATA_HOME outside a scratch HOME that has NO .local/bin),
 * seed a connected folder the way the agent host does, and run the RENDERED
 * launcher's `claude` verb against a `claude` stub that really writes
 * ~/.claude.json. The entry's command must name a file that exists.
 *
 * All fixture values are invented. The token is a canary and is never printed.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAgentConnection } from "../src/agent_connections.ts";
import { CHANNEL_SERVER, TOOLS_SERVER, channelWsUrl, defaultCheckout, toolsHttpUrl } from "../src/commands/init.ts";
import { DEFAULT_STUBS, WRITING_CLAUDE_STUB } from "./clean-env/fixture.ts";

setDefaultTimeout(120_000);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ARCHIVE_ENTRIES = ["install.sh", "package.json", "bun.lock", "src", "bin", "assets"];
/** Network refused: every install resolves its one dependency from the warmed cache (see install.test.ts). */
const OFFLINE: Record<string, string> = {
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  https_proxy: "http://127.0.0.1:9",
  http_proxy: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
};
const SUITE_URL = "https://burrow.example.invalid";
const RUNTIME_ID = "rt-installed-launcher-fixture";
const TOKEN = "canary-installed-launcher-0000000000";

let work: string;
let tarball: string;
let bunCache: string;

beforeAll(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "burrow-launcher-entry.")));
  const pkgDir = join(work, "stage", "burrow-cli-main");
  mkdirSync(pkgDir, { recursive: true });
  for (const entry of ARCHIVE_ENTRIES) expect(spawnSync("cp", ["-R", join(REPO_ROOT, entry), join(pkgDir, entry)]).status).toBe(0);
  tarball = join(work, "burrow-cli.tar.gz");
  expect(spawnSync("tar", ["-czf", tarball, "-C", join(work, "stage"), "burrow-cli-main"]).status).toBe(0);
  bunCache = join(work, "bun-cache");
  const warm = join(work, "warm");
  mkdirSync(warm);
  for (const f of ["package.json", "bun.lock"]) writeFileSync(join(warm, f), readFileSync(join(REPO_ROOT, f)));
  const filled = spawnSync("bun", ["install", "--production"], {
    cwd: warm,
    env: { ...process.env, BUN_INSTALL_CACHE_DIR: bunCache },
    encoding: "utf8",
    timeout: 110_000,
  });
  expect(filled.status).toBe(0);
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

interface Machine {
  home: string;
  /** The agent folder, canonical. */
  dir: string;
  /** The rendered launcher. */
  launcher: string;
  /** PATH for the agent: stubs (claude, git, bun) first, then the system. No burrow on it. */
  path: string;
  stubLog: string;
}

/**
 * Install the CLI with install.sh, then seed one connected agent folder.
 * `binHome`/`dataHome` undefined = install.sh's defaults under HOME (the curl
 * and Mac path); set = outside HOME (the agent-host image's /usr/local layout).
 */
function machine(label: string, layout: { binHome?: string; dataHome?: string }): Machine {
  const root = mkdtempSync(join(work, `${label}.`));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const installEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    SUITE_CLI_TARBALL_URL: `file://${tarball}`,
    BURROW_INSTALL_PROMPT_STDIN: "1",
    BUN_INSTALL_CACHE_DIR: bunCache,
    ...OFFLINE,
  };
  if (layout.binHome !== undefined) installEnv.XDG_BIN_HOME = layout.binHome;
  if (layout.dataHome !== undefined) installEnv.XDG_DATA_HOME = layout.dataHome;
  const installed = spawnSync("sh", [join(REPO_ROOT, "install.sh")], { env: installEnv, input: "", encoding: "utf8", timeout: 90_000 });
  if (installed.status !== 0) throw new Error(`install.sh failed (${installed.status}):\n${installed.stderr}`);
  const launcher = join(layout.binHome ?? join(home, ".local", "bin"), "burrow");
  expect(existsSync(launcher)).toBe(true);

  // Stubs: the claude that REALLY writes ~/.claude.json, and the git that
  // leaves a clone's layout (the plugin checkout is seeded below anyway).
  const stubs = join(root, "stubs");
  mkdirSync(stubs);
  const stubLog = join(root, "stub.log");
  writeFileSync(stubLog, "");
  writeFileSync(join(stubs, "claude"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(WRITING_CLAUDE_STUB)} "$@"\n`, {
    mode: 0o755,
  });
  // The real bun, by a name the launcher's `command -v bun` finds (process.execPath may be bun.exe).
  writeFileSync(join(stubs, "bun"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  writeFileSync(join(stubs, "git"), `#!/bin/sh\nPATH=/bin:/usr/bin:$PATH\n${DEFAULT_STUBS.git}\n`, { mode: 0o755 });

  const runtimeEnv = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  const checkout = defaultCheckout(runtimeEnv);
  for (const d of [".git", "src", "node_modules"]) mkdirSync(join(checkout, d), { recursive: true });
  writeFileSync(join(checkout, "src", "index.ts"), "");

  const dir = join(root, "agents", "a");
  mkdirSync(dir, { recursive: true });
  // The folder record + credentials file, as core's agent host leaves them.
  writeAgentConnection(runtimeEnv, dir, { suiteUrl: SUITE_URL, runtimeId: RUNTIME_ID, headerNames: [] }, { token: TOKEN, headers: {} });
  return { home, dir, launcher, path: `${stubs}:/usr/bin:/bin`, stubLog };
}

/** Run the rendered launcher's `claude` verb, non-interactive (`-p`), no terminal. */
function startClaude(m: Machine): { status: number | null; stderr: string } {
  const r = spawnSync(m.launcher, ["claude", "-p", "hello"], {
    cwd: m.dir,
    env: { HOME: m.home, XDG_CONFIG_HOME: join(m.home, ".config"), PATH: m.path, STUB_LOG: m.stubLog, TERM: "dumb" },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: r.status, stderr: r.stderr ?? "" };
}

type Entry = { command?: string; args?: string[]; env?: Record<string, string>; [k: string]: unknown };

/** This folder's local-scope MCP entries from ~/.claude.json. Never printed: callers read single fields. */
function localServers(m: Machine): Record<string, Entry> {
  if (!existsSync(join(m.home, ".claude.json"))) return {};
  const data = JSON.parse(readFileSync(join(m.home, ".claude.json"), "utf8")) as {
    projects?: Record<string, { mcpServers?: Record<string, Entry> }>;
  };
  return data.projects?.[m.dir]?.mcpServers ?? {};
}

/** How many times the channel entry was written (`mcp add` or `mcp add-json`). */
function channelAdds(m: Machine): number {
  return readFileSync(m.stubLog, "utf8")
    .split("\n")
    .filter((l) => l.startsWith(`claude\tmcp\tadd\t${CHANNEL_SERVER}\t`) || l.startsWith(`claude\tmcp\tadd-json\t${CHANNEL_SERVER}\t`)).length;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** A failure message naming the command field only: never the entry's env, which carries the token. */
function why(m: Machine, run: { status: number | null; stderr: string }): string {
  const stderr = run.stderr.split(TOKEN).join("<token>");
  return `exit ${run.status}; command=${localServers(m)[CHANNEL_SERVER]?.command ?? "(none)"}\n${stderr.slice(-1500)}`;
}

describe("the installed launcher writes a channel entry Claude can spawn", () => {
  test("image layout (launcher outside HOME, no ~/.local/bin): the entry's command is the installed launcher, and it exists", () => {
    const m = machine("image", { binHome: join(work, "image-usr-local-bin"), dataHome: join(work, "image-usr-local-share") });
    expect(existsSync(join(m.home, ".local", "bin"))).toBe(false);
    // The rendered launcher carries its own final path.
    expect(readFileSync(m.launcher, "utf8")).toContain(`BURROW_SELF="${m.launcher}"`);
    const run = startClaude(m);
    const entry = localServers(m)[CHANNEL_SERVER];
    expect(entry?.command, why(m, run)).toBe(m.launcher);
    expect(existsSync(entry?.command ?? "")).toBe(true);
    expect(isExecutable(entry?.command ?? "")).toBe(true);
    expect(entry?.args?.slice(0, 3)).toEqual(["channel-run", "--", "bun"]);
    expect(channelAdds(m)).toBe(1);
  });

  test("a 0.26.0 entry naming a missing ~/.local/bin/burrow is rewritten to the existing launcher at the next start", () => {
    const m = machine("stale", { binHome: join(work, "stale-usr-local-bin"), dataHome: join(work, "stale-usr-local-share") });
    const dead = join(m.home, ".local", "bin", "burrow");
    expect(existsSync(dead)).toBe(false);
    const index = join(defaultCheckout({ HOME: m.home, XDG_CONFIG_HOME: join(m.home, ".config") }), "src", "index.ts");
    // Exactly what 0.26.0 wrote: the right shape, the right connection, a dead command.
    const seeded = {
      projects: {
        [m.dir]: {
          mcpServers: {
            [CHANNEL_SERVER]: {
              type: "stdio",
              command: dead,
              args: ["channel-run", "--", "bun", index],
              env: { BURROW_URL: channelWsUrl(SUITE_URL), BURROW_RUNTIME_ID: RUNTIME_ID, BURROW_TOKEN: TOKEN },
            },
            [TOOLS_SERVER]: { type: "http", url: toolsHttpUrl(SUITE_URL), headers: { Authorization: `Bearer ${TOKEN}` } },
          },
        },
      },
    };
    writeFileSync(join(m.home, ".claude.json"), JSON.stringify(seeded, null, 2), { mode: 0o600 });
    const run = startClaude(m);
    const entry = localServers(m)[CHANNEL_SERVER];
    expect(entry?.command, why(m, run)).toBe(m.launcher);
    expect(existsSync(entry?.command ?? "")).toBe(true);
    // Registration's own path: an add that finds the name taken, a remove, the add.
    expect(channelAdds(m)).toBeGreaterThanOrEqual(1);
    // Only the channel was stale; the tools entry was current and is not rewritten.
    expect(readFileSync(m.stubLog, "utf8")).not.toContain(`claude\tmcp\tadd\t${TOOLS_SERVER}\t`);
  });

  test("default layout (curl / Mac path): the entry names ~/.local/bin/burrow, which exists, and a second start leaves it alone", () => {
    const m = machine("default", {});
    expect(m.launcher).toBe(join(m.home, ".local", "bin", "burrow"));
    const first = startClaude(m);
    const entry = localServers(m)[CHANNEL_SERVER];
    expect(entry?.command, why(m, first)).toBe(m.launcher);
    expect(existsSync(entry?.command ?? "")).toBe(true);
    expect(channelAdds(m)).toBe(1);
    startClaude(m);
    expect(localServers(m)[CHANNEL_SERVER]?.command).toBe(m.launcher);
    expect(channelAdds(m)).toBe(1);
  });
});
