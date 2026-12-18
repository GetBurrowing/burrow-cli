/**
 * channel_state.ts: the stderr-line classifier, the fold, and the mapping
 * `status --json` reports (task 01a23862 stage 1).
 */
import { describe, expect, test } from "bun:test";
import {
  applyVerdict,
  channelKey,
  channelStatus,
  classifyChannelLine,
  foldChannelEvent,
  newTracker,
  parseChannelRecord,
  refusedByVerdict,
  wantsProbe,
  classifyHermesLine,
  foldHermesLog,
  hermesGatewayPid,
  hermesLastStart,
  type HermesChannelEvent,
  type ChannelEvent,
  type ChannelRecord,
} from "../src/channel_state.ts";

/**
 * The channel server's own log lines, from burrow-channel-claude-code
 * src/suite-client.ts at the ref the CLI pins (init.ts CLAUDE_CODE_CHANNEL_REF
 * 6ea49cdaa8d62d2ef9fec768fb362233f180c1c4; the file's blob sha there is
 * 151ed6950d79cdf39dcbd8a3b0735858a0c09c71). Each is the `log()` template with
 * example values, behind the `[suite-client <iso>] ` prefix `log()` adds.
 * A change to that wording must show up HERE, as a failing row.
 */
const P = "[suite-client 2026-12-02T20:00:00.000Z] ";
const SUITE_CLIENT_LINES: Array<[string, ChannelEvent | null]> = [
  // :341 connect()
  [`${P}connecting to wss://burrow.example.invalid/runtime/ws (attempt 1)`, "connecting"],
  [`${P}connecting to wss://burrow.example.invalid/runtime/ws (attempt 12)`, "connecting"],
  // :344 onOpen
  [`${P}socket open`, "open"],
  // :368 onClose
  [`${P}socket closed (code=1006 reason=n/a)`, "closed"],
  [`${P}socket closed (code=? reason=n/a)`, "closed"],
  // :380 onError
  [`${P}socket error: [object Event]`, "closed"],
  [`${P}socket error: Expected 101 status code`, "closed"],
  // :407 / :890
  [`${P}connect failed synchronously: bad url`, "closed"],
  [`${P}connect threw: boom — rescheduling`, "closed"],
  // :827 join ok
  [`${P}joined runtime:rt-example-0001`, "joined"],
  // :841 join error
  [`${P}failed to join runtime:rt-example-0001: {"reason":"unauthorized"} — scheduling reconnect`, "join_failed"],
  // :848 join timeout
  [`${P}join runtime:rt-example-0001 timed out — scheduling reconnect`, "join_failed"],
  // Lines that say nothing about the connection.
  [`${P}reconnect scheduled in 2000ms (attempt 2)`, null],
  [`${P}watchdog: unhealthy (connected=false, silent=95s) — forcing reconnect`, null],
  [`${P}typing indicator for space s-1 refused: not a participant`, null],
  [`${P}attention m-1 redelivered; already shown, acking again`, null],
  ["", null],
  ["some other program's line", null],
];

describe("classifyChannelLine over the pinned channel server's lines", () => {
  for (const [line, want] of SUITE_CLIENT_LINES) {
    test(`${JSON.stringify(line.replace(P, ""))} -> ${want}`, () => {
      expect(classifyChannelLine(line)).toBe(want);
      // Without the prefix, and with a CRLF, it classifies the same.
      expect(classifyChannelLine(line.replace(P, ""))).toBe(want);
      expect(classifyChannelLine(`${line}\r\n`)).toBe(want);
    });
  }

  test("a keyword inside a reason or url never matches a different event", () => {
    expect(classifyChannelLine(`${P}failed to join runtime:x: {"reason":"socket open"} — scheduling reconnect`)).toBe("join_failed");
    expect(classifyChannelLine(`${P}typing indicator for space joined refused: x`)).toBeNull();
    expect(classifyChannelLine(`${P}attention joined runtime:x redelivered`)).toBeNull();
  });
});

const T0 = new Date("2026-12-02T20:00:00.000Z");
const at = (s: number) => new Date(T0.getTime() + s * 1000);

function fold(events: ChannelEvent[]) {
  let t = newTracker(4242, T0);
  events.forEach((ev, i) => {
    t = foldChannelEvent(t, ev, at(i + 1));
  });
  return t;
}

