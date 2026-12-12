/**
 * Hiding secrets in text a child tool printed, before it leaves the CLI: the
 * `error.last_lines` of every machine document, and anything the desktop app
 * writes to its own log from them. The CLI scrubs; the app never needs to.
 *
 * BY VALUE FIRST, then by pattern:
 *
 *  1. The values this process knows are secret (the runtime token when it was
 *     read, the model key: the writer's `state.secrets`).
 *  2. Values of `.env` and config.yaml keys whose NAME says secret (KEY,
 *     TOKEN, SECRET, PASSWORD, AUTH; a `*_FILE` name holds a path, not a
 *     value).
 *  3. Other `.env` / config.yaml values of 8+ characters that are not a plain
 *     word, number, boolean, host, path, URL or short-segmented identifier.
 *  4. In URLs: the userinfo, the values of key/token-like query parameters,
 *     and opaque path segments of 20+ characters (a letter and a digit, no
 *     spaces: `/bot123456:AAH.../`).
 *  5. Patterns: `Bearer <x>`, and `<name containing key|token|secret|password|auth>=<x>` or `: <x>`.
 *
 * The replacement is {@link HIDDEN}. Values are read by parsing, held in
 * memory for the length of one scrub context, and never logged.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export const HIDDEN = "•••• hidden";

/** Names whose values are secret. A `_FILE` / `_PATH` name holds a path. */
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL/i;
const PATH_NAME = /(_FILE|_PATH|_DIR)$/i;

export interface ScrubContext {
  /** Exact values to hide wherever they appear (each 4+ characters). */
  values: string[];
}

const requireLazy = createRequire(import.meta.url);
function parseYaml(text: string): unknown {
  const { parse } = requireLazy("yaml") as { parse: (t: string) => unknown };
  return parse(text);
}

const isNumber = (v: string) => /^-?\d+(\.\d+)?$/.test(v);
const isBoolean = (v: string) => /^(true|false|yes|no|on|off|null|none)$/i.test(v);
const isWord = (v: string) => /^[A-Za-z][A-Za-z _-]*$/.test(v);
const isHost = (v: string) => /^(localhost|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)(:\d+)?$/.test(v) && /[A-Za-z]/.test(v);
const isPath = (v: string) => /^(~|\.{1,2})?\//.test(v);
const isUrl = (v: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(v);
/** `anthropic/claude-x`, `gpt-4o-mini`, `en_US.UTF-8`: segments of at most 12 characters. */
const isIdentifier = (v: string) => /^[A-Za-z0-9]+([._/:-][A-Za-z0-9]+)*$/.test(v) && v.split(/[._/:-]/).every((s) => s.length <= 12);

/** A value that is readable as-is (rule 3's exemptions). */
export function isPlainValue(v: string): boolean {
  return isNumber(v) || isBoolean(v) || isWord(v) || isHost(v) || isPath(v) || isUrl(v) || isIdentifier(v);
}

/** Every (name, value) leaf of a parsed YAML document, the name being the leaf's dotted path. */
function leaves(node: unknown, path: string, out: [string, string][]): void {
  if (node === null || node === undefined) return;
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
    out.push([path, String(node)]);
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((x, i) => leaves(x, `${path}[${i}]`, out));
    return;
  }
  if (typeof node === "object") for (const [k, v] of Object.entries(node as Record<string, unknown>)) leaves(v, path === "" ? k : `${path}.${k}`, out);
}

