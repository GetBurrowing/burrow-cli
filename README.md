```
  _
 | |__  _   _ _ __ _ __ _____      __
 | '_ \| | | | '__| '__/ _ \ \ /\ / /
 | |_) | |_| | |  | | | (_) \ V  V /
 |_.__/ \__,_|_|  |_|  \___/ \_/\_/
```

# burrow CLI

`burrow` connects a machine to a Burrow
install, sets up whichever agent harness you run there (Claude Code, DeepSeek,
Hermes, OpenClaw), and keeps agents alive when the terminal that started them
goes away.

## The model: an install connection, then harness wiring

* **An install** is the server: a URL, a runtime id and a token.
  **`burrow init`** connects ONE AGENT FOLDER to one — the folder you run it in,
  or `--dir PATH`. It saves those three values for that folder only, checks
  `bun` and `tmux`, and installs the watchdog. A machine running several agents
  runs `burrow init` once in each agent folder; each can be a different runtime
  on a different install. It never runs `claude`
  or any other harness, so it cannot fail because one is missing.
* **Harness wiring** is what one harness needs on top. Each harness verb does
  its own, from the saved connection, without asking for credentials again,
  and only the parts that are missing. For **`burrow claude`** that is the
  channel plugin checkout, `CLAUDE.md`, and both MCP entries for this folder.

Both orders work:

```sh
burrow init && burrow claude      # connect the machine first, then start an agent
burrow claude                    # or start straight away: it asks the init questions itself
```

Installing Claude Code before or after `burrow init` makes no difference.
`burrow doctor` reports the two halves separately, so you can see which one is
missing.

macOS and Linux. **Windows is not supported** — the installer refuses it by
name rather than failing obscurely.

## Before you start

<a id="before-you-start"></a>

`burrow` never runs a package manager and never uses `sudo`, so these are
**checked and named**, never installed for you. Install any that are missing
with your own package manager first:

* `git` — clones the Burrow channel plugin the first time `burrow claude` runs.
* `curl` — fetches this installer, and the bun installer if you take that route.
* `ca-certificates` — without trusted roots every one of those fetches fails at
  TLS rather than at a prompt.
* `tar` — unpacks what the installer downloads.
* `unzip` — what **bun's official installer**
  (`curl -fsSL https://bun.sh/install | bash`) needs: it downloads a zip release
  and unpacks it. `burrow` **checks for `unzip` and will not install it** — that
  would mean a package manager, which means root, and this tool has no `sudo`
  path at all. Without it you get a named refusal (`unzip is needed to install
  bun, and is not on PATH`) before anything is downloaded, not a half-written
  bun. If your distro packages `bun` directly, `burrow init` takes that route
  instead and needs no `unzip`.

### Claude Code is installed on demand, not up front

<a id="claude-on-demand"></a>

**Claude Code is not a prerequisite.** Nothing above installs it and `burrow
init` neither asks about it nor needs it. The first time you launch an agent with `burrow
claude`, if `claude` is not on `PATH`, `burrow` says so, **offers to install it**
with the official installer (`curl -fsSL https://claude.ai/install.sh | bash`,
which lands a launcher in `~/.local/bin` and needs no `sudo`), and — once it is
in place — carries straight on into the run you asked for.

**Declining installs nothing and exits non-zero.** So do an unknown platform, a
missing `curl` or `bash`, a failing installer, and an installer that claims
success without leaving a binary: each prints what is missing and stops. There
is no half-installed state to clean up.

