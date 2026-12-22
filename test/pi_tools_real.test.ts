/**
 * Rule 6 of `burrow pi` with the REAL engine (pi 1.7.0, a dev dependency), on
 * both wires: it asks for its Burrow tools at its start with nobody prompting,
 * and one that was started while Burrow was away is replaced once.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeAgentConnection } from "../src/agent_connections.ts";
import type { SocketLike } from "../src/codex/phoenix.ts";
import { API_ENV, BASE_URL_ENV, livePiDeps, MODEL_ENV, runPi, type EngineProcess } from "../src/commands/pi.ts";
import { GOOGLE_API, MODEL_APIS } from "../src/pi/api.ts";
import { toolsStatePath } from "../src/tools_ready.ts";
import { stubToolsMcp } from "./fixtures/stub_tools_mcp.ts";

const PI = resolve(import.meta.dir, "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
const SPACE = "019f0000-0000-7000-8000-00000000000a";
let tmp = "";
beforeAll(() => void (tmp = mkdtempSync(join(tmpdir(), "bpt-"))));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => r(typeof a === "object" && a !== null ? a.port : 0));
    });
  });

async function until(what: string, cond: () => boolean): Promise<void> {
  const end = Date.now() + 40_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

describe("the real engine and its Burrow tools", () => {
  for (const api of MODEL_APIS) {
    for (const away of [false, true]) {
      test(`${api}: started while Burrow is ${away ? "away: one respawn, then tools" : "there: tools, and no respawn"}`, async () => {
        const home = mkdtempSync(join(tmp, "h-"));
        const root = join(home, "agent");
        mkdirSync(root);
        const pi = join(home, "pi");
        writeFileSync(pi, `#!/bin/sh\nexec '${process.execPath}' '${PI}' "$@"\n`);
        chmodSync(pi, 0o755);
        const burrow = stubToolsMcp();
        if (away) burrow.down();
        const asked: string[] = [];
        const model = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => (asked.push(await req.text()), new Response("{}", { status: 400 })) });
        const env = {
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          [BASE_URL_ENV]: `http://127.0.0.1:${model.port}`,
          [MODEL_ENV]: api === GOOGLE_API ? "gemini-4-carbon" : "stub-model",
          [API_ENV]: api,
        };
        writeAgentConnection(env, root, { suiteUrl: burrow.url, runtimeId: "burrow-t", headerNames: [] }, { token: "fake-runtime-token", headers: {} });
        let proc: EngineProcess | null = null;
        let spawns = 0;
        const log: string[] = [];
        let topic = "";
        const socket: SocketLike = {
          readyState: 1,
          onopen: null,
          onclose: null,
          onerror: null,
          onmessage: null,
          send(data) {
            const [joinRef, ref, t, event] = JSON.parse(String(data)) as string[];
            if (event === "phx_join") topic = t!;
            if (event !== "heartbeat") setTimeout(() => socket.onmessage?.({ data: JSON.stringify([joinRef, ref, t, "phx_reply", { status: "ok", response: {} }]) }), 0);
          },
          close() {},
        };
        const live = livePiDeps();
        const args = ["--no-session", "--socket-dir", mkdtempSync(join(tmpdir(), "bpt-s")), "--model-port", String(await freePort()), "--mcp-port", String(await freePort())];
        const running = runPi(args, {
          ...live,
          env,
          cwd: () => root,
          which: () => pi,
          stderr: { write: (t) => void log.push(t) },
          spawn: (s) => (spawns++, (proc = live.spawn(s))),
          socket: () => (setTimeout(() => socket.onopen?.({}), 0), socket),
          toolsGraceMs: 5_000,
        });
        try {
          if (away) {
            await until("the wait", () => log.join("").includes("waiting for Burrow (unreachable)"));
            expect(existsSync(toolsStatePath(env))).toBe(true);
            expect([spawns, topic]).toEqual([1, ""]);
            burrow.up();
          }
          await until("the join", () => topic !== "");
          expect(spawns).toBe(away ? 2 : 1);
          expect(burrow.methods.slice(away ? 1 : 0)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
          expect(existsSync(toolsStatePath(env))).toBe(false);
          // What the model is offered: the tool itself, or, deferred, the way to find it.
          socket.onmessage?.({ data: JSON.stringify([null, null, topic, "attention", { signal: { space_id: SPACE, message_id: "m1" }, message: { content: "hi", author: "someone" } }]) });
          await until("a model request", () => asked.length > 0);
          expect(asked[0]).toContain(api === GOOGLE_API ? "tool_search" : "mcp__burrow__tasks_list");
        } finally {
          (proc as EngineProcess | null)?.kill();
          await running;
          burrow.down();
          void model.stop(true);
        }
      }, 60_000);
    }
  }
});
