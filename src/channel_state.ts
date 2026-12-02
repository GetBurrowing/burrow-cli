/**
 * THE CHANNEL'S REAL STATE, PER SESSION.
 *
 * Before 0.26.0 `burrow status --json` reported `channel: "unknown"` for every
 * agent: nothing on this machine could see whether a Claude agent's Burrow
 * channel had joined. The channel server (burrow-channel-claude-code) knows,
 * and says so on its stderr, but Claude Code owns that stream. `burrow
 * channel-run` (channel_run.ts) now sits between Claude Code and the channel
 * server, passes stderr through unchanged, and folds each line into a small
 * state file. This module is the pure half: the line classifier, the fold, the
 * file's shape and path, and the mapping `status --json` reports.
 *
 * THE FILE NEVER HOLDS A LOG LINE. A join-failure reason is server-controlled
 * text; only the state WORD, timestamps, a count and the channel's pid are
 * written. The lines themselves carry no token (the channel puts the token in
 * the socket params, never in the logged url), and they still never land here.
 *
 * The file sits beside the session's launch and consent records:
 * `<state>/burrow/sessions/<session>.channel.json`, 0600, written atomically.
 */
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stateEntry } from "./paths.ts";
import type { SessionState } from "./tmux.ts";

/** The variable `burrow claude` sets on the tmux session it creates, naming it. */
export const SESSION_ENV = "BURROW_SESSION";

/** What one stderr line of the channel server says happened, or null for anything else. */
export type ChannelEvent = "connecting" | "open" | "joined" | "closed" | "join_failed";

/** The word the state file records. `refused`: Burrow refused the token (decided by a probe, not by a line). */
export type ChannelWord = "connecting" | "open" | "joined" | "closed" | "join_failed" | "refused";

/** The `channel` field of a `status --json` agent row. */
export type ChannelStatus = "connected" | "connecting" | "not_connected" | "refused" | "unknown";

/**
 * `[<tag>-client <iso time>] `: the prefix the channel server's `log()` puts on
 * every line. Optional here: a line without it classifies the same.
 */
const LOG_PREFIX = /^\[[a-z]+-client [^\]]*\]\s*/;

/**
 * One stderr line → the event it reports. Pure. Matched on the channel
 * server's own wording at its pinned ref (the fixture in
 * test/channel_state.test.ts cites the file's sha), anchored at the start of
 * the message so a reason or url that happens to contain a keyword cannot
 * match a different event.
 */
export function classifyChannelLine(line: string): ChannelEvent | null {
  const msg = line.replace(/\r?\n$/, "").replace(LOG_PREFIX, "");
  if (/^connecting to \S+ \(attempt \d+\)$/.test(msg)) return "connecting";
  if (msg === "socket open") return "open";
  if (/^joined \S+$/.test(msg)) return "joined";
  if (/^socket closed \(/.test(msg)) return "closed";
  if (/^socket error: /.test(msg)) return "closed";
  if (/^connect failed synchronously: /.test(msg)) return "closed";
  if (/^connect threw: /.test(msg)) return "closed";
  if (/^failed to join \S+: /.test(msg)) return "join_failed";
  if (/^join \S+ timed out/.test(msg)) return "join_failed";
  return null;
}

/** The state file. No line, no reason, no token: a word, times, a count and a pid. */
export interface ChannelRecord {
  version: 1;
  state: ChannelWord;
  /** When `state` last changed. ISO time. */
  since: string;
  /** Connection attempts since the last `joined`. */
  attempts_since_join: number;
  /** The channel server's pid (the child `channel-run` spawned). */
  channel_pid: number;
  updated_at: string;
}

/** The record plus what the fold needs between lines. Lives in channel-run's memory only. */
export interface ChannelTracker {
  record: ChannelRecord;
  /** Connection attempts that failed (closed) with no `socket open`, consecutively. */
  failedAttempts: number;
  /**
   * Whether the current attempt is already settled: it counted as failed (an
   * error and its close are ONE failure), or its socket opened (its close is
   * then an outage after a working socket, not a refusal).
   */
  attemptSettled: boolean;
  /** Bumped on every `open` or `joined`: a probe that started before one must not mark the channel refused. */
  generation: number;
}

/** Consecutive failed attempts, with no socket open, before the credential probe runs. */
export const PROBE_AFTER_FAILURES = 2;

/** The least time between two credential probes for one runtime. */
export const PROBE_INTERVAL_MS = 5 * 60 * 1000;

export function newTracker(pid: number, now: Date): ChannelTracker {
  const at = now.toISOString();
  return {
    record: { version: 1, state: "connecting", since: at, attempts_since_join: 0, channel_pid: pid, updated_at: at },
    failedAttempts: 0,
    attemptSettled: false,
    generation: 0,
  };
}

function withState(t: ChannelTracker, state: ChannelWord, now: Date): ChannelRecord {
  const at = now.toISOString();
  return { ...t.record, state, since: state === t.record.state ? t.record.since : at, updated_at: at };
}

/**
 * Fold one event into the tracker. Pure.
 *
 * `refused` is sticky against further failures (every retry fails the same
 * way) and cleared by `socket open` or `joined`: either means Burrow accepted
 * the socket.
 */
export function foldChannelEvent(t: ChannelTracker, ev: ChannelEvent, now: Date): ChannelTracker {
  switch (ev) {
    case "connecting": {
      const next = { ...t, attemptSettled: false };
      const record = withState(t, t.record.state === "refused" ? "refused" : "connecting", now);
      return { ...next, record: { ...record, attempts_since_join: t.record.attempts_since_join + 1 } };
    }
    case "open":
      return { ...t, failedAttempts: 0, attemptSettled: true, generation: t.generation + 1, record: withState(t, "open", now) };
    case "joined":
      return {
        ...t,
        failedAttempts: 0,
        attemptSettled: true,
        generation: t.generation + 1,
        record: { ...withState(t, "joined", now), attempts_since_join: 0 },
      };
    case "closed": {
      const failed = t.attemptSettled ? t.failedAttempts : t.failedAttempts + 1;
      return {
        ...t,
        failedAttempts: failed,
        attemptSettled: true,
        record: withState(t, t.record.state === "refused" ? "refused" : "closed", now),
      };
    }
    case "join_failed":
      return { ...t, record: withState(t, "join_failed", now) };
  }
}

/** Whether the fold has reached the point where only a probe can tell a refused token from an outage. */
export function wantsProbe(t: ChannelTracker): boolean {
  return t.failedAttempts >= PROBE_AFTER_FAILURES;
}

/**
 * A credential probe verdict (doctor.ts ProbeVerdict) → whether the channel is
 * refused. ONLY `rejected`: an outage (`unreachable`), a gateway page or an
 * unreadable answer says nothing about the token.
 */
export function refusedByVerdict(verdict: string): boolean {
  return verdict === "rejected";
}

/**
 * Apply a probe verdict that was asked for at `generation`. A socket that
 * opened (or joined) since then wins over the verdict.
 */
export function applyVerdict(t: ChannelTracker, verdict: string, askedAt: number, now: Date): ChannelTracker {
  if (t.generation !== askedAt) return t;
  if (refusedByVerdict(verdict)) return { ...t, record: withState(t, "refused", now) };
  if (t.record.state === "refused") return { ...t, record: withState(t, "closed", now) };
  return t;
}

/* ------------------------------------------------------------------------- */
/* The file                                                                   */
/* ------------------------------------------------------------------------- */

/** A session name that is safe as one path component: tmux names, `runtime-<id>`. */
export function safeKey(key: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,200}$/.test(key);
}

