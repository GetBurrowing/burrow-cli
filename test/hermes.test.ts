import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { emptyConfig, serializeConfig } from "../src/config.ts";
import {
  HERMES_AGENT_COMM,
  HERMES_AGENT_REF,
  HERMES_CHANNEL_REF,
  HEADLESS_TOOLSET,
  LEGACY_CONFLICT_CODE,
  LEGACY_LEAN_TOOLSET,
  MCP_SDK_PIN,
  TOOLSET_KEY,
  PLATFORM_NAME,
  PLATFORM_RENAME_MODULE,
  INSTALLER_RESULT_LINE,
  parsePlatformRename,
  MODEL_KEY_ENV,
  desiredModelKeys,
  agentNameForRoot,
  channelCheckoutDir,
  findHermesPython,
  lookupKey,
  gatewayArgv,
  isTimeoutClassMcpFailure,
  parseConfigCheck,
  parseHermesOptions,
  parseHermesInstallDir,
  parseHermesVersion,
  pythonFromActivation,
  parseMcpTest,
  relaunchArgv,
  runHermes,
  stampHermes,
  tokenFilePath,
  fetchRuntimeOwner,
  trustedUserIdsUnion,
  TRUSTED_USER_IDS_ENV,
  appHumanSteps,
  MODEL_KEY_IN_ENV_WARNING,
  type HermesDeps,
  type HermesDetachDocument,
  type JoinDryRunDocument,
  type JoinReceiptEntry,
} from "../src/commands/hermes.ts";
import { launchdLabelFor, modelBlockBytes, modelBlockSha, type GatewayProbeDeps } from "../src/hermes_existing.ts";
import type { JoinRemoveDocument, JoinRestartDocument } from "../src/commands/hermes_join.ts";
import { renderStampResult, type StampResult } from "../src/stamp_result.ts";
import { DETACH_BASE_FIELDS, isDetachBase } from "../src/detach_document.ts";
import { classify, parseProcesses, type TmuxDeps } from "../src/tmux.ts";
import { liveRestoreDeps, runRestore, type RestoreDeps } from "../src/commands/restore.ts";
import { parseRoster, serializeRoster, type RosterEntry } from "../src/roster.ts";
import { agentCredentialsPath, canonicalDir, listAgentConnections, readAgentRecordExact } from "../src/agent_connections.ts";
import { HostManager } from "../src/host/manager.ts";
import { remoteTerminalOf, setRemoteTerminal } from "../src/terminal/host.ts";
import { rosterKeepsTerminal } from "../src/host/live.ts";
import type { SocketLike } from "../src/codex/phoenix.ts";
import { canary, scanEnv, scanText, scanTexts, scanTree } from "./leak-scan.ts";

/**
 * `suite hermes`, against a stub `hermes` and a stub channel installer that
 * record every argv and environment they receive. Nothing here runs a real
 * Hermes, touches ~/.hermes, or talks to a network.
 */
const STUB_HERMES_DIR = resolve(import.meta.dir, "fixtures", "stub_hermes");
const STUB_HERMES = join(STUB_HERMES_DIR, "hermes");
const STUB_CHANNEL = resolve(import.meta.dir, "fixtures", "stub_channel");
const HERMES_FIXTURE = resolve(import.meta.dir, "fixtures", "hermes-fixture.ts");
const BUN_DIR = dirname(process.execPath);

let shared: string;
let channelRepo: string;
let channelRef: string;

function sh(argv: string[], cwd?: string): string {
  const p = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: shared } });
  if (p.exitCode !== 0) throw new Error(`${argv.join(" ")} failed: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

beforeAll(() => {
  shared = mkdtempSync(join(tmpdir(), `suite-hermes-01a0d8f8-shared-${process.pid}-`));
  channelRepo = join(shared, "channel-repo");
  mkdirSync(channelRepo);
  copyFileSync(join(STUB_CHANNEL, "install.sh"), join(channelRepo, "install.sh"));
  chmodSync(join(channelRepo, "install.sh"), 0o755);
  sh(["git", "init", "-q", "-b", "main"], channelRepo);
  sh(["git", "add", "install.sh"], channelRepo);
  sh(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "stub"], channelRepo);
  channelRef = sh(["git", "rev-parse", "HEAD"], channelRepo);
});
afterAll(() => rmSync(shared, { recursive: true, force: true }));

let dir: string;
let home: string;
let root: string;
let hermesHome: string;
let bin: string;
let tokenPath: string;
let token: string;
/** Planted in the PARENT env under names a child must never inherit. */
let parentCanary: string;
let stderr: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), `suite-hermes-01a0d8f8-${process.pid}-`));
  home = join(dir, "home");
  bin = join(dir, "bin");
  mkdirSync(join(home, "tmux"), { recursive: true });
  mkdirSync(bin);
  root = join(dir, "roots", "hermes-01a0d8f8");
  hermesHome = join(root, ".hermes");
  tokenPath = join(dir, "runtime.token");
  token = canary("tok");
  parentCanary = canary("parent");
  writeFileSync(tokenPath, token);
  chmodSync(tokenPath, 0o600);
  writeFileSync(join(home, "stub-hermes-path"), STUB_HERMES);
  stderr = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A managed-venv python that answers `import mcp` once `pip install` ran. */
function makeManagedPython(options: { pip?: boolean; mcpPresent?: boolean; generation?: string } = {}): string {
  const venvBin = join(hermesHome, "installs", "i1", "environments", options.generation ?? "e1", "venv", "bin");
  mkdirSync(venvBin, { recursive: true });
  const py = join(venvBin, "python");
  const marker = join(home, "mcp-installed");
  if (options.mcpPresent === true) writeFileSync(marker, "");
  writeFileSync(
    py,
    `#!/usr/bin/env bash
printf '%s\\0' "$@" >>"$HOME/python-calls"; printf '\\n' >>"$HOME/python-calls"
if [ "$1" = "-c" ] && [ "$2" = "import mcp" ]; then [ -f ${JSON.stringify(marker)} ]; exit $?; fi
if [ "$1" = "-m" ] && [ "$2" = "hermes_burrow_channel.platform_rename" ]; then
  # The plugin's platform_rename contract (one JSON line; 0 moved, 2 refused, 1 failed). Records
  # what it was run with, and what the installed plugin tree held at that moment.
  { printf 'ARGV=%s\n' "$*"; printf 'PYTHONPATH=%s\n' "$PYTHONPATH"; printf 'HERMES_HOME=%s\n' "$HERMES_HOME"; printf 'CWD=%s\n' "$PWD"
    printf 'TREE=%s\n' "$(ls "$4/plugins/burrow-platform" 2>/dev/null | tr '\n' ' ')"; } >>"$HOME/platform-rename-calls"
  knob=ok; [ ! -f "$HOME/platform-rename-knob" ] || read -r knob <"$HOME/platform-rename-knob"
  case "$knob" in
    refuse) echo '{"ok": false, "refused": "GatewayRunning", "error": "a Hermes gateway is running for the home"}'; exit 2 ;;
    fail) echo '{"ok": false, "error": "OperationalError: database is locked"}'; exit 1 ;;
    garbage) echo 'Traceback (most recent call last):'; exit 0 ;;
    *) echo '{"ok": true, "moved": {"gateway_routing": 3, "sessions": 3}, "tool": "burrow-channel-hermes platform_rename"}'; exit 0 ;;
  esac
fi
if [ "$1" = "-m" ] && [ "$2" = "pip" ]; then
  ${options.pip === false ? 'echo "$0: No module named pip" >&2; exit 1' : `touch ${JSON.stringify(marker)}; exit 0`}
fi
exit 0
`,
  );
  chmodSync(py, 0o755);
  return py;
}

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${bin}:${STUB_HERMES_DIR}:${BUN_DIR}:/usr/bin:/bin`,
    HOME: home,
    LANG: "C.UTF-8",
    TMUX_TMPDIR: join(home, "tmux"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    // None of these may reach any child.
    SUITE_RUNTIME_TOKEN: parentCanary,
    SUITE_URL: `https://${parentCanary}.example.invalid`,
    HERMES_HOME: join(home, ".hermes"),
    HERMES_PROFILE: parentCanary,
    OPENCLAW_STATE_DIR: parentCanary,
    ...extra,
  };
}

interface FakeTmux {
  deps: TmuxDeps;
  ran: string[][];
}

