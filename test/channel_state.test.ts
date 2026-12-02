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
  type ChannelEvent,
  type ChannelRecord,
} from "../src/channel_state.ts";

/**
 * The channel server's own log lines, from burrow-channel-claude-code
 * src/suite-client.ts at the ref the CLI pins (init.ts CLAUDE_CODE_CHANNEL_REF
 * f55cfb6a6a5b0409776fe1887f4c1d4cf4928175; the file's blob sha there is
 * b926917e8778eb7032265a14ba99da9d248a7ee6). Each is the `log()` template with
 * example values, behind the `[suite-client <iso>] ` prefix `log()` adds.
 * A change to that wording must show up HERE, as a failing row.
 */
const P = "[suite-client 2026-12-02T20:00:00.000Z] ";
const SUITE_CLIENT_LINES: Array<[string, ChannelEvent | null]> = [
  // :342 connect()
  [`${P}connecting to wss://burrow.example.invalid/runtime/ws (attempt 1)`, "connecting"],
  [`${P}connecting to wss://burrow.example.invalid/runtime/ws (attempt 12)`, "connecting"],
  // :345 onOpen
  [`${P}socket open`, "open"],
  // :357 onClose
  [`${P}socket closed (code=1006 reason=n/a)`, "closed"],
  [`${P}socket closed (code=? reason=n/a)`, "closed"],
  // :366 onError
  [`${P}socket error: [object Event]`, "closed"],
  [`${P}socket error: Expected 101 status code`, "closed"],
  // :393 / :859
  [`${P}connect failed synchronously: bad url`, "closed"],
  [`${P}connect threw: boom — rescheduling`, "closed"],
  // :798 join ok
  [`${P}joined runtime:rt-example-0001`, "joined"],
  // :811 join error
  [`${P}failed to join runtime:rt-example-0001: {"reason":"unauthorized"} — scheduling reconnect`, "join_failed"],
  // :817 join timeout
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
