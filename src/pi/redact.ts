/**
 * The redactor every line of engine output passes through before it reaches
 * the journal, the status file or a chat message (`burrow pi`, requirement 5).
 *
 * Two kinds of rule:
 *
 *  - KNOWN VALUES: the configured endpoint key and the runtime token (and any
 *    extra header value), replaced wherever they appear, whatever surrounds
 *    them. This is the rule that does not depend on guessing a shape.
 *  - SHAPES: a value the bridge was never told about but that looks like a
 *    credential — a `Bearer` value, an `sk-`-shaped key, URL userinfo, a
 *    `token=` query parameter, and YAML/JSON `apiKey` / `api_key` / `token` /
 *    `secret` / `password` values.
 *
 * Pure. A value shorter than {@link MIN_SECRET} is not replaced literally: a
 * two-character "secret" would shred every line and is not a real credential.
 */
export const REDACTED = "[REDACTED]";
export const MIN_SECRET = 6;

const SHAPES: [RegExp, string][] = [
  // `Authorization: Bearer abc`, `"Bearer abc"`, `bearer=abc`.
  [/\b(Bearer)\s+[^\s"',;}]+/gi, `$1 ${REDACTED}`],
  // OpenAI-style keys: `sk-...`, `sk-proj-...`.
  [/\bsk-[A-Za-z0-9_-]{6,}/g, REDACTED],
  // URL userinfo: scheme://user:pass@host or scheme://token@host.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi, `$1${REDACTED}@`],
  // A token or key in a query string.
  [/([?&](?:token|access_token|api_key|apikey|key)=)[^&\s"']+/gi, `$1${REDACTED}`],
  // JSON: "apiKey": "value" (also api_key, token, secret, password, authorization).
  [/("(?:api[_-]?key|apikey|token|secret|password|authorization|auth)"\s*:\s*)"[^"]*"/gi, `$1"${REDACTED}"`],
  // YAML / env / CLI: apiKey: value, api_key=value, token: 'value'.
  [/\b((?:api[_-]?key|apikey|token|secret|password)\s*[:=]\s*)(['"]?)[^\s'",}&]+\2/gi, `$1$2${REDACTED}$2`],
];

export type Redactor = (text: string) => string;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A redactor for these known secret values plus the shape rules. */
export function makeRedactor(secrets: readonly (string | undefined)[]): Redactor {
  const known = [...new Set(secrets.filter((s): s is string => typeof s === "string" && s.length >= MIN_SECRET))]
    // Longest first, so a secret that contains another is replaced whole.
    .sort((a, b) => b.length - a.length);
  const literal = known.length === 0 ? null : new RegExp(known.map(escapeRe).join("|"), "g");
  return (text: string): string => {
    let out = literal === null ? text : text.replace(literal, REDACTED);
    for (const [re, to] of SHAPES) out = out.replace(re, to);
    return out;
  };
}
