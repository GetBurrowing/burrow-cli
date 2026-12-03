/**
 * `suite claude` owns Claude Code's wiring to the install: the channel plugin
 * checkout, CLAUDE.md and both MCP entries — done lazily, from what `suite
 * init` saved, registering only what is missing or stale, without asking for
 * credentials again. And on a machine with nothing saved, it asks the init
 * questions itself instead of refusing.
 *
 * Every value here is invented. The repository is public.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { runClaude, type ClaudeDeps } from "../src/commands/claude.ts";
import { channelState, legacyAliases, needsRegistration } from "../src/claude_wiring.ts";
import {
  CHANNEL_SERVER,
  CLAUDE_CODE_CHANNEL_REF,
  TOOLS_SERVER,
  channelWsUrl,
  defaultCheckout,
  runInit,
  toolsHttpUrl,
} from "../src/commands/init.ts";
import {
  agentConfigPath,
  agentCredentialsPath,
  readAgentConnection,
  readAgentSecrets,
  writeAgentConnection,
} from "../src/agent_connections.ts";
import { emptyConfig } from "../src/config.ts";
import { createStore, spawnWithSecrets, type Prompter } from "../src/secrets.ts";
import type { RunResult, TmuxDeps } from "../src/tmux.ts";
import { cleanupCleanEnvs, createCleanEnv, stubsFor, useWritingClaude, type CleanEnv } from "./clean-env/fixture.ts";

const SUITE_URL = "https://suite.example.invalid";
const RUNTIME_ID = "runtime_00000000-0000-0000-0000-000000000000";
const TOKEN = "tok_fixture_0000000000000000000000000000";

afterEach(cleanupCleanEnvs);

/** A prompter that answers from a script, and records every question. */
function scripted(answers: string[]): Prompter & { asked: string[] } {
  const q = [...answers];
  const asked: string[] = [];
  return {
    asked,
    ask: async (question) => (asked.push(question), q.shift() ?? ""),
    askSecret: async (question) => (asked.push(question), q.shift() ?? ""),
    say: () => {},
  };
}

/** A prompter that FAILS the test the moment anything is asked. */
function mute(): Prompter & { asked: string[] } {
  const asked: string[] = [];
  const refuse = async (question: string): Promise<string> => {
    asked.push(question);
    throw new Error(`prompted unexpectedly: ${question}`);
  };
  return { asked, ask: refuse, askSecret: refuse, say: () => {} };
}

function machine(): CleanEnv {
  const fx = createCleanEnv({ label: "wiring", bodies: stubsFor(["git", "bun", "claude", "tmux"]) });
  const list = resolve(fx.root, "mcp-list.txt");
  writeFileSync(
    list,
    `${CHANNEL_SERVER}: bun /x/src/index.ts - ✔ Connected\n${TOOLS_SERVER}: ${SUITE_URL}/mcp (HTTP) - ✔ Connected\n`,
  );
  fx.env.STUB_MCP_LIST = list;
  return fx;
}

/** `suite init`, for real, on the scratch machine — what the user ran first. */
async function init(fx: CleanEnv): Promise<void> {
  const store = createStore();
  await runInit({
    env: fx.env,
    prompter: scripted([SUITE_URL, RUNTIME_ID, TOKEN, ""]),
    store,
    platform: "linux",
    isTTY: false,
    cwd: fx.root,
    out: () => {},
    run: (argv, opts) => spawnWithSecrets(argv, store, { ...opts, env: fx.env }),
  });
}

const noTmux: TmuxDeps = {
  env: {},
  which: (name) => (name === "claude" ? "/fixture/bin/claude" : null),
  run: async (): Promise<RunResult> => ({ exitCode: 0, stdout: "", stderr: "" }),
};

/** `suite claude -p …` deps on the scratch machine: real wiring, faked launch. */
function claudeDeps(fx: CleanEnv, prompter: Prompter, canPrompt = true): ClaudeDeps & { execed: string[][]; errLines: string[] } {
  const store = createStore();
  const execed: string[][] = [];
  const errLines: string[] = [];
  const deps: ClaudeDeps & { execed: string[][]; errLines: string[] } = {
    execed,
    errLines,
    tmux: noTmux,
    env: fx.env,
    cwd: fx.root,
    store,
    config: emptyConfig(),
    statePath: resolve(fx.root, "state.json"),
    color: false,
    platform: "linux",
    prompter,
    sleep: async () => {},
    out: () => {},
    err: (l) => void errLines.push(l),
    exec: async (argv) => {
      execed.push(argv);
      return 0;
    },
    wiring: {
      run: (argv, opts) => spawnWithSecrets(argv, store, { ...opts, env: fx.env }),
      isTTY: false,
      canPrompt,
    },
  };
  return deps;
}

