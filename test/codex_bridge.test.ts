/**
 * The bridge against a FAKE `codex app-server` that speaks the app-server
 * protocol (method names and shapes from `codex app-server generate-ts`,
 * codex-cli 0.159.2 — see test/codex_protocol.test.ts for the drift check)
 * over the same newline-delimited transport the real one uses, and a fake
 * runtime channel.
 */
import { describe, expect, test } from "bun:test";
import { AppServerClient, type Transport } from "../src/codex/app_server.ts";
import { CodexBridge, CUT_OFF_REPLY, cutAtOutputLimit, DEVELOPER_INSTRUCTIONS, FAILED_TURN_REPLY, MAX_PENDING_CHARS, MAX_PENDING_PER_SPACE, NO_SPACE, renderAttention, renderBatch, type ApprovalPolicy, type AwaitedServers, type SandboxChoice } from "../src/codex/bridge.ts";
import { CHANNEL_MCP, SERVERS_LIMIT_MS, TOOLS_MCP } from "../src/commands/codex.ts";
import type { Payload } from "../src/codex/phoenix.ts";

const SPACE_A = "019f0000-0000-7000-8000-00000000000a";
const SPACE_B = "019f0000-0000-7000-8000-00000000000b";

type Line = { id?: number | string; method?: string; params?: any; result?: any; error?: any };

/**
 * A fake app-server. Records every client message; answers initialize,
 * thread/start, thread/resume and turn/start; completes each turn when the
 * test says so (or immediately, with `autoComplete`).
 */
class FakeAppServer implements Transport {
  readonly fromClient: Line[] = [];
  private lineFn: (l: string) => void = () => {};
  private threadSeq = 0;
  private turnSeq = 0;
  readonly openTurns: { threadId: string; turnId: string }[] = [];
  autoComplete: "completed" | "failed" | null = "completed";
  /** The `turn.error` a failed turn completes with. */
  failError: unknown = { message: "usage limit reached" };
  /** Whether a turn/interrupt works. */
  interrupts = true;
  /** Answer the next turn/start with an RPC error, held until {@link releaseTurnStartError}. */
  failNextTurnStart = false;
  heldTurnStartError: (() => void) | null = null;
  resumable = new Set<string>();
  /** What the thread's MCP servers report after its start or resume, in order. */
  servers: { name: string; status: string; threadId?: null }[] = [];
  private serverReqSeq = 1000;
  private readonly serverReplies = new Map<number, (l: Line) => void>();

