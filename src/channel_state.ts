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
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

/* ------------------------------------------------------------------------- */
/* Hermes (0.28.0): the channel's state, from the gateway's own log           */
/* ------------------------------------------------------------------------- */

/**
 * WHERE THE HERMES CHANNEL SAYS IT JOINED. MEASURED on rock, 2026-12-11, on a
 * live Hermes home (fdec926e) running burrow-channel-hermes at
 * 71a14f1120166ac00895d122b0bef7a1e56ce665 under `hermes gateway run`: the
 * plugin's `Burrow: joined runtime:<id>` line appeared 17 times in
 * `$HERMES_HOME/logs/gateway.log` and 0 times in every other file under
 * `logs/`. Hermes imports the plugin as `hermes_plugins.<slug>`, and
 * hermes_logging.py routes the `hermes_plugins` prefix into gateway.log at
 * INFO; stderr gets log records only with `-v`. So `status` reads the tail of
 * that file when asked: no wrapper process, nothing between Hermes and its
 * terminal.
 *
 * Only lines from the plugin's own two loggers count (the adapter, and its
 * `.client`), so text another logger writes can never move the state.
 */
export const HERMES_GATEWAY_LOG = "logs/gateway.log";
/** One epoch-seconds line per gateway start (Hermes gateway/status.py). Lines before the last start belong to an earlier gateway. */
export const HERMES_GATEWAY_STARTS = "gateway-starts.log";
/** Hermes's runtime status file; its top-level `pid` is the running gateway's. */
export const HERMES_GATEWAY_STATE = "gateway_state.json";
/** How much of gateway.log's tail is read (it rotates at 5 MiB). */
export const HERMES_LOG_TAIL_BYTES = 256 * 1024;

/** `2026-11-28 14:17:09,428 INFO <logger>: <message>`: Hermes's file log format. Local time. */
const HERMES_LINE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}),(\d{3}) [A-Z]+ (\S+): (.*)$/;
/** The plugin's loggers: `hermes_plugins.<slug>.hermes_burrow_channel.adapter[.client]`. */
const HERMES_PLUGIN_LOGGER = /^hermes_plugins\.[A-Za-z0-9_]+\.hermes_burrow_channel\.adapter(\.client)?$/;

/** One Hermes line's event. `refused`: Burrow turned the token or the join down. */
export type HermesChannelEvent = ChannelEvent | "refused";

/**
 * One gateway.log line → its time and the event it reports, or null. Pure.
 * Matched on the plugin's own wording at 71a14f11 (burrow_client.py and
 * adapter.py; the fixtures in test/channel_state.test.ts quote them),
 * unchanged at d0ab0b0b (v0.5.2), 01fc729d (v0.6.0), 6b7a2f1f (v0.6.1), 96d37dcf (v0.7.0), b4ce52dc (v0.7.1), db58ba80 (v0.7.2), ba9d0824 (v0.7.3) and the current pin e2564254 (v0.7.4: neither file changes):
 *
 *   connecting to <url> (attempt N)        connecting
 *   socket open                            open
 *   joined <topic>                         joined  (the client, on EVERY join, reconnects included)
 *   Burrow: joined runtime:<id>            joined  (the adapter, on the first join only)
 *   session ended: InvalidStatus: ... HTTP 401|403   refused (the socket's token was turned down)
 *   failed to join <topic>: <reply>        refused (the join was turned down)
 *   session ended: <anything else>         closed
 *   join <topic> timed out ...             join_failed
 *   ...; not reconnecting                  closed
 */
