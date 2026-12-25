/**
 * The bridge between a Burrow runtime channel and one `codex app-server`.
 *
 *   Burrow ──attention──▶ bridge ──turn/start──▶ codex app-server
 *   Burrow ◀──reply────── bridge ◀──burrow_reply── Codex (via the burrow-channel MCP server)
 *
 * ONE THREAD PER SPACE. Each Burrow space gets its own persistent Codex thread,
 * and its id is saved, so a restart resumes the same conversation
 * (`thread/resume`) instead of starting cold. Why per space, not one thread
 * for the whole runtime and not one per message:
 *
 *  - a space IS a conversation: people expect the agent to remember what was
 *    said there, and not to bring another space's context into it;
 *  - task work already arrives per space — each task dispatches into its own
 *    execution space — so per space is also per task, without a second rule;
 *  - two turns on one thread interleave into nonsense, so turns are serialised
 *    per space: dispatches that arrive during a turn wait, and when it ends the
 *    WHOLE backlog becomes the space's next turn, in arrival order with the
 *    newest last ({@link renderBatch}); different spaces run concurrently
 *    instead of waiting behind each other. A backlog past the memory backstop
 *    ({@link MAX_PENDING_PER_SPACE} messages or {@link MAX_PENDING_CHARS}
 *    characters) loses its OLDEST messages, and the space is told which ones,
 *    once, before the backlog's turn starts.
 *
 * A dispatch with no space (a responsibility with no `metadata.space_id`)
 * shares one thread, keyed {@link NO_SPACE}.
 *
 * REPLIES ARE THE AGENT'S, AS FOR CLAUDE. Codex's final message is NOT posted:
 * the agent replies by calling `burrow_reply` on the `burrow-channel` MCP server,
 * exactly as a Claude agent does (`./reply_mcp.ts` forwards the call here and
 * this pushes it on the runtime socket, the only way core accepts a reply).
 * The two exceptions are the bridge's own: a failed turn is reported in the
 * space, because silence is indistinguishable from being ignored, and the
 * typing indicator is cleared when a turn ends.
 *
 * A FAILED TURN POSTS A FIXED LINE, NEVER ERROR TEXT. A turn that ends
 * `failed`, or one that never started, posts {@link FAILED_TURN_REPLY} once,
 * as the agent (the runtime channel has no system-notice event). Codex's
 * error carries the relay URL, a request id and the gateway's JSON, none of
 * which belongs in a conversation, so the raw error goes only to the
 * operator log (`opts.log`, stderr), redacted ({@link makeRedactor}), with
 * the URL and request id kept. This is what the Gemini wire in
 * `../pi/bridge.ts` does. A refusal core knows (out of credits, say) comes
 * back as an empty COMPLETED turn and core posts its own notice, so that
 * turn posts nothing here and nobody gets two notices.
 *
 * AN ANSWER CUT AT THE OUTPUT LIMIT ENDS ITS TURN. Codex 0.162.0 takes it for a
 * broken stream and sends the same request again, six in all: each one costs the
 * same, and a tool call that was finished before the cut RUNS each time. No
 * setting stops that for Codex's own provider. So at the first notice that it is
 * about to try again for that reason ({@link cutAtOutputLimit}), the turn is
 * interrupted and {@link CUT_OFF_REPLY} is posted. Codex has let the answer's
 * tools finish by then. Any other reason keeps Codex's tries and its line. Tool
 * calls are never compared, so an intended repeat runs as often as it is asked.
 *
 * ONE LINE, AND WHOSE. That post is the agent's own: this bridge can't post a
 * system line, and core knows nothing of a call that didn't go through its relay.
 * An agent on credits doesn't get here. Core's relay ends its cut answer as a
 * completed turn and posts "<Name> ran out of room ..." itself; for a completed
 * turn nothing is posted here.
 *
 * APPROVALS follow the configured policy — see {@link answerServerRequest}.
 */
import type { AppServerClient } from "./app_server.ts";
import { RpcError } from "./app_server.ts";
import type { Payload } from "./phoenix.ts";
import {
  SERVER_REQUESTS,
  type AskForApproval,
  type CommandExecutionRequestApprovalParams,
  type McpServerStatusUpdatedNotification,
  type FileChangeRequestApprovalParams,
  type PermissionsRequestApprovalParams,
  type SandboxMode,
  type ThreadResumeResponse,
  type ThreadStartResponse,
  type TurnCompletedNotification,
  type TurnStartResponse,
} from "./protocol.ts";
import { CLI_NAME } from "../version.ts";
import { canonicalToolName } from "./reply_mcp.ts";
import { makeRedactor, type Redactor } from "../pi/redact.ts";