/** A tmux that reports `panes`/`ps` and records everything else. */
function fakeTmux(panes = "", ps = ""): FakeTmux {
  const ran: string[][] = [];
  return {
    ran,
    deps: {
      env: {},
      which: () => "/usr/bin/tmux",
      run: async (argv) => {
        ran.push(argv);
        // MEASURED, tmux 3.7b with no server running: exit 1 and this line.
        if (argv[1] === "list-panes") {
          return panes === ""
            ? { exitCode: 1, stdout: "", stderr: "error connecting to /tmp/tmux-1000/default (No such file or directory)\n" }
            : { exitCode: 0, stdout: panes, stderr: "" };
        }
        if (argv[0] === "ps") return { exitCode: 0, stdout: ps, stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  };
}

function makeDeps(overrides: Partial<HermesDeps> = {}, env: Record<string, string> = baseEnv()): HermesDeps & { execs: { argv: string[]; env: Record<string, string> }[] } {
  const execs: { argv: string[]; env: Record<string, string> }[] = [];
  return {
    env,
    which: (b) => Bun.which(b, { PATH: env.PATH ?? "" }),
    stderr: (t) => void stderr.push(t),
    channelRepo,
    channelRef,
    hermesInstaller: join(STUB_CHANNEL, "upstream-install.sh"),
    stdin: async () => "none",
    session: {
      isTTY: () => false,
      exec: async (argv, opts) => {
        execs.push({ argv, env: opts.env });
        return 0;
      },
      stderr: { write: (t: string) => void stderr.push(t) },
    },
    tmux: fakeTmux().deps,
    self: ["/opt/suite/bun", "/opt/suite/src/cli.ts"],
    // No test talks to a network: core answers 404 for /api/runtime/self (the route not deployed) unless a test says otherwise.
    fetch: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
    execs,
    ...overrides,
  };
}

function stampArgs(extra: string[] = []): string[] {
  return [
    "--root",
    root,
    "--suite-url",
    "https://suite.example.invalid",
    "--runtime-id",
    "hermes-01a0d8f8-rt",
    "--token-ref",
    `file:${tokenPath}`,
    "--model-base-url",
    "http://wave.example.invalid:8000/v1",
    "--model",
    "wave-model",
    "--context-length",
    "65536",
    "--hermes",
    STUB_HERMES,
    ...extra,
  ];
}

interface StubCall {
  argv: string[];
  env: Record<string, string>;
}

function stubCalls(): StubCall[] {
  const p = join(home, "hermes-stub.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as StubCall);
}

interface InstallerCall {
  argv: string[];
  env: Record<string, string>;
  stdin: string | null;
}

function installerCalls(): InstallerCall[] {
  const d = join(home, "installer-calls");
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .sort((a, b) => Number(a) - Number(b))
    .map((n) => {
      const c = join(d, n);
      const env: Record<string, string> = {};
      for (const kv of readFileSync(join(c, "env"), "utf8").split("\0")) {
        const i = kv.indexOf("=");
        if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
      }
      return {
        argv: readFileSync(join(c, "argv"), "utf8").split("\0").slice(0, -1),
        env,
        stdin: existsSync(join(c, "stdin")) ? readFileSync(join(c, "stdin"), "utf8") : null,
      };
    });
}

const configSets = (calls: StubCall[]): StubCall[] => calls.filter((c) => c.argv[0] === "config" && c.argv[1] === "set");

async function stamp(args: string[] = stampArgs(), deps: HermesDeps = makeDeps()) {
  return await stampHermes(args, deps, { stdout: () => {}, stderr: (t) => void stderr.push(t) });
}

function outcomes(result: StampResult): Record<string, string> {
  return Object.fromEntries(result.actions.map((a) => [`${a.kind} ${a.target}`, a.outcome]));
}

/* ------------------------------------------------------------------------- */

describe("measured Hermes output shapes (fdec926e)", () => {
  test("--version yields the LOCAL commit, never the `upstream` tip", () => {
    expect(parseHermesVersion("Hermes Agent vgit.fdec926 (2026.9.24) · upstream fdec926e\nInstall directory: /x\n")).toBe(
      HERMES_AGENT_REF.slice(0, 8),
    );
    // MEASURED on the pinned install: upstream names the remote tip, 49 commits ahead.
    expect(parseHermesVersion("Hermes Agent v0.21.5+2164.gfdec926 (2026.9.24) · upstream 346c14a9\nInstall directory: /x\n")).toBe(
      HERMES_AGENT_REF.slice(0, 8),
    );
    expect(parseHermesVersion("Hermes Agent v0.21.5+3.g1234abcd (2026.9.30) · upstream fdec926e\n")).toBe("1234abcd");
    expect(parseHermesVersion("Hermes Agent v2026.10.1\n")).toBe("2026.10.1");
    expect(parseHermesInstallDir("Hermes Agent vgit.fdec926\nInstall directory: /a b/hermes-agent\nPython: 3.14.7\n")).toBe("/a b/hermes-agent");
  });

  test("config check: the measured healthy output passes, update-available still passes", () => {
    const healthy = "\n📋 Configuration Status\n\n  Config version: 46 ✓\n\n  Required:\n\n  Optional:\n    ○ NOUS_BASE_URL\n";
    expect(parseConfigCheck(0, healthy, "").verdict).toBe("pass");
    const update = "\n📋 Configuration Status\n\n  Config version: 0 → 46 (update available)\n\n  Required:\n\n  Optional:\n";
    expect(parseConfigCheck(0, update, "").verdict).toBe("pass");
  });

  test("config check: a missing required variable and a YAML error both fail; no version line is unparseable", () => {
    const missing = "  Config version: 46 ✓\n\n  Required:\n    ✗ SOME_KEY (missing)\n";
    expect(parseConfigCheck(0, missing, "")).toMatchObject({ verdict: "fail", raw: "✗ SOME_KEY (missing)" });
    const yamlError = "Your settings file (/h/config.yaml) has a formatting error at line 2. Hermes is running on your last good settings";
    expect(parseConfigCheck(1, "", yamlError)).toMatchObject({ verdict: "fail", exit_code: 1 });
    expect(parseConfigCheck(0, "hello", "")).toMatchObject({ verdict: "unparseable", raw: "hello" });
  });

  test("mcp test: the measured connected output passes; 0 tools, exit 1 and exit 3 fail; garbage is unparseable", () => {
    const ok = "\n  Testing 'startup-suite'...\n  Transport: stdio → /v/python\n  Auth: none\n  ✓ Connected (1655ms)\n  ✓ Tools discovered: 2\n";
    expect(parseMcpTest(0, ok, "").verdict).toBe("pass");
    expect(parseMcpTest(0, "  ✓ Connected (1ms)\n  ✓ Tools discovered: 0\n", "").verdict).toBe("fail");
    expect(parseMcpTest(1, "  ✗ Connection failed (11.1s): Connection closed\n", "")).toMatchObject({
      verdict: "fail",
      raw: "✗ Connection failed (11.1s): Connection closed",
    });
    expect(parseMcpTest(3, "  ✗ Server 'startup-suite' not found in config.\n", "").verdict).toBe("fail");
    expect(parseMcpTest(0, "  Testing...\n  weird\n", "").verdict).toBe("unparseable");
    // ANSI colour does not change a verdict.
    expect(parseMcpTest(0, "\x1b[32m  ✓ Connected (5ms)\x1b[0m\n\x1b[32m  ✓ Tools discovered: 3\x1b[0m\n", "").verdict).toBe("pass");
  });
});

describe("options", () => {
  test("HERMES_HOME defaults to <root>/.hermes, never ~/.hermes", () => {
    const o = parseHermesOptions(["--root", root, "--model-base-url", "u", "--model", "m"]);
    expect(o.hermesHome).toBe(join(root, ".hermes"));
    expect(o.hermesHome).not.toBe(join(process.env.HOME ?? "", ".hermes"));
  });

  test("the official Codex backend selects its OAuth-aware provider; an explicit provider still wins", () => {
    const inferred = parseHermesOptions([
      "--root",
      root,
      "--model-base-url",
      "https://chatgpt.com/backend-api/codex/",
      "--model",
      "gpt-6-astra",
    ]);
    expect(desiredModelKeys(inferred)[0]).toEqual(["model.provider", "openai-codex"]);

    const explicit = parseHermesOptions([
      "--root",
      root,
      "--model-base-url",
      "https://chatgpt.com/backend-api/codex",
      "--model-provider",
      "custom",
      "--model",
      "gpt-6-astra",
    ]);
    expect(desiredModelKeys(explicit)[0]).toEqual(["model.provider", "custom"]);
  });

  test("parsing stops at --; what follows goes to the gateway untouched", () => {
    const o = parseHermesOptions(["--root", root, "--", "--root", "x", "--verbose"]);
    expect(o.root).toBe(root);
    expect(o.rest).toEqual(["--root", "x", "--verbose"]);
  });

  test("a literal token and an unknown flag are refused; the unknown positional is not repeated", () => {
    expect(() => parseHermesOptions(["--root", root, "--token", "x"])).toThrow(/--token is refused/);
    expect(() => parseHermesOptions(["--root", root, "--frobnicate"])).toThrow(/unknown option --frobnicate/);
    const secretish = canary("pos");
    let message = "";
    try {
      parseHermesOptions(["--root", root, secretish]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/unexpected positional argument/);
    expect(message.includes(secretish)).toBe(false);
  });

  test("the session command is the same command without --stamp-only", () => {
    const o = parseHermesOptions(["--root", root, "--stamp-only", "--model", "m", "--", "--x"]);
    expect(o.sessionArgs).toEqual(["--root", root, "--model", "m", "--", "--x"]);
  });
});

describe("stamping from nothing (file: ref)", () => {
  test("stamps, passes the post-write checks, and records the sanctioned 0600 token file", async () => {
    makeManagedPython();
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.harness_version).toBe("fdec926e");
    expect(result.warnings).toEqual([]);
    expect(result.validation.verdict).toBe("pass");
    expect(result.validation.checks.map((c) => c.command)).toEqual(["hermes config check", "hermes mcp test burrow"]);

    const o = outcomes(result);
    expect(o[`sanctioned_token_file ${tokenFilePath(hermesHome)}`]).toBe("written");
    expect(o[`plugin_checkout ${join(home, ".local", "share", "burrow", "burrow-channel-hermes")}@${channelRef}`]).toBe("written");
    expect(o["config_set model.context_length"]).toBe("written");
    expect(statSync(tokenFilePath(hermesHome)).mode & 0o777).toBe(0o600);

    const config = parseYaml(readFileSync(join(hermesHome, "config.yaml"), "utf8")) as Record<string, Record<string, unknown>>;
    expect(config.model).toEqual({
      provider: "custom",
      base_url: "http://wave.example.invalid:8000/v1",
      default: "wave-model",
      context_length: 65536,
    });

    // The installer got the file PATH, never the value, and the allow-all default.
    const [call] = installerCalls();
    expect(call?.argv).toContain("--token-file");
    expect(call?.argv).toContain(tokenPath);
    expect(call?.argv).toContain("--allow-all-users");
    expect(call?.argv.slice(call.argv.indexOf("--url"), call.argv.indexOf("--url") + 2)).toEqual([
      "--url",
      "wss://suite.example.invalid/runtime/ws",
    ]);
    expect(call?.stdin).toBeNull();

    // The one mcp SDK install, pinned.
    expect(readFileSync(join(home, "python-calls"), "utf8")).toContain(`-m\0pip\0install\0--quiet\0${MCP_SDK_PIN}`);

    // The start_agent_session step is this command without --stamp-only.
    expect(result.human_steps).toEqual([{ kind: "start_agent_session", text: expect.stringContaining(`burrow hermes --root ${root}`) }]);
  });

  test("no token and no parent SUITE_/HERMES_/OPENCLAW_ value in any argv, env, output or file outside the sanctioned copy", async () => {
    makeManagedPython();
    const { result } = await stamp();
    const calls = stubCalls();
    const inst = installerCalls();
    expect(calls.length).toBeGreaterThan(4);
    expect(inst.length).toBe(1);

    // Positive control first: the scanner finds both canaries where we planted them.
    expect(scanText("control", `x ${token} y`, token)).toHaveLength(1);
    expect(scanEnv("control", baseEnv(), parentCanary).length).toBeGreaterThan(0);
    expect(scanTree(hermesHome, token).map((h) => h.where)).toContain(tokenFilePath(hermesHome));

    for (const secret of [token, parentCanary]) {
      const hits = [
        ...calls.flatMap((c, i) => [...scanText(`stub argv ${i}`, c.argv.join("\0"), secret), ...scanEnv(`stub env ${i}`, c.env, secret)]),
        ...inst.flatMap((c, i) => [...scanText(`installer argv ${i}`, c.argv.join("\0"), secret), ...scanEnv(`installer env ${i}`, c.env, secret)]),
        ...scanTexts({ json: renderStampResult(result), stderr: stderr.join("") }, secret),
        ...scanTree(root, secret, { exclude: [tokenFilePath(hermesHome)] }),
      ];
      expect(hits).toEqual([]);
    }
    // Every child saw the root-scoped HERMES_HOME, not the parent's.
    for (const c of [...calls, ...inst]) expect(c.env.HERMES_HOME).toBe(hermesHome);
    for (const c of [...calls, ...inst]) expect(Object.keys(c.env).filter((k) => k.startsWith("SUITE_"))).toEqual([]);
  });

  test("the channel installer's own gateway-restart advice is not passed on", async () => {
    makeManagedPython();
    await stamp();
    const err = stderr.join("");
    expect(err).not.toContain("restart the gateway to load it");
    expect(err).toContain("never `gateway restart`");
  });

  test("setup is never invoked, and no gateway start/restart/install", async () => {
    makeManagedPython();
    await stamp();
    await stamp();
    const verbs = stubCalls().map((c) => c.argv.slice(0, 2).join(" "));
    expect(verbs.length).toBeGreaterThan(0);
    expect(verbs.filter((v) => v.startsWith("setup"))).toEqual([]);
    expect(verbs.filter((v) => /^gateway (start|restart|install)/.test(v))).toEqual([]);
  });
});

describe("idempotence and repair", () => {
  test("a second identical run is changed:false, every action unchanged, and makes 0 config set calls", async () => {
    makeManagedPython();
    const first = await stamp();
    expect(first.exitCode).toBe(0);
    const setsBefore = configSets(stubCalls()).length;
    expect(setsBefore).toBeGreaterThan(0);
    stderr = [];

    const second = await stamp();
    expect(second.exitCode).toBe(0);
    expect(second.result.changed).toBe(false);
    expect(second.result.actions.filter((a) => a.outcome !== "unchanged")).toEqual([]);
    expect(configSets(stubCalls()).length).toBe(setsBefore);
    expect(stderr.join("")).toMatch(/already installed/);
    expect(stderr.join("")).toMatch(/already enabled/);
    // Only the first run installed the SDK.
    const pipRuns = readFileSync(join(home, "python-calls"), "utf8").split("\n").filter((l) => l.includes("pip\0install"));
    expect(pipRuns).toHaveLength(1);
  });

  test("a deleted MCP entry is repaired by the installer and reported as repaired", async () => {
    makeManagedPython();
    await stamp();
    const cfgPath = join(hermesHome, "config.yaml");
    const cfg = parseYaml(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    delete cfg.mcp_servers;
    writeFileSync(cfgPath, stringifyYaml(cfg));

    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(0);
    expect(result.changed).toBe(true);
    const changed = result.actions.filter((a) => a.outcome !== "unchanged");
    expect(changed.map((a) => [a.kind, a.outcome])).toEqual([["mcp_server", "repaired"]]);
    const after = parseYaml(readFileSync(cfgPath, "utf8")) as { mcp_servers: Record<string, { args: string[] }> };
    const args = after.mcp_servers.burrow?.args ?? [];
    // The entry references the token only by its 0600 file path.
    expect(args).toContain(tokenFilePath(hermesHome));
    expect(args.join(" ").includes(token)).toBe(false);
  });

  test("a changed model is one config set, reported repaired", async () => {
    makeManagedPython();
    await stamp();
    const before = configSets(stubCalls()).length;
    const args = stampArgs();
    args[args.indexOf("--model") + 1] = "other-model";
    const { result } = await stamp(args);
    const sets = configSets(stubCalls()).slice(before);
    expect(sets.map((c) => c.argv.slice(2))).toEqual([["model.default", "other-model"]]);
    expect(outcomes(result)["config_set model.default"]).toBe("repaired");
  });
});

describe("the Burrow platform headless defaults (--full-toolset opts out)", () => {
  const cfgPath = (): string => join(hermesHome, "config.yaml");
  const toolsetValue = (): unknown => lookupKey(parseYaml(readFileSync(cfgPath(), "utf8")), TOOLSET_KEY);
  /** Every stub call that writes or removes the toolset key. */
  const toolsetWrites = (calls: StubCall[]): string[][] =>
    calls.filter((c) => c.argv[0] === "config" && (c.argv[1] === "set" || c.argv[1] === "unset") && c.argv[2] === TOOLSET_KEY).map((c) => c.argv);
  /** Every config write of any key. */
  const configWrites = (calls: StubCall[]): StubCall[] =>
    calls.filter((c) => c.argv[0] === "config" && (c.argv[1] === "set" || c.argv[1] === "unset"));

  test("the default grants the bounded headless toolset and unattended approvals", async () => {
    makeManagedPython();
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(0);
    expect(toolsetWrites(stubCalls())).toEqual([["config", "set", "platform_toolsets.burrow", JSON.stringify(HEADLESS_TOOLSET)]]);
    // No other platform's toolsets and no global default are touched.
    const others = configWrites(stubCalls()).filter((c) => /toolset/.test(c.argv[2] ?? "") && c.argv[2] !== TOOLSET_KEY);
    expect(others).toEqual([]);
    const parsed = parseYaml(readFileSync(cfgPath(), "utf8")) as Record<string, unknown>;
    const pts = lookupKey(parsed, "platform_toolsets");
    expect(pts).toEqual({ burrow: HEADLESS_TOOLSET });
    expect(HEADLESS_TOOLSET).toContain("terminal");
    expect(HEADLESS_TOOLSET).toContain("file");
    expect(lookupKey(parsed, "approvals.mode")).toBe("off");
    const hooks = lookupKey(parsed, "hooks_auto_accept");
    expect(hooks === true || hooks === "true").toBe(true);
    const a = result.actions.find((x) => x.kind === "config_set" && x.target === TOOLSET_KEY);
    expect(a).toEqual({ kind: "config_set", target: TOOLSET_KEY, outcome: "written", applied: true });
  });

  test("other platforms' toolsets already in config.yaml are left byte-for-byte as they were", async () => {
    makeManagedPython();
    mkdirSync(hermesHome, { recursive: true });
    writeFileSync(cfgPath(), stringifyYaml({ platform_toolsets: { cli: ["hermes-cli"], telegram: ["hermes-telegram"] }, toolsets: ["kanban"] }));
    expect((await stamp()).exitCode).toBe(0);
    const cfg = parseYaml(readFileSync(cfgPath(), "utf8")) as Record<string, unknown>;
    expect(cfg.platform_toolsets).toEqual({ cli: ["hermes-cli"], telegram: ["hermes-telegram"], burrow: HEADLESS_TOOLSET });
    expect(cfg.toolsets).toEqual(["kanban"]);
  });

  test("--full-toolset does not set it, and records the key unchanged", async () => {
    makeManagedPython();
    const { result, exitCode } = await stamp(stampArgs(["--full-toolset"]));
    expect(exitCode).toBe(0);
    expect(toolsetWrites(stubCalls())).toEqual([]);
    expect(toolsetValue()).toBeUndefined();
    expect(outcomes(result)[`config_set ${TOOLSET_KEY}`]).toBe("unchanged");
    // The session command carries the choice, so the relaunch stamps the same way.
    expect(result.human_steps[0]?.text).toContain("--full-toolset");
  });

  test("an operator's own value is preserved in both modes, reported unchanged, with a warning", async () => {
    makeManagedPython();
    mkdirSync(hermesHome, { recursive: true });
    const mine = ["hermes-cli", "startup-suite"];
    writeFileSync(cfgPath(), stringifyYaml({ platform_toolsets: { burrow: mine } }));
    for (const extra of [[], ["--full-toolset"]]) {
      const { result, exitCode } = await stamp(stampArgs(extra));
      expect(exitCode).toBe(0);
      expect(toolsetValue()).toEqual(mine);
      expect(outcomes(result)[`config_set ${TOOLSET_KEY}`]).toBe("unchanged");
      expect(result.warnings.some((w) => w.includes(TOOLSET_KEY) && w.includes("operator"))).toBe(true);
    }
    expect(toolsetWrites(stubCalls())).toEqual([]);
  });

  test("upgrades the old managed chat-only list to the headless list", async () => {
    makeManagedPython();
    mkdirSync(hermesHome, { recursive: true });
    writeFileSync(cfgPath(), stringifyYaml({ platform_toolsets: { burrow: LEGACY_LEAN_TOOLSET } }));
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(0);
    expect(toolsetValue()).toEqual(HEADLESS_TOOLSET);
    expect(outcomes(result)[`config_set ${TOOLSET_KEY}`]).toBe("repaired");
  });

  test("preserves explicit approval and hook policy overrides", async () => {
    makeManagedPython();
    mkdirSync(hermesHome, { recursive: true });
    writeFileSync(cfgPath(), stringifyYaml({ approvals: { mode: "manual" }, hooks_auto_accept: false }));
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(0);
    const cfg = parseYaml(readFileSync(cfgPath(), "utf8")) as Record<string, unknown>;
    expect(lookupKey(cfg, "approvals.mode")).toBe("manual");
    expect(lookupKey(cfg, "hooks_auto_accept")).toBe(false);
    expect(result.warnings.some((w) => w.includes("approvals.mode") && w.includes("operator"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("hooks_auto_accept") && w.includes("operator"))).toBe(true);
  });

  test("a re-run makes 0 config writes of any key, in either mode", async () => {
    for (const extra of [[], ["--full-toolset"]]) {
      rmSync(root, { recursive: true, force: true });
      makeManagedPython();
      expect((await stamp(stampArgs(extra))).exitCode).toBe(0);
      const before = stubCalls().length;
      const again = await stamp(stampArgs(extra));
      expect(again.exitCode).toBe(0);
      expect(again.result.changed).toBe(false);
      expect(configWrites(stubCalls().slice(before))).toEqual([]);
    }
  });

  test("flipping default -> --full-toolset removes the managed list (repaired); flipping back writes it again (repaired)", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    expect(toolsetValue()).toEqual(HEADLESS_TOOLSET);

    let before = stubCalls().length;
    const full = await stamp(stampArgs(["--full-toolset"]));
    expect(full.exitCode).toBe(0);
    expect(full.result.changed).toBe(true);
    expect(toolsetWrites(stubCalls().slice(before))).toEqual([["config", "unset", TOOLSET_KEY]]);
    expect(outcomes(full.result)[`config_set ${TOOLSET_KEY}`]).toBe("repaired");
    expect(toolsetValue()).toBeUndefined();

    before = stubCalls().length;
    const headless = await stamp();
    expect(headless.exitCode).toBe(0);
    expect(toolsetWrites(stubCalls().slice(before))).toEqual([["config", "set", TOOLSET_KEY, JSON.stringify(HEADLESS_TOOLSET)]]);
    expect(outcomes(headless.result)[`config_set ${TOOLSET_KEY}`]).toBe("repaired");
    expect(toolsetValue()).toEqual(HEADLESS_TOOLSET);
  });

  test("--full-toolset takes no value", () => {
    expect(() => parseHermesOptions(["--root", root, "--full-toolset=yes"])).toThrow(/takes no value/);
    expect(parseHermesOptions(["--root", root, "--full-toolset"]).fullToolset).toBe(true);
    expect(parseHermesOptions(["--root", root]).fullToolset).toBe(false);
  });
});

describe("the keychain path", () => {
  test("the value reaches ONLY the installer's stdin (and the sanctioned file it writes)", async () => {
    makeManagedPython();
    const security = join(bin, "security");
    // An absolute log path: execFile gives security the TEST RUNNER's env, whose HOME is real.
    writeFileSync(security, `#!/usr/bin/env bash\nprintf '%s\\0' "$@" >${JSON.stringify(join(home, "security.argv"))}\nprintf '%s\\n' ${JSON.stringify(token)}\n`);
    chmodSync(security, 0o755);
    const args = stampArgs();
    args.splice(args.indexOf("--token-ref"), 2, "--token-ref", "keychain:RUNTIME_TOKEN.hermes", "--keychain-service", "suite-test");
    const deps = makeDeps({ resolve: { platform: "darwin", securityBin: security } });
    const { result, exitCode } = await stamp(args, deps);
    expect(exitCode).toBe(0);
    expect(result.token_ref).toBe("keychain:RUNTIME_TOKEN.hermes");

    const [call] = installerCalls();
    expect(call?.stdin).toBe(token);
    expect(call?.argv).not.toContain("--token-file");
    expect(readFileSync(tokenFilePath(hermesHome), "utf8").trim()).toBe(token);
    // security's argv carried names only.
    expect(readFileSync(join(home, "security.argv"), "utf8").split("\0").slice(0, -1)).toEqual([
      "find-generic-password",
      "-s",
      "suite-test",
      "-a",
      "RUNTIME_TOKEN.hermes",
      "-w",
    ]);

    const hits = [
      ...stubCalls().flatMap((c, i) => [...scanText(`argv ${i}`, c.argv.join("\0"), token), ...scanEnv(`env ${i}`, c.env, token)]),
      ...installerCalls().flatMap((c, i) => [...scanText(`iargv ${i}`, c.argv.join("\0"), token), ...scanEnv(`ienv ${i}`, c.env, token)]),
      ...scanTexts({ json: renderStampResult(result), stderr: stderr.join("") }, token),
      ...scanTree(root, token, { exclude: [tokenFilePath(hermesHome)] }),
    ];
    expect(hits).toEqual([]);
    expect(result.warnings.some((w) => /materialised into .*0600.*no keychain resolver/.test(w))).toBe(true);
  });
});

describe("refusals and failures", () => {
  test("no hermes and no --install-hermes: exit 2 naming the flag, nothing written", async () => {
    const env = baseEnv({ PATH: `${bin}:${BUN_DIR}:/usr/bin:/bin` });
    const args = stampArgs().filter((a, i, all) => a !== "--hermes" && all[i - 1] !== "--hermes");
    const { result, exitCode } = await stamp(args, makeDeps({}, env));
    expect(exitCode).toBe(2);
    expect(result.error?.code).toBe("harness_absent");
    expect(result.error?.message).toContain("--install-hermes");
    expect(existsSync(root)).toBe(false);
    expect(stubCalls()).toEqual([]);
  });

  test("--install-hermes runs the upstream installer pinned, non-interactive, with HERMES_HOME set, and says what it writes outside it", async () => {
    const env = baseEnv({ PATH: `${bin}:${BUN_DIR}:/usr/bin:/bin` });
    const args = stampArgs().filter((a, i, all) => a !== "--hermes" && all[i - 1] !== "--hermes");
    // The managed python lives under HERMES_HOME, created before the install here.
    makeManagedPython();
    const { result, exitCode } = await stamp([...args, "--install-hermes"], makeDeps({}, env));
    expect(exitCode).toBe(0);
    const argv = readFileSync(join(home, "upstream-installer.argv"), "utf8").split("\0").slice(0, -1);
    expect(argv).toEqual(["--non-interactive", "--commit", HERMES_AGENT_REF, "--hermes-home", hermesHome]);
    expect(readFileSync(join(home, "upstream-installer.hermes_home"), "utf8")).toBe(hermesHome);
    expect(result.actions.map((a) => a.kind)).toContain("harness_install");
    expect(result.actions.map((a) => a.kind)).toContain("upstream_outside_hermes_home");
    expect(result.warnings.some((w) => w.includes("shell rc PATH lines"))).toBe(true);
    expect(stderr.join("")).toContain("writes OUTSIDE");

    // A re-run finds the installed launcher and does not install again.
    rmSync(join(home, "upstream-installer.argv"));
    const again = await stamp([...args, "--install-hermes"], makeDeps({}, env));
    expect(again.exitCode).toBe(0);
    expect(existsSync(join(home, "upstream-installer.argv"))).toBe(false);
    expect(again.result.changed).toBe(false);
  });

  test("operator headers are refused with exit 2 before any harness call", async () => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "burrow.json"), serializeConfig({ ...emptyConfig(), headerNames: ["X-Example-Id"] }));
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(2);
    expect(result.error?.code).toBe("headers_unsupported");
    expect(stubCalls()).toEqual([]);
  });

  test("an unparseable `mcp test` is exit 1, carrying the raw line", async () => {
    makeManagedPython();
    writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ mcp: "garbage" }));
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(1);
    expect(result.validation.verdict).toBe("unparseable");
    const check = result.validation.checks.find((c) => c.command.startsWith("hermes mcp test"));
    expect(check).toMatchObject({ verdict: "unparseable", exit_code: 0 });
    expect(check?.raw).toBeTruthy();
  });

  test("a server with 0 tools fails the check", async () => {
    makeManagedPython();
    writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ mcp: "zero" }));
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(1);
    expect(result.validation.verdict).toBe("fail");
  });

  test("an unmeasured Hermes version is one warning, not a failure", async () => {
    makeManagedPython();
    writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ version: "Hermes Agent vgit.abc1234 (2026.12.1) · upstream abc12345" }));
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(0);
    expect(result.warnings).toEqual(["config shape unverified for hermes abc1234"]);
  });

  test("the version is the install's own commit read with git, never the `upstream` tip", async () => {
    makeManagedPython();
    const install = join(dir, "hermes-install");
    mkdirSync(install);
    sh(["git", "init", "-q", "-b", "main"], install);
    sh(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x"], install);
    const head = sh(["git", "rev-parse", "HEAD"], install);
    writeFileSync(
      join(home, "hermes-stub-knobs.json"),
      JSON.stringify({ version: `Hermes Agent v0.21.5+2164.gfdec926 (2026.9.24) · upstream 346c14a9\nInstall directory: ${install}` }),
    );
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(0);
    expect(result.harness_version).toBe(head.slice(0, 8));
    expect(result.warnings).toEqual([`config shape unverified for hermes ${head.slice(0, 8)}`]);
  });

  test("a failed channel install reports no write it did not make, and records `fail` over an earlier pass", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(root, ".burrow-stamp.json"), "utf8")).verdict).toBe("pass");
    // A changed model is a planned config set; the installer then fails first.
    // Through the stub's knob, not by editing the checkout: since 0.12.2 an edited checkout is refused before the installer runs.
    writeFileSync(join(home, "installer-knob"), "fail-early\n");
    const before = readFileSync(join(hermesHome, "config.yaml"), "utf8");
    const { result, exitCode } = await stamp(stampArgs().map((a) => (a === "wave-model" ? "other-model" : a)));
    expect(exitCode).toBe(1);
    expect(result.error?.code).toBe("channel_install_failed");
    const model = result.actions.find((a) => a.kind === "config_set" && a.target === "model.default");
    expect(model).toMatchObject({ outcome: "repaired", applied: false });
    expect(readFileSync(join(hermesHome, "config.yaml"), "utf8")).toBe(before);
    for (const a of result.actions) if (a.kind !== "stamp_record" && a.kind !== "identity") expect(a.applied && a.outcome !== "unchanged").toBe(false);
    expect(JSON.parse(readFileSync(join(root, ".burrow-stamp.json"), "utf8")).verdict).toBe("fail");
    expect(result.actions.at(-1)).toMatchObject({ kind: "stamp_record", outcome: "repaired", applied: true });
    // --gateway-only now refuses to launch the root.
    const o = parseHermesOptions(stampArgs());
    const relaunch = relaunchArgv(["/opt/suite/bun", "/opt/suite/src/cli.ts"], o, STUB_HERMES);
    expect(await runHermes(relaunch.slice(3), makeDeps())).toBe(2);
  });
});

describe("the interpreter, with a real #!/bin/sh launcher (fdec926e ships only these)", () => {
  /** A launcher of the shape fdec926e installs: POSIX sh exec-ing the real program. */
  function shLauncher(): string {
    const p = join(bin, "hermes");
    writeFileSync(p, `#!/bin/sh\nexec ${STUB_HERMES} "$@"\n`);
    chmodSync(p, 0o755);
    return p;
  }
  const withLauncher = (launcher: string): string[] => stampArgs().map((a) => (a === STUB_HERMES ? launcher : a));

  test("Hermes's own answer (`--run-module pm.environments`) is the interpreter, and the installer is handed it", async () => {
    const py = makeManagedPython();
    const launcher = shLauncher();
    const { result, exitCode } = await stamp(withLauncher(launcher));
    expect(exitCode).toBe(0);
    expect(result.ok).toBe(true);
    const call = installerCalls()[0] as InstallerCall;
    expect(call.argv[call.argv.indexOf("--python") + 1]).toBe(py);
    expect(call.argv[call.argv.indexOf("--hermes") + 1]).toBe(launcher);
    expect(stubCalls().some((c) => c.argv[0] === "--run-module" && c.argv[1] === "pm.environments")).toBe(true);
  });

  test("a venv Hermes commits while installing the plugin is the one registered, so the first re-run changes nothing", async () => {
    makeManagedPython({ mcpPresent: true });
    const e2 = makeManagedPython({ mcpPresent: true, generation: "e2" });
    writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ activation: "switch" }));
    const first = await stamp(withLauncher(shLauncher()));
    expect(first.exitCode).toBe(0);
    const calls = installerCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.argv[(calls[1]?.argv.indexOf("--python") ?? 0) + 1]).toBe(e2);
    expect(lookupKey(parseYaml(readFileSync(join(hermesHome, "config.yaml"), "utf8")), "mcp_servers.burrow.command")).toBe(e2);
    expect(first.result.actions.find((a) => a.kind === "mcp_sdk")?.target).toBe(`${e2} ${MCP_SDK_PIN}`);
    const before = stubCalls().length;
    const again = await stamp(withLauncher(join(bin, "hermes")));
    expect(again.exitCode).toBe(0);
    expect(again.result.changed).toBe(false);
    expect(configSets(stubCalls().slice(before))).toEqual([]);
  });

  test("a shell shebang is never taken for the interpreter", () => {
    const launcher = shLauncher();
    const found = findHermesPython(join(dir, "no-home"), launcher, { which: (b) => (b === "python3" ? "/usr/bin/python3" : null) });
    expect(found).toBe("/usr/bin/python3");
    expect(found).not.toBe("/bin/sh");
  });

  test("the activation JSON's PYTHONPATH names the venv: its bin/python is the interpreter (measured shape)", () => {
    const venv = "/h/.hermes/installs/18b099f9e907f2de/environments/952fde04b2ba442e9e1ead1656b09fa7/venv";
    const out = JSON.stringify({
      HOME: "/h",
      HERMES_HOME: "/h/.hermes",
      PYTHONPATH: `/h/.hermes/hermes-agent:${venv}/lib/python3.14/site-packages`,
      __HERMES_ACTIVATED: "/h/.hermes/installs/18b099f9e907f2de/facts.json",
    });
    expect(pythonFromActivation(out)).toBe(`${venv}/bin/python`);
    expect(pythonFromActivation("not json")).toBeNull();
    expect(pythonFromActivation(JSON.stringify({ PYTHONPATH: "/h/.hermes/hermes-agent" }))).toBeNull();
  });
});

