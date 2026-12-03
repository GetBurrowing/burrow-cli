/**
 * WHICH TOKEN A SESSION STARTED WITH, WITHOUT KEEPING THE TOKEN.
 *
 * A live session is reused by `burrow claude --detach` (claude.ts decide). If
 * the person pasted a new token since it started, reusing it keeps the old one
 * running: the token saved in the keychain never reaches the agent. So each
 * session's launch record carries a FINGERPRINT of the token it started with,
 * and a detached start compares it with the token it would start with now.
 *
 * HMAC-SHA256 with a local random key, first 16 hex. Not a bare hash: a bare
 * SHA of a token is a dictionary oracle for anyone who reads the state
 * directory. The key is 32 random bytes in `<state>/burrow/fingerprint.key`,
 * 0600, created once and never printed.
 */
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { ChannelStatus } from "./channel_state.ts";
import { stateEntry } from "./paths.ts";

/** `<state>/burrow/fingerprint.key`. */
export function fingerprintKeyPath(env: Record<string, string | undefined>): string {
  const home = env.HOME ?? "";
  return stateEntry("fingerprint.key", { ...env, HOME: home === "" ? "/" : home });
}

/**
 * The key, created (0600, exclusively) the first time. Null when it cannot be
 * read or made: no fingerprint is then recorded, and nothing restarts on one.
 */
export function fingerprintKey(path: string): Buffer | null {
  const read = (): Buffer | null => {
    try {
      if (!lstatSync(path).isFile()) return null;
      const key = readFileSync(path);
      return key.length === 32 ? key : null;
    } catch {
      return null;
    }
  };
  const existing = read();
  if (existing !== null) return existing;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, "wx", 0o600);
    try {
      writeSync(fd, randomBytes(32));
    } finally {
      closeSync(fd);
    }
    chmodSync(path, 0o600);
  } catch {
    // Another process made it first (EEXIST), or it cannot be made: read what is there.
  }
  return read();
}

/** The token's fingerprint under `key`: the first 16 hex of HMAC-SHA256. Pure. */
export function tokenFingerprint(key: Buffer, token: string): string {
  return createHmac("sha256", key).update(token, "utf8").digest("hex").slice(0, 16);
}

export interface TokenRestartInput {
  /** The session is live (it would be reused). */
  live: boolean;
  /** A `--detach` start. Terminal launches are unchanged. */
  detach: boolean;
  /** The fingerprint in the session's launch record; absent for a session started by 0.25.0 or earlier. */
  recordedFp: string | null | undefined;
  /** The fingerprint of the token this start resolved, or null when there is none. */
  currentFp: string | null;
  /** The session's channel, as status --json reports it. */
  channel: ChannelStatus;
}

/**
 * Restart a live session on a changed token, or reuse it. Pure.
 *
 *  - not live, or not `--detach`: reuse (nothing to decide; terminal launches unchanged);
 *  - both fingerprints known: restart exactly when they differ;
 *  - no recorded fingerprint (a session from 0.25.0 or earlier): restart only
 *    when its channel is not `connected`. A connected session is working,
 *    whatever token it holds; one that is not may be holding the old token.
 */
export function tokenRestartDecision(input: TokenRestartInput): "restart" | "reuse" {
  if (!input.live || !input.detach) return "reuse";
  if (input.recordedFp !== null && input.recordedFp !== undefined && input.recordedFp !== "") {
    if (input.currentFp === null) return "reuse";
    return input.recordedFp !== input.currentFp ? "restart" : "reuse";
  }
  return input.channel === "connected" ? "reuse" : "restart";
}
