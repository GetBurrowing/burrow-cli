/**
 * A client for `pi --mode rpc`: one JSON object per line on stdin / stdout.
 *
 * Shapes measured against @earendil-works/pi-coding-agent 1.7.0 (core ADR
 * 0063's engine comparison):
 *
 *   → {"id":"p1","type":"prompt","message":"…"}
 *   ← {"id":"p1","type":"response","command":"prompt","success":true,…}
 *   ← agent_start, turn_start, message_start / message_update / message_end …,
 *     tool_execution_start / tool_execution_end, turn_end,
 *     agent_end {willRetry}, … and finally {"type":"agent_settled"}
 *
 * The process stays up after `agent_settled`, ready for the next prompt. A
 * model error ends the turn with an assistant `message_end` whose
 * `stopReason` is "error" (pi retries first: each retry is another
 * `agent_end` with `willRetry: true`). A tool the model names that pi does not
 * have comes back as a `toolResult` with `isError: true` ("Tool X not found")
 * and the turn carries on. A message cut off at the output limit has
 * `stopReason: "length"`; pi runs none of its tool calls (each comes back as an
 * error telling the model to send it again) and carries on. `{"type":"abort"}`
 * ends the running turn, which then settles.
 */
import type { Transport } from "../codex/app_server.ts";
import type { ContentBlock } from "./think.ts";

export interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
}

export interface PiAssistantMessage {
  role: "assistant";
  content: ContentBlock[];
  provider?: string;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: PiUsage;
}

export interface PiEvent {
  type: string;
  id?: string;
  command?: string;
  success?: boolean;
  error?: string;
  message?: { role?: string } & Partial<PiAssistantMessage>;
  toolName?: string;
  isError?: boolean;
  willRetry?: boolean;
}

/** What one prompt produced, once pi reports `agent_settled`. */
export interface TurnResult {
  /** The LAST assistant message of the turn: the one whose text is the answer. */
  final: PiAssistantMessage | null;
  /** Token totals over every assistant message of the turn, retries included. */
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Tools pi ran, in order, and whether each errored. */
  tools: { name: string; isError: boolean }[];
}

export class PiRpcClient {
  private seq = 0;
  private current: {
    id: string;
    result: TurnResult;
    resolve(r: TurnResult): void;
    reject(e: Error): void;
    /** Cut-off tool calls in a row so far. */
    cutOffs: number;
    /** The bridge stopped this turn: `final` keeps the last cut-off message. */
    stopped: boolean;
  } | null = null;
  private closed: string | null = null;

  constructor(
    private readonly transport: Transport,
    private readonly opts: {
      log(line: string): void;
      onClose?(reason: string): void;
      /** Stop a turn after this many cut-off tool calls in a row; absent means never. */
      maxCutOffToolCalls?: number;
    },
  ) {
    transport.onLine((line) => this.receive(line));
    transport.onClose((reason) => {
      this.closed = reason;
      this.current?.reject(new Error(`the engine exited: ${reason}`));
      this.current = null;
      opts.onClose?.(reason);
    });
  }

  get busy(): boolean {
    return this.current !== null;
  }

  /** Send one prompt and resolve when pi settles. One prompt at a time. */
  prompt(message: string): Promise<TurnResult> {
    if (this.closed !== null) return Promise.reject(new Error(`the engine exited: ${this.closed}`));
    if (this.current !== null) return Promise.reject(new Error("a prompt is already running"));
    const id = `p${++this.seq}`;
    return new Promise<TurnResult>((resolve, reject) => {
      this.current = {
        id,
        result: { final: null, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, tools: [] },
        resolve,
        reject,
        cutOffs: 0,
        stopped: false,
      };
      this.transport.write(JSON.stringify({ id, type: "prompt", message }));
    });
  }

  close(): void {
    this.transport.close();
  }

  private receive(line: string): void {
    let ev: PiEvent;
    try {
      ev = JSON.parse(line) as PiEvent;
    } catch {
      return;
    }
    const cur = this.current;
    if (cur === null || typeof ev !== "object" || ev === null) return;
    switch (ev.type) {
      case "response":
        if (ev.id === cur.id && ev.success === false) {
          this.current = null;
          cur.reject(new Error(`the engine refused the prompt: ${ev.error ?? "no reason given"}`));
        }
        return;
      case "message_end": {
        const m = ev.message;
        if (m?.role !== "assistant") return;
        const u = m.usage ?? {};
        cur.result.usage.input += u.input ?? 0;
        cur.result.usage.output += u.output ?? 0;
        cur.result.usage.cacheRead += u.cacheRead ?? 0;
        cur.result.usage.cacheWrite += u.cacheWrite ?? 0;
        if (cur.stopped) return;
        const final = { ...(m as PiAssistantMessage), content: Array.isArray(m.content) ? m.content : [] };
        cur.result.final = final;
        cur.cutOffs = final.stopReason === "length" && final.content.some((b) => b?.type === "toolCall") ? cur.cutOffs + 1 : 0;
        if (this.opts.maxCutOffToolCalls !== undefined && cur.cutOffs >= this.opts.maxCutOffToolCalls) {
          cur.stopped = true;
          this.opts.log(`${cur.cutOffs} tool calls in a row were cut off at the output limit; stopping the turn`);
          this.transport.write(JSON.stringify({ type: "abort" }));
        }
        return;
      }
      case "tool_execution_end":
        cur.result.tools.push({ name: String(ev.toolName ?? ""), isError: ev.isError === true });
        return;
      case "agent_settled":
        this.current = null;
        cur.resolve(cur.result);
        return;
      default:
        return;
    }
  }
}