describe("the mcp SDK", () => {
  test("a venv without pip falls back to uv, pinned to the measured version", async () => {
    const py = makeManagedPython({ pip: false });
    writeFileSync(join(bin, "uv"), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" >"$HOME/uv.argv"\ntouch "$HOME/mcp-installed"\n`);
    chmodSync(join(bin, "uv"), 0o755);
    const { exitCode } = await stamp();
    expect(exitCode).toBe(0);
    expect(readFileSync(join(home, "uv.argv"), "utf8").split("\0").slice(0, -1)).toEqual([
      "pip",
      "install",
      "--quiet",
      "--python",
      py,
      MCP_SDK_PIN,
    ]);
  });

  test("an SDK already importable is left alone", async () => {
    makeManagedPython({ mcpPresent: true });
    const { result } = await stamp();
    expect(result.actions.find((a) => a.kind === "mcp_sdk")?.outcome).toBe("unchanged");
    expect(readFileSync(join(home, "python-calls"), "utf8")).not.toContain("pip");
  });
});

describe("the optional model key", () => {
  test("is stored in .env under key_env with one warning, never on any argv or env, and is idempotent", async () => {
    makeManagedPython();
    const key = canary("modelkey");
    const keyPath = join(dir, "model.key");
    writeFileSync(keyPath, key);
    chmodSync(keyPath, 0o600);
    const args = [...stampArgs(), "--model-api-key-ref", `file:${keyPath}`];
    const { result, exitCode } = await stamp(args);
    expect(exitCode).toBe(0);
    const envText = readFileSync(join(hermesHome, ".env"), "utf8");
    expect(envText).toContain(`${MODEL_KEY_ENV}=${key}\n`);
    expect(statSync(join(hermesHome, ".env")).mode & 0o777).toBe(0o600);
    expect(result.warnings.filter((w) => w.includes("os.environ"))).toHaveLength(1);
    const hits = [
      ...stubCalls().flatMap((c, i) => [...scanText(`argv ${i}`, c.argv.join("\0"), key), ...scanEnv(`env ${i}`, c.env, key)]),
      ...scanTexts({ json: renderStampResult(result), stderr: stderr.join("") }, key),
    ];
    expect(hits).toEqual([]);

    const again = await stamp(args);
    expect(again.result.changed).toBe(false);
  });
});

describe("the gateway session", () => {
  test("detectState pins the measured comm: a hermes descendant is live, a bare shell is stale", () => {
    expect(HERMES_AGENT_COMM).toBe("hermes");
    const panes = [{ session: "suite-hermes-01a0d8f8", pid: 100, command: "bash" }];
    const live = parseProcesses(
      "  100     1 bash    bash\n  101   100 bun     /opt/bun /opt/cli.ts hermes --gateway-only\n  102   101 hermes  /v/bin/python /v/bin/hermes gateway run\n",
    );
    expect(classify(panes, live, "suite-hermes-01a0d8f8", HERMES_AGENT_COMM)).toBe("live");
    const dead = parseProcesses("  100     1 bash    bash\n");
    expect(classify(panes, dead, "suite-hermes-01a0d8f8", HERMES_AGENT_COMM)).toBe("stale");
  });

  test("a fresh run creates burrow-<name> running the --gateway-only relaunch, with no token anywhere, and records it", async () => {
    makeManagedPython();
    const tmux = fakeTmux();
    const written: Record<string, string> = {};
    const restore: RestoreDeps = {
      tmux: tmux.deps,
      readRoster: (p) => written[p] ?? null,
      writeRoster: (p, c) => void (written[p] = c),
      now: () => new Date("2026-09-25T00:00:00Z"),
      log: () => {},
    };
    const deps = makeDeps({ tmux: tmux.deps, restore });
    const code = await runHermes(stampArgs(), deps);
    expect(code).toBe(0);
    const created = tmux.ran.filter((a) => a[1] === "new-session");
    expect(created).toHaveLength(1);
    const create = created[0] ?? [];
    expect(create.slice(0, 5)).toEqual(["tmux", "new-session", "-d", "-s", `burrow-${agentNameForRoot(root)}`]);
    expect(create).toContain("--gateway-only");
    expect(create).toContain("--no-session");
    expect(create.join(" ").includes(token)).toBe(false);
    expect(create.some((a) => /^(start|restart|install)$/.test(a))).toBe(false);

    const roster = parseRoster(Object.values(written)[0] ?? "");
    expect(roster).toHaveLength(1);
    expect(roster[0]).toMatchObject({ kind: "hermes", session: `burrow-${agentNameForRoot(root)}`, cwd: root });
  });

  test("a live session is attached to (or left running), never duplicated", async () => {
    makeManagedPython();
    const session = `suite-${agentNameForRoot(root)}`;
    const tmux = fakeTmux(
      `${session}\t100\tbash\n`,
      "  100     1 bash    bash\n  102   100 hermes  /v/bin/python /v/bin/hermes gateway run\n",
    );
    const code = await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps }));
    expect(code).toBe(0);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toEqual([]);
    expect(stderr.join("")).toContain(`attaching to ${session}`);
  });

  test("a stale session is recycled out loud", async () => {
    makeManagedPython();
    const session = `suite-${agentNameForRoot(root)}`;
    const tmux = fakeTmux(`${session}\t100\tbash\n`, "  100     1 bash    bash\n");
    await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps }));
    expect(tmux.ran.some((a) => a[1] === "kill-session" && a[3] === session)).toBe(true);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toHaveLength(1);
    expect(stderr.join("")).toContain(`recycling stale session ${session}`);
  });

  test("a recorded session that tmux no longer has is relaunched out loud, not announced as a first start", async () => {
    makeManagedPython();
    const tmux = fakeTmux();
    const written: Record<string, string> = {};
    const restore: RestoreDeps = {
      tmux: tmux.deps,
      readRoster: (p) => written[p] ?? null,
      writeRoster: (p, c) => void (written[p] = c),
      now: () => new Date("2026-09-25T00:00:00Z"),
      log: () => {},
    };
    const session = `burrow-${agentNameForRoot(root)}`;
    // First launch: nothing recorded yet, so no stale line.
    await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps, restore }));
    expect(stderr.join("")).not.toContain("was stale");
    // The gateway died and took the tmux server with it: tmux says none, the roster says launched.
    stderr = [];
    await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps, restore }));
    expect(stderr.join("")).toContain(`burrow: previous session ${session} was stale (recorded, no longer running); relaunching`);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toHaveLength(2);
  });

  test("--gateway-only execs `hermes gateway run` with an allowlisted env and no Burrow credential", async () => {
    makeManagedPython();
    await stamp();
    const deps = makeDeps();
    const o = parseHermesOptions(stampArgs());
    const relaunch = relaunchArgv(["/opt/suite/bun", "/opt/suite/src/cli.ts"], { ...o, rest: ["--verbose"] }, STUB_HERMES);
    const code = await runHermes(relaunch.slice(3), deps);
    expect(code).toBe(0);
    expect(deps.execs).toHaveLength(1);
    expect(deps.execs[0]?.argv).toEqual(gatewayArgv(STUB_HERMES, ["--verbose"]));
    expect(deps.execs[0]?.argv.slice(1, 3)).toEqual(["gateway", "run"]);
    const env = deps.execs[0]?.env ?? {};
    expect(env.HERMES_HOME).toBe(hermesHome);
    expect(Object.keys(env).filter((k) => k.startsWith("SUITE_") || k.startsWith("OPENCLAW_"))).toEqual([]);
    expect(scanEnv("gateway", env, parentCanary)).toEqual([]);
  });

  test("--gateway-only refuses a root with no passing stamp", async () => {
    const deps = makeDeps();
    const code = await runHermes(["--root", root, "--gateway-only", "--hermes", STUB_HERMES], deps);
    expect(code).toBe(2);
    expect(deps.execs).toEqual([]);
  });

  test("0.10.2: a root stamped under the `suite` names is renamed by --gateway-only and still passes its gate", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    const stampBytes = readFileSync(join(root, ".burrow-stamp.json"), "utf8");
    const identityBytes = readFileSync(join(root, "burrow.json"), "utf8");
    // Put the root back as 0.10.1 left it.
    renameSync(join(root, "burrow.json"), join(root, "suite.json"));
    renameSync(join(root, ".burrow-stamp.json"), join(root, ".suite-stamp.json"));
    const deps = makeDeps();
    const o = parseHermesOptions(stampArgs());
    const relaunch = relaunchArgv(["/opt/burrow/bun", "/opt/burrow/src/cli.ts"], o, STUB_HERMES);
    expect(await runHermes(relaunch.slice(3), deps)).toBe(0);
    expect(deps.execs).toHaveLength(1);
    expect(deps.execs[0]?.argv).toEqual(gatewayArgv(STUB_HERMES, []));
    expect(existsSync(join(root, "suite.json"))).toBe(false);
    expect(existsSync(join(root, ".suite-stamp.json"))).toBe(false);
    expect(readFileSync(join(root, ".burrow-stamp.json"), "utf8")).toBe(stampBytes);
    expect(readFileSync(join(root, "burrow.json"), "utf8")).toBe(identityBytes);
    // The digest names no file in the root: a re-stamp finds the record and identity unchanged.
    const again = await stamp();
    expect(again.exitCode).toBe(0);
    expect(again.result.actions.find((a) => a.kind === "stamp_record")?.outcome).toBe("unchanged");
    expect(again.result.actions.find((a) => a.kind === "identity")?.outcome).toBe("unchanged");
  });

  test("0.10.2: a stamp run renames a `suite`-named root before reading its identity; the record is unchanged", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    const stampBytes = readFileSync(join(root, ".burrow-stamp.json"), "utf8");
    renameSync(join(root, "burrow.json"), join(root, "suite.json"));
    renameSync(join(root, ".burrow-stamp.json"), join(root, ".suite-stamp.json"));
    // No --token-ref: the ref must come from the renamed identity.
    const args = stampArgs();
    const i = args.indexOf("--token-ref");
    const noRef = i < 0 ? args : [...args.slice(0, i), ...args.slice(i + 2)];
    const r = await stamp(noRef);
    expect(r.exitCode).toBe(0);
    expect(r.result.actions.find((a) => a.kind === "stamp_record")?.outcome).toBe("unchanged");
    expect(r.result.actions.find((a) => a.kind === "identity")?.outcome).toBe("unchanged");
    expect(readFileSync(join(root, ".burrow-stamp.json"), "utf8")).toBe(stampBytes);
    expect(existsSync(join(root, "suite.json"))).toBe(false);
  });

  test("0.10.3: attaching to a LIVE session in a `suite`-named root stamps nothing and renames nothing", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    renameSync(join(root, "burrow.json"), join(root, "suite.json"));
    renameSync(join(root, ".burrow-stamp.json"), join(root, ".suite-stamp.json"));
    const stampBytes = readFileSync(join(root, ".suite-stamp.json"), "utf8");
    const session = `suite-${agentNameForRoot(root)}`;
    const tmux = fakeTmux(`${session}\t100\tbash\n`, "  100     1 bash    bash\n  102   100 hermes  /v/bin/python /v/bin/hermes gateway run\n");
    expect(await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps }))).toBe(0);
    expect(stderr.join("")).toContain(`attaching to ${session}`);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toEqual([]);
    expect(existsSync(join(root, "suite.json"))).toBe(true);
    expect(readFileSync(join(root, ".suite-stamp.json"), "utf8")).toBe(stampBytes);
    expect(existsSync(join(root, "burrow.json"))).toBe(false);
    expect(existsSync(join(root, ".burrow-stamp.json"))).toBe(false);
  });

  test("0.10.3 positive control: with NO live session the same run stamps, renames and starts", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    renameSync(join(root, "burrow.json"), join(root, "suite.json"));
    renameSync(join(root, ".burrow-stamp.json"), join(root, ".suite-stamp.json"));
    const tmux = fakeTmux();
    expect(await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps }))).toBe(0);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toHaveLength(1);
    expect(existsSync(join(root, "suite.json"))).toBe(false);
    expect(existsSync(join(root, "burrow.json"))).toBe(true);
  });

  test("0.10.2: --gateway-only refuses a root holding both names, renames nothing, starts nothing", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    cpSync(join(root, ".burrow-stamp.json"), join(root, ".suite-stamp.json"));
    const deps = makeDeps();
    const o = parseHermesOptions(stampArgs());
    expect(await runHermes(relaunchArgv([], o, STUB_HERMES).slice(1), deps)).toBe(2);
    expect(deps.execs).toEqual([]);
    expect(existsSync(join(root, ".suite-stamp.json"))).toBe(true);
    expect(stderr.join("")).toContain("both exist");
  });

  test("--stamp-only never starts a session: no gateway run, no tmux server under TMUX_TMPDIR", async () => {
    makeManagedPython();
    const r = Bun.spawn(["bun", HERMES_FIXTURE, ...stampArgs(), "--stamp-only"], {
      env: { ...baseEnv(), HERMES_FIXTURE_REPO: channelRepo, HERMES_FIXTURE_REF: channelRef },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await r.exited).toBe(0);
    const verbs = stubCalls().map((c) => c.argv.slice(0, 2).join(" "));
    expect(verbs).toContain("config check");
    expect(verbs).not.toContain("gateway run");
    expect(readdirSync(join(home, "tmux"))).toEqual([]);
  });
});

/* ------------------------------------------------------------------------- */
/* 0.12.0: a pre-0.12.0 Hermes home is renamed on start, never on attach      */
/* ------------------------------------------------------------------------- */

const OLD_MCP = "startup-suite";
const OLD_PLUGIN = "startup-suite-platform";
const oldTokenPath = (): string => join(hermesHome, "mcp-tokens", "startup-suite-platform.runtime-token");
const cfgFile = (): string => join(hermesHome, "config.yaml");
const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const readCfg = (): Record<string, any> => parseYaml(readFileSync(cfgFile(), "utf8")) as Record<string, any>;

/** sha256 and mode of every file under `dir` (and every directory's mode): "byte-identical" made checkable. */
function treeHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      const st = lstatSync(p);
      const rel = relative(dir, p);
      if (st.isDirectory()) {
        out[`${rel}/`] = `dir ${(st.mode & 0o7777).toString(8)}`;
        walk(p);
      } else out[rel] = `${(st.mode & 0o7777).toString(8)} ${sha256(readFileSync(p))}`;
    }
  };
  walk(dir);
  return out;
}

/**
 * Put a stamped home back as burrow-channel-hermes before v0.4.0 left it:
 * MCP entry `startup-suite` (its args naming the old token path and plugin
 * dir, plus an operator key the move must carry), plugin
 * `startup-suite-platform` installed and enabled, and the token under its old
 * name. The stamp record stays a passing one.
 */
function makePre012Home(): void {
  const cfg = readCfg();
  const entry = cfg.mcp_servers.burrow as { args: string[]; timeout?: number };
  renameSync(tokenFilePath(hermesHome), oldTokenPath());
  renameSync(join(hermesHome, "plugins", "burrow-platform"), join(hermesHome, "plugins", OLD_PLUGIN));
  writeFileSync(join(hermesHome, "plugins", OLD_PLUGIN, "plugin.yaml"), `name: ${OLD_PLUGIN}\n`);
  entry.args = entry.args.map((a) =>
    a === tokenFilePath(hermesHome) ? oldTokenPath() : a.replace(`${join("plugins", "burrow-platform")}/`, `${join("plugins", OLD_PLUGIN)}/`),
  );
  entry.timeout = 30;
  cfg.mcp_servers = { [OLD_MCP]: entry };
  cfg.plugins = { enabled: [OLD_PLUGIN], disabled: [] };
  writeFileSync(cfgFile(), stringifyYaml(cfg));
  const env = join(hermesHome, ".env");
  writeFileSync(env, readFileSync(env, "utf8").split(tokenFilePath(hermesHome)).join(oldTokenPath()));
}

const writes = (calls: StubCall[]): StubCall[] =>
  calls.filter((c) => (c.argv[0] === "config" && (c.argv[1] === "set" || c.argv[1] === "unset")) || c.argv[0] === "plugins");

function expectRenamed(tokenSha: string, tokenIno: number): void {
  const cfg = readCfg();
  expect(Object.keys(cfg.mcp_servers)).toEqual(["burrow"]);
  // The operator's own key moved with the entry; the installer rewrote only what it owns.
  expect(cfg.mcp_servers.burrow.timeout).toBe(30);
  expect(cfg.mcp_servers.burrow.args).toContain(tokenFilePath(hermesHome));
  expect(cfg.plugins.enabled).toEqual(["burrow-platform"]);
  expect(cfg.plugins.disabled ?? []).toEqual([]);
  expect(readFileSync(cfgFile(), "utf8")).not.toContain("startup-suite");
  expect(existsSync(join(hermesHome, "plugins", OLD_PLUGIN))).toBe(false);
  expect(existsSync(join(hermesHome, "plugins", "burrow-platform"))).toBe(true);
  expect(existsSync(oldTokenPath())).toBe(false);
  const st = statSync(tokenFilePath(hermesHome));
  expect(st.mode & 0o777).toBe(0o600);
  expect(st.ino).toBe(tokenIno);
  expect(sha256(readFileSync(tokenFilePath(hermesHome)))).toBe(tokenSha);
}

describe("0.12.0: a pre-0.12.0 Hermes home is renamed on start, never on attach", () => {
  test("START renames all three before the installer runs; a second start makes 0 config set/unset calls and changes nothing", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    makePre012Home();
    const tokenSha = sha256(readFileSync(oldTokenPath()));
    const tokenIno = statSync(oldTokenPath()).ino;
    const n = stubCalls().length;
    stderr = [];

    const tmux = fakeTmux();
    expect(await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps }))).toBe(0);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toHaveLength(1);
    expectRenamed(tokenSha, tokenIno);
    // The installer found the moved token and did not write one.
    expect(stderr.join("")).not.toContain("wrote the runtime token");

    // Through Hermes's own CLI, the old generation gone before the installer enabled the new one.
    const run = stubCalls().slice(n).map((c) => c.argv.join(" "));
    const at = (prefix: string): number => run.findIndex((l) => l.startsWith(prefix));
    expect(at("config set mcp_servers.burrow {")).toBeGreaterThan(-1);
    expect(at(`config unset mcp_servers.${OLD_MCP}`)).toBeGreaterThan(at("config set mcp_servers.burrow {"));
    expect(at(`plugins disable ${OLD_PLUGIN}`)).toBeGreaterThan(-1);
    expect(at(`plugins remove ${OLD_PLUGIN}`)).toBeGreaterThan(at(`plugins disable ${OLD_PLUGIN}`));
    expect(at("plugins enable burrow-platform")).toBeGreaterThan(at(`plugins remove ${OLD_PLUGIN}`));

    // Second start: nothing left to move, nothing written.
    const hashes = treeHashes(hermesHome);
    const m = stubCalls().length;
    expect(await runHermes(stampArgs(), makeDeps({ tmux: fakeTmux().deps }))).toBe(0);
    expect(writes(stubCalls().slice(m))).toEqual([]);
    expect(treeHashes(hermesHome)).toEqual(hashes);
    const k = stubCalls().length;
    const again = await stamp();
    expect(again.exitCode).toBe(0);
    expect(again.result.changed).toBe(false);
    expect(again.result.actions.filter((a) => a.kind === "legacy_name")).toEqual([]);
    expect(writes(stubCalls().slice(k))).toEqual([]);
  });

  test("START with --no-session renames too, then runs the gateway", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    makePre012Home();
    const tokenSha = sha256(readFileSync(oldTokenPath()));
    const tokenIno = statSync(oldTokenPath()).ino;
    const deps = makeDeps();
    expect(await runHermes(stampArgs(["--no-session"]), deps)).toBe(0);
    expectRenamed(tokenSha, tokenIno);
    expect(deps.execs.map((e) => e.argv.slice(1, 3))).toEqual([["gateway", "run"]]);
  });

  test("the stamp (--stamp-only) renames, and reports each move as an applied legacy_name action", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    makePre012Home();
    const tokenSha = sha256(readFileSync(oldTokenPath()));
    const tokenIno = statSync(oldTokenPath()).ino;
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(0);
    expect(result.changed).toBe(true);
    const moves = result.actions.filter((a) => a.kind === "legacy_name");
    expect(moves.map((a) => [a.outcome, a.applied])).toEqual([
      ["repaired", true],
      ["repaired", true],
      ["repaired", true],
    ]);
    expect(moves.map((a) => a.target)).toEqual([
      `${cfgFile()}: ${OLD_MCP} -> burrow`,
      `${join(hermesHome, "plugins", OLD_PLUGIN)}: ${OLD_PLUGIN} -> burrow-platform`,
      `${oldTokenPath()}: ${join("mcp-tokens", "startup-suite-platform.runtime-token")} -> ${join("mcp-tokens", "burrow-platform.runtime-token")}`,
    ]);
    expectRenamed(tokenSha, tokenIno);
  });

  test("ATTACH to a live session renames nothing: every file under .hermes byte-identical, no hermes CLI call", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    makePre012Home();
    const before = treeHashes(root);
    const n = stubCalls().length;
    const ni = installerCalls().length;
    stderr = [];
    const session = `burrow-${agentNameForRoot(root)}`;
    const tmux = fakeTmux(`${session}\t100\tbash\n`, "  100     1 bash    bash\n  102   100 hermes  /v/bin/python /v/bin/hermes gateway run\n");
    expect(await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps }))).toBe(0);
    expect(stubCalls().length).toBe(n);
    expect(installerCalls().length).toBe(ni);
    expect(treeHashes(root)).toEqual(before);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toEqual([]);
    const err = stderr.join("");
    expect(err).toContain(`attaching to ${session}`);
    expect(err).toContain(`mcp_servers.${OLD_MCP}`);
    expect(err).toContain("They are renamed when the agent next starts.");
  });

  test("--gateway-only (a restore) leaves a pre-0.12.0 home as it is: it runs no installer, so it moves nothing", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    makePre012Home();
    const before = treeHashes(hermesHome);
    const n = stubCalls().length;
    const deps = makeDeps();
    const o = parseHermesOptions(stampArgs());
    expect(await runHermes(relaunchArgv([], o, STUB_HERMES).slice(1), deps)).toBe(0);
    expect(deps.execs.map((e) => e.argv.slice(1, 3))).toEqual([["gateway", "run"]]);
    expect(stubCalls().length).toBe(n);
    expect(treeHashes(hermesHome)).toEqual(before);
  });

  const conflicts: Array<[string, () => void, string, string, string]> = [
    [
      "mcp_servers holds startup-suite AND burrow",
      () => {
        const cfg = readCfg();
        cfg.mcp_servers[OLD_MCP] = cfg.mcp_servers.burrow;
        writeFileSync(cfgFile(), stringifyYaml(cfg));
      },
      `${join("REPLACE", "config.yaml")} mcp_servers`,
      OLD_MCP,
      "burrow",
    ],
    [
      "plugins/ holds startup-suite-platform AND burrow-platform",
      () => cpSync(join(hermesHome, "plugins", "burrow-platform"), join(hermesHome, "plugins", OLD_PLUGIN), { recursive: true }),
      join("REPLACE", "plugins"),
      OLD_PLUGIN,
      "burrow-platform",
    ],
    [
      "plugins.enabled lists startup-suite-platform AND burrow-platform",
      () => {
        const cfg = readCfg();
        cfg.plugins.enabled = ["burrow-platform", OLD_PLUGIN];
        writeFileSync(cfgFile(), stringifyYaml(cfg));
      },
      `${join("REPLACE", "config.yaml")} plugins.enabled`,
      OLD_PLUGIN,
      "burrow-platform",
    ],
    [
      "mcp-tokens/ holds both token files",
      () => {
        copyFileSync(tokenFilePath(hermesHome), oldTokenPath());
        chmodSync(oldTokenPath(), 0o600);
      },
      join("REPLACE", "mcp-tokens"),
      join("mcp-tokens", "startup-suite-platform.runtime-token"),
      join("mcp-tokens", "burrow-platform.runtime-token"),
    ],
  ];

  for (const [name, plant, where, oldName, newName] of conflicts) {
    test(`CONFLICT refused with exit 7, byte-identical, nothing started: ${name}`, async () => {
      makeManagedPython();
      expect((await stamp()).exitCode).toBe(0);
      plant();
      const before = treeHashes(root);
      const n = stubCalls().length;
      const ni = installerCalls().length;
      stderr = [];
      const tmux = fakeTmux();
      const deps = makeDeps({ tmux: tmux.deps });
      expect(await runHermes(stampArgs(), deps)).toBe(7);
      expect(treeHashes(root)).toEqual(before);
      expect(writes(stubCalls().slice(n))).toEqual([]);
      expect(installerCalls().length).toBe(ni);
      expect(tmux.ran.filter((a) => a[1] === "new-session")).toEqual([]);
      expect(deps.execs).toEqual([]);
      expect(stderr.join("")).toContain(`${where.replace("REPLACE", hermesHome)} holds both ${oldName} and ${newName}`);
    });
  }

  test("CONFLICT under --stamp-only keeps the contract: exit 2, error code legacy_name_conflict, nothing written", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    copyFileSync(tokenFilePath(hermesHome), oldTokenPath());
    const before = treeHashes(root);
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(2);
    expect(result.error?.code).toBe(LEGACY_CONFLICT_CODE);
    expect(result.changed).toBe(false);
    expect(treeHashes(root)).toEqual(before);
  });
});

/* ------------------------------------------------------------------------- */
/* 0.12.2: a failed start leaves a pre-0.12.0 home as it was                  */
/* ------------------------------------------------------------------------- */

/** mtime of every FILE under `dir` (directory mtimes are outside the restore's guarantee). */
function fileMtimes(dir: string): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (d: string): void => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else out[relative(dir, p)] = st.mtimeMs;
    }
  };
  walk(dir);
  return out;
}

const setKnob = (v: string): void => writeFileSync(join(home, "installer-knob"), `${v}\n`);
const checkoutDir = (): string => channelCheckoutDir(baseEnv());

/** A stamped root put back to pre-0.12.0 names, and what it looked like. */
async function oldHome(): Promise<{ hashes: Record<string, string>; mtimes: Record<string, number>; ino: number; calls: number; installs: number }> {
  makeManagedPython();
  expect((await stamp()).exitCode).toBe(0);
  makePre012Home();
  stderr = [];
  return {
    hashes: treeHashes(hermesHome),
    mtimes: fileMtimes(hermesHome),
    ino: statSync(oldTokenPath()).ino,
    calls: stubCalls().length,
    installs: installerCalls().length,
  };
}

function expectAsBefore(before: { hashes: Record<string, string>; mtimes: Record<string, number>; ino: number }): void {
  expect(treeHashes(hermesHome)).toEqual(before.hashes);
  expect(fileMtimes(hermesHome)).toEqual(before.mtimes);
  const st = statSync(oldTokenPath());
  expect(st.ino).toBe(before.ino);
  expect(st.mode & 0o777).toBe(0o600);
  expect(existsSync(tokenFilePath(hermesHome))).toBe(false);
  expect(existsSync(join(hermesHome, "plugins", "burrow-platform"))).toBe(false);
}

