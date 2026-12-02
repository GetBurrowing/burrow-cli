/**
 * `burrow init --burrow-url --runtime-id --token-ref [--keychain-service] [--dir] --json`:
 * the non-interactive init the desktop app runs. Ported from the 0.8.0 desktop
 * branch (01a0d6b9 stage 1) onto the per-folder store in 01a22e1d stage 1.
 *
 * A stub Burrow answers `/mcp` over real HTTP (Bun.serve on 127.0.0.1), and
 * the live probe — in-process fetch, exactly what ships — talks to it. The
 * keychain is a fake `security` behind the injected exec seam. Every run has
 * its own HOME and XDG dirs; tmux is a stub on a PATH of its own.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  agentConfigPath,
  agentCredentialsPath,
  canonicalDir,
  readAgentConnection,
  writeAgentConnection,
} from "../src/agent_connections.ts";
import { configPath } from "../src/paths.ts";
import { liveInventorySource } from "../src/commands/doctor.ts";
import {
  INIT_RESULT_FIELDS,
  isNonInteractiveInit,
  liveInitRefDeps,
  parseInitRefOptions,
  runInitRef,
  type InitRefDeps,
} from "../src/commands/init_ref.ts";
import { renderStatusDocument, statusDocument } from "../src/commands/status.ts";
import { canary, scanTexts, scanTree } from "./leak-scan.ts";

let server: ReturnType<typeof Bun.serve>;
let goodToken = "";
const seen: Array<{ auth: string | null }> = [];

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });
      const auth = req.headers.get("authorization");
      seen.push({ auth });
      if (auth !== `Bearer ${goodToken}`) {
        return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "unauthorized" } }, { status: 401 });
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "a" }, { name: "b" }] } });
    },
  });
});
afterAll(() => server.stop(true));

let home: string;
let env: Record<string, string | undefined>;
let binDir: string;
let dirA: string;
let dirB: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `burrow-initref-${process.pid}-`));
  binDir = join(home, "bin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "tmux"), "#!/bin/sh\necho 'tmux 3.5a'\n");
  chmodSync(join(binDir, "tmux"), 0o755);
  env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_DATA_HOME: join(home, "data"),
    PATH: binDir,
  };
  dirA = join(home, "agents", "a");
  dirB = join(home, "agents", "b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  dirA = canonicalDir(dirA);
  dirB = canonicalDir(dirB);
  goodToken = canary("tok");
  seen.length = 0;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const url = () => `http://127.0.0.1:${server.port}`;
const SVC = `burrow-cli-test-${process.pid}`;
const ITEM = "RUNTIME_TOKEN.rt-01a22e1d";

/** A keychain that answers `goodToken` for the item, or exits `exit`. */
function keychain(answer: () => string, exit = 0) {
  const calls: string[][] = [];
  return {
    calls,
    resolve: {
      platform: "darwin" as const,
      exec: async (bin: string, args: string[]) => {
        calls.push([bin, ...args]);
        return exit === 0 ? { exitCode: 0, stdout: `${answer()}\n` } : { exitCode: exit, stdout: "" };
      },
    },
  };
}

function deps(over: Partial<InitRefDeps> = {}, kc = keychain(() => goodToken)): InitRefDeps & { kc: typeof kc } {
  return {
    ...liveInitRefDeps(env),
    platform: "darwin",
    cwd: dirA,
    resolve: kc.resolve,
    stdin: async () => "none",
    ...over,
    kc,
  };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) };
}

const ARGS = (extra: string[] = [], dir: string | null = null) => [
  "--burrow-url",
  url(),
  "--runtime-id",
  "rt-01a22e1d",
  "--token-ref",
  `keychain:${ITEM}`,
  "--keychain-service",
  SVC,
  ...(dir === null ? [] : ["--dir", dir]),
  "--json",
  "--no-supervisor",
  ...extra,
];

async function run(args: string[], d = deps()) {
  const sink = io();
  const code = await runInitRef(args, d, sink);
  const stdout = sink.out.join("");
  // biome-ignore lint: test document
  return { code, stdout, stderr: sink.err.join(""), doc: JSON.parse(stdout) as Record<string, any>, d };
}

/** Every file under the config dir, with its bytes: what "untouched" is measured against. */
function configTree(): Record<string, string> {
  const root = env.XDG_CONFIG_HOME as string;
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else out[p] = readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
}

async function statusFor(dir: string) {
  const doc = await statusDocument({
    source: liveInventorySource(env),
    connection: readAgentConnection(env, dir).connection,
    legacy: null,
    detect: async () => "none",
  });
  return JSON.parse(renderStatusDocument(doc)) as Record<string, any>;
}

