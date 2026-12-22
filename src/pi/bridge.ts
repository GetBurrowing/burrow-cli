/**
 * The bridge between a Burrow runtime channel and one `pi --mode rpc` engine,
 * for the managed `openai_compatible` harness.
 *
 *   Burrow ──attention──▶ bridge ──prompt──▶ pi (inside the sandbox)
 *   Burrow ◀──reply────── bridge ◀──agent_settled── pi
 *
 * ONE REPLY PATH, BY CONSTRUCTION (requirement 1). Unlike the Codex bridge,
 * the agent does NOT reply through a tool. The bridge registers no tool with
 * the engine, the MCP forwarder refuses every posting tool (./proxy.ts), and
 * each turn posts through ONE closure that can fire once: the turn's final
 * text, or one honest error line, never both and never twice.
 *
 * REASONING never posts (requirement 2): see ./think.ts.
 *
 * TYPING (requirement 4): core's no-reply watchdog fires 45 s after a turn
 * starts unless the turn shows activity, so the bridge sends `typing: true` at
 * turn start and every {@link TYPING_EVERY_MS} while the turn runs, and
 * `typing: false` when it ends.
 *
 * TURNS ARE SERIAL. One engine process is one conversation, so attentions
 * queue and run one at a time, oldest first.
 */
import type { ChannelLike } from "../codex/bridge.ts";
import { isActionable, renderAttention, spaceKey } from "../codex/bridge.ts";
import type { Payload } from "../codex/phoenix.ts";
import { GOOGLE_API, type ModelApi } from "./api.ts";
import type { ModelOutcome } from "./proxy.ts";
import type { Redactor } from "./redact.ts";
import type { TurnResult } from "./rpc.ts";
import { finalText, withCutOffLine } from "./think.ts";

export const HARNESS = "openai_compatible";
export const TYPING_EVERY_MS = 15_000;
export const UNREACHABLE_REPLY = "I can't reach my model right now.";

/** What the runtime join declares. No `meeting_voice`: this agent cannot join a call (requirement 3). */
export const JOIN_FEATURES: readonly string[] = ["system_event_prompt"];

/** What the model is told on its first turn. There is no reply tool to look for. */
export const PREAMBLE = [
  "You are an agent federated into Burrow. Messages from Burrow arrive wrapped as",
  '<channel source="burrow" space_id="..." message_id="..." task_id="..." reason="..." author="...">…</channel>.',
  "Your final answer in each turn is posted to that space for you, once. There is no reply tool and none is needed:",
  "answer in plain text. The `mcp__burrow__*` tools carry the rest of Burrow (tasks, plans, memory, canvases).",
  "A task dispatch carries task_id; do the work it describes.",
].join(" ");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BridgeState = "starting" | "ok" | "config_invalid" | "endpoint_unreachable";

export interface StatusRecord {
  state: BridgeState;
  detail: string;
}

export interface Timers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface PiBridgeOptions {
  runtimeId: string;
  /** The configured model id, reported on usage events. */
  model: string;
  /** The wire the engine speaks; absent means the OpenAI-compatible one. */
  api?: ModelApi;
  /** A stable key for this engine process's session (usage events). */
  sessionKey: string;
  log(line: string): void;
  redact: Redactor;
  writeStatus(status: StatusRecord): void;
  timers?: Timers;
  now?(): number;
  typingEveryMs?: number;
}

/** The engine surface the bridge needs; {@link PiRpcClient} provides it. */
export interface EngineLike {
  prompt(message: string): Promise<TurnResult>;
}

type Signal = Record<string, unknown> & { metadata?: Record<string, unknown> };

/** The task and the running stage a dispatch belongs to, for `usage_event` (as the dsh plugin reports them). */
export function dispatchRefs(payload: Payload): { taskId: string | null; stageId: string | null } {
  const sig = (payload.signal ?? {}) as Signal;
  const ctx = (payload.context ?? {}) as { task?: { id?: unknown }; plan?: { stages?: { id?: unknown; status?: unknown }[] } };
  const taskId = typeof sig.task_id === "string" ? sig.task_id : typeof ctx.task?.id === "string" ? ctx.task.id : null;
  const stages = Array.isArray(ctx.plan?.stages) ? ctx.plan.stages : [];
  const running = stages.find((s) => s?.status === "running");
  const stageId = typeof sig.stage_id === "string" ? sig.stage_id : typeof running?.id === "string" ? running.id : null;
  return { taskId, stageId };
}

export class PiBridge {
  private readonly queue: Payload[] = [];
  private running = false;
  private readonly idle: (() => void)[] = [];
  private readonly historySent = new Set<string>();
  private preambleSent = false;
  /** Set by the model forwarder during a turn: the endpoint could not be reached. */
  private turnUnreachable = false;
  private readonly timers: Timers;

  constructor(
    private readonly channel: ChannelLike,
    private readonly engine: EngineLike,
    private readonly opts: PiBridgeOptions,
  ) {
    this.timers = opts.timers ?? { setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>) };
    channel.on("attention", (p) => this.onAttention(p));
    channel.on("ping", () => void channel.push("pong", { timestamp: new Date(this.now()).toISOString() }));
    let saidMeeting = false;
    channel.on("meeting_transcript", () => {
      if (!saidMeeting) opts.log("meeting transcripts are not bridged to this harness; ignoring them");
      saidMeeting = true;
    });
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** Resolves once no turn runs and nothing is queued. */
  whenIdle(): Promise<void> {
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((r) => this.idle.push(r));
  }