**Logging in is still your step.** `burrow` installs a binary and never touches
your Anthropic credentials — running `claude` opens the browser login, and the
offer says so before you answer it.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/GetBurrowing/burrow-cli/main/install.sh | sh
```

The installer never uses `sudo`. It installs to `$XDG_BIN_HOME`, or
`~/.local/bin` when that is unset, tells you if that directory is not on your
`PATH`, and prints the exact `export PATH=` line to add. It installs one
launcher, `burrow` (the `suite` alias was removed in 0.10.0; see
[Compatibility](#compatibility)). If `burrow` is already installed it names the
version it would replace and asks first. Its last line is the next command,
`burrow init`.

The command above names the GitHub org the CLI is published under today. URLs
under the old org keep working through GitHub's rename redirects after an org
rename. To install from, or `burrow update` against, another org explicitly, set
`BURROW_GITHUB_OWNER` (or the older `SUITE_GITHUB_OWNER`) in the environment (process env only; no config file sets
it). It changes the org of every repo the CLI fetches or clones: its own
installer and tarball, the Claude Code plugin, and the OpenClaw and Hermes
channels. `burrow update` prints the `owner/repo` it resolved.

```sh
curl -fsSL https://raw.githubusercontent.com/<owner>/burrow-cli/main/install.sh | BURROW_GITHUB_OWNER=<owner> sh
```

## Connect an agent folder

```sh
cd ~/agents/brosnan && burrow init          # this folder
burrow init --dir ~/agents/moore            # or name the folder explicitly
burrow init --dir ~/agents/moore --from-mcp-json   # adopt that folder's own .mcp.json
```

`init` detects `bun` and `tmux` (offering to install either, never unasked),
asks for the Burrow URL, runtime id and token, saves them **for this folder**,
and installs the watchdog. That is all it does. It prints
`agent <dir> connected as <runtime> (<url>)`. Re-run it to fix a URL or rotate a
token. The next `burrow claude` in that folder rewrites any MCP entry that no
longer matches.

**The connection is per agent folder.** `burrow init` in folder B cannot change
folder A's connection: each folder's record is its own file pair (see
[Credentials and config](#credentials-and-config)). `burrow init` in `$HOME`
warns that agents in other folders will not use that record.

**`--from-mcp-json`** reads the folder's own `.mcp.json` — the `burrow-channel`
entry's `BURROW_RUNTIME_ID` and `BURROW_TOKEN` (or their `SUITE_*` names), the `burrow` entry's URL
(a `.mcp.json` still under the legacy pre-0.11.0 ids `suite-channel` / `startup-suite` is read the same)
(the Burrow URL is that minus `/mcp`) and headers — and saves that as the
folder's connection, so no token passes through an argv, a shell or a terminal.
It refuses, naming fields and never values, and writes nothing, when either
entry or field is missing, when the two entries name different hosts, or when
the channel token and the tools bearer differ. A `${VAR}` token is recorded as
the variable name, not resolved.

**`init --from-mcp-json` alone does not rewrite a folder's existing Claude
entries.** `burrow init` never runs `claude`. A folder whose local entries name
another runtime keeps them until the next `burrow claude` in that folder, or the
next `burrow restore` that STARTS that folder's agent; either compares the
entries with the folder's record and rewrites the ones that differ. `burrow
restore` skips an agent whose session is already live, and does not rewire it.

**Upgrading from 0.7.0 or earlier.** Those versions kept one connection per
machine in `config.json` / `credentials.json`. That connection is now *legacy*:
it is still read and reported (`burrow status` prints it as `legacy`), but it is
assigned to no folder and never used to wire one, and nothing deletes it. Run
`burrow init` (or `burrow init --from-mcp-json`) once in each agent folder. Until
you do, `burrow claude` in a folder that has Claude entries and no record leaves
the entries exactly as they are, registers nothing and says so; in a folder with
neither, it asks the init questions when it has a terminal. Existing roster entries are repaired
at the next `burrow restore` that starts them, or the next `burrow claude` in
their folder, once the folder has a record.

## Claude Code's wiring (done by `burrow claude`)

Before each launch, `burrow claude` checks this folder's wiring and does only
what is missing or stale:

* **the channel plugin** — cloned once and `bun install`ed. An existing
  checkout is used as it is, not pulled, so a launch never depends on the
  network;
* **both MCP entries** — `burrow-channel` and `burrow`, registered at
  local scope from the saved connection. An entry that already matches is left
  alone. Written entries are health-checked, because written is not connected;
* **`CLAUDE.md`** — described below.

A fully wired folder runs no `git`, no `bun` and no `claude mcp` at all. With no
saved connection, `burrow claude` asks the same questions `burrow init` does,
saves the answers, then wires and launches. Without a terminal to ask in, it
says so and starts Claude without Burrow wiring.

### It also seeds a `CLAUDE.md`

The wiring writes a starting `CLAUDE.md` into the working directory: a short brief
on how an agent is expected to behave on this platform. It covers the
conventions a new agent gets wrong by default — **a task assignment is already
the authorization** so there is nothing to wait for, a terminal-only answer is
an answer nobody received so substantive replies go through `burrow_reply`, spawn
a subagent before you ack, never self-approve a human gate, and prefer org
memory over local notes.

**An existing `CLAUDE.md` is never overwritten.** The file is yours the moment
it exists, and the wiring runs on every launch — losing the operating knowledge
an agent has accumulated there would be the worst thing it could do. An existing
file is never written to.

### ...and if that file is a project's, not an agent's

Two different documents share the filename: an agent's brief, and a *project's*
codebase guide. Most mature repos ship the second one, and the wiring cannot tell
them apart — so a skip used to mean the agent got **none** of the conventions,
silently.

When your `CLAUDE.md` exists and states none of them, the wiring leaves it alone
and writes `BURROW_CONVENTIONS.md` beside it — a file the CLI **owns and keeps
current**, so keep your own notes in `CLAUDE.md`. It then prints what is
missing and the single line that loads it:

```
@BURROW_CONVENTIONS.md
```

A folder set up before 0.8.0 already has `SUITE_CONVENTIONS.md`, and its
`CLAUDE.md` may load it by that name. That file keeps its name and is still the
one refreshed; it is never renamed or moved. `BURROW_CONVENTIONS.md` is written
only in a folder that has neither file and whose `CLAUDE.md` names neither.

A `CLAUDE.md` that already states the conventions, or that already loads that
file, gets no second copy and no nagging.

The template is static and carries no identifiers — no tokens, no runtime ids,
no hostnames — because it lands in a directory that may well be a git repo.

## Run an agent

```sh
burrow claude
```

That is the whole daily loop. Claude Code runs inside a `tmux` session named
for this directory, so **closing the terminal does not kill the agent**; run it
again from the same place and you are back in the same session.

## Commands

| Command | What it does |
| --- | --- |
| `burrow init [--dir PATH] [--from-mcp-json]` | Connects ONE agent folder (here, or `--dir`) to a Burrow install: detects `bun` and `tmux`, saves the URL, runtime id and token for that folder, installs the watchdog. Harness-neutral. `--from-mcp-json` adopts the folder's own `.mcp.json` |
| `burrow claude [...]` | Sets up this folder's Claude wiring if anything is missing (plugin, MCP entries, `CLAUDE.md`), then runs Claude Code in the persistent session for this directory; re-attaches when one is already live. Every argument passes through verbatim |
| `burrow claude new [...]` | **The force-new verb.** Creates a second session even when one exists, under the next free name (`…-2`) |
| `burrow claude -p '…'` | One-shot, non-interactive: **bypasses tmux entirely** and execs Claude directly |
| `burrow claude --session NAME` | Per-invocation override of the derived session name. The one option the wrapper owns; not persisted |
| `burrow claude -- …` | `--` terminates wrapper options; everything after it is Claude's, including the literal word `new` |
| `burrow deepseek [...]` | Runs a DeepSeek Harness agent federated into Burrow. Installs the harness on demand; every argument after ours passes through to `dsh` |
| `burrow deepseek --root DIR` | The agent's root folder — its cwd, its `DSH_HOME`, and where a per-agent identity may live |
| `burrow hermes --root DIR [...]` | Stamps a Hermes agent root and runs its gateway in tmux. See [`burrow hermes`](#burrow-hermes) |
| `burrow openclaw --root DIR [...]` | Stamps an OpenClaw agent root and runs its gateway in tmux. See [`burrow openclaw`](#burrow-openclaw) |
| `burrow codex [--root DIR]` | Runs a Codex agent through `codex app-server`, federated into Burrow, in tmux. Logs Codex in with its own device-code flow if needed. See [`burrow codex`](#burrow-codex) |
| `burrow pi --no-session --base-url URL --model ID` | Runs the managed `openai_compatible` agent (the pi coding agent over RPC) against an OpenAI-compatible endpoint. Run by the agent host, not by hand. See [`burrow pi`](#burrow-pi) |
| `burrow hermes\|openclaw --stamp-only` | Stamps only, and prints one JSON document. See [the stamp contract](#stamp-contract---stamp-only) |
| `burrow update` | Re-runs the installer to replace this install with the latest published CLI |
| `burrow doctor` | Diagnoses a broken setup in two halves, **install connection** (`→ burrow init`) and **claude harness** (mostly `→ burrow claude`), with one runnable remedy per failure. A stale session is never reported green. The `agents` check reports any cross-wired agent folder on the machine |
| `burrow remote-terminal default [on\|off]` | This machine's remote-terminal default. No argument: show it and its file. See [The remote terminal](#the-remote-terminal) |
| `burrow status` | Shows every agent folder with its runtime and install (and a legacy machine connection, if any), the state and age of each session, and each stamped agent's kind, root, state and last verdict |
| `burrow status --json [--dir PATH]` | One JSON document on stdout for every agent on the machine. See [the status contract](#status-contract-status---json) |
| `burrow pane-status --session NAME [--answer]` | One JSON document on stdout, also written to `<state>/burrow/sessions/NAME.status.json` (0600): `state` is `ready`, `dialog`, `needs_login` (with `login.step` and, on the sign-in screen, the `login.url` Claude Code printed), `unknown_dialog`, `starting`, `stuck` or `gone`. `--answer` first answers one known launch dialog or the first-run theme picker. **Login screens are reported, never answered**: logging in is Anthropic's flow, done by the person. For supervisors with no terminal, such as Burrow's agent host |
| `burrow tools-ready [--wait]` | For supervisors: does Burrow list the tools of the agent folder it is run in? One JSON line on stdout. `{"state":"ready","tools":N}` exits 0, `{"state":"refused"}` (the token) 3, `{"state":"unreachable"}` 4; no connection is 1, usage 2. `listed_at` in a `ready` line is Burrow's own value for when an engine last listed the tools: `null` when none has, **absent** when this Burrow is too old to say. `--wait` asks until Burrow answers, with no limit, and ends otherwise only when the token was refused three times over 30 s; it says on stderr that it waits, after 2 minutes, and then every 10. SIGTERM ends it at once |
| `burrow --version`, `burrow --help` | Version, and the verb list |

### What `burrow doctor` checks that nothing else does

Most of a broken setup announces itself. Two states do not, and both are why
this command exists.

**Registered, reachable and authenticated are three different claims.** An MCP
entry can be registered, its endpoint can answer, and its credential can still
be refused — and from the Claude side that last one is *invisible*: the server
loads, `claude mcp list` shows it, and it simply exposes no tools. It presents
as silence, not as an error. So `tools api` makes a real authenticated
`tools/list` call and asserts a non-empty tool list. It also keeps apart the two
ways that call can fail, because they need opposite fixes: a JSON-RPC refusal
from Burrow itself is the *credential*, while an HTML login page from something
in front of Burrow means the request never reached the application at all and the
credential was never evaluated.

**Both entries should carry one credential.** `burrow-channel` keeps it in
`BURROW_TOKEN`, `burrow` in an `Authorization: Bearer` header. When both
point at the same Burrow host and the two values differ, at least one is wrong —
and the wrong one produces a server that registers and exposes nothing. The
`token match` check compares them by non-reversible fingerprint, so neither
value is ever read out, and it names only the two entries. When the entries
point at *different* hosts — say `burrow.example.invalid` and
`burrow.localhost.invalid`, two deployments on one box — two credentials is the
correct configuration, so the check reports `⋯ skipped` rather than inventing a
verdict.

**Each agent folder should be wired as itself.** The `agents` check looks at
every folder that has a saved record, Burrow entries in `~/.claude.json`, or a
roster entry. For each one it compares the runtime id and Burrow host named by
the folder's record, its local Claude entry and its own `.mcp.json`. Any
disagreement fails as `cross-wired`, naming the folder and each source's runtime
id (`recorded rt-a, entry rt-b, .mcp.json rt-a`). Runtime ids are not secrets,
and no token is read. The remedy is `cd <dir> && burrow init`, or
`burrow init --from-mcp-json` when the folder has a `.mcp.json`. A user-scope
`burrow-channel` or `burrow` entry (top-level `mcpServers` in
`~/.claude.json`) also fails, because it applies to every folder that has no
local entry of its own. The check reads `~/.claude.json` directly and never runs
`claude mcp get` or `claude mcp list`: those health-check the channel by
starting a second copy of it. It writes nothing.

**Whether each folder's remote terminal is on, and why.** The `remote terminal`
check prints the machine default and its file once, then one line per agent
folder: `<dir>  on|off  why: <reasons>  session: <name> <where>`. It never
fails the run. See [The remote terminal](#the-remote-terminal).

One state is deliberately neither: `⏸ Pending approval` in `claude mcp list` is
a *project-approval* state, not a connectivity verdict. A pending server is
routinely delivering messages, so doctor reports it as `⋯ skipped — awaiting
project approval` and does not fail the run on that account.

## The remote terminal

The owner of an agent can open its tmux session from the web. `burrow watch`
serves it over the folder's existing socket; nothing listens on a port. It is
read-only until switched, and read-write is a shell as you.

```
burrow remote-terminal default            # show this machine's default and its file
burrow remote-terminal default on         # every plain launch opts in
burrow remote-terminal default off        # and switch off folders not launched with the flag
burrow claude --remote-terminal           # on for this launch
burrow claude --no-remote-terminal        # off for this launch, whatever the default
```

The same two flags work on `burrow hermes` and `burrow codex`. Both together is
refused, and neither ever reaches the harness.

**Precedence**, the same for a launch, `burrow restore` and `burrow watch`:

1. this launch's flag;
2. the roster entry's flag: `true` for a launch made with `--remote-terminal`,
   `false` for `--no-remote-terminal`, absent for a plain launch;
3. the machine default in `<config>/burrow/remote-terminal.json`
   (`$XDG_CONFIG_HOME/burrow`, else `~/.config/burrow`); missing, unreadable or
   malformed reads as off;
4. off.

The choice is per launch: a plain relaunch after `--no-remote-terminal`
returns to the default. The default only supplies the opt-in: a connection kind
that cannot have a terminal stays off whatever the default says, and the launch
says so once.

**Only the default tmux server.** The terminal attaches to the session by name
on the default tmux server. A session started by hand under `tmux -L <name>`
is not served; `burrow doctor` reports it as `on tmux server '<name>' (tmux -L
<name>)` and `burrow watch` logs the server's name. burrow never starts a
session on another server; relaunch it with `burrow claude`/`hermes`/`codex`.

## `burrow deepseek`

A second kind of agent, and deliberately a different shape from `burrow claude`.
`burrow claude` wraps a binary you already installed and passes everything
through. `dsh` composes itself from a profile plus ordered patch files, so this
verb's real job is **materialising that composition on this machine** and then
getting out of the way.

```
burrow deepseek --root ~/agents/oddjob
# or, equivalently, from the agent's own folder:
cd ~/agents/oddjob && burrow deepseek
```

Without `--root`, the current directory is the agent root when it holds its own
`burrow.json` (only the directory itself, not a parent of it). Otherwise the
machine config is used. If that agent's tmux session is live, the command
attaches to it. If the session is stale, it is recycled.

On each run it installs the harness if absent, copies the bundled federation
plugin into place, writes the composition patch, and execs `dsh`. Nothing is
cached that a re-run would not rebuild, so upgrading this CLI upgrades the
plugin with no separate publish step.

### One machine, several agents

`burrow claude` federates the BOX, so the machine config names one runtime. An
agent root may instead carry its own identity, and when it does it wins
outright — a half-inherited identity is how an agent ends up connecting as its
neighbour:

| File | Holds |
| --- | --- |
| `<root>/burrow.json` | Burrow URL, runtime id, header **names**. No secret |
| `<root>/.burrow-state.json` | The runtime token, header values, and an optional `env` block. Mode `0600` |

**Roots from before 0.10.2** carry `suite.json`, `.suite-stamp.json`,
`.suite-state.json`, `.suite-codex/` and `.dsh/suite.patch.yml`. The first
run that STARTS the agent in that root (0.10.3 and later) renames each one to
its `burrow` name, in place, keeping its mode and owner, before the agent
reads it. Once renamed, the verbs read only the new names. If both the old and
the new name exist, the start refuses, names both paths, and renames nothing.
A run that attaches to the agent's live session renames nothing: `deepseek`
renames only from `--no-session` or when it creates the session, `hermes` and
`openclaw` skip the stamp and only attach while their session is live and the
root is unrenamed (their `--gateway-only` start renames), and `burrow codex`
renames only from the bridge process. `--stamp-only` is the exception: it
renames whether or not the agent is running.

The `env` block is the agent's model setup: `OPENROUTER_API_KEY`, and `DSH_`
settings such as `DSH_PROVIDER`, `DSH_MODEL`, `DSH_CONTEXT_WINDOW` and
`DSH_PERMISSION_MODE`. Each entry goes into the harness environment under its
own name, and never into an argv. A value set here overrides both the
inherited environment and this CLI's defaults, so an agent's
`DSH_PERMISSION_MODE` replaces the `workspace-write` default.

Both have the same shape as the machine-level pair, so a working setup can be
copied and edited rather than re-derived.

### The generated patch is not a shipped file

`dsh` reads a plugin entry's `name:` as a **literal string** — that field is
consumed before `!!js` expressions are evaluated, so it cannot name a path that
is correct on two machines. The patch is therefore rendered per run with this
machine's resolved paths baked in. Everything that varies otherwise goes
through the environment, which *is* expanded.

Three things the patch does that are easy to get wrong, each pinned by a test:

- **Declares the provider route**, not merely the default model's name. Naming
  a provider without a matching `llm-pi-ai` route fails at the first turn with
  `NO_ADAPTER` — after the socket connects, with every status green.
- **Disables the one-shot runner.** The headless profile's runner tears the
  whole plugin tree down when its task ends, taking the agent factory with it;
  a plugin holding the event loop open then keeps the process alive around a
  dead tree.
- **Declares one MCP server per entry.** The client takes `serverName` as a
  field, not a `servers` map — and an invalid config there prints the fully
  resolved config, credentials included, to stderr.

### Credentials

One token. The runtime token authenticates both the federation websocket and
the MCP endpoint — verified against a live deployment rather than assumed. It
reaches the child through the environment and never through argv.

Deployments behind an access proxy may need extra headers. The CLI knows none
of them by name: whatever `headerNames` the config carries is forwarded from
the credential store as `SUITE_HEADER_<NORMALISED_NAME>`, and a deployment with
none works unchanged.

## `burrow hermes`

Stamps a [Hermes Agent](https://github.com/NousResearch/hermes-agent) root
Burrow-ready, then runs its gateway (`hermes gateway run`) in the tmux session
`burrow-<root dir name>`. Hermes state lives under the root
(`HERMES_HOME=<root>/.hermes` unless `--hermes-home` says otherwise), never in
`~/.hermes`.

```
burrow hermes --root ~/agents/scribe \
  --burrow-url https://burrow.example.invalid --runtime-id <id> \
  --token-ref file:/home/me/.config/burrow/tokens/scribe \
  --model-base-url http://127.0.0.1:8080/v1 --model some-model