describe("burrow init --json selects the non-interactive mode", () => {
  test("any machine flag selects it; --dir alone and no flags keep the prompt mode", () => {
    expect(isNonInteractiveInit([])).toBe(false);
    expect(isNonInteractiveInit(["--dir", "/x"])).toBe(false);
    for (const f of ["--json", "--burrow-url", "--suite-url=x", "--token-ref", "--runtime-id", "--install-bun", "--token"]) {
      expect(isNonInteractiveInit([f])).toBe(true);
    }
  });

  test("--suite-url is accepted as --burrow-url's alias; both given, --burrow-url wins", () => {
    expect(parseInitRefOptions(["--suite-url", "https://a.example.invalid"]).suiteUrl).toBe("https://a.example.invalid");
    expect(parseInitRefOptions(["--burrow-url=https://b.example.invalid"]).suiteUrl).toBe("https://b.example.invalid");
    expect(
      parseInitRefOptions(["--burrow-url", "https://b.example.invalid", "--suite-url", "https://a.example.invalid"]).suiteUrl,
    ).toBe("https://b.example.invalid");
    expect(parseInitRefOptions(["--dir", "/w/a"]).dir).toBe("/w/a");
  });
});

describe("PER FOLDER: init --json --dir A writes A's record and nothing else", () => {
  test("A is recorded with the ref; B and the machine-wide config are untouched; status --dir A says recorded", async () => {
    // B already has a connection of its own, saved by the prompt mode.
    const tokB = canary("tokB");
    writeAgentConnection(env, dirB, { suiteUrl: "https://two.example.invalid", runtimeId: "rt-b", headerNames: [] }, { token: tokB, headers: {} });
    const before = configTree();
    const bPaths = [agentConfigPath(env, dirB), agentCredentialsPath(env, dirB)];

    const { code, doc } = await run(ARGS([], dirA), deps({ cwd: dirB }));
    expect(code).toBe(0);
    expect(doc.ok).toBe(true);
    expect(doc.changed).toBe(true);
    expect(doc.connection).toEqual({ suite_url: url(), runtime_id: "rt-01a22e1d", token_ref: `keychain:${ITEM}`, keychain_service: SVC, dir: dirA });

    // A's record: the ref and the service, no token.
    const rec = JSON.parse(readFileSync(agentConfigPath(env, dirA), "utf8")) as Record<string, unknown>;
    expect(rec).toMatchObject({ dir: dirA, runtimeId: "rt-01a22e1d", tokenRef: `keychain:${ITEM}`, keychainService: SVC });
    expect(existsSync(agentCredentialsPath(env, dirA))).toBe(false);

    // The machine-wide config.json was never written, and B is byte-identical.
    expect(existsSync(configPath(env))).toBe(false);
    const after = configTree();
    for (const p of bPaths) expect(after[p]).toBe(before[p] as string);
    expect(Object.keys(after).sort()).toEqual([...Object.keys(before), agentConfigPath(env, dirA)].sort());

    // status --json --dir A: A recorded, with its ref; B still B.
    const sA = await statusFor(dirA);
    expect(sA.connection).toEqual({ dir: dirA, suite_url: url(), runtime_id: "rt-01a22e1d", token_ref: `keychain:${ITEM}`, token_at_rest: "keychain" });
    const rowA = (sA.agents as Array<Record<string, unknown>>).find((r) => r.root === dirA);
    const rowB = (sA.agents as Array<Record<string, unknown>>).find((r) => r.root === dirB);
    expect(rowA?.recorded).toBe(true);
    expect(rowA?.runtime_id).toBe("rt-01a22e1d");
    expect(rowB?.runtime_id).toBe("rt-b");
    expect((await statusFor(dirB)).connection.runtime_id).toBe("rt-b");
    expect(scanTree(env.XDG_CONFIG_HOME as string, goodToken)).toEqual([]);
  });

  test("no --dir: the working directory is the folder", async () => {
    const { code, doc } = await run(ARGS(), deps({ cwd: dirB }));
    expect(code).toBe(0);
    expect(doc.connection.dir).toBe(dirB);
    expect(readAgentConnection(env, dirB).connection?.record.runtimeId).toBe("rt-01a22e1d");
    expect(readAgentConnection(env, dirA).connection).toBeNull();
  });

  test("re-running with the same inputs changes nothing; a token saved by an earlier init is blanked, headers kept", async () => {
    const old = canary("old");
    writeAgentConnection(env, dirA, { suiteUrl: url(), runtimeId: "rt-old", headerNames: ["X-Gate"] }, { token: old, headers: { "X-Gate": "gate-v" } });
    const first = await run(ARGS([], dirA));
    expect(first.code).toBe(0);
    expect(first.doc.changed).toBe(true);
    const creds = JSON.parse(readFileSync(agentCredentialsPath(env, dirA), "utf8")) as { token: string; headers: Record<string, string> };
    expect(creds).toEqual({ token: "", headers: { "X-Gate": "gate-v" } });
    expect(scanTree(env.XDG_CONFIG_HOME as string, old)).toEqual([]);
    const second = await run(ARGS([], dirA));
    expect(second.code).toBe(0);
    expect(second.doc.changed).toBe(false);
  });
});

