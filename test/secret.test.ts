/**
 * `burrow secret put|delete`: the only keychain writers the desktop app runs.
 * Ported from the 0.8.0 desktop branch (01a0d6b9 stage 1) in 01a22e1d stage 1.
 *
 * `security` is an in-process fake keychain behind the injected exec seam. It
 * records every argv AND the bytes each call received on stdin, so the tests
 * can show where the value went: into `security -i`'s stdin, hex-encoded, and
 * nowhere else — not argv, not the document, not stderr.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
  ITEM_LABEL,
  SECURITY_TIMEOUT_MS,
  addCommandLine,
  parseSecretArgs,
  runSecret,
  runSecretInner,
  sha256Prefix,
  type SecretDeps,
} from "../src/commands/secret.ts";
import { SECURITY_BIN, SECURITY_TIMED_OUT } from "../src/token_ref.ts";
import { canary, scanText, scanTexts } from "./leak-scan.ts";

interface Call {
  bin: string;
  args: string[];
  stdin: string | undefined;
}

/** A fake keychain: `-i` stdin commands write, find-generic-password reads, delete removes. */
function fakeKeychain(options: { writeExit?: number; readBack?: (v: string) => string } = {}) {
  const items = new Map<string, string>();
  const calls: Call[] = [];
  const exec: NonNullable<SecretDeps["exec"]> = async (bin, args, stdin) => {
    calls.push({ bin, args, stdin });
    if (args[0] === "-i") {
      if ((options.writeExit ?? 0) !== 0) return { exitCode: options.writeExit as number, stdout: "" };
      const m = /^add-generic-password -U -s "([^"]+)" -a "([^"]+)" -l "Burrow CLI" -X ([0-9a-f]+)\n$/.exec(stdin ?? "");
      if (m === null) return { exitCode: 1, stdout: "" };
      items.set(`${m[1]}\u0000${m[2]}`, Buffer.from(m[3] as string, "hex").toString("utf8"));
      return { exitCode: 0, stdout: "" };
    }
    if (args[0] === "find-generic-password") {
      const v = items.get(`${args[2]}\u0000${args[4]}`);
      if (v === undefined) return { exitCode: 44, stdout: "" };
      return { exitCode: 0, stdout: `${options.readBack ? options.readBack(v) : v}\n` };
    }
    if (args[0] === "delete-generic-password") {
      const key = `${args[2]}\u0000${args[4]}`;
      if (!items.has(key)) return { exitCode: 44, stdout: "" };
      items.delete(key);
      return { exitCode: 0, stdout: "" };
    }
    return { exitCode: 2, stdout: "" };
  };
  return { items, calls, exec };
}

function deps(k: ReturnType<typeof fakeKeychain>, stdin: string | null): SecretDeps {
  return {
    platform: "darwin",
    exec: k.exec,
    readStdin: async () => (stdin === null ? { tty: true } : { tty: false, value: stdin }),
  };
}

const SVC = `burrow-cli-test-${process.pid}`;
const ITEM = "RUNTIME_TOKEN.rt-01a22e1d";
const PUT = ["put", "--keychain-service", SVC, "--item", ITEM];

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) };
}