export const NO_SPACE = "suite:no-space";
/**
 * The one line a failed (or never-started) turn posts. A constant: no error
 * text is ever added to it; the raw error goes to the operator log.
 */
export const FAILED_TURN_REPLY = "Something went wrong and I couldn't finish that. Please try again in a few minutes.";
/** The same for an answer that was cut at the output limit, where waiting doesn't help. Core's words, in the first person. */
export const CUT_OFF_REPLY = "I ran out of room before finishing an answer. Try asking for one part at a time.";
/**
 * The memory backstop on one space's backlog: past either bound the OLDEST
 * waiting dispatch is removed, recorded, and named in a notice in the space
 * when the backlog is handed to Codex. Not a context budget; a backlog under
 * both bounds is delivered whole.
 */
export const MAX_PENDING_PER_SPACE = 50;
/** The same backstop in characters: the sum of {@link attentionBody} lengths. */
export const MAX_PENDING_CHARS = 200_000;
/** How many undelivered messages a notice names before "and K more". */
export const UNDELIVERED_NAMED = 10;
export const HISTORY_TURNS = 20;
/** Two copies of one dispatch closer together than this are one dispatch. */
export const DEDUPE_MS = 2_000;

export type ApprovalPolicy = "accept" | "decline";

/**
 * The MCP servers a thread's first turn waits for, and how long at most. Codex
 * answers thread/start before they are connected, and a turn begun then has
 * none of their tools. Past the limit the turn starts without them, as before.
 */
export interface AwaitedServers {
  names: readonly string[];
  limitMs: number;
}

/**
 * A Codex sandbox mode, or `profile`: send none, so Codex applies the
 * `default_permissions` profile from its config. Codex treats a sandbox mode
 * from any source, a request included, as the legacy settings and then ignores
 * `[permissions]`, so a profile only takes effect when the bridge sends nothing.
 */
export type SandboxChoice = SandboxMode | "profile";

/** The channel surface the bridge needs; {@link PhoenixChannel} provides it. */
export interface ChannelLike {
  on(event: string, fn: (payload: Payload) => void): void;
  push(event: string, payload: Payload): Promise<{ status: string; response: Payload }>;
}

export interface BridgeOptions {
  cwd: string;
  approvals: ApprovalPolicy;
  sandbox: SandboxChoice;
  /** The model every thread starts or resumes on; unset, Codex's config decides. */
  model?: string;
  /** Its reasoning effort (`model_reasoning_effort`); unset, Codex's config decides. */
  effort?: string;
  log(line: string): void;
  /** Unset, no turn waits. */
  awaitServers?: AwaitedServers;
  /** Values redacted from logged turn errors wherever they appear (the runtime token). */
  secrets?: readonly string[];
  now?(): number;
  /** Saved thread ids, keyed by space. */
  loadThreads(): Record<string, string>;
  saveThreads(threads: Record<string, string>): void;
}

/** What the model is told once per thread. Adapted from the Claude channel plugin's instructions. */
export const DEVELOPER_INSTRUCTIONS = [
  "You are an agent federated into Burrow. Messages from Burrow arrive in your turns wrapped as",
  '<channel source="burrow" space_id="..." message_id="..." task_id="..." reason="..." author="...">…</channel>.',
  "Your final message is NOT delivered to anyone. To say something in Burrow, call the `burrow_reply` tool on the",
  "`burrow-channel` MCP server, passing the `space_id` attribute from the inbound tag. Call `burrow_typing` with",
  "`typing: true` before composing a reply. For long replies use `burrow_reply_chunk` with one `chunk_id` and the",
  "cumulative `text`, finishing with `done: true`. `burrow_reply_with_media` attaches base64 files.",
  "The `burrow` MCP server carries the rest of the Burrow tools (tasks, plans, memory, canvases), the same",
  "bundles a Claude agent has. A task dispatch carries task_id; do the work it describes.",
  "Only reply to a real space id from the tag, never a task id.",
].join(" ");