function adds(fx: CleanEnv): string[][] {
  return fx
    .log()
    .map((l) => l.split("\t"))
    .filter((p) => p[0] === "claude" && p[1] === "mcp" && p[2] === "add");
}

/** Claude Code's own record of this folder's entries, as `claude mcp add -s local` writes it. */
function writeClaudeJson(fx: CleanEnv, servers: Record<string, unknown>): void {
  writeFileSync(
    resolve(fx.home, ".claude.json"),
    JSON.stringify({ projects: { [fx.root]: { mcpServers: servers } } }),
    { mode: 0o600 },
  );
}

function currentChannel(fx: CleanEnv): unknown {
  return {
    type: "stdio",
    // 0.26.0: the channel runs through `burrow channel-run` (init.ts channelCommand).
    // 0.26.1: through a burrow that EXISTS (a dead command is stale): the fixture's.
    command: resolve(fx.bin, "burrow"),
    args: ["channel-run", "--", "bun", resolve(defaultCheckout(fx.env), "src", "index.ts")],
    env: {
      SUITE_URL: channelWsUrl(SUITE_URL),
      SUITE_RUNTIME_ID: RUNTIME_ID,
      SUITE_TOKEN: TOKEN,
      SUITE_ALLOW_PERMISSION_RELAY: "0",
    },
  };
}

function currentTools(): unknown {
  return { type: "http", url: toolsHttpUrl(SUITE_URL), headers: { Authorization: `Bearer ${TOKEN}` } };
}

/** This folder's saved runtime id and token, from its own record (agent_connections.ts). */
function savedRuntime(fx: CleanEnv): string | undefined {
  return readAgentConnection(fx.env, fx.root).connection?.record.runtimeId;
}
function savedToken(fx: CleanEnv): string | undefined {
  return readAgentSecrets(fx.env, fx.root)?.token;
}

describe("init saves the connection where every harness can read it", () => {
  test("the token is in this folder's 0600 credentials file, never in its record", async () => {
    const fx = machine();
    await init(fx);
    const path = agentCredentialsPath(fx.env, fx.root);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(savedToken(fx)).toBe(TOKEN);
    const config = await Bun.file(agentConfigPath(fx.env, fx.root)).text();
    expect(config).toContain(RUNTIME_ID);
    expect(config).not.toContain(TOKEN);
    // And the legacy machine-level files are not written at all.
    expect(existsSync(resolve(fx.home, ".config/suite/config.json"))).toBe(false);
    expect(existsSync(resolve(fx.home, ".config/suite/credentials.json"))).toBe(false);
  });
});

describe("burrow claude wires this folder from the saved connection", () => {
  test("init → claude: registers ONLY the missing entry, with the saved token, asking nothing", async () => {
    const fx = machine();
    useWritingClaude(fx);
    await init(fx);
    // The channel entry is already current; the tools entry is missing.
    writeClaudeJson(fx, { [CHANNEL_SERVER]: currentChannel(fx) });
    const prompter = mute();
    const deps = claudeDeps(fx, prompter);

    const code = await runClaude(deps, { userArgs: ["-p", "hello"], force: false });

    expect(prompter.asked).toEqual([]);
    expect(code).toBe(0);
    const added = adds(fx);
    expect(added.map((a) => a[3])).toEqual([TOOLS_SERVER]);
    // From the saved credentials, not a prompt: the bearer is init's token.
    expect(added[0]).toContain(`Authorization: Bearer ${TOKEN}`);
    expect(added[0]?.[added[0].indexOf("-s") + 1]).toBe("local");
    // Then it launched.
    expect(deps.execed).toHaveLength(1);
    expect(deps.execed[0]?.[0]).toBe("claude");
  });

  test("a fully wired folder runs no git, no bun install and no claude mcp at all", async () => {
    const fx = machine();
    await init(fx);
    const checkout = defaultCheckout(fx.env);
    mkdirSync(resolve(checkout, ".git"), { recursive: true });
    mkdirSync(resolve(checkout, "src"), { recursive: true });
    mkdirSync(resolve(checkout, "node_modules"), { recursive: true });
    writeFileSync(resolve(checkout, "src/index.ts"), "");
    // At the pin, read from the file: the at-pin path runs no git at all.
    writeFileSync(resolve(checkout, ".git/HEAD"), `${CLAUDE_CODE_CHANNEL_REF}\n`);
    writeFileSync(resolve(fx.root, "CLAUDE.md"), "# mine\n@SUITE_CONVENTIONS.md\n");
    writeClaudeJson(fx, { [CHANNEL_SERVER]: currentChannel(fx), [TOOLS_SERVER]: currentTools() });
    const before = fx.log().length;
    const deps = claudeDeps(fx, mute());

    expect(await runClaude(deps, { userArgs: ["-p", "hello"], force: false })).toBe(0);

    const after = fx.log().slice(before);
    expect(after.filter((l) => l.startsWith("git\t") || l.startsWith("bun\t") || l.startsWith("claude\tmcp"))).toEqual(
      [],
    );
    expect(deps.execed).toHaveLength(1);
  });

  test("a rotated token (re-run init) makes both entries stale, and both are rewritten", async () => {
    const fx = machine();
    await init(fx);
    writeClaudeJson(fx, { [CHANNEL_SERVER]: currentChannel(fx), [TOOLS_SERVER]: currentTools() });
    // The operator re-runs init with a new token.
    const rotated = "tok_fixture_rotated_00000000000000000000";
    const store = createStore();
    await runInit({
      env: fx.env,
      prompter: scripted(["", "", rotated, ""]),
      store,
      platform: "linux",
      isTTY: false,
      cwd: fx.root,
      out: () => {},
      run: (argv, opts) => spawnWithSecrets(argv, store, { ...opts, env: fx.env }),
    });
    const deps = claudeDeps(fx, mute());

    expect(await runClaude(deps, { userArgs: ["-p", "x"], force: false })).toBe(0);

    const added = adds(fx);
    expect(added.map((a) => a[3]).sort()).toEqual([CHANNEL_SERVER, TOOLS_SERVER].sort());
    expect(added.find((a) => a[3] === CHANNEL_SERVER)).toContain(`BURROW_TOKEN=${rotated}`);
  });
});