  write(line: string): void {
    const msg = JSON.parse(line) as Line;
    this.fromClient.push(msg);
    if (msg.method === undefined && msg.id !== undefined) {
      this.serverReplies.get(msg.id as number)?.(msg);
      return;
    }
    if (msg.id === undefined) return;
    const reply = (result: unknown) => this.send({ id: msg.id, result });
    switch (msg.method) {
      case "initialize":
        return reply({ userAgent: "fake/0", codexHome: "/tmp/fake", platformFamily: "unix", platformOs: "linux" });
      case "thread/start": {
        const id = `thread-${++this.threadSeq}`;
        reply({ thread: { id }, model: "fake-model" });
        this.send({ method: "thread/started", params: { thread: { id } } });
        return this.report(id);
      }
      case "thread/resume":
        if (this.resumable.has(msg.params.threadId)) {
          // A server may be ready before the answer is there.
          this.report(msg.params.threadId);
          return reply({ thread: { id: msg.params.threadId }, model: "fake-model" });
        }
        return this.send({ id: msg.id, error: { code: -32600, message: `no rollout found for thread id ${msg.params.threadId}` } });
      case "turn/start": {
        if (this.failNextTurnStart) {
          this.failNextTurnStart = false;
          this.heldTurnStartError = () => this.send({ id: msg.id, error: { code: -32603, message: "turn/start refused" } });
          return;
        }
        const turnId = `turn-${++this.turnSeq}`;
        reply({ turn: { id: turnId, status: "inProgress", error: null, items: [] } });
        this.send({ method: "turn/started", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "inProgress" } } });
        if (this.autoComplete !== null) this.complete(msg.params.threadId, turnId, this.autoComplete);
        else this.openTurns.push({ threadId: msg.params.threadId, turnId });
        return;
      }
      case "turn/interrupt":
        if (!this.interrupts) return this.send({ id: msg.id, error: { code: -32600, message: "no active turn to interrupt" } });
        reply({});
        return this.finishNext("interrupted");
      default:
        return this.send({ id: msg.id, error: { code: -32601, message: "unknown" } });
    }
  }

  /** What Codex says before each of its own tries. */
  retrying(details: string, willRetry = true): void {
    const t = this.openTurns[0];
    this.send({ method: "error", params: { error: { message: "Reconnecting... 1/5", codexErrorInfo: null, additionalDetails: details }, willRetry, threadId: t?.threadId ?? "none", turnId: t?.turnId ?? "none" } });
  }

  report(threadId: string, servers = this.servers): void {
    for (const s of servers) this.send({ method: "mcpServer/startupStatus/updated", params: { threadId, error: null, failureReason: null, ...s } });
  }

  complete(threadId: string, turnId: string, status: "completed" | "failed" | "interrupted"): void {
    setTimeout(
      () =>
        this.send({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status, error: status === "failed" ? this.failError : null, items: [] } },
        }),
      0,
    );
  }

  releaseTurnStartError(): void {
    const fail = this.heldTurnStartError;
    this.heldTurnStartError = null;
    fail?.();
  }

  finishNext(status: "completed" | "failed" | "interrupted" = "completed"): void {
    const t = this.openTurns.shift();
    if (t) this.complete(t.threadId, t.turnId, status);
  }

  /** Send a server→client request and resolve with the client's answer. */
  serverRequest(method: string, params: unknown): Promise<Line> {
    const id = this.serverReqSeq++;
    return new Promise((resolve) => {
      this.serverReplies.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  send(msg: Line): void {
    queueMicrotask(() => this.lineFn(JSON.stringify(msg)));
  }
  onLine(fn: (l: string) => void): void {
    this.lineFn = fn;
  }
  onClose(): void {}
  close(): void {}

  calls(method: string): Line[] {
    return this.fromClient.filter((m) => m.method === method);
  }
}

class FakeChannel {
  readonly pushes: { event: string; payload: Payload }[] = [];
  /** Reject the next N `reply` pushes (they are still recorded). */
  rejectReplies = 0;
  onPush: ((event: string) => void) | null = null;
  private readonly handlers = new Map<string, (p: Payload) => void>();
  on(event: string, fn: (p: Payload) => void): void {
    this.handlers.set(event, fn);
  }
  async push(event: string, payload: Payload) {
    this.pushes.push({ event, payload });
    this.onPush?.(event);
    if (event === "reply" && this.rejectReplies > 0) {
      this.rejectReplies--;
      throw new Error("socket closed");
    }
    return { status: "ok", response: {} };
  }
  deliver(event: string, payload: Payload): void {
    this.handlers.get(event)?.(payload);
  }
  events(name: string) {
    return this.pushes.filter((p) => p.event === name).map((p) => p.payload);
  }
}

function setup(opts: { approvals?: ApprovalPolicy; saved?: Record<string, string>; sandbox?: SandboxChoice; model?: string; effort?: string; secrets?: string[]; awaitServers?: AwaitedServers } = {}) {
  const server = new FakeAppServer();
  const channel = new FakeChannel();
  const logs: string[] = [];
  let saved: Record<string, string> = { ...(opts.saved ?? {}) };
  let clock = 0;
  let bridge: CodexBridge | null = null;
  const client = new AppServerClient(server, {
    onNotification: (m, p) => bridge?.onNotification(m, p),
    onRequest: (m, p) => (bridge as CodexBridge).answerServerRequest(m, p),
  });
  bridge = new CodexBridge(channel, client, {
    cwd: "/srv/agents/codexy",
    approvals: opts.approvals ?? "accept",
    sandbox: opts.sandbox ?? "danger-full-access",
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
    log: (l) => logs.push(l),
    ...(opts.awaitServers !== undefined ? { awaitServers: opts.awaitServers } : {}),
    ...(opts.secrets !== undefined ? { secrets: opts.secrets } : {}),
    now: () => clock,
    loadThreads: () => saved,
    saveThreads: (t) => {
      saved = t;
    },
  });
  return {
    server,
    channel,
    bridge,
    logs,
    saved: () => saved,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

/** Poll until `cond` holds (or fail after 2s): no fixed sleeps, so load cannot reorder the test. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !cond(); i++) await Bun.sleep(5);
  expect(cond()).toBe(true);
}

const turnTexts = (t: ReturnType<typeof setup>): string[] => t.server.calls("turn/start").map((c) => c.params.input[0].text as string);

const attention = (space: string, content: string, extra: Record<string, unknown> = {}): Payload => ({
  signal: { reason: "mention", space_id: space, message_id: `m-${content}`, ...extra },
  message: { content, author: "Ryan", author_id: "u-1" },
});

describe("a dispatch becomes a turn on the space's thread", () => {
  test("first message: thread/start with the agent's cwd, policy and instructions, then turn/start", async () => {
    const t = setup();
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();

    const [start] = t.server.calls("thread/start");
    expect(start?.params).toEqual({
      cwd: "/srv/agents/codexy",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      developerInstructions: DEVELOPER_INSTRUCTIONS,
      serviceName: "suite",
    });
    const [turn] = t.server.calls("turn/start");
    expect(turn?.params.threadId).toBe("thread-1");
    expect(turn?.params.input).toEqual([
      {
        type: "text",
        text: `<channel source="burrow" space_id="${SPACE_A}" message_id="m-hello" reason="mention" author="Ryan" author_id="u-1">\nhello\n</channel>`,
        text_elements: [],
      },
    ]);
    expect(t.saved()).toEqual({ [SPACE_A]: "thread-1" });
  });

  test("the agent's final text is not posted: no reply event, typing on then off", async () => {
    const t = setup();
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();
    expect(t.channel.events("reply")).toEqual([]);
    expect(t.channel.events("typing")).toEqual([
      { space_id: SPACE_A, typing: true },
      { space_id: SPACE_A, typing: false },
    ]);
  });

  test("same space reuses its thread; another space gets its own", async () => {
    const t = setup();
    t.channel.deliver("attention", attention(SPACE_A, "one"));
    await t.bridge.whenIdle();
    t.channel.deliver("attention", attention(SPACE_A, "two"));
    t.channel.deliver("attention", attention(SPACE_B, "three"));
    await t.bridge.whenIdle();
    expect(t.server.calls("thread/start").length).toBe(2);
    expect(t.server.calls("turn/start").map((c) => c.params.threadId)).toEqual(["thread-1", "thread-1", "thread-2"]);
  });

  test("a dispatch arriving mid-turn waits for the space's turn to finish", async () => {
    const t = setup();
    t.server.autoComplete = null;
    t.channel.deliver("attention", attention(SPACE_A, "first"));
    await until(() => t.server.openTurns.length === 1);
    t.channel.deliver("attention", attention(SPACE_A, "second"));
    await Bun.sleep(20);
    expect(t.server.calls("turn/start").length).toBe(1);
    t.server.finishNext();
    await until(() => t.server.openTurns.length === 1 && t.server.calls("turn/start").length === 2);
    t.server.finishNext();
    await t.bridge.whenIdle();
  });

  test("a burst of 10 during an in-flight turn: every message reaches the next turn", async () => {
    const t = setup();
    t.server.autoComplete = null;
    t.channel.deliver("attention", attention(SPACE_A, "running"));
    await until(() => t.server.openTurns.length === 1);
    for (let i = 0; i < 10; i++) t.channel.deliver("attention", attention(SPACE_A, `q${i}`));
    await Bun.sleep(20);
    expect(t.server.calls("turn/start").length).toBe(1);
    t.server.finishNext();
    await until(() => t.server.openTurns.length === 1 && t.server.calls("turn/start").length === 2);
    t.server.finishNext();
    // One turn for the whole backlog: nothing else may start after it.
    await Bun.sleep(20);
    expect(t.server.calls("turn/start").length).toBe(2);
    expect(t.server.openTurns.length).toBe(0);
    await t.bridge.whenIdle();
    const texts = turnTexts(t);
    expect(texts.length).toBe(2);
    for (let i = 0; i < 10; i++) expect(texts[1]!.split(`\nq${i}\n`).length - 1).toBe(1);
    expect(texts[1]!.split("<channel ").length - 1).toBe(10);
    expect(t.logs.filter((l) => /dropped/.test(l))).toEqual([]);
    expect(t.channel.events("reply")).toEqual([]);
  });

  test("the batch is in arrival order with the newest last", async () => {
    const t = setup();
    t.server.autoComplete = null;
    t.channel.deliver("attention", attention(SPACE_A, "running"));
    await until(() => t.server.openTurns.length === 1);
    for (let i = 0; i < 10; i++) t.channel.deliver("attention", attention(SPACE_A, `q${i}`));
    t.server.finishNext();
    await until(() => t.server.openTurns.length === 1 && t.server.calls("turn/start").length === 2);
    t.server.finishNext();
    await t.bridge.whenIdle();
    const text = turnTexts(t)[1]!;
    expect(text.startsWith("10 messages arrived in this space while your previous turn was running. ")).toBe(true);
    expect(text).toContain("the LAST is the newest and may supersede earlier ones");
    const at = Array.from({ length: 10 }, (_, i) => text.indexOf(`\nq${i}\n`));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const newest = renderAttention(attention(SPACE_A, "q9"), false);
    expect(text.endsWith(newest)).toBe(true);
    expect(text.lastIndexOf("<channel ")).toBe(text.length - newest.length);
    expect(t.server.calls("turn/start")[1]!.params.input.length).toBe(1);
  });

  test("one dispatch with no turn in flight starts immediately and renders as before", async () => {
    const t = setup();
    t.server.autoComplete = null;
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await until(() => t.server.calls("turn/start").length === 1);
    expect(t.server.openTurns.length).toBe(1);
    expect(turnTexts(t)).toEqual([`<channel source="burrow" space_id="${SPACE_A}" message_id="m-hello" reason="mention" author="Ryan" author_id="u-1">\nhello\n</channel>`]);
    expect(renderBatch([attention(SPACE_A, "hello")], true)).toBe(renderAttention(attention(SPACE_A, "hello"), true));
    expect(t.channel.events("typing")).toEqual([{ space_id: SPACE_A, typing: true }]);
    t.server.finishNext();
    await t.bridge.whenIdle();
    expect(t.channel.events("typing")).toEqual([
      { space_id: SPACE_A, typing: true },
      { space_id: SPACE_A, typing: false },
    ]);
    expect(t.channel.events("reply")).toEqual([]);
  });

  test("a failed turn still drains the queue", async () => {
    const t = setup();
    t.server.autoComplete = null;
    t.channel.deliver("attention", attention(SPACE_A, "running"));
    await until(() => t.server.openTurns.length === 1);
    for (let i = 0; i < 3; i++) t.channel.deliver("attention", attention(SPACE_A, `q${i}`));
    t.server.finishNext("failed");
    await until(() => t.server.openTurns.length === 1 && t.server.calls("turn/start").length === 2);
    t.server.finishNext();
    await t.bridge.whenIdle();
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: FAILED_TURN_REPLY }]);
    expect(t.logs.some((l) => l.includes("failed: usage limit reached"))).toBe(true);
    const text = turnTexts(t)[1]!;
    expect(text.startsWith("3 messages arrived")).toBe(true);
    for (let i = 0; i < 3; i++) expect(text).toContain(`\nq${i}\n`);
  });

  test("a turn that throws still drains the queue and says so in the space", async () => {
    const t = setup();
    t.server.autoComplete = null;
    t.server.failNextTurnStart = true;
    t.channel.deliver("attention", attention(SPACE_A, "running"));
    await until(() => t.server.heldTurnStartError !== null);
    for (let i = 0; i < 3; i++) t.channel.deliver("attention", attention(SPACE_A, `q${i}`));
    t.server.releaseTurnStartError();
    await until(() => t.server.openTurns.length === 1 && t.server.calls("turn/start").length === 2);
    t.server.finishNext();
    await t.bridge.whenIdle();
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: FAILED_TURN_REPLY }]);
    expect(t.logs).toContain(`${SPACE_A}: turn error: turn/start refused`);
    // Typing is cleared after the failed start, before the batch turn turns it on again.
    expect(t.channel.events("typing").slice(0, 2)).toEqual([
      { space_id: SPACE_A, typing: true },
      { space_id: SPACE_A, typing: false },
    ]);
    expect(t.channel.events("typing").at(-1)).toEqual({ space_id: SPACE_A, typing: false });
    const text = turnTexts(t)[1]!;
    expect(text.startsWith("3 messages arrived")).toBe(true);
    for (let i = 0; i < 3; i++) expect(text).toContain(`\nq${i}\n`);
  });

  test("whenIdle resolves only after the batch", async () => {
    const t = setup();
    t.server.autoComplete = null;
    t.channel.deliver("attention", attention(SPACE_A, "running"));
    await until(() => t.server.openTurns.length === 1);
    for (let i = 0; i < 3; i++) t.channel.deliver("attention", attention(SPACE_A, `q${i}`));
    let idle = false;
    void t.bridge.whenIdle().then(() => {
      idle = true;
    });
    t.server.finishNext();
    await until(() => t.server.openTurns.length === 1 && t.server.calls("turn/start").length === 2);
    await Bun.sleep(20);
    expect(idle).toBe(false);
    t.server.finishNext();
    await until(() => idle);
    expect(t.server.calls("turn/start").length).toBe(2);
  });

  test("the same dispatch twice inside the dedupe window is one turn", async () => {
    const t = setup();
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();
    expect(t.server.calls("turn/start").length).toBe(1);
  });

  test("an empty attention with nothing to correlate is dropped", async () => {
    const t = setup();
    t.channel.deliver("attention", { signal: { reason: "watch", space_id: SPACE_A } });
    await t.bridge.whenIdle();
    expect(t.server.calls("thread/start")).toEqual([]);
  });

  test("a failed turn is reported in the space", async () => {
    const t = setup();
    t.server.autoComplete = "failed";
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: FAILED_TURN_REPLY }]);
  });
});

describe("the backlog backstop", () => {
  const sender = (space: string | null, i: number, body = `q${i}`): Payload => ({
    signal: { reason: "mention", ...(space !== null ? { space_id: space } : {}), message_id: `m-q${i}` },
    message: { content: body, author: i % 2 === 0 ? "Even Sender" : "Odd Sender", author_id: `u-${i % 2}` },
  });
  const idsIn = (text: string) => [...text.matchAll(/message_id="(m-q\d+)"/g)].map((m) => m[1] as string);

  /** 1 running turn, then `queued` built by `make`; returns the second turn's text and the turn/start count at each reply. */
  async function overflow(space: string | null, queued: Payload[]) {
    const t = setup();
    t.server.autoComplete = null;
    const turnsAtReply: number[] = [];
    t.channel.onPush = (event) => {
      if (event === "reply") turnsAtReply.push(t.server.calls("turn/start").length);
    };
    t.channel.deliver("attention", space !== null ? attention(space, "running") : { signal: { reason: "watch", prompt: "running" } });
    await until(() => t.server.openTurns.length === 1);
    for (const p of queued) t.channel.deliver("attention", p);
    t.server.finishNext();
    await until(() => t.server.openTurns.length === 1 && t.server.calls("turn/start").length === 2);
    t.server.finishNext();
    await t.bridge.whenIdle();
    return { t, text: turnTexts(t)[1]!, turnsAtReply };
  }

  test("crossing the backstop posts ONE notice naming how many and from whom", async () => {
    const n = MAX_PENDING_PER_SPACE + 3;
    const sent = Array.from({ length: n }, (_, i) => sender(SPACE_A, i));
    const { t, text, turnsAtReply } = await overflow(SPACE_A, sent);
    const replies = t.channel.events("reply");
    expect(replies.length).toBe(1);
    expect(turnsAtReply).toEqual([1]);
    const notice = replies[0]!.content as string;
    expect(replies[0]!.space_id).toBe(SPACE_A);
    expect(notice.startsWith("3 message(s) sent to me in this space while I was busy were NOT delivered to me")).toBe(true);
    expect(notice).toContain(`backlog limit ${MAX_PENDING_PER_SPACE} messages / ${MAX_PENDING_CHARS} characters`);
    expect(notice).toContain("from Even Sender (message m-q0), from Odd Sender (message m-q1), from Even Sender (message m-q2).");
    expect(notice).toContain("Please resend anything still needed.");
    // The batch is the newest MAX_PENDING_PER_SPACE, in order, newest last.
    const inTurn = idsIn(text);
    expect(inTurn).toEqual(Array.from({ length: MAX_PENDING_PER_SPACE }, (_, i) => `m-q${i + 3}`));
    expect(text.endsWith(renderAttention(sent[n - 1]!, false))).toBe(true);
    expect(text).toContain("3 earlier messages in this backlog were dropped and the space was told.");
    // Nothing is both missing from the turn and missing from the notice.
    const inNotice = [...notice.matchAll(/message (m-q\d+)/g)].map((m) => m[1] as string);
    expect(new Set([...inTurn, ...inNotice])).toEqual(new Set(sent.map((_, i) => `m-q${i}`)));
    expect(t.logs).toContain(`${SPACE_A}: backlog over limit, 3 not delivered, notice posted`);
  });

  test("a notice names the first ten and counts the rest", async () => {
    const sent = Array.from({ length: MAX_PENDING_PER_SPACE + 12 }, (_, i) => sender(SPACE_A, i));
    const { t } = await overflow(SPACE_A, sent);
    const notice = t.channel.events("reply")[0]!.content as string;
    expect(notice.startsWith("12 message(s)")).toBe(true);
    expect([...notice.matchAll(/message (m-q\d+)/g)].map((m) => m[1])).toEqual(Array.from({ length: 10 }, (_, i) => `m-q${i}`));
    expect(notice).toContain(", and 2 more. Please resend");
  });

  test("the character bound trips the same way", async () => {
    const big = "x".repeat(90_000);
    const sent = Array.from({ length: 4 }, (_, i) => sender(SPACE_A, i, `${big} q${i}`));
    const { t, text } = await overflow(SPACE_A, sent);
    const replies = t.channel.events("reply");
    expect(replies.length).toBe(1);
    expect(replies[0]!.content as string).toContain("2 message(s)");
    expect(replies[0]!.content as string).toContain("(message m-q0), from Odd Sender (message m-q1).");
    expect(idsIn(text)).toEqual(["m-q2", "m-q3"]);
  });

  test("under the backstop nothing is posted", async () => {
    const { t, text } = await overflow(SPACE_A, Array.from({ length: 10 }, (_, i) => sender(SPACE_A, i)));
    expect(t.channel.events("reply")).toEqual([]);
    expect(text).not.toContain("dropped");
    expect(idsIn(text).length).toBe(10);
  });

  test("NO_SPACE over the backstop: no reply push, the loss is logged and told to the agent", async () => {
    const sent = Array.from({ length: MAX_PENDING_PER_SPACE + 2 }, (_, i) => sender(null, i));
    const { t, text } = await overflow(null, sent);
    expect(t.channel.events("reply")).toEqual([]);
    expect(t.logs).toContain(`${NO_SPACE}: backlog over limit, undelivered 2 (no space to notify)`);
    expect(text).toContain("2 earlier messages in this backlog were dropped; there was no space to tell.");
    expect(idsIn(text)[0]).toBe("m-q2");
  });
});

describe("the instructions name the burrow MCP servers", () => {
  test("burrow-channel for replies, burrow for the rest, the burrow channel tag, and no pre-0.12.0 id", () => {
    expect(DEVELOPER_INSTRUCTIONS).toContain('<channel source="burrow" ');
    expect(DEVELOPER_INSTRUCTIONS).toContain("`burrow-channel` MCP server");
    expect(DEVELOPER_INSTRUCTIONS).toContain("The `burrow` MCP server");
    expect(DEVELOPER_INSTRUCTIONS).not.toContain("startup-suite");
    expect(DEVELOPER_INSTRUCTIONS).not.toContain("suite-channel");
  });
});

describe("--sandbox profile, --model and --effort", () => {
  test("profile sends no sandbox mode, so Codex's default_permissions profile applies", async () => {
    const t = setup({ sandbox: "profile", approvals: "decline" });
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();
    const [start] = t.server.calls("thread/start");
    expect(start?.params).toEqual({
      cwd: "/srv/agents/codexy",
      approvalPolicy: "on-request",
      developerInstructions: DEVELOPER_INSTRUCTIONS,
      serviceName: "suite",
    });
    expect(Object.hasOwn(start!.params, "sandbox")).toBe(false);
  });

  test("the model and effort go with thread/start", async () => {
    const t = setup({ model: "gpt-6-astra", effort: "medium" });
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();
    expect(t.server.calls("thread/start")[0]?.params).toMatchObject({
      model: "gpt-6-astra",
      config: { model_reasoning_effort: "medium" },
      sandbox: "danger-full-access",
    });
  });

  test("and with thread/resume, so a restart moves a saved thread to the new model", async () => {
    const t = setup({ saved: { [SPACE_A]: "thread-old" }, sandbox: "profile", model: "gpt-6.1-sol", effort: "high" });
    t.server.resumable.add("thread-old");
    t.channel.deliver("attention", attention(SPACE_A, "back"));
    await t.bridge.whenIdle();
    const [resume] = t.server.calls("thread/resume");
    expect(resume?.params).toMatchObject({ threadId: "thread-old", model: "gpt-6.1-sol", config: { model_reasoning_effort: "high" } });
    expect(Object.hasOwn(resume!.params, "sandbox")).toBe(false);
  });

  test("unset, neither is sent and Codex's config decides", async () => {
    const t = setup();
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();
    const params = t.server.calls("thread/start")[0]!.params;
    expect(Object.hasOwn(params, "model")).toBe(false);
    expect(Object.hasOwn(params, "config")).toBe(false);
  });
});

describe("the first turn of a thread waits for Burrow's tools", () => {
  const names = ["burrow", "burrow-channel"];
  const ready = names.flatMap((name) => [{ name, status: "starting" }, { name, status: "ready" }]);

  test("no turn starts until both servers are ready, and then one does", async () => {
    const t = setup({ awaitServers: { names, limitMs: 60_000 } });
    t.server.servers = [{ name: "burrow", status: "starting" }, { name: "burrow-channel", status: "ready" }, { name: "other", status: "ready" }];
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await until(() => t.logs.some((l) => l.includes("started thread")));
    await Bun.sleep(30);
    expect(t.server.calls("turn/start")).toHaveLength(0);
    // Another thread's server is not this one's.
    t.server.report("thread-9", [{ name: "burrow", status: "ready" }]);
    await Bun.sleep(30);
    expect(t.server.calls("turn/start")).toHaveLength(0);

    t.server.report("thread-1", [{ name: "burrow", status: "ready" }]);
    await t.bridge.whenIdle();
    expect(t.server.calls("turn/start")).toHaveLength(1);
    expect(t.logs.filter((l) => /tools ready after \d+ ms/.test(l))).toHaveLength(1);
  });

  test("a resumed thread waits too", async () => {
    const t = setup({ saved: { [SPACE_A]: "thread-old" }, awaitServers: { names, limitMs: 60_000 } });
    t.server.resumable.add("thread-old");
    t.channel.deliver("attention", attention(SPACE_A, "back"));
    await until(() => t.server.calls("thread/resume").length === 1);
    await Bun.sleep(30);
    expect(t.server.calls("turn/start")).toHaveLength(0);
    t.server.report("thread-old", ready);
    await t.bridge.whenIdle();
    expect(t.server.calls("turn/start")).toHaveLength(1);
  });

  test("a resumed thread goes on at once when its servers were ready before the answer, and so does a second turn", async () => {
    const t = setup({ saved: { [SPACE_A]: "thread-old" }, awaitServers: { names, limitMs: 60_000 } });
    t.server.resumable.add("thread-old");
    t.server.servers = ready;
    t.channel.deliver("attention", attention(SPACE_A, "back"));
    await t.bridge.whenIdle();
    t.channel.deliver("attention", attention(SPACE_A, "again"));
    await t.bridge.whenIdle();
    expect(t.server.calls("turn/start")).toHaveLength(2);
    expect(t.logs.some((l) => l.includes("went on"))).toBe(false);
  });

  test("a server that failed, or was cancelled, holds nothing up, and the log names it", async () => {
    for (const status of ["failed", "cancelled"]) {
      const t = setup({ awaitServers: { names, limitMs: 60_000 } });
      t.server.servers = [{ name: "burrow", status }, { name: "burrow-channel", status: "ready" }];
      t.channel.deliver("attention", attention(SPACE_A, "hello"));
      await t.bridge.whenIdle();
      expect(t.server.calls("turn/start")).toHaveLength(1);
      expect(t.logs).toContain(`thread thread-1: MCP server burrow ${status}`);
    }
  });

  test("a server that hangs: the turn starts at the limit, with one log line, and the next thread waits again", async () => {
    const t = setup({ awaitServers: { names, limitMs: 50 } });
    t.server.servers = names.map((name) => ({ name, status: "starting" }));
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();
    expect(t.server.calls("turn/start")).toHaveLength(1);
    const line = t.logs.filter((l) => l.includes("went on after"));
    expect(line).toHaveLength(1);
    expect(line[0]).toEndWith("without burrow, burrow-channel");

    t.server.servers = [{ name: "burrow", status: "starting" }, { name: "burrow-channel", status: "ready" }];
    t.channel.deliver("attention", attention(SPACE_B, "hello"));
    await t.bridge.whenIdle();
    const lines = t.logs.filter((l) => l.includes("went on after"));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toEndWith("without burrow");
    // This Codex does report, so its next wait can be worth it.
    expect(t.logs.some((l) => l.includes("not waiting for them again"))).toBe(false);
  });

  test("a report that names no thread, as an older Codex sends it, counts for every thread", async () => {
    const t = setup({ awaitServers: { names, limitMs: 60_000 } });
    t.server.servers = names.map((name) => ({ name, status: "ready", threadId: null }));
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();
    t.server.servers = [];
    t.channel.deliver("attention", attention(SPACE_B, "hello"));
    await t.bridge.whenIdle();
    expect(t.server.calls("turn/start")).toHaveLength(2);
    expect(t.logs.some((l) => l.includes("went on"))).toBe(false);
  });

  test("a Codex that never reports: one wait runs out, and no other thread waits in this run", async () => {
    const t = setup({ awaitServers: { names, limitMs: 50 } });
    for (const space of [SPACE_A, SPACE_B]) {
      t.channel.deliver("attention", attention(space, "hello"));
      await t.bridge.whenIdle();
    }
    expect(t.server.calls("turn/start")).toHaveLength(2);
    expect(t.logs.filter((l) => l.includes("went on after"))).toHaveLength(1);
    expect(t.logs.filter((l) => l.includes("not waiting for them again"))).toHaveLength(1);
  });

  test("the command waits for the servers it configures, ten seconds at most", async () => {
    const source = await Bun.file(new URL("../src/commands/codex.ts", import.meta.url)).text();
    expect([TOOLS_MCP, CHANNEL_MCP, SERVERS_LIMIT_MS]).toEqual(["burrow", "burrow-channel", 10_000]);
    expect(source).toContain("awaitServers: { names: [TOOLS_MCP, CHANNEL_MCP], limitMs: SERVERS_LIMIT_MS }");
  });
});

describe("threads survive a restart", () => {
  test("a saved thread is resumed, not restarted", async () => {
    const t = setup({ saved: { [SPACE_A]: "thread-old" } });
    t.server.resumable.add("thread-old");
    t.channel.deliver("attention", attention(SPACE_A, "back"));
    await t.bridge.whenIdle();
    // developerInstructions is re-sent on resume, so a thread saved before
    // 0.12.0 is told the burrow server ids, not the ones it was started with.
    expect(t.server.calls("thread/resume")[0]?.params).toMatchObject({
      threadId: "thread-old",
      cwd: "/srv/agents/codexy",
      excludeTurns: true,
      developerInstructions: DEVELOPER_INSTRUCTIONS,
    });
    expect(t.server.calls("thread/start")).toEqual([]);
    expect(t.server.calls("turn/start")[0]?.params.threadId).toBe("thread-old");
  });

  test("a saved thread that cannot be resumed is replaced, and the new id saved", async () => {
    const t = setup({ saved: { [SPACE_A]: "thread-gone" } });
    t.channel.deliver("attention", attention(SPACE_A, "back"));
    await t.bridge.whenIdle();
    expect(t.server.calls("thread/start").length).toBe(1);
    expect(t.saved()).toEqual({ [SPACE_A]: "thread-1" });
    expect(t.logs.some((l) => l.includes("could not resume thread thread-gone"))).toBe(true);
  });
});

describe("approval requests follow the configured policy", () => {
  const cmd = { threadId: "t", turnId: "u", itemId: "i", command: "rm -rf build", cwd: "/w", startedAtMs: 0, kind: "command", environmentId: null };

  test("accept: command and file changes accepted, and logged", async () => {
    const t = setup({ approvals: "accept" });
    expect((await t.server.serverRequest("item/commandExecution/requestApproval", cmd)).result).toEqual({ decision: "accept" });
    expect((await t.server.serverRequest("item/fileChange/requestApproval", { threadId: "t", turnId: "u", itemId: "f", startedAtMs: 0 })).result).toEqual({
      decision: "accept",
    });
    expect(t.logs).toContain('approval: accept command "rm -rf build"');
  });

  test("decline: Codex is asked to ask (on-request), and told no", async () => {
    const t = setup({ approvals: "decline" });
    expect(t.bridge.approvalPolicy).toBe("on-request");
    expect((await t.server.serverRequest("item/commandExecution/requestApproval", cmd)).result).toEqual({ decision: "decline" });
    expect(
      (await t.server.serverRequest("item/permissions/requestApproval", { threadId: "t", turnId: "u", itemId: "p", reason: null, permissions: { network: true } })).result,
    ).toEqual({ permissions: {}, scope: "turn" });
    expect((await t.server.serverRequest("execCommandApproval", {})).result).toEqual({ decision: { denied: { rejection: "declined by the burrow codex approval policy" } } });
  });

  test("forms for a human are declined under either policy", async () => {
    for (const approvals of ["accept", "decline"] as const) {
      const t = setup({ approvals });
      expect((await t.server.serverRequest("mcpServer/elicitation/request", { threadId: "t", turnId: null, serverName: "x", mode: "form" })).result).toEqual({
        action: "decline",
        content: null,
        _meta: null,
      });
      expect((await t.server.serverRequest("item/tool/requestUserInput", {})).result).toEqual({ answers: {} });
    }
  });

  test("token refresh and unknown requests get a JSON-RPC error, never silence", async () => {
    const t = setup();
    const r = await t.server.serverRequest("account/chatgptAuthTokens/refresh", {});
    expect(r.error.code).toBe(-32601);
    expect((await t.server.serverRequest("something/new", {})).error.code).toBe(-32601);
  });
});

describe("burrow-channel tool calls become socket pushes", () => {
  test("burrow_reply pushes a reply to the named space", async () => {
    const t = setup();
    expect(await t.bridge.channelTool("burrow_reply", { space_id: SPACE_A, content: "done" })).toEqual({ ok: true, text: "reply sent" });
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: "done" }]);
  });

  test("the deprecated suite_reply name (from an older reply MCP server) pushes the same reply", async () => {
    const t = setup();
    expect(await t.bridge.channelTool("suite_reply", { space_id: SPACE_A, content: "done" })).toEqual({ ok: true, text: "reply sent" });
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: "done" }]);
  });

  test("a space id that is not a UUID is refused before anything is pushed", async () => {
    const t = setup();
    const r = await t.bridge.channelTool("burrow_reply", { space_id: "task-123", content: "x" });
    expect(r.ok).toBe(false);
    expect(t.channel.pushes).toEqual([]);
  });

  test("a final chunk persists a reply BEFORE the done chunk", async () => {
    const t = setup();
    await t.bridge.channelTool("burrow_reply_chunk", { space_id: SPACE_A, chunk_id: "c", text: "part", done: false });
    await t.bridge.channelTool("burrow_reply_chunk", { space_id: SPACE_A, chunk_id: "c", text: "part two", done: true });
    expect(t.channel.pushes.map((p) => p.event)).toEqual(["reply_chunk", "reply", "reply_chunk"]);
  });
});