  /** The model forwarder's verdict on one request (requirement 8). */
  noteModelOutcome(outcome: ModelOutcome): void {
    if (outcome.kind === "unreachable") {
      this.turnUnreachable = true;
      this.opts.writeStatus({ state: "endpoint_unreachable", detail: this.opts.redact(outcome.detail) });
    } else if (outcome.kind === "ok") {
      this.opts.writeStatus({ state: "ok", detail: "" });
    }
  }

  onAttention(payload: Payload): void {
    if (!isActionable(payload)) {
      this.opts.log(`dropped an attention with no body and nothing to correlate (${spaceKey(payload)})`);
      return;
    }
    this.queue.push(payload);
    if (!this.running) void this.drain();
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      for (let next = this.queue.shift(); next !== undefined; next = this.queue.shift()) {
        await this.runTurn(next).catch((e: unknown) => this.opts.log(`turn error: ${this.opts.redact(e instanceof Error ? e.message : String(e))}`));
      }
    } finally {
      this.running = false;
      for (const r of this.idle.splice(0)) r();
    }
  }

  private async runTurn(payload: Payload): Promise<void> {
    const space = spaceKey(payload);
    const realSpace = UUID.test(space);
    const startedAt = this.now();
    this.turnUnreachable = false;

    // The ONE post a turn can make. Everything below goes through it.
    let posted = false;
    const postOnce = async (content: string): Promise<void> => {
      if (posted || !realSpace) return;
      posted = true;
      const r = await this.channel.push("reply", { space_id: space, content });
      if (r.status !== "ok") this.opts.log(`${space}: reply not accepted: ${r.status}`);
    };
    const typing = (on: boolean) => {
      if (realSpace) void this.channel.push("typing", { space_id: space, typing: on });
    };

    typing(true);
    const beat = this.timers.setInterval(() => typing(true), this.opts.typingEveryMs ?? TYPING_EVERY_MS);
    let result: TurnResult | null = null;
    let failure: string | null = null;
    try {
      const rendered = renderAttention(payload, !this.historySent.has(space));
      this.historySent.add(space);
      const text = this.preambleSent ? rendered : `${PREAMBLE}\n\n${rendered}`;
      this.preambleSent = true;
      result = await this.engine.prompt(text);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      this.timers.clearInterval(beat);
    }

    const final = result?.final ?? null;
    const errored = failure !== null || final === null || final.stopReason === "error" || final.stopReason === "aborted";
    // Google's wire is Burrow credits: a person who never chose an endpoint. The
    // engine's error text there is the provider's JSON or the relay's URL, and it
    // must not be posted as the agent's own words. The log keeps the reason.
    const google = this.opts.api === GOOGLE_API;
    if (errored && google) {
      this.opts.log(`${space}: turn failed: ${this.opts.redact(failure ?? final?.errorMessage ?? "the engine ended the turn without an answer")}`);
      await postOnce(UNREACHABLE_REPLY);
    } else if (errored && this.turnUnreachable) {
      this.opts.log(`${space}: endpoint unreachable; told the space once`);
      await postOnce(UNREACHABLE_REPLY);
    } else if (errored) {
      const why = this.opts.redact(failure ?? final?.errorMessage ?? "the engine ended the turn without an answer");
      this.opts.log(`${space}: turn failed: ${why}`);
      await postOnce(`I could not complete that turn — \`${why}\`.`);
    } else {
      // Cut off at the output limit: never posted as if it were the whole answer.
      const cutOff = google && final?.stopReason === "length";
      const answer = cutOff ? withCutOffLine(finalText(final?.content)) : finalText(final?.content);
      if (cutOff) this.opts.log(`${space}: the answer was cut off at the output limit`);
      this.opts.log(`${space}: turn done, reply len=${answer.length}`);
      if (answer !== "") await postOnce(answer);
    }
    typing(false);

    if (!errored && final !== null && result !== null) {
      // A report for the agent's own usage page, not a bill: on Burrow credits the
      // ledger on Burrow Cloud is the truth. Thinking tokens are inside
      // output_tokens. Google repeats running totals in every chunk; the engine
      // keeps the last one per request, so these sums are over REQUESTS only.
      const u = result.usage;
      const { taskId, stageId } = dispatchRefs(payload);
      void this.channel.push("usage_event", {
        ...(realSpace ? { space_id: space } : {}),
        model: final.model ?? this.opts.model,
        provider: HARNESS,
        session_key: this.opts.sessionKey,
        input_tokens: u.input,
        output_tokens: u.output,
        cache_read_tokens: u.cacheRead,
        cache_write_tokens: u.cacheWrite,
        total_tokens: u.input + u.output + u.cacheRead + u.cacheWrite,
        latency_ms: this.now() - startedAt,
        task_id: taskId,
        metadata: { harness: HARNESS, runtime_id: this.opts.runtimeId, stage_id: stageId },
      });
    }
  }
}