describe("no saved connection: burrow claude asks the init questions itself", () => {
  test("claude straight away: prompts url, runtime id, token; saves them; wires; launches", async () => {
    const fx = machine();
    expect(readAgentConnection(fx.env, fx.root).connection).toBeNull();
    const prompter = scripted([SUITE_URL, RUNTIME_ID, TOKEN, ""]);
    const deps = claudeDeps(fx, prompter);

    const code = await runClaude(deps, { userArgs: ["-p", "hello"], force: false });

    expect(code).toBe(0);
    expect(prompter.asked.some((q) => q.startsWith("burrow url"))).toBe(true);
    expect(prompter.asked.some((q) => q.startsWith("runtime id"))).toBe(true);
    expect(prompter.asked.some((q) => q.startsWith("token"))).toBe(true);
    // Never the old refusal.
    expect(deps.errLines.join("\n")).not.toContain("run burrow init first");
    // Saved, so the next harness (or the next launch) asks nothing.
    expect(savedRuntime(fx)).toBe(RUNTIME_ID);
    expect(savedToken(fx)).toBe(TOKEN);
    // Wired: plugin cloned, CLAUDE.md written, both entries registered.
    expect(fx.log().some((l) => l.startsWith("git\tclone"))).toBe(true);
    expect(existsSync(resolve(fx.root, "CLAUDE.md"))).toBe(true);
    expect(adds(fx).map((a) => a[3]).sort()).toEqual([CHANNEL_SERVER, TOOLS_SERVER].sort());
    expect(deps.execed).toHaveLength(1);
  });

  test("off a terminal there is nobody to ask: it says so and launches Claude unwired, as before", async () => {
    const fx = machine();
    const prompter = mute();
    const deps = claudeDeps(fx, prompter, false);

    expect(await runClaude(deps, { userArgs: ["-p", "x"], force: false })).toBe(0);

    expect(prompter.asked).toEqual([]);
    expect(adds(fx)).toEqual([]);
    expect(deps.errLines.join("\n")).toContain("not connected to a Burrow install");
    expect(deps.errLines.join("\n")).toContain("burrow init");
    expect(deps.errLines.join("\n")).toContain(`burrow init\` in ${fx.root}`);
    expect(deps.execed).toHaveLength(1);
  });

  test("off a terminal, a record with no saved token says which folder needs its token, and launches unwired", async () => {
    const fx = machine();
    writeAgentConnection(fx.env, fx.root, { suiteUrl: SUITE_URL, runtimeId: RUNTIME_ID, headerNames: [] }, { token: "", headers: {} });
    const prompter = mute();
    const deps = claudeDeps(fx, prompter, false);

    expect(await runClaude(deps, { userArgs: ["-p", "x"], force: false })).toBe(0);

    expect(prompter.asked).toEqual([]);
    expect(adds(fx)).toEqual([]);
    const err = deps.errLines.join("\n");
    expect(err).toContain(`the Claude MCP entries for ${fx.root} need writing`);
    expect(err).toContain(`burrow init\` in ${fx.root}`);
    expect(err).not.toContain("this folder");
    expect(deps.execed).toHaveLength(1);
  });

  test("a folder whose record has no saved token is asked for the token only, once", async () => {
    const fx = machine();
    // A record with an empty secrets file: the folder is identified, the token is not saved.
    writeAgentConnection(fx.env, fx.root, { suiteUrl: SUITE_URL, runtimeId: RUNTIME_ID, headerNames: [] }, { token: "", headers: {} });
    const prompter = scripted([TOKEN, ""]);
    const deps = claudeDeps(fx, prompter);

    expect(await runClaude(deps, { userArgs: ["-p", "x"], force: false })).toBe(0);

    expect(prompter.asked.some((q) => q.startsWith("burrow url"))).toBe(false);
    expect(prompter.asked.some((q) => q.startsWith("runtime id"))).toBe(false);
    expect(prompter.asked.some((q) => q.startsWith("token"))).toBe(true);
    expect(savedToken(fx)).toBe(TOKEN);
  });
});