/** `"` and `<`/`>` would end the attribute or the tag early. */
function attr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

type Signal = Record<string, unknown> & { metadata?: Record<string, unknown> };

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** A field from `signal`, falling back to `signal.metadata` — core writes ids in both. */
function field(sig: Signal, key: string): string | undefined {
  return str(sig[key]) ?? str(sig.metadata?.[key]);
}

export function spaceKey(payload: Payload): string {
  const sig = (payload.signal ?? {}) as Signal;
  return field(sig, "space_id") ?? NO_SPACE;
}

export function attentionBody(payload: Payload): string {
  const sig = (payload.signal ?? {}) as Signal;
  const msg = (payload.message ?? {}) as Record<string, unknown>;
  return str(msg.content) ?? field(sig, "prompt") ?? "";
}

/**
 * Should this attention become a turn at all? Same rule as the Claude plugin:
 * an empty body with nothing to correlate it to is noise.
 */
export function isActionable(payload: Payload): boolean {
  const sig = (payload.signal ?? {}) as Signal;
  if (attentionBody(payload) !== "" || attachmentManifest((payload.message ?? {}) as Record<string, unknown>) !== "") return true;
  return field(sig, "task_id") !== undefined || field(sig, "message_id") !== undefined || field(sig, "responsibility_key") !== undefined;
}

function attachmentManifest(message: Record<string, unknown>): string {
  if (!Array.isArray(message.attachments) || message.attachments.length === 0) return "";
  return [
    "Burrow attachments (metadata):",
    JSON.stringify(message.attachments),
    "To inspect an image, call attachment_get_inline with the attachment UUID from its URL.",
  ].join("\n");
}

const META_KEYS = [
  "space_id",
  "message_id",
  "task_id",
  "task_status",
  "reason",
  "author",
  "author_id",
  "responsibility_key",
  "feature",
  "trigger_kind",
  "plan_id",
  "stage_id",
  "project_id",
] as const;

/**
 * (attention, is this the first in its space since start) → the turn text.
 * The envelope matches what a Claude agent sees, so prompts and habits carry
 * over between harnesses.
 */
export function renderAttention(payload: Payload, withHistory: boolean): string {
  const sig = (payload.signal ?? {}) as Signal;
  const msg = (payload.message ?? {}) as Record<string, unknown>;
  const meta: [string, string][] = [];
  for (const key of META_KEYS) {
    const v = key === "author" || key === "author_id" ? str(msg[key]) : field(sig, key);
    if (v !== undefined) meta.push([key, v]);
  }
  let body = [attentionBody(payload), attachmentManifest(msg)].filter(Boolean).join("\n\n");
  if (body === "") {
    const what = field(sig, "responsibility_key") ?? field(sig, "reason") ?? "dispatch";
    const trigger = field(sig, "trigger_kind");
    body = `System dispatch: ${what}${trigger ? ` (${trigger})` : ""} — no rendered prompt.`;
  }
  const history = Array.isArray(payload.history) ? (payload.history as Record<string, unknown>[]) : [];
  if (withHistory && history.length > 0) {
    const lines = history
      .slice(-HISTORY_TURNS)
      .map((h) => [`${str(h.author) ?? "unknown"}: ${str(h.content) ?? ""}`, attachmentManifest(h)].filter(Boolean).join("\n"));
    body = [`Recent context (last ${lines.length} turns in this space):`, ...lines, "", "---", "", "Current message:", body].join("\n");
  }
  const attrs = meta.map(([k, v]) => ` ${k}="${attr(v)}"`).join("");
  return `<channel source="burrow"${attrs}>\n${body.replace(/<\/channel>/gi, "<\\/channel>")}\n</channel>`;
}

/**
 * (the backlog a space built up during a turn, is this the first turn in its
 * space since start) → ONE turn text. Two or more attentions get a header and
 * follow in arrival order, newest last, so the agent sees the whole backlog,
 * including a later message that supersedes an earlier one, before it acts.
 * History goes with the first envelope only, so it is prepended at most once.
 * A single attention renders exactly as {@link renderAttention}.
 */
