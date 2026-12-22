/**
 * `burrow pi`'s bridge (src/pi/bridge.ts) against a SCRIPTED pi RPC child (a
 * fake transport that answers each prompt with pi 1.7.0's event shapes) and a
 * fake runtime channel. Requirements 1-4 and 8 of core task 01a2337d stage 2.
 */
import { describe, expect, test } from "bun:test";
import type { Transport } from "../src/codex/app_server.ts";
import type { ChannelLike } from "../src/codex/bridge.ts";
import type { Payload } from "../src/codex/phoenix.ts";
import { GOOGLE_API, type ModelApi } from "../src/pi/api.ts";
import { HARNESS, JOIN_FEATURES, PiBridge, TYPING_EVERY_MS, UNREACHABLE_REPLY, type StatusRecord, type Timers } from "../src/pi/bridge.ts";
import { makeRedactor } from "../src/pi/redact.ts";
import { PiRpcClient } from "../src/pi/rpc.ts";
import { CUT_OFF_LINE, withCutOffLine } from "../src/pi/think.ts";

const SPACE = "019f0000-0000-7000-8000-00000000000a";

class FakeChannel implements ChannelLike {
  readonly pushes: { event: string; payload: Payload }[] = [];
  private readonly handlers = new Map<string, ((p: Payload) => void)[]>();
  on(event: string, fn: (p: Payload) => void): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
  }
  async push(event: string, payload: Payload) {
    this.pushes.push({ event, payload });
    return { status: "ok", response: {} };
  }
  emit(event: string, payload: Payload): void {
    for (const fn of this.handlers.get(event) ?? []) fn(payload);
  }
  of(event: string): Payload[] {
    return this.pushes.filter((p) => p.event === event).map((p) => p.payload);
  }
}

type Ev = Record<string, unknown>;
const text = (t: string): Ev => ({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text: t }], provider: HARNESS, model: "stub-model", stopReason: "stop", usage: { input: 5, output: 2, cacheRead: 1, cacheWrite: 0 } },
});
const errorEnd = (msg: string): Ev => ({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: msg } });

/** A scripted pi: each prompt is answered with the next script's events, then agent_settled. */
class ScriptedPi implements Transport {
  readonly prompts: string[] = [];
  private lineFn: (l: string) => void = () => {};
  /** Hold a turn open until release() (for the typing clock). */
  hold = false;
  private held: (() => void) | null = null;
  constructor(private readonly scripts: Ev[][]) {}
  write(line: string): void {
    const cmd = JSON.parse(line) as { id: string; type: string; message: string };
    this.prompts.push(cmd.message);
    const events = this.scripts.shift() ?? [];
    const run = () => {
      this.send({ id: cmd.id, type: "response", command: "prompt", success: true });
      for (const e of events) this.send(e);
      this.send({ type: "agent_settled", aborted: false });
    };
    if (this.hold) this.held = run;
    else setTimeout(run, 0);
  }
  release(): void {
    this.held?.();
    this.held = null;
  }
  onLine(fn: (l: string) => void): void {
    this.lineFn = fn;
  }
  onClose(): void {}
  close(): void {}
  private send(o: unknown): void {
    this.lineFn(JSON.stringify(o));
  }
}

/** A fake clock: intervals fire only when the test advances time. */
class FakeTimers implements Timers {
  now = 0;
  private seq = 0;
  private readonly live = new Map<number, { fn: () => void; every: number; next: number }>();
  setInterval(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.live.set(id, { fn, every: ms, next: this.now + ms });
    return id;
  }
  clearInterval(h: unknown): void {
    this.live.delete(h as number);
  }
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.live.values()].filter((t) => t.next <= end).sort((a, b) => a.next - b.next)[0];
      if (due === undefined) break;
      this.now = due.next;
      due.next += due.every;
      due.fn();
    }
    this.now = end;
  }
}

function attention(content: string, extra: Record<string, unknown> = {}): Payload {
  return { signal: { space_id: SPACE, message_id: `m-${content}`, ...extra }, message: { content, author: "ryan" } };
}

