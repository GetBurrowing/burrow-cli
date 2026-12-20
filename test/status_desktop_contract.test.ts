/**
 * `status --json`: the desktop app's fields, added under contract_version 1
 * in 0.24.0 (01a22e1d stage 1). Additive only:
 *
 *   connection.token_ref, connection.token_at_rest,
 *   watchdog {installed, loaded},
 *   agents[].token_at_rest, agents[].token_in_child_env
 *
 * The token fields are METADATA. Every test that plants a token checks the
 * rendered document for it, in every encoding leak-scan knows.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atRestOf, parseClaudeJson, tokenFields, type InventorySource } from "../src/agent_inventory.ts";
import { canonicalDir, readAgentConnection, writeAgentConnection, writeAgentRecord } from "../src/agent_connections.ts";
import { liveInventorySource } from "../src/commands/doctor.ts";
import { CHANNEL_SERVER, TOOLS_SERVER, claudeJsonPath } from "../src/commands/init.ts";
import {
  AGENT_FIELDS,
  CONNECTION_FIELDS,
  STATUS_FIELDS,
  liveWatchdogState,
  renderStatusDocument,
  statusDocument,
  watchdogUnitPath,
} from "../src/commands/status.ts";
import { watcherProbeArgv } from "../src/supervisor.ts";
import { canary, scanTexts } from "./leak-scan.ts";

describe("the status contract carries the desktop fields", () => {
  test("STATUS CONTRACT: field lists, in order, with the four 0.24.0 additions", () => {
    expect([...STATUS_FIELDS]).toEqual(["contract_version", "suite_version", "connection", "legacy_connection", "watchdog", "remote_terminal", "agents"]);
    expect([...CONNECTION_FIELDS]).toEqual(["dir", "suite_url", "runtime_id", "token_ref", "token_at_rest"]);
    // 0.24.0's two, then 0.28.0's token_source, appended (additive).
    expect(AGENT_FIELDS.slice(-3)).toEqual(["token_at_rest", "token_in_child_env", "token_source"]);
  });

  test("STATUS CONTRACT: a rendered document carries every new field, typed", async () => {
    const record = {
      dir: "/fixture/a",
      suiteUrl: "https://one.example.invalid",
      runtimeId: "rt-a",
      headerNames: [],
      tokenRef: "keychain:RUNTIME_TOKEN.rt-a",
      keychainService: "burrow-cli-test",
    };
    const doc = await statusDocument({
      source: { records: [{ record, path: "/p" }], roster: [], claudeJson: { projects: {}, userScope: [] }, sessionNaming: "cwd", readFile: () => null },
      connection: { record, path: "/p" },
      legacy: null,
      detect: async () => "none",
      watchdog: async () => ({ installed: true, loaded: false }),
    });
    const parsed = JSON.parse(renderStatusDocument(doc)) as Record<string, any>;
    expect(Object.keys(parsed)).toEqual([...STATUS_FIELDS]);
    expect(parsed.contract_version).toBe(1);
    expect(parsed.connection).toEqual({
      dir: "/fixture/a",
      suite_url: "https://one.example.invalid",
      runtime_id: "rt-a",
      token_ref: "keychain:RUNTIME_TOKEN.rt-a",
      token_at_rest: "keychain",
    });
    expect(Object.keys(parsed.connection)).toEqual([...CONNECTION_FIELDS]);
    expect(parsed.watchdog).toEqual({ installed: true, loaded: false, running: false });
    const row = (parsed.agents as Array<Record<string, unknown>>)[0] ?? {};
    expect(Object.keys(row)).toEqual([...AGENT_FIELDS]);
    expect(row.token_at_rest).toBe("keychain");
    expect(row.token_in_child_env).toBe(false);
  });

  test("no record for the folder: connection stays null (additive: never retyped); watchdog defaults to false/false", async () => {
    const doc = await statusDocument({
      source: { records: [], roster: [], claudeJson: { projects: {}, userScope: [] }, sessionNaming: "cwd", readFile: () => null },
      connection: null,
      legacy: null,
      detect: async () => "none",
    });
    const parsed = JSON.parse(renderStatusDocument(doc)) as Record<string, any>;
    expect(parsed.connection).toBeNull();
    expect(parsed.watchdog).toEqual({ installed: false, loaded: false, running: false });
  });
});

describe("token_at_rest and token_in_child_env, by kind", () => {
  test("atRestOf classifies by shape only", () => {
    expect(atRestOf(undefined)).toBe("none");
    expect(atRestOf("")).toBe("none");
    expect(atRestOf("keychain:x")).toBe("keychain");
    expect(atRestOf("file:/x")).toBe("file");
    expect(atRestOf("${BURROW_RUNTIME_TOKEN}")).toBe("env");
    expect(atRestOf(canary("lit"))).toBe("inline");
  });

  const rec = (extra: Record<string, string> = {}) => ({ dir: "/d", suiteUrl: "https://x.example.invalid", runtimeId: "rt", headerNames: [], ...extra });

  test("the table", () => {
    const literalEntry = { runtimeId: "rt", channelUrl: null, toolsUrl: null, tokenAtRest: "inline" as const };
    const envEntry = { runtimeId: "rt", channelUrl: null, toolsUrl: null, tokenAtRest: "env" as const };
    const bareEntry = { runtimeId: "rt", channelUrl: null, toolsUrl: null };
    const ref = rec({ tokenRef: "keychain:RUNTIME_TOKEN.rt", keychainService: "s" });
    // Claude: its channel entry decides; the value in the entry's env reaches the channel child.
    expect(tokenFields("claude", ref, false, literalEntry, null)).toEqual({ token_at_rest: "inline", token_in_child_env: true, token_source: "inline" });
    expect(tokenFields("claude", ref, false, envEntry, null)).toEqual({ token_at_rest: "env", token_in_child_env: true, token_source: "env" });
    expect(tokenFields("claude", ref, false, bareEntry, null)).toEqual({ token_at_rest: "keychain", token_in_child_env: false, token_source: "keychain" });
    expect(tokenFields(null, ref, false, undefined, null)).toEqual({ token_at_rest: "keychain", token_in_child_env: false, token_source: "keychain" });
    // A token saved beside the record wins over its ref, as it does at lookup.
    expect(tokenFields(null, ref, true, undefined, null)).toEqual({ token_at_rest: "inline", token_in_child_env: false, token_source: "inline" });
    expect(tokenFields(null, rec({ tokenEnv: "TOK" }), false, undefined, null).token_at_rest).toBe("env");
    expect(tokenFields(null, null, false, undefined, null).token_at_rest).toBe("none");
    // Codex and DeepSeek always hand the value to a child's env.
    expect(tokenFields("codex", rec(), true, undefined, null)).toEqual({ token_at_rest: "inline", token_in_child_env: true, token_source: "inline" });
    expect(tokenFields("deepseek", null, false, undefined, { tokenRef: "file:/t" })).toEqual({ token_at_rest: "file", token_in_child_env: true, token_source: "file" });
    // Stamped kinds.
    // Hermes (0.28.0): at rest a FILE (the 0600 copy the plugin reads), SOURCED from the keychain ref it was stamped with.
    expect(tokenFields("hermes", null, false, undefined, { tokenRef: "keychain:x" })).toEqual({ token_at_rest: "file", token_in_child_env: false, token_source: "keychain" });
    expect(tokenFields("openclaw", null, false, undefined, { tokenRef: "keychain:x" })).toEqual({ token_at_rest: "keychain", token_in_child_env: false, token_source: "keychain" });
  });

  test("HERMES TOKEN SOURCE: a keychain-stamped Hermes agent reads token_source keychain while token_at_rest stays file", () => {
    const ref = rec({ tokenRef: "keychain:RUNTIME_TOKEN.rt", keychainService: "s" });
    // The root's burrow.json ref first; the folder record's when the root names none.
    expect(tokenFields("hermes", null, false, undefined, { tokenRef: "keychain:RUNTIME_TOKEN.rt" }).token_source).toBe("keychain");
    expect(tokenFields("hermes", ref, false, undefined, null)).toEqual({ token_at_rest: "file", token_in_child_env: false, token_source: "keychain" });
    expect(tokenFields("hermes", ref, false, undefined, { tokenRef: null }).token_source).toBe("keychain");
    expect(tokenFields("hermes", null, false, undefined, { tokenRef: "file:/t" }).token_source).toBe("file");
    expect(tokenFields("hermes", null, false, undefined, null).token_source).toBe("none");
  });

  test("parseClaudeJson keeps the entry token's SHAPE and never its value", () => {
    const tok = canary("claude");
    const view = parseClaudeJson(
      JSON.stringify({
        projects: {
          "/lit": { mcpServers: { [CHANNEL_SERVER]: { env: { BURROW_RUNTIME_ID: "rt", BURROW_TOKEN: tok } } } },
          "/env": { mcpServers: { [CHANNEL_SERVER]: { env: { BURROW_RUNTIME_ID: "rt", BURROW_TOKEN: "${MY_TOKEN}" } } } },
          "/none": { mcpServers: { [CHANNEL_SERVER]: { env: { BURROW_RUNTIME_ID: "rt" } } } },
        },
      }),
    );
    expect(view?.projects["/lit"]?.tokenAtRest).toBe("inline");
    expect(view?.projects["/env"]?.tokenAtRest).toBe("env");
    expect(view?.projects["/none"]?.tokenAtRest).toBeUndefined();
    expect(scanTexts({ view: JSON.stringify(view) }, tok)).toEqual([]);
  });
});

describe("a live machine: every kind, every token planted, none in the document", () => {
  let home: string;
  let env: Record<string, string | undefined>;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), `burrow-status-desktop-${process.pid}-`));
    env = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), XDG_DATA_HOME: join(home, "data") };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("NO TOKEN-SHAPED VALUE: refs and classes only; the planted tokens appear nowhere", async () => {
    const mk = (n: string): string => {
      const d = join(home, "w", n);
      mkdirSync(d, { recursive: true });
      return canonicalDir(d);
    };
    const [refDir, litDir, claudeDir] = [mk("ref"), mk("lit"), mk("claude")];
    const litTok = canary("credentials");
    const claudeTok = canary("claudejson");
    writeAgentRecord(env, refDir, { suiteUrl: "https://one.example.invalid", runtimeId: "rt-ref", headerNames: [], tokenRef: "keychain:RUNTIME_TOKEN.rt-ref", keychainService: "burrow-cli-test" });
    writeAgentConnection(env, litDir, { suiteUrl: "https://one.example.invalid", runtimeId: "rt-lit", headerNames: [] }, { token: litTok, headers: {} });
    writeFileSync(
      claudeJsonPath(env),
      JSON.stringify({
        projects: {
          [claudeDir]: {
            mcpServers: {
              [CHANNEL_SERVER]: { type: "stdio", command: "bun", env: { BURROW_RUNTIME_ID: "rt-claude", BURROW_TOKEN: claudeTok } },
              [TOOLS_SERVER]: { type: "http", url: "https://one.example.invalid/mcp", headers: { Authorization: `Bearer ${claudeTok}` } },
            },
          },
        },
      }),
      { mode: 0o600 },
    );
    const src: InventorySource = liveInventorySource(env);
    const doc = await statusDocument({
      source: src,
      connection: readAgentConnection(env, litDir).connection,
      legacy: null,
      detect: async () => "none",
      watchdog: async () => ({ installed: false, loaded: false }),
    });
    const text = renderStatusDocument(doc);
    const parsed = JSON.parse(text) as Record<string, any>;
    const by = (root: string) => (parsed.agents as Array<Record<string, unknown>>).find((r) => r.root === root);
    expect(parsed.connection).toMatchObject({ dir: litDir, token_ref: null, token_at_rest: "inline" });
    expect(by(refDir)).toMatchObject({ token_at_rest: "keychain", token_in_child_env: false, recorded: true });
    expect(by(litDir)).toMatchObject({ token_at_rest: "inline", token_in_child_env: false });
    expect(by(claudeDir)).toMatchObject({ token_at_rest: "inline", token_in_child_env: true, recorded: false });
    expect(scanTexts({ status: text }, litTok)).toEqual([]);
    expect(scanTexts({ status: text }, claudeTok)).toEqual([]);
    expect(text).not.toContain("Bearer");
    // Every string value is a known shape: no 20+ char opaque run outside paths, urls and refs.
    const strings: string[] = [];
    JSON.parse(text, (_k, v) => {
      if (typeof v === "string") strings.push(v);
      return v;
    });
    for (const s of strings) {
      if (s.startsWith("/") || s.startsWith("https://") || s.startsWith("keychain:") || s.startsWith("file:")) continue;
      expect(s).not.toMatch(/[A-Za-z0-9_\-]{32,}/);
    }
  });
});

describe("the watchdog fields", () => {
  test("the unit is the one init installs; loaded asks the service manager read-only", () => {
    expect(watchdogUnitPath("darwin", "/h")).toBe("/h/Library/LaunchAgents/technology.milvenan.burrow-watch.plist");
    expect(watchdogUnitPath("linux", "/h")).toBe("/h/.config/systemd/user/burrow-watch.service");
    expect(watchdogUnitPath("darwin", "")).toBeNull();
    // ONE probe definition (supervisor.ts), shared with doctor and restore.
    expect(watcherProbeArgv("darwin", 501)).toEqual(["launchctl", "print", "gui/501/technology.milvenan.burrow-watch"]);
    expect(watcherProbeArgv("linux", 1000)).toEqual([
      "systemctl",
      "--user",
      "show",
      "-p",
      "FragmentPath",
      "-p",
      "NeedDaemonReload",
      "-p",
      "ActiveState",
      "burrow-watch.service",
    ]);
    expect(watcherProbeArgv("freebsd", 1)).toBeNull();
  });

  test("installed follows the unit file; with no service manager, loaded follows the tmux fallback session", async () => {
    const tmuxYes = { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
    const tmuxNo = { run: async () => ({ exitCode: 1, stdout: "", stderr: "" }) };
    const unit = "/h/.config/systemd/user/burrow-watch.service";
    // freebsd: no unit path and no service manager, so only tmux can say loaded.
    expect(await liveWatchdogState("/h", "freebsd", tmuxYes, () => "x")).toEqual({ installed: false, loaded: true, running: true });
    expect(await liveWatchdogState("/h", "freebsd", tmuxNo, () => "x")).toEqual({ installed: false, loaded: false, running: false });
    const seen: string[] = [];
    const reads = (p: string) => {
      seen.push(p);
      return p === unit ? "[Unit]" : null;
    };
    const s = await liveWatchdogState("/h", "linux", tmuxNo, reads);
    expect(s.installed).toBe(true);
    expect(seen).toEqual([unit]);
  });
});
