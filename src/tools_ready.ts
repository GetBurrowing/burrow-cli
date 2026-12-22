/**
 * THE ONE READINESS WAIT: does Burrow answer `tools/list` for this agent?
 *
 * An engine reads its MCP tools once, at session start, and never again:
 * Claude Code 2.1.354 stops dialling after 4 tries in 6 s, pi 1.7.0 after 3 in
 * 1.5 s, and Codex 0.162.0 opens a thread without them unless the server is
 * `required`. An engine started while Burrow is away therefore runs without
 * one Burrow tool until somebody restarts it, and looks healthy meanwhile.
 *
 * So whatever starts an engine asks here first, over the engine's own address,
 * token and extra headers: the agent host through `burrow tools-ready`
 * (commands/tools_ready.ts), the pi bridge before its one respawn
 * (commands/pi.ts), the Codex bridge before each thread (codex/bridge.ts).
 *
 *  - NOT a health page. A server can be healthy and still refuse this token,
 *    or be up while `/mcp` is not.
 *  - NO ANSWER WAITS, with no upper limit: an engine without tools is worse
 *    than one that starts later. Only a refused token ends the wait, and only
 *    after {@link REFUSALS} in a row over {@link REFUSED_AFTER_MS}, because
 *    Burrow stores a new token moments before the unit holding it restarts.
 *  - Lines and errors carry a verdict word and a duration. Never the token, a
 *    header, a body or a URL.
 */
import { readFileSync, rmSync } from "node:fs";
import { agentConfig, readAgentConnection } from "./agent_connections.ts";
import { sessionsDir, writeJson0600 } from "./channel_state.ts";
import { loadCredentials, type DeepseekDeps } from "./commands/deepseek.ts";
import { classifyProbe, TOOLS_LIST_BODY, type ProbeRequest, type ProbeVerdict } from "./commands/doctor.ts";
import { toolsHttpUrl } from "./commands/init.ts";
import type { SuiteConfig } from "./config.ts";
import { hasConnection } from "./connection.ts";
import { createStore, TOKEN_KEY } from "./secrets.ts";

type Env = Record<string, string | undefined>;

/** Where Burrow says when an ENGINE last listed this runtime's tools; opaque. */
export const LISTED_AT_META = "burrow/toolsListedAt";
export const PROBE_TIMEOUT_MS = 10_000;
export const REFUSALS = 3;
export const REFUSED_AFTER_MS = 30_000;
export const FIRST_LINE_MS = 2 * 60_000;
export const NEXT_LINE_MS = 10 * 60_000;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 5_000;

export interface ReadyAnswer {
  state: "ready";
  tools: number;
  /**
   * Absent: this Burrow does not say (it is older). Null: no engine has listed
   * its tools yet. The two mean different things to the caller.
   */
  listedAt?: string | null;
}

export type ToolsAnswer = ReadyAnswer | { state: "refused" } | { state: "away"; why: ProbeVerdict };

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** One agent folder's connection, resolved the way the engines get it. */
export interface AgentAccess {
  config: SuiteConfig;
  token: string;
  headers: Record<string, string>;
}

/**
 * THIS AGENT FOLDER's saved connection and credentials, never an inherited
 * URL. A string says which part is missing.
 */
export async function agentAccess(env: Env, root: string): Promise<AgentAccess | "no_connection" | "no_token"> {
  const found = readAgentConnection(env, root).connection;
  const config: SuiteConfig | null = found === null ? null : agentConfig(env, found.record);
  if (!hasConnection(config)) return "no_connection";
  const store = createStore();
  for (const [k, v] of Object.entries(await loadCredentials(config, {} as DeepseekDeps, found?.record.dir ?? root, env))) store.set(k, v);
  const token = store.get(TOKEN_KEY);
  if (token === undefined) return "no_token";
  const headers: Record<string, string> = {};
  for (const name of config.headerNames) {
    const v = store.get(name);
    if (v !== undefined) headers[name] = v;
  }
  return { config, token, headers };
}