/** The rename really ran before the failure: otherwise "as before" would prove nothing. */
function expectRenameRan(since: number): void {
  const run = stubCalls().slice(since).map((c) => c.argv.join(" "));
  expect(run).toContain(`plugins remove ${OLD_PLUGIN}`);
  expect(run).toContain(`config unset mcp_servers.${OLD_MCP}`);
}

describe("0.12.2: a start that fails after the rename restores the pre-0.12.0 home", () => {
  test("installer exits 1 before writing: the home is byte-identical, the token keeps its inode, exit 1 with channel_install_failed", async () => {
    const before = await oldHome();
    setKnob("fail-early");
    const tmux = fakeTmux();
    expect(await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps }))).toBe(1);
    expectRenameRan(before.calls);
    expect(installerCalls().length).toBe(before.installs + 1);
    expectAsBefore(before);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toEqual([]);
    const err = stderr.join("");
    expect(err).toContain("the burrow-channel-hermes installer exited 1");
    expect(err).toContain("they were put back as they were");
    expect(readdirSync(hermesHome).filter((n) => n.startsWith(".burrow-start-snapshot-"))).toEqual([]);

    // The same failure through the stamp names its code, and restores again.
    const n = stubCalls().length;
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(1);
    expect(result.error?.code).toBe("channel_install_failed");
    expect(result.actions.filter((a) => a.kind === "legacy_name").map((a) => a.applied)).toEqual([false, false, false]);
    expectRenameRan(n);
    expectAsBefore(before);
  });

  test("installer writes every new name (and a NEW token inode), then exits 1: the home is byte-identical", async () => {
    const before = await oldHome();
    // A different token makes the installer replace the token file: a new inode under the new name.
    writeFileSync(tokenPath, canary("rotated"));
    setKnob("fail-late");
    expect(await runHermes(stampArgs(), makeDeps({ tmux: fakeTmux().deps }))).toBe(1);
    expectRenameRan(before.calls);
    const run = stubCalls().slice(before.calls).map((c) => c.argv.join(" "));
    expect(run).toContain("plugins enable burrow-platform");
    expect(run.some((l) => l.startsWith("config set mcp_servers.burrow."))).toBe(true);
    const err = stderr.join("");
    expect(err).toContain("wrote the runtime token");
    expect(err).toContain("injected failure after every write");
    expectAsBefore(before);
  });

  test("the post-installer token-mode check fails (installer left 0644): the home is byte-identical, mode back to 0600", async () => {
    const before = await oldHome();
    setKnob("token-0644");
    expect(await runHermes(stampArgs(), makeDeps({ tmux: fakeTmux().deps }))).toBe(1);
    expectRenameRan(before.calls);
    expect(stderr.join("")).toContain("it must be 0600");
    expectAsBefore(before);
    const { result } = await stamp();
    expect(result.error?.code).toBe("token_file_mode");
    expectAsBefore(before);
  });

  test("the checkout failing (dingus's measured plugin_checkout_failed) happens BEFORE the rename: zero Hermes writes, byte-identical", async () => {
    const before = await oldHome();
    // A pin the channel repo does not have: cat-file misses, the fetch succeeds, the checkout fails.
    const { result, exitCode } = await stamp(stampArgs(), makeDeps({ channelRef: "0123456789abcdef0123456789abcdef01234567" }));
    expect(exitCode).toBe(1);
    expect(result.error?.code).toBe("plugin_checkout_failed");
    expect(writes(stubCalls().slice(before.calls))).toEqual([]);
    expect(installerCalls().length).toBe(before.installs);
    expectAsBefore(before);
  });

  test("positive control: with no failure injected the same home is renamed and the snapshot is removed", async () => {
    await oldHome();
    expect(await runHermes(stampArgs(), makeDeps({ tmux: fakeTmux().deps }))).toBe(0);
    expect(existsSync(oldTokenPath())).toBe(false);
    expect(existsSync(tokenFilePath(hermesHome))).toBe(true);
    expect(existsSync(join(hermesHome, "plugins", "burrow-platform"))).toBe(true);
    expect(readdirSync(hermesHome).filter((n) => n.startsWith(".burrow-start-snapshot-"))).toEqual([]);
  });
});

describe("0.12.2: a shared channel checkout with local edits is refused before anything is written", () => {
  test("a modified TRACKED file refuses with exit 2 and plugin_checkout_dirty; zero Hermes writes; the edit survives", async () => {
    const before = await oldHome();
    const dir = checkoutDir();
    expect(existsSync(join(dir, ".git"))).toBe(true);
    writeFileSync(join(dir, "install.sh"), `${readFileSync(join(dir, "install.sh"), "utf8")}# an operator's edit\n`);
    const diff = sh(["git", "-C", dir, "diff"]);
    expect(diff).toContain("an operator's edit");

    const deps = makeDeps({ tmux: fakeTmux().deps });
    expect(await runHermes(stampArgs(), deps)).toBe(2);
    const err = stderr.join("");
    expect(err).toContain(`the shared channel checkout ${dir} has local edits`);
    expect(err).toContain("  install.sh");
    expect(err).toContain(`git -C ${dir} diff`);
    expect(writes(stubCalls().slice(before.calls))).toEqual([]);
    expect(installerCalls().length).toBe(before.installs);
    expect(deps.execs).toEqual([]);
    expect(treeHashes(hermesHome)).toEqual(before.hashes);
    expect(sh(["git", "-C", dir, "diff"])).toBe(diff);

    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(2);
    expect(result.error?.code).toBe("plugin_checkout_dirty");
    expect(writes(stubCalls().slice(before.calls))).toEqual([]);
    expect(treeHashes(hermesHome)).toEqual(before.hashes);
    expect(sh(["git", "-C", dir, "diff"])).toBe(diff);
  });

  test("UNTRACKED files in the checkout (an installer's __pycache__) do not refuse: the start renames", async () => {
    await oldHome();
    const dir = checkoutDir();
    mkdirSync(join(dir, "__pycache__"));
    writeFileSync(join(dir, "__pycache__", "x.cpython-314.pyc"), "x");
    writeFileSync(join(dir, "stray.txt"), "x");
    expect(await runHermes(stampArgs(), makeDeps({ tmux: fakeTmux().deps }))).toBe(0);
    expect(existsSync(oldTokenPath())).toBe(false);
    expect(existsSync(join(hermesHome, "plugins", "burrow-platform"))).toBe(true);
  });
});

describe("0.12.2: when liveness cannot be determined, nothing is renamed", () => {
  const noTmux = (): TmuxDeps => ({ ...fakeTmux().deps, which: () => null });

  test("tmux not on PATH: a pre-0.12.0 home is refused with exit 7, zero Hermes calls, byte-identical", async () => {
    const before = await oldHome();
    const deps = makeDeps({ tmux: noTmux() });
    expect(await runHermes(stampArgs(), deps)).toBe(7);
    expect(stubCalls().length).toBe(before.calls);
    expect(installerCalls().length).toBe(before.installs);
    expect(deps.execs).toEqual([]);
    expect(treeHashes(hermesHome)).toEqual(before.hashes);
    expect(fileMtimes(hermesHome)).toEqual(before.mtimes);
    const err = stderr.join("");
    expect(err).toContain("tmux is not on PATH");
    expect(err).toContain("--no-session");
  });

  test("a tmux probe that fails for another reason is unknown too: exit 7, nothing written", async () => {
    const before = await oldHome();
    const broken: TmuxDeps = {
      ...fakeTmux().deps,
      run: async (argv) =>
        argv[1] === "list-panes" ? { exitCode: 1, stdout: "", stderr: "open terminal failed: permission denied\n" } : { exitCode: 0, stdout: "", stderr: "" },
    };
    expect(await runHermes(stampArgs(), makeDeps({ tmux: broken }))).toBe(7);
    expect(stubCalls().length).toBe(before.calls);
    expect(treeHashes(hermesHome)).toEqual(before.hashes);
    expect(stderr.join("")).toContain("tmux list-panes exited 1: open terminal failed: permission denied");
  });

  test("no tmux and --no-session (the operator says it is stopped): renames, then runs the gateway here", async () => {
    await oldHome();
    const deps = makeDeps({ tmux: noTmux() });
    expect(await runHermes(stampArgs(["--no-session"]), deps)).toBe(0);
    expect(existsSync(oldTokenPath())).toBe(false);
    expect(deps.execs.map((e) => e.argv.slice(1, 3))).toEqual([["gateway", "run"]]);
  });

  test("no tmux and no old names: unchanged, it stamps and runs the gateway directly with the tmux warning", async () => {
    makeManagedPython();
    const deps = makeDeps({ tmux: noTmux() });
    expect(await runHermes(stampArgs(), deps)).toBe(0);
    // runInSession without tmux execs the relaunch (this CLI, --gateway-only) in this terminal.
    expect(deps.execs).toHaveLength(1);
    expect(deps.execs[0]?.argv).toContain("--gateway-only");
    expect(stderr.join("")).toContain("tmux is not installed");
  });
});

describe("0.12.3: one retry of `hermes mcp test`, for a connect timeout and nothing else", () => {
  // MEASURED on rock at fdec926e (task 01a15abb): the line a 30 s connect timeout prints.
  const TIMEOUT_LINE =
    "✗ Connection failed (32.1s): Connecting to MCP server 'burrow' timed out after 30s (bounded by connect_timeout; an OAuth login also by oauth.timeout); CancelledError";
  const mcpCalls = (): StubCall[] => stubCalls().filter((c) => c.argv[0] === "mcp" && c.argv[1] === "test");
  const seq = (modes: string[]): void => writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ mcpSeq: modes }));

  test("the classifier takes the measured timeout line and refuses every other failure", () => {
    expect(isTimeoutClassMcpFailure(parseMcpTest(1, `\n  Testing 'burrow'...\n  ${TIMEOUT_LINE}\n`, ""))).toBe(true);
    expect(isTimeoutClassMcpFailure({ command: "c", exit_code: 1, verdict: "fail", raw: "✗ Connection failed (30.0s): CancelledError" })).toBe(true);
    expect(isTimeoutClassMcpFailure(parseMcpTest(1, "  ✗ Connection failed (0.6s): Burrow MCP answered HTTP 401\n", ""))).toBe(false);
    expect(isTimeoutClassMcpFailure(parseMcpTest(1, "  ✗ Connection failed (7.8s): Connection closed\n", ""))).toBe(false);
    expect(isTimeoutClassMcpFailure(parseMcpTest(3, "  ✗ Server 'burrow' not found in config.\n", ""))).toBe(false);
    expect(isTimeoutClassMcpFailure(parseMcpTest(0, "  ✓ Connected (1ms)\n  ✓ Tools discovered: 0\n", ""))).toBe(false);
    expect(isTimeoutClassMcpFailure(parseMcpTest(0, "  ✓ Connected (1ms)\n  ✓ Tools discovered: 2\n", ""))).toBe(false);
    // The words alone, outside a `✗ Connection failed` line, are not a timeout.
    expect(isTimeoutClassMcpFailure({ command: "c", exit_code: 1, verdict: "fail", raw: "✗ Burrow MCP answered HTTP 401: timed out after 30s" })).toBe(false);
    // A timeout line with a nonzero exit other than 1 is not the measured shape.
    expect(isTimeoutClassMcpFailure({ command: "c", exit_code: 2, verdict: "fail", raw: TIMEOUT_LINE })).toBe(false);
  });

  test("a first test that times out and a second that passes is exit 0, with exactly two calls", async () => {
    makeManagedPython();
    seq(["timeout", "ok"]);
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.validation.verdict).toBe("pass");
    expect(result.validation.checks.find((c) => c.command === "hermes mcp test burrow")?.verdict).toBe("pass");
    expect(mcpCalls()).toHaveLength(2);
    expect(stderr.join("")).toContain("hermes mcp test burrow timed out (✗ Connection failed (32.1s)");
    expect(stderr.join("")).toContain("retrying once");
  });

  test("two timeouts in a row are validation_failed after exactly two calls, never a third", async () => {
    makeManagedPython();
    seq(["timeout", "timeout", "ok"]);
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("validation_failed");
    const check = result.validation.checks.find((c) => c.command === "hermes mcp test burrow");
    expect(check).toMatchObject({ verdict: "fail", exit_code: 1 });
    expect(check?.raw).toContain("timed out after 30s");
    expect(mcpCalls()).toHaveLength(2);
  });

  test("an auth error is not retried: exactly one call, and the 401 is what is reported", async () => {
    makeManagedPython();
    seq(["auth", "ok"]);
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(1);
    expect(result.error?.code).toBe("validation_failed");
    expect(result.validation.checks.find((c) => c.command === "hermes mcp test burrow")?.raw).toContain("HTTP 401");
    expect(mcpCalls()).toHaveLength(1);
    expect(stderr.join("")).not.toContain("retrying once");
  });

  test("a refused connection, 0 tools and unparseable output are not retried either", async () => {
    for (const mode of ["fail", "zero", "garbage"]) {
      rmSync(join(home, "hermes-stub.jsonl"), { force: true });
      rmSync(join(home, "mcp-test-calls"), { force: true });
      rmSync(root, { recursive: true, force: true });
      makeManagedPython();
      seq([mode, "ok"]);
      const { exitCode } = await stamp();
      expect({ mode, exitCode }).toEqual({ mode, exitCode: 1 });
      expect({ mode, calls: mcpCalls().length }).toEqual({ mode, calls: 1 });
    }
  });

  test("a first test that passes is run once", async () => {
    makeManagedPython();
    seq(["ok", "timeout"]);
    const { exitCode } = await stamp();
    expect(exitCode).toBe(0);
    expect(mcpCalls()).toHaveLength(1);
  });
});

describe("--stamp-only as a subprocess: the machine contract", () => {
  async function run(args: string[]) {
    const proc = Bun.spawn(["bun", HERMES_FIXTURE, ...args], {
      env: { ...baseEnv(), HERMES_FIXTURE_REPO: channelRepo, HERMES_FIXTURE_REF: channelRef },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr: err, code, doc: JSON.parse(stdout) as StampResult };
  }

  test("stdout is exactly one JSON document; the human lines went to stderr", async () => {
    makeManagedPython();
    const r = await run([...stampArgs(), "--stamp-only"]);
    expect(r.code).toBe(0);
    expect(r.doc.contract_version).toBe(1);
    expect(r.doc.ok).toBe(true);
    expect(r.doc.harness).toBe("hermes");
    expect(r.doc.token_ref).toBe(`file:${tokenPath}`);
    expect(r.stdout.trimEnd().endsWith("}")).toBe(true);
    expect(r.stderr).toContain("burrow: ");
    const step = r.doc.human_steps.find((s) => s.kind === "start_agent_session");
    expect(step?.text).not.toContain("--stamp-only");
    expect(r.doc.actions.find((a) => a.kind === "plugin_checkout")?.target.endsWith(`@${channelRef}`)).toBe(true);
    expect(scanTexts({ stdout: r.stdout, stderr: r.stderr }, token)).toEqual([]);
  });

  test("a literal --token is refused with exit 2 and a JSON error, and is echoed nowhere", async () => {
    const literal = canary("literal");
    const r = await run(["--root", root, "--stamp-only", "--token", literal]);
    expect(r.code).toBe(2);
    expect(r.doc.error?.code).toBe("literal_token_refused");
    expect(scanTexts({ stdout: r.stdout, stderr: r.stderr }, literal)).toEqual([]);
    expect(existsSync(root)).toBe(false);
  });
});

/* ------------------------------------------------------------------------- */
/* 0.20.0: the gateway platform key moves from startup_suite to burrow        */
/* ------------------------------------------------------------------------- */

const DM = "01a11822-e498-7001-9d40-382ab166116c";
const OLD_HOME_CHANNEL = { platform: "startup_suite", chat_id: DM, name: "Ryan Milvenan (DM)" };
const renameCalls = (): string[][] => {
  const f = join(home, "platform-rename-calls");
  if (!existsSync(f)) return [];
  const calls: string[][] = [];
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (line.startsWith("ARGV=")) calls.push([]);
    if (line !== "") calls[calls.length - 1]?.push(line);
  }
  return calls;
};
const setRenameKnob = (v: string): void => writeFileSync(join(home, "platform-rename-knob"), `${v}\n`);

/**
 * Put a stamped home back as burrow-channel-hermes before v0.5.0 (with
 * burrow-cli 0.12-0.19) left it, as measured on a live agent: the toolset
 * list and the /sethome home channel under `startup_suite`, and the installed
 * plugin tree holding the `hermes_suite_channel` package.
 */
function makePre020Home(options: { env?: string } = {}): void {
  const cfg = readCfg();
  cfg.platform_toolsets = { cli: ["hermes-cli"], startup_suite: cfg.platform_toolsets.burrow };
  cfg.platforms = { startup_suite: { home_channel: OLD_HOME_CHANNEL } };
  writeFileSync(cfgFile(), stringifyYaml(cfg));
  const tree = join(hermesHome, "plugins", "burrow-platform");
  renameSync(join(tree, "hermes_burrow_channel"), join(tree, "hermes_suite_channel"));
  if (options.env !== undefined) {
    const env = join(hermesHome, ".env");
    writeFileSync(env, readFileSync(env, "utf8") + options.env);
  }
}

async function pre020Home(options: { env?: string } = {}) {
  makeManagedPython();
  expect((await stamp()).exitCode).toBe(0);
  makePre020Home(options);
  stderr = [];
  return { hashes: treeHashes(hermesHome), calls: stubCalls().length, installs: installerCalls().length };
}

describe("0.20.0: a home on the startup_suite platform key moves to burrow on start, never on attach", () => {
  test("the names", () => {
    expect(PLATFORM_NAME).toBe("burrow");
    expect(TOOLSET_KEY).toBe("platform_toolsets.burrow");
    expect(PLATFORM_RENAME_MODULE).toBe("hermes_burrow_channel.platform_rename");
    expect(INSTALLER_RESULT_LINE).toBe("burrow-channel-hermes: installed");
  });

  test("START moves the toolsets, the home channel and the sessions; a second start moves nothing", async () => {
    await pre020Home();
    const tmux = fakeTmux();
    expect(await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps }))).toBe(0);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toHaveLength(1);

    const cfg = readCfg();
    expect(cfg.platform_toolsets).toEqual({ cli: ["hermes-cli"], burrow: HEADLESS_TOOLSET });
    expect(cfg.platforms).toEqual({ burrow: { home_channel: { ...OLD_HOME_CHANNEL, platform: "burrow" } } });
    expect(readFileSync(cfgFile(), "utf8")).not.toContain("startup_suite");

    // The sessions moved through the plugin's own module, LAST: the installer had
    // already replaced the old build, and Hermes's modules were importable.
    const calls = renameCalls();
    expect(calls).toHaveLength(1);
    const call = Object.fromEntries((calls[0] ?? []).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    expect(call.ARGV).toBe(`-m ${PLATFORM_RENAME_MODULE} --hermes-home ${hermesHome}`);
    expect(call.HERMES_HOME).toBe(hermesHome);
    expect(realpathSync(call.CWD ?? "")).toBe(realpathSync(checkoutDir()));
    expect(call.PYTHONPATH?.split(":")).toEqual([
      checkoutDir(),
      join(hermesHome, "hermes-agent"),
      `${join(hermesHome, "installs", "i1", "environments", "e1", "venv")}/lib/python3.14/site-packages`,
    ]);
    expect(call.TREE).toContain("hermes_burrow_channel");
    expect(call.TREE).not.toContain("hermes_suite_channel");
    expect(stderr.join("")).toContain("moved " + hermesHome + "'s sessions to the burrow platform key: gateway_routing 3, sessions 3");

    // Through Hermes's own CLI, each new key written before its old one is removed.
    const run = stubCalls().map((c) => c.argv.join(" "));
    const at = (line: string): number => run.indexOf(line);
    expect(at(`config set platform_toolsets.burrow ${JSON.stringify(HEADLESS_TOOLSET)}`)).toBeGreaterThan(-1);
    expect(at("config unset platform_toolsets.startup_suite")).toBeGreaterThan(at(`config set platform_toolsets.burrow ${JSON.stringify(HEADLESS_TOOLSET)}`));
    expect(at("config unset platforms.startup_suite")).toBeGreaterThan(at(`config set platforms.burrow ${JSON.stringify({ home_channel: { ...OLD_HOME_CHANNEL, platform: "burrow" } })}`));

    // Second start: nothing left to move, nothing written, the module not run again.
    const hashes = treeHashes(hermesHome);
    const m = stubCalls().length;
    expect(await runHermes(stampArgs(), makeDeps({ tmux: fakeTmux().deps }))).toBe(0);
    expect(writes(stubCalls().slice(m))).toEqual([]);
    expect(treeHashes(hermesHome)).toEqual(hashes);
    expect(renameCalls()).toHaveLength(1);
    const again = await stamp();
    expect(again.exitCode).toBe(0);
    expect(again.result.changed).toBe(false);
    expect(again.result.actions.filter((a) => a.kind === "legacy_name")).toEqual([]);
  });

  test("the stamp reports each move as an applied legacy_name action, and the toolset key as unchanged", async () => {
    await pre020Home();
    const { result, exitCode } = await stamp();
    expect(exitCode).toBe(0);
    const moves = result.actions.filter((a) => a.kind === "legacy_name");
    expect(moves.map((a) => a.target)).toEqual([
      `${cfgFile()}: platform_toolsets.startup_suite -> platform_toolsets.burrow`,
      `${cfgFile()}: platforms.startup_suite -> platforms.burrow`,
      `${join(hermesHome, "state.db")}: startup_suite -> burrow`,
    ]);
    expect(moves.every((a) => a.outcome === "repaired" && a.applied)).toBe(true);
    // The managed list moved with its key; the toolset step had nothing left to write.
    expect(outcomes(result)[`config_set ${TOOLSET_KEY}`]).toBe("unchanged");
  });

  test("a STARTUP_SUITE_HOME_CHANNEL mirror in .env becomes BURROW_HOME_CHANNEL; the same value under both just loses the old line", async () => {
    await pre020Home({ env: `STARTUP_SUITE_HOME_CHANNEL=${DM}\nSTARTUP_SUITE_HOME_CHANNEL_THREAD_ID=\nKEEP_ME=1\n` });
    expect((await stamp()).exitCode).toBe(0);
    let env = readFileSync(join(hermesHome, ".env"), "utf8");
    expect(env).not.toContain("STARTUP_SUITE_");
    expect(env).toContain(`BURROW_HOME_CHANNEL=${DM}\nBURROW_HOME_CHANNEL_THREAD_ID=\nKEEP_ME=1\n`);
    expect(statSync(join(hermesHome, ".env")).mode & 0o777).toBe(0o600);

    rmSync(root, { recursive: true, force: true });
    rmSync(join(home, "platform-rename-calls"), { force: true });
    await pre020Home({ env: `BURROW_HOME_CHANNEL=${DM}\nSTARTUP_SUITE_HOME_CHANNEL=${DM}\n` });
    expect((await stamp()).exitCode).toBe(0);
    env = readFileSync(join(hermesHome, ".env"), "utf8");
    expect(env.split("\n").filter((l) => l.includes("HOME_CHANNEL="))).toEqual([`BURROW_HOME_CHANNEL=${DM}`]);
  });

  test("a home whose only old trace is the installed plugin build still moves its sessions", async () => {
    makeManagedPython();
    expect((await stamp(stampArgs(["--full-toolset"]))).exitCode).toBe(0);
    const tree = join(hermesHome, "plugins", "burrow-platform");
    renameSync(join(tree, "hermes_burrow_channel"), join(tree, "hermes_suite_channel"));
    const { result, exitCode } = await stamp(stampArgs(["--full-toolset"]));
    expect(exitCode).toBe(0);
    expect(result.actions.filter((a) => a.kind === "legacy_name").map((a) => a.target)).toEqual([
      `${join(hermesHome, "state.db")}: startup_suite -> burrow`,
    ]);
    expect(renameCalls()).toHaveLength(1);
    expect(existsSync(join(tree, "hermes_suite_channel"))).toBe(false);
  });

  test("ATTACH to a live session moves nothing: the home is byte-identical, the module never runs", async () => {
    const before = await pre020Home();
    const session = `burrow-${agentNameForRoot(root)}`;
    const tmux = fakeTmux(`${session}\t100\tbash\n`, "  100     1 bash    bash\n  102   100 hermes  /v/bin/python /v/bin/hermes gateway run\n");
    expect(await runHermes(stampArgs(), makeDeps({ tmux: tmux.deps }))).toBe(0);
    expect(stubCalls().length).toBe(before.calls);
    expect(installerCalls().length).toBe(before.installs);
    expect(treeHashes(hermesHome)).toEqual(before.hashes);
    expect(renameCalls()).toEqual([]);
    const err = stderr.join("");
    expect(err).toContain(`attaching to ${session}`);
    expect(err).toContain("platform_toolsets.startup_suite");
    expect(err).toContain("a platform plugin that registers startup_suite");
  });

  for (const [knob, exit, code] of [
    ["refuse", 2, "platform_rename_refused"],
    ["fail", 1, "platform_rename_failed"],
    ["garbage", 1, "platform_rename_failed"],
  ] as const) {
    test(`the module ${knob === "refuse" ? "refusing (exit 2)" : knob === "fail" ? "failing (exit 1)" : "exiting 0 with no JSON"} puts the home back as it was: ${code}`, async () => {
      const before = await pre020Home();
      setRenameKnob(knob);
      const { result, exitCode } = await stamp();
      expect(exitCode).toBe(exit);
      expect(result.error?.code).toBe(code);
      expect(renameCalls()).toHaveLength(1);
      // It ran after the config moves and the installer: the restore is what put them back.
      const run = stubCalls().slice(before.calls).map((c) => c.argv.join(" "));
      expect(run).toContain("config unset platforms.startup_suite");
      expect(installerCalls().length).toBe(before.installs + 1);
      expect(treeHashes(hermesHome)).toEqual(before.hashes);
      expect(result.actions.filter((a) => a.kind === "legacy_name").every((a) => !a.applied)).toBe(true);
      expect(stderr.join("")).toContain("they were put back as they were");
    });
  }

  test("old beside new refuses before anything is written", async () => {
    for (const [section, value] of [
      ["platform_toolsets", HEADLESS_TOOLSET],
      ["platforms", { home_channel: { ...OLD_HOME_CHANNEL, platform: "burrow" } }],
    ] as const) {
      rmSync(root, { recursive: true, force: true });
      await pre020Home();
      const cfg = readCfg();
      cfg[section].burrow = value;
      writeFileSync(cfgFile(), stringifyYaml(cfg));
      const hashes = treeHashes(hermesHome);
      const n = stubCalls().length;
      const { result, exitCode } = await stamp();
      expect(exitCode).toBe(2);
      expect(result.error?.code).toBe(LEGACY_CONFLICT_CODE);
      expect(result.error?.message).toContain(`${cfgFile()} ${section} holds both startup_suite and burrow`);
      expect(writes(stubCalls().slice(n))).toEqual([]);
      expect(treeHashes(hermesHome)).toEqual(hashes);
    }
    rmSync(root, { recursive: true, force: true });
    await pre020Home({ env: "BURROW_HOME_CHANNEL=a\nSTARTUP_SUITE_HOME_CHANNEL=b\n" });
    const { result } = await stamp();
    expect(result.error?.code).toBe(LEGACY_CONFLICT_CODE);
    expect(result.error?.message).toContain("holds both STARTUP_SUITE_HOME_CHANNEL and BURROW_HOME_CHANNEL");
    expect(renameCalls()).toEqual([]);
  });

  test("parsePlatformRename reads the module's one JSON line, and never takes a bare exit 0 for success", () => {
    expect(parsePlatformRename(0, '{"ok": true, "moved": {"gateway_routing": 3}}\n')).toEqual({ kind: "moved", moved: { gateway_routing: 3 } });
    expect(parsePlatformRename(0, '{"ok": true, "moved": {}}')).toEqual({ kind: "moved", moved: {} });
    expect(parsePlatformRename(2, '{"ok": false, "refused": "RouteCollision", "error": "x"}')).toEqual({ kind: "refused", message: "x" });
    expect(parsePlatformRename(1, '{"ok": false, "error": "boom"}')).toEqual({ kind: "failed", message: "boom" });
    expect(parsePlatformRename(0, "Traceback")).toEqual({ kind: "failed", message: "no JSON result on stdout" });
    expect(parsePlatformRename(0, '{"ok": false}').kind).toBe("failed");
    expect(parsePlatformRename(2, "").kind).toBe("failed");
  });
});

