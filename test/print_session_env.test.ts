/**
 * A `burrow claude -p` run from INSIDE an agent's pane must not touch that
 * agent's channel file (task 01a23862 stage 2).
 *
 * The pane carries BURROW_SESSION=<agent> (tmux.ts newSessionArgv `-e`). A
 * `-p` child inherited it, so the channel its Claude starts would write the
 * agent's `<session>.channel.json`, and once that short-lived channel exited
 * the agent's row read `unknown`. The fake `claude` here does what Claude Code
 * does with the channel entry: it starts `burrow channel-run -- <server>` with
 * the environment it was given.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanupCleanEnvs, createCleanEnv, type CleanEnv } from "./clean-env/fixture.ts";

afterEach(() => cleanupCleanEnvs());

const CLI = resolve(import.meta.dir, "..", "src", "cli.ts");
const FAKE = resolve(import.meta.dir, "fixtures", "fake_channel_server.ts");
const AGENT = "burrow-agent-x";
const P = "[suite-client 2026-12-02T20:00:00.000Z] ";

function machine(): CleanEnv {
  const fx = createCleanEnv({ label: "print-env" });
  fx.env.TMUX_TMPDIR = resolve(fx.root, "tmux");
  mkdirSync(fx.env.TMUX_TMPDIR, { recursive: true });
  // `claude`: starts the channel the way Claude Code starts its stdio MCP server, inheriting its env.
  const bun = JSON.stringify(process.execPath);
  writeFileSync(
    resolve(fx.bin, "claude"),
    `#!/bin/sh\nexec ${bun} ${JSON.stringify(CLI)} channel-run -- ${bun} ${JSON.stringify(FAKE)} </dev/null\n`,
    { mode: 0o755 },
  );
  return fx;
}

const channelFile = (fx: CleanEnv, key: string) => resolve(fx.home, ".local", "state", "burrow", "sessions", `${key}.channel.json`);

function agentFile(fx: CleanEnv): string {
  const path = channelFile(fx, AGENT);
  mkdirSync(resolve(path, ".."), { recursive: true, mode: 0o700 });
  const text = `${JSON.stringify({ version: 1, state: "joined", since: "2026-12-02T19:00:00.000Z", attempts_since_join: 0, channel_pid: process.pid, updated_at: "2026-12-02T19:00:00.000Z" })}\n`;
  writeFileSync(path, text, { mode: 0o600 });
  return text;
}

const lines = JSON.stringify([`${P}connecting to ws://127.0.0.1/runtime/ws (attempt 1)`, `${P}socket error: [object Event]`, `${P}socket closed (code=1006 reason=n/a)`]);

describe("burrow claude -p inside an agent's pane", () => {
  test("the agent's channel file is untouched", () => {
    const fx = machine();
    const before = agentFile(fx);
    const env = { ...fx.env, BURROW_SESSION: AGENT, FAKE_CHANNEL_LINES: lines } as Record<string, string>;
    const p = Bun.spawnSync([process.execPath, CLI, "claude", "-p", "hello"], { cwd: fx.root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect(readFileSync(channelFile(fx, AGENT), "utf8")).toBe(before);
  });

  test("positive control: the same fake claude, run with BURROW_SESSION, does write that session's file", () => {
    const fx = machine();
    const env = { ...fx.env, BURROW_SESSION: "burrow-control", FAKE_CHANNEL_LINES: lines } as Record<string, string>;
    const p = Bun.spawnSync([resolve(fx.bin, "claude")], { cwd: fx.root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect(existsSync(channelFile(fx, "burrow-control"))).toBe(true);
    expect(JSON.parse(readFileSync(channelFile(fx, "burrow-control"), "utf8")).state).toBe("closed");
  });
});
