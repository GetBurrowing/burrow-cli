/*
 * A fake `claude` for the first-run consent tests (01a22e1d stage 6).
 *
 * It draws Claude Code's two consent screens from the recorded 2.1.288
 * fixtures, in the order a fresh Mac shows them: the Bypass Permissions
 * warning (cursor on "No, exit"), then the development-channels warning, then
 * the input box. It does not move until it gets the right key, as the real one
 * sits at its warning until someone answers. A wrong key, or Enter on
 * "No, exit" / "Exit", ends it.
 *
 * Every key it receives is appended to `.fake-claude-keys.log` in the folder
 * it was launched in, one per line, as `<screen>:<key>`, so a test can assert
 * that NO key was sent. (A file in the folder, not an environment variable: a
 * tmux server keeps the environment of the client that started it.)
 *
 * Plain JS, run by bun through the `claude` shell wrapper beside it.
 */
const fs = require("node:fs");
const path = require("node:path");

const FIX = path.resolve(__dirname, "..", "claude-code-2.1.288-dialogs");
const keysLog = path.join(process.cwd(), ".fake-claude-keys.log");
const flagAt = process.argv.indexOf("--dangerously-load-development-channels");
const channels = flagAt === -1 ? "(none)" : process.argv[flagAt + 1];

const read = (name) =>
  fs
    .readFileSync(path.join(FIX, `${name}.txt`), "utf8")
    .replaceAll("server:suite-channel", channels)
    .trimEnd();
// The 80-column capture has the cursor on "Yes, I accept"; the first frame has it on "No, exit".
const bypassNo = () =>
  read("bypass-permissions.80.cursor-yes").replace("    No, exit\n  ❯ Yes, I accept", "  ❯ No, exit\n    Yes, I accept");
const draw = (text) => process.stdout.write(`\x1b[2J\x1b[H${text.replace(/\n/g, "\r\n")}`);
const note = (s) => fs.appendFileSync(keysLog, `${s}\n`);

let state = "bypass";
let cursor = 0;
const render = () => {
  if (state === "bypass") draw(cursor === 0 ? bypassNo() : read("bypass-permissions.80.cursor-yes"));
  else if (state === "devch") draw(read(cursor === 0 ? "dev-channels.80" : "dev-channels.80.cursor-exit"));
};
const quit = (code, why) => {
  note(`exit:${why}`);
  process.stdout.write(`\r\n${why}\r\n`);
  process.exit(code);
};
const ready = () => {
  state = "ready";
  const rule = "─".repeat(78);
  draw(["", " Claude Code (fake)", "", rule, "❯ ", rule, "  ⏵⏵ bypass permissions on"].join("\n"));
};
const name = (s) => (s === "\x1b[B" ? "Down" : s === "\x1b[A" ? "Up" : s === "\r" ? "Enter" : JSON.stringify(s));

process.stdin.setRawMode(true);
process.stdin.on("data", (buf) => {
  const k = name(buf.toString());
  note(`${state}:${k}`);
  if (state === "bypass") {
    if (k === "Down") {
      cursor = 1;
      return render();
    }
    if (k === "Up") {
      cursor = 0;
      return render();
    }
    if (k === "Enter") {
      if (cursor === 0) return quit(1, "declined bypass");
      state = "devch";
      cursor = 0;
      return render();
    }
    return quit(3, "unexpected key at bypass");
  }
  if (state === "devch") {
    if (k === '"1"') return ready();
    if (k === "Down") {
      cursor = 1;
      return render();
    }
    if (k === "Enter") return cursor === 0 ? ready() : quit(1, "chose Exit");
    return quit(3, "unexpected key at dev-channels");
  }
});
render();
setInterval(() => {}, 1 << 30);