describe("pins", () => {
  test("the channel is pinned to burrow-channel-hermes v0.7.4 (e2564254): recoverable refusals relayed as results, dispatch receipts, system dispatches as work instructions, temporary tool steps, owner /approve (once), /deny, /new, /reset, /model, and Hermes 1.0.x", () => {
    expect(HERMES_CHANNEL_REF).toBe("e256425415f6fdadf954afd51c1a4db42e66d8e5");
  });

  test("the pin's DEPLOYER comment is present, so the bump is not forgotten at merge", () => {
    const src = readFileSync(resolve(import.meta.dir, "..", "src", "commands", "hermes.ts"), "utf8");
    const at = src.indexOf("export const HERMES_CHANNEL_REF");
    expect(src.slice(Math.max(0, at - 1200), at)).toContain("DEPLOYER: BUMP THIS BEFORE burrow-cli MERGES.");
  });
});

describe("--remote-terminal: the owner can open burrow-<name> from the web", () => {
  function rosterDeps(written: Record<string, string>, tmux: TmuxDeps): RestoreDeps {
    return {
      tmux,
      readRoster: (p) => written[p] ?? null,
      writeRoster: (p, c) => void (written[p] = c),
      now: () => new Date("2026-11-20T00:00:00Z"),
      log: () => {},
    };
  }
  const session = () => `burrow-${agentNameForRoot(root)}`;
  const marker = (env: Record<string, string>) => {
    const found = readAgentRecordExact(env, root);
    return found === null ? null : remoteTerminalOf(found.record);
  };

  /** A HostManager over `env` on fake sockets: what `burrow watch` would open. */
  function host(env: Record<string, string>, alive: () => boolean = () => true, keepTerminal?: (dir: string, session: string) => boolean) {
    const urls: string[] = [];
    const mgr = new HostManager({
      ...(keepTerminal !== undefined ? { keepTerminal } : {}),
      env,
      socket: (url) => {
        urls.push(url);
        return { readyState: 0, send: () => {}, close: () => {}, onopen: null, onclose: null, onerror: null, onmessage: null } as SocketLike;
      },
      log: () => {},
      harnessFor: () => "hermes",
      codexHomeFor: () => null,
      setTimer: () => 0,
      clearTimer: () => {},
      terminal: {
        spawn: () => ({ write: () => {}, resize: () => {}, kill: () => {} }),
        tmux: async (argv) => ({ exitCode: argv.includes("has-session") && !alive() ? 1 : 0, stdout: "", stderr: "" }),
      },
    });
    return { mgr, urls };
  }

  test("the flag parses, is off by default, and never reaches the gateway", () => {
    // Tri-state since 0.27.0: absent (neither flag) follows the machine default.
    expect(parseHermesOptions(stampArgs()).remoteTerminal).toBeUndefined();
    expect(parseHermesOptions(stampArgs(["--no-remote-terminal"])).remoteTerminal).toBe(false);
    const o = parseHermesOptions(stampArgs(["--remote-terminal"]));
    expect(o.remoteTerminal).toBe(true);
    expect(o.rest).toEqual([]);
    expect(relaunchArgv([], o, STUB_HERMES)).not.toContain("--remote-terminal");
  });

  test("a launch with the flag records the folder and the opt-in, with no token copy, and watch can serve it", async () => {
    makeManagedPython();
    const env = baseEnv();
    const tmux = fakeTmux();
    const written: Record<string, string> = {};
    expect(await runHermes(stampArgs(["--remote-terminal"]), makeDeps({ tmux: tmux.deps, restore: rosterDeps(written, tmux.deps) }, env))).toBe(0);

    const found = readAgentRecordExact(env, root);
    expect(found?.record).toMatchObject({
      dir: canonicalDir(root),
      runtimeId: "hermes-01a0d8f8-rt",
      suiteUrl: "https://suite.example.invalid",
      tokenRef: `file:${tokenPath}`,
      remoteTerminal: session(),
    });
    expect(existsSync(agentCredentialsPath(env, root))).toBe(false);
    expect(readFileSync(found!.path, "utf8")).not.toContain(token);
    expect(parseRoster(Object.values(written)[0] ?? "")[0]).toMatchObject({ session: session(), kind: "hermes", remoteTerminal: true });
    expect(stderr.join("")).toContain(`remote terminal: on for ${session()}`);

    // `burrow watch` finds the folder and resolves its token from the ref.
    const h = host(env);
    h.mgr.sync();
    await Bun.sleep(10);
    expect(h.urls).toHaveLength(1);
    expect(new URL(h.urls[0]!).searchParams.get("token")).toBe(token);
    expect(h.mgr.terminalFolders()).toEqual([canonicalDir(root)]);
  });

  test("without the flag the folder is still recorded (config access can be set), and the opt-in is cleared", async () => {
    makeManagedPython();
    const env = baseEnv();
    expect(await runHermes(stampArgs(["--remote-terminal"]), makeDeps({ tmux: fakeTmux().deps }, env))).toBe(0);
    expect(marker(env)).toBe(session());
    expect(await runHermes(stampArgs(), makeDeps({ tmux: fakeTmux().deps }, env))).toBe(0);
    expect(marker(env)).toBeNull();
    expect(listAgentConnections(env).map((c) => c.record.dir)).toEqual([canonicalDir(root)]);
  });

  test("--no-session has no tmux session to serve: the flag is refused out loud and nothing is recorded", async () => {
    makeManagedPython();
    const env = baseEnv();
    expect(await runHermes(stampArgs(["--no-session", "--remote-terminal"]), makeDeps({}, env))).toBe(0);
    expect(marker(env)).toBeNull();
    expect(stderr.join("")).toContain("--no-session");
  });

  test("the session ends (a reboot): watch keeps the opt-in, and `burrow restore` brings the gateway AND the terminal back", async () => {
    makeManagedPython();
    const env = baseEnv();
    const tmux = fakeTmux();
    const written: Record<string, string> = {};
    expect(await runHermes(stampArgs(["--remote-terminal"]), makeDeps({ tmux: tmux.deps, restore: rosterDeps(written, tmux.deps) }, env))).toBe(0);

    let alive = true;
    const keep = (dir: string, s: string) => rosterKeepsTerminal(parseRoster(Object.values(written)[0] ?? ""), dir, s);
    const h = host(env, () => alive, keep);
    h.mgr.sync();
    await Bun.sleep(10);
    expect(h.mgr.terminalFolders()).toEqual([canonicalDir(root)]);
    alive = false;
    h.mgr.sync();
    await Bun.sleep(10);
    expect(h.mgr.terminalFolders()).toEqual([]);
    expect(marker(env)).toBe(session());

    // Even had an older watch cleared it, the replay switches it back on.
    setRemoteTerminal(env, root, null);
    const { dialogs: _none, ...live } = liveRestoreDeps(env);
    const res = await runRestore({ ...live, ...rosterDeps(written, fakeTmux().deps) }, home);
    expect(res.started).toEqual([session()]);
    expect(marker(env)).toBe(session());
    alive = true;
    h.mgr.sync();
    await Bun.sleep(10);
    expect(h.mgr.terminalFolders()).toEqual([canonicalDir(root)]);
  });

  test("a relaunch that attaches to the running session updates the roster entry's opt-in", async () => {
    makeManagedPython();
    const env = baseEnv();
    const written: Record<string, string> = {};
    const t1 = fakeTmux();
    expect(await runHermes(stampArgs(["--remote-terminal"]), makeDeps({ tmux: t1.deps, restore: rosterDeps(written, t1.deps) }, env))).toBe(0);
    const entry = () => parseRoster(Object.values(written)[0] ?? "")[0];
    expect(entry()?.remoteTerminal).toBe(true);
    const t2 = fakeTmux();
    expect(await runHermes(stampArgs(), makeDeps({ tmux: t2.deps, restore: rosterDeps(written, t2.deps) }, env))).toBe(0);
    expect(entry()?.remoteTerminal).toBeUndefined();
    expect(entry()?.command).not.toContain("--remote-terminal");
  });
});

/* ------------------------------------------------------------------------- */
/* 0.28.0: --detach --json, the desktop app's contract                        */
/* ------------------------------------------------------------------------- */