describe("the fold", () => {
  test("connect, open, join: joined, attempts reset, since is the join's time", () => {
    const t = fold(["connecting", "open", "joined"]);
    expect(t.record).toEqual({
      version: 1,
      state: "joined",
      since: at(3).toISOString(),
      attempts_since_join: 0,
      channel_pid: 4242,
      updated_at: at(3).toISOString(),
    });
  });

  test("an error and its close are ONE failed attempt; two attempts want the probe", () => {
    const one = fold(["connecting", "closed", "closed"]);
    expect(one.failedAttempts).toBe(1);
    expect(wantsProbe(one)).toBe(false);
    const two = fold(["connecting", "closed", "closed", "connecting", "closed"]);
    expect(two.failedAttempts).toBe(2);
    expect(wantsProbe(two)).toBe(true);
    expect(two.record.attempts_since_join).toBe(2);
  });

  test("a socket open between failures resets the count: an outage after a working socket is not a refusal", () => {
    const t = fold(["connecting", "closed", "connecting", "open", "closed", "connecting", "closed"]);
    expect(t.failedAttempts).toBe(1);
    expect(wantsProbe(t)).toBe(false);
  });

  test("since moves only when the word changes", () => {
    const t = fold(["connecting", "closed", "connecting", "closed"]);
    expect(t.record.state).toBe("closed");
    expect(t.record.since).toBe(at(4).toISOString());
    const u = foldChannelEvent(t, "closed", at(9));
    expect(u.record.since).toBe(at(4).toISOString());
    expect(u.record.updated_at).toBe(at(9).toISOString());
  });

  test("refused holds through retries and is cleared by a join", () => {
    let t = fold(["connecting", "closed", "connecting", "closed"]);
    t = applyVerdict(t, "rejected", t.generation, at(5));
    expect(t.record.state).toBe("refused");
    for (const ev of ["connecting", "closed", "connecting", "closed"] as ChannelEvent[]) t = foldChannelEvent(t, ev, at(6));
    expect(t.record.state).toBe("refused");
    t = foldChannelEvent(foldChannelEvent(foldChannelEvent(t, "connecting", at(7)), "open", at(8)), "joined", at(9));
    expect(t.record.state).toBe("joined");
  });

  test("only `rejected` is a refusal; a verdict asked before an open is dropped", () => {
    expect(["rejected", "unreachable", "gateway-challenge", "unreadable", "ok"].filter(refusedByVerdict)).toEqual(["rejected"]);
    const t = fold(["connecting", "closed", "connecting", "closed"]);
    expect(applyVerdict(t, "unreachable", t.generation, at(5)).record.state).toBe("closed");
    const opened = foldChannelEvent(t, "open", at(5));
    expect(applyVerdict(opened, "rejected", t.generation, at(6)).record.state).toBe("open");
  });
});

describe("the file", () => {
  test("keys: the session, else runtime-<id>, never a path", () => {
    expect(channelKey("burrow-agent-a", "rt-1")).toBe("burrow-agent-a");
    expect(channelKey(undefined, "rt-1")).toBe("runtime-rt-1");
    expect(channelKey("", "rt-1")).toBe("runtime-rt-1");
    expect(channelKey("../escape", undefined)).toBeNull();
    expect(channelKey("a/b", "../x")).toBeNull();
    expect(channelKey(undefined, undefined)).toBeNull();
  });

  test("a record of the wrong shape reads as none", () => {
    const ok: ChannelRecord = { version: 1, state: "joined", since: T0.toISOString(), attempts_since_join: 0, channel_pid: 7, updated_at: T0.toISOString() };
    expect(parseChannelRecord(JSON.stringify(ok))).toEqual(ok);
    expect(parseChannelRecord(JSON.stringify({ ...ok, state: "connected" }))).toBeNull();
    expect(parseChannelRecord(JSON.stringify({ ...ok, version: 2 }))).toBeNull();
    expect(parseChannelRecord(JSON.stringify({ ...ok, channel_pid: 0 }))).toBeNull();
    expect(parseChannelRecord("not json")).toBeNull();
    expect(parseChannelRecord(null)).toBeNull();
  });
});