function setup(scripts: Ev[][], over: { timers?: FakeTimers; secrets?: string[]; api?: ModelApi } = {}) {
  const channel = new FakeChannel();
  const pi = new ScriptedPi(scripts);
  const logs: string[] = [];
  const statuses: StatusRecord[] = [];
  const engine = new PiRpcClient(pi, { log: (l) => logs.push(l) });
  const timers = over.timers ?? new FakeTimers();
  const bridge = new PiBridge(channel, engine, {
    runtimeId: "burrow-rt",
    model: "stub-model",
    ...(over.api !== undefined ? { api: over.api } : {}),
    sessionKey: "session-1",
    log: (l) => logs.push(l),
    redact: makeRedactor(over.secrets ?? []),
    writeStatus: (s) => statuses.push(s),
    timers,
    now: () => timers.now,
  });
  return { channel, pi, bridge, logs, statuses, timers };
}

describe("requirement 1: one reply path, by construction", () => {
  test("a model that calls burrow_reply gets an unknown-tool error and the turn ends in exactly one reply", async () => {
    const t = setup([
      [
        { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "burrow_reply", arguments: { content: "FIRST" } }], stopReason: "toolUse" } },
        { type: "tool_execution_end", toolCallId: "c1", toolName: "burrow_reply", isError: true, result: { content: [{ type: "text", text: "Tool burrow_reply not found" }] } },
        { type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "Tool burrow_reply not found" }], isError: true } },
        text("SECOND <think>hidden</think>"),
      ],
    ]);
    t.channel.emit("attention", attention("hello"));
    await t.bridge.whenIdle();
    expect(t.channel.of("reply")).toEqual([{ space_id: SPACE, content: "SECOND" }]);
    expect(JSON.stringify(t.channel.pushes)).not.toContain("FIRST");
  });

  test("the same holds for suite_reply", async () => {
    const t = setup([
      [
        { type: "tool_execution_end", toolCallId: "c1", toolName: "suite_reply", isError: true },
        text("SECOND"),
      ],
    ]);
    t.channel.emit("attention", attention("hello"));
    await t.bridge.whenIdle();
    expect(t.channel.of("reply").map((r) => r.content)).toEqual(["SECOND"]);
  });

  test("the bridge exposes no tool surface: it answers no tool call and pushes no reply outside a turn", () => {
    const t = setup([]);
    expect((t.bridge as unknown as Record<string, unknown>).channelTool).toBeUndefined();
    expect(t.channel.of("reply")).toEqual([]);
  });

  test("three attentions make three turns and exactly three replies, in order", async () => {
    const t = setup([[text("one")], [text("two")], [text("three")]]);
    for (const c of ["a", "b", "c"]) t.channel.emit("attention", attention(c));
    await t.bridge.whenIdle();
    expect(t.channel.of("reply").map((r) => r.content)).toEqual(["one", "two", "three"]);
    expect(t.pi.prompts).toHaveLength(3);
  });

  test("the first prompt tells the model there is no reply tool", async () => {
    const t = setup([[text("ok")]]);
    t.channel.emit("attention", attention("hi"));
    await t.bridge.whenIdle();
    expect(t.pi.prompts[0]).toContain("There is no reply tool");
    expect(t.pi.prompts[0]).toContain(`space_id="${SPACE}"`);
  });
});

describe("requirement 2: reasoning never posts", () => {
  test("a separate reasoning field (thinking block) is dropped", async () => {
    const t = setup([
      [
        {
          type: "message_end",
          message: { role: "assistant", content: [{ type: "thinking", thinking: "SECRET-REASONING", thinkingSignature: "reasoning_content" }, { type: "text", text: "ANSWER" }], stopReason: "stop" },
        },
      ],
    ]);
    t.channel.emit("attention", attention("q"));
    await t.bridge.whenIdle();
    expect(t.channel.of("reply").map((r) => r.content)).toEqual(["ANSWER"]);
    expect(JSON.stringify(t.channel.pushes)).not.toContain("SECRET-REASONING");
  });

  test("inline <think>…</think> is stripped before posting", async () => {
    const t = setup([[text("<think>INLINE-THINK</think>ANSWER-AFTER")]]);
    t.channel.emit("attention", attention("q"));
    await t.bridge.whenIdle();
    expect(t.channel.of("reply").map((r) => r.content)).toEqual(["ANSWER-AFTER"]);
  });

  test("text that is only thinking posts nothing and clears typing", async () => {
    const t = setup([[text("<think>only thinking, never closed")]]);
    t.channel.emit("attention", attention("q"));
    await t.bridge.whenIdle();
    expect(t.channel.of("reply")).toEqual([]);
    const typing = t.channel.of("typing");
    expect(typing.at(-1)).toEqual({ space_id: SPACE, typing: false });
  });
});