export function renderBatch(payloads: Payload[], withHistory: boolean, dropped: DroppedNote | null = null): string {
  const lines: string[] = [];
  if (payloads.length > 1) {
    lines.push(
      `${payloads.length} messages arrived in this space while your previous turn was running. ` +
        "They follow in the order they arrived; the LAST is the newest and may supersede earlier ones. Read all of them before acting.",
    );
  }
  if (dropped !== null && dropped.count > 0) {
    lines.push(
      dropped.told
        ? `${dropped.count} earlier messages in this backlog were dropped and the space was told.`
        : `${dropped.count} earlier messages in this backlog were dropped; there was no space to tell.`,
    );
  }
  return [...lines, ...payloads.map((p, i) => renderAttention(p, withHistory && i === 0))].join("\n\n");
}

/** How many of a backlog's messages the backstop removed, and whether a space was told. */
export interface DroppedNote {
  count: number;
  told: boolean;
}

/** What is kept of a message the backstop removed: enough to name it to its sender. */
export interface Undelivered {
  message_id?: string;
  author?: string;
  task_id?: string;
}

function undeliveredOf(payload: Payload): Undelivered {
  const sig = (payload.signal ?? {}) as Signal;
  const msg = (payload.message ?? {}) as Record<string, unknown>;
  const out: Undelivered = {};
  const id = field(sig, "message_id");
  const author = str(msg.author);
  const task = field(sig, "task_id");
  if (id !== undefined) out.message_id = id;
  if (author !== undefined) out.author = author;
  if (task !== undefined) out.task_id = task;
  return out;
}

/** The notice a space gets when the backstop removed messages sent to it. */
export function renderUndeliveredNotice(lost: Undelivered[]): string {
  const named = lost.slice(0, UNDELIVERED_NAMED).map((u) => {
    const ref = u.message_id !== undefined ? `message ${u.message_id}` : u.task_id !== undefined ? `task ${u.task_id}` : "no message id";
    return `from ${u.author ?? "unknown"} (${ref})`;
  });
  const more = lost.length > UNDELIVERED_NAMED ? `, and ${lost.length - UNDELIVERED_NAMED} more` : "";
  return (
    `${lost.length} message(s) sent to me in this space while I was busy were NOT delivered to me ` +
    `(backlog limit ${MAX_PENDING_PER_SPACE} messages / ${MAX_PENDING_CHARS} characters): ${named.join(", ")}${more}. ` +
    "Please resend anything still needed."
  );
}

/**
 * Is this turn error Codex's "Incomplete response returned, reason: max_output_tokens"?
 * While Codex still retries, the message says "Reconnecting... 1/5" and the
 * reason is in the details.
 */
export function cutAtOutputLimit(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const { message, additionalDetails } = error as Record<string, unknown>;
  return [message, additionalDetails].some((text) => typeof text === "string" && /\bIncomplete response returned, reason: max_output_tokens\b/.test(text));
}

/**
 * A turn error as one log line: the message plus whatever else Codex attached
 * (`codexErrorInfo`, `additionalDetails`), unredacted — the caller redacts.
 */
