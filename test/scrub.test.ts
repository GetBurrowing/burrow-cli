/**
 * src/scrub.ts: what is hidden from a child's last lines before they leave
 * the CLI, and what stays readable.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HIDDEN, childLastLines, hidesValue, scrubContext, scrubLines, scrubText } from "../src/scrub.ts";
import { canary } from "./leak-scan.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), `burrow-scrub-${process.pid}-`));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the scrubber table", () => {
  test("hidden: a planted runtime token, a *_BOT_TOKEN value, URL userinfo, a /bot<long>/ segment, Bearer and key=", () => {
    const token = canary("rt");
    const bot = "7712345678:AAHk3vQ9xZ2pL0mN8rT4sW6yB1cD5eF7gH9";
    const home = join(dir, "h");
    mkdirSync(home);
    writeFileSync(join(home, ".env"), `TELEGRAM_BOT_TOKEN=${bot}\nLOG_LEVEL=info\nPORT=8080\nDEBUG=true\nWORKERS=1\n`);
    writeFileSync(join(home, "config.yaml"), "model:\n  provider: openrouter\n  default: anthropic/claude-x\n  base_url: https://openrouter.example.invalid/api/v1\n");
    const ctx = scrubContext([token], home);
    const lines = [
      `debug: runtime token ${token} accepted`,
      `telegram: ${bot}`,
      "fetching https://agent:hunter2pass@burrow.example.invalid/x",
      `POST https://api.telegram.example.invalid/bot${bot}/getMe`,
      "POST https://api.telegram.example.invalid/bot7712345678AAHk3vQ9xZ2pL0mN8rT4s/sendMessage",
      "Authorization: Bearer abcdefghij0123456789",
      "retrying with api_key=zzzz9999yyyy8888",
      "GET https://h.example.invalid/x?api_key=abc123def456&page=2",
    ];
    const out = scrubLines(lines, ctx);
    for (const l of out) expect(l).toContain(HIDDEN);
    const joined = out.join("\n");
    for (const secret of [token, bot, "hunter2pass", "abcdefghij0123456789", "zzzz9999yyyy8888", "abc123def456", "7712345678AAHk3vQ9xZ2pL0mN8rT4s"]) {
      expect(joined.includes(secret)).toBe(false);
    }
    // ...while the parts around them stay readable.
    expect(out[2]).toBe(`fetching https://${HIDDEN}@burrow.example.invalid/x`);
    expect(out[7]).toContain("page=2");
  });

  test("readable: 1, true, info, a port, a host, a path, a model id, a version", () => {
    const home = join(dir, "h");
    mkdirSync(home);
    writeFileSync(join(home, ".env"), "LOG_LEVEL=info\nPORT=8080\nDEBUG=true\nWORKERS=1\nHOST=gateway.example.invalid\nMODEL=anthropic/claude-sonnet-4-5\n");
    const ctx = scrubContext([], home);
    const lines = [
      "workers=1 debug=true level=info",
      "listening on gateway.example.invalid:8080",
      "loaded /opt/hermes/config.yaml",
      "model anthropic/claude-sonnet-4-5 via openrouter",
      "Hermes Agent v0.21.5 (2026.9.24)",
      "Auth: none",
      "token_file: /home/x/.hermes/mcp-tokens/burrow-platform.runtime-token",
    ];
    expect(scrubLines(lines, ctx)).toEqual(lines);
  });

  test("by-value rules: secret-named keys hide 6+ char non-path values; other values hide only when opaque", () => {
    expect(hidesValue("OPENAI_API_KEY", "sk-proj-0123456789abcdef")).toBe(true);
    expect(hidesValue("auth.password", "correct horse")).toBe(true);
    expect(hidesValue("BURROW_RUNTIME_TOKEN_FILE", "/x/y/token")).toBe(false);
    expect(hidesValue("SOME_TOKEN", "true")).toBe(false);
    expect(hidesValue("SESSION", "aB3dE5fG7hJ9kL1m")).toBe(true);
    expect(hidesValue("model.default", "anthropic/claude-x")).toBe(false);
    expect(hidesValue("terminal.backend", "local")).toBe(false);
    expect(hidesValue("PORT", "8080")).toBe(false);
  });

  test("bare key=value / key: value at the start of a line is hidden; a word merely containing a keyword is not", () => {
    const ctx = { values: [] };
    const hidden = ["token: abcdefgh12345", "password=hunter2pass", "api_key=zz99yy88xx77", "secret: s3cr3t-value", "auth=Zm9vOmJhcg==", "authToken: qwertyuiop123", "BOT_TOKEN=9988776655"];
    for (const line of hidden) {
      const out = scrubText(line, ctx);
      expect(`${line} -> ${out}`).toBe(`${line} -> ${line.replace(/([=:]\s*).*$/, `$1${HIDDEN}`)}`);
    }
    // Word-bounded: these contain a keyword but name no secret, so they stay readable.
    const readable = ["keyboard: on", "monkey=banana42split", "author: someone-with-a-long-name-123", "tokenizer: cl100k_base_v2x", "token: true", "password: 8080", "auth: none"];
    expect(readable.map((l) => scrubText(l, ctx))).toEqual(readable);
  });

  test("childLastLines keeps the last 8 non-empty lines of stderr+stdout, ANSI stripped, scrubbed", () => {
    const err = Array.from({ length: 10 }, (_, i) => `\x1b[31merr ${i}\x1b[0m`).join("\n");
    const out = childLastLines(`${err}\n\n`, "final secret-sauce-123456\n", { values: ["secret-sauce-123456"] });
    expect(out).toHaveLength(8);
    expect(out[0]).toBe("err 3");
    expect(out[7]).toBe(`final ${HIDDEN}`);
  });

  test("a value containing another is hidden whole", () => {
    expect(scrubText("x abcdef123456XYZ y", { values: ["abcdef123456", "abcdef123456XYZ"].sort((a, b) => b.length - a.length) })).toBe(`x ${HIDDEN} y`);
  });
});