describe("re-running init", () => {
  test("a blank token answer keeps the saved token instead of erasing it", async () => {
    const fx = machine();
    await init(fx);
    const store = createStore();
    await runInit({
      env: fx.env,
      prompter: scripted(["", "", "", ""]),
      store,
      platform: "linux",
      isTTY: false,
      cwd: fx.root,
      out: () => {},
      run: (argv, opts) => spawnWithSecrets(argv, store, { ...opts, env: fx.env }),
    });
    expect(savedToken(fx)).toBe(TOKEN);
    expect(readAgentConnection(fx.env, fx.root).connection?.record.suiteUrl).toBe(SUITE_URL);
  });
});

describe("channel staleness reads both generations (01a14b9f stage 3)", () => {
  const want = {
    suiteUrl: SUITE_URL,
    runtimeId: RUNTIME_ID,
    indexPath: "/x/src/index.ts",
    selfBinary: "/x/bin/burrow",
    tokenLiteral: TOKEN,
    headers: [],
  };
  const entry = (env: Record<string, string>) => ({
    type: "stdio",
    command: "/x/bin/burrow",
    args: ["channel-run", "--", "bun", "/x/src/index.ts"],
    env,
  });
  /** The fixture command `/x/bin/burrow` is treated as existing: these cases are about the env names. */
  const exists = () => true;
  const suiteOnly = { SUITE_URL: channelWsUrl(SUITE_URL), SUITE_RUNTIME_ID: RUNTIME_ID, SUITE_TOKEN: TOKEN };
  const burrowOnly = { BURROW_URL: channelWsUrl(SUITE_URL), BURROW_RUNTIME_ID: RUNTIME_ID, BURROW_TOKEN: TOKEN };

  test("a 0.7.3 entry carrying only SUITE_* with current values is CURRENT, not stale", () => {
    expect(channelState(entry(suiteOnly), want, exists)).toBe("current");
  });

  test("an entry carrying both, agreeing, is current; BURROW_* alone is current", () => {
    expect(channelState(entry({ ...suiteOnly, ...burrowOnly }), want, exists)).toBe("current");
    expect(channelState(entry(burrowOnly), want, exists)).toBe("current");
  });

  test("BURROW_* right but SUITE_* wrong is STALE: the pinned plugin reads SUITE_*, so it runs on the wrong half", () => {
    expect(channelState(entry({ ...burrowOnly, SUITE_URL: "wss://old.example.invalid/socket", SUITE_RUNTIME_ID: RUNTIME_ID, SUITE_TOKEN: TOKEN }), want)).toBe(
      "stale",
    );
    expect(channelState(entry({ ...suiteOnly, BURROW_RUNTIME_ID: "rt-other" }), want)).toBe("stale");
  });

  test("a stale SUITE-only entry is still stale", () => {
    expect(channelState(entry({ ...suiteOnly, SUITE_RUNTIME_ID: "rt-other" }), want)).toBe("stale");
  });

  test("a legacy alias makes registration run even when both entries are current", () => {
    const fx = machine();
    writeFileSync(
      resolve(fx.home, ".claude.json"),
      JSON.stringify({ mcpServers: { suite: { type: "http", url: "https://old.example.invalid/mcp" } }, projects: {} }),
    );
    expect(legacyAliases(fx.env, fx.root)).toEqual(["user:suite"]);
    expect(needsRegistration({ channel: "current", tools: "current", want, legacy: ["user:suite"] })).toBe(true);
    expect(needsRegistration({ channel: "current", tools: "current", want, legacy: [] })).toBe(false);
  });
});