/** The probe request for an agent: its own tools endpoint, token and extra headers. */
export function toolsRequest(access: AgentAccess): ProbeRequest {
  return {
    url: toolsHttpUrl(access.config.suiteUrl),
    headers: {
      ...access.headers,
      Authorization: `Bearer ${access.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
  };
}

interface ListResult {
  tools: unknown[];
  _meta?: Record<string, unknown>;
}

function listResult(text: string): ListResult | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
      const result = (msg as { result?: ListResult } | null)?.result;
      if (Array.isArray(result?.tools)) return result;
    }
  } catch {
    /* not JSON */
  }
  return null;
}

/** The result of a `tools/list` answer, JSON or SSE; null for anything that is not a tool list. */
export function toolsListResult(body: string, contentType: string): ListResult | null {
  if (!contentType.toLowerCase().includes("text/event-stream")) return listResult(body);
  for (const line of body.split("\n")) {
    const result = line.startsWith("data:") ? listResult(line.slice(5)) : null;
    if (result !== null) return result;
  }
  return null;
}

/** Ask once. In-process fetch, so the token is on no command line. Never throws. */
export async function probeTools(request: ProbeRequest, doFetch: FetchLike = (u, i) => fetch(u, i), timeoutMs = PROBE_TIMEOUT_MS): Promise<ToolsAnswer> {
  let status: number;
  let body: string;
  let contentType: string;
  try {
    // A redirect is not followed: the extra headers would go to wherever it points.
    const res = await doFetch(request.url, { method: "POST", headers: request.headers, body: TOOLS_LIST_BODY, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    status = res.status;
    contentType = res.headers.get("content-type") ?? "";
    body = await res.text();
  } catch {
    return { state: "away", why: "unreachable" };
  }
  // Before classifyProbe, which calls an empty list unreadable: here it is an answer.
  const result = status >= 200 && status < 300 ? toolsListResult(body, contentType) : null;
  if (result !== null) {
    const at = result._meta?.[LISTED_AT_META];
    return { state: "ready", tools: result.tools.length, ...(at === null || typeof at === "string" ? { listedAt: at } : {}) };
  }
  const why = classifyProbe({ status, body, contentType });
  return why === "rejected" ? { state: "refused" } : { state: "away", why };
}

export interface Clock {
  /** Milliseconds; only differences are used. */
  now(): number;
  sleep(ms: number): Promise<void>;
  /** In [0, 1), as Math.random. */
  random(): number;
}

export const liveClock: Clock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  random: Math.random,
};

/** The pause after try `n` (from 0): 1 s growing to 5 s, times 0.5 to 1.5 so that many agents do not try in step. */
export function retryDelay(n: number, random: number): number {
  return Math.min(RETRY_FIRST_MS * 1.5 ** n, RETRY_MAX_MS) * (0.5 + random);
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export interface WaitDeps extends Clock {
  probe(): Promise<ToolsAnswer>;
  log(line: string): void;
}

/** Ask until Burrow lists the tools or refuses the token. `maxMs` is for a caller somebody is waiting on. */
export async function waitForTools(d: WaitDeps, maxMs = Number.POSITIVE_INFINITY): Promise<ReadyAnswer | { state: "refused" } | { state: "timeout" }> {
  const began = d.now();
  let line = FIRST_LINE_MS;
  let refusals = 0;
  let refusedAt = 0;
  for (let n = 0; ; n++) {
    const answer = await d.probe();
    const now = d.now();
    const waited = now - began;
    if (answer.state === "ready") {
      if (n > 0) d.log(`Burrow answered after ${duration(waited)}`);
      return answer;
    }
    if (answer.state === "refused") {
      if (refusals++ === 0) refusedAt = now;
      if (refusals >= REFUSALS && now - refusedAt >= REFUSED_AFTER_MS) {
        d.log(`Burrow refused the token ${refusals} times over ${duration(now - refusedAt)}`);
        return answer;
      }
    } else refusals = 0;
    const word = answer.state === "refused" ? "rejected" : answer.why;
    if (n === 0) d.log(`waiting for Burrow (${word})`);
    else if (waited >= line) {
      d.log(`still waiting for Burrow after ${duration(waited)} (${word})`);
      while (line <= waited) line += NEXT_LINE_MS;
    }
    if (waited >= maxMs) return { state: "timeout" };
    await d.sleep(Math.min(retryDelay(n, d.random()), maxMs - waited));
  }
}

/* ------------------------------------------------------------------------- */
/* The state file                                                             */
/* ------------------------------------------------------------------------- */

/**
 * What a supervisor shows about an agent's tools. `waiting`: its start waits
 * for Burrow. `refused`: Burrow refused its token. `missing`: it runs, and
 * answers, without its tools. No file: nothing to say.
 */
export type ToolsState = "waiting" | "refused" | "missing";

/**
 * `<state>/burrow/sessions/suite-agent.burrow-tools.json`, beside the agent host's other files for the session.
 * NOT `<session>.tools.json`: that is the host manager's own snapshot (src/host/live.ts `baselinePath`), written by `burrow watch`.
 */
export function toolsStatePath(env: Env): string {
  return `${sessionsDir(env)}/suite-agent.burrow-tools.json`;
}

/** Record a state, 0600 and atomically. `since` is kept while the state stays the same. */
export function writeToolsState(env: Env, state: ToolsState, now: Date = new Date()): void {
  const path = toolsStatePath(env);
  let since = now.toISOString();
  try {
    const was = JSON.parse(readFileSync(path, "utf8")) as { state?: unknown; since?: unknown } | null;
    if (was?.state === state && typeof was.since === "string") since = was.since;
  } catch {
    /* none yet */
  }
  writeJson0600(path, { state, since });
}

/** All is well: no file. */
export function clearToolsState(env: Env): void {
  rmSync(toolsStatePath(env), { force: true });
}