describe("channelStatus", () => {
  const rec = (state: ChannelRecord["state"]): ChannelRecord => ({
    version: 1,
    state,
    since: T0.toISOString(),
    attempts_since_join: 0,
    channel_pid: 7,
    updated_at: T0.toISOString(),
  });
  const alive = () => true;
  const dead = () => false;

  test("each word maps as the contract says, with its since", () => {
    expect(channelStatus(rec("joined"), "live", alive)).toEqual({ channel: "connected", channel_since: T0.toISOString() });
    expect(channelStatus(rec("connecting"), "live", alive).channel).toBe("connecting");
    expect(channelStatus(rec("open"), "live", alive).channel).toBe("connecting");
    expect(channelStatus(rec("closed"), "live", alive).channel).toBe("not_connected");
    expect(channelStatus(rec("join_failed"), "live", alive).channel).toBe("not_connected");
    expect(channelStatus(rec("refused"), "live", alive).channel).toBe("refused");
  });

  test("no file, a dead channel or a session that is not live is unknown, never connected", () => {
    expect(channelStatus(null, "live", alive)).toEqual({ channel: "unknown", channel_since: null });
    expect(channelStatus(rec("joined"), "live", dead)).toEqual({ channel: "unknown", channel_since: null });
    expect(channelStatus(rec("joined"), "stale", alive)).toEqual({ channel: "unknown", channel_since: null });
    expect(channelStatus(rec("joined"), "none", alive)).toEqual({ channel: "unknown", channel_since: null });
  });
});

/* ------------------------------------------------------------------------- */
/* 0.28.0: Hermes, from the gateway's own log                                 */
/* ------------------------------------------------------------------------- */

/**
 * burrow-channel-hermes at 71a14f1120166ac00895d122b0bef7a1e56ce665 (v0.5.1;
 * d0ab0b0b v0.5.2 has the same burrow_client.py blob, and its adapter.py
 * differs only in the message metadata it no longer sends, no log template;
 * 01fc729d v0.6.0 has the same burrow_client.py blob again and its adapter.py
 * only adds the owner-command lane and one new warning, removing no log
 * template; 6b7a2f1f v0.6.1 keeps that burrow_client.py blob and its
 * adapter.py only adds the owner approval lane and one new warning, removing
 * no log template; e2564254 v0.7.4 (the current pin) touches neither file (its code change is in mcp_bridge.py, which adds no log line);
 * ba9d0824 v0.7.3, db58ba80 v0.7.2 and b4ce52dc v0.7.1 change neither file's
 * folded log lines (v0.7.2 and v0.7.3 add debug lines only, no folded one); 96d37dcf v0.7.0 keeps that
 * burrow_client.py blob again and its adapter.py only adds the step, stop and
 * notice lanes and new "Burrow: ..." warnings, none matching a folded line,
 * removing no log template): burrow_client.py (blob
 * 55f58df026035f71eb8e2c22226a9941d7c17aac) and adapter.py (blob
 * 7e158de1ecef866159e7f64081f53e74c146e580). Each line is the plugin's log
 * template with example values, in Hermes's file-log format
 * (`<date> <time>,<ms> <LEVEL> <logger>: <message>`) under the logger name
 * MEASURED in a live gateway.log on rock (Hermes imports the plugin as
 * `hermes_plugins.burrow_platform`). `InvalidStatus` is websockets' own
 * `server rejected WebSocket connection: HTTP <code>`.
 */