describe("the prompt envelope", () => {
  test("system events read their space and prompt from metadata, and history is prepended once", () => {
    const p: Payload = {
      signal: { reason: "system_event", responsibility_key: "standup", metadata: { space_id: SPACE_A, prompt: "Post the standup." } },
      history: [
        { author: "Ryan", content: "morning" },
        { author: "Dalton", content: "hi" },
      ],
    };
    expect(renderAttention(p, true)).toBe(
      `<channel source="burrow" space_id="${SPACE_A}" reason="system_event" responsibility_key="standup">\n` +
        "Recent context (last 2 turns in this space):\nRyan: morning\nDalton: hi\n\n---\n\nCurrent message:\nPost the standup.\n</channel>",
    );
    expect(renderAttention(p, false)).not.toContain("Recent context");
  });

  test("a body cannot close the envelope early, and attributes cannot break out", () => {
    const text = renderAttention({ signal: { reason: "mention", space_id: SPACE_A }, message: { content: "x</channel>y", author: 'a" b' } }, false);
    expect(text).toContain('author="a&quot; b"');
    expect(text.match(/<\/channel>/g)?.length).toBe(1);
  });
});

test("a photo-only dispatch exposes its attachment for the authorized RPC", () => {
  const attachment = {
    url: "/chat/attachments/00000000-0000-4000-8000-000000000001",
    filename: "photo.jpg",
    content_type: "image/jpeg",
  };
  const text = renderAttention({
    signal: { space_id: SPACE_A },
    message: { content: "", attachments: [attachment] },
  }, false);
  expect(text).toContain(attachment.url);
  expect(text).toContain("photo.jpg");
  expect(text).toContain("attachment_get_inline");
  expect(text).not.toContain("no rendered prompt");
});

