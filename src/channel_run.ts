/**
 * `burrow channel-run -- <argv...>`: run the Claude channel server and record
 * whether its Burrow channel is connected.
 *
 * Claude Code starts the channel server as a stdio MCP server; from 0.26.0 the
 * entry `burrow init`/`burrow claude` write runs it through this verb
 * (init.ts channelAddArgs). The wrapper is transparent:
 *
 *  - stdin and stdout are INHERITED, so the MCP stream between Claude Code and
 *    the server never passes through this process;
 *  - stderr is piped, and every byte is re-emitted to this process's stderr,
 *    unchanged and in order, as it arrives;
 *  - termination signals are forwarded and the exit status is the child's
 *    (child_signals.ts).
 *
 * Each stderr line is classified (channel_state.ts classifyChannelLine) and
 * folded into `<state>/burrow/sessions/<session>.channel.json`. The session is
 * `BURROW_SESSION`, which `burrow claude` sets on the tmux session it creates;
 * without it the file is keyed `runtime-<runtime id>`.
 *
 * REFUSED. Burrow refuses a bad token at socket connect, which the channel
 * logs as an error/close with no `socket open`: from here that looks exactly
 * like an outage. So after PROBE_AFTER_FAILURES consecutive failed attempts
 * this runs the credential probe `burrow init` uses (doctor.ts classifyProbe)
 * once, at most once per PROBE_INTERVAL_MS per runtime, and records `refused`
 * only on a `rejected` verdict. Only the verdict word is kept.
 *
 * THIS PROCESS PRINTS NOTHING OF ITS OWN on stdout (that is the MCP stream)
 * and never the token anywhere: the token is read from the child's env only
 * to put it in the probe's Authorization header, in-process.
 */
import { classifyProbe, TOOLS_LIST_BODY, type ProbeRequest, type ProbeResult } from "./commands/doctor.ts";
import { toolsHttpUrl } from "./commands/init.ts";
import { runForwardingSignals, type ForwardOptions } from "./child_signals.ts";
import {
  applyVerdict,
  channelKey,
  channelRecordPath,
  classifyChannelLine,
  foldChannelEvent,
  newTracker,
  PROBE_INTERVAL_MS,
  probeStampPath,
  SESSION_ENV,
  wantsProbe,
  writeJson0600,
  type ChannelTracker,
} from "./channel_state.ts";
import { entryValue } from "./env_names.ts";
import { readFileSync } from "node:fs";
import { CLI_NAME } from "./version.ts";

/** The same bound `burrow init` and `burrow doctor` put on the credential probe. */
export const CHANNEL_PROBE_TIMEOUT_MS = 5_000;

export interface ChannelRunDeps {
  env: Record<string, string | undefined>;
  cwd: string;
  now(): Date;
  /** One credential probe request. Throws on no answer (that is `unreachable`). */
  probe(request: ProbeRequest): Promise<ProbeResult>;
  /** Re-emit a chunk of the child's stderr, unchanged. */
  stderr(chunk: Uint8Array): void;
  /** A line of this verb's own, to stderr. Never a token. */
  err(line: string): void;
  run(argv: string[], options: ForwardOptions): Promise<number>;
  write(path: string, doc: unknown): void;
  read(path: string): string | null;
}

/** `channel-run` arguments → the child argv, or null when there is none. */
export function channelRunArgv(args: string[]): string[] | null {
  if (args[0] !== "--") return null;
  const argv = args.slice(1);
  return argv.length === 0 ? null : argv;
}

/** Whether the last probe for this runtime is older than the interval. Pure over the stamp's text. */
export function probeDue(stampText: string | null, now: Date): boolean {
  if (stampText === null) return true;
  try {
    const at = Date.parse((JSON.parse(stampText) as { at?: unknown }).at as string);
    if (!Number.isFinite(at)) return true;
    return now.getTime() - at >= PROBE_INTERVAL_MS || at > now.getTime();
  } catch {
    return true;
  }
}

/**
 * The credential probe's verdict for the channel's own env: the tools endpoint
 * of the install its BURROW_URL names, with its BURROW_TOKEN as the bearer.
 * The word only.
 */