export function classifyHermesLine(line: string): { at: Date; event: HermesChannelEvent } | null {
  const m = HERMES_LINE.exec(line.replace(/\r?\n$/, ""));
  if (m === null) return null;
  const logger = m[8] as string;
  if (!HERMES_PLUGIN_LOGGER.test(logger)) return null;
  const n = (i: number): number => Number.parseInt(m[i] as string, 10);
  const at = new Date(n(1), n(2) - 1, n(3), n(4), n(5), n(6), n(7));
  const msg = m[9] as string;
  const client = logger.endsWith(".client");
  let event: HermesChannelEvent | null = null;
  if (client) {
    if (/^connecting to \S+ \(attempt \d+\)$/.test(msg)) event = "connecting";
    else if (msg === "socket open") event = "open";
    else if (/^joined \S+$/.test(msg)) event = "joined";
    else if (/^session ended: InvalidStatus: .*\bHTTP 40[13]\b/.test(msg)) event = "refused";
    else if (/^failed to join \S+: /.test(msg)) event = "refused";
    else if (/^session ended: /.test(msg)) event = "closed";
    else if (/^join \S+ timed out/.test(msg)) event = "join_failed";
    else if (/; not reconnecting$/.test(msg)) event = "closed";
  } else if (/^Burrow: joined runtime:\S+$/.test(msg)) {
    event = "joined";
  }
  return event === null ? null : { at, event };
}

/** Fold one Hermes event. `refused` is sticky until a socket opens or a join succeeds, as with Claude. */
export function foldHermesEvent(t: ChannelTracker, ev: HermesChannelEvent, at: Date): ChannelTracker {
  if (ev !== "refused") return foldChannelEvent(t, ev, at);
  return { ...t, attemptSettled: true, record: withState(t, "refused", at) };
}

/**
 * The record for a Hermes gateway: the tail of gateway.log folded from the
 * gateway's last start. Pure. Null when there is no running gateway pid to
 * vouch for. The record holds the word, times and the gateway's pid; no line
 * of the log is ever kept.
 */
export function foldHermesLog(text: string, opts: { pid: number | null; startedAt: Date | null; now: Date }): ChannelRecord | null {
  if (opts.pid === null || !Number.isInteger(opts.pid) || opts.pid <= 0) return null;
  let t: ChannelTracker | null = opts.startedAt === null ? null : newTracker(opts.pid, opts.startedAt);
  for (const line of text.split("\n")) {
    const c = classifyHermesLine(line);
    if (c === null) continue;
    if (opts.startedAt !== null && c.at.getTime() < opts.startedAt.getTime()) continue;
    if (t === null) t = newTracker(opts.pid, c.at);
    t = foldHermesEvent(t, c.event, c.at);
  }
  if (t === null) return null;
  return { ...t.record, updated_at: opts.now.toISOString() };
}

/** The gateway pid in Hermes's gateway_state.json text, or null. */
export function hermesGatewayPid(text: string | null): number | null {
  if (text === null) return null;
  try {
    const d = JSON.parse(text) as { pid?: unknown } | null;
    const pid = d !== null && typeof d === "object" ? d.pid : undefined;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** The last start in gateway-starts.log text (epoch seconds per line), or null. */
export function hermesLastStart(text: string | null): Date | null {
  if (text === null) return null;
  const last = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .pop();
  if (last === undefined || !/^\d+(\.\d+)?$/.test(last)) return null;
  return new Date(Math.floor(Number.parseFloat(last) * 1000));
}

/** The last `max` bytes of a file, cut at the first whole line, or null. */
export function readTail(path: string, max: number = HERMES_LOG_TAIL_BYTES): string | null {
  let fd: number | null = null;
  try {
    if (!lstatSync(path).isFile()) return null;
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - max);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The live Hermes record for `hermesHome`: reads three files Hermes writes, writes nothing. */
export function readHermesChannelRecord(hermesHome: string, now: Date = new Date()): ChannelRecord | null {
  const read = (p: string): string | null => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  };
  const pid = hermesGatewayPid(read(join(hermesHome, HERMES_GATEWAY_STATE)));
  if (pid === null) return null;
  const text = readTail(join(hermesHome, HERMES_GATEWAY_LOG)) ?? "";
  return foldHermesLog(text, { pid, startedAt: hermesLastStart(read(join(hermesHome, HERMES_GATEWAY_STARTS))), now });
}