describe("requirement 3: voice honesty", () => {
  test("the join declares features as a list without meeting_voice", () => {
    expect(Array.isArray(JOIN_FEATURES)).toBe(true);
    expect(JOIN_FEATURES).not.toContain("meeting_voice");
  });

  test("a voice-front-door turn arrives as text and is answered once, unprefixed", async () => {
    const t = setup([[text("It is 3 pm.")]]);
    t.channel.emit("attention", attention("what time is it", { reason: "voice", feature: "voice" }));
    await t.bridge.whenIdle();
    expect(t.channel.of("reply")).toEqual([{ space_id: SPACE, content: "It is 3 pm." }]);
  });

  test("meeting transcripts are not turned into turns", async () => {
    const t = setup([]);
    t.channel.emit("meeting_transcript", { text: "hello" });
    await t.bridge.whenIdle();
    expect(t.pi.prompts).toEqual([]);
  });
});

describe("requirement 4: typing keeps core's 45 s watchdog quiet", () => {
  test("typing at turn start and every 15 s, so a 20 s turn shows activity inside every 45 s window", async () => {
    const timers = new FakeTimers();
    const t = setup([[text("done")]], { timers });
    t.pi.hold = true;
    t.channel.emit("attention", attention("slow"));
    await Bun.sleep(0);
    timers.advance(20_000);
    const during = t.channel.pushes.filter((p) => p.event === "typing").map((p) => ({ ...p.payload }));
    expect(during).toEqual([
      { space_id: SPACE, typing: true },
      { space_id: SPACE, typing: true },
    ]);
    t.pi.release();
    await t.bridge.whenIdle();
    expect(t.channel.of("typing").at(-1)).toEqual({ space_id: SPACE, typing: false });
    expect(TYPING_EVERY_MS).toBe(15_000);
  });

  test("a slow cold start (100 s) gets a typing frame at least every 15 s", async () => {
    const timers = new FakeTimers();
    const t = setup([[text("done")]], { timers });
    t.pi.hold = true;
    t.channel.emit("attention", attention("cold"));
    await Bun.sleep(0);
    const at: number[] = [];
    const before = t.channel.pushes.length;
    for (let s = 0; s < 100; s++) {
      timers.advance(1_000);
      if (t.channel.pushes.length > before + at.length) at.push(timers.now);
    }
    expect(at).toEqual([15_000, 30_000, 45_000, 60_000, 75_000, 90_000]);
    t.pi.release();
    await t.bridge.whenIdle();
    // The interval is cleared with the turn: no typing:true after the end.
    const count = t.channel.pushes.length;
    timers.advance(60_000);
    expect(t.channel.pushes.length).toBe(count);
  });
});

