/**
 * A stand-in for the Claude channel server (burrow-channel-claude-code), for
 * `burrow channel-run` tests.
 *
 *  - stdout: every byte of stdin, unchanged (the MCP stdio stream it would carry);
 *  - stderr: the lines in FAKE_CHANNEL_LINES (a JSON array of strings), each
 *    followed by a newline, FAKE_CHANNEL_GAP_MS apart (default 5). A line
 *    `@sleep:<ms>` pauses instead of printing;
 *  - exits FAKE_CHANNEL_EXIT (default 0) once stdin has closed and every line
 *    is out. With FAKE_CHANNEL_HOLD=1 it stays up after that until signalled.
 *
 * It never prints its environment, so a token in it can only leak through
 * whatever wraps it.
 */
const lines = JSON.parse(process.env.FAKE_CHANNEL_LINES ?? "[]") as string[];
const gap = Number(process.env.FAKE_CHANNEL_GAP_MS ?? "5");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const printing = (async () => {
  for (const line of lines) {
    const pause = /^@sleep:(\d+)$/.exec(line);
    if (pause) {
      await sleep(Number(pause[1]));
      continue;
    }
    await Bun.write(Bun.stderr, `${line}\n`);
    await sleep(gap);
  }
})();

const echoing = (async () => {
  for await (const chunk of Bun.stdin.stream()) {
    await Bun.write(Bun.stdout, chunk);
  }
})();

await Promise.all([printing, echoing]);
if (process.env.FAKE_CHANNEL_HOLD === "1") {
  await new Promise(() => {});
}
process.exit(Number(process.env.FAKE_CHANNEL_EXIT ?? "0"));

export {};