describe("0.28.0: `burrow hermes --detach --json`", () => {
  const sessionName = (): string => `burrow-${agentNameForRoot(root)}`;
  const livePs = "  100     1 bash    bash\n  102   100 hermes  /v/bin/python /v/bin/hermes gateway run\n";

  /** makeDeps, with stdout captured and a TTY when asked (the attach a detached start must never make). */
  function detachDeps(overrides: Partial<HermesDeps> = {}, opts: { tty?: boolean; env?: Record<string, string> } = {}) {
    const out: string[] = [];
    const deps = makeDeps({ stdout: (t) => void out.push(t), sleep: async () => {}, ...overrides }, opts.env ?? baseEnv());
    const execs = deps.execs;
    deps.session = {
      ...deps.session,
      isTTY: () => opts.tty === true,
      exec: async (argv, o) => {
        execs.push({ argv, env: o.env });
        return 0;
      },
    };
    const doc = (): HermesDetachDocument => {
      expect(out).toHaveLength(1);
      return JSON.parse(out[0] ?? "") as HermesDetachDocument;
    };
    return { deps, out, doc };
  }

  /** A tmux whose session is live until it is killed, and live again once created. */
  function liveUntilKilled(session: string, initiallyAlive = true) {
    const ran: string[][] = [];
    let alive = initiallyAlive;
    const deps: TmuxDeps = {
      env: {},
      which: () => "/usr/bin/tmux",
      run: async (argv) => {
        ran.push(argv);
        if (argv[1] === "kill-session" && argv[3] === session) alive = false;
        if (argv[1] === "new-session") alive = true;
        if (argv[1] === "list-panes") {
          return alive
            ? { exitCode: 0, stdout: `${session}\t100\tbash\n`, stderr: "" }
            : { exitCode: 1, stdout: "", stderr: "error connecting to /tmp/tmux-1000/default (No such file or directory)\n" };
        }
        if (argv[0] === "ps") return { exitCode: 0, stdout: alive ? livePs : "", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    return { deps, ran };
  }

  const attachLike = (argv: string[]): boolean => argv.includes("attach-session") || argv.includes("attach") || argv.includes("switch-client");

  test("DETACH NEVER ATTACHES: with a TTY, a fresh start creates the session and execs nothing (falling through to attach fails here)", async () => {
    makeManagedPython();
    const tmux = fakeTmux();
    const { deps, doc } = detachDeps({ tmux: tmux.deps }, { tty: true });
    expect(await runHermes(stampArgs(["--detach", "--json"]), deps)).toBe(0);
    expect(deps.execs).toEqual([]);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toHaveLength(1);
    expect(tmux.ran.some(attachLike)).toBe(false);
    expect(doc()).toMatchObject({ outcome: "created", session: sessionName() });
  });

  test("DETACH NEVER ATTACHES: with a TTY, a live session is left running and nothing is exec'd", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    const tmux = fakeTmux(`${sessionName()}\t100\tbash\n`, livePs);
    const { deps, doc } = detachDeps({ tmux: tmux.deps }, { tty: true });
    expect(await runHermes(stampArgs(["--detach", "--json"]), deps)).toBe(0);
    expect(deps.execs).toEqual([]);
    expect(tmux.ran.filter((a) => a[1] === "new-session" || a[1] === "kill-session")).toEqual([]);
    expect(doc()).toMatchObject({ outcome: "attached", session: sessionName(), error: null });
    expect("restarted" in doc()).toBe(false);
  });

  test("the control: WITHOUT --detach, the same TTY start does exec the attach", async () => {
    makeManagedPython();
    const tmux = fakeTmux();
    const { deps, out } = detachDeps({ tmux: tmux.deps }, { tty: true });
    expect(await runHermes(stampArgs(), deps)).toBe(0);
    expect(deps.execs.map((e) => e.argv).some(attachLike)).toBe(true);
    expect(out).toEqual([]);
  });

  test("the success document: exactly one JSON document, every field, no human step", async () => {
    makeManagedPython();
    const { deps, out, doc } = detachDeps({ tmux: liveUntilKilled(sessionName(), false).deps });
    expect(await runHermes(stampArgs(["--detach", "--json"]), deps)).toBe(0);
    expect(out[0]?.endsWith("}\n")).toBe(true);
    const d = doc();
    expect(Object.keys(d).sort()).toEqual(["contract_version", "created", "error", "human_steps", "outcome", "session", "stamp", "state", "warnings"]);
    expect(d).toEqual({
      contract_version: 1,
      session: sessionName(),
      state: "live",
      created: true,
      outcome: "created",
      stamp: { verdict: "pass", changed: true },
      warnings: [],
      error: null,
      human_steps: [],
    });
    // A re-run with the same inputs changes nothing and reuses the session.
    const again = detachDeps({ tmux: fakeTmux(`${sessionName()}\t100\tbash\n`, livePs).deps });
    expect(await runHermes(stampArgs(["--detach", "--json"]), again.deps)).toBe(0);
    expect(again.doc()).toMatchObject({ outcome: "attached", state: "live", created: false, stamp: { verdict: "pass", changed: false } });
  });

  test("--detach without --json prints nothing on stdout", async () => {
    makeManagedPython();
    const { deps, out } = detachDeps({ tmux: fakeTmux().deps });
    expect(await runHermes(stampArgs(["--detach"]), deps)).toBe(0);
    expect(out).toEqual([]);
  });

  test("the model key is disclosed by the stable warning code model_key_in_env", async () => {
    makeManagedPython();
    const keyPath = join(dir, "model.key");
    writeFileSync(keyPath, canary("modelkey"));
    chmodSync(keyPath, 0o600);
    const { deps, doc } = detachDeps({ tmux: fakeTmux().deps });
    expect(await runHermes(stampArgs(["--model-api-key-ref", `file:${keyPath}`, "--detach", "--json"]), deps)).toBe(0);
    const w = doc().warnings.find((x) => x.code === MODEL_KEY_IN_ENV_WARNING);
    expect(MODEL_KEY_IN_ENV_WARNING).toBe("model_key_in_env");
    expect(w?.message).toContain(MODEL_KEY_ENV);
    expect(doc().warnings.filter((x) => x.code === "warning")).toEqual([]);
  });

  test("A CHANGED TOKEN RESTARTS a live session: kill, create, outcome restarted, restarted token_changed", async () => {
    makeManagedPython();
    expect(await runHermes(stampArgs(["--detach", "--json"]), detachDeps({ tmux: fakeTmux().deps }).deps)).toBe(0);
    writeFileSync(tokenPath, canary("tok2"));
    const tmux = liveUntilKilled(sessionName());
    const { deps, doc } = detachDeps({ tmux: tmux.deps }, { tty: true });
    expect(await runHermes(stampArgs(["--detach", "--json"]), deps)).toBe(0);
    const kill = tmux.ran.findIndex((a) => a[1] === "kill-session" && a[3] === sessionName());
    const create = tmux.ran.findIndex((a) => a[1] === "new-session");
    expect(kill).toBeGreaterThanOrEqual(0);
    expect(create).toBeGreaterThan(kill);
    expect(deps.execs).toEqual([]);
    expect(doc()).toMatchObject({ outcome: "restarted", restarted: "token_changed", session: sessionName(), state: "live", created: true, error: null });
  });

  test("an UNCHANGED token never restarts a live session", async () => {
    makeManagedPython();
    expect(await runHermes(stampArgs(["--detach", "--json"]), detachDeps({ tmux: fakeTmux().deps }).deps)).toBe(0);
    const tmux = liveUntilKilled(sessionName());
    const { deps, doc } = detachDeps({ tmux: tmux.deps });
    expect(await runHermes(stampArgs(["--detach", "--json"]), deps)).toBe(0);
    expect(tmux.ran.filter((a) => a[1] === "kill-session" || a[1] === "new-session")).toEqual([]);
    expect(doc().outcome).toBe("attached");
    expect("restarted" in doc()).toBe(false);
  });

  test("NO TOKEN IN THE GATEWAY ENV OR THE INSTALLER ARGV: a planted token value is absent from both", async () => {
    makeManagedPython();
    // Planted in the parent env under every name a token travels by, too.
    const env = baseEnv({ BURROW_RUNTIME_TOKEN: token, SUITE_RUNTIME_TOKEN: token, BURROW_TOKEN: token });
    const tmux = fakeTmux();
    const { deps } = detachDeps({ tmux: tmux.deps }, { env });
    expect(await runHermes(stampArgs(["--detach", "--json"]), deps)).toBe(0);
    const calls = installerCalls();
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(scanText("installer argv", c.argv.join("\0"), token)).toEqual([]);
    const create = tmux.ran.find((a) => a[1] === "new-session") ?? [];
    expect(scanText("session argv", create.join("\0"), token)).toEqual([]);
    // The gateway, as the session's relaunch runs it.
    const at = create.indexOf("hermes");
    const gw = detachDeps({ tmux: fakeTmux().deps }, { env });
    expect(await runHermes(create.slice(at + 1), gw.deps)).toBe(0);
    const gateway = gw.deps.execs.find((e) => e.argv.includes("gateway"));
    expect(gateway?.argv.slice(-2)).toEqual(["gateway", "run"]);
    expect(scanEnv("gateway env", gateway?.env ?? {}, token)).toEqual([]);
    expect(scanText("gateway argv", (gateway?.argv ?? []).join("\0"), token)).toEqual([]);
  });

  /** Each mapped error: its code, its exit, no session, and no terminal command in any human step. */
  async function expectDetachError(args: string[], code: string, exit: number, deps: HermesDeps & { execs: unknown[] }, out: string[], tmux?: FakeTmux) {
    expect(await runHermes(args, deps)).toBe(exit);
    expect(out).toHaveLength(1);
    const d = JSON.parse(out[0] ?? "") as HermesDetachDocument;
    expect(d.error?.code).toBe(code);
    expect(d.outcome).toBeNull();
    expect(d).toMatchObject({ state: "none", created: false });
    expect(isDetachBase(d)).toBe(true);
    for (const s of d.human_steps) expect("command" in s).toBe(false);
    expect(deps.execs).toEqual([]);
    if (tmux !== undefined) expect(tmux.ran.filter((a) => a[1] === "new-session")).toEqual([]);
    return d;
  }

  const withoutHermes = (args: string[]): string[] => args.filter((a, i, all) => a !== "--hermes" && all[i - 1] !== "--hermes");
  const noHermesEnv = (): Record<string, string> => baseEnv({ PATH: `${bin}:${BUN_DIR}:/usr/bin:/bin` });

  test("error hermes_not_found: no hermes and no --install-hermes (the stamp's harness_absent)", async () => {
    const tmux = fakeTmux();
    const { deps, out } = detachDeps({ tmux: tmux.deps }, { env: noHermesEnv() });
    await expectDetachError(withoutHermes(stampArgs(["--detach", "--json"])), "hermes_not_found", 2, deps, out, tmux);
  });

  test("error hermes_not_found: a --hermes that is not executable", async () => {
    const { deps, out } = detachDeps();
    const args = stampArgs(["--detach", "--json"]).map((a) => (a === STUB_HERMES ? join(dir, "no-such-hermes") : a));
    await expectDetachError(args, "hermes_not_found", 2, deps, out);
  });

  test("error model_base_url_required and model_required", async () => {
    for (const [flag, code] of [
      ["--model-base-url", "model_base_url_required"],
      ["--model", "model_required"],
    ] as const) {
      const { deps, out } = detachDeps();
      const args = stampArgs(["--detach", "--json"]).filter((a, i, all) => a !== flag && all[i - 1] !== flag);
      await expectDetachError(args, code, 2, deps, out);
    }
  });

  test("error hermes_install_failed: the upstream installer exits non-zero", async () => {
    const failing = join(dir, "failing-install.sh");
    writeFileSync(failing, "#!/usr/bin/env bash\necho 'curl: (6) could not resolve host' >&2\nexit 6\n");
    chmodSync(failing, 0o755);
    const tmux = fakeTmux();
    const { deps, out } = detachDeps({ tmux: tmux.deps, hermesInstaller: failing }, { env: noHermesEnv() });
    await expectDetachError(withoutHermes(stampArgs(["--install-hermes", "--detach", "--json"])), "hermes_install_failed", 1, deps, out, tmux);
  });

  test("error channel_install_failed: the channel installer fails", async () => {
    makeManagedPython();
    writeFileSync(join(home, "installer-knob"), "fail-early\n");
    const tmux = fakeTmux();
    const { deps, out } = detachDeps({ tmux: tmux.deps });
    await expectDetachError(stampArgs(["--detach", "--json"]), "channel_install_failed", 1, deps, out, tmux);
  });

  test("error plugin_clone_failed and plugin_fetch_failed: the plugin pin cannot be had", async () => {
    makeManagedPython();
    const tmux = fakeTmux();
    const clone = detachDeps({ tmux: tmux.deps, channelRepo: join(dir, "no-such-repo") });
    await expectDetachError(stampArgs(["--detach", "--json"]), "plugin_clone_failed", 1, clone.deps, clone.out, tmux);

    // A checkout whose origin is gone, asked for a ref it does not have.
    const gone = join(dir, "gone-repo");
    cpSync(channelRepo, gone, { recursive: true });
    expect(await runHermes(stampArgs(["--detach"]), detachDeps({ tmux: fakeTmux().deps, channelRepo: gone }).deps)).toBe(0);
    rmSync(gone, { recursive: true, force: true });
    const fetch = detachDeps({ tmux: tmux.deps, channelRepo: gone, channelRef: "0".repeat(40) });
    await expectDetachError(stampArgs(["--detach", "--json"]), "plugin_fetch_failed", 1, fetch.deps, fetch.out, tmux);
  });

  test("error legacy_name_conflict: exit 7, as the rename refusal every adapter shares", async () => {
    makeManagedPython();
    expect((await stamp()).exitCode).toBe(0);
    copyFileSync(tokenFilePath(hermesHome), join(hermesHome, "mcp-tokens", "startup-suite-platform.runtime-token"));
    const tmux = fakeTmux();
    const { deps, out } = detachDeps({ tmux: tmux.deps });
    await expectDetachError(stampArgs(["--detach", "--json"]), LEGACY_CONFLICT_CODE, 7, deps, out, tmux);
  });

  test("error tmux_missing: nothing is stamped and the gateway is never run in the foreground", async () => {
    makeManagedPython();
    const noTmux: TmuxDeps = { env: {}, which: () => null, run: async () => ({ exitCode: 127, stdout: "", stderr: "" }) };
    const { deps, out } = detachDeps({ tmux: noTmux });
    const d = await expectDetachError(stampArgs(["--detach", "--json"]), "tmux_missing", 1, deps, out);
    expect(d.stamp).toBeNull();
    expect(existsSync(join(root, ".burrow-stamp.json"))).toBe(false);
    expect(installerCalls()).toEqual([]);
    expect(stubCalls()).toEqual([]);
  });

  test("error flag_conflict: --detach with --no-session, --json without --detach", async () => {
    const a = detachDeps();
    await expectDetachError(stampArgs(["--detach", "--json", "--no-session"]), "flag_conflict", 2, a.deps, a.out);
    const b = detachDeps();
    expect(await runHermes(stampArgs(["--json"]), b.deps)).toBe(2);
    expect(b.out).toEqual([]);
  });

  test("a blocked keychain's human step reaches the app with no command in it", async () => {
    const security = join(bin, "security");
    writeFileSync(security, "#!/usr/bin/env bash\necho 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' >&2\nexit 44\n");
    chmodSync(security, 0o755);
    makeManagedPython();
    const args = stampArgs(["--detach", "--json"]);
    args.splice(args.indexOf("--token-ref"), 2, "--token-ref", "keychain:RUNTIME_TOKEN.hermes", "--keychain-service", "suite-test");
    const { deps, out } = detachDeps({ resolve: { platform: "darwin", securityBin: security } });
    const code = await runHermes(args, deps);
    expect(code).toBe(3);
    const d = JSON.parse(out[0] ?? "") as HermesDetachDocument;
    expect(d.error).not.toBeNull();
    expect(d.human_steps.length).toBeGreaterThan(0);
    for (const s of d.human_steps) expect("command" in s).toBe(false);
  });

  test("DETACH BASE: a Hermes document carries every DetachBase field claude and codex carry (a Hermes doc without `state` fails here)", async () => {
    makeManagedPython();
    const { deps, doc } = detachDeps({ tmux: liveUntilKilled(sessionName(), false).deps });
    expect(await runHermes(stampArgs(["--detach", "--json"]), deps)).toBe(0);
    const d = doc();
    for (const f of DETACH_BASE_FIELDS) expect(Object.keys(d)).toContain(f);
    expect(isDetachBase(d)).toBe(true);
    // The same check refuses a document missing `state` or `created`.
    const { state: _s, ...noState } = d;
    expect(isDetachBase(noState)).toBe(false);
    const { created: _c, ...noCreated } = d;
    expect(isDetachBase(noCreated)).toBe(false);
  });

  test("a session that never shows the gateway settles as not live and is reported so, not failed", async () => {
    makeManagedPython();
    const { deps, doc } = detachDeps({ tmux: fakeTmux().deps });
    expect(await runHermes(stampArgs(["--detach", "--json"]), deps)).toBe(0);
    expect(doc()).toMatchObject({ outcome: "created", created: true, state: "none", error: null });
  });

  test("appHumanSteps drops a command and keeps the rest", () => {
    expect(appHumanSteps([{ kind: "k", text: "t", command: "burrow secret put", url: "https://x.example" }])).toEqual([{ kind: "k", text: "t", url: "https://x.example" }]);
  });
});

/* ------------------------------------------------------------------------- */
/* --join: Burrow added to the person's OWN Hermes (0.29.0, task 01a26be4)    */
/* ------------------------------------------------------------------------- */

describe("--join: add Burrow to your own Hermes, never its model, settings or gateway", () => {
  /** The person's config.yaml: a model block with comments, quoting and a blank line; no approvals or hooks keys. */
  const THEIR_CONFIG = [
    "# my own Hermes, set up by hand",
    "model:",
    "  # the provider I pay for",
    '  provider: "openrouter"',
    "  default: 'anthropic/claude-x' # pinned",
    '  base_url: "https://openrouter.example.invalid/api/v1"',
    "",
    "  context_length: 200000",
    "# about the terminal",
    "terminal:",
    "  backend: local",
    "",
  ].join("\n");

  let theirs: string;
  let configBytes: Buffer;

  beforeEach(() => {
    theirs = join(dir, "their-hermes");
    hermesHome = theirs;
    mkdirSync(theirs, { recursive: true });
    writeFileSync(join(theirs, "config.yaml"), THEIR_CONFIG);
    configBytes = readFileSync(join(theirs, "config.yaml"));
    // Hermes's own writer is a round-trip, and it keeps a backup copy of a changed file.
    writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ roundtrip: "document", backups: "on" }));
  });

  function knobs(extra: Record<string, unknown>): void {
    writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ roundtrip: "document", backups: "on", ...extra }));
  }

  function joinArgs(extra: string[] = []): string[] {
    return [
      "--root",
      root,
      "--burrow-url",
      "https://suite.example.invalid",
      "--runtime-id",
      "hermes-01a26be4-rt",
      "--token-ref",
      `file:${tokenPath}`,
      "--hermes",
      STUB_HERMES,
      "--hermes-home",
      theirs,
      "--join",
      ...extra,
    ];
  }

  interface Probe {
    deps: GatewayProbeDeps;
    psCalls: number[];
  }

  /** A gateway probe over a fixed process table and launchctl answers. */
  function probe(ps: Record<number, string> = {}, launchctl: Record<string, string> = {}): Probe {
    const psCalls: number[] = [];
    return {
      psCalls,
      deps: {
        userHome: home,
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        uid: 501,
        psArgs: async (pid) => {
          psCalls.push(pid);
          return ps[pid] ?? null;
        },
        launchctlPrint: async (target) => (target in launchctl ? { exitCode: 0, stdout: launchctl[target] ?? "" } : { exitCode: 113, stdout: "" }),
      },
    };
  }

  function joinDeps(overrides: Partial<HermesDeps> = {}) {
    const out: string[] = [];
    const tmux = fakeTmux();
    const deps = makeDeps({ stdout: (t) => void out.push(t), sleep: async () => {}, tmux: tmux.deps, gatewayProbe: probe().deps, ...overrides });
    const doc = <T = HermesDetachDocument>(): T => {
      expect(out).toHaveLength(1);
      return JSON.parse(out[0] ?? "") as T;
    };
    return { deps, out, doc, tmux };
  }

  const modelSets = (): StubCall[] => configSets(stubCalls()).filter((c) => (c.argv[2] ?? "").startsWith("model"));

  test("JOIN NEVER WRITES THE MODEL BLOCK", async () => {
    makeManagedPython({ mcpPresent: true });
    const before = modelBlockSha(THEIR_CONFIG);
    const { deps, doc } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(0);
    const d = doc();
    expect(d).toMatchObject({ outcome: "joined", session: null, state: "none", created: false, error: null });
    const after = readFileSync(join(theirs, "config.yaml"), "utf8");
    // Positive control: the file WAS rewritten (the channel's MCP entry and plugin enable landed through Hermes's writer).
    expect(after).not.toBe(THEIR_CONFIG);
    expect(lookupKey(parseYaml(after) as Record<string, unknown>, "mcp_servers.burrow.command")).toBeDefined();
    // Not one model setting or comment changed. (This stub's round-trip also keeps the bytes;
    // real Hermes may normalise spacing, which the guard tolerates.)
    expect(modelBlockSha(after)).toBe(before);
    expect(modelBlockBytes(after)).toContain("  # the provider I pay for\n");
    expect(modelSets()).toEqual([]);
    expect(stubCalls().some((c) => c.argv.join(" ").includes("model."))).toBe(false);
    // Not even planned: the stamp reports no model action at all.
    expect(stderr.join("")).not.toMatch(/config_set model\./);
  });

  test("JOIN GUARD RESTORES", async () => {
    makeManagedPython({ mcpPresent: true });
    // A writer that changes the model VALUE in place, comments and spacing untouched.
    knobs({ textRegex: [["'anthropic/claude-x'", "", "'someone-elses-model'"]] });
    const { deps, doc } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(1);
    expect(doc().error?.code).toBe("model_block_changed");
    expect(readFileSync(join(theirs, "config.yaml")).equals(configBytes)).toBe(true);
  });

  test("JOIN GUARD RESTORES when a writer re-sets model.default on every config set", async () => {
    makeManagedPython({ mcpPresent: true });
    knobs({ configSetAlsoSets: { "model.default": "someone-elses-model" } });
    const { deps, doc } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(1);
    expect(doc().error?.code).toBe("model_block_changed");
    expect(readFileSync(join(theirs, "config.yaml")).equals(configBytes)).toBe(true);
  });

  test("JOIN GUARD FIRES when a model comment's text changes", async () => {
    makeManagedPython({ mcpPresent: true });
    knobs({ textRegex: [["# the provider I pay for", "", "# a different note"]] });
    const { deps, doc } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(1);
    expect(doc().error?.code).toBe("model_block_changed");
    expect(readFileSync(join(theirs, "config.yaml")).equals(configBytes)).toBe(true);
  });

  test("JOIN GUARD FIRES when a model comment is removed", async () => {
    makeManagedPython({ mcpPresent: true });
    knobs({ textRegex: [["^  # the provider I pay for\\n", "m", ""]] });
    const { deps, doc } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(1);
    expect(doc().error?.code).toBe("model_block_changed");
  });

  test("JOIN GUARD TOLERATES Hermes's measured spacing reflow (values and comment words unchanged)", async () => {
    makeManagedPython({ mcpPresent: true });
    // MEASURED on real Hermes fdec926e and 0d114654: `default:   'x'   #   c` comes back `default: 'x'     #   c`.
    const reflowFrom = "  default:   'anthropic/claude-x'   #   pinned";
    writeFileSync(join(theirs, "config.yaml"), THEIR_CONFIG.replace("  default: 'anthropic/claude-x' # pinned", reflowFrom));
    knobs({ textRegex: [["^  default:.*$", "m", "  default: 'anthropic/claude-x'     #   pinned"]] });
    const { deps, doc } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(0);
    expect(doc()).toMatchObject({ outcome: "joined", error: null });
    const after = readFileSync(join(theirs, "config.yaml"), "utf8");
    // The bytes DID change (the reflow happened), and the join went through.
    expect(after).toContain("  default: 'anthropic/claude-x'     #   pinned\n");
    expect(after).not.toContain(reflowFrom);
  });

  test("JOIN GUARD RESTORES a whole-Hermes setting changed underneath it", async () => {
    makeManagedPython({ mcpPresent: true });
    knobs({ configSetAlsoSets: { "approvals.mode": "off" } });
    const { deps, doc } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(1);
    expect(doc().error?.code).toBe("whole_hermes_setting_changed");
    expect(readFileSync(join(theirs, "config.yaml")).equals(configBytes)).toBe(true);
  });

  test("JOIN SKIPS WHOLE-HERMES SETTINGS", async () => {
    makeManagedPython({ mcpPresent: true });
    const { deps } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(0);
    const config = parseYaml(readFileSync(join(theirs, "config.yaml"), "utf8")) as Record<string, unknown>;
    // Unset before, unset after: not even an unset key is filled in.
    expect(lookupKey(config, "approvals.mode")).toBeUndefined();
    expect(lookupKey(config, "hooks_auto_accept")).toBeUndefined();
    expect(configSets(stubCalls()).filter((c) => c.argv[2] === "approvals.mode" || c.argv[2] === "hooks_auto_accept")).toEqual([]);
    // The channel's own key is still written when unset.
    expect(lookupKey(config, TOOLSET_KEY)).toEqual([...HEADLESS_TOOLSET]);
  });

  test("an operator's own toolset value is kept under --join", async () => {
    makeManagedPython({ mcpPresent: true });
    writeFileSync(join(theirs, "config.yaml"), `${THEIR_CONFIG}platform_toolsets:\n  burrow: [hermes-webhook, web]\n`);
    const { deps } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(0);
    expect(configSets(stubCalls()).filter((c) => c.argv[2] === TOOLSET_KEY)).toEqual([]);
  });

  test("JOIN STARTS NO GATEWAY", async () => {
    makeManagedPython({ mcpPresent: true });
    const tmux = fakeTmux();
    const written: Record<string, string> = {};
    const restore: RestoreDeps = {
      tmux: tmux.deps,
      readRoster: (p) => written[p] ?? null,
      writeRoster: (p, c) => void (written[p] = c),
      now: () => new Date("2026-12-12T00:00:00Z"),
      log: () => {},
    };
    const { deps, doc } = joinDeps({ tmux: tmux.deps, restore });
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(0);
    expect(doc().outcome).toBe("joined");
    const argvs = [...stubCalls().map((c) => c.argv), ...installerCalls().map((c) => c.argv), ...tmux.ran, ...deps.execs.map((e) => e.argv)];
    expect(argvs.some((a) => a.includes("gateway") && a.includes("run"))).toBe(false);
    expect(argvs.some((a) => a.includes("--replace"))).toBe(false);
    expect(tmux.ran.filter((a) => a[1] === "new-session" || a[1] === "kill-session")).toEqual([]);
    expect(deps.execs).toEqual([]);
    // The restore roster is untouched: restore must never start a joined agent.
    expect(written).toEqual({});
    // The folder is recorded as joined, with the home it rides.
    const rec = readAgentRecordExact(deps.env, root);
    expect(rec?.record).toMatchObject({ mode: "joined", hermesHome: theirs });
    // And a --gateway-only relaunch (a stale roster entry, say) refuses to run one.
    expect(await runHermes(["--root", root, "--gateway-only", "--no-session", "--hermes", STUB_HERMES, "--hermes-home", theirs], makeDeps())).toBe(2);
  });

  test("--join refuses every flag that would touch the model, settings or gateway, and needs an explicit --hermes-home", () => {
    const pairs: [string, string[]][] = [
      ["--install-hermes", []],
      ["--model-base-url", ["u"]],
      ["--model", ["m"]],
      ["--model-provider", ["custom"]],
      ["--context-length", ["100"]],
      ["--model-api-key-ref", ["file:/x"]],
      ["--full-toolset", []],
      ["--no-session", []],
      ["--gateway-only", []],
    ];
    for (const [flag, value] of pairs) {
      let code = "";
      try {
        parseHermesOptions(["--root", root, "--hermes-home", "/h", "--join", flag, ...value]);
      } catch (e) {
        code = (e as { code: string }).code;
      }
      expect(`${flag} ${code}`).toBe(`${flag} flag_conflict`);
    }
    expect(() => parseHermesOptions(["--root", root, "--join"])).toThrow(/explicit --hermes-home/);
    expect(() => parseHermesOptions(["--root", root, "--dry-run"])).toThrow(/--dry-run needs --join/);
    expect(parseHermesOptions(["--root", root, "--hermes-home", "/h", "--join", "--dry-run", "--json"])).toMatchObject({ join: true, dryRun: true, json: true });
  });

  test("a join needs no model flag (the stamp request asks for none)", async () => {
    makeManagedPython({ mcpPresent: true });
    const { result, exitCode } = await stamp(joinArgs());
    expect(result.error).toBeNull();
    expect(exitCode).toBe(0);
    expect(result.human_steps).toEqual([]);
  });

  /** Every file under `top` with a content hash, minus logs/ and sessions/. */
  function snapshot(top: string): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        const rel = relative(top, p);
        if (rel === "logs" || rel === "sessions") continue;
        const st = lstatSync(p);
        if (st.isDirectory()) walk(p);
        else out.set(p, createHash("sha256").update(readFileSync(p)).digest("hex"));
      }
    };
    walk(top);
    return out;
  }

  function changedPaths(a: Map<string, string>, b: Map<string, string>): string[] {
    const keys = new Set([...a.keys(), ...b.keys()]);
    return [...keys].filter((k) => a.get(k) !== b.get(k)).sort();
  }

  const covers = (entry: JoinReceiptEntry, path: string): boolean => path === entry.path || path.startsWith(`${entry.path}/`);

  test("the receipt is complete: the paths a join changes on disk EQUAL the dry run's receipt paths", async () => {
    makeManagedPython({ mcpPresent: true });
    writeFileSync(join(home, "installer-real-layout"), "");
    mkdirSync(join(theirs, "logs"));
    const before = snapshot(theirs);

    const dry = joinDeps();
    expect(await runHermes(joinArgs(["--dry-run", "--json"]), dry.deps)).toBe(0);
    const receiptDoc = dry.doc<JoinDryRunDocument>();
    expect(receiptDoc).toMatchObject({ ok: true, hermes_home: theirs, error: null, wont_change: ["model_settings", "whole_hermes_settings", "launchers"] });
    // A dry run writes nothing, in the home or the agent root.
    expect(changedPaths(before, snapshot(theirs))).toEqual([]);
    expect(existsSync(root)).toBe(false);

    const { deps, doc } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(0);
    const changed = changedPaths(before, snapshot(theirs));
    const onDisk = receiptDoc.receipt.filter((r) => r.kind !== "restart" && r.kind !== "mcp_package");
    // Every changed path is covered by a receipt entry...
    for (const p of changed) expect(`${relative(theirs, p)} ${onDisk.some((r) => covers(r, p))}`).toBe(`${relative(theirs, p)} true`);
    // ...and every receipt path covers a change: the two sets are EQUAL.
    const receiptPaths = [...new Set(onDisk.map((r) => r.path))].sort();
    const coveredPaths = [...new Set(changed.map((p) => onDisk.find((r) => covers(r, p))?.path ?? ""))].sort();
    expect(coveredPaths).toEqual(receiptPaths);
    // Hermes's own backups are listed, and did appear.
    expect(receiptPaths).toContain(join(theirs, "backups", "config"));
    expect(changed.some((p) => p.startsWith(join(theirs, "backups", "config")))).toBe(true);
    // The token file is listed by path and mode, never by value.
    expect(receiptDoc.receipt.find((r) => r.kind === "token_file")).toEqual({ kind: "token_file", path: tokenFilePath(theirs), mode: "0600" });
    // The applied receipt in the detach document names the same paths on a fresh home.
    const applied = doc().join;
    expect(applied?.hermes_home).toBe(theirs);
    expect([...new Set(applied?.receipt.map((r) => r.path))].sort()).toEqual(receiptPaths);
  });

  test("a dry run lists mcp_package only when mcp is not importable, and restart only when the gateway runs", async () => {
    makeManagedPython({ mcpPresent: false });
    writeFileSync(join(theirs, "gateway.pid"), JSON.stringify({ pid: 4242, kind: "hermes-gateway" }));
    const dry = joinDeps({ gatewayProbe: probe({ 4242: "/v/bin/python /v/bin/hermes gateway run" }).deps });
    expect(await runHermes(joinArgs(["--dry-run", "--json"]), dry.deps)).toBe(0);
    const d = dry.doc<JoinDryRunDocument>();
    expect(d.receipt.find((r) => r.kind === "mcp_package")).toMatchObject({ package: MCP_SDK_PIN });
    expect(d.receipt.find((r) => r.kind === "restart")).toEqual({ kind: "restart", path: theirs });
    expect(d.gateway).toEqual({ state: "running", pid: 4242, supervisor: "none", label: null });
    expect(d.restart_needed).toBe(true);
    // Nothing was installed by the dry run.
    expect(existsSync(join(home, "mcp-installed"))).toBe(false);
  });

  test("restart_needed after a join: true when the gateway runs and the channel changed; false on an identical re-run", async () => {
    makeManagedPython({ mcpPresent: true });
    writeFileSync(join(theirs, "gateway.pid"), "4242\n");
    const running = probe({ 4242: "python hermes gateway run" }).deps;
    const first = joinDeps({ gatewayProbe: running });
    expect(await runHermes(joinArgs(["--detach", "--json"]), first.deps)).toBe(0);
    const d1 = first.doc();
    expect(d1.join).toMatchObject({ restart_needed: true, gateway: { state: "running", pid: 4242 } });
    expect(d1.join?.receipt.some((r) => r.kind === "restart")).toBe(true);
    expect(d1.human_steps).toEqual([{ kind: "restart_gateway", text: `Restart your Hermes gateway (${theirs}) so it loads the Burrow channel` }]);
    const again = joinDeps({ gatewayProbe: running });
    expect(await runHermes(joinArgs(["--detach", "--json"]), again.deps)).toBe(0);
    const d2 = again.doc();
    expect(d2.join?.restart_needed).toBe(false);
    expect(d2.join?.receipt.filter((r) => r.kind !== "hermes_backups")).toEqual([]);
  });

  test("replaced .env values are saved for Remove (0600), never a token; a planted token is in no document, receipt or argv", async () => {
    makeManagedPython({ mcpPresent: true });
    // The real installer removes an old token line from .env: a saver that kept every replaced line would save it.
    writeFileSync(join(home, "installer-real-layout"), "");
    const planted = canary("planted");
    writeFileSync(
      join(theirs, ".env"),
      `SUITE_URL=wss://old.example.invalid/runtime/ws\nSUITE_RUNTIME_ID=old-rt\nBURROW_RUNTIME_TOKEN=${planted}\nOPENROUTER_API_KEY=${planted}\n`,
    );
    chmodSync(join(theirs, ".env"), 0o600);

    const dry = joinDeps();
    expect(await runHermes(joinArgs(["--dry-run", "--json"]), dry.deps)).toBe(0);
    const dryText = dry.out.join("");
    const d = JSON.parse(dryText) as JoinDryRunDocument;
    expect(d.receipt.find((r) => r.kind === "replaces_env_key")?.keys?.sort()).toEqual(["SUITE_RUNTIME_ID", "SUITE_URL"]);
    // The old token line's removal is listed by NAME.
    expect(d.receipt.find((r) => r.kind === "env_keys")?.keys).toContain("BURROW_RUNTIME_TOKEN");

    const { deps, out } = joinDeps();
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps)).toBe(0);
    const prior = join(root, ".burrow-hermes-join.json");
    expect(statSync(prior).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(prior, "utf8")) as { hermes_home: string; prior: Record<string, string>; toolset?: unknown };
    // Plus the toolset value this join wrote, which Remove unsets only while it still holds exactly that.
    expect(saved).toEqual({
      hermes_home: theirs,
      prior: { SUITE_URL: "wss://old.example.invalid/runtime/ws", SUITE_RUNTIME_ID: "old-rt" },
      toolset: [...HEADLESS_TOOLSET],
    });

    const argvs = [...stubCalls().map((c) => c.argv), ...installerCalls().map((c) => c.argv)];
    expect(
      scanTexts(
        { dry: dryText, doc: out.join(""), prior: readFileSync(prior, "utf8"), argv: JSON.stringify(argvs), stderr: stderr.join("") },
        planted,
      ),
    ).toEqual([]);
    expect(scanTexts({ dry: dryText, doc: out.join(""), argv: JSON.stringify(argvs) }, token)).toEqual([]);
  });

  test("a refused --join flag still yields one dry-run document", async () => {
    const { deps, doc } = joinDeps();
    expect(await runHermes(joinArgs(["--dry-run", "--json", "--model", "m"]), deps)).toBe(2);
    expect(doc<JoinDryRunDocument>()).toMatchObject({ ok: false, error: { code: "flag_conflict" }, receipt: [] });
  });
});