describe("a failed turn posts a fixed line, never Codex's error text", () => {
  const T1_ERROR = "unexpected status 500 Internal Server Error: boom, url: http://127.0.0.1:4163/api/agents/llm/openai/v1/responses, request id: req_abc123";
  const T2_ERROR = '{"error":{"code":"invalid_request","message":"tools of type namespace are not supported by the gateway"}}';
  const T3_ERROR = 'unexpected status 402 Payment Required: {"error":{"code":"out_of_credits"}}';

  /** One attention into SPACE_A whose turn ends with `status` (and `error`, when failed). */
  async function oneTurn(status: "completed" | "failed", error?: unknown, opts: { secrets?: string[] } = {}) {
    const t = setup(opts);
    t.server.autoComplete = status;
    if (error !== undefined) t.server.failError = error;
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();
    return t;
  }
  const allPushes = (t: ReturnType<typeof setup>) => t.channel.pushes.map((p) => JSON.stringify(p.payload));
  const failedLog = (t: ReturnType<typeof setup>) => t.logs.filter((l) => l.startsWith(`${SPACE_A}: turn `) && l.includes(" failed: "));

  test("T1: a transport 500 posts the fixed line once; URL and request id stay in the log", async () => {
    const t = await oneTurn("failed", { message: T1_ERROR });
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: FAILED_TURN_REPLY }]);
    expect(t.channel.events("reply_chunk")).toEqual([]);
    expect(t.channel.events("reply_with_media")).toEqual([]);
    for (const p of allPushes(t)) {
      expect(p).not.toContain("127.0.0.1");
      expect(p).not.toContain("req_abc123");
      expect(p).not.toContain("url:");
    }
    const log = failedLog(t);
    expect(log.length).toBe(1);
    expect(log[0]).toContain("127.0.0.1:4163");
    expect(log[0]).toContain("req_abc123");
  });

  test("T2: a gateway 400 posts the fixed line once; the JSON stays in the log", async () => {
    const t = await oneTurn("failed", { message: T2_ERROR });
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: FAILED_TURN_REPLY }]);
    for (const p of t.channel.pushes.map((x) => String(x.payload.content ?? x.payload.text ?? ""))) {
      expect(p).not.toContain("invalid_request");
      expect(p).not.toContain("namespace");
      expect(p).not.toContain("{");
    }
    for (const p of allPushes(t)) expect(p).not.toContain("invalid_request");
    expect(failedLog(t).some((l) => l.includes(T2_ERROR))).toBe(true);
  });

  test("T3: a raw 402 posts the fixed line once; the error stays in the log", async () => {
    const t = await oneTurn("failed", { message: T3_ERROR });
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: FAILED_TURN_REPLY }]);
    for (const p of allPushes(t)) expect(p).not.toContain("out_of_credits");
    expect(failedLog(t).some((l) => l.includes(T3_ERROR))).toBe(true);
  });

  test("T3b: a completed turn with no agent output (core's empty refusal stream) posts nothing", async () => {
    const t = await oneTurn("completed");
    expect(t.channel.events("reply")).toEqual([]);
    expect(t.channel.events("reply_chunk")).toEqual([]);
    expect(t.channel.events("reply_with_media")).toEqual([]);
    expect(t.channel.events("typing").at(-1)).toEqual({ space_id: SPACE_A, typing: false });
  });

  test("T4: a rejected turn/start posts the fixed line once, clears typing, and logs the reason", async () => {
    const t = setup();
    t.server.autoComplete = null;
    t.server.failNextTurnStart = true;
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await until(() => t.server.heldTurnStartError !== null);
    t.server.releaseTurnStartError();
    await t.bridge.whenIdle();
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: FAILED_TURN_REPLY }]);
    for (const p of allPushes(t)) expect(p).not.toContain("refused");
    expect(t.channel.events("typing").at(-1)).toEqual({ space_id: SPACE_A, typing: false });
    expect(t.logs).toContain(`${SPACE_A}: turn error: turn/start refused`);
  });

  test("T5: a successful turn posts only the agent's own reply", async () => {
    const t = setup();
    t.server.autoComplete = null;
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await until(() => t.server.openTurns.length === 1);
    expect(await t.bridge.channelTool("burrow_reply", { space_id: SPACE_A, content: "on it" })).toEqual({ ok: true, text: "reply sent" });
    t.server.finishNext("completed");
    await t.bridge.whenIdle();
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: "on it" }]);
    for (const p of allPushes(t)) expect(p).not.toContain(FAILED_TURN_REPLY);
  });

  test("T6: a failed turn posts the line exactly once, typing cleared after it", async () => {
    const t = await oneTurn("failed", { message: T1_ERROR });
    expect(t.channel.pushes.filter((p) => p.payload.content === FAILED_TURN_REPLY).length).toBe(1);
    const events = t.channel.pushes.map((p) => p.event);
    expect(events.at(-1)).toBe("typing");
    expect(t.channel.events("typing").at(-1)).toEqual({ space_id: SPACE_A, typing: false });
  });

  test("T6: a rejected notice push is not retried as a never-started turn", async () => {
    const t = setup();
    t.server.autoComplete = "failed";
    t.channel.rejectReplies = 1;
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    await t.bridge.whenIdle();
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: FAILED_TURN_REPLY }]);
    expect(t.logs.some((l) => l.includes("turn error"))).toBe(false);
    expect(t.logs.some((l) => l.includes("could not post the failed-turn notice: socket closed"))).toBe(true);
    expect(t.channel.events("typing").at(-1)).toEqual({ space_id: SPACE_A, typing: false });
  });

  test("the logged error is redacted but keeps codexErrorInfo and additionalDetails", async () => {
    const secret = "rt_live_secret_value_42";
    const t = await oneTurn(
      "failed",
      { message: `${T1_ERROR} Authorization: Bearer abc.def token=${secret}`, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 500 } }, additionalDetails: `retry ${secret}` },
      { secrets: [secret] },
    );
    const log = failedLog(t).join("\n");
    expect(log).not.toContain(secret);
    expect(log).not.toContain("abc.def");
    expect(log).toContain("[REDACTED]");
    expect(log).toContain("req_abc123");
    expect(log).toContain("httpConnectionFailed");
    expect(log).toContain("additionalDetails=retry");
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: FAILED_TURN_REPLY }]);
  });
});