/**
 * The file's key: `BURROW_SESSION` (the tmux session `burrow claude` created),
 * else `runtime-<runtime id>`, else null (nothing to key it by: nothing is written).
 */
export function channelKey(session: string | undefined, runtimeId: string | undefined): string | null {
  if (session !== undefined && session !== "" && safeKey(session)) return session;
  if (runtimeId !== undefined && runtimeId !== "" && safeKey(`runtime-${runtimeId}`)) return `runtime-${runtimeId}`;
  return null;
}

/** `<state>/burrow/sessions`, the directory the launch and consent records share. */
export function sessionsDir(env: Record<string, string | undefined>): string {
  const home = env.HOME ?? "";
  return stateEntry("sessions", { ...env, HOME: home === "" ? "/" : home });
}

/** `<state>/burrow/sessions/<key>.channel.json`. */
export function channelRecordPath(env: Record<string, string | undefined>, key: string): string {
  return `${sessionsDir(env)}/${key}.channel.json`;
}

/** `<state>/burrow/sessions/<key>.probe.json`: when the credential probe last ran for this runtime. */
export function probeStampPath(env: Record<string, string | undefined>, key: string): string {
  return `${sessionsDir(env)}/${key}.probe.json`;
}

/** Write `doc` to `path` atomically, 0600 in a 0700 directory. */
export function writeJson0600(path: string, doc: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

const WORDS: readonly ChannelWord[] = ["connecting", "open", "joined", "closed", "join_failed", "refused"];

/** Parse a state file's text, or null for anything not of the right shape. Pure. */
export function parseChannelRecord(text: string | null): ChannelRecord | null {
  if (text === null) return null;
  try {
    const d = JSON.parse(text) as Partial<ChannelRecord> | null;
    if (d === null || typeof d !== "object" || d.version !== 1) return null;
    if (typeof d.state !== "string" || !WORDS.includes(d.state as ChannelWord)) return null;
    if (typeof d.channel_pid !== "number" || !Number.isInteger(d.channel_pid) || d.channel_pid <= 0) return null;
    if (typeof d.since !== "string") return null;
    return {
      version: 1,
      state: d.state as ChannelWord,
      since: d.since,
      attempts_since_join: typeof d.attempts_since_join === "number" ? d.attempts_since_join : 0,
      channel_pid: d.channel_pid,
      updated_at: typeof d.updated_at === "string" ? d.updated_at : d.since,
    };
  } catch {
    return null;
  }
}

/** The record at `path`, or null when there is none or it is not a plain file of the right shape. */
export function readChannelRecord(path: string): ChannelRecord | null {
  try {
    if (!lstatSync(path).isFile()) return null;
    return parseChannelRecord(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Whether a pid is a running process. EPERM is alive (someone else's). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/* ------------------------------------------------------------------------- */
/* What `status --json` reports                                               */
/* ------------------------------------------------------------------------- */

/**
 * A row's channel, from its session state and its channel file. Pure.
 *
 * Anything this machine cannot vouch for is `unknown`: no file, a channel pid
 * that is gone, or a session that is not live. Only a channel that JOINED is
 * `connected`.
 */
export function channelStatus(
  record: ChannelRecord | null,
  sessionState: SessionState,
  alive: (pid: number) => boolean,
): { channel: ChannelStatus; channel_since: string | null } {
  const word = record !== null && sessionState === "live" && alive(record.channel_pid) ? record.state : null;
  switch (word) {
    case "joined":
      return { channel: "connected", channel_since: record!.since };
    case "connecting":
    case "open":
      return { channel: "connecting", channel_since: record!.since };
    case "closed":
    case "join_failed":
      return { channel: "not_connected", channel_since: record!.since };
    case "refused":
      return { channel: "refused", channel_since: record!.since };
    default:
      return { channel: "unknown", channel_since: null };
  }
}