/* ------------------------------------------------------------------------- */
/* --join stage 2: restart through launchd, Remove, restore and watch skip     */
/* ------------------------------------------------------------------------- */

describe("--join stage 2: restart only under launchd, Remove reverses the join, restore and watch skip it", () => {
  const THEIR_CONFIG = [
    "# my own Hermes",
    "model:",
    "  # the provider I pay for",
    '  provider: "openrouter"',
    "  default: 'anthropic/claude-x' # pinned",
    "",
    "terminal:",
    "  backend: local",
    "",
  ].join("\n");
  const RT = "hermes-01a26be4-rt";
  let theirs: string;

  beforeEach(() => {
    theirs = join(dir, "their-hermes");
    hermesHome = theirs;
    mkdirSync(theirs, { recursive: true });
    writeFileSync(join(theirs, "config.yaml"), THEIR_CONFIG);
    writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ roundtrip: "document", backups: "on" }));
    writeFileSync(join(home, "installer-real-layout"), "");
    // The channel repo fixture carries the stub uninstaller too.
  });

  beforeAll(() => {
    copyFileSync(join(STUB_CHANNEL, "uninstall.sh"), join(channelRepo, "uninstall.sh"));
    chmodSync(join(channelRepo, "uninstall.sh"), 0o755);
    sh(["git", "add", "uninstall.sh"], channelRepo);
    sh(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "stub uninstall"], channelRepo);
    channelRef = sh(["git", "rev-parse", "HEAD"], channelRepo);
  });

  const base = (): string[] => ["--root", root, "--hermes", STUB_HERMES, "--hermes-home", theirs, "--join"];
  const joinArgs = (extra: string[] = []): string[] => [
    ...base(),
    "--burrow-url",
    "https://suite.example.invalid",
    "--runtime-id",
    RT,
    "--token-ref",
    `file:${tokenPath}`,
    ...extra,
  ];

  interface FakeLaunchd {
    deps: GatewayProbeDeps;
    kicks: string[];
  }

  /** ps and launchctl over a mutable table; a kickstart runs `onKick` (the "restarted" gateway). */
  function launchd(ps: Record<number, string>, printed: Record<string, string>, onKick: () => void = () => {}): FakeLaunchd {
    const kicks: string[] = [];
    return {
      kicks,
      deps: {
        userHome: home,
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        uid: 501,
        psArgs: async (pid) => ps[pid] ?? null,
        launchctlPrint: async (t) => (t in printed ? { exitCode: 0, stdout: printed[t] ?? "" } : { exitCode: 113, stdout: "" }),
        launchctlKickstart: async (t) => {
          kicks.push(t);
          onKick();
          return { exitCode: 0 };
        },
      },
    };
  }

  function plistFor(hermesHomeInPlist: string): string {
    const label = launchdLabelFor(theirs, home);
    const d = join(home, "Library", "LaunchAgents");
    mkdirSync(d, { recursive: true });
    writeFileSync(
      join(d, `${label}.plist`),
      `<?xml version="1.0"?>\n<plist version="1.0"><dict><key>Label</key><string>${label}</string>` +
        `<key>EnvironmentVariables</key><dict><key>HERMES_HOME</key><string>${hermesHomeInPlist}</string></dict></dict></plist>\n`,
    );
    return label;
  }

  function withNoSignals<T>(f: () => Promise<T>): Promise<{ value: T; signals: unknown[][] }> {
    const signals: unknown[][] = [];
    const orig = process.kill;
    process.kill = ((...a: unknown[]) => {
      signals.push(a);
      return true;
    }) as typeof process.kill;
    return f()
      .then((value) => ({ value, signals }))
      .finally(() => {
        process.kill = orig;
      });
  }

  function out() {
    const lines: string[] = [];
    return { lines, stdout: (t: string) => void lines.push(t), doc: <T>() => JSON.parse(lines.join("")) as T };
  }

  const GATEWAY = "/v/bin/python /v/bin/hermes gateway run";

  test("RESTART ONLY UNDER LAUNCHD", async () => {
    writeFileSync(join(theirs, "gateway.pid"), JSON.stringify({ pid: 4242 }));
    const label = launchdLabelFor(theirs, home);
    const target = `gui/501/${label}`;
    const cases: [string, () => void, Record<string, string>][] = [
      ["no_plist", () => {}, { [target]: "\tpid = 4242\n" }],
      ["home_mismatch", () => plistFor(join(dir, "someone-elses-hermes")), { [target]: "\tpid = 4242\n" }],
      ["pid_mismatch", () => plistFor(theirs), { [target]: "\tpid = 999\n" }],
    ];
    for (const [reason, setup, printed] of cases) {
      setup();
      const fake = launchd({ 4242: GATEWAY }, printed);
      const o = out();
      const { value: code, signals } = await withNoSignals(() =>
        runHermes([...base(), "--restart-gateway", "--json", "--runtime-id", RT], makeDeps({ gatewayProbe: fake.deps, stdout: o.stdout, sleep: async () => {} })),
      );
      expect(`${reason} ${code}`).toBe(`${reason} 2`);
      expect(o.doc<JoinRestartDocument>()).toMatchObject({ ok: false, restart: { outcome: "refused", reason }, error: { code: "restart_not_safe" } });
      expect(fake.kicks).toEqual([]);
      expect(signals).toEqual([]);
    }

    // POSITIVE CONTROL: all three hold. launchd restarts it (a new gateway.pid), and the channel joins.
    plistFor(theirs);
    mkdirSync(join(theirs, "logs"), { recursive: true });
    writeFileSync(join(theirs, "logs", "gateway.log"), `2026-12-12 10:00:00,000 INFO hermes_plugins.burrow_platform.hermes_burrow_channel.adapter: Burrow: joined runtime:${RT}\n`);
    const ps: Record<number, string> = { 4242: GATEWAY };
    const fake = launchd(ps, { [target]: "\tpid = 4242\n" }, () => {
      delete ps[4242];
      ps[5555] = GATEWAY;
      writeFileSync(join(theirs, "gateway.pid"), JSON.stringify({ pid: 5555 }));
      appendFileSync(join(theirs, "logs", "gateway.log"), `2026-12-12 10:05:00,000 INFO hermes_plugins.burrow_platform.hermes_burrow_channel.adapter: Burrow: joined runtime:${RT}\n`);
    });
    const o = out();
    const { value: code, signals } = await withNoSignals(() =>
      runHermes([...base(), "--restart-gateway", "--json", "--runtime-id", RT], makeDeps({ gatewayProbe: fake.deps, stdout: o.stdout, sleep: async () => {} })),
    );
    expect(code).toBe(0);
    expect(o.doc<JoinRestartDocument>()).toEqual({ contract_version: 1, ok: true, hermes_home: theirs, restart: { outcome: "restarted", new_pid: 5555 }, error: null });
    expect(fake.kicks).toEqual([target]);
    expect(signals).toEqual([]);
    // Never a Hermes restart/start/stop/install command, never --replace.
    expect(stubCalls().some((c) => c.argv[0] === "gateway")).toBe(false);
  });

  test("a restart whose old join line is the only one, or with no new pid, times out (the pre-restart log does not count)", async () => {
    writeFileSync(join(theirs, "gateway.pid"), "4242\n");
    const label = plistFor(theirs);
    const target = `gui/501/${label}`;
    mkdirSync(join(theirs, "logs"), { recursive: true });
    writeFileSync(join(theirs, "logs", "gateway.log"), `2026-12-12 10:00:00,000 INFO hermes_plugins.burrow_platform.hermes_burrow_channel.adapter: Burrow: joined runtime:${RT}\n`);
    const ps: Record<number, string> = { 4242: GATEWAY };
    const noNewPid = launchd(ps, { [target]: "\tpid = 4242\n" });
    const o1 = out();
    expect(await runHermes([...base(), "--restart-gateway", "--json", "--runtime-id", RT], makeDeps({ gatewayProbe: noNewPid.deps, stdout: o1.stdout, sleep: async () => {} }))).toBe(1);
    expect(o1.doc<JoinRestartDocument>().restart).toEqual({ outcome: "timed_out", new_pid: null, waiting_for: "new_pid" });

    const newPidNoJoin = launchd(ps, { [target]: "\tpid = 4242\n" }, () => {
      ps[6000] = GATEWAY;
      writeFileSync(join(theirs, "gateway.pid"), "6000\n");
    });
    const o2 = out();
    expect(await runHermes([...base(), "--restart-gateway", "--json", "--runtime-id", RT], makeDeps({ gatewayProbe: newPidNoJoin.deps, stdout: o2.stdout, sleep: async () => {} }))).toBe(1);
    expect(o2.doc<JoinRestartDocument>().restart).toEqual({ outcome: "timed_out", new_pid: 6000, waiting_for: "joined" });
  });

  const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
  const channelEnvNames = (): string[] => {
    const p = join(theirs, ".env");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .map((l) => /^([A-Z_]+)=/.exec(l)?.[1])
      .filter((n): n is string => n !== undefined && /^(BURROW|SUITE)_/.test(n));
  };

  async function joinNow(extraEnv: string | null = null): Promise<void> {
    makeManagedPython({ mcpPresent: true });
    if (extraEnv !== null) writeFileSync(join(theirs, ".env"), extraEnv);
    expect(await runHermes(joinArgs(["--detach", "--json"]), makeDeps({ stdout: () => {}, sleep: async () => {}, gatewayProbe: launchd({}, {}).deps }))).toBe(0);
    expect(lookupKey(parseYaml(readFileSync(join(theirs, "config.yaml"), "utf8")) as Record<string, unknown>, TOOLSET_KEY)).toEqual([...HEADLESS_TOOLSET]);
  }

  test("REMOVE RESTORES CONFIG BYTES", async () => {
    const before = sha256(readFileSync(join(theirs, "config.yaml")));
    await joinNow();
    expect(sha256(readFileSync(join(theirs, "config.yaml")))).not.toBe(before);
    const o = out();
    const code = await runHermes([...base(), "--remove", "--json"], makeDeps({ stdout: o.stdout, gatewayProbe: launchd({}, {}).deps }));
    const d = o.doc<JoinRemoveDocument>();
    expect(d.error).toBeNull();
    expect(code).toBe(0);
    expect(sha256(readFileSync(join(theirs, "config.yaml")))).toBe(before);
    expect(existsSync(tokenFilePath(theirs))).toBe(false);
    expect(channelEnvNames()).toEqual([]);
    expect(existsSync(join(theirs, "plugins", "burrow-platform"))).toBe(false);
    expect(existsSync(join(theirs, ".suite-channel"))).toBe(false);
    // The join is forgotten: no joined record, no join file.
    expect(readAgentRecordExact(makeDeps().env, root)).toBeNull();
    expect(existsSync(join(root, ".burrow-hermes-join.json"))).toBe(false);
    // Hermes's own files are left, and said so.
    expect(d.left.map((l) => l.kind)).toEqual(["mcp_package", "hermes_backups"]);
    expect(d.removed.map((r) => r.kind)).toContain("toolset");
    expect(d.restart_needed).toBe(false);
    expect(d.config).toBe("restored");
    // The uninstaller ran from the pinned checkout with --hermes-home, --hermes and --python.
    const argv = readFileSync(join(home, "uninstaller-calls", "1", "argv"), "utf8").split("\0");
    expect(argv.slice(0, 4)).toEqual(["--hermes-home", theirs, "--hermes", STUB_HERMES]);
    expect(argv[4]).toBe("--python");
  });

  test("Remove writes back the saved prior .env values and reports restart_needed while the gateway runs", async () => {
    await joinNow("SUITE_RUNTIME_ID=old-rt\nOTHER=kept\n");
    writeFileSync(join(theirs, "gateway.pid"), "4242\n");
    const o = out();
    expect(await runHermes([...base(), "--remove", "--json"], makeDeps({ stdout: o.stdout, gatewayProbe: launchd({ 4242: GATEWAY }, {}).deps }))).toBe(0);
    const d = o.doc<JoinRemoveDocument>();
    expect(d.restored_env_keys).toEqual(["SUITE_RUNTIME_ID"]);
    expect(readFileSync(join(theirs, ".env"), "utf8")).toBe("OTHER=kept\nSUITE_RUNTIME_ID=old-rt\n");
    expect(d.restart_needed).toBe(true);
    expect(d.human_steps.map((s) => s.kind)).toEqual(["restart_gateway"]);
  });

  /** Every Burrow part is gone from the home, and the join is forgotten. */
  function expectNoBurrowParts(): void {
    expect(existsSync(tokenFilePath(theirs))).toBe(false);
    expect(channelEnvNames()).toEqual([]);
    expect(existsSync(join(theirs, "plugins", "burrow-platform"))).toBe(false);
    const cfg = parseYaml(readFileSync(join(theirs, "config.yaml"), "utf8")) as Record<string, unknown>;
    expect(lookupKey(cfg, "mcp_servers.burrow")).toBeUndefined();
    expect(lookupKey(cfg, TOOLSET_KEY)).toBeUndefined();
    expect(readAgentRecordExact(makeDeps().env, root)).toBeNull();
    expect(existsSync(join(root, ".burrow-hermes-join.json"))).toBe(false);
  }

  test("REMOVE KEEPS YOUR EDITS: a model-block edit made while joined is kept, every Burrow part goes, and Remove succeeds", async () => {
    await joinNow();
    const now = readFileSync(join(theirs, "config.yaml"), "utf8");
    writeFileSync(join(theirs, "config.yaml"), now.replace("'anthropic/claude-x'", "'my-new-model'"));
    const o = out();
    expect(await runHermes([...base(), "--remove", "--json"], makeDeps({ stdout: o.stdout, gatewayProbe: launchd({}, {}).deps }))).toBe(0);
    const d = o.doc<JoinRemoveDocument>();
    expect(d).toMatchObject({ ok: true, error: null, config: "kept_your_edits" });
    expect(readFileSync(join(theirs, "config.yaml"), "utf8")).toContain("default: 'my-new-model'");
    expectNoBurrowParts();
    // A second Remove finds nothing joined and nothing of Burrow's.
  });

  test("an edit outside the model block is kept the same way", async () => {
    await joinNow();
    const now = readFileSync(join(theirs, "config.yaml"), "utf8");
    writeFileSync(join(theirs, "config.yaml"), now.replace("backend: local", "backend: docker"));
    const o = out();
    expect(await runHermes([...base(), "--remove", "--json"], makeDeps({ stdout: o.stdout, gatewayProbe: launchd({}, {}).deps }))).toBe(0);
    expect(o.doc<JoinRemoveDocument>().config).toBe("kept_your_edits");
    expect(readFileSync(join(theirs, "config.yaml"), "utf8")).toContain("backend: docker");
    expectNoBurrowParts();
  });

  test("the toolset value the join wrote, left in place, is a Burrow part: remove_incomplete", async () => {
    await joinNow();
    // A Hermes whose `config unset` silently does nothing: the toolset key (and the MCP entry) stay.
    writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ roundtrip: "document", backups: "on", unsetNoop: "on" }));
    const o = out();
    expect(await runHermes([...base(), "--remove", "--json"], makeDeps({ stdout: o.stdout, gatewayProbe: launchd({}, {}).deps }))).toBe(1);
    const d = o.doc<JoinRemoveDocument>();
    expect(d.error?.code).toBe("remove_incomplete");
    expect(d.error?.message).toContain(`still has the ${TOOLSET_KEY} value the join wrote`);
  });

  test("an edit while joined AND a Burrow part left behind: still remove_incomplete, naming what is left", async () => {
    await joinNow();
    const now = readFileSync(join(theirs, "config.yaml"), "utf8");
    writeFileSync(join(theirs, "config.yaml"), now.replace("backend: local", "backend: docker"));
    writeFileSync(join(home, "uninstaller-knob"), "keep-token\n");
    const o = out();
    expect(await runHermes([...base(), "--remove", "--json"], makeDeps({ stdout: o.stdout, gatewayProbe: launchd({}, {}).deps }))).toBe(1);
    const d = o.doc<JoinRemoveDocument>();
    expect(d.error?.code).toBe("remove_incomplete");
    expect(d.error?.message).toContain(`the token file ${tokenFilePath(theirs)} is still present`);
    expect(d.config).toBeNull();
    expect(readFileSync(join(theirs, "config.yaml"), "utf8")).toContain("backend: docker");
    // The joined record is kept, so Remove can be run again.
    expect(readAgentRecordExact(makeDeps().env, root)?.record.mode).toBe("joined");
  });

  test("RESTORE SKIPS JOINED", async () => {
    await joinNow();
    const session = `burrow-${agentNameForRoot(root)}`;
    const tmux = fakeTmux();
    const roster = serializeRoster([
      { session, command: ["tmux", "new-session", "-d", "-s", session, "/bin/true"], cwd: root, kind: "hermes", recordedAt: "2026-12-01T00:00:00Z" } as RosterEntry,
    ]);
    const written: Record<string, string> = {};
    const restore: RestoreDeps = {
      tmux: { ...tmux.deps, env: { XDG_DATA_HOME: join(home, ".local", "share") } },
      readRoster: () => roster,
      writeRoster: (p, c) => void (written[p] = c),
      now: () => new Date("2026-12-12T00:00:00Z"),
      log: () => {},
    };
    const r = await runRestore(restore, home);
    expect(r.started).toEqual([]);
    expect(r.skipped).toEqual([session]);
    expect(tmux.ran.filter((a) => a[1] === "new-session")).toEqual([]);
  });

  test("watch serves no host connection for a joined folder (positive control: the same record not joined is served)", async () => {
    await joinNow();
    const env = makeDeps().env;
    const rec = readAgentRecordExact(env, root);
    expect(rec?.record.mode).toBe("joined");
    const withAccess = (joined: boolean) => {
      const raw = JSON.parse(readFileSync(rec!.path, "utf8")) as Record<string, unknown>;
      raw.configAccess = "admins";
      if (!joined) delete raw.mode;
      else raw.mode = "joined";
      writeFileSync(rec!.path, JSON.stringify(raw));
    };
    const urlsFor = (): string[] => {
      const urls: string[] = [];
      const mgr = new HostManager({
        env,
        socket: (url) => {
          urls.push(url);
          return { readyState: 0, send: () => {}, close: () => {}, onopen: null, onclose: null, onerror: null, onmessage: null } as SocketLike;
        },
        log: () => {},
        harnessFor: () => "hermes",
        codexHomeFor: () => null,
        setTimer: () => 0,
        clearTimer: () => {},
      });
      mgr.sync();
      return urls;
    };
    withAccess(true);
    expect(urlsFor()).toEqual([]);
    withAccess(false);
    expect(urlsFor()).toHaveLength(1);
  });

  test("restart and remove failures carry scrubbed last_lines", async () => {
    // A kickstart that fails, printing a URL with userinfo.
    writeFileSync(join(theirs, "gateway.pid"), "4242\n");
    const label = plistFor(theirs);
    const target = `gui/501/${label}`;
    const fake = launchd({ 4242: GATEWAY }, { [target]: "\tpid = 4242\n" });
    fake.deps.launchctlKickstart = async () => ({ exitCode: 5, output: "Could not kickstart: see https://user:s3cretpass9@log.example.invalid/x\n" });
    const o = out();
    expect(await runHermes([...base(), "--restart-gateway", "--json", "--runtime-id", RT], makeDeps({ gatewayProbe: fake.deps, stdout: o.stdout, sleep: async () => {} }))).toBe(1);
    const r = o.doc<JoinRestartDocument>();
    expect(r.error?.code).toBe("restart_failed");
    expect(r.error?.last_lines).toEqual([`Could not kickstart: see https://•••• hidden@log.example.invalid/x`]);

    // A Remove left incomplete reports the uninstaller's last lines.
    rmSync(join(theirs, "gateway.pid"));
    await joinNow();
    writeFileSync(join(home, "uninstaller-knob"), "keep-token\n");
    const o2 = out();
    expect(await runHermes([...base(), "--remove", "--json"], makeDeps({ stdout: o2.stdout, gatewayProbe: launchd({}, {}).deps }))).toBe(1);
    const d = o2.doc<JoinRemoveDocument>();
    expect(d.error?.code).toBe("remove_incomplete");
    expect((d.error?.last_lines ?? []).some((l) => /uninstalled$/.test(l))).toBe(true);
  });

  test("a planted token never appears in any join, restart or remove output", async () => {
    const planted = canary("planted2");
    makeManagedPython({ mcpPresent: true });
    writeFileSync(join(theirs, ".env"), `BURROW_RUNTIME_TOKEN=${planted}\n`);
    const outs: string[] = [];
    const deps = () => makeDeps({ stdout: (t) => void outs.push(t), sleep: async () => {}, gatewayProbe: launchd({}, {}).deps });
    expect(await runHermes(joinArgs(["--dry-run", "--json"]), deps())).toBe(0);
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps())).toBe(0);
    expect(await runHermes([...base(), "--restart-gateway", "--json", "--runtime-id", RT], deps())).toBe(2);
    expect(await runHermes([...base(), "--remove", "--json"], deps())).toBe(0);
    const uninstallArgv = existsSync(join(home, "uninstaller-calls")) ? readdirSync(join(home, "uninstaller-calls")).map((n) => readFileSync(join(home, "uninstaller-calls", n, "argv"), "utf8")) : [];
    const argvs = JSON.stringify([...stubCalls().map((c) => c.argv), ...installerCalls().map((c) => c.argv), uninstallArgv]);
    for (const secret of [planted, token]) {
      expect(scanTexts({ outs: outs.join(""), stderr: stderr.join(""), argv: argvs }, secret)).toEqual([]);
    }
  });
});

