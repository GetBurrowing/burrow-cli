/**
 * `status --json` reports each Claude session's real channel state, read from
 * the file `burrow channel-run` keeps (task 01a23862 stage 1).
 *
 * The files are written BY HAND here, at the path the contract names
 * (`<state>/burrow/sessions/<session>.channel.json`), not through the module
 * under test, so a wrong path in the code fails this test too.
 *
 * TICKET TEST: a refused or unknown channel never maps to `connected`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { liveInventorySource } from "../src/commands/doctor.ts";
import { renderStatusDocument, statusDocument, type StatusDocument } from "../src/commands/status.ts";
import { emptyConfig, serializeConfig } from "../src/config.ts";
import { rosterPath, serializeRoster, type RosterEntry } from "../src/roster.ts";
import { cleanupCleanEnvs, createCleanEnv, type CleanEnv } from "./clean-env/fixture.ts";

afterEach(() => cleanupCleanEnvs());

const SINCE = "2026-12-02T20:00:00.000Z";

/** A pid that existed and is gone: a child we started and reaped. */
function deadPid(): number {
  const p = Bun.spawnSync(["/bin/sh", "-c", "exit 0"]);
  return p.pid;
}

function machine(): CleanEnv {
  const root = createCleanEnv({ label: "channel-status" });
  // Own tmux socket dir; TMUX is not in the fixture's env at all.
  root.env.TMUX_TMPDIR = resolve(root.root, "tmux");
  mkdirSync(root.env.TMUX_TMPDIR, { recursive: true });
  return root;
}

function sessionsDir(fx: CleanEnv): string {
  return resolve(fx.home, ".local", "state", "burrow", "sessions");
}

function writeChannel(fx: CleanEnv, key: string, state: string, pid: number): void {
  const dir = sessionsDir(fx);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    resolve(dir, `${key}.channel.json`),
    JSON.stringify({ version: 1, state, since: SINCE, attempts_since_join: 0, channel_pid: pid, updated_at: SINCE }),
    { mode: 0o600 },
  );
}

function roster(fx: CleanEnv, entries: Array<{ session: string; kind: RosterEntry["kind"] }>): void {
  const path = rosterPath(fx.home);
  mkdirSync(resolve(path, ".."), { recursive: true });
  const rows: RosterEntry[] = entries.map((e) => {
    const cwd = resolve(fx.root, "agents", e.session);
    mkdirSync(cwd, { recursive: true });
    return { session: e.session, command: ["tmux"], cwd, kind: e.kind, recordedAt: "" };
  });
  writeFileSync(path, serializeRoster(rows));
}

async function doc(fx: CleanEnv, live: (session: string) => boolean): Promise<StatusDocument> {
  return statusDocument({
    source: liveInventorySource(fx.env),
    connection: null,
    legacy: null,
    detect: async (session) => (live(session) ? "live" : "none"),
  });
}

const channelOf = (d: StatusDocument, session: string) => {
  const row = d.agents.find((a) => a.session === session);
  if (row === undefined) throw new Error(`no row for ${session}`);
  return { channel: row.channel, channel_since: (row as { channel_since?: unknown }).channel_since };
};