describe("codex's own error notifications", () => {
  test("the `codex error:` log line is redacted, and nothing is posted", async () => {
    const secret = "rt_live_secret_value_42";
    const t = setup({ secrets: [secret] });
    t.bridge.onNotification("error", {
      error: { message: `unexpected status 401: Bearer abc.def token=${secret} url: http://127.0.0.1:4163/v1/responses, request id: req_xyz` },
      willRetry: true,
    });
    const line = t.logs.find((l) => l.startsWith("codex error: "));
    expect(line).toBeDefined();
    expect(line).not.toContain(secret);
    expect(line).not.toContain("abc.def");
    expect(line).toContain("[REDACTED]");
    expect(line).toContain("req_xyz");
    expect(line).toEndWith("(retrying)");
    expect(t.channel.pushes).toEqual([]);
  });
});

describe("an answer cut at the output limit ends its turn", () => {
  const CUT = "stream disconnected before completion: Incomplete response returned, reason: max_output_tokens";
  const settle = () => new Promise((r) => setTimeout(r, 20));

  /** A turn in SPACE_A that is still running. */
  async function running() {
    const t = setup();
    t.server.autoComplete = null;
    t.channel.deliver("attention", attention(SPACE_A, "hello"));
    while (t.server.openTurns.length === 0) await settle();
    return t;
  }

  test("the first notice of another try stops the turn, and one line is posted", async () => {
    const t = await running();
    t.server.retrying(CUT);
    t.server.retrying(CUT);
    await t.bridge.whenIdle();
    expect(t.server.calls("turn/interrupt").map((c) => c.params)).toEqual([{ threadId: "thread-1", turnId: "turn-1" }]);
    expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: CUT_OFF_REPLY }]);
    expect(t.channel.events("typing").at(-1)).toEqual({ space_id: SPACE_A, typing: false });
    // The next message has a turn of its own.
    t.server.autoComplete = "completed";
    t.channel.deliver("attention", attention(SPACE_A, "and now?"));
    await t.bridge.whenIdle();
    expect(t.channel.events("reply").length).toBe(1);
  });

  test("every other reason keeps Codex's own tries", async () => {
    for (const reason of ["reason: content_filter", "reason: unknown", "reason: max_output_tokens_v2", "connection reset"]) {
      const t = await running();
      t.server.retrying(`stream disconnected before completion: Incomplete response returned, ${reason}`);
      await settle();
      expect(t.server.calls("turn/interrupt")).toEqual([]);
      t.server.finishNext("completed");
      await t.bridge.whenIdle();
      expect(t.channel.events("reply")).toEqual([]);
    }
  });

  test("two calls that look the same are no reason: only a cut answer is", async () => {
    const t = await running();
    const { threadId, turnId } = t.server.openTurns[0]!;
    const item = { type: "commandExecution", command: "is-the-build-done", status: "completed", exitCode: 0, aggregatedOutput: "not yet" };
    for (const id of ["one", "two", "three"]) {
      t.server.send({ method: "item/started", params: { threadId, turnId, item: { ...item, id, status: "inProgress" } } });
      t.server.send({ method: "item/completed", params: { threadId, turnId, item: { ...item, id } } });
    }
    // Nor is a text that mentions the reason, or a notice that Codex gives up by itself.
    t.server.send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "four", text: CUT } } });
    t.server.retrying(CUT, false);
    await settle();
    expect(t.server.calls("turn/interrupt")).toEqual([]);
    t.server.finishNext("completed");
    await t.bridge.whenIdle();
    expect(t.channel.events("reply")).toEqual([]);
  });

  test("a turn that failed with it gets the same line, any other failure the general one", async () => {
    for (const [message, line] of [[CUT, CUT_OFF_REPLY], ["stream disconnected before completion: idle timeout", FAILED_TURN_REPLY]] as const) {
      const t = await running();
      t.server.failError = { message };
      t.server.finishNext("failed");
      await t.bridge.whenIdle();
      expect(t.channel.events("reply")).toEqual([{ space_id: SPACE_A, content: line }]);
    }
  });

  test("when it can't be stopped, a good answer on a later try stands, without a line", async () => {
    const t = await running();
    t.server.interrupts = false;
    t.server.retrying(CUT);
    await settle();
    expect(t.server.calls("turn/interrupt").length).toBe(1);
    t.server.finishNext("completed");
    await t.bridge.whenIdle();
    expect(t.channel.events("reply")).toEqual([]);
  });

  test("a turn that somebody else interrupts gets no line, nor does one that no longer runs", async () => {
    const t = await running();
    t.server.finishNext("interrupted");
    await t.bridge.whenIdle();
    t.server.retrying(CUT);
    await settle();
    expect(t.server.calls("turn/interrupt")).toEqual([]);
    expect(t.channel.events("reply")).toEqual([]);
  });

  test("the reason is read from the message or the details, and only from them", () => {
    expect(cutAtOutputLimit({ message: CUT })).toBe(true);
    expect(cutAtOutputLimit({ message: "Reconnecting... 2/5", additionalDetails: CUT })).toBe(true);
    for (const none of [null, undefined, CUT, {}, { message: "max_output_tokens" }, { message: 1, additionalDetails: null }]) expect(cutAtOutputLimit(none)).toBe(false);
  });
});