describe("every init --json outcome keeps the desktop fixtures' fields", () => {
  test("the document's fields and order", async () => {
    const { doc } = await run(ARGS([], dirA));
    expect(Object.keys(doc)).toEqual([...INIT_RESULT_FIELDS]);
    expect(Object.keys(doc.connection)).toEqual(["suite_url", "runtime_id", "token_ref", "keychain_service", "dir"]);
    expect(Object.keys(doc.deps)).toEqual(["bun", "tmux"]);
    expect(Object.keys(doc.deps.tmux)).toEqual(["present", "version", "path"]);
    expect(Object.keys(doc.watchdog)).toEqual(["requested", "installed", "kind", "summary"]);
  });

  test("ok: exit 0, credential shown to Burrow once, through the keychain read", async () => {
    const r = await run(ARGS([], dirA));
    expect(r.code).toBe(0);
    expect(r.doc).toMatchObject({ ok: true, error: null, human_steps: [] });
    expect(r.doc.deps.tmux).toEqual({ present: true, version: "3.5a", path: join(binDir, "tmux") });
    expect(r.d.kc.calls).toEqual([["/usr/bin/security", "find-generic-password", "-s", SVC, "-a", ITEM, "-w"]]);
    expect(seen.length).toBe(1);
    expect(scanTexts({ out: r.stdout, err: r.stderr }, goodToken)).toEqual([]);
  });

  test("rejected: exit 1, credential_rejected, nothing saved", async () => {
    const r = await run(ARGS([], dirA), deps({}, keychain(() => canary("wrong"))));
    expect(r.code).toBe(1);
    expect(r.doc.error.code).toBe("credential_rejected");
    expect(r.doc.human_steps).toEqual([]);
    expect(existsSync(agentConfigPath(env, dirA))).toBe(false);
  });

  test("unreachable: exit 1, suite_unreachable, nothing saved", async () => {
    const args = ARGS([], dirA);
    args[1] = "https://unreachable-01a22e1d.invalid";
    const r = await run(args);
    expect(r.code).toBe(1);
    expect(r.doc.error.code).toBe("suite_unreachable");
    expect(r.doc.connection.suite_url).toBe("https://unreachable-01a22e1d.invalid");
    expect(existsSync(agentConfigPath(env, dirA))).toBe(false);
  }, 20_000);

  test("keychain missing (security exit 44): exit 3, keychain_item_missing naming `burrow secret put`", async () => {
    const r = await run(ARGS([], dirA), deps({}, keychain(() => "", 44)));
    expect(r.code).toBe(3);
    expect(r.doc.error.code).toBe("keychain_unavailable");
    expect(r.doc.human_steps).toEqual([
      {
        kind: "keychain_item_missing",
        text: `The keychain has no item ${JSON.stringify(ITEM)} in service ${JSON.stringify(SVC)}. Add it (the value is read from stdin), then re-run.`,
        command: `burrow secret put --keychain-service ${SVC} --item ${ITEM}`,
        url: "https://support.apple.com/guide/keychain-access/welcome/mac",
      },
    ]);
    expect(seen.length).toBe(0);
    expect(existsSync(agentConfigPath(env, dirA))).toBe(false);
  });

  test("keychain locked (security exit 36): exit 3, keychain_unlock", async () => {
    const r = await run(ARGS([], dirA), deps({}, keychain(() => "", 36)));
    expect(r.code).toBe(3);
    expect(r.doc.human_steps.map((s: { kind: string }) => s.kind)).toEqual(["keychain_unlock"]);
    expect(Object.keys(r.doc.human_steps[0])).toEqual(["kind", "text", "command", "url"]);
  });

  test("install_tmux: no tmux is exit 3 with the step, before any network or keychain read", async () => {
    rmSync(join(binDir, "tmux"));
    const r = await run(ARGS([], dirA));
    expect(r.code).toBe(3);
    expect(r.doc.error.code).toBe("tmux_missing");
    expect(r.doc.deps.tmux).toEqual({ present: false, version: null, path: null });
    expect(r.doc.human_steps).toEqual([
      {
        kind: "install_tmux",
        text: "tmux is not installed. Agents need it to outlive the app or terminal that started them. Install it, then connect again.",
        command: "brew install tmux",
        url: "https://github.com/tmux/tmux/wiki/Installing",
      },
    ]);
    expect(r.d.kc.calls).toEqual([]);
    expect(seen.length).toBe(0);
  });

  test("install_bun: `init --install-bun --json` alone reports the deps, saves nothing, exit 0", async () => {
    const r = await run(["--install-bun", "--json"]);
    expect(r.code).toBe(0);
    expect(r.doc.ok).toBe(true);
    expect(r.doc.deps.bun.present).toBe(true);
    expect(r.doc.deps.tmux.present).toBe(true);
    expect(r.doc.human_steps).toEqual([]);
    expect(configTree()).toEqual({});
  });

  test("refusals are exit 2: a literal token flag, stdin data, a missing flag, a missing service", async () => {
    const lit = canary("lit");
    const cases: Array<[string[], Partial<InitRefDeps>, string]> = [
      [[...ARGS([], dirA), "--token", lit], {}, "literal_token_refused"],
      [ARGS([], dirA), { stdin: async () => "data" }, "stdin_token_refused"],
      [["--burrow-url", url(), "--token-ref", `keychain:${ITEM}`, "--keychain-service", SVC, "--json"], {}, "runtime_id_required"],
      [["--burrow-url", url(), "--runtime-id", "rt", "--token-ref", `keychain:${ITEM}`, "--json"], {}, "keychain_service_missing"],
    ];
    for (const [args, over, code] of cases) {
      const r = await run(args, deps(over));
      expect(r.code).toBe(2);
      expect(r.doc.error.code).toBe(code);
      expect(scanTexts({ out: r.stdout, err: r.stderr }, lit)).toEqual([]);
    }
    expect(configTree()).toEqual({});
  });
});