describe("status --json channel, from each session's channel file", () => {
  test("joined / connecting / open / closed / join_failed / refused map to the contract's words, with channel_since", async () => {
    const fx = machine();
    const alive = process.pid;
    const words: Array<[string, string]> = [
      ["burrow-joined", "joined"],
      ["burrow-connecting", "connecting"],
      ["burrow-open", "open"],
      ["burrow-closed", "closed"],
      ["burrow-joinfail", "join_failed"],
      ["burrow-refused", "refused"],
    ];
    roster(fx, words.map(([session]) => ({ session, kind: "claude" as const })));
    for (const [session, word] of words) writeChannel(fx, session, word, alive);
    const d = await doc(fx, () => true);
    expect(channelOf(d, "burrow-joined")).toEqual({ channel: "connected", channel_since: SINCE });
    expect(channelOf(d, "burrow-connecting")).toEqual({ channel: "connecting", channel_since: SINCE });
    expect(channelOf(d, "burrow-open")).toEqual({ channel: "connecting", channel_since: SINCE });
    expect(channelOf(d, "burrow-closed")).toEqual({ channel: "not_connected", channel_since: SINCE });
    expect(channelOf(d, "burrow-joinfail")).toEqual({ channel: "not_connected", channel_since: SINCE });
    expect(channelOf(d, "burrow-refused")).toEqual({ channel: "refused", channel_since: SINCE });
  });

  test("TICKET TEST: a refused or unknown channel never maps to connected", async () => {
    const fx = machine();
    const alive = process.pid;
    roster(fx, [
      { session: "burrow-refused", kind: "claude" },
      { session: "burrow-nofile", kind: "claude" },
      { session: "burrow-deadpid", kind: "claude" },
      { session: "burrow-notlive", kind: "claude" },
      { session: "burrow-garbage", kind: "claude" },
      { session: "burrow-hermes", kind: "hermes" },
    ]);
    writeChannel(fx, "burrow-refused", "refused", alive);
    writeChannel(fx, "burrow-deadpid", "joined", deadPid());
    writeChannel(fx, "burrow-notlive", "joined", alive);
    writeChannel(fx, "burrow-garbage", "connected", alive);
    // Even a joined file under a Hermes session: Hermes does not run channel-run.
    writeChannel(fx, "burrow-hermes", "joined", alive);
    // Neither the name nor its `suite-` twin is live.
    const d = await doc(fx, (s) => !s.endsWith("-notlive"));
    const got = Object.fromEntries(d.agents.map((a) => [a.session, a.channel]));
    expect(got).toEqual({
      "burrow-refused": "refused",
      "burrow-nofile": "unknown",
      "burrow-deadpid": "unknown",
      "burrow-notlive": "unknown",
      "burrow-garbage": "unknown",
      "burrow-hermes": "unknown",
    });
    for (const a of d.agents) expect(a.channel).not.toBe("connected");
    expect(channelOf(d, "burrow-nofile").channel_since).toBeNull();
  });

  test("a channel started outside a session is found under runtime-<id>", async () => {
    const fx = machine();
    const dir = resolve(fx.root, "agents", "solo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      resolve(dir, "burrow.json"),
      serializeConfig({ ...emptyConfig(), suiteUrl: "https://one.example.invalid", runtimeId: "rt-solo-0001" }),
    );
    roster(fx, [{ session: "burrow-solo", kind: "claude" }]);
    // roster() made agents/burrow-solo; point the entry at `solo` instead.
    writeFileSync(
      rosterPath(fx.home),
      serializeRoster([{ session: "burrow-solo", command: ["tmux"], cwd: dir, kind: "claude", recordedAt: "" }]),
    );
    writeChannel(fx, "runtime-rt-solo-0001", "joined", process.pid);
    const d = await doc(fx, () => true);
    expect(channelOf(d, "burrow-solo").channel).toBe("connected");
  });

  test("channel_since is in the rendered document, right after channel; contract_version stays 1", async () => {
    const fx = machine();
    roster(fx, [{ session: "burrow-joined", kind: "claude" }]);
    writeChannel(fx, "burrow-joined", "joined", process.pid);
    const d = await doc(fx, () => true);
    const text = renderStatusDocument(d);
    const parsed = JSON.parse(text) as { contract_version: number; agents: Array<Record<string, unknown>> };
    expect(parsed.contract_version).toBe(1);
    const keys = Object.keys(parsed.agents[0] ?? {});
    expect(keys.slice(keys.indexOf("channel"), keys.indexOf("channel") + 2)).toEqual(["channel", "channel_since"]);
    expect(parsed.agents[0]?.channel_since).toBe(SINCE);
  });
});