describe("burrow secret put", () => {
  test("writes through `security -i` on stdin, reads back, and prints names and a sha256 prefix", async () => {
    const value = canary("tok");
    const k = fakeKeychain();
    const sink = io();
    const code = await runSecret(PUT, deps(k, `${value}\n`), sink);
    expect(code).toBe(0);
    const doc = JSON.parse(sink.out.join(""));
    expect(doc).toEqual({
      contract_version: 1,
      ok: true,
      action: "put",
      service: SVC,
      item: ITEM,
      sha256_prefix: sha256Prefix(value),
      human_steps: [],
      error: null,
    });
    expect(doc.sha256_prefix).toMatch(/^[0-9a-f]{12}$/);
    // The keychain holds exactly the value (one trailing newline stripped).
    expect(k.items.get(`${SVC}\u0000${ITEM}`)).toBe(value);
    // Absolute binary; the write then the read-back.
    expect(k.calls.map((c) => [c.bin, c.args[0]])).toEqual([
      [SECURITY_BIN, "-i"],
      [SECURITY_BIN, "find-generic-password"],
    ]);
  });

  test("LEAK: the value is in no argv, not the document, not stderr — only security's stdin, hex", async () => {
    const value = canary("tok");
    const k = fakeKeychain();
    const sink = io();
    await runSecret(PUT, deps(k, value), sink);
    const hex = Buffer.from(value).toString("hex");
    const argv = k.calls.map((c) => [c.bin, ...c.args].join(" ")).join("\n");
    expect(scanTexts({ argv, stdout: sink.out.join(""), stderr: sink.err.join("") }, value)).toEqual([]);
    expect(argv.includes(hex)).toBe(false);
    // Positive control: the scanner and this harness CAN see the value where it is sanctioned.
    expect(k.calls[0]?.stdin).toBe(addCommandLine(SVC, ITEM, value));
    expect(k.calls[0]?.stdin?.includes(hex)).toBe(true);
    expect(scanText("planted", `x ${value} y`, value).length).toBeGreaterThan(0);
  });

  test("a terminal on stdin is refused (exit 2): a typed value would echo", async () => {
    const k = fakeKeychain();
    const r = await runSecretInner(PUT, deps(k, null));
    expect(r.exitCode).toBe(2);
    expect(r.result.error?.code).toBe("stdin_is_tty");
    expect(k.calls).toEqual([]);
  });

  test("an empty value is refused (exit 2) and nothing is written", async () => {
    const k = fakeKeychain();
    for (const empty of ["", "\n"]) {
      const r = await runSecretInner(PUT, deps(k, empty));
      expect(r.exitCode).toBe(2);
      expect(r.result.error?.code).toBe("secret_empty");
    }
    expect(k.calls).toEqual([]);
  });

  test("STDIN ONLY: a value flag is refused (exit 2) without repeating it, and security never runs", async () => {
    const value = canary("tok");
    for (const args of [
      [...PUT, "--value", value],
      [...PUT, `--value=${value}`],
      [...PUT, "--token", value],
      [...PUT, `--token=${value}`],
      [...PUT, "--password", value],
      [...PUT, "-w", value],
      [...PUT, value],
    ]) {
      const k = fakeKeychain();
      const sink = io();
      expect(await runSecret(args, deps(k, "x"), sink)).toBe(2);
      expect(scanTexts({ out: sink.out.join(""), err: sink.err.join("") }, value)).toEqual([]);
      expect(k.calls).toEqual([]);
    }
  });

  test("a locked keychain (security exit 36, what ssh gets) is blocked on a human: exit 3, keychain_unlock", async () => {
    const k = fakeKeychain({ writeExit: 36 });
    const r = await runSecretInner(PUT, deps(k, canary()));
    expect(r.exitCode).toBe(3);
    expect(r.result.error?.code).toBe("keychain_locked");
    expect(r.result.human_steps.map((s) => s.kind)).toEqual(["keychain_unlock"]);
    expect(r.result.human_steps[0]?.command).toContain("security unlock-keychain");
    expect(r.result.human_steps[0]?.url).toStartWith("https://support.apple.com/");
  });

  test("a security that never answers is killed and reported as a human step (exit 3), not a hang", async () => {
    const k = fakeKeychain({ writeExit: SECURITY_TIMED_OUT });
    const r = await runSecretInner(PUT, deps(k, canary()));
    expect(r.exitCode).toBe(3);
    expect(r.result.human_steps[0]?.kind).toBe("keychain_unlock");
    expect(r.result.human_steps[0]?.text).toContain("did not answer in time");
  });

  test("the live runner kills a security that hangs (measured: a HOME with no login keychain makes it wait)", async () => {
    const dir = (await import("node:fs")).mkdtempSync(`${(await import("node:os")).tmpdir()}/burrow-secret-hang-`);
    const bin = `${dir}/security`;
    (await import("node:fs")).writeFileSync(bin, "#!/bin/sh\nexec sleep 60\n");
    (await import("node:fs")).chmodSync(bin, 0o755);
    const started = Date.now();
    const r = await runSecretInner(PUT, { platform: "darwin", securityBin: bin, readStdin: async () => ({ tty: false, value: "v" }) });
    expect(r.exitCode).toBe(3);
    expect(Date.now() - started).toBeLessThan(SECURITY_TIMEOUT_MS + 5_000);
    (await import("node:fs")).rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  test("another write failure is exit 1, not a human step", async () => {
    const r = await runSecretInner(PUT, deps(fakeKeychain({ writeExit: 45 }), canary()));
    expect(r.exitCode).toBe(1);
    expect(r.result.error?.code).toBe("keychain_write_failed");
  });

  test("a read-back that differs is a failure (exit 1), and the mismatch prints no value", async () => {
    const value = canary("tok");
    const k = fakeKeychain({ readBack: (v) => `${v}x` });
    const sink = io();
    expect(await runSecret(PUT, deps(k, value), sink)).toBe(1);
    const doc = JSON.parse(sink.out.join(""));
    expect(doc.error.code).toBe("keychain_readback_mismatch");
    expect(doc.sha256_prefix).toBeNull();
    expect(scanTexts({ out: sink.out.join(""), err: sink.err.join("") }, value)).toEqual([]);
  });

  test("off macOS it is refused (exit 2) and security is never run", async () => {
    const k = fakeKeychain();
    const r = await runSecretInner(PUT, { ...deps(k, "x"), platform: "linux" });
    expect(r.exitCode).toBe(2);
    expect(r.result.error?.code).toBe("keychain_unsupported_platform");
    expect(k.calls).toEqual([]);
  });

  test("names must be plain words: whitespace, quotes and backslashes are refused", () => {
    for (const bad of ["a b", 'a"b', "a\\b", "a'b", "a\nb"]) {
      expect(() => parseSecretArgs(["put", "--keychain-service", "svc", "--item", bad])).toThrow();
      expect(() => parseSecretArgs(["put", "--keychain-service", bad, "--item", "i"])).toThrow();
    }
    expect(parseSecretArgs(["delete", "--keychain-service=svc", "--item=RUNTIME_TOKEN.x"])).toEqual({
      action: "delete",
      service: "svc",
      item: "RUNTIME_TOKEN.x",
    });
  });
});

describe("burrow secret delete", () => {
  test("removes an item; deleting an absent one is ok with deleted: false", async () => {
    const k = fakeKeychain();
    await runSecretInner(PUT, deps(k, "v"));
    const del = ["delete", "--keychain-service", SVC, "--item", ITEM];
    const first = await runSecretInner(del, deps(k, null));
    expect(first.exitCode).toBe(0);
    expect(first.result).toMatchObject({ ok: true, action: "delete", deleted: true });
    expect(k.items.size).toBe(0);
    const again = await runSecretInner(del, deps(k, null));
    expect(again.exitCode).toBe(0);
    expect(again.result.deleted).toBe(false);
    expect(k.calls.at(-1)?.args).toEqual(["delete-generic-password", "-s", SVC, "-a", ITEM]);
  });
});

describe("burrow secret: stdin is the only way in, and the label says Burrow", () => {
  test("STDIN ONLY: put writes exactly what arrived on stdin, whatever else is on the command line", async () => {
    const fromStdin = canary("stdin");
    const k = fakeKeychain();
    const r = await runSecretInner(PUT, deps(k, fromStdin));
    expect(r.exitCode).toBe(0);
    expect(k.items.get(`${SVC}\u0000${ITEM}`)).toBe(fromStdin);
    // The argv `security` ran with carries names only.
    for (const c of k.calls) expect(c.args.join(" ").includes(fromStdin)).toBe(false);
  });

  test("LABEL: every write names the item `Burrow CLI` (-l), what Keychain Access and prompts show", () => {
    expect(ITEM_LABEL).toBe("Burrow CLI");
    const line = addCommandLine(SVC, ITEM, "v");
    expect(line).toContain(' -l "Burrow CLI" ');
    expect(line.startsWith(`add-generic-password -U -s "${SVC}" -a "${ITEM}" -l "Burrow CLI" -X `)).toBe(true);
  });

  test("the CLI dispatches `secret`: a literal flag through the real entry point exits 2 with one JSON document", () => {
    const value = canary("argv");
    const cli = resolve(import.meta.dir, "..", "src", "cli.ts");
    const p = spawnSync(process.execPath, [cli, "secret", ...PUT, "--token", value], {
      input: "",
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    });
    expect(p.status).toBe(2);
    const doc = JSON.parse(p.stdout) as { ok: boolean; error: { code: string } };
    expect(doc.ok).toBe(false);
    expect(doc.error.code).toBe("literal_secret_refused");
    expect(scanTexts({ out: p.stdout, err: p.stderr }, value)).toEqual([]);
  });
});

/*
 * The REAL keychain, opt-in: BURROW_TEST_REAL_KEYCHAIN=1 on a Mac with an
 * unlocked login keychain. Items go only under a throwaway service
 * (`burrow-cli-test-<pid>`), are deleted at the end, and are checked by EXIT
 * CODE only: `find-generic-password` without -w or -g prints attributes, never
 * the value, and its output is discarded here anyway.
 */
const REAL = process.platform === "darwin" && process.env.BURROW_TEST_REAL_KEYCHAIN === "1";
describe.skipIf(!REAL)("burrow secret against the real login keychain (opt-in)", () => {
  const cli = resolve(import.meta.dir, "..", "src", "cli.ts");
  const exists = (): number =>
    spawnSync(SECURITY_BIN, ["find-generic-password", "-s", SVC, "-a", ITEM], { stdio: "ignore" }).status ?? -1;
  // The item's label, from its ATTRIBUTES (no -w, no -g: the value is not in this output). Never printed.
  const LABEL_LINE = (label: string) => new RegExp(`^\\s*(0x00000007|"labl") <blob>="${label}"$`, "m");
  const attributes = (): string =>
    spawnSync(SECURITY_BIN, ["find-generic-password", "-s", SVC, "-a", ITEM], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).stdout ?? "";
  const run = (args: string[], input: string) =>
    spawnSync(process.execPath, [cli, "secret", ...args], { input, encoding: "utf8", env: { ...process.env, TMUX: "" } });
  // Belt and braces: whatever the test did, the throwaway item does not outlive the run.
  // (A failed assertion mid-test once left one behind on rock, 2026-11-30.)
  afterAll(() => {
    spawnSync(SECURITY_BIN, ["delete-generic-password", "-s", SVC, "-a", ITEM], { stdio: "ignore" });
  });

  test("put writes a `Burrow CLI` item read back by sha only; delete removes it; none is left", () => {
    const value = canary("real");
    try {
      const put = run(PUT, value);
      expect(put.status).toBe(0);
      expect(scanTexts({ out: put.stdout, err: put.stderr }, value)).toEqual([]);
      expect((JSON.parse(put.stdout) as { sha256_prefix: string }).sha256_prefix).toBe(sha256Prefix(value));
      expect(exists()).toBe(0);
      // A `-l` filter on find-generic-password does NOT discriminate (measured: `-l "Not Burrow"`
      // also exited 0), so the label is read from the attribute lines instead.
      const attrs = attributes();
      expect(LABEL_LINE("Burrow CLI").test(attrs)).toBe(true);
      // Positive control: the same matcher says no to another label.
      expect(LABEL_LINE("Not Burrow").test(attrs)).toBe(false);
      expect(scanTexts({ attrs }, value)).toEqual([]);
    } finally {
      const del = run(["delete", "--keychain-service", SVC, "--item", ITEM], "");
      expect(del.status).toBe(0);
    }
    expect(exists()).toBe(44);
  }, 60_000);
});
