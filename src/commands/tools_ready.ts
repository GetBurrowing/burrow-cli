/**
 * `burrow tools-ready [--wait]`: does Burrow list this agent folder's tools?
 *
 * For a supervisor, before it starts an engine (`--wait`) and after, to see
 * whether the engine asked for its tools. One JSON line on stdout; what the
 * wait has to say goes to stderr. See src/tools_ready.ts for the rules.
 *
 *   {"state":"ready","tools":212,"listed_at":"..."}   exit 0
 *   {"state":"refused"}                               exit 3
 *   {"state":"unreachable"}                           exit 4, never with --wait
 *
 * `listed_at` is Burrow's own opaque value for when an engine last listed the
 * tools: null when none has, and NOT THERE when this Burrow is too old to say.
 * Without --wait one refusal is reported as `refused`; with it, only three over
 * 30 s are.
 */
import { CLI_NAME } from "../version.ts";
import { agentAccess, liveClock, probeTools, toolsRequest, waitForTools, type Clock, type FetchLike } from "../tools_ready.ts";

export const REFUSED_EXIT = 3;
export const UNREACHABLE_EXIT = 4;

export interface ToolsReadyDeps {
  env: Record<string, string | undefined>;
  cwd: string;
  out(line: string): void;
  err(line: string): void;
  clock?: Clock;
  fetch?: FetchLike;
}

export async function runToolsReady(args: string[], deps: ToolsReadyDeps): Promise<number> {
  const say = (line: string) => deps.err(`${CLI_NAME} tools-ready: ${line}`);
  if (args.some((a) => a !== "--wait")) {
    say(`usage: ${CLI_NAME} tools-ready [--wait]`);
    return 2;
  }
  const access = await agentAccess(deps.env, deps.cwd);
  if (typeof access === "string") {
    say(access === "no_token" ? "no runtime token found for this folder" : "this folder is not connected to Burrow");
    return 1;
  }
  const request = toolsRequest(access);
  const probe = () => probeTools(request, deps.fetch);
  const answer = args.length > 0 ? await waitForTools({ ...(deps.clock ?? liveClock), probe, log: say }) : await probe();
  if (answer.state === "ready") {
    deps.out(JSON.stringify({ state: "ready", tools: answer.tools, ...(answer.listedAt === undefined ? {} : { listed_at: answer.listedAt }) }));
    return 0;
  }
  const refused = answer.state === "refused";
  deps.out(JSON.stringify({ state: refused ? "refused" : "unreachable" }));
  return refused ? REFUSED_EXIT : UNREACHABLE_EXIT;
}

export function liveToolsReadyDeps(env: Record<string, string | undefined> = process.env): ToolsReadyDeps {
  return { env, cwd: process.cwd(), out: (l) => void process.stdout.write(`${l}\n`), err: (l) => void process.stderr.write(`${l}\n`) };
}