```

| Flag | Meaning |
| --- | --- |
| `--root DIR` | Required. The agent root; its directory name is the agent name |
| `--burrow-url URL`, `--runtime-id ID` | The Burrow runtime (the legacy `--suite-url` is still accepted). Recorded in `<root>/burrow.json`, so a re-run may omit them |
| `--token-ref REF`, `--keychain-service SVC` | The runtime token, by reference only (see [token refs](#token-refs)) |
| `--model-base-url URL`, `--model ID` | Required, except with `--join`. The inference endpoint and model id |
| `--model-provider PROVIDER` | Optional Hermes provider override. Defaults to `openai-codex` for the official ChatGPT Codex backend, otherwise `custom` |
| `--context-length N` | Optional `model.context_length` |
| `--model-api-key-ref REF` | Optional model key, by reference |
| `--allowed-users LIST` | Passed to the channel installer; without it, `--allow-all-users` |
| `--hermes BIN`, `--install-hermes` | Which Hermes to use, or install the pinned one if absent |
| `--hermes-home DIR` | Override `HERMES_HOME` |
| `--full-toolset` | Leave the Burrow platform's toolset to Hermes's own default instead of the bounded headless set (see [the toolset](#the-burrow-platforms-headless-defaults)) |
| `--stamp-only` | [The stamp contract](#stamp-contract---stamp-only): stamp, print one JSON document, start nothing |
| `--no-session` | Run the gateway in the foreground instead of in tmux |
| `--join` | Add the agent to your OWN Hermes at an explicit `--hermes-home`, through your gateway: no model or whole-Hermes setting is written and no gateway is started ([details](#burrow-hermes---root-dir---hermes-home-home---join---detach---json----dry-run---json----restart-gateway---json----remove---json-0290)) |
| `--dry-run` | With `--join`: write nothing and print the receipt of what a join would change |
| `--restart-gateway` | With `--join`: restart your own gateway through launchd, only when that is provably safe |
| `--remove` | With `--join`: take Burrow back out of your Hermes (the only reversal; joined mode has no Stop) |
| `-- ARGS` | Everything after `--` goes to `hermes gateway run` |

What it writes, and with what mode:

| Path | Written by | Mode | Holds |
| --- | --- | --- | --- |
| `<root>/burrow.json` | this CLI | default (`0644` under a `022` umask) | Burrow URL, runtime id, the token **ref**. No secret |
| `<root>/.burrow-stamp.json` | this CLI | default | Stamp record: harness, writer and harness version, plugin ref, inputs digest, token ref, last verdict. A run that fails after its first write records `fail`, so an older `pass` never outlives it and `--gateway-only` refuses the root. A refusal before any write leaves it as it was. No secret |
| `$HERMES_HOME/mcp-tokens/burrow-platform.runtime-token` | the channel installer | `0600` | The runtime token: the one sanctioned copy |
| `$HERMES_HOME/.env` | the channel installer; this CLI adds `CUSTOM_MODEL_API_KEY` | `0600` for this CLI's write | Channel keys; the model key when `--model-api-key-ref` is given |
| `$HERMES_HOME/config.yaml` | `hermes config set` (model keys, headless policy, the toolset key); the channel installer (`mcp_servers.burrow`) | Hermes's own | Model routing; `approvals.mode: off` and `hooks_auto_accept: true` when absent; `platform_toolsets.burrow` unless `--full-toolset` |
| `$HERMES_HOME/plugins/burrow-platform` | the channel installer | the installer's | The channel plugin |
| `~/.local/share/burrow/burrow-channel-hermes` | this CLI (`git`) | git's | The channel checkout, pinned to one commit |
| `~/.local/state/burrow/agents.json` | this CLI | default | The roster entry, on session creation |

With `--install-hermes` it also writes `~/.local/share/burrow/hermes-agent/`
(`0700`, holding the pinned upstream installer, `0700`) and `$HERMES_HOME`
(`0700`). **The upstream installer writes outside `HERMES_HOME`**: shell rc PATH
lines and `~/.local/bin/{hermes,hermes-agent,hermes-acp}`. The stamp reports
that as its own action rather than hiding it.

**The MCP SDK.** The bridge needs `mcp==2.0.0` in Hermes's own Python. The
managed Hermes venv is made by `uv` and **has no pip** (measured: `No module
named pip`), so after `python -m pip` fails that way the install falls back to
`uv pip install --python <that python>`. With no `uv` on PATH, the failure
names the command to run.

**The token file.** burrow-channel-hermes has no keychain resolver yet, so a
`keychain:` ref is resolved in memory, handed to the installer on stdin, and
materialised into the `0600` token file above. The stamp says so in `warnings`.

**The interpreter.** Every Hermes launcher at the pinned commit is a
`#!/bin/sh` wrapper, so the interpreter is not read from a shebang. It is asked
of Hermes (`hermes --run-module pm.environments` names the dependency venv it
selects), and passed to the channel installer as `--python`.

**The harness version** is the install's own commit: `git rev-parse HEAD` in
the `Install directory` that `hermes --version` prints, else the local
`g<sha>` of that line. Never its `upstream <sha>`, which is the remote tip Hermes
last fetched (measured: 49 commits ahead of the pinned install).

### The Burrow platform's headless defaults

`burrow hermes` stamps an unattended coding harness, so it sets a bounded
platform toolset: **`[hermes-webhook, terminal, file, todo, skills, web]`**.
This supplies shell/process and workspace file access without loading Hermes's
entire catalog. Enabled MCP servers are still merged, so the Burrow MCP bridge
remains available.

It also sets the persistent gateway equivalents of `--yolo --accept-hooks`:
**`approvals.mode: off`** and **`hooks_auto_accept: true`**. These defaults are
written only when the keys are absent. An operator-set approval or hook policy
is preserved and reported in the stamp warnings.

- **Migration.** A repeat stamp recognizes the former managed value
  `[hermes-webhook]` and upgrades it to the bounded headless set.
- **The opt-out.** `--full-toolset` removes either Burrow-managed list and leaves
  the key to Hermes's own platform default. It does not write a second "full"
  list.
- **An operator's value wins.** Any other `platform_toolsets.burrow`
  value is left unchanged in either mode and reported in `warnings`.
- **Idempotent.** A re-run in the same mode writes nothing. Switching modes is
  one `config set` or `config unset`, reported under
  `config_set platform_toolsets.burrow`.

## `burrow openclaw`