/** The (name, value) pairs of a .env text. */
export function envPairs(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m === null) continue;
    out.push([m[1] as string, (m[2] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2")]);
  }
  return out;
}

/** Whether one (name, value) pair's value is to be hidden by value (rules 2 and 3). */
export function hidesValue(name: string, value: string): boolean {
  if (value.length < 4) return false;
  const last = name.split(/[.[\]]/).filter((s) => s !== "").pop() ?? name;
  if (SECRET_NAME.test(last) && !PATH_NAME.test(last)) return !(isPath(value) || isNumber(value) || isBoolean(value) || value.length < 6);
  return value.length >= 8 && !isPlainValue(value);
}

/**
 * The scrub context for a Hermes home: `secrets`, plus the values of its
 * .env and config.yaml that {@link hidesValue} picks. Never throws; an
 * unreadable file contributes nothing.
 */
export function scrubContext(secrets: readonly string[], hermesHome?: string | null): ScrubContext {
  const values = new Set<string>(secrets.filter((s) => s.length >= 4));
  if (hermesHome !== undefined && hermesHome !== null && hermesHome !== "") {
    try {
      for (const [n, v] of envPairs(readFileSync(join(hermesHome, ".env"), "utf8"))) if (hidesValue(n, v)) values.add(v);
    } catch {
      // no .env
    }
    try {
      const pairs: [string, string][] = [];
      leaves(parseYaml(readFileSync(join(hermesHome, "config.yaml"), "utf8")), "", pairs);
      for (const [n, v] of pairs) if (hidesValue(n, v)) values.add(v);
    } catch {
      // no or unparseable config.yaml
    }
  }
  // Longest first, so a value containing another is hidden whole.
  return { values: [...values].sort((a, b) => b.length - a.length) };
}

const QUERY_SECRET = /^(.*(key|token|secret|password|passwd|auth|sig|signature|credential).*)$/i;

function scrubUrl(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#\s]*)([^?#\s]*)(\?[^#\s]*)?(#\S*)?$/i.exec(url);
  if (m === null) return url;
  let [, scheme, authority, path, query, frag] = m as unknown as [string, string, string, string, string | undefined, string | undefined];
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = `${HIDDEN}@${authority.slice(at + 1)}`;
  path = path
    .split("/")
    .map((seg) => (seg.length >= 20 && /^[^\s]+$/.test(seg) && /[A-Za-z]/.test(seg) && /\d/.test(seg) ? HIDDEN : seg))
    .join("/");
  if (query !== undefined) {
    query = `?${query
      .slice(1)
      .split("&")
      .map((kv) => {
        const i = kv.indexOf("=");
        if (i < 0) return kv;
        return QUERY_SECRET.test(kv.slice(0, i)) ? `${kv.slice(0, i)}=${HIDDEN}` : kv;
      })
      .join("&")}`;
  }
  return `${scheme}${authority}${path}${query ?? ""}${frag ?? ""}`;
}

/** The words a key name is made of: split at `_`, `-` and camelCase humps, lowercased. */
export function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter((w) => w !== "")
    .map((w) => w.toLowerCase());
}

const SECRET_WORDS = new Set(["key", "keys", "apikey", "token", "tokens", "secret", "secrets", "password", "passwords", "passwd", "auth", "authorization", "credential", "credentials"]);

/**
 * Whether a `name=` / `name:` names a secret: one of its WORDS (nameWords) is
 * key, token, secret, password, auth or a plural/compound of them. Word-bounded,
 * so `keyboard`, `monkey` or `author` are not, while a bare `token`, `api_key`,
 * `BOT_TOKEN` and `authToken` are, at the start of a line as anywhere else.
 */
export function isSecretName(name: string): boolean {
  return nameWords(name).some((w) => SECRET_WORDS.has(w));
}

/** One line, scrubbed. */
export function scrubText(text: string, ctx: ScrubContext): string {
  let out = text;
  for (const v of ctx.values) if (out.includes(v)) out = out.split(v).join(HIDDEN);
  out = out.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (u) => scrubUrl(u));
  out = out.replace(/\b(Bearer|Basic|Token)\s+(?!••••)[A-Za-z0-9._~+/=-]{6,}/g, (_m, kind: string) => `${kind} ${HIDDEN}`);
  out = out.replace(
    /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/g,
    (m, name: string, sep: string, value: string) => {
      if (!isSecretName(name) || PATH_NAME.test(name)) return m;
      const bare = value.replace(/^(["'])(.*)\1$/, "$2");
      // Readable: booleans, paths, short plain words, and numbers under 6 digits (a port, a count); a longer digit string is hidden.
      if (bare.startsWith("••••") || (isNumber(bare) && bare.length < 6) || isBoolean(bare) || isPath(bare) || (isWord(bare) && bare.length <= 10) || bare.length < 4) return m;
      return `${name}${sep}${HIDDEN}`;
    },
  );
  return out;
}

/** Lines, scrubbed (the documents' `last_lines`). */
export function scrubLines(lines: readonly string[], ctx: ScrubContext): string[] {
  return lines.map((l) => scrubText(l, ctx));
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** How many lines a document's `error.last_lines` keeps. */
export const LAST_LINES = 8;

/** The last {@link LAST_LINES} non-empty lines of a child's combined stderr+stdout, ANSI stripped and scrubbed. */
export function childLastLines(stderr: string, stdout: string, ctx: ScrubContext): string[] {
  const lines = `${stderr}\n${stdout}`
    .replace(ANSI, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim() !== "");
  return scrubLines(lines.slice(-LAST_LINES), ctx);
}