describe("requirement 8: endpoint down", () => {
  test("an unreachable endpoint becomes one honest reply per turn and the status says endpoint_unreachable", async () => {
    const down = [errorEnd("Connection error."), { type: "agent_end", willRetry: true }, errorEnd("Connection error."), { type: "agent_end", willRetry: false }];
    const t = setup([down, down]);
    // The model forwarder reports refusals while the turn runs.
    const origPrompt = t.pi.write.bind(t.pi);
    t.pi.write = (line: string) => {
      t.bridge.noteModelOutcome({ kind: "unreachable", detail: "connection refused or unreachable" });
      origPrompt(line);
    };
    t.channel.emit("attention", attention("one"));
    t.channel.emit("attention", attention("two"));
    await t.bridge.whenIdle();
    expect(t.channel.of("reply").map((r) => r.content)).toEqual([UNREACHABLE_REPLY, UNREACHABLE_REPLY]);
    expect(t.statuses.at(-1)?.state).toBe("endpoint_unreachable");
    expect(t.channel.of("usage_event")).toEqual([]);
  });

  test("a model error that is not unreachability is reported once, redacted", async () => {
    const t = setup([[errorEnd("401 bad key sk-abcdefghijklmnop for Bearer tok-secret-123")]], { secrets: ["tok-secret-123"] });
    t.channel.emit("attention", attention("q"));
    await t.bridge.whenIdle();
    const replies = t.channel.of("reply").map((r) => String(r.content));
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("I could not complete that turn");
    expect(replies[0]).not.toContain("sk-abcdefghijklmnop");
    expect(replies[0]).not.toContain("tok-secret-123");
  });

  test("usage_event rows carry metadata.harness openai_compatible", async () => {
    const t = setup([[text("ok")]]);
    t.channel.emit("attention", attention("q", { task_id: "task-1", stage_id: "stage-1" }));
    await t.bridge.whenIdle();
    const [usage] = t.channel.of("usage_event");
    expect(usage).toMatchObject({
      provider: "openai_compatible",
      model: "stub-model",
      input_tokens: 5,
      output_tokens: 2,
      cache_read_tokens: 1,
      total_tokens: 8,
      task_id: "task-1",
      metadata: { harness: "openai_compatible", runtime_id: "burrow-rt", stage_id: "stage-1" },
    });
  });

  test("the endpoint coming back flips the status to ok", () => {
    const t = setup([]);
    t.bridge.noteModelOutcome({ kind: "unreachable", detail: "x" });
    t.bridge.noteModelOutcome({ kind: "ok" });
    expect(t.statuses.map((s) => s.state)).toEqual(["endpoint_unreachable", "ok"]);
  });
});

describe("Google's wire", () => {
  const cut = (t: string): Ev => ({ type: "message_end", message: { role: "assistant", content: t === "" ? [] : [{ type: "text", text: t }], stopReason: "length", usage: { input: 5, output: 2 } } });
  const one = async (script: Ev[], api?: ModelApi) => {
    const t = setup([script], api !== undefined ? { api } : {});
    t.channel.emit("attention", attention("q"));
    await t.bridge.whenIdle();
    return t;
  };

  test("a failed turn posts UNREACHABLE_REPLY, never the provider's error or a URL; the log keeps the reason", async () => {
    const raw = '{"error":{"code":503,"message":"overloaded, see https://provider.test/x"}}';
    const t = await one([errorEnd(raw)], GOOGLE_API);
    expect(t.channel.of("reply").map((r) => r.content)).toEqual([UNREACHABLE_REPLY]);
    expect(JSON.stringify(t.channel.pushes)).not.toContain("provider.test");
    expect(t.logs.join("\n")).toContain("overloaded");
    // The other wire's wording is as it was.
    const other = await one([errorEnd(raw)]);
    expect(String(other.channel.of("reply")[0]!.content)).toStartWith("I could not complete that turn");
  });

  test("an empty final answer posts nothing", async () => {
    for (const api of [GOOGLE_API, undefined] as const) {
      const t = await one([text("")], api);
      expect(t.channel.of("reply")).toEqual([]);
      expect(t.channel.of("typing").at(-1)).toEqual({ space_id: SPACE, typing: false });
    }
  });

  test("a cut-off answer is posted with one line saying so, and its usage is still reported", async () => {
    const t = await one([cut("Half")], GOOGLE_API);
    expect(t.channel.of("reply").map((r) => r.content)).toEqual([`Half\n\n${CUT_OFF_LINE}`]);
    expect(t.channel.of("usage_event")).toHaveLength(1);
    expect((await one([cut("")], GOOGLE_API)).channel.of("reply").map((r) => r.content)).toEqual([CUT_OFF_LINE]);
    expect((await one([cut("Half")])).channel.of("reply").map((r) => r.content)).toEqual(["Half"]);
  });

  test("the line is plain words, and an open code block is closed before it", () => {
    expect(CUT_OFF_LINE).not.toMatch(/token|credit|cost|limit|\$/i);
    expect(withCutOffLine("See:\n```ts\nconst a = 1;")).toBe(`See:\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\n${CUT_OFF_LINE}`);
    expect(withCutOffLine("```\na\n```\nand then")).toBe(`\`\`\`\na\n\`\`\`\nand then\n\n${CUT_OFF_LINE}`);
    expect(withCutOffLine("~~~~\n~~~\nx")).toBe(`~~~~\n~~~\nx\n~~~~\n\n${CUT_OFF_LINE}`);
  });
});
