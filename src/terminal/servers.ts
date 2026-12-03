/**
 * Which tmux server an agent session is on (task 01a23dcd).
 *
 * The remote terminal serves ONLY the default tmux server: every tmux argv the
 * bridge runs (attach, has-session, display-message) names no `-L`/`-S`, and
 * the marker and roster carry only a session name. Supporting another server
 * would mean a new record field threaded through the PTY bridge, the
 * attack-surface component, and burrow itself never starts a session anywhere
 * else. So a session started by hand under `tmux -L <name>` is REPORTED, not
 * supported: `burrow doctor` and `burrow watch` name the server it is on, so
 * "not running" is never the whole story.
 *
 * READ-ONLY. The only tmux verb run here is `has-session`; nothing is created,
 * killed or attached. Socket files are listed, never opened.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { TMUX } from "../tmux.ts";

type Env = Record<string, string | undefined>;
type Run = (argv: string[]) => Promise<{ exitCode: number }>;

/** `${TMUX_TMPDIR:-/tmp}/tmux-<uid>`: where tmux keeps this user's server sockets. */
export function tmuxSocketDir(env: Env, uid: number | string = process.getuid?.() ?? "u"): string {
  const base = env.TMUX_TMPDIR !== undefined && env.TMUX_TMPDIR !== "" ? env.TMUX_TMPDIR : "/tmp";
  return join(base, `tmux-${uid}`);
}

/** Every server socket in `dir` other than `default`, sorted by name. Never throws. */
export function otherTmuxSockets(dir: string): Array<{ name: string; path: string }> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Array<{ name: string; path: string }> = [];
  for (const name of names.sort()) {
    if (name === "default") continue;
    const path = join(dir, name);
    try {
      if (lstatSync(path).isSocket()) out.push({ name, path });
    } catch {
      // Gone between the listing and the stat: not a server.
    }
  }
  return out;
}

/** `tmux [-S sock] has-session -t =<session>`: an exact-name match, read-only. */
export function exactHasSessionArgv(session: string, socketPath?: string): string[] {
  return [TMUX, ...(socketPath === undefined ? [] : ["-S", socketPath]), "has-session", "-t", `=${session}`];
}

export type SessionServer = { where: "default" } | { where: "other"; server: string } | { where: "none" };

/**
 * Where `session` runs: the default server, another named server in this
 * user's socket directory, or nowhere. Every probe goes through `run`.
 */
export async function findSessionServer(session: string, env: Env, run: Run, socketDir: string = tmuxSocketDir(env)): Promise<SessionServer> {
  if ((await safe(run, exactHasSessionArgv(session))) === 0) return { where: "default" };
  const other = await findOtherTmuxServer(session, run, socketDir);
  return other === null ? { where: "none" } : { where: "other", server: other };
}

/** The name of a NON-default server in `socketDir` running `session`, or null. */
export async function findOtherTmuxServer(session: string, run: Run, socketDir: string): Promise<string | null> {
  for (const sock of otherTmuxSockets(socketDir)) {
    if ((await safe(run, exactHasSessionArgv(session, sock.path))) === 0) return sock.name;
  }
  return null;
}

/** The sentence both doctor and the watch use for a session on another server. */
export function otherServerText(server: string): string {
  return `on tmux server '${server}' (tmux -L ${server}): the remote terminal serves only the default server; relaunch it there`;
}

async function safe(run: Run, argv: string[]): Promise<number> {
  try {
    return (await run(argv)).exitCode;
  } catch {
    return 1;
  }
}
