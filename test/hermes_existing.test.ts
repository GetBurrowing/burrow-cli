/**
 * src/hermes_existing.ts: finding a person's OWN Hermes and reading its
 * gateway, all against fixture homes under a temp dir. Nothing here reads the
 * real ~/.hermes or any real launcher.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAgentRecord } from "../src/agent_connections.ts";
import { harnessDocument, type HarnessDeps } from "../src/commands/harness.ts";
import {
  MODEL_BLOCK_ABSENT,
  detectExistingHermes,
  launchdLabelFor,
  launcherHome,
  modelBlockBytes,
  plistHermesHome,
  probeGateway,
  readModel,
  type DetectDeps,
  type GatewayProbeDeps,
} from "../src/hermes_existing.ts";
import { canary, scanText } from "./leak-scan.ts";

let dir: string;
let home: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), `burrow-hermes-existing-${process.pid}-`));
  home = join(dir, "home");
  mkdirSync(home, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function probe(ps: Record<number, string> = {}, launchctl: Record<string, string> = {}): GatewayProbeDeps & { psCalls: number[]; lcCalls: string[] } {
  const psCalls: number[] = [];
  const lcCalls: string[] = [];
  return {
    psCalls,
    lcCalls,
    userHome: home,
    launchAgentsDir: join(home, "Library", "LaunchAgents"),
    uid: 501,
    psArgs: async (pid) => {
      psCalls.push(pid);
      return ps[pid] ?? null;
    },
    launchctlPrint: async (target) => {
      lcCalls.push(target);
      return target in launchctl ? { exitCode: 0, stdout: launchctl[target] ?? "" } : { exitCode: 113, stdout: "Could not find service" };
    },
  };
}

function plist(label: string, hermesHome: string | null): void {
  const d = join(home, "Library", "LaunchAgents");
  mkdirSync(d, { recursive: true });
  const env = hermesHome === null ? "" : `<key>EnvironmentVariables</key>\n<dict>\n<key>HERMES_HOME</key>\n<string>${hermesHome}</string>\n</dict>\n`;
  writeFileSync(
    join(d, `${label}.plist`),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n<key>Label</key>\n<string>${label}</string>\n${env}</dict>\n</plist>\n`,
  );
}

function hermesHomeAt(path: string, config: string | null): string {
  mkdirSync(path, { recursive: true });
  if (config !== null) writeFileSync(join(path, "config.yaml"), config);
  return path;
}

describe("modelBlockBytes", () => {
  test("from the model: line to the line before the next column-0 key, comments and blanks included", () => {
    const text = "a: 1\nmodel:\n  # c\n  provider: \"x\"\n\n  default: 'y'\n# trailing\nterminal:\n  b: 2\n";
    expect(modelBlockBytes(text)).toBe("model:\n  # c\n  provider: \"x\"\n\n  default: 'y'\n# trailing\n");
  });

  test("a block at the end of the file, a bare string, and an absent block", () => {
    expect(modelBlockBytes("x: 1\nmodel:\n  default: m")).toBe("model:\n  default: m");
    expect(modelBlockBytes("model: some/model\nx: 1\n")).toBe("model: some/model\n");
    expect(modelBlockBytes("x: 1\nmodels:\n  a: 1\n")).toBe(MODEL_BLOCK_ABSENT);
    expect(modelBlockBytes(null)).toBe(MODEL_BLOCK_ABSENT);
    // A nested `model:` key is not the top-level block.
    expect(modelBlockBytes("agent:\n  model: x\n")).toBe(MODEL_BLOCK_ABSENT);
  });
});

describe("the detection table", () => {
  test("default, login env, launcher and profile homes; Burrow's own copy is left out", async () => {
    const def = hermesHomeAt(join(home, ".hermes"), "model:\n  provider: openrouter\n  default: anthropic/claude-x\n  base_url: https://user:pw@openrouter.example.invalid/v1\n");
    const work = hermesHomeAt(join(home, ".hermes", "profiles", "work"), "model:\n  provider: custom\n");
    const envHome = hermesHomeAt(join(dir, "elsewhere", "hermes"), null);
    const launched = hermesHomeAt(join(dir, "launched-home"), "model: some/model\n");
    // The upstream launcher shape: a #!/bin/sh wrapper exec'ing <home>/hermes-agent/.hermes/bin/hermes.
    const localBin = join(home, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    writeFileSync(join(localBin, "hermes"), `#!/bin/sh\nexec "${launched}/hermes-agent/.hermes/bin/hermes" "$@"\n`);
    chmodSync(join(localBin, "hermes"), 0o755);
    writeFileSync(join(localBin, "hermes-acp"), "#!/bin/sh\n");
    // A Burrow agent root with its own .hermes: recorded, so not "my Hermes", even when the `hermes` on PATH runs it.
    const burrowRoot = join(dir, "agents", "burrow-copy");
    const burrowCopy = hermesHomeAt(join(burrowRoot, ".hermes"), "model:\n  default: managed\n");
    const pathBin = join(dir, "path-bin");
    mkdirSync(pathBin);
    writeFileSync(join(pathBin, "hermes"), `#!/bin/sh\nexec "${burrowCopy}/hermes-agent/.hermes/bin/hermes" "$@"\n`);
    const env = { HOME: home, PATH: `${pathBin}:/usr/bin:/bin`, HERMES_HOME: envHome, XDG_DATA_HOME: join(home, ".local", "share"), XDG_CONFIG_HOME: join(home, ".config") };
    writeAgentRecord(env, burrowRoot, { suiteUrl: "https://burrow.example.invalid", runtimeId: "rt-copy", headerNames: [], tokenRef: "file:/x" });
    // A live git HEAD for the default home's install.
    mkdirSync(join(def, "hermes-agent", ".git"), { recursive: true });
    writeFileSync(join(def, "hermes-agent", ".git", "HEAD"), "fdec926ef54391edcf6caad5f7f6761fdcccdaa2\n");
    writeFileSync(join(def, ".env"), "BURROW_RUNTIME_ID=rt-me\n");
    writeFileSync(join(work, ".env"), "SUITE_RUNTIME_ID=rt-other\n");

    const deps: DetectDeps = {
      env,
      isExecutable: (p) => p === join(localBin, "hermes") || p === join(pathBin, "hermes"),
      agentRoots: [burrowRoot],
      runtimeId: "rt-me",
      gateway: probe(),
    };
    const doc = await detectExistingHermes(deps);
    const rows = doc.existing.map((e) => [e.hermes_home, e.source, e.model_problem, e.model_problem_category, e.burrow_added]);
    expect(rows).toEqual([
      [def, "default", "none", null, "same_runtime"],
      [envHome, "login_env", "missing", "no_config", "none"],
      [launched, "launcher", "none", null, "none"],
      [work, "profile", "missing", "no_default", "other_runtime"],
    ]);
    expect(doc.existing.some((e) => e.hermes_home === burrowCopy)).toBe(false);
    expect(doc.existing[0]).toMatchObject({ version: "fdec926e", model: { provider: "openrouter", default: "anthropic/claude-x" } });
    expect(doc.existing[2]?.model).toEqual({ provider: null, default: "some/model" });
    // base_url is never reported: it can hold credentials.
    expect(JSON.stringify(doc).includes("openrouter.example.invalid")).toBe(false);
    expect(JSON.stringify(doc).includes("base_url")).toBe(false);
    expect(doc.launchers_present).toEqual([join(localBin, "hermes"), join(localBin, "hermes-acp")]);
  });

  test("an unreadable config.yaml gives a category, never a quoted line", async () => {
    const secretish = canary("cfg");
    const h = hermesHomeAt(join(home, ".hermes"), `model:\n  default: x\n  api_key: ${secretish}\n bad: [unclosed\n`);
    const r = readModel(h);
    expect(r).toEqual({ model: null, model_problem: "unreadable", model_problem_category: "yaml_error" });
    const doc = await detectExistingHermes({ env: { HOME: home }, isExecutable: () => false, agentRoots: [], runtimeId: null, gateway: probe() });
    expect(scanText("doc", JSON.stringify(doc), secretish)).toEqual([]);
    expect(doc.existing[0]?.model_problem).toBe("unreadable");
  });

  test("burrow_added reports a token left in .env, without its value", async () => {
    const t = canary("envtok");
    const h = hermesHomeAt(join(home, ".hermes"), "model:\n  default: x\n");
    writeFileSync(join(h, ".env"), `BURROW_RUNTIME_ID=rt-me\nSUITE_RUNTIME_TOKEN=${t}\n`);
    const doc = await detectExistingHermes({ env: { HOME: home }, isExecutable: () => false, agentRoots: [], runtimeId: "rt-me", gateway: probe() });
    expect(doc.existing[0]?.burrow_added).toBe("token_in_env");
    expect(scanText("doc", JSON.stringify(doc), t)).toEqual([]);
  });

  test("launcherHome follows only the exec-wrapper shape", () => {
    const l = join(dir, "l");
    writeFileSync(l, "#!/bin/sh\nexec '/x/y/hermes-agent/.hermes/bin/hermes' \"$@\"\n");
    expect(launcherHome(l)).toBe("/x/y");
    writeFileSync(l, "#!/usr/bin/env python3\nprint(1)\n");
    expect(launcherHome(l)).toBeNull();
  });

  test("the harness --for-app hermes row carries existing and launchers_present; without --for-app it does not", async () => {
    hermesHomeAt(join(home, ".hermes"), "model:\n  default: x\n");
    const d: HarnessDeps = {
      env: { HOME: home, PATH: "/usr/bin:/bin", XDG_DATA_HOME: join(home, ".local", "share"), XDG_CONFIG_HOME: join(home, ".config") },
      platform: "darwin",
      cwd: dir,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      isExecutable: () => false,
      isDirectory: () => false,
      stdout: () => {},
      stderr: () => {},
      gatewayProbe: probe(),
    };
    const forApp = (await harnessDocument(d, dir, true)).harnesses.find((r) => r.kind === "hermes");
    expect(forApp?.existing?.map((e) => e.hermes_home)).toEqual([join(home, ".hermes")]);
    expect(forApp?.launchers_present).toEqual([]);
    const plain = (await harnessDocument(d, dir)).harnesses.find((r) => r.kind === "hermes");
    expect(plain !== undefined && "existing" in plain).toBe(false);
    for (const r of (await harnessDocument(d, dir, true)).harnesses) if (r.kind !== "hermes") expect("existing" in r).toBe(false);
  });
});

describe("the gateway's state", () => {
  test("NO FLOCK: gateway.lock's inode and mtime are untouched, and the pid is read from gateway.pid", async () => {
    const h = hermesHomeAt(join(home, ".hermes"), "model:\n  default: x\n");
    writeFileSync(join(h, "gateway.lock"), "");
    writeFileSync(join(h, "gateway.pid"), JSON.stringify({ pid: 777, kind: "hermes-gateway", argv: ["hermes", "gateway", "run"] }));
    const lock = statSync(join(h, "gateway.lock"));
    const p = probe({ 777: "/v/bin/python /v/bin/hermes gateway run" });
    expect(await probeGateway(h, p)).toEqual({ state: "running", pid: 777, supervisor: "none", label: null });
    await detectExistingHermes({ env: { HOME: home }, isExecutable: () => false, agentRoots: [], runtimeId: null, gateway: p });
    const after = statSync(join(h, "gateway.lock"));
    expect([after.ino, after.mtimeMs, after.atimeMs]).toEqual([lock.ino, lock.mtimeMs, lock.atimeMs]);
    expect(p.psCalls).toEqual([777, 777]);
  });

  test("stopped with no pid file, stopped for a dead or foreign pid, unknown for an unreadable pid file", async () => {
    const h = hermesHomeAt(join(home, ".hermes"), null);
    expect((await probeGateway(h, probe())).state).toBe("stopped");
    writeFileSync(join(h, "gateway.pid"), "777\n");
    expect(await probeGateway(h, probe())).toMatchObject({ state: "stopped", pid: null });
    expect(await probeGateway(h, probe({ 777: "/usr/bin/vim notes.txt" }))).toMatchObject({ state: "stopped", pid: null });
    writeFileSync(join(h, "gateway.pid"), "not a pid");
    expect((await probeGateway(h, probe())).state).toBe("unknown");
  });

  test("LAUNCHD ONLY WHEN ALL THREE CHECKS MATCH", async () => {
    const h = hermesHomeAt(join(home, ".hermes"), null);
    writeFileSync(join(h, "gateway.pid"), "777\n");
    const label = "ai.hermes.gateway";
    expect(launchdLabelFor(h, home)).toBe(label);
    const running = { 777: "python hermes gateway run" };
    const target = `gui/501/${label}`;

    // 1. No plist: none.
    expect(await probeGateway(h, probe(running, { [target]: "\tpid = 777\n" }))).toMatchObject({ supervisor: "none", label: null });
    // 2. A plist for another home: none.
    plist(label, join(dir, "someone-else"));
    expect(await probeGateway(h, probe(running, { [target]: "\tpid = 777\n" }))).toMatchObject({ supervisor: "none", label: null });
    // 3. The plist names this home, but launchctl reports another pid: unknown.
    plist(label, h);
    expect(await probeGateway(h, probe(running, { [target]: "\tpid = 999\n" }))).toMatchObject({ supervisor: "unknown", label });
    // ...or launchctl does not know the label: unknown.
    expect(await probeGateway(h, probe(running, {}))).toMatchObject({ supervisor: "unknown", label });
    // 4. All three: launchd.
    expect(await probeGateway(h, probe(running, { [target]: "state = running\n\tpid = 777\n" }))).toEqual({ state: "running", pid: 777, supervisor: "launchd", label });
    // A plist with no HERMES_HOME means ~/.hermes.
    plist(label, null);
    expect((await probeGateway(h, probe(running, { [target]: "\tpid = 777\n" }))).supervisor).toBe("launchd");
  });

  test("a profile's label carries its name; plistHermesHome reads only an XML plist", () => {
    const work = hermesHomeAt(join(home, ".hermes", "profiles", "work"), null);
    expect(launchdLabelFor(work, home)).toBe("ai.hermes.gateway-work");
    expect(launchdLabelFor(join(dir, "x"), home)).toMatch(/^ai\.hermes\.gateway-[0-9a-f]{8}$/);
    expect(plistHermesHome("bplist00garbage")).toBeUndefined();
    expect(plistHermesHome("<plist version=\"1.0\"><dict></dict></plist>")).toBeNull();
  });
});