const HA = "hermes_plugins.burrow_platform.hermes_burrow_channel.adapter";
const HC = `${HA}.client`;
const hat = (s: string): string => `2026-12-11 10:00:${s},000`;
const HERMES_LINES: Array<[string, HermesChannelEvent | null]> = [
  // burrow_client.py:313
  [`${hat("01")} INFO ${HC}: connecting to wss://burrow.example.invalid/runtime/ws/websocket?[redacted] (attempt 1)`, "connecting"],
  // :319
  [`${hat("02")} INFO ${HC}: socket open`, "open"],
  // :411, on EVERY join (reconnects included)
  [`${hat("03")} INFO ${HC}: joined runtime:rt-hermes-1`, "joined"],
  // adapter.py:346, on the first join only
  [`${hat("03")} INFO ${HA}: Burrow: joined runtime:rt-hermes-1`, "joined"],
  // :297, measured exception classes
  [`${hat("04")} WARNING ${HC}: session ended: ConnectionClosedError: no close frame received or sent`, "closed"],
  [`${hat("04")} WARNING ${HC}: session ended: InvalidStatus: server rejected WebSocket connection: HTTP 502`, "closed"],
  [`${hat("04")} WARNING ${HC}: session ended: TimeoutError: timed out during opening handshake`, "closed"],
  [`${hat("04")} WARNING ${HC}: session ended: _SessionEnded: socket closed (code=1000 reason=n/a)`, "closed"],
  // a token Burrow turned down at the socket
  [`${hat("05")} WARNING ${HC}: session ended: InvalidStatus: server rejected WebSocket connection: HTTP 403`, "refused"],
  [`${hat("05")} WARNING ${HC}: session ended: InvalidStatus: server rejected WebSocket connection: HTTP 401`, "refused"],
  // :403, the join turned down
  [`${hat("05")} WARNING ${HC}: failed to join runtime:rt-hermes-1: {"reason": "unauthorized"}, scheduling reconnect`, "refused"],
  // :398
  [`${hat("06")} WARNING ${HC}: join runtime:rt-hermes-1 timed out, scheduling reconnect`, "join_failed"],
  // :291
  [`${hat("06")} ERROR ${HC}: invalid Burrow URL; not reconnecting`, "closed"],
  // Lines that are not events.
  [`${hat("07")} INFO ${HC}: reconnect scheduled in 833ms (attempt 2)`, null],
  [`${hat("07")} WARNING ${HC}: heartbeat not acknowledged, forcing reconnect`, null],
  [`${hat("07")} WARNING ${HC}: typing to space 01a1-x: no ack after 5000ms`, null],
  // The wording, from ANOTHER logger, moves nothing.
  [`${hat("08")} INFO gateway.run: Burrow: joined runtime:rt-hermes-1`, null],
  [`${hat("08")} INFO hermes_plugins.other.thing: joined runtime:rt-hermes-1`, null],
  [`joined runtime:rt-hermes-1`, null],
];

describe("classifyHermesLine: the plugin's wording at 71a14f11", () => {
  for (const [line, want] of HERMES_LINES) {
    test(`${want ?? "null"}: ${line.slice(24, 110)}`, () => {
      expect(classifyHermesLine(line)?.event ?? null).toBe(want);
    });
  }

  test("the line's own time is read as local time", () => {
    expect(classifyHermesLine(`2026-12-11 10:00:03,250 INFO ${HC}: socket open`)?.at.getTime()).toBe(new Date(2026, 11, 11, 10, 0, 3, 250).getTime());
  });
});