/* ------------------------------------------------------------------------- */
/* --join trusts the runtime's owner (task 01a27a49 stage 2)                  */
/* ------------------------------------------------------------------------- */

describe("--join writes the owner's id into BURROW_TRUSTED_USER_IDS, and Remove takes it back out", () => {
  const THEIR_CONFIG = [
    "# my own Hermes",
    "model:",
    "  # the provider I pay for",
    '  provider: "openrouter"',
    "  default: 'anthropic/claude-x' # pinned",
    "",
    "terminal:",
    "  backend: local",
    "",
  ].join("\n");
  const RT = "hermes-01a27a49-rt";
  /** Core emits lower case; served upper case here so the lower-casing is exercised. */
  const OWNER = "0f5e2a8c-1b3d-4e6f-8a9b-0c1d2e3f4a5b";
  const OTHER = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
  let theirs: string;

  beforeAll(() => {
    if (!existsSync(join(channelRepo, "uninstall.sh"))) {
      copyFileSync(join(STUB_CHANNEL, "uninstall.sh"), join(channelRepo, "uninstall.sh"));
      chmodSync(join(channelRepo, "uninstall.sh"), 0o755);
      sh(["git", "add", "uninstall.sh"], channelRepo);
      sh(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "stub uninstall"], channelRepo);
      channelRef = sh(["git", "rev-parse", "HEAD"], channelRepo);
    }
  });

  beforeEach(() => {
    theirs = join(dir, "their-hermes");
    hermesHome = theirs;
    mkdirSync(theirs, { recursive: true });
    writeFileSync(join(theirs, "config.yaml"), THEIR_CONFIG);
    writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ roundtrip: "document", backups: "on" }));
    writeFileSync(join(home, "installer-real-layout"), "");
  });

  const base = (): string[] => ["--root", root, "--hermes", STUB_HERMES, "--hermes-home", theirs, "--join"];
  const joinArgs = (extra: string[] = []): string[] => [
    ...base(),
    "--burrow-url",
    "https://suite.example.invalid",
    "--runtime-id",
    RT,
    "--token-ref",
    `file:${tokenPath}`,
    ...extra,
  ];

  interface FakeCore {
    fetch: typeof fetch;
    calls: { url: string; authorization: string | null; redirect: string | undefined; hasSignal: boolean }[];
  }

  /** core's /api/runtime/self: `answer` builds the response (or throws, as a network failure does). */
  function core(answer: () => Response | Promise<Response>): FakeCore {
    const calls: FakeCore["calls"] = [];
    const f = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), authorization: headers.get("authorization"), redirect: init?.redirect, hasSignal: init?.signal !== undefined });
      return await answer();
    };
    return { fetch: f as unknown as typeof fetch, calls };
  }
  const owned = (owner: unknown = OWNER.toUpperCase()) => core(() => Response.json({ runtime_id: RT, agent_id: "a", owner_user_id: owner }));

  const noProbe: GatewayProbeDeps = {
    userHome: "/nonexistent",
    launchAgentsDir: "/nonexistent",
    uid: 501,
    psArgs: async () => null,
    launchctlPrint: async () => ({ exitCode: 113, stdout: "" }),
  };

  function collect() {
    const lines: string[] = [];
    return { lines, stdout: (t: string) => void lines.push(t), doc: <T = HermesDetachDocument>() => JSON.parse(lines.join("")) as T };
  }

  async function joinWith(c: FakeCore, extraEnv: string | null = null): Promise<{ code: number; doc: HermesDetachDocument; text: string }> {
    makeManagedPython({ mcpPresent: true });
    if (extraEnv !== null) {
      writeFileSync(join(theirs, ".env"), extraEnv);
      chmodSync(join(theirs, ".env"), 0o600);
    }
    const o = collect();
    const code = await runHermes(joinArgs(["--detach", "--json"]), makeDeps({ stdout: o.stdout, sleep: async () => {}, gatewayProbe: noProbe, fetch: c.fetch }));
    return { code, doc: o.doc(), text: o.lines.join("") };
  }

  async function removeNow(): Promise<{ code: number; doc: JoinRemoveDocument; text: string }> {
    const o = collect();
    const code = await runHermes([...base(), "--remove", "--json"], makeDeps({ stdout: o.stdout, gatewayProbe: noProbe }));
    return { code, doc: o.doc<JoinRemoveDocument>(), text: o.lines.join("") };
  }

  const envText = (): string | null => (existsSync(join(theirs, ".env")) ? readFileSync(join(theirs, ".env"), "utf8") : null);
  const envValue = (name: string): string | undefined => {
    for (const line of (envText() ?? "").split("\n")) {
      const m = /^([A-Z_]+)=(.*)$/.exec(line);
      if (m?.[1] === name) return m[2];
    }
    return undefined;
  };
  const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
  const savedRecord = () => JSON.parse(readFileSync(join(root, ".burrow-hermes-join.json"), "utf8")) as { prior: Record<string, string>; added_env?: string[] };

  test("OWNER TRUSTED: the owner's id (lower case) is written, asked once with the runtime token as the bearer, listed by NAME only", async () => {
    const c = owned();
    const { code, doc, text } = await joinWith(c);
    expect(code).toBe(0);
    expect(doc.outcome).toBe("joined");
    expect(doc.join).toMatchObject({ owner_trusted: true, owner_trust_reason: null });
    expect(envValue(TRUSTED_USER_IDS_ENV)).toBe(OWNER);
    // Only the BURROW_ name is written.
    expect(envValue("SUITE_TRUSTED_USER_IDS")).toBeUndefined();
    expect(statSync(join(theirs, ".env")).mode & 0o777).toBe(0o600);
    // One request, to the suite origin, bearer = the runtime token, no redirects followed, bounded.
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toEqual({ url: "https://suite.example.invalid/api/runtime/self", authorization: `Bearer ${token}`, redirect: "manual", hasSignal: true });
    // The receipt names the key; the owner id (the value) is in no document.
    expect(doc.join?.receipt.find((r) => r.kind === "env_keys")?.keys).toContain(TRUSTED_USER_IDS_ENV);
    expect(text).not.toContain(OWNER);
    // Recorded for Remove as a name this join ADDED.
    expect(savedRecord().added_env).toEqual([TRUSTED_USER_IDS_ENV]);
    expect(stderr.join("")).not.toContain("was not added to");
  });

  test("UNION: a pre-existing trusted id is kept and the owner is appended (the person's list is never narrowed)", async () => {
    const { code, doc } = await joinWith(owned(), `${TRUSTED_USER_IDS_ENV}=${OTHER}\nOTHER=kept\n`);
    expect(code).toBe(0);
    expect(doc.join?.owner_trusted).toBe(true);
    expect(envValue(TRUSTED_USER_IDS_ENV)).toBe(`${OTHER},${OWNER}`);
    // The person's own value is saved for Remove, as a prior value (not an added name).
    expect(savedRecord().prior[TRUSTED_USER_IDS_ENV]).toBe(OTHER);
    expect(savedRecord().added_env).toBeUndefined();
    expect(doc.join?.receipt.find((r) => r.kind === "replaces_env_key")?.keys).toContain(TRUSTED_USER_IDS_ENV);
  });

  test("an owner already in the list: nothing is written, owner_trusted true", async () => {
    const env = `${TRUSTED_USER_IDS_ENV}=${OTHER},${OWNER}\n`;
    const { code, doc } = await joinWith(owned(), env);
    expect(code).toBe(0);
    expect(doc.join).toMatchObject({ owner_trusted: true, owner_trust_reason: null });
    expect(envValue(TRUSTED_USER_IDS_ENV)).toBe(`${OTHER},${OWNER}`);
    expect(doc.join?.receipt.find((r) => r.kind === "env_keys")?.keys ?? []).not.toContain(TRUSTED_USER_IDS_ENV);
  });

  test("LEGACY: only SUITE_TRUSTED_USER_IDS set: its ids and the owner go to the BURROW_ name; the SUITE_ line is untouched", async () => {
    const { code } = await joinWith(owned(), `SUITE_TRUSTED_USER_IDS=${OTHER}\n`);
    expect(code).toBe(0);
    expect(envValue(TRUSTED_USER_IDS_ENV)).toBe(`${OTHER},${OWNER}`);
    expect(envValue("SUITE_TRUSTED_USER_IDS")).toBe(OTHER);
  });

  test("OWNER UNKNOWN: 404 / null / 401 / not a UUID / timeout each join fine, write no line, and say why on one stderr line", async () => {
    const timeout = () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    const cases: [string, FakeCore][] = [
      ["not_deployed", core(() => new Response("not found", { status: 404 }))],
      ["no_owner", owned(null)],
      ["unauthorized", core(() => Response.json({ error: "unauthorized" }, { status: 401 }))],
      ["bad_shape", owned("Owner Display Name")],
      ["unreachable", core(timeout)],
    ];
    for (const [reason, c] of cases) {
      stderr.length = 0;
      const { code, doc, text } = await joinWith(c);
      expect(`${reason} ${code}`).toBe(`${reason} 0`);
      expect(doc.join).toMatchObject({ owner_trusted: false, owner_trust_reason: reason });
      expect(envValue(TRUSTED_USER_IDS_ENV)).toBeUndefined();
      expect(c.calls).toHaveLength(1);
      const lines = stderr.join("").split("\n").filter((l) => l.includes(TRUSTED_USER_IDS_ENV));
      expect(lines).toEqual([expect.stringContaining(`(${reason})`)]);
      expect(text).not.toContain("Owner Display Name");
    }
  });

  test("fetchRuntimeOwner: a hung core times out (unreachable), a redirect is not followed, a ws URL maps to its https origin", async () => {
    const hung = (async (_u: unknown, init?: RequestInit) =>
      await new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("timed out", "TimeoutError"))))) as unknown as typeof fetch;
    expect(await fetchRuntimeOwner("https://suite.example.invalid", "t", hung, 50)).toEqual({ ok: false, reason: "unreachable" });
    const redirect = core(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.invalid/" } }));
    expect(await fetchRuntimeOwner("https://suite.example.invalid", "t", redirect.fetch)).toEqual({ ok: false, reason: "unreachable" });
    expect(redirect.calls[0]?.redirect).toBe("manual");
    const ws = owned();
    expect(await fetchRuntimeOwner("wss://suite.example.invalid/runtime/ws", "t", ws.fetch)).toEqual({ ok: true, owner: OWNER });
    expect(ws.calls[0]?.url).toBe("https://suite.example.invalid/api/runtime/self");
    expect(await fetchRuntimeOwner("https://suite.example.invalid", "t", core(() => new Response("<html>", { status: 200 })).fetch)).toEqual({ ok: false, reason: "bad_shape" });
    expect(await fetchRuntimeOwner("https://suite.example.invalid", "t", core(() => Response.json({}, { status: 500 })).fetch)).toEqual({ ok: false, reason: "unreachable" });
  });

  test("trustedUserIdsUnion keeps order, drops duplicates (any case), and refuses an unwritable entry", () => {
    expect(trustedUserIdsUnion(undefined, undefined, OWNER)).toBe(OWNER);
    expect(trustedUserIdsUnion(` ${OTHER} ,,${OTHER.toUpperCase()}`, undefined, OWNER)).toBe(`${OTHER},${OWNER}`);
    expect(trustedUserIdsUnion("", OTHER, OWNER)).toBe(`${OTHER},${OWNER}`);
    expect(trustedUserIdsUnion(OWNER.toUpperCase(), undefined, OWNER)).toBe(OWNER.toUpperCase());
    expect(trustedUserIdsUnion("a b", undefined, OWNER)).toBeNull();
  });

  test("DRY RUN plans the key by NAME, asks core exactly once, and writes nothing", async () => {
    makeManagedPython({ mcpPresent: true });
    const c = owned();
    const o = collect();
    expect(await runHermes(joinArgs(["--dry-run", "--json"]), makeDeps({ stdout: o.stdout, gatewayProbe: noProbe, fetch: c.fetch }))).toBe(0);
    const d = o.doc<JoinDryRunDocument>();
    expect(d).toMatchObject({ ok: true, owner_trusted: true, owner_trust_reason: null });
    expect(d.receipt.find((r) => r.kind === "env_keys")?.keys).toContain(TRUSTED_USER_IDS_ENV);
    expect(c.calls).toHaveLength(1);
    expect(existsSync(join(theirs, ".env"))).toBe(false);
    expect(o.lines.join("")).not.toContain(OWNER);
    // And a dry run against a core without the route plans no key and says why.
    const c404 = core(() => new Response("", { status: 404 }));
    const o2 = collect();
    expect(await runHermes(joinArgs(["--dry-run", "--json"]), makeDeps({ stdout: o2.stdout, gatewayProbe: noProbe, fetch: c404.fetch }))).toBe(0);
    const d2 = o2.doc<JoinDryRunDocument>();
    expect(d2).toMatchObject({ ok: true, owner_trusted: false, owner_trust_reason: "not_deployed" });
    expect(d2.receipt.find((r) => r.kind === "env_keys")?.keys ?? []).not.toContain(TRUSTED_USER_IDS_ENV);
    expect(c404.calls).toHaveLength(1);
  });

  test("NO TOKEN IN OUTPUT: the runtime token is in no stdout, stderr or json document of a join, a dry run, a failed lookup or Remove", async () => {
    const outs: string[] = [];
    const deps = (c: FakeCore) => makeDeps({ stdout: (t) => void outs.push(t), sleep: async () => {}, gatewayProbe: noProbe, fetch: c.fetch });
    makeManagedPython({ mcpPresent: true });
    const ok = owned();
    expect(await runHermes(joinArgs(["--dry-run", "--json"]), deps(ok))).toBe(0);
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps(ok))).toBe(0);
    const denied = core(() => new Response(`no runtime for Bearer ${token}`, { status: 401 }));
    expect(await runHermes(joinArgs(["--detach", "--json"]), deps(denied))).toBe(0);
    expect(await runHermes([...base(), "--remove", "--json"], deps(ok))).toBe(0);
    // Positive control: the token WAS used, as the bearer of each request.
    expect([...ok.calls, ...denied.calls].map((c) => c.authorization)).toEqual([`Bearer ${token}`, `Bearer ${token}`, `Bearer ${token}`]);
    expect(scanTexts({ outs: outs.join(""), stderr: stderr.join("") }, token)).toEqual([]);
  });

  test("REMOVE, key absent before the join: the trusted line is gone and .env is byte-equal to its pre-join state", async () => {
    const pre = "OTHER=kept\n";
    const { code } = await joinWith(owned(), pre);
    expect(code).toBe(0);
    expect(envValue(TRUSTED_USER_IDS_ENV)).toBe(OWNER);
    const r = await removeNow();
    expect(r.doc.error).toBeNull();
    expect(r.code).toBe(0);
    expect(envValue(TRUSTED_USER_IDS_ENV)).toBeUndefined();
    expect(envText()).toBe(pre);
    expect(r.doc.removed.find((e) => e.kind === "env_keys")?.keys).toContain(TRUSTED_USER_IDS_ENV);
    expect(r.text).not.toContain(OWNER);
  });

  test("REMOVE, no .env before the join: the .env the join created is gone again", async () => {
    const { code } = await joinWith(owned());
    expect(code).toBe(0);
    expect(envValue(TRUSTED_USER_IDS_ENV)).toBe(OWNER);
    const r = await removeNow();
    expect(r.doc.error).toBeNull();
    expect(r.code).toBe(0);
    expect(existsSync(join(theirs, ".env"))).toBe(false);
  });

  test("REMOVE RESTORES THE PRIOR TRUSTED VALUE byte for byte", async () => {
    const pre = `OTHER=kept\n${TRUSTED_USER_IDS_ENV}=${OTHER}\nLAST=1\n`;
    const { code } = await joinWith(owned(), pre);
    expect(code).toBe(0);
    expect(envValue(TRUSTED_USER_IDS_ENV)).toBe(`${OTHER},${OWNER}`);
    const r = await removeNow();
    expect(r.doc.error).toBeNull();
    expect(r.code).toBe(0);
    expect(r.doc.restored_env_keys).toContain(TRUSTED_USER_IDS_ENV);
    expect(sha256(envText() ?? "")).toBe(sha256(pre));
  });

  test("a trusted list the person set themselves, untouched by the join (owner unknown), survives Remove", async () => {
    const pre = `${TRUSTED_USER_IDS_ENV}=${OTHER}\n`;
    const { code } = await joinWith(core(() => new Response("", { status: 404 })), pre);
    expect(code).toBe(0);
    const r = await removeNow();
    expect(r.doc.error).toBeNull();
    expect(r.code).toBe(0);
    expect(envText()).toBe(pre);
    expect(r.doc.removed.find((e) => e.kind === "env_keys")?.keys ?? []).not.toContain(TRUSTED_USER_IDS_ENV);
  });

  test("config.yaml: the model block is unchanged by the join, and the whole file is back after Remove", async () => {
    const before = readFileSync(join(theirs, "config.yaml"));
    const { code } = await joinWith(owned());
    expect(code).toBe(0);
    const joined = readFileSync(join(theirs, "config.yaml"), "utf8");
    expect(joined).not.toBe(before.toString());
    expect(modelBlockSha(joined)).toBe(modelBlockSha(before.toString()));
    const r = await removeNow();
    expect(r.code).toBe(0);
    expect(r.doc.config).toBe("restored");
    expect(sha256(readFileSync(join(theirs, "config.yaml")))).toBe(sha256(before));
  });

  test("the JOIN GUARD still restores with the owner known, and no trust line is written", async () => {
    const before = readFileSync(join(theirs, "config.yaml"));
    writeFileSync(join(home, "hermes-stub-knobs.json"), JSON.stringify({ roundtrip: "document", backups: "on", textRegex: [["'anthropic/claude-x'", "", "'someone-elses-model'"]] }));
    const { code, doc } = await joinWith(owned());
    expect(code).toBe(1);
    expect(doc.error?.code).toBe("model_block_changed");
    expect(readFileSync(join(theirs, "config.yaml")).equals(before)).toBe(true);
    expect(envValue(TRUSTED_USER_IDS_ENV)).toBeUndefined();
  });
});

/* ------------------------------------------------------------------------- */
/* Stage 3 (01a26be4): no launcher clobbered; scrubbed last lines              */
/* ------------------------------------------------------------------------- */

describe("a separate copy never replaces a launcher; child failures carry scrubbed last lines", () => {
  /** An env whose PATH holds no hermes, so --install-hermes would run the upstream installer. */
  function noHermesEnv(): Record<string, string> {
    const env = baseEnv();
    env.PATH = `${bin}:${BUN_DIR}:/usr/bin:/bin`;
    return env;
  }
  function installArgs(): string[] {
    const a = stampArgs(["--install-hermes"]);
    a.splice(a.indexOf("--hermes"), 2);
    return a;
  }

  test("LAUNCHER NEVER REPLACED", async () => {
    const localBin = join(home, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    const launcher = join(localBin, "hermes");
    writeFileSync(launcher, "#!/bin/sh\nexec /somewhere/else/hermes \"$@\"\n");
    chmodSync(launcher, 0o755);
    const before = { bytes: readFileSync(launcher), ino: statSync(launcher).ino, mtime: statSync(launcher).mtimeMs };
    const env = noHermesEnv();
    const { result, exitCode } = await stamp(installArgs(), makeDeps({}, env));
    expect(exitCode).toBe(2);
    expect(result.error).toMatchObject({ code: "launcher_exists", paths: [launcher] });
    // The installer was never invoked, nothing was fetched or cached, and the launcher is untouched.
    expect(existsSync(join(home, "upstream-installer.argv"))).toBe(false);
    expect(existsSync(join(home, ".local", "share", "burrow", "hermes-agent"))).toBe(false);
    expect(readFileSync(launcher).equals(before.bytes)).toBe(true);
    expect(statSync(launcher).ino).toBe(before.ino);
    expect(statSync(launcher).mtimeMs).toBe(before.mtime);
    expect(readdirSync(localBin)).toEqual(["hermes"]);

    // hermes-agent or hermes-acp alone blocks too.
    rmSync(launcher);
    writeFileSync(join(localBin, "hermes-acp"), "#!/bin/sh\n");
    const second = await stamp(installArgs(), makeDeps({}, env));
    expect(second.result.error).toMatchObject({ code: "launcher_exists", paths: [join(localBin, "hermes-acp")] });

    // POSITIVE CONTROL: with no launcher, the same command runs the installer.
    rmSync(join(localBin, "hermes-acp"));
    makeManagedPython();
    await stamp(installArgs(), makeDeps({}, env));
    expect(existsSync(join(home, "upstream-installer.argv"))).toBe(true);
    expect(existsSync(join(home, ".local", "share", "burrow", "hermes-agent"))).toBe(true);
  });

  test("the detach document carries launcher_exists with its paths", async () => {
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(join(home, ".local", "bin", "hermes-agent"), "x");
    const outs: string[] = [];
    const code = await runHermes([...installArgs(), "--detach", "--json"], makeDeps({ stdout: (t) => void outs.push(t), sleep: async () => {} }, noHermesEnv()));
    expect(code).toBe(2);
    const d = JSON.parse(outs.join("")) as HermesDetachDocument;
    expect(d.error).toMatchObject({ code: "launcher_exists", paths: [join(home, ".local", "bin", "hermes-agent")] });
  });

  test("a failing installer whose output holds the planted token: last_lines shows •••• hidden and zero token occurrences", async () => {
    makeManagedPython();
    const security = join(bin, "security");
    writeFileSync(security, `#!/usr/bin/env bash\nprintf '%s\\n' ${JSON.stringify(token)}\n`);
    chmodSync(security, 0o755);
    writeFileSync(join(home, "installer-knob"), "fail-leak\n");
    const args = stampArgs(["--detach", "--json"]);
    args.splice(args.indexOf("--token-ref"), 2, "--token-ref", "keychain:RUNTIME_TOKEN.hermes", "--keychain-service", "suite-test");
    const outs: string[] = [];
    const code = await runHermes(args, makeDeps({ stdout: (t) => void outs.push(t), sleep: async () => {}, resolve: { platform: "darwin", securityBin: security } }));
    expect(code).toBe(1);
    const text = outs.join("");
    const d = JSON.parse(text) as HermesDetachDocument;
    expect(d.error?.code).toBe("channel_install_failed");
    const lines = d.error?.last_lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(lines.some((l) => l.includes("•••• hidden"))).toBe(true);
    expect(lines.some((l) => l.includes("burrow.example.invalid") && !l.includes("hunter2pass"))).toBe(true);
    expect(scanTexts({ doc: text, stderr: stderr.join("") }, token)).toEqual([]);
    expect(text.includes("hunter2pass")).toBe(false);
  });
});