describe("the real entry point: `burrow init --json` then `burrow status --json --dir`", () => {
  test("a file: ref through src/cli.ts records folder A only, and status shows it recorded", async () => {
    const tokFile = join(home, "tok");
    writeFileSync(tokFile, `${goodToken}\n`, { mode: 0o600 });
    const cli = resolve(import.meta.dir, "..", "src", "cli.ts");
    const childEnv = {
      ...env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      TMUX: "",
      TMUX_TMPDIR: join(home, "tmux"),
    } as Record<string, string>;
    mkdirSync(childEnv.TMUX_TMPDIR as string, { recursive: true });
    // ASYNC on purpose: the stub Burrow is served by THIS process, so a
    // spawnSync would block the loop that has to answer the child's probe.
    const spawn = async (args: string[]) => {
      const p = Bun.spawn([process.execPath, cli, ...args], { env: childEnv, cwd: dirB, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, status] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { stdout, stderr, status };
    };
    const init = await spawn(["init", "--burrow-url", url(), "--runtime-id", "rt-cli", "--token-ref", `file:${tokFile}`, "--dir", dirA, "--json", "--no-supervisor"]);
    expect(init.status).toBe(0);
    const doc = JSON.parse(init.stdout) as { ok: boolean; connection: { dir: string; token_ref: string } };
    expect(doc.ok).toBe(true);
    expect(doc.connection.dir).toBe(dirA);
    expect(existsSync(configPath(env))).toBe(false);
    expect(readAgentConnection(env, dirB).connection).toBeNull();

    const status = await spawn(["status", "--json", "--dir", dirA]);
    expect(status.status).toBe(0);
    const s = JSON.parse(status.stdout) as Record<string, any>;
    expect(s.connection).toMatchObject({ dir: dirA, runtime_id: "rt-cli", token_ref: `file:${tokFile}`, token_at_rest: "file" });
    expect((s.agents as Array<{ root: string; recorded: boolean }>).find((r) => r.root === dirA)?.recorded).toBe(true);
    expect((s.agents as Array<{ root: string }>).some((r) => r.root === dirB)).toBe(false);
    expect(scanTexts({ init: init.stdout + init.stderr, status: status.stdout + status.stderr }, goodToken)).toEqual([]);
  }, 30_000);
});