describe("foldHermesLog: the gateway's channel, from its last start", () => {
  const now = new Date(2026, 11, 11, 12, 0, 0);
  const start = new Date(2026, 11, 11, 10, 0, 0);
  const log = (...lines: string[]): string => `${lines.join("\n")}\n`;

  test("connecting -> connected -> not_connected, in channelStatus's words", () => {
    const steps: Array<[string[], string]> = [
      [[`${hat("01")} INFO ${HC}: connecting to wss://x.example.invalid/runtime/ws/websocket?[redacted] (attempt 1)`], "connecting"],
      [[`${hat("02")} INFO ${HC}: socket open`], "connecting"],
      [[`${hat("03")} INFO ${HC}: joined runtime:rt-1`, `${hat("03")} INFO ${HA}: Burrow: joined runtime:rt-1`], "connected"],
      [[`${hat("09")} WARNING ${HC}: session ended: ConnectionClosedError: no close frame received or sent`], "not_connected"],
    ];
    const acc: string[] = [];
    for (const [lines, want] of steps) {
      acc.push(...lines);
      const record = foldHermesLog(log(...acc), { pid: 4242, startedAt: start, now });
      expect(channelStatus(record, "live", () => true).channel).toBe(want as ReturnType<typeof channelStatus>["channel"]);
    }
  });

  test("RECONNECTED: a rejoin logs only the client's `joined` (no adapter line) and reads connected", () => {
    // Measured: 115 client joins against 9 adapter lines in one live gateway.log.
    // Classifying only the adapter's `Burrow: joined runtime:` line fails here.
    const record = foldHermesLog(
      log(
        `${hat("01")} INFO ${HC}: connecting to wss://x.example.invalid/runtime/ws/websocket?[redacted] (attempt 1)`,
        `${hat("02")} INFO ${HC}: socket open`,
        `${hat("03")} INFO ${HC}: joined runtime:rt-1`,
        `${hat("03")} INFO ${HA}: Burrow: joined runtime:rt-1`,
        `${hat("20")} WARNING ${HC}: session ended: TimeoutError: timed out during opening handshake`,
        `${hat("21")} INFO ${HC}: reconnect scheduled in 833ms (attempt 2)`,
        `${hat("22")} INFO ${HC}: connecting to wss://x.example.invalid/runtime/ws/websocket?[redacted] (attempt 2)`,
        `${hat("23")} INFO ${HC}: socket open`,
        `${hat("24")} INFO ${HC}: joined runtime:rt-1`,
      ),
      { pid: 4242, startedAt: start, now },
    );
    expect(channelStatus(record, "live", () => true)).toEqual({ channel: "connected", channel_since: new Date(2026, 11, 11, 10, 0, 24).toISOString() });
  });

  test("a refused token reads refused, and stays refused across retries until a socket opens", () => {
    const refusedLines = [
      `${hat("01")} INFO ${HC}: connecting to wss://x.example.invalid/runtime/ws/websocket?[redacted] (attempt 1)`,
      `${hat("02")} WARNING ${HC}: session ended: InvalidStatus: server rejected WebSocket connection: HTTP 403`,
      `${hat("03")} INFO ${HC}: connecting to wss://x.example.invalid/runtime/ws/websocket?[redacted] (attempt 2)`,
    ];
    expect(channelStatus(foldHermesLog(log(...refusedLines), { pid: 1, startedAt: start, now }), "live", () => true).channel).toBe("refused");
    const back = [...refusedLines, `${hat("04")} INFO ${HC}: socket open`, `${hat("05")} INFO ${HC}: joined runtime:rt-1`];
    expect(channelStatus(foldHermesLog(log(...back), { pid: 1, startedAt: start, now }), "live", () => true).channel).toBe("connected");
  });

  test("lines from before the gateway's last start are an earlier gateway's, and are ignored", () => {
    const earlier = `2026-12-11 09:59:59,000 INFO ${HC}: joined runtime:rt-1`;
    const record = foldHermesLog(log(earlier), { pid: 1, startedAt: start, now });
    expect(record?.state).toBe("connecting");
    expect(record?.since).toBe(start.toISOString());
  });

  test("no gateway pid: nothing to vouch for, so no record and `unknown`", () => {
    expect(foldHermesLog(log(`${hat("03")} INFO ${HC}: joined runtime:rt-1`), { pid: null, startedAt: start, now })).toBeNull();
    expect(channelStatus(null, "live", () => true).channel).toBe("unknown");
  });

  test("a dead gateway pid or a session that is not live reads unknown", () => {
    const record = foldHermesLog(log(`${hat("03")} INFO ${HC}: joined runtime:rt-1`), { pid: 7, startedAt: start, now });
    expect(channelStatus(record, "live", () => false).channel).toBe("unknown");
    expect(channelStatus(record, "stale", () => true).channel).toBe("unknown");
  });

  test("A PLANTED TOKEN never appears in the record: it holds a word, times, a count and the pid", () => {
    const planted = "tok-planted-01a2667b-4f1e9c";
    const record = foldHermesLog(
      log(
        `${hat("01")} INFO ${HC}: connecting to wss://x.example.invalid/runtime/ws/websocket?token=${planted} (attempt 1)`,
        `${hat("02")} WARNING ${HC}: failed to join runtime:rt-1: {"reason": "${planted}"}, scheduling reconnect`,
        `${hat("03")} WARNING ${HC}: session ended: InvalidStatus: ${planted} HTTP 403`,
      ),
      { pid: 99, startedAt: start, now },
    );
    expect(record).not.toBeNull();
    expect(JSON.stringify(record)).not.toContain(planted);
    expect(Object.keys(record ?? {}).sort()).toEqual(["attempts_since_join", "channel_pid", "since", "state", "updated_at", "version"]);
  });

  test("helpers: the gateway pid and the last start, from Hermes's own files", () => {
    expect(hermesGatewayPid('{"pid": 51576, "kind": "hermes-gateway"}')).toBe(51576);
    expect(hermesGatewayPid('{"kind": "hermes-gateway"}')).toBeNull();
    expect(hermesGatewayPid("not json")).toBeNull();
    expect(hermesLastStart("1795865200.33222\n1795896986.029318\n")?.getTime()).toBe(1795896986029);
    expect(hermesLastStart("")).toBeNull();
  });
});