export function rawTurnError(error: unknown): string {
  if (error === null || error === undefined) return "unknown error";
  if (typeof error !== "object") return String(error);
  const e = error as Record<string, unknown>;
  const parts = [typeof e.message === "string" && e.message !== "" ? e.message : "unknown error"];
  for (const key of ["codexErrorInfo", "additionalDetails"]) {
    const v = e[key];
    if (v !== null && v !== undefined && v !== "") parts.push(`${key}=${typeof v === "string" ? v : JSON.stringify(v)}`);
  }
  return parts.join(" ");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tools `burrow-channel` offers, and the socket event each becomes. */
export const CHANNEL_TOOLS = ["burrow_reply", "burrow_reply_with_media", "burrow_typing", "burrow_reply_chunk"] as const;
export type ChannelTool = (typeof CHANNEL_TOOLS)[number];

export class CodexBridge {
  private readonly threads: Record<string, string>;
  private readonly live = new Map<string, string>();
  private readonly historySent = new Set<string>();
  private readonly inflight = new Set<string>();
  private readonly pending = new Map<string, Payload[]>();
  /** Per space: what the backstop removed since the backlog was last handed to Codex. */
  private readonly undelivered = new Map<string, Undelivered[]>();
  private readonly turnWaiters = new Map<string, (n: TurnCompletedNotification) => void>();
  /** Turns this bridge interrupted because an answer was cut at the output limit. */
  private readonly cutTurns = new Set<string>();
  /**
   * `<thread>|<server>` of each MCP server that has finished starting, one way or
   * the other. The thread is "" in a report that names none: it counts for all.
   */
  private readonly settled = new Set<string>();
  /** Whether this Codex reports its servers' start. Null until it has, or until a wait ran out without. */
  private reportsServers: boolean | null = null;
  private readonly settledWaiters = new Set<() => void>();
  private readonly recent = new Map<string, number>();
  private readonly idle: (() => void)[] = [];
  private readonly redact: Redactor;

  constructor(
    private readonly channel: ChannelLike,
    private readonly codex: AppServerClient,
    private readonly opts: BridgeOptions,
  ) {
    this.threads = { ...opts.loadThreads() };
    this.redact = makeRedactor(opts.secrets ?? []);
    channel.on("attention", (p) => this.onAttention(p));
    channel.on("ping", () => void channel.push("pong", { timestamp: new Date(this.now()).toISOString() }));
    let saidMeeting = false;
    channel.on("meeting_transcript", () => {
      if (!saidMeeting) opts.log("meeting transcripts are not bridged to Codex (0.7.0); ignoring them");
      saidMeeting = true;
    });
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  get approvalPolicy(): AskForApproval {
    // accept: Codex never stops to ask — the parity of `suite claude`'s
    // --dangerously-skip-permissions. decline: Codex asks, and is told no.
    return this.opts.approvals === "accept" ? "never" : "on-request";
  }

  /** Resolves once no turn is running and nothing is queued. For tests and shutdown. */
  whenIdle(): Promise<void> {
    if (this.inflight.size === 0 && this.pending.size === 0) return Promise.resolve();
    return new Promise((r) => this.idle.push(r));
  }

  /* Inbound --------------------------------------------------------------- */

  onAttention(payload: Payload): void {
    if (!isActionable(payload)) {
      this.opts.log(`dropped an attention with no body and nothing to correlate (${spaceKey(payload)})`);
      return;
    }
    const sig = (payload.signal ?? {}) as Signal;
    const key = [spaceKey(payload), field(sig, "message_id"), field(sig, "responsibility_key"), field(sig, "task_id"), field(sig, "stage_id"), attentionBody(payload).slice(0, 50)].join("|");
    const at = this.recent.get(key);
    const now = this.now();
    if (at !== undefined && now - at < DEDUPE_MS) return;
    this.recent.set(key, now);
    if (this.recent.size > 500) this.recent.delete(this.recent.keys().next().value as string);
    void this.dispatch(payload);
  }

  private dispatch(payload: Payload): void {
    const space = spaceKey(payload);
    if (this.inflight.has(space)) {
      // The whole queue becomes the space's next turn (see dispatchBatch).
      // Past the backstop the OLDEST goes (the newest is what was just sent),
      // and is recorded so the drain can name it; the newest always stays.
      const queue = this.pending.get(space) ?? [];
      queue.push(payload);
      let chars = queue.reduce((n, p) => n + attentionBody(p).length, 0);
      while (queue.length > 1 && (queue.length > MAX_PENDING_PER_SPACE || chars > MAX_PENDING_CHARS)) {
        const oldest = queue.shift() as Payload;
        chars -= attentionBody(oldest).length;
        const lost = this.undelivered.get(space) ?? [];
        lost.push(undeliveredOf(oldest));
        this.undelivered.set(space, lost);
      }
      this.pending.set(space, queue);
      return;
    }
    void this.dispatchBatch(space, [payload]);
  }

  /**
   * Run one turn for `payloads` (one, or the backlog that built up while the
   * previous turn ran), then hand the space's WHOLE queue to one more turn.
   * The space stays in `inflight` across the deferral, so a dispatch that
   * lands in between joins the queue instead of starting a second turn on
   * the thread, and whenIdle cannot resolve in the gap.
   */
  private async dispatchBatch(space: string, payloads: Payload[]): Promise<void> {
    this.inflight.add(space);
    try {
      await this.runTurn(space, payloads);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.opts.log(this.redact(`${space}: turn error: ${why}`));
      // A turn that never started is a loss the space would not otherwise see.
      if (UUID.test(space)) {
        void this.channel.push("typing", { space_id: space, typing: false });
        await this.postFailedTurn(space);
      }
    } finally {
      const queue = this.pending.get(space) ?? [];
      this.pending.delete(space);
      const next = queue.splice(0);
      if (next.length > 0) {
        // Deferred so this finally does not recurse into the next turn.
        setTimeout(() => void this.dispatchBatch(space, next), 0);
      } else {
        this.inflight.delete(space);
        if (this.inflight.size === 0 && this.pending.size === 0) for (const r of this.idle.splice(0)) r();
      }
    }
  }

  private async ensureThread(space: string): Promise<string> {
    const running = this.live.get(space);
    if (running !== undefined) return running;
    // Sent on resume too, so a restart with another --model or --effort moves
    // the space's existing thread, not only threads started afterwards.
    const common = {
      cwd: this.opts.cwd,
      approvalPolicy: this.approvalPolicy,
      ...(this.opts.sandbox === "profile" ? {} : { sandbox: this.opts.sandbox }),
      ...(this.opts.model !== undefined ? { model: this.opts.model } : {}),
      ...(this.opts.effort !== undefined ? { config: { model_reasoning_effort: this.opts.effort } } : {}),
      developerInstructions: DEVELOPER_INSTRUCTIONS,
    };
    const saved = this.threads[space];
    if (saved !== undefined) {
      try {
        const r = await this.codex.request<ThreadResumeResponse>("thread/resume", { threadId: saved, ...common, excludeTurns: true });
        this.live.set(space, r.thread.id);
        await this.serversSettled(space, r.thread.id);
        this.opts.log(`${space}: resumed thread ${r.thread.id}`);
        return r.thread.id;
      } catch (error) {
        this.opts.log(`${space}: could not resume thread ${saved} (${error instanceof Error ? error.message : String(error)}); starting a new one`);
      }
    }
    const r = await this.codex.request<ThreadStartResponse>("thread/start", { ...common, serviceName: "suite" });
    this.live.set(space, r.thread.id);
    this.threads[space] = r.thread.id;
    this.opts.saveThreads({ ...this.threads });
    this.opts.log(`${space}: started thread ${r.thread.id} (${r.model})`);
    await this.serversSettled(space, r.thread.id);
    return r.thread.id;
  }

  /** Resolves when {@link BridgeOptions.awaitServers} have started or failed for this thread, or at the limit. */
  private async serversSettled(space: string, thread: string): Promise<void> {
    const { names, limitMs } = this.opts.awaitServers ?? { names: [], limitMs: 0 };
    const missing = () => names.filter((n) => !this.settled.has(`${thread}|${n}`) && !this.settled.has(`|${n}`));
    if (this.reportsServers === false || missing().length === 0) return;
    const from = performance.now();
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.settledWaiters.delete(check);
        resolve();
      };
      const check = () => {
        if (missing().length === 0) done();
      };
      const timer = setTimeout(done, limitMs);
      this.settledWaiters.add(check);
    });
    if (this.reportsServers === null) {
      this.reportsServers = false;
      this.opts.log("this Codex does not report when its MCP servers are ready; not waiting for them again");
    }
    const late = missing();
    const took = Math.round(performance.now() - from);
    this.opts.log(`${space}: ${late.length === 0 ? `tools ready after ${took} ms` : `went on after ${took} ms without ${late.join(", ")}`}`);
  }

  private async runTurn(space: string, payloads: Payload[]): Promise<void> {
    const realSpace = UUID.test(space);
    if (realSpace) void this.channel.push("typing", { space_id: space, typing: true });
    const lost = this.undelivered.get(space) ?? [];
    this.undelivered.delete(space);
    if (lost.length > 0) {
      if (realSpace) {
        // Once per drain, before the turn: the reply is the agent's runtime's,
        // so the space sees which agent missed them, and each sender is named.
        await this.channel
          .push("reply", { space_id: space, content: renderUndeliveredNotice(lost) })
          .catch((e: unknown) => this.opts.log(`${space}: could not post the undelivered notice: ${e instanceof Error ? e.message : String(e)}`));
        this.opts.log(`${space}: backlog over limit, ${lost.length} not delivered, notice posted`);
      } else {
        // NO_SPACE (or any key that is not a space UUID) has no space to post
        // into, so the loss is logged and the agent is told in the turn text.
        this.opts.log(`${space}: backlog over limit, undelivered ${lost.length} (no space to notify)`);
      }
    }
    const threadId = await this.ensureThread(space);
    const dropped = lost.length > 0 ? { count: lost.length, told: realSpace } : null;
    const text = renderBatch(payloads, !this.historySent.has(space), dropped);
    this.historySent.add(space);

    const done = new Promise<TurnCompletedNotification>((resolve) => this.turnWaiters.set(threadId, resolve));
    try {
      const started = await this.codex.request<TurnStartResponse>("turn/start", {
        threadId,
        input: [{ type: "text", text, text_elements: [] }],
      });
      this.opts.log(`${space}: turn ${started.turn.id} started`);
    } catch (error) {
      this.turnWaiters.delete(threadId);
      throw error;
    }
    const finished = await done;
    const turn = finished.turn;
    this.opts.log(`${space}: turn ${turn.id} ${turn.status}`);
    const stopped = this.cutTurns.delete(turn.id) && turn.status === "interrupted";
    if (turn.status === "failed") {
      this.opts.log(this.redact(`${space}: turn ${turn.id} failed: ${rawTurnError(turn.error)}`));
      if (realSpace) await this.postFailedTurn(space, cutAtOutputLimit(turn.error) ? CUT_OFF_REPLY : FAILED_TURN_REPLY);
    } else if (stopped && realSpace) {
      await this.postFailedTurn(space, CUT_OFF_REPLY);
    }
    if (realSpace) void this.channel.push("typing", { space_id: space, typing: false });
  }

  /**
   * Post {@link FAILED_TURN_REPLY} or {@link CUT_OFF_REPLY}. Never throws: a rejected push is logged
   * here, so it cannot escape into dispatchBatch's catch and be reported a
   * second time as a turn that never started.
   */
  private async postFailedTurn(space: string, content: string = FAILED_TURN_REPLY): Promise<void> {
    await this.channel
      .push("reply", { space_id: space, content })
      .catch((e: unknown) => this.opts.log(`${space}: could not post the failed-turn notice: ${e instanceof Error ? e.message : String(e)}`));
  }

  /* From the app-server --------------------------------------------------- */

  onNotification(method: string, params: unknown): void {
    if (method === "turn/completed") {
      const n = params as TurnCompletedNotification;
      const waiter = this.turnWaiters.get(n.threadId);
      if (waiter !== undefined) {
        this.turnWaiters.delete(n.threadId);
        waiter(n);
      }
    } else if (method === "mcpServer/startupStatus/updated") {
      const n = params as McpServerStatusUpdatedNotification;
      this.reportsServers = true;
      if (n.status === "starting") return;
      const thread = n.threadId ?? "";
      if (n.status !== "ready") this.opts.log(`thread ${thread || "not named"}: MCP server ${n.name} ${n.status}`);
      this.settled.add(`${thread}|${n.name}`);
      for (const check of [...this.settledWaiters]) check();
    } else if (method === "error") {
      const p = params as { error?: { message?: string }; willRetry?: boolean; threadId?: string; turnId?: string };
      this.opts.log(this.redact(`codex error: ${p.error?.message ?? "unknown"}${p.willRetry ? " (retrying)" : ""}`));
      if (p.willRetry === true && p.threadId !== undefined && p.turnId !== undefined && cutAtOutputLimit(p.error)) this.stopTurn(p.threadId, p.turnId);
    }
  }

  /** End a turn whose answer was cut, before Codex asks for the same again. When that fails, Codex's own tries run out. */
  private stopTurn(threadId: string, turnId: string): void {
    // Only a turn of this bridge, and once: a sub-agent's thread has no waiter.
    if (!this.turnWaiters.has(threadId) || this.cutTurns.has(turnId)) return;
    this.cutTurns.add(turnId);
    this.opts.log(`turn ${turnId}: an answer was cut at the output limit; stopping the turn`);
    this.codex.request("turn/interrupt", { threadId, turnId }).catch((e: unknown) => {
      this.cutTurns.delete(turnId);
      this.opts.log(this.redact(`turn ${turnId}: could not stop it: ${e instanceof Error ? e.message : String(e)}`));
    });
  }

  /**
   * Answer a server → client request according to the approval policy.
   *
   * Nobody is at a Burrow runtime's keyboard, so every request is answered at
   * once — an unanswered request stalls the turn forever — and every answer
   * is logged with what it was about.
   *
   *  - command / file-change approvals: `accept` or `decline`, per policy;
   *  - a permissions request: the requested permissions for this turn, or
   *    none, per policy;
   *  - an MCP elicitation (a form for a human) and a request for user input:
   *    declined / answered empty under BOTH policies — there is no human to
   *    fill them in, and inventing answers would be worse than refusing;
   *  - auth-token refresh and attestation: refused. Codex owns its login; this
   *    bridge never handles a token.
   */
  async answerServerRequest(method: string, params: unknown): Promise<unknown> {
    const accept = this.opts.approvals === "accept";
    const verdict = accept ? "accept" : "decline";
    switch (method) {
      case SERVER_REQUESTS.commandApproval: {
        const p = params as CommandExecutionRequestApprovalParams;
        this.opts.log(`approval: ${verdict} command ${JSON.stringify(p.command ?? "")}${p.reason ? ` (${p.reason})` : ""}`);
        return { decision: verdict };
      }
      case SERVER_REQUESTS.fileChangeApproval: {
        const p = params as FileChangeRequestApprovalParams;
        this.opts.log(`approval: ${verdict} file change ${p.itemId}${p.reason ? ` (${p.reason})` : ""}`);
        return { decision: verdict };
      }
      case SERVER_REQUESTS.permissionsApproval: {
        const p = params as PermissionsRequestApprovalParams;
        this.opts.log(`approval: ${verdict} permissions ${JSON.stringify(p.permissions)}`);
        return { permissions: accept ? p.permissions : {}, scope: "turn" };
      }
      case SERVER_REQUESTS.legacyExecCommand:
      case SERVER_REQUESTS.legacyApplyPatch:
        this.opts.log(`approval: ${verdict} ${method}`);
        return { decision: accept ? "approved" : { denied: { rejection: `declined by the ${CLI_NAME} codex approval policy` } } };
      case SERVER_REQUESTS.elicitation:
        this.opts.log("approval: decline MCP elicitation (no human to answer it)");
        return { action: "decline", content: null, _meta: null };
      case SERVER_REQUESTS.userInput:
        this.opts.log("approval: empty answer to a request for user input (no human to answer it)");
        return { answers: {} };
      default:
        this.opts.log(`refused server request ${method}`);
        throw new RpcError(-32601, `${CLI_NAME} codex does not handle ${method}`);
    }
  }

  /* From the burrow-channel MCP server ------------------------------------ */

  /** Forward one channel tool call to the socket. Returns the text the tool reports. */
  async channelTool(tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    const space = str(args.space_id);
    if (space === undefined || !UUID.test(space)) {
      return { ok: false, text: `space_id must be the space UUID from the inbound <channel> tag, got ${JSON.stringify(args.space_id ?? null)}` };
    }
    const report = (r: { status: string; response: Payload }, what: string) =>
      r.status === "ok" ? { ok: true, text: `${what} sent` } : { ok: false, text: `${what} not sent: ${r.status} ${JSON.stringify(r.response)}` };
    // A reply MCP server from before the rename forwards the `suite_*` name.
    switch (canonicalToolName(tool)) {
      case "burrow_reply":
        return report(await this.channel.push("reply", { space_id: space, content: String(args.content ?? "") }), "reply");
      case "burrow_reply_with_media":
        return report(
          await this.channel.push("reply_with_media", { space_id: space, content: String(args.content ?? ""), attachments: args.attachments ?? [] }),
          "reply with media",
        );
      case "burrow_typing":
        void this.channel.push("typing", { space_id: space, typing: args.typing === true });
        return { ok: true, text: "typing updated" };
      case "burrow_reply_chunk": {
        const chunk = { space_id: space, chunk_id: String(args.chunk_id ?? ""), text: String(args.text ?? ""), done: args.done === true };
        // The chunk is ephemeral and the UI deletes the streaming bubble on
        // done, so the final text is persisted as a reply FIRST.
        if (chunk.done) {
          const r = await this.channel.push("reply", { space_id: space, content: chunk.text });
          void this.channel.push("reply_chunk", chunk);
          return report(r, "final chunk");
        }
        void this.channel.push("reply_chunk", chunk);
        return { ok: true, text: "chunk sent" };
      }
      default:
        return { ok: false, text: `unknown tool ${tool}` };
    }
  }
}