export async function channelProbeVerdict(env: Record<string, string | undefined>, probe: ChannelRunDeps["probe"]): Promise<string> {
  const url = entryValue(env, "URL");
  const token = entryValue(env, "TOKEN");
  if (url === undefined || token === undefined) return "unreadable";
  let toolsUrl: string;
  try {
    toolsUrl = toolsHttpUrl(url);
  } catch {
    return "unreadable";
  }
  let result: ProbeResult | null;
  try {
    result = await probe({
      url: toolsUrl,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
    });
  } catch {
    result = null;
  }
  return result === null ? "unreachable" : classifyProbe(result);
}

/** Run the verb. Resolves with the child's exit status. */
export async function runChannelRun(args: string[], deps: ChannelRunDeps): Promise<number> {
  const argv = channelRunArgv(args);
  if (argv === null) {
    deps.err(`${CLI_NAME} channel-run: usage: ${CLI_NAME} channel-run -- <command> [args...]`);
    return 2;
  }
  const env = deps.env;
  const runtimeId = entryValue(env, "RUNTIME_ID");
  const key = channelKey(env[SESSION_ENV], runtimeId);
  const probeKey = runtimeId !== undefined ? channelKey(undefined, runtimeId) : key;
  const path = key === null ? null : channelRecordPath(env, key);

  let tracker: ChannelTracker | null = null;
  let inflight: Promise<void> | null = null;
  const save = (): void => {
    if (path === null || tracker === null) return;
    try {
      deps.write(path, tracker.record);
    } catch {
      // A state file that cannot be written must never take the channel down.
    }
  };

  const maybeProbe = (): void => {
    if (tracker === null || inflight !== null || probeKey === null || !wantsProbe(tracker)) return;
    const stamp = probeStampPath(env, probeKey);
    const now = deps.now();
    if (!probeDue(deps.read(stamp), now)) return;
    try {
      deps.write(stamp, { version: 1, at: now.toISOString() });
    } catch {
      return; // no stamp, no probe: the rate limit is what makes the probe safe to run
    }
    const asked = tracker.generation;
    inflight = channelProbeVerdict(env, deps.probe).then((verdict) => {
      if (tracker !== null) {
        tracker = applyVerdict(tracker, verdict, asked, deps.now());
        save();
      }
      inflight = null;
    });
  };

  const onLine = (line: string): void => {
    const ev = classifyChannelLine(line);
    if (ev === null || tracker === null) return;
    tracker = foldChannelEvent(tracker, ev, deps.now());
    save();
    maybeProbe();
  };

  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;

  const code = await deps.run(argv, {
    cwd: deps.cwd,
    env: childEnv,
    onSpawn: (pid) => {
      tracker = newTracker(pid, deps.now());
      save();
    },
    onStderr: async (stream) => {
      const decoder = new TextDecoder();
      let pending = "";
      const reader = stream.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value === undefined || value.length === 0) continue;
        deps.stderr(value);
        pending += decoder.decode(value, { stream: true });
        let nl = pending.indexOf("\n");
        while (nl !== -1) {
          onLine(pending.slice(0, nl));
          pending = pending.slice(nl + 1);
          nl = pending.indexOf("\n");
        }
      }
      pending += decoder.decode();
      if (pending !== "") onLine(pending);
    },
  });
  if (inflight !== null) await inflight;
  return code;
}

/** The live dependencies. */
export function liveChannelRunDeps(env: Record<string, string | undefined> = process.env): ChannelRunDeps {
  return {
    env,
    cwd: process.cwd(),
    now: () => new Date(),
    // In-process fetch: a spawned curl would put the bearer on a command line.
    probe: async ({ url, headers }) => {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: TOOLS_LIST_BODY,
        signal: AbortSignal.timeout(CHANNEL_PROBE_TIMEOUT_MS),
      });
      return { status: response.status, body: await response.text(), contentType: response.headers.get("content-type") ?? "" };
    },
    stderr: (chunk) => {
      process.stderr.write(chunk);
    },
    err: (line) => {
      process.stderr.write(`${line}\n`);
    },
    run: (argv, options) => runForwardingSignals(argv, options),
    write: writeJson0600,
    read: (p) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return null;
      }
    },
  };
}
