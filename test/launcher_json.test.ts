/**
 * The rendered `bin/burrow.template` answering a MACHINE caller with bun
 * absent: `--json` (and every `secret` call) gets one JSON document and an
 * exit code, never a prompt. `--install-bun` is the consent that runs the
 * official installer without one. Ported from the 0.8.0 desktop branch
 * (01a0d6b9) in 01a22e1d stage 1. Bun is absent from PATH in every run; a stub
 * `curl` stands in for the download.
 *
 * PATH is the box's stub dir plus the lean dir from tool-free-path.ts, never
 * `/usr/bin`: tmux's presence is decided by the stub alone. The Linux CI image
 * installs tmux at /usr/bin/tmux, so a PATH carrying /usr/bin made "no tmux
 * either" find the real one (red on CI, green on a Mac whose tmux is in
 * /opt/homebrew/bin).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { INIT_RESULT_FIELDS } from "../src/commands/init_ref.ts";
import { buildLeanBin, leanPath } from "./tool-free-path";

const TEMPLATE = resolve(import.meta.dir, "..", "bin", "burrow.template");

let workRoot: string;
let leanBin: string;
beforeAll(() => {
  workRoot = mkdtempSync(join(tmpdir(), "burrow-launcher-json."));
  leanBin = buildLeanBin(join(workRoot, "lean-bin"));
});
afterAll(() => rmSync(workRoot, { recursive: true, force: true }));

interface Box {
  home: string;
  launcher: string;
  stubBin: string;
  bunInstall: string;
}

function box({ tmux }: { tmux: boolean }): Box {
  const home = mkdtempSync(join(workRoot, "home."));
  const libDir = join(home, "lib");
  const stubBin = join(home, "stub-bin");
  mkdirSync(libDir, { recursive: true });
  mkdirSync(stubBin, { recursive: true });
  const launcher = join(home, "burrow");
  writeFileSync(launcher, readFileSync(TEMPLATE, "utf8").replaceAll("@BURROW_LIB_DIR@", libDir).replaceAll("@BURROW_VERSION@", "9.9.9-fixture"));
  chmodSync(launcher, 0o755);
  if (tmux) {
    writeFileSync(join(stubBin, "tmux"), "#!/bin/sh\necho 'tmux 3.5a'\n");
    chmodSync(join(stubBin, "tmux"), 0o755);
  }
  return { home, launcher, stubBin, bunInstall: join(home, "bun-home") };
}

/** A curl that "downloads" an installer writing a bun that echoes its argv; and unzip. */
function installStubs(b: Box): void {
  const body = join(b.stubBin, "installer-body.sh");
  writeFileSync(
    body,
    [
      "#!/bin/sh",
      'echo "installer chatter"',
      `mkdir -p ${JSON.stringify(join(b.bunInstall, "bin"))}`,
      `printf '#!/bin/sh\\nprintf "stub-bun %%s\\\\n" "$*"\\n' > ${JSON.stringify(join(b.bunInstall, "bin", "bun"))}`,
      `chmod 0755 ${JSON.stringify(join(b.bunInstall, "bin", "bun"))}`,
    ].join("\n"),
  );
  writeFileSync(
    join(b.stubBin, "curl"),
    ["#!/bin/sh", 'out=""', "while [ $# -gt 0 ]; do", '  if [ "$1" = "-o" ]; then out="$2"; shift; fi', "  shift", "done", `cat ${JSON.stringify(body)} >"$out"`].join("\n"),
  );
  chmodSync(join(b.stubBin, "curl"), 0o755);
  writeFileSync(join(b.stubBin, "unzip"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(b.stubBin, "unzip"), 0o755);
}

function run(b: Box, args: string[], stdin = "y\n") {
  const r = spawnSync(b.launcher, args, {
    input: stdin,
    encoding: "utf8",
    env: { PATH: leanPath({ stubBin: b.stubBin, leanBin }), HOME: b.home, BUN_INSTALL: b.bunInstall },
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("launcher, bun absent, machine caller", () => {
  test("`init --json`: exit 3, one document with install_bun, no prompt and nothing installed", () => {
    const b = box({ tmux: true });
    installStubs(b);
    const r = run(b, ["init", "--burrow-url", "https://x.example.invalid", "--json"]);
    expect(r.status).toBe(3);
    const doc = JSON.parse(r.stdout) as Record<string, any>;
    expect(Object.keys(doc)).toEqual([...INIT_RESULT_FIELDS]);
    expect(Object.keys(doc.connection)).toEqual(["suite_url", "runtime_id", "token_ref", "keychain_service", "dir"]);
    expect(doc.ok).toBe(false);
    expect(doc.error).toEqual({ code: "bun_missing", message: "bun is not installed or not on PATH" });
    expect(doc.deps.bun).toEqual({ present: false, version: null, path: null });
    expect(doc.deps.tmux).toEqual({ present: true, version: null, path: join(b.stubBin, "tmux") });
    expect(doc.human_steps).toEqual([
      {
        kind: "install_bun",
        text: "bun is not installed. The burrow CLI runs on bun. Install it with the official installer, then try again.",
        command: "curl -fsSL https://bun.sh/install | bash",
        url: "https://bun.sh/docs/installation",
      },
    ]);
    expect(r.stderr).not.toContain("install bun now");
    expect(existsSync(join(b.bunInstall, "bin", "bun"))).toBe(false);
  });

  test("no tmux either: both steps from one call", () => {
    const b = box({ tmux: false });
    // Constructed absence, checked: nothing on the PATH the launcher gets is tmux.
    for (const dir of leanPath({ stubBin: b.stubBin, leanBin }).split(":")) expect(existsSync(join(dir, "tmux"))).toBe(false);
    const r = run(b, ["init", "--json"]);
    expect(r.status).toBe(3);
    const doc = JSON.parse(r.stdout) as { deps: { tmux: unknown }; human_steps: Array<{ kind: string; command: string }> };
    expect(doc.deps.tmux).toEqual({ present: false, version: null, path: null });
    expect(doc.human_steps.map((s) => s.kind)).toEqual(["install_bun", "install_tmux"]);
    expect(doc.human_steps[1]?.command.length).toBeGreaterThan(0);
  });

  test("STATUS BEFORE BUN: `status --json` is a status-shaped document (no connection, no agents), bun_missing, exit 3", () => {
    // Decided in 01a22e1d stage 6: before the first Connect there is nothing
    // connected or running, and that is what the document says. On wind the
    // init-shaped answer read as "unexpected document shape" in the app.
    const b = box({ tmux: true });
    const r = run(b, ["status", "--json"]);
    expect(r.status).toBe(3);
    expect(r.stderr).toBe("");
    const doc = JSON.parse(r.stdout) as Record<string, any>;
    expect(Object.keys(doc)).toEqual(["contract_version", "suite_version", "connection", "legacy_connection", "watchdog", "agents", "human_steps", "error"]);
    expect(doc).toMatchObject({ contract_version: 1, connection: null, legacy_connection: null, agents: [] });
    expect(doc.error).toEqual({ code: "bun_missing", message: "bun is not installed or not on PATH" });
    expect(doc.human_steps.map((s: { kind: string }) => s.kind)).toEqual(["install_bun"]);
    // Positive control: any other --json verb still gets the init shape.
    const other = JSON.parse(run(b, ["harness", "--json"]).stdout) as Record<string, unknown>;
    expect(Object.keys(other)).toEqual([...INIT_RESULT_FIELDS]);
  });

  test("`secret` is always a machine verb: a document, not a 127", () => {
    const b = box({ tmux: true });
    const r = run(b, ["secret", "put", "--keychain-service", "s", "--item", "i"], "value-not-read\n");
    expect(r.status).toBe(3);
    expect((JSON.parse(r.stdout) as { error: { code: string } }).error.code).toBe("bun_missing");
    expect(r.stdout).not.toContain("value-not-read");
  });

  test("`--install-bun`: installs without a prompt, installer chatter on stderr, then re-execs the CLI", () => {
    const b = box({ tmux: true });
    installStubs(b);
    const r = run(b, ["init", "--install-bun", "--json"], "");
    expect(r.status).toBe(0);
    expect(existsSync(join(b.bunInstall, "bin", "bun"))).toBe(true);
    expect(r.stdout).toContain("stub-bun");
    expect(r.stdout).toContain("--install-bun");
    expect(r.stdout).not.toContain("installer chatter");
    expect(r.stderr).toContain("installer chatter");
    expect(r.stderr).not.toContain("install bun now");
  });

  test("a human `init` with no flags still gets the prompt", () => {
    const b = box({ tmux: true });
    installStubs(b);
    const r = run(b, ["init"], "n\n");
    expect(r.stderr.toLowerCase()).toContain("install bun now");
    expect(r.stdout).toBe("");
  });
});
