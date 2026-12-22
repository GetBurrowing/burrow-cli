#!/usr/bin/env bun
/**
 * A scripted stand-in for `pi --mode rpc` (event shapes as measured against
 * pi 1.7.0 in core ADR 0063). Reads its script from `<cwd>/fake-pi.json` and
 * appends what it was started with (argv, env, the generated config files) to
 * `<cwd>/fake-pi-seen.jsonl`, so a test can check what the engine was given.
 *
 * Script (`fake-pi.json`), every field optional:
 *   listModels: { exitCode, stdout, stderr }   for `--list-models`
 *                                               (default: list the models.json ids, exit 0)
 *   turn: "model" | "reply_tool" | "mcp"        what each prompt does (default "model")
 *   stderrOnTurn: string                        written to stderr on every prompt (a leaky engine)
 *
 *   model       POST <models.json baseUrl>/chat/completions, as pi does; the
 *               answer's content is the final text. A non-2xx or a failed
 *               connection ends the turn as pi does on an unreachable endpoint:
 *               three retries, then stopReason "error".
 *   reply_tool  the model calls burrow_reply("FIRST"); pi has no such tool
 *               ("Tool burrow_reply not found"); then the text
 *               "SECOND <think>hidden</think>".
 *   mcp         tools/list, then tools/call burrow_reply and tools/call
 *               tasks_list, through the generated mcp.json URL; the final text
 *               reports what came back.
 *
 * Like pi it also asks for tools/list once at its start, before any prompt,
 * and gives up for good after three tries.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const cwd = process.cwd();
// Re-read per prompt, so a test can change what the next turn does.
const loadScript = () => (existsSync(join(cwd, "fake-pi.json")) ? JSON.parse(readFileSync(join(cwd, "fake-pi.json"), "utf8")) : {});
const script = loadScript();
const agentDirArg = argv[argv.indexOf("--agent-dir") + 1] ?? ".";
const agentDir = resolve(cwd, agentDirArg);
const readMaybe = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const models = readMaybe(join(agentDir, "models.json"));
const mcp = readMaybe(join(agentDir, "mcp.json"));
appendFileSync(join(cwd, "fake-pi-seen.jsonl"), `${JSON.stringify({ argv, env: process.env, models, mcp })}\n`);

const out = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (argv.includes("--list-models")) {
  const lm = script.listModels;
  if (lm) {
    if (lm.stdout) process.stdout.write(lm.stdout);
    if (lm.stderr) process.stderr.write(lm.stderr);
    process.exit(lm.exitCode ?? 0);
  }
  const ids = Object.values(JSON.parse(models || "{}").providers ?? {}).flatMap((p: any) => (p.models ?? []).map((m: any) => m.id));
  process.stdout.write(`provider  model\n${ids.map((id) => `openai_compatible  ${id}`).join("\n")}\n`);
  process.exit(0);
}

const baseUrl = Object.values(JSON.parse(models || "{}").providers ?? {}).map((p: any) => p.baseUrl)[0] as string;
const mcpUrl = (JSON.parse(mcp || "{}").mcpServers?.burrow?.url ?? "") as string;
const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => ({
  type: "message_end",
  message: { role: "assistant", content, provider: "openai_compatible", model: "stub-model", stopReason: "stop", usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10 }, ...extra },
});

async function modelTurn(): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    let res: Response | null = null;
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer engine-has-no-key" },
        body: JSON.stringify({ model: "stub-model", messages: [{ role: "user", content: "hi" }] }),
      });
    } catch {
      res = null;
    }
    if (res !== null && res.ok) {
      const j = (await res.json()) as any;
      const msg = j.choices?.[0]?.message ?? {};
      const content: unknown[] = [];
      if (msg.reasoning_content) content.push({ type: "thinking", thinking: msg.reasoning_content, thinkingSignature: "reasoning_content" });
      content.push({ type: "text", text: String(msg.content ?? "") });
      out(assistant(content));
      out({ type: "agent_end", willRetry: false });
      return;
    }
    out(assistant([], { stopReason: "error", errorMessage: `Connection error.: ${res === null ? "fetch failed" : `HTTP ${res.status}`}`, usage: { input: 0, output: 0 } }));
    out({ type: "agent_end", willRetry: attempt < 3 });
  }
}

async function replyToolTurn(): Promise<void> {
  out(assistant([{ type: "toolCall", id: "call_1", name: "burrow_reply", arguments: { space_id: "x", content: "FIRST" } }], { stopReason: "toolUse" }));
  out({ type: "tool_execution_start", toolCallId: "call_1", toolName: "burrow_reply", args: {} });
  out({ type: "tool_execution_end", toolCallId: "call_1", toolName: "burrow_reply", result: { content: [{ type: "text", text: "Tool burrow_reply not found" }] }, isError: true });
  out({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "Tool burrow_reply not found" }], toolName: "burrow_reply", isError: true } });
  out(assistant([{ type: "text", text: "SECOND <think>hidden</think>" }]));
  out({ type: "agent_end", willRetry: false });
}

async function mcpTurn(): Promise<void> {
  const call = async (body: unknown) => {
    const r = await fetch(mcpUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
    return (await r.json()) as any;
  };
  const list = await call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const reply = await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "burrow_reply", arguments: { content: "FIRST" } } });
  const tasks = await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tasks_list", arguments: {} } });
  const names = (list.result?.tools ?? []).map((t: any) => t.name).join(",");
  out(assistant([{ type: "text", text: `tools=${names} reply=${reply.error ? "refused" : "sent"} tasks=${tasks.result?.content?.[0]?.text ?? "none"}` }]));
  out({ type: "agent_end", willRetry: false });
}

/** pi 1.7.0 at session start: asks for the tools, tries again twice, then never again. */
async function listAtStart(): Promise<void> {
  for (const pause of [0, 250, 1000]) {
    await Bun.sleep(pause);
    try {
      const r = await fetch(mcpUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      if (r.ok) return;
    } catch {
      /* again */
    }
  }
}
void listAtStart();

let buf = "";
process.stdin.on("data", async (chunk) => {
  buf += chunk.toString();
  let nl = buf.indexOf("\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\n");
    const cmd = JSON.parse(line);
    if (cmd.type !== "prompt") continue;
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    const now = loadScript();
    // A leaky engine: whatever the script plants goes to stderr on every turn.
    if (now.stderrOnTurn) process.stderr.write(`${now.stderrOnTurn}\n`);
    const kind = now.turn ?? "model";
    if (kind === "reply_tool") await replyToolTurn();
    else if (kind === "mcp") await mcpTurn();
    else await modelTurn();
    out({ type: "agent_settled", aborted: false });
  }
});