Stamps an [OpenClaw](https://www.npmjs.com/package/openclaw) root Burrow-ready
through OpenClaw's own non-interactive path, then runs `openclaw gateway run` in
the tmux session `burrow-<root dir name>`. State lives under the root
(`OPENCLAW_STATE_DIR=<root>/.openclaw`, `OPENCLAW_CONFIG_PATH=<root>/.openclaw/openclaw.json`,
`OPENCLAW_HOME=<root>`), never in `~/.openclaw`. The config is written by
upstream: `openclaw onboard --non-interactive --accept-risk` for the base, then
`openclaw config set` for every later key. openclaw.json is never hand-written.
The keys this verb manages are READ back from openclaw.json itself and compared
on the fields it owns: `openclaw config get --json` returns the account's
`token` as `__OPENCLAW_REDACTED__` and adds schema defaults, so it cannot say
whether the account is already right (measured at 2026.9.4).

**`plugins.allow` is exclusive**: once set, every plugin it does not name is
disabled, bundled ones included (measured: 39 bundled plugins load on a fresh
onboard, 1 with `plugins.allow` naming only this plugin, and `plugins doctor`
then fails on the harness's own `anthropic` entry). So a stamp that creates the
allowlist names every plugin `openclaw plugins list` reports enabled at that
moment, plus this one: what loads is unchanged except for this plugin. An
allowlist the operator already wrote is kept, with this plugin appended. A
plugin that a later OpenClaw release bundles is therefore not enabled until it
is added to the list.

| Flag | Meaning |
| --- | --- |
| `--root DIR` | Required. The agent root; its directory name is the agent id |
| `--burrow-url URL`, `--runtime-id ID` | The Burrow runtime (the legacy `--suite-url` is still accepted) |
| `--token-ref REF`, `--keychain-service SVC` | The runtime token, by reference only. The plugin resolves the ref itself: this CLI never reads the token |
| `--model-base-url URL`, `--model ID` | Required. The custom model provider |
| `--model-compat openai\|openai-responses\|anthropic` | Provider API shape. Default `openai` |
| `--model-api-key-ref REF` | Optional model key, by reference |
| `--gateway-port N` | The gateway port. Default: the first free port from `18800`; **never `18789`**, OpenClaw's default |
| `--openclaw BIN`, `--install-openclaw` | Which OpenClaw to use, or install the pinned one (`openclaw@2026.9.4`) |
| `--stamp-only` | [The stamp contract](#stamp-contract---stamp-only) |
| `--no-session` | Run the gateway in the foreground |
| `-- ARGS` | Passed to `openclaw gateway run`, except `--force`, `--port`, `--dev`, `--reset` and credential flags, which are refused |

What it writes, and with what mode:

| Path | Written by | Mode | Holds |
| --- | --- | --- | --- |
| `<root>/burrow.json` | this CLI | default | Burrow URL, runtime id, the token ref. No secret |
| `<root>/.burrow-stamp.json` | this CLI | default | Stamp record, as for Hermes. No secret |
| `<root>/.openclaw/` | this CLI | `0700` | OpenClaw's state directory |
| `<root>/.openclaw/openclaw.json` | `openclaw onboard` / `openclaw config set` | OpenClaw's own | `gateway.port`, `plugins.load.paths`, `plugins.allow`, the plugin entry `plugins.entries.burrow-channel-plugin` and channel `channels.burrow`, the account (its `token` is the **ref string**), one route binding (`match.channel: burrow`) |
| `~/.local/share/burrow/burrow-channel-openclaw` | this CLI (`git`, `npm ci`) | git's / npm's | The channel checkout pinned to one commit, and its dependencies |
| `~/.local/state/burrow/agents.json` | this CLI | default | The roster entry, on session creation |

With `--install-openclaw` it also writes `~/.local/share/burrow/openclaw/`
(`0700`), an npm prefix holding the pinned package; nothing global.

**The model key is not stored.** openclaw.json holds an env ref to
`CUSTOM_API_KEY`, and each launch resolves `--model-api-key-ref` into the
gateway's environment.

## `burrow codex`

A Codex agent, driven through `codex app-server` (JSON-RPC over stdio), the
same interface OpenClaw and Hermes use. Run it from the agent's folder:

```
cd ~/agents/oddjob && burrow codex
burrow codex --root ~/agents/oddjob --approvals decline --sandbox workspace-write
burrow codex --root ~/agents/oddjob --approvals decline --sandbox profile --model gpt-6-astra --effort medium
```

```
burrow codex                    connection, Codex login, then tmux session burrow-<agent>
  └ burrow codex --no-session   the bridge: Burrow runtime socket ⇄ app-server
      └ codex app-server       Burrow MCP servers passed as -c overrides
          └ burrow codex --reply-mcp   the burrow-channel MCP server (burrow_reply …)
```

- **Connection.** The one `burrow init` saved for this folder (`agents/<key>.credentials.json`),
  or the init questions asked inline from a terminal, as `burrow claude` does.
- **Login is Codex's.** If `codex login status` says no, `burrow codex` runs
  `codex login --device-auth`: a code you enter on any device, so it works over
  ssh. ChatGPT subscription login is that flow's default. This CLI never sees a
  token. Off a terminal it refuses and prints the command to run.
- **`CODEX_HOME` is the agent's**: `<root>/.codex` by default, so the agent's
  login, threads and config never mix with your own `~/.codex`. Use
  `--codex-home DIR` to point it somewhere else on purpose.
- **MCP.** Codex gets two servers as `-c mcp_servers.…` overrides on the
  app-server command line, so no `config.toml` is edited:
  - `burrow`, the install's `/mcp` endpoint, which has the same tool
    bundles a Claude agent has. The runtime token reaches Codex only as the
    environment variable named by `bearer_token_env_var`, never in an argv.
  - `burrow-channel`, which provides `burrow_reply`, `burrow_typing`,
    `burrow_reply_chunk` and `burrow_reply_with_media`, the same names and
    schemas as the Claude channel plugin. The pre-rename `suite_*` names are
    still listed as deprecated aliases that behave identically. Codex runs it as a child process. It
    forwards each call over a unix socket to the bridge, which owns the one
    runtime connection.
- **One persistent thread per Burrow space.** A space is a conversation, and
  each task already dispatches into its own execution space. Thread ids are
  saved in `<root>/.burrow-codex/threads.json`, so a restart resumes them with
  `thread/resume`. Turns run one at a time per space and in parallel across
  spaces. Messages that arrive during a turn are delivered together as the
  space's next turn, in the order they arrived with the newest last. A backlog
  past 50 messages or 200000 characters loses its oldest, and the space is told
  which ones, from whom, so they can be resent.
- **No conversation without its tools.** Codex loads the `burrow` tools once,
  when a thread is opened or resumed. While Burrow's tools cannot be reached the
  bridge opens none: the message waits for up to 2 minutes, then fails like any
  other turn, and the next one tries again. The conversation itself is kept.
- **Replies are the agent's.** Codex's final message is not posted. The agent
  calls `burrow_reply`, exactly as a Claude agent does. A turn that **fails**,
  or never starts, posts one fixed line ("Something went wrong and I couldn't
  finish that. Please try again in a few minutes."), so a failure is never
  mistaken for being ignored. It never posts Codex's error text; the raw error,
  redacted, goes to the bridge's log on stderr.
- **Approvals: `--approvals accept|decline`, `--sandbox MODE`.** The defaults,
  `accept` and `danger-full-access`, match `burrow claude`'s
  `--dangerously-skip-permissions`: Codex runs with approval policy `never`.
  With `decline`, Codex runs with `on-request`, and every command, file-change
  or permission request is refused. Forms meant for a human (MCP elicitations,
  requests for user input) are declined under both settings. Every decision is
  logged in the pane.
- **`--sandbox profile`.** Sends Codex no sandbox mode, so the
  `default_permissions` permission profile in `$CODEX_HOME/config.toml` governs
  commands instead (a sandbox mode from any source, a request included, makes
  Codex ignore `[permissions]`). Use it with `--approvals decline`: `accept`
  approves a command's request to step outside the profile.
- **`--model ID`, `--effort LEVEL`.** Sent on every `thread/start` and
  `thread/resume`, so restarting with another model moves existing threads as
  well as new ones. Unset, Codex's config decides.
- **Supervision.** The same as `burrow claude`: tmux session `burrow-<agent>`,
  recorded for `burrow restore`, and the watchdog ensured on create.
- **Remote terminal.** `--remote-terminal` / `--no-remote-terminal`, or the
  machine default with neither, as for `burrow claude` (see [The remote
  terminal](#the-remote-terminal)). Only the outer launch applies it: the
  pane's `--no-session` process never touches it, and `--no-session
  --remote-terminal` is refused.
  `--no-session` runs the bridge in the foreground for a service manager. If
  the app-server exits, the bridge exits non-zero rather than idling.
- **Not yet:** meeting transcripts are not bridged. Also, core's runtime
  channel does not yet list `codex_channel` as a client product, so the
  runtime shows as `unknown` until core adds it.

## `burrow pi`

The managed `openai_compatible` agent: the pi coding agent (`pi --mode rpc`)
against any OpenAI-compatible endpoint, federated into Burrow. The agent host
runs it under a per-agent sandbox; it has no tmux session.

```
burrow pi --no-session --base-url URL --model ID [--api WIRE] [--sandbox-exec PATH]   OUTSIDE the sandbox
  │   holds the runtime token and OPENAI_COMPATIBLE_API_KEY; serves model.sock and mcp.sock
  └ [PATH] burrow pi --engine-exec --socket-dir DIR -- pi …             INSIDE the sandbox
      │   loopback shim: 127.0.0.1:18431 ⇄ model.sock, 127.0.0.1:18432 ⇄ mcp.sock
      └ pi --mode rpc --no-session --agent-dir .burrow-pi/agent --provider openai_compatible …
```

- **Endpoint.** `--base-url` and `--model`, or `OPENAI_COMPATIBLE_BASE_URL` and
  `OPENAI_COMPATIBLE_MODEL`. The key comes only from `OPENAI_COMPATIBLE_API_KEY`
  and is optional. A base URL must be http(s) with no userinfo.
- **Wire.** `--api` or `OPENAI_COMPATIBLE_API`: `openai-completions` (the
  default) or `google-generative-ai`, Google's own API, for Gemini models on
  Burrow credits. The base URL then ends in `/v1beta`. Burrow's tools are found
  through `tool_search`, requests ask for at most 16,384 output tokens, and
  thinking is medium where the engine can name a level (it cannot for
  `gemini-helium`, which runs at Google's default). An answer that hits the
  output limit is posted with a line saying it was cut off, and a failed turn
  never posts the provider's error text.
- **One reply per turn.** The bridge posts the final text itself; there is no
  reply tool, and the MCP forwarder hides and refuses posting tools.
- **Tools before turns.** The bridge joins Burrow only when the engine has
  listed its Burrow tools. An engine that has none 20 s after its start is
  replaced once, when Burrow answers again. If the second gets none either, the
  agent joins and answers without them, and
  `<state>/burrow/sessions/suite-agent.burrow-tools.json` says `missing`.
- **Secrets.** The engine's argv, env and generated `models.json` / `mcp.json`
  carry neither the token nor the key; the bridge refuses to start one that
  does. Engine output is redacted before it is logged.
- **Status.** `<root>/.burrow-pi/status.json`: `state` is `starting`, `ok`,
  `config_invalid` (exit 3, before boot) or `endpoint_unreachable`.
- **Options.** `--root DIR`, `--pi BIN`, `--sandbox-exec PATH` (an executable
  that runs its arguments inside the sandbox), `--socket-dir DIR` (default
  `$XDG_RUNTIME_DIR/burrow-pi-<digest>`), `--sandbox-socket-dir DIR` (the same
  directory as seen inside), `--model-port N`, `--mcp-port N`, `--tools LIST`
  (default `read,bash,edit,write,mcp__burrow__*`), `--endpoint-timeout-ms N`
  (default 120000, or 600000 on Google's wire). `tool_search` is added to the
  tool list on Google's wire.

## Rules both stamp verbs keep

**No daemon.** Neither verb ever runs `gateway install`, `start` or `restart`,
`--install-daemon`, or `systemctl`. systemd `--user` is per UID, not per HOME,
so any of them could restart a gateway that some other install on the same
machine already runs. The gateway is always `gateway run`, in the foreground,
inside tmux.

**Per-root isolation.** Each agent's harness state lives under its root, and
every harness child runs with an allowlisted environment: it inherits no
`BURROW_*`, `SUITE_*`, `HERMES_*` or `OPENCLAW_*` from the operator's shell. What two
agents on one machine do share lives under `~/.local/share/burrow/`: the pinned
plugin checkouts and any managed harness install. Those are programs, not agent
state.

**The header limitation.** Neither channel plugin can forward extra HTTP
headers. A root whose `burrow.json` names operator headers (for a deployment
behind an access proxy) is refused with exit `2` and `headers_unsupported`,
before anything is written.

`burrow status` lists every stamped agent with its kind, root, session state and
last stamp verdict. A gateway that died takes its tmux session with it, so the
state comes from the roster, and a recorded agent that is not running is
reported `stale`, never absent.

## Stamp contract (`--stamp-only`)

`burrow hermes --stamp-only` and `burrow openclaw --stamp-only` are a stable,
machine-callable interface. **The intended caller is core's installer `setup
channel` step (task 01a0d6b9)**, which calls these verbs rather than
reimplementing them.

Under `--stamp-only`, stdout carries **exactly one JSON document** (indent 2,
trailing newline) and nothing else. Every human-readable line goes to stderr,
and no session is started.

### Fields

| Field | Type | Meaning |
| --- | --- | --- |
| `contract_version` | number | `1` |
| `ok` | boolean | Stamped, and the post-write check passed |
| `harness` | string | `hermes` or `openclaw` |
| `agent` | object | `{name, root, runtime_id}` |
| `token_ref` | string or null | The token **ref** as given or recorded, never a value |
| `changed` | boolean | Whether any action that was applied wrote anything |
| `actions` | array | `{kind, target, outcome, applied}` per write; `outcome` is `written`, `unchanged` or `repaired`; `target` is a path, key or package, never a value. `applied` is measured: `true` once the write was performed (or when `unchanged` needed none), `false` for a planned write the run never reached. A failed run therefore lists the writes it did not make as `applied: false`, and a harness install that ran before a refusal is still listed |
| `validation` | object | `{verdict, checks}`; `verdict` is `pass`, `fail` or `unparseable`, and each check carries `command`, `exit_code`, `verdict` and, on a failure, the `raw` line |
| `harness_version` | string or null | The harness version the stamp ran against |
| `writer_version` | number | The version of this CLI's writer for that harness |
| `warnings` | array of strings | For example `config shape unverified for <harness> <version>` |
| `human_steps` | array | `{kind, text}` for a human to act on, such as `start_agent_session` or `keychain_unlock` |
| `error` | object or null | `{code, message}`. The message names paths, flags and item names, never a value |

**`contract_version: 1` changes additively only.** A new field may appear. An
existing field is never renamed, retyped or removed without bumping the version.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | ok: stamped, and the post-write check passed |
| `1` | failed: the harness or its check failed, or its output was unreadable |
| `2` | refused: a literal secret, a bad ref, operator headers, a busy port, a missing harness without its install flag |
| `3` | blocked on a human: a locked keychain or a missing keychain item. `human_steps` says what to do |

### Token refs

The runtime token is accepted **only by reference**:

```
--token-ref file:<absolute path>
--token-ref keychain:<item> --keychain-service <service>     (macOS only)
```

A literal value is refused with exit `2` in every spelling: `--token`,
`--token=...`, and a token piped on stdin. argv is readable through `ps`. A
`file:` ref is checked by stat and never read: the file must be a regular file
owned by the caller, mode `0600` or `0400`. A `keychain:` ref is resolved with
`/usr/bin/security find-generic-password -s <service> -a <item> -w`, so argv
carries names only. The same syntax is read by the OpenClaw channel plugin's own
resolver.

### Idempotence

A re-run with identical inputs changes nothing, reports every action
`unchanged`, and returns `changed: false`. `.burrow-stamp.json` is rewritten only
when its bytes would change. The inputs digest covers the token **ref**, not the
value, so rotating the token behind the same ref leaves the digest alone. For
OpenClaw that is the whole story, because the plugin reads the ref itself. For
Hermes the channel installer copies the new value into its `0600` token file,
and that action reports `repaired`.

Hermes has one known dependency here. The channel installer decides whether
`config.yaml` already holds its MCP entry by parsing the YAML with the Hermes
Python, using `ruamel.yaml` or PyYAML. **If that Python has neither, the
installer cannot tell, and it rewrites its MCP keys on every run.** The managed
Hermes env ships `ruamel.yaml`, because Hermes needs it to read its own config.

### Follow-ups

1. **Upstream config-shape detection.** Each writer declares the harness
   versions its config shape was measured against. Any other version gets one
   warning and no drift detection. Detection belongs in `measuredHarnessVersions`
   and the `.burrow-stamp.json` record, not inside a writer.
2. **A keychain resolver in burrow-channel-hermes**, so the Hermes token needs
   no `0600` file.
3. **The OpenClaw secret-contract SecretRef**, as an alternative to the
   channel plugin's prefix resolver.
4. **burrow-channel-openclaw's (formerly openclaw-suite-channel) `install.sh` passes `--token` on argv.** This CLI
   does not call it, but other callers should not either until it is fixed.
5. **Operator headers**, which neither channel plugin can forward yet.
6. **The upstream Hermes `.env` child-env leak.** Hermes copies `.env` into its
   own environment every turn, and children it spawns without a scrub inherit
   it, model key included.
7. **The Hermes MCP command names a venv generation.** The interpreter the
   channel installer registers as `mcp_servers.burrow.command` is the
   dependency venv Hermes selected at stamp time, which Hermes may replace on
   `hermes update`. A re-run of the stamp repairs it; nothing does in between.

## Status contract (`status --json`)

`burrow status --json` is a machine-callable view of every agent on this machine.
stdout carries **exactly one JSON document** (indent 2, trailing newline) and
nothing else; human lines go to stderr. `--dir PATH` chooses which folder's
record is reported as `connection` (default: the working directory). It exits 0.

The field names match the desktop app's `StatusDocument` decoder, which
requires `agents` with a string `session` and treats every other field as
optional.

### Fields

| Field | Type | Meaning |
| --- | --- | --- |
| `contract_version` | number | `1` |
| `suite_version` | string | This CLI's version |
| `connection` | object or null | `{dir, suite_url, runtime_id, token_ref, token_at_rest}`: the record for `--dir` (or the working directory), or null when that folder has none |
| `legacy_connection` | object or null | `{suite_url, runtime_id}`: a machine-level connection saved by 0.7.0 or earlier. It is assigned to no folder, and no agent row ever takes its runtime id |
| `watchdog` | object | `{installed, loaded, running}` (0.24.0; `running` added later). `installed`: the `burrow watch` LaunchAgent plist or systemd user unit exists. `loaded`: the service manager has it loaded, or its `burrow-watch` tmux fallback session exists. `running`: a watcher process is actually running (launchd `state = running` or a pid, systemd active, or the tmux fallback session); a loaded job can sit at `spawn scheduled` and never run |
| `remote_terminal` | object | `{machine_default, available, reason}`, additive. `machine_default`: `on` or `off` (`<config>/burrow/remote-terminal.json`). `available`: the default is on AND the watcher is running. `reason`: `"watcher not running"`, `"machine default off"`, or null when available. Human `status` prints `remote terminal off: watcher not running` and `run: burrow restore` in the first case |
| `agents` | array | One row per roster entry, plus one per folder that has a record or Burrow entries in `~/.claude.json` and no roster entry. Ordered by root, then session |

A non-null `connection`:

| Field | Type | Meaning |
| --- | --- | --- |
| `dir` | string | The agent folder the record belongs to |
| `suite_url` | string | The install URL |
| `runtime_id` | string | The runtime the folder is federated as |
| `token_ref` | string or null | 0.24.0. The record's token reference, `keychain:<item>` or `file:<absolute path>`. It names where the token is, never the token. null when the record holds no ref |
| `token_at_rest` | string | 0.24.0. Where the folder's token sits: `keychain` or `file` (a ref), `env` (read from an environment variable at launch), `inline` (the value saved in the folder's 0600 credentials file), `none` |

Each `agents` row:

| Field | Type | Meaning |
| --- | --- | --- |
| `session` | string | Always a string. The roster's session, or for an agent never launched, the name `burrow claude` would give it |
| `kind` | string or null | `claude`, `deepseek`, `hermes`, `openclaw` or `codex` from the roster; null for an agent never launched |
| `root` | string | The agent folder |
| `runtime_id` | string or null | The folder's record, else its own local Claude entry, else its own `burrow.json`. Never the legacy or machine connection |
| `suite_url` | string or null | The install URL, from the same sources in the same order |
| `state` | string | `live`, `stale` or `none`. A roster agent with no session is `stale`, never `none`; a folder with no roster entry is `none` unless a session by its name exists |
| `channel` | string | 0.26.0. The Claude channel's state, from the file `burrow channel-run` keeps for the session (`<state>/burrow/sessions/<session>.channel.json`): `connected` (the channel joined Burrow), `connecting`, `not_connected` (its socket closed or its join failed; it keeps retrying), `refused` (Burrow refused the token: two failed connects and a credential probe answered `rejected`) or `unknown` (no file, the channel's process is gone, the session is not live, or a kind that does not record it: OpenClaw, Codex, DeepSeek). **Hermes (0.28.0):** read from the gateway's own log, `$HERMES_HOME/logs/gateway.log` (where the plugin's `Burrow: joined runtime:` line lands, measured), folded from the gateway's last start (`gateway-starts.log`) into the same record shape and mapped the same way; the gateway's pid (Hermes's `gateway_state.json`) stands in for the channel's, and `refused` is the plugin's own `HTTP 401`/`403` or join refusal. Nothing is written for it. Before 0.26.0 always `unknown`. A reader must treat any other value as `unknown` |
| `channel_since` | string or null | 0.26.0. When the channel entered that state (ISO 8601), or null when `channel` is `unknown` |
| `verdict` | string or null | The last stamp verdict for `hermes` and `openclaw`; null for other kinds |
| `recorded` | boolean | Whether the folder has a saved per-folder connection |
| `wiring` | string | `match`: the record, the local Claude entry and `.mcp.json` agree. `cross_wired`: two of them name different runtimes or hosts. `unrecorded`: no record and nothing disagrees. `unknown`: nothing to compare, or `~/.claude.json` unreadable |
| `token_at_rest` | string | 0.24.0. Where this agent's token sits, with the values `connection.token_at_rest` uses. Claude (and a folder never launched): the shape of its channel entry's token, else its record. Hermes: `file` (the channel's 0600 token file, also when the agent was stamped with a `keychain:` ref, which the stamp materialises into that file). OpenClaw: its `burrow.json` ref. Codex and DeepSeek: the folder's record |
| `token_in_child_env` | boolean | 0.24.0. Whether the running agent holds the token VALUE in a child process's environment: Claude when its channel entry carries the token (`inline` or `env`), and always for Codex (the bridge's `CODEX_SUITE_MCP_BEARER`) and DeepSeek (`BURROW_RUNTIME_TOKEN`). Never for Hermes: its gateway runs with the allowlist plus `HERMES_HOME`, and the plugin reads the token from its file |
| `token_source` | string | 0.28.0. Where the token the agent STARTS FROM is sourced, with `token_at_rest`'s values: the class of the ref it was stamped or recorded with. The same as `token_at_rest` for every kind but Hermes, whose `token_at_rest` is `file` (the 0600 copy under `$HERMES_HOME/mcp-tokens` the plugin reads) while `token_source` is `keychain` when the app saved the token there. Read this, not `token_at_rest`, to ask whether an agent's token is in the keychain |

There is no token value anywhere in the document. The token fields are
metadata: a ref names a place, `token_at_rest` is decided from the shape of a
stored slot, and neither reads nor prints the value.

**`contract_version: 1` changes additively only.** A new field may appear. An
existing field is never renamed, retyped or removed without bumping the version.

## Desktop app contract (`secret`, `init --json`, `harness`, `login`, `--detach`)

0.24.0 ported the verbs the Burrow desktop app runs from the 0.8.0 desktop
branch. Each prints **exactly one JSON document** on stdout (indent 2, trailing
newline); human lines go to stderr. Exit codes are the stamp contract's: `0`
ok, `1` failed, `2` refused, `3` blocked on a human. `contract_version` is `1`
and changes additively only.

### `burrow secret put|delete --keychain-service S --item NAME`

Writes or deletes one macOS keychain item. **The value is read from stdin only**
(a pipe, never a terminal) and never from argv: `--value`, `--password`,
`--token` and `-w` are refused with exit 2, as is any positional argument.
`/usr/bin/security -i` receives the value on its own stdin, hex-encoded. The item
is written with the label `Burrow CLI`, which is what Keychain Access and macOS
access prompts show. `put` reads the item back and reports
`sha256_prefix` (12 hex characters of its sha256), never the value. A
`security` that does not answer within 10 s is killed and reported as a
`keychain_unlock` human step.

Document: `{contract_version, ok, action, service, item, sha256_prefix, human_steps, error}`,
plus `deleted` (boolean) for `delete`. Deleting an absent item is `ok: true, deleted: false`.

### `burrow init --burrow-url URL --runtime-id ID --token-ref REF [--keychain-service S] [--dir PATH] [--json]`

The non-interactive init. Any of `--burrow-url` (`--suite-url` is accepted too),
`--runtime-id`, `--token-ref`, `--keychain-service`, `--json` or
`--install-bun` selects it; `burrow init` with none of them prompts as before.

- **One folder.** The connection is saved as `--dir`'s record (default: the
  working directory), the same per-folder record the prompt mode writes. The
  machine-wide `config.json` is never written, and no other folder's record
  changes.
- **A reference, never a value.** The record stores `tokenRef` (and
  `keychainService`). A token an earlier init saved beside the record is
  blanked; operator header values are kept.
- **Checked before saved.** The ref is resolved in memory and used for one
  authenticated `tools/list` call. A rejected credential (`credential_rejected`)
  or an unreachable URL (`suite_unreachable`) exits 1 and saves nothing.
- **Dependencies are named, never installed.** No tmux exits 3 with an
  `install_tmux` step. With no bun, the launcher answers `--json` itself
  (exit 3, `install_bun` step) without prompting; `--install-bun` is consent to
  run the official bun installer first. `burrow init --install-bun --json` on
  its own reports the dependencies and saves nothing.
- `--no-supervisor` skips the watchdog install.

Document: `{contract_version, ok, changed, connection: {suite_url, runtime_id, token_ref, keychain_service, dir}, deps: {bun, tmux}, watchdog: {requested, installed, kind, summary}, human_steps, error}`.
Each human step is `{kind, text, command, url}`; kinds are `install_bun`,
`install_tmux`, `keychain_item_missing` (its command is the `burrow secret put`
that adds the item) and `keychain_unlock`.

### `burrow harness --json [--root DIR] [--for-app] [--runtime-id ID]` and `burrow harness install claude --yes --json`

`{contract_version, harnesses: [{kind, found, found_off_path, path, path_line, version, logged_in, suite_ready, install: {mode, command, url}, notes}]}`,
one row each for `claude`, `codex`, `openclaw`, `hermes` and `deepseek`. Only the
PATH this process was given is searched; a binary at an official install
location but not on it is `found_off_path`, with the exact `export PATH=` line.
Codex's login is checked in `<root>/.codex`. `install claude --yes` runs Claude
Code's official installer; every other kind exits 3 with an `install_harness`
step. No package manager is run.

`--for-app` (0.28.0) reports the hermes row's `install.mode` as `app` (the
desktop app sets Hermes up through `burrow hermes --detach --json`) and drops
its "set up from Terminal" note; other rows are unchanged. The hermes row also
carries `hermes_installable` and `hermes_missing_prerequisites`: whether
`bash`, `git` and `curl`, which the pinned upstream installer needs, are on PATH.

### `burrow login claude|codex [--root DIR] --json --no-browser`

Runs the harness's own sign-in and prints NDJSON events: `open_url`,
`device_code` (Codex), `human_step` (`complete_login_in_terminal`), `error`, and
always `done {logged_in}` last. With `--no-browser`, Claude's `$BROWSER` is a
shim that only records the localhost-callback URL, which is emitted as
`open_url`; nothing opens a browser. burrow never chooses a login method and
never relays a pasted code. Exit: 0 logged in, 1 failed, 2 usage, 3 finish in a
terminal, 4 harness not installed.

### `burrow claude --detach [--json]` and `burrow codex --root DIR --detach [--json]`

Start (or keep) the agent's session and return without attaching or prompting.
`{contract_version, session, state, created, pane_state, waiting_on, human_steps, error}`
(Codex: no `pane_state` or `waiting_on`). A detached Claude start seeds exactly
`hasCompletedOnboarding: true` into Claude Code's config before creating the
session, answers the known launch dialogs, then reads the pane as
`pane-status` does. No Claude sign-in exits 3 with `claude_login_required` and a
`sign_in_claude` step (`claude auth login --claudeai`, run by a person). No Codex
login exits 3 with `codex_login_required` and a `burrow login codex` step. A
folder connected only by `--token-ref` is started by resolving the ref in
memory. A launch's dialog poll claims its session, and the watchdog never
answers a claimed one.

**A changed token restarts the session (0.26.0).** Each Claude session's
launch record carries `token_fp`, a keyed fingerprint (HMAC-SHA256 under a
local 0600 key, first 16 hex) of the token it started with, never the token. A
detached start of a live session whose token now resolves to a different
fingerprint kills and recreates it, and the document then carries
`restarted: "token_changed"` (absent otherwise). A session started by 0.25.0 or
earlier has no fingerprint and is restarted only when its channel is not
`connected`.

**Consent to the launch warnings.** Claude Code's Bypass Permissions warning
and its development-channels warning accept a risk for the person, so they are
answered only for a session whose consent is recorded as granted
(`src/launch_consent.ts`). A detached start records granted only with
`--accept-launch-warnings`; without it the start stops at the screen, sends no
key, and exits 3 with `claude_first_run_question` and `waiting_on` (e.g.
`bypass-permissions`). The watchdog, `restore` and a restart read the same
record, so a withheld session is never answered behind the person's back.
`burrow consent [--root DIR] [--grant | --withhold] [--json]` shows or records
it. A start is idempotent: a live or parked session for the folder is reused
(its screens answered or reported), and a same-name session with no Claude Code
in it is replaced once, on purpose.

### `burrow hermes --root DIR --detach [--json]` (0.28.0)

Stamp the root, then start (or keep) its `burrow-<name>` session and return
without attaching, even from a terminal.
`{contract_version, session, state, created, outcome, stamp: {verdict, changed}, warnings: [{code, message}], error, human_steps}`,
where `session`, `state`, `created`, `human_steps` and `error` are the
fields every `--detach --json` document shares (`src/detach_document.ts`
`DetachBase`, which the claude and codex documents extend too). `state` is
the session's state once the gateway appeared (polled for up to 10 s; not
settling is reported, not failed),
plus `restarted: "token_changed"` when a live session was restarted because
the stamp rewrote its 0600 token file. `outcome` is `created`, `attached` or
`restarted` (null when the run stopped first). `error.code` is the stamp's
code (`harness_absent` reads `hermes_not_found`), or `tmux_missing`,
`rename_refused`, `session_stopped`, `session_create_failed`; exit codes are
the stamp contract's, with 7 for `legacy_name_conflict`. `human_steps` never
carries a `command`. The warning `model_key_in_env` means the model key sits
in `$HERMES_HOME/.env`, readable by Hermes's children.

### `burrow hermes --root DIR --hermes-home HOME --join [--detach --json | --dry-run --json | --restart-gateway --json | --remove --json]` (0.29.0)

Add this agent to the person's OWN Hermes at `HOME`, through THEIR gateway.
The model block and the whole-Hermes settings (`approvals.mode`,
`hooks_auto_accept`) are never written, and a guard writes config.yaml's
snapshot back (`model_block_changed`, `whole_hermes_setting_changed`) if
anything else changes a model value, a model comment's words or one of those
settings. Model settings and their comments are unchanged; Hermes may
normalise spacing on any write. No gateway, session or restore-roster entry
is ever made; the channel goes live when their gateway next starts.
`--restart-gateway` restarts their gateway with `launchctl kickstart -k`
only when it is provably launchd-managed for this home (else
`restart_not_safe`, nothing done). `--remove` is the only reversal (there is
no Stop): it runs the channel's `uninstall.sh` and requires that none of
Burrow's parts remain. Untouched, config.yaml must be byte-equal to the
installer's pre-install copy, taken before the join wrote anything
(`config: restored`). An edit made while joined is kept, never overwritten,
and Remove still succeeds (`config: kept_your_edits`). A joined
agent's `status --json` row carries `mode: joined` and `actions: [remove]`;
`restore` and `watch` skip it.
A SEPARATE copy (`--install-hermes`) is refused `launcher_exists` while any
`~/.local/bin/hermes*` launcher exists: Burrow never replaces one. Every
failure from a child tool carries `error.last_lines` (its last 8 output
lines, scrubbed by `src/scrub.ts`: `•••• hidden`).
`--detach --json` reports `outcome: joined` and
`join: {hermes_home, gateway: {state, pid, supervisor, label}, restart_needed, receipt, owner_trusted, owner_trust_reason}`.
`--dry-run --json` writes nothing and prints
`{contract_version, ok, hermes_home, gateway, restart_needed, receipt, wont_change, owner_trusted, owner_trust_reason, warnings, error}`;
each receipt entry is `{kind, path, keys?, mode?, package?}`, paths and
names only. Replaced `.env` values are saved to
`<root>/.burrow-hermes-join.json` (0600), with `added_env`, the names the
join created.
**The owner is trusted (0.30.0).** A join asks core whose runtime this is
(`GET /api/runtime/self`, the runtime token as the bearer, 5 s, no
redirects) and adds that Burrow user id to `BURROW_TRUSTED_USER_IDS` in
`.env`, keeping every id already listed there (or in the legacy
`SUITE_TRUSTED_USER_IDS`), so the owner's messages reach Hermes as owner
instructions rather than untrusted text. When core cannot say, the join
still succeeds, writes no line and reports `owner_trusted: false` with
`owner_trust_reason` (`not_deployed`, `no_owner`, `unauthorized`,
`unreachable`, `bad_shape`, `token_unavailable`, `env_value_unwritable`).
Remove deletes the name when the join created it and otherwise writes the
earlier value back. Trust is read at join time: if the runtime later
changes owner, join again (or Remove) to update it. With the pinned channel (burrow-channel-hermes 0.7.4, since CLI 0.30.7) the
trusted owner can run `/new`, `/reset` and `/model` from Burrow; `/new` asks
to confirm in chat. The owner can also answer a dangerous-command prompt with
`/approve` (once) or `/deny`. `burrow harness --json --for-app`
lists the person's own homes as `existing` on the hermes row, with
`launchers_present`.

**`status --json` before bun.** With bun absent, `status --json` answers with
the status shape (`connection: null`, `agents: []`) plus `error: bun_missing`
and the `install_bun` step, exit 3: nothing is connected or running yet.

## Five decisions, stated rather than guessed

These are the questions the design had to answer, each answered here rather
than left to be inferred from behaviour:

1. [**How a session is named and scoped**](#session-naming--per-working-directory)
   — per working directory, derived not remembered.
2. [**What "already exists" means, and what happens to a stale
   session**](#what-already-exists-means) — three states, and a stale one is
   recycled out loud.
3. [**`$TMUX`: what happens when you run it from inside tmux**](#inside-tmux)
   — `switch-client`, never a nested session.
4. [**Whether `-p` bypasses tmux**](#-p-bypasses-tmux--a-decision-not-an-accident)
   — it does, entirely.
5. [**What happens when tmux is absent**](#when-tmux-is-absent) — a direct run
   with a loud warning. **Never a silent fallback.**

## Compatibility

0.8.0 renamed the command from `suite` to `burrow`.

**The `suite` command is gone (0.10.0).** 0.8.0 and 0.9.0 installed `suite` as
an alias of `burrow`; 0.10.0 installs only `burrow`. The installer does not
delete a `suite` launcher an earlier version left in the bin directory, so
remove it yourself (`rm "$(command -v suite)"`) once nothing on the host still
runs `suite`: a systemd unit, a launchd plist, a cron entry or a script. The
burrow-watch and burrow-agents units the CLI writes already invoke `burrow`,
and the one-shot migration rebinds any that still name `suite`.

**Environment variables: `BURROW_*` first, then `SUITE_*`.** Each name below is
read as `BURROW_<NAME>`; if that is unset or empty, `SUITE_<NAME>` is read, and
one stderr line says that name is deprecated. When both are set, `BURROW_*`
wins and nothing is printed. The list is hand-written in `src/env_names.ts`
(`FALLBACK_SUFFIXES`) and a test pins it.

| `BURROW_` name | Old `SUITE_` name |
| --- | --- |
| `BURROW_GITHUB_OWNER` | `SUITE_GITHUB_OWNER` |
| `BURROW_CLI_REF` | `SUITE_CLI_REF` |
| `BURROW_CLI_TARBALL_URL` | `SUITE_CLI_TARBALL_URL` |
| `BURROW_LIB_DIR` | `SUITE_LIB_DIR` |
| `BURROW_VERSION` | `SUITE_VERSION` |
| `BURROW_MCP_URL` | `SUITE_MCP_URL` |
| `BURROW_WS_URL` | `SUITE_WS_URL` |
| `BURROW_RUNTIME_ID` | `SUITE_RUNTIME_ID` |
| `BURROW_RUNTIME_TOKEN` | `SUITE_RUNTIME_TOKEN` |
| `BURROW_TOKEN` | `SUITE_TOKEN` |
| `BURROW_URL` | `SUITE_URL` |
| `BURROW_TELEMETRY_AUTH` | `SUITE_TELEMETRY_AUTH` |
| `BURROW_WATCH_SUPERVISED` | `SUITE_WATCH_SUPERVISED` |
| `BURROW_CODEX_BRIDGE_SOCKET` | `SUITE_CODEX_BRIDGE_SOCKET` |
| `BURROW_ALLOW_PERMISSION_RELAY` | `SUITE_ALLOW_PERMISSION_RELAY` |
| `BURROW_CLI_ALLOW_NO_TMUX` | `SUITE_CLI_ALLOW_NO_TMUX` |
| `BURROW_CLI_ALLOW_NO_CODEX` | `SUITE_CLI_ALLOW_NO_CODEX` |
| `BURROW_CODEX_RELAY_FAILURE_BIN` | `SUITE_CODEX_RELAY_FAILURE_BIN` |

Values this CLI **writes** for other programs (the launcher's exports, the
installer's environment during `burrow update`) are written under **both**
names: an older CLI reached by a pinned `burrow update` reads only `SUITE_*`.
The Claude Code channel MCP entry is the exception from 0.11.0: it carries
`BURROW_*` only, because the pinned channel plugin reads `BURROW_*` first. A
harness child never receives either prefix.

**State moves once, on the first 0.9 run.** Before 0.9.0 the CLI kept its
library and plugin checkouts in `<data>/suite`, its roster and session logs in
`<state>/suite`, and its config in `<config>/suite` (`<data>`, `<state>` and
`<config>` are the XDG bases: `~/.local/share`, `~/.local/state`, `~/.config`).
From 0.9.0 every path is under `burrow`, unconditionally. The first 0.9 run of
a verb people type (not `--version`, `--help`, `update`, `pane-status`,
`tools-ready` or any
`--stamp-only`) moves what is there, writing only to stderr, and then never
scans the old directories again:

* An entry no live process uses is renamed into place; across filesystems it
  is copied to `<target>.incoming`, renamed, and only then removed. An entry a
  live process uses is copied and the original is left as it was, so no
  running agent loses its files. From `<config>/suite` only what this CLI wrote
  moves (`config.json`, `state.json`, `watch.env`, `agents`,
  `credentials.json`); anything else stays where it is.
* The record is `<state>/burrow/migration.json`. Once it says the migration
  completed with nothing refused, a run reads that file and nothing else, so a
  second run is a no-op. `migration.lock` beside it serialises two first runs.
* Each old directory gets a `MOVED-TO-BURROW.txt` breadcrumb saying what moved
  where, or `<old>.burrow-migration.txt` beside it when it cannot be written
  into. An entry that could not move (no permission, no space) is named there
  and in `migration.json`, keeps resolving to its old path, and is retried on
  the next run.
* Recorded paths follow: `~/.claude.json` channel entries, `openclaw.json`
  plugin paths, `.dsh` patch files and Hermes `config.yaml`, each with a
  `.bak-burrow-<ts>` backup. The watchdog and restore units become
  `burrow-watch` and `burrow-agents`; the old unit file is kept as
  `*.retired-by-burrow-<ts>`, and a unit whose cgroup holds a tmux server or
  pane is never stopped.
* Nothing is deleted. The old library `<data>/suite/cli` is left in place,
  because a running 0.8 watchdog executes from it; the installer writes
  `<data>/burrow/cli`. `burrow doctor` lists every old directory still present
  and what still uses it.

New tmux sessions are `burrow-*`. A live `suite-*` session is still found,
attached and restored, and a stale one comes back as `burrow-*`.

**MCP server ids were unchanged by 0.8.0; 0.11.0 renames them.** See
[The 0.11.0 rename](#the-0110-rename-mcp-server-ids-config-key-launch-flag).

**Legacy `suite` names still accepted, on purpose:** the `--suite-url` flag
(`--burrow-url` is the documented name, and wins when both are given), the `SUITE_CONVENTIONS.md` file in folders that
already have it, and the `SUITE_CONVENTIONS` export of `src/claude_md.ts`
(an alias of `BURROW_CONVENTIONS`, the same string), which core's agent-host
imports from the installed library.

### The 0.11.0 rename: MCP server ids, config key, launch flag

0.11.0 renames the last names this CLI wrote that still said `suite`. There is
no dual support: every writer writes only the new name, and the first START of
each agent renames what is there.

| Before 0.11.0 | From 0.11.0 | Where |
| --- | --- | --- |
| MCP server id `suite-channel` | `burrow-channel` | `~/.claude.json` local scope, `<folder>/.mcp.json`, `enabledMcpjsonServers` / `disabledMcpjsonServers` in `<folder>/.claude/settings*.json` |
| MCP server id `startup-suite` | `burrow` | the same three places |
| `--dangerously-load-development-channels server:suite-channel` | `server:burrow-channel` | the launch argv, and a restore roster recorded before 0.11.0 |
| config key `suiteUrl` | `burrowUrl` | `~/.config/burrow/agents/*.json`, `~/.config/burrow/config.json`, an agent root's `burrow.json` |
| pane wrapper `$0` `suite-claude-continue` | `burrow-claude-continue` | the `--continue` fallback shell |
| channel entry env `SUITE_URL`, `SUITE_RUNTIME_ID`, `SUITE_TOKEN`, `SUITE_ALLOW_PERMISSION_RELAY` | `BURROW_*` only | the channel entry; the pinned plugin reads `BURROW_*` first |

**Claude Code names every MCP tool `mcp__<server id>__<tool>`, so this renames
every Burrow tool:** `mcp__startup-suite__task_ack` becomes
`mcp__burrow__task_ack`, and `mcp__suite-channel__suite_reply` becomes
`mcp__burrow-channel__suite_reply` (the plugin's own tool names were renamed
separately, in plugin 0.5.0 and CLI 0.21.0: `burrow_reply` and the rest, with
the `suite_*` names kept as deprecated aliases). Anything outside this CLI that names a tool by
its full name has to move at the same restart: subagent `tools:` allowlists,
`permissions` allow-lists, hooks that match tool names, and `CLAUDE.md` text.
Claude Code re-reads subagent files and settings while a session runs, so
editing them before the restart breaks the RUNNING agent's subagents; edit them
with the agent stopped, then start it.

**On a start only.** `burrow claude` renames when no session for the folder is
live, and so does `burrow restore` (it only starts absent sessions). Attaching
to a live agent, `burrow claude -p`, and `burrow claude new` beside a live agent
rename nothing; the last one is refused while the folder still has old names.
Until its start, a folder's old names are read, never written, by status,
doctor and the attach. Other harnesses rename the config key at their own start
(`deepseek`, `codex`, `hermes`, `openclaw`, in the same place as the 0.10.2 file
rename).

**Both names present is refused, not merged.** A local scope, `.mcp.json`,
settings list or config file holding an old name beside its new one stops the
start (exit 7), naming the file and both names, and nothing is renamed: every
place is checked before any changes. Remove one and start again.

**Not renamed by 0.11.0:** user-scope entries (shared by every folder; an old
one is reported by the convergence check, with the command to remove it); the
`--suite-url` flag. The ids the other adapters register move in 0.12.0 (below).

### The 0.12.0 rename: the codex, dsh, Hermes and OpenClaw ids

0.12.0 finishes the rename for every other adapter. Again no dual support.

| Adapter | Before 0.12.0 | From 0.12.0 | What moves it |
| --- | --- | --- | --- |
| codex | `-c mcp_servers.startup-suite.…` / `mcp_servers.suite-channel.…` | `mcp_servers.burrow.…` / `mcp_servers.burrow-channel.…` | nothing persisted: the next `codex app-server` start |
| dsh | `.dsh/burrow.patch.yml` `serverName: startup-suite` | `serverName: burrow` | regenerated on every start |
| Hermes | `mcp_servers.startup-suite`, plugin `startup-suite-platform`, `mcp-tokens/startup-suite-platform.runtime-token` | `mcp_servers.burrow`, `burrow-platform`, `mcp-tokens/burrow-platform.runtime-token` | moved on the next `burrow hermes` start (stamp path), before the channel installer |
| OpenClaw | plugin `startup-suite-channel-plugin`, channel `startup-suite` | `burrow-channel-plugin`, `burrow` | **refused** on start, not moved (exit 7); the message prints the `openclaw` commands that clear them |

An attach to a running agent changes nothing and refuses nothing new; the
move or refusal waits for its next start. Old beside new in one Hermes place
is refused (exit 7) with nothing moved. Tool names change for codex and dsh
agents the same way they did for Claude (`mcp__burrow__…`). The channel tool
names moved later, in 0.21.0: `burrow_reply` and the rest, with `suite_reply`
and the other old names kept as deprecated aliases.

### The 0.20.0 rename: the Hermes platform key

burrow-channel-hermes v0.5.0 registers the gateway platform as `burrow` (the
legacy key was `startup_suite`), so a Hermes agent reads `Source: Burrow`,
`Platform: burrow` and "No home channel is set for Burrow". Hermes keys
durable state on that name, so the next `burrow hermes` START moves a home
that holds it, inside the same snapshot-and-restore transaction as the 0.12.0
moves, and never under a running agent (an attach moves nothing and says so):

| Where | Before | From 0.20.0 | How |
| --- | --- | --- | --- |
| config.yaml | `platform_toolsets.startup_suite` | `platform_toolsets.burrow` | `hermes config set` the old value under the new key, then `hermes config unset` the old one |
| config.yaml | `platforms.startup_suite` (the `/sethome` home channel, its `platform` included) | `platforms.burrow` | the same |
| `.env` | `STARTUP_SUITE_HOME_CHANNEL` (`_THREAD_ID`, `_NAME`), if present | `BURROW_HOME_CHANNEL` (...) | in place, other lines kept |
| state.db, `sessions/sessions.json`, `cron/jobs.json` | routes, sessions and cron targets keyed `startup_suite` | keyed `burrow` | the plugin's own `python -m hermes_burrow_channel.platform_rename`, with Hermes's interpreter, LAST (after the installer) |

A home is on the old key when it holds any of those config or `.env` names,
or when its installed plugin is a pre-v0.5.0 build (the tree holds
`hermes_suite_channel`). Old beside new is refused (exit 7) with nothing
moved. If the session move refuses (a gateway is running for the home, or a
moved key already exists) or fails, the start fails and the home is put back
as it was; the session move is one state.db transaction, so it never leaves
state half-moved. Without the move every chat would start a fresh session.

**The repo is `burrow-cli`; it was `suite-cli` before 0.9.0.** GitHub
redirects the old name after a repo rename, but nothing here relies on that:
the installer, the tarball download and `burrow update` ask `burrow-cli` first
and `suite-cli` only when that answers 404, so the same code works before the
rename and after it. `BURROW_CLI_REPO` names one repo, with no fallback. The
GitHub org is `GetBurrowing` (the default from 0.12.1; it was renamed in
place); `BURROW_GITHUB_OWNER` overrides it.

## Versioning

`package.json` holds the version, and it is the only place it lives —
`burrow --version`, the POSIX launcher and `install.sh`'s banner all read it.

**Bump it in the same PR as the change**, and add the `CHANGELOG.md` entry in
that same PR. Someone running an installed CLI answers "is there anything new
since mine?" by comparing `burrow --version` against the changelog; a change that
ships without a bump is invisible to them, and a bump without an entry tells
them something moved but not what.

Minor for a new capability or a changed default, patch for a fix that changes no
behaviour anyone relied on. A test asserts the changelog's newest heading equals
the shipped version, so the two cannot drift apart silently.

## Credentials and config

Credentials are **pasted in**: you click Federate in the Burrow UI and paste the
values at the prompt. There is deliberately no device-code or `burrow login`
flow yet — it is deferred, and when it lands it becomes another provider behind
the same credential store, changing nothing else.

Nothing you paste is echoed. The token confirmation is a character count
(`set, 44 chars`) and never a prefix or a last-four tail: a tail is still a
partial echo, and a count already answers the only question you have.

Each agent folder's connection is a file pair under the user config dir,
**outside the agent folder**. That dir is `~/.config/burrow` (or
`$XDG_CONFIG_HOME/burrow`); a host set up before 0.9.0 has its old
`~/.config/suite` records moved there once (see [Compatibility](#compatibility)):

* `agents/<key>.json` holds the folder, the Burrow URL, the runtime id and the
  **names** of any extra headers. **It never holds a secret value** — a test
  asserts the serialised bytes contain neither the token nor any header value.
* `agents/<key>.credentials.json`, mode 600, holds the token and header values,
  so every harness verb can reuse them without asking again.

`<key>` is the folder's basename plus a digest of its canonical path, the same
rule tmux session names use. `config.json` keeps the machine-level settings
(session naming, telemetry). Its connection fields, and `credentials.json`,
are what 0.7.0 and earlier wrote; they are the legacy connection, read only for
reporting, never written, deleted or used to wire a folder. With
`burrow init --token-from-env VAR`, only the variable name is saved and the
token is not written to disk.

Writes default to **user scope**. If a write would land inside a git
repository, `burrow` asks `git check-ignore` and **refuses** — non-zero exit, a
message naming the path — unless the path is ignored. Refusal rather than a
warning, because a warned-then-written credential file is a committed one.

## Persistent sessions

Agents run inside `tmux`, so closing the terminal does not kill the agent. An
agent that dies with its terminal stops mid-task, and from Burrow's side that is
indistinguishable from an agent that is merely slow.

**The backend is tmux specifically.** There is no multiplexer abstraction and
no `screen`/`zellij` backend: a second implementation is what would earn an
interface, and one implementation behind one is just indirection.

### Session naming — per working directory

The session name is `burrow-<directory name>-<8 hex of sha256 of the absolute
path>`, e.g. `burrow-ledger-3f2a91c0`. Two requirements decide this:

* **`burrow claude` twice from the same place must find the same session.** The
  name is a pure function of the resolved absolute path, so nothing has to be
  remembered, looked up, or kept in sync with a state file that can drift.
* **Two projects must not collide.** The digest is of the absolute path, so
  `~/a/ledger` and `~/b/ledger` share the readable half and differ in the half
  that identifies them.

**A session started before 0.9 keeps its `suite-` name until it next
restarts.** Every launch verb looks for that `suite-` twin when no `burrow-`
session exists and attaches to it rather than starting a second agent beside
it, and `burrow status`, `burrow watch` and `burrow restore` list both
prefixes. Renaming a live session would break every outside reference to it
(keepalive scripts, a hand-written watchdog, `tmux attach -t`), so 0.9 never
does. When a recorded `suite-` agent is dead, `burrow restore` relaunches it as
`burrow-` and rewrites its roster entry in the same write. The one exception is
an entry that runs a dev checkout's `cli.ts`, which keeps its recorded name.
The watcher's own fallback session (`burrow-watch`, or `suite-watch` on a host
not yet swapped) is never treated as an agent.

The two alternatives were rejected on that second requirement.
**Per runtime id** gives one box one session, so the second project silently
attaches to the first project's agent — a collision that presents as a
successful re-attach. It is still available as `sessionNaming: "runtime"` in
the config, because it is the right rule for a box that genuinely runs one
agent. **An explicit name only** would be correct but requires the user to
remember it, and a forgotten name means a second agent rather than an error.
`--session NAME` therefore exists as a per-invocation override for the user who
wants two agents in one directory, and is not persisted.

Names are sanitised to `[A-Za-z0-9_-]`. tmux addresses panes as
`session:window.pane`, so a `.` or `:` in a session name makes `-t <name>`
ambiguous. Sanitising cannot merge two projects, because the discriminating
half of the name is a hash of the *unsanitised* path.

### What "already exists" means

<a id="what-already-exists-means"></a>

"A session already exists" is **not** the question `tmux has-session` answers.
It answers "is there a session with this name", which stays true long after the
agent inside it has died. `burrow` treats a session as existing-and-usable only
when an **agent process is running inside it** — anything else is a name, not an
agent.

So `burrow claude` resolves to exactly one of three outcomes:

| Detected | What `burrow claude` does |
| --- | --- |
| **live** | Attaches. Same agent, same history, nothing restarted |
| **stale** | **Names it on stdout, kills that one session by name, starts a fresh agent.** Never a silent attach |
| **none** | Creates the session detached, then attaches |

**A stale session is recycled, not adopted and not ignored.** Adopting it
presents a dead agent as a healthy one: you get a shell prompt, Burrow gets
nothing, and nothing anywhere says why. Ignoring it and picking a different
name breaks the one property the naming rule exists to provide — one context,
one session. The kill is `tmux kill-session -t <name>`, scoped to that single
name; `kill-server` is never used anywhere in this tool, because it would take
down every other agent on the box.

### Scrolling: sessions are created with mouse mode on

A session `burrow` creates gets `mouse on`, **scoped to that session** — never
`-g`, because a global set would reach tmux sessions this CLI never created.

Without it, tmux translates a wheel event inside a full-screen application into
**arrow keys**, so scrolling an agent walks its input history instead of its
scrollback and the agent reports something like *"scroll wheel is sending arrow
keys — use PgUp/PgDn to scroll"*. With mouse mode on, the wheel reaches the
pane's scrollback.

The trade, stated because it is the reason not to do this blindly: mouse mode
also routes click-drag to tmux's selection rather than the terminal's, so a
native selection needs the terminal's override modifier held down — **Option**
on macOS, **Shift** elsewhere.

Only *new* sessions are configured. Reattaching never re-configures a session
you are already working in. To change one that already exists, or to undo it:

```sh
tmux set-option -t <session> mouse on    # or: off
```

### Three states, not two

`burrow` reports **live**, **stale**, or **none** for a session:

| State | Meaning |
| --- | --- |
| `live` | The session exists and an agent process is running inside it |
| `stale` | The session exists and its shell is alive, but the agent is gone |
| `none` | No session by that name |

**`tmux has-session` cannot tell live from stale**, and that is the whole
problem. A tmux session routinely outlives the process it was created for: the
agent exits, the pane's shell remains, and `has-session` answers yes forever.
Attaching to that corpse is worse than starting fresh, because it looks like a
live agent — you see a prompt, Burrow sees nothing, and nothing says why.

So detection lists panes (`tmux list-panes -a -F` with `#{pane_pid}` and
`#{pane_current_command}`) and **walks the pane's process descendants**. The
agent is normally a *child* of the pane's shell, so checking the pane command
alone would call every live session stale. Both the executable name and the
words of the command line are matched, because Claude Code appears as
`comm=claude` when installed as a binary and as `node …/claude` when installed
as a JS entrypoint.

### Quoting

Arguments are handed to `tmux new-session -d -s <name> <cmd> <arg>…` as
**separate argv elements**, never folded into one shell string — folding means
re-quoting for a shell that then re-splits, which is exactly how an argument
containing a space or a quote gets corrupted. The composition is a pure
function, tested against arguments containing spaces, single and double quotes,
`$VAR`, a leading `-`, backslashes and embedded newlines, and separately round
tripped through a real tmux to prove the process in the pane receives them byte
for byte. One audited single-quote escaper exists for the display-only case.

### No secret is ever a tmux argument

A command line is world-readable through `ps`, and a `tmux new-session` command
line stays in the process table for the life of the agent. Credentials reach
Claude through the MCP config written by `burrow claude`. The composed argv is
checked against the credential store before it is run, and `send-keys` is never
used — typing a secret into a live shell would add its history to the exposure.

### Inside tmux — `$TMUX` is set

<a id="inside-tmux"></a>

Running `burrow claude` from inside a tmux pane must not put tmux inside tmux.
`burrow` reads `$TMUX`, and when it is set it **switches the current client** to
the target session (`tmux switch-client -t <name>`) instead of attaching. A
nested attach produces a session you cannot detach from without thinking about
which prefix key you are talking to, and it is the shape people accidentally
create when a wrapper ignores the variable.

Where switching is not possible, `burrow` **refuses with a non-zero exit and
names the command to run instead**. It never quietly produces a nested session:
the two failure modes here are "nothing happens" and "something confusing
happens", and a refusal that says what to do is neither.

### When tmux is absent

<a id="when-tmux-is-absent"></a>

`burrow` runs the agent **directly**, and prints a warning on stderr saying, in
words, that the session will die with this terminal and naming the install
command for this platform.

**The fallback is never silent.** A silent one would reproduce exactly the
failure this feature exists to prevent — an agent that vanishes with its
terminal, which from Burrow's side is indistinguishable from an agent that is
merely slow. `burrow init` also offers to install tmux, and `burrow doctor` fails
the tmux check with a runnable remedy, so a box in this state announces itself
three separate times.

## `burrow update`

`burrow update` replaces this install with the latest published CLI. It does that
by **re-running `install.sh`** — the same script the cold-start
`curl … | sh` runs — rather than fetching and unpacking a tarball itself. One
install path, not two: a second mechanism is a second thing to keep true, and
the half that drifts is always the one nobody runs on a fresh machine. Staging
before the move, never leaving a partial file at the destination, no sudo, and
naming the version it is about to replace are all inherited rather than
reimplemented.

It prints the installer URL **before** it fetches anything — the same
`NOTHING SILENT` rule the `claude` wrapper carries. A command that pipes a
remote script into a shell should say so first.

The installer's own `replace 0.1.0 with 0.2.0? [y/N]` prompt is **not**
auto-answered. That prompt exists to stop a silent overwrite, and an update that
answers it for you defeats it; the installer inherits your terminal and you
answer it directly.

`BURROW_CLI_REF` (or the older `SUITE_CLI_REF`) selects a branch, tag or commit instead of `main`. Both halves —
the URL the installer is fetched from *and* the ref exported into its
environment — come from that one value. This matters more than it looks:
`install.sh` **defaults the ref to `main` and infers nothing from the
URL it was downloaded from**, so fetching a tag's installer without exporting
the ref installs `main` and prints a perfectly successful-looking install of the
wrong thing. A ref containing anything other than letters, digits, `.`, `_`,
`-`, `/` is refused by name rather than quoted and hoped for.

A tag works as a ref from 0.9.0, bare (`v0.9.0`) or full (`refs/tags/v0.9.0`).
A bare name is tried as a branch first and as a tag on a 404, so a branch still
wins over a tag of the same name; a SHA or a full `refs/...` ref is fetched as
given. The repo is `burrow-cli`; its pre-0.9.0 name is tried only when
`burrow-cli` answers 404 (see [Compatibility](#compatibility)).

Update needs `curl` or `wget`, plus `tar` and `sh`. A missing one is named up
front, before the announcement, rather than surfacing as broken-pipe noise three
commands later.

## `burrow claude`

`burrow claude [...]` runs
`claude --dangerously-load-development-channels server:burrow-channel
--dangerously-skip-permissions --continue <your args>`
inside the session for this directory. Channel plugins must be on Anthropic's
allowlist to load normally; until this one is approved every session needs that
flag, and the wrapper injects it so that when it is approved the flag
disappears from one place and nobody's muscle memory changes.

The other two are what make an agent a **participant** rather than a prompt:

* `--dangerously-skip-permissions` — a Burrow runtime is unattended. Without it
  the agent stops on the first tool-call prompt and waits for somebody who is
  not there, and the task reads as hung when it is only asking a question.
* `--continue` — without it every launch is a cold session, so re-attaching to
  a runtime throws away everything it knew. In a directory with no prior
  conversation it simply starts a fresh one, so it is always safe to pass.

`--continue` stands down if you choose a session yourself — `--resume`, `-r`,
`-c`, `--from-pr` or `--teleport` — because handing Claude two session
instructions is how you get the wrong one. Neither flag is added twice if you
pass it. Passthrough is otherwise unchanged and still total.

* **live** → attach. **none** → create detached, then attach. `Ctrl-b d`, or
  closing the terminal, leaves the agent running; `burrow claude` again
  re-attaches to the *same* session.
* **stale** → **recycled, out loud.** The dead session is named on stdout, then
  killed by name (`kill-session -t`, never `kill-server`) and a fresh agent
  starts. Silently attaching would present a dead agent as a healthy one.
* `burrow claude new [...]` is the **one** explicit way to force a second
  session; it picks the next free name (`…-2`, `…-3`) rather than colliding.
* The child's exit code is `burrow`'s exit code, and the attach path keeps the
  real TTY.

### `-p` bypasses tmux — a decision, not an accident

`burrow claude -p '…'` **execs Claude directly and never touches tmux**, not even
to detect session state. `-p` is a one-shot scripted call whose output the
caller captures: forcing it through an interactive attach would hide its stdout
inside a pane, hand it a terminal it does not want, and leave a session behind
for a process that had nothing to persist. There is no session to keep alive,
so there is nothing for tmux to buy. `--print` is treated identically, including
after `--`, because that is how Claude itself reads it.

### Passthrough is total

The wrapper parses the verb `new` and a single leading `--`, and nothing else.
Every other argument reaches Claude **verbatim and in order**, after the
injected flag — `--resume`, `--version`, `-p`, and arguments that look like
flags a wrapper might want to own. Nothing goes near a shell, so `$HOME`,
quotes and spaces are literal bytes. Tests assert the exact delivered argv for
each of those cases. `burrow claude -- new` is how you send the literal word
`new` to Claude.

### Two agents on one machine

Two runtimes on the same box, each wanting its own persistent session, is what
`--session` is for:

```
burrow claude --session brosnan
burrow claude --session moore
```

Each name resolves to its own tmux session, from the same directory, and each
re-attaches to its own agent on the next run. It is the **one** option the
wrapper parses; everything else still passes through verbatim, and after a `--`
even `--session` belongs to Claude again.

`sessionNaming: "runtime"` in `config.json` names the session after the runtime
id of the folder's own record. Two folders federated as different runtimes get
different sessions. Two `--session`-less runs in ONE folder still resolve to the
same session, so `--session` remains the way to run two agents in one directory.

### The first-run notice

On the **first run on a machine only**, `burrow claude` prints one line saying it
is loading a development channel plugin that is not yet on Anthropic's
allowlist and is skipping permission checks — a `!` in yellow, the sentence at default weight, a blank line, and
silence on every run after that. No box and no border: a box is recurring chrome
that reads as a permanent banner, and this is something that happened once, not
something that lives there. It is deliberate rather than noise — **a wrapper
that silently hides a flag containing the word "dangerously" trains you not to
look at the next one.** The seen-flag is stored in
`~/.config/burrow/state.json`, never in a repository.

## MCP registration

`burrow claude` writes both MCP entries with `claude mcp add` rather than editing
`.mcp.json` by hand — the file format is Claude Code's to change. They are
registered at **local scope** (`-s local`, passed explicitly), run from the
agent directory: private to that directory, stored in `~/.claude.json` under
its key (or under the enclosing git work tree's root, if it is inside one), and
never written into the directory itself.

**Not user scope.** User scope is one entry for every Claude on the machine, so
before 0.5.0 installing a second agent silently re-pointed the first at the
second one's Burrow and runtime. **Not project scope** (`.mcp.json`) either:
that puts the token inside the agent directory, where a repository can commit
it, and each server then needs approving. A user-scope entry left by an older
`burrow init` is **left alone** — another agent directory may still be running
on it — and the wiring warns when it names a different runtime; this directory's
local entry takes precedence here regardless.

Being written is not being connected, so after writing an entry the wiring health-checks
with `claude mcp list` and requires both `burrow-channel` and `burrow` to
report connected. A status line it cannot parse is a **failure that prints the
raw line**, never a green result on an assumption.

### `${ENV_VAR}` interpolation — measured, not guessed

Tested against Claude Code 2.1.228 with a stub stdio server that recorded its
own environment:

* `claude mcp add x -e K='${V}'` stores the **literal** `${V}` in the config.
* If `V` **is** set when `claude` launches, the server receives the **expanded**
  value. Interpolation is real, and it happens at spawn time.
* If `V` is **not** set, the server receives the literal string `${V}` — not an
  empty value, and not an error.

That last case decides the default. An env reference that quietly hands
`${SUITE_TOKEN}` to the channel as a bearer token produces a session that
authenticates with garbage and names no cause. So the **default is an inline
value at local scope** (in the mode-600 `~/.claude.json`), and the reference form is opt-in for operators keeping
secrets in a manager: `burrow init --token-from-env BURROW_TOKEN`, which then
requires that variable to be exported wherever `claude` is launched.

## Language

TypeScript on [bun](https://bun.sh). `bun` is already a hard dependency of the
Burrow channel plugin, so it adds no new requirement, and the prompt loops, JSON
parsing and `tmux` argument composition are meaningfully safer there than in
shell.

`install.sh` is the exception and is deliberately **POSIX `sh`**: it runs via
`curl … | sh` before anything is installed on the machine, including `bun`.

## Development

```sh
bun install
bun test          # bun:test
bun run lint      # shellcheck install.sh bin/burrow.template
bun run typecheck # tsc --noEmit
```

CI runs the same three on **macOS and Linux**, and **installs a real `tmux` on
both** rather than stubbing it. A stubbed tmux cannot prove that a process
outlived its parent, so a runner without one would skip the only tests that
matter and still go green. Absence of tmux is therefore a test **failure**, not
a skip.

### The two harnesses

**`test/clean-env/fixture.ts` — a scratch machine.** Each test gets its own
`HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and a `PATH` containing nothing but
the stubs it asked for. On any real box `bun`, `tmux`, the plugin and both MCP
entries already exist, so `init` and `doctor` would pass there without
executing a single install path or rendering a single failure. The `init` and
`doctor` suites share this one fixture: two hand-rolled copies of "a machine
without bun" drift, and the copy that drifts is the one that stops testing
anything.

**`test/persistence/parent-severing.test.ts` — the persistence proof.** The
claim is not that a session exists; it is that **the agent survives the
terminal that started it**. So the test starts an agent through the shipped CLI
**from a child shell**, records the pid of the process inside the pane,
**kills that parent shell** (SIGHUP, as a closing terminal delivers, then
SIGKILL as a backstop), and then from a **new shell** asserts the *same pid* is
still running and that `burrow claude` re-attaches to the same session. It also
asserts the parent really died, and finishes by killing the agent to prove the
liveness probe can report death at all.

`Ctrl-b d` is deliberately *not* what is tested: a detach is a cooperative
gesture from a process that is still running, which is the opposite of the
event being claimed. Starting and re-attaching within one shell proves nothing
either.

Hygiene, because this runs on shared machines: a private `$TMUX_TMPDIR` so no
session belonging to anyone else is even visible; only sessions the harness
created are killed, by name, one at a time; **never `kill-server` and never a
pattern kill**; and every signal goes to a numeric pid the harness itself
spawned, re-checked with `ps -p` immediately before the signal.

### What the tests do not prove

Read this before citing a green suite as evidence of a cold start:

* A scratch `HOME` **cannot prove a real `bun` install** on a machine that never
  had bun. The `bun` on the fixture's `PATH` is a shell script that prints a
  version.
* A scratch `HOME` **cannot prove a real network clone** of the channel plugin,
  or a real dependency resolution. The `git` stub creates the directory a clone
  would have left behind.
* A scratch `HOME` **cannot prove `unzip`- or `claude`-absence** either. Both
  are decided by a `PATH` lookup, and the fixture's `PATH` is curated: it proves
  the guard fires for a tool the fixture withheld, not that the tool is absent
  from the machine. **Only a container (or a genuinely fresh box) can prove
  that** — which is how the missing-`unzip` bug was found in the first place.

What those tests do prove is that the code **takes** the clone and install
paths, in order, with the right arguments, cwd and scope, on a machine where
the tool is genuinely absent. A real cold start needs a container or a
genuinely fresh machine and is out of scope for a unit suite. The tests that
depend on a stub for something real are marked in-source with
`STUBBED_NOT_PROVEN` — grep for it.

The persistence test has its own honest limit: the agent is a long-lived stub
named `claude`, not Claude Code, so it needs no credentials and runs in
seconds. What is under test there is the **process topology** — whether the
pane process outlives the shell that launched it — which does not depend on
what the pane process is.

### Typography

Where this README is rendered on a hosted page, code is set in **JetBrains
Mono**, the same face the CLI's own output is designed against, so the page you
read and the terminal you paste into look like one product rather than two.

Every example value in this repository is invented —
`https://suite.example.invalid`,
`runtime_00000000-0000-0000-0000-000000000000`. Header names are
operator-specific: none are hardcoded, and whatever fronts your deployment is
asked for at `burrow init` time.

## Licence

MIT. See [LICENSE](LICENSE).
