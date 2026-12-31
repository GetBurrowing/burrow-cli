# Changelog

Notable changes to the `burrow` CLI (named `suite` before 0.8.0). Newest first.

The version in `package.json` is the single source of truth — `burrow --version`,
the POSIX launcher and `install.sh`'s banner all read it. **Bump it in the same
PR as the change**, so that an installed CLI's version answers the only question
that matters in the field: is this one newer than what I had?

Minor for a new capability or a changed default; patch for a fix that changes no
behaviour anyone was relying on.

## 0.33.5

**The Claude Code channel plugin is pinned at 0.5.2** (core task 01a2caea). A
patch: the permission relay stays off, and nothing changes while it is.

`CLAUDE_CODE_CHANNEL_REF` is `618920e3d3e35977441f2f685b4f80c1c1dfb646` (was
`6ea49cdaa8d62d2ef9fec768fb362233f180c1c4`).

- With the relay switched on by hand, an agent's permission requests go only to
  a space that is not shared with another Burrow install. Before, they went to
  the space the agent was last addressed in, so another company could read them
  in a shared channel.
- A `yes` or `no` from another install is never taken as an answer to one.
- **A running agent keeps the plugin it started with. Restart it** to pick this
  up: `burrow claude` moves the checkout to the pin at the next start.
- Until the Burrow install is updated as well, do not combine the relay with the
  channel setting "People and agents".

## 0.33.3

**An unattended agent gets past Claude Code 2.1.354's "Try the new fullscreen
renderer?" question** (core task 01a2b81c). A patch: no other screen is
answered differently.

Before, `burrow claude` did not know the question, waited 60 s for the input
box and gave up, and the agent was restarted, on each of its first starts.

- **The answer declines.** The cursor starts on `1. Yes, try it`; the launcher
  sends Down, then Enter only once the cursor is on `2. Not now`. Enter is never
  sent with the cursor on `Yes`, which would relaunch Claude Code in the
  fullscreen renderer and change what every later screen check reads. With the
  cursor on anything else, no key is sent.
- Declining changes no setting. Claude Code itself records that the question
  was shown (`fullscreenUpsellSeenCount` in `.claude.json`); the launcher does
  not write that key.
- Only the exact text is answered, as for every other launch dialog. A
  reworded title or a missing option is left unanswered and reported as
  `unknown_dialog`.
- To pick it up: update the CLI and restart the agent.

## 0.33.1

**A Codex agent has Burrow's tools from its first turn.** Codex answers
`thread/start` and `thread/resume` before its MCP servers are connected, and a
turn begun then has none of their tools: a tool Codex loads on demand "is not a
function", and a model Codex doesn't know got a request without them.

- `burrow codex` waits, before the first turn of each thread since it started,
  until Codex reports `burrow` and `burrow-channel` as started or failed
  (`mcpServer/startupStatus/updated`), for ten seconds at most. Then the turn
  starts as before. One log line says how long it waited, or which server it went
  on without.
- An older Codex names no thread in that report; it then counts for every thread.
  One that never reports costs a single wait per run of the bridge.

## 0.33.0

**A failed Codex turn posts one fixed line and logs the raw error locally; it
no longer posts the error text.** A minor: what a space sees on a failure
changes.

- A `burrow codex` turn that fails, or never starts, posts "Something went
  wrong and I couldn't finish that. Please try again in a few minutes." once,
  as the agent. Before, it posted Codex's error verbatim (relay URL, request
  id, gateway JSON).
- The raw error, with `codexErrorInfo` and `additionalDetails`, goes to the
  bridge's stderr log as `<space>: turn <id> failed: ...`, redacted (the
  runtime token by value, plus credential shapes); the URL and request id stay.
  Codex's `error` notifications are logged through the same redactor.
- A turn that completes with no agent output still posts nothing.
- New opt-in live test against a stub Responses endpoint:
  `BURROW_CODEX_RELAY_FAILURE_BIN=<path to codex> bun test test/codex_relay_failure_live.test.ts`.

## 0.32.0

**`burrow pi` can run a Gemini model over Google's own API.** A minor: nothing
changes until an agent host asks for it.

- **`--api google-generative-ai`**, or `OPENAI_COMPATIBLE_API` in the agent's
  env file. The default is `openai-completions`, whose generated files, argv
  and env are byte for byte what 0.31.1 wrote. Any other value exits 2.
- Google's own API rather than its OpenAI-compatible endpoint, because the
  engine (pi 1.7.0) loses Gemini's thought signatures there.
- On this wire Burrow's tools are `deferred`: the model loads one with
  `tool_search` when it needs it. No posting tool can be found that way.
- The bridge drops the engine's `x-goog-api-key`, `x-goog-api-client` and any
  `key` query parameter. Its own Bearer key is the only credential sent.
- Each request asks for at most 16,384 output tokens, and medium thinking where
  the engine can name a level. It cannot for `gemini-helium`, which runs at
  Google's default. `minimal` and `xhigh` are never sent.
- An answer that runs into the output limit is posted with "My answer was cut
  off before I finished it." A cut-off tool call never runs, and three in a row
  end the turn with that line.
- A failed turn on this wire says "I can't reach my model right now."; the
  provider's own error goes to the log only. A stream that ends early counts as
  a failed turn, after the engine's retries.
- The endpoint has 600 s to answer on this wire, up from 120 s.
- Tests run the real engine, so `pi-coding-agent` 1.7.0 is now a dev
  dependency. Installs do not get it.

## 0.31.1

**An unattended agent gets past Claude Code 2.1.354's launch screens again,
and a signed-out one is reported as signed out.** A patch: nothing changes on
older versions of Claude Code, whose wordings are all still recognised.

Claude Code 2.1.354 reworded screens this CLI matches word for word, so nobody
answered its launch dialogs and an agent with no login read `ready`.

- **Launch dialogs**: the new lower-case footer (`enter to confirm · esc to
  cancel`) and the new "Trust this folder?" text are answered with the same
  keys as before, under the same checks. The folder must be the one the agent
  was launched in, the key must be the agent's own, and the channel list must
  be exactly ours. The trust text is recognised in both forms: with its URL
  (tmux 3.3a) and as a bare "Learn more" hyperlink (tmux 3.4 and later).
- **"New MCP server found in this project"**: 2.1.354 ends it with `esc to
  reject`, and shows it even with `--dangerously-skip-permissions`. It is
  answered as before: continue without the server.
- **Sign-in screens**: the new signed-out line, login-method options and
  sign-in URL screen (`https://claude.ai/oauth/authorize?`) are recognised.
  They are still never answered.
- **First-run security notes**: the prompt without its ellipsis is recognised.
- The development-channels text, the startup 401 notice and the failed-turn
  error for a bad API key are unchanged in 2.1.354.
- To pick it up: update the CLI and restart the agent.

## 0.31.0

**A run under a throwaway HOME can no longer replace the machine's real
watcher, and agents on Burrow credits get past Claude Code's key prompt.**
Minor: `burrow status` gains a field and `restore` gains a repair.

- **A foreign-HOME run never loads into the real launchd/systemd domain**
  (#85). A test run on a Mac re-registered the real `burrow-watch` launch job
  from a plist rendered under a temporary HOME. When that folder was deleted,
  every remote terminal on the machine went off until the job was loaded again
  by hand. The supervisor and the migration now refuse to load a watchdog
  rendered under a HOME that is not this uid's account home, read from the
  user database.
- **`burrow restore` reloads a drifted watcher, and `burrow doctor` reports
  it** (#85): when the loaded `burrow-watch` is not the unit on disk.
- **`burrow status` says when the watcher is down** (#85). With remote
  terminal on by default and no watcher running, it prints
  `remote terminal off: watcher not running` and carries a `remote_terminal`
  field.
- **The "use this API key?" prompt is answered for any key of ours, not only
  `sk-ant-` keys** (#87). Claude Code 2.1.295 shows every key as `sk-ant-...`
  plus its last 20 characters, whatever its real prefix. An agent started with
  a Burrow credits key sat at that prompt for ever. The prompt is still
  answered only when the masked text equals the mask of the agent's own key.
- Test fixtures hold their event loop open with a timer (#86). bun 1.5 exits
  13 on an unsettled top-level await, which had turned main red with no code
  change. No CLI behaviour changes.
- To pick it up: update the CLI and run `burrow restore` once on each machine.

## 0.30.7

**The channel is pinned to burrow-channel-hermes 0.7.4** (`HERMES_CHANNEL_REF`
e2564254, PR #21). A patch: no CLI behaviour changes.

- **Three recoverable refusals in a row no longer pause every Burrow tool.**
  Hermes counts every tool result flagged as an error as a strike on its
  circuit breaker and pauses every Burrow tool for 60 seconds after three in a
  row. Burrow's recoverable refusals were counted that way: an agent polling
  `stage_list` while its plan waited for review got `no_current_plan` three
  times and lost all of Burrow for a minute. The channel's bridge now relays a
  recoverable refusal as an ordinary result, its text unchanged, so the model
  still reads the code and suggestion. Non-recoverable refusals and real
  failures are still errors. Trade-off: Hermes's own error accounting no
  longer sees recoverable refusals.
- To pick it up: update the CLI, run `burrow hermes` in the agent's folder
  again, and start a new session (`/new`) in each open conversation.

## 0.30.6

**The channel is pinned to burrow-channel-hermes 0.7.3** (`HERMES_CHANNEL_REF`
ba9d0824, PR #20). A patch: no CLI behaviour changes.

- **A task-router dispatch is answered with a receipt.** The channel now tells
  core whether a dispatch reached the agent (`execution.received`) or was
  dropped and why (`execution.delivery_rejected`: duplicate, self-authored,
  no content, or a handler error), so a stalled task shows whether the runtime
  ever got it. Ids only, never message text. Against a core that does not
  accept these events, behaviour is otherwise as 0.7.2.
- To pick it up: update the CLI, run `burrow hermes` in the agent's folder
  again, and start a new session (`/new`) in each open conversation.

## 0.30.5

**The channel is pinned to burrow-channel-hermes 0.7.2** (`HERMES_CHANNEL_REF`
db58ba80, PR #19). A patch: no CLI behaviour changes.

- **The task router's second copy of a dispatch is no longer refused.** Core
  delivers a task dispatch directly and also posts it in the task's own space;
  0.7.1 still marked the posted copy as untrusted. It is now a work
  instruction too, and the agent gets one turn per dispatch, not two.
- To pick it up: update the CLI, run `burrow hermes` in the agent's folder
  again, and start a new session (`/new`) in each open conversation.

## 0.30.4

**The channel is pinned to burrow-channel-hermes 0.7.1** (`HERMES_CHANNEL_REF`
b4ce52dc, PR #18). A patch: no CLI behaviour changes.

- **A Hermes agent no longer refuses work Burrow assigns it.** The channel
  wrapped every Burrow event that was not the owner's own chat message as
  untrusted content, task-router dispatches included, and the model refused
  them. Task-router, meeting scribe, triage and intent, role and scheduled
  dispatches now reach the model as work instructions. Chat from anyone who
  is not a trusted owner is still wrapped.
- **To pick it up:** update the CLI, run `burrow hermes` in the agent's folder
  again, and start a new session (`/new`) in each open conversation; Hermes
  keeps the channel's hint in the session's stored system prompt.

## 0.30.3

**The channel is pinned to burrow-channel-hermes 0.7.0** (`HERMES_CHANNEL_REF`
96d37dcf, PR #17). A patch: no CLI behaviour changes.

- Tool progress ("📖 Reading notes.txt", "💻 terminal: npm test") shows as one
  temporary step line in the turn's bubble, each step replacing the last,
  instead of a permanent message per step. Hermes's config is not changed.
- A half-answer from a turn that stopped is posted once, with
  "_Stopped before finishing._" after it.
- A finished or still-running background-task notice is a temporary step. A
  failed one is one persisted two-line message without the output tail or
  traceback. If a job outlives its turn, the agent's own reply can still quote
  its output.
- With streaming on, each part of an answer split by a tool call is persisted
  as its own message, in order, not only the last part.
- The channel tells steps from answers by reading private Hermes internals
  (listed in its 0.7.0 CHANGELOG), so every Hermes pin bump must re-run its
  drift guards.
- Its install.sh, uninstall.sh and burrow_client.py are byte-identical to
  0.6.1's, and no gateway.log line `burrow status` folds changed.

## 0.30.2

**The channel is pinned to burrow-channel-hermes 0.6.1** (`HERMES_CHANNEL_REF`
6b7a2f1f, PR #16). A patch: no CLI behaviour changes.

- With 0.6.1 the trusted owner can answer a dangerous-command approval prompt
  from Burrow in a joined Hermes: `/approve` approves once, `/deny` refuses.
  Session-wide and permanent approvals are refused.
- If you turned approvals off while waiting for this, restore them:
  `hermes config set approvals.mode smart`, then `hermes gateway restart`.
- Its install.sh, uninstall.sh and burrow_client.py are byte-identical to
  0.6.0's, and no gateway.log line `burrow status` folds changed.

## 0.30.1

**The channel is pinned to burrow-channel-hermes 0.6.0** (`HERMES_CHANNEL_REF`
01fc729d, PR #15). A patch: no CLI behaviour changes.

- With 0.6.0 a trusted owner can run `/new`, `/reset` and `/model` from Burrow
  in a joined Hermes (`/new` asks to confirm in chat). 0.30.0's `--join` already
  writes the owner into `BURROW_TRUSTED_USER_IDS`; until this pin, the installed
  channel (0.5.2) ignored those commands.
- Its install.sh, uninstall.sh and burrow_client.py are byte-identical to
  0.5.2's, and no gateway.log line `burrow status` folds changed.

## 0.30.0

**`burrow hermes --join` trusts the runtime's owner.** A new capability, so a
minor bump.

- The join asks core `GET /api/runtime/self` with the runtime token as the
  bearer (5 s, no redirects) and unions the owner's Burrow user id into
  `BURROW_TRUSTED_USER_IDS` in `$HERMES_HOME/.env` (0600), keeping every id
  already there, or the legacy `SUITE_TRUSTED_USER_IDS` ids when only that is
  set. Only the BURROW_ name is written. The receipt lists the name, never
  the value.
- When the owner cannot be read the join still succeeds, writes no line,
  prints one stderr line, and the json carries `owner_trusted: false` and
  `owner_trust_reason` (`not_deployed` on a 404 from a core without the
  route, `no_owner`, `unauthorized`, `unreachable`, `bad_shape`,
  `token_unavailable`, `env_value_unwritable`). Success carries
  `owner_trusted: true`. `--dry-run` plans the key by name and asks once.
- `.burrow-hermes-join.json` gains `added_env`. `--remove` deletes a name the
  join added and writes back a value it replaced, after the uninstaller
  (which does not know this key). A list the person set themselves and the
  join left alone is not removed.

## 0.29.0

**`burrow hermes --join`: add a Burrow agent to a person's OWN Hermes, through
their gateway, instead of installing a second copy.** A new capability, so a
minor bump.

- **`--join`** needs an explicit `--hermes-home` and refuses (`flag_conflict`,
  exit 2) `--install-hermes`, `--model-base-url`, `--model`,
  `--model-provider`, `--context-length`, `--model-api-key-ref`,
  `--full-toolset`, `--no-session` and `--gateway-only`. It still runs the
  pinned channel installer (the 0600 token file, the `.env` BURROW_/SUITE_
  keys, the plugin, `mcp_servers.burrow`, `.suite-channel/`), installs the mcp
  SDK only when it is not importable, and sets `platform_toolsets.burrow` only
  when unset. It writes NO model key, NO `approvals.mode` / `hooks_auto_accept`
  (not even when unset) and no model key in `.env`.
- **The model-settings guard.** config.yaml is snapshotted before the first
  write. After the installer and after every `config set`, the parsed
  `model` value and the comment texts inside the model block, and the parsed
  `approvals.mode` and `hooks_auto_accept`, are compared with the snapshot.
  A mismatch writes the snapshot back and fails `model_block_changed` or
  `whole_hermes_setting_changed` (exit 1). Model settings and their comments
  are unchanged; Hermes may normalise spacing (MEASURED on Hermes fdec926e
  and 0d114654: its round-trip writer turns `default:   'x'   #   c` into
  `default: 'x'     #   c` on any write), so bytes are not compared.
- **No gateway.** A join starts no session, relaunch or `gateway run`, kills
  nothing on a token change, and records nothing in the restore roster. The
  agent record says `mode: joined` with `hermes_home`; `--gateway-only` refuses
  a joined folder.
- **`--detach --json`** reports `outcome: joined` and
  `join: {hermes_home, gateway: {state, pid, supervisor, label}, restart_needed, receipt}`;
  `restart_needed` (the gateway runs and a channel part changed) adds the human
  step `restart_gateway`.
- **`--join --dry-run --json`** plans only and prints
  `{contract_version, ok, hermes_home, gateway, restart_needed, receipt, wont_change, warnings, error}`.
  `receipt` is `[{kind, path, keys?, mode?, package?}]`, kinds `channel_plugin`,
  `token_file`, `env_keys`, `mcp_server`, `toolset`, `mcp_package`,
  `replaces_env_key`, `install_record`, `hermes_backups`, `restart`: paths and
  names only, never a value. `wont_change` is
  `[model_settings, whole_hermes_settings, launchers]`.
- **`--join --restart-gateway [--json]`** restarts the person's gateway with
  `launchctl kickstart -k gui/<uid>/<label>`, only when the launchd checks
  hold again at call time (plist present, its HERMES_HOME is this home,
  `launchctl print` reports gateway.pid's pid); otherwise `restart_not_safe`
  (exit 2) with `reason` (`not_running`, `no_plist`, `plist_unreadable`,
  `home_mismatch`, `pid_mismatch`) and nothing done. It then waits up to 60 s
  for a new gateway.pid pid and up to 60 s for `Burrow: joined runtime:<id>`
  written to `logs/gateway.log` after the restart. Document:
  `{contract_version, ok, hermes_home, restart: {outcome: restarted|refused|timed_out, new_pid, reason?, waiting_for?}, error}`.
  Never a signal, `hermes gateway restart|start|stop|install` or `--replace`.
- **`--join --remove [--json]`** is the only reversal (joined mode has no
  Stop: Burrow did not start the gateway, and stopping it stops every platform
  it serves). It unsets `platform_toolsets.burrow` first, only while it still
  holds what the join wrote; runs the pinned checkout's `uninstall.sh
  --hermes-home H --hermes BIN --python PY` (last line
  `burrow-channel-hermes: uninstalled`); writes back the saved `.env` values;
  then verifies that none of Burrow's parts remain (token file, BURROW_/SUITE_
  .env keys, the plugin, `mcp_servers.burrow`, the toolset value the join
  wrote), else `remove_incomplete` naming what is left. Untouched,
  config.yaml must be BYTE-equal to `.suite-channel/config.yaml.pre-install`
  (taken by the installer before the join wrote anything): `config:
  restored`. Edited while joined (by the person, or by Hermes beyond
  spacing), the uninstaller never overwrites it: it keeps the edits and
  removes only Burrow's keys, and Remove still succeeds with `config:
  kept_your_edits`. Then it forgets the joined record and the join file. It
  leaves the mcp package and Hermes's `backups/config/*` (reported in
  `left`), never stops or restarts the gateway, and reports `restart_needed`.
  Document: `{contract_version, ok, hermes_home, removed, restored_env_keys, config, left, gateway, restart_needed, human_steps, error}`.
- **`status --json`**: a joined agent's row adds `mode: joined`,
  `hermes_home`, `gateway_state`, `gateway_pid`, `gateway_supervisor`,
  `restart_needed` (a channel part changed after the gateway's start) and
  `actions: [remove]`. Its `state` is the person's gateway (gateway.pid and
  `ps`, never a lock), never a missing Burrow session; `channel` comes from
  their `logs/gateway.log` since the gateway's start.
- **`burrow restore` and `burrow watch` skip joined agents.**
- **A separate copy never replaces a launcher.** `burrow hermes
  --install-hermes` refuses `launcher_exists` (exit 2, `error.paths`) when
  any of `~/.local/bin/hermes`, `hermes-agent` or `hermes-acp` exists (by
  lstat), BEFORE anything is fetched or written. Upstream `install.sh` at
  fdec926e has no option to skip publishing them (only config.yaml
  `cli.expose_on_path: false`), so Burrow refuses rather than rely on its
  ownership check. The harness `--for-app` hermes row adds
  `separate_copy_blocked_by` and `separate_copy_adds_launchers`.
- **`error.last_lines`** (additive) on every failure that came from a child
  tool, in the stamp result and every hermes document: the upstream
  installer, the channel installer, git (clone/fetch/checkout), the mcp
  SDK install, `hermes config set`/`unset`, `hermes --version`, the channel
  uninstaller (`remove_incomplete` included) and the restart (launchctl's
  output, or gateway.log since the restart). The last 8 non-empty lines of
  stderr+stdout, ANSI stripped, scrubbed.
- **`src/scrub.ts`**: every `last_lines` and error message is scrubbed in the
  CLI before it leaves (the app logs them as given). By value first: the
  token and model key when held, values of .env/config.yaml keys named
  KEY/TOKEN/SECRET/PASSWORD/AUTH, and other opaque values of 8+ characters;
  then URL userinfo, key/token query values and opaque 20+ character path
  segments; then `Bearer` and `key=` patterns. Replacement: `•••• hidden`.
- **The channel is pinned to burrow-channel-hermes 0.5.2** (`HERMES_CHANNEL_REF`
  d0ab0b0b, tag v0.5.2). Hermes 1.0.x needs it: 1.0's native admission refuses
  every message 0.5.1 delivers (0.5.1 attached metadata keys 1.0 does not
  accept). Its install.sh and uninstall.sh are unchanged from 0.5.1.
- **Replaced `.env` values** (BURROW_/SUITE_ URL, RUNTIME_ID, ALLOW_*) are
  saved to `<root>/.burrow-hermes-join.json` (0600) for Remove, with the
  `platform_toolsets.burrow` value the join wrote; never a token.
- **`burrow harness --json --for-app`**: the hermes row gains `existing`
  (`[{hermes_home, source, version, model, model_problem,
  model_problem_category, gateway, burrow_added}]`) and `launchers_present`.
  Homes under a recorded Burrow agent folder are left out; config.yaml is
  parsed, never `hermes config get --raw`; `base_url` is never reported; an
  unreadable file gives a category only. The gateway is read from
  `gateway.pid` and `ps`, never by locking `gateway.lock`. `supervisor:
  launchd` only when the plist exists, names this home, and `launchctl print`
  reports gateway.pid's pid. New `--runtime-id ID` for `burrow_added`.

## 0.28.0

**`burrow hermes --detach --json`: the desktop app can start a Hermes agent
with no terminal.** A new capability, so a minor bump.

- **`--detach`** stamps the root, then ensures the `burrow-<name>` session and
  exits WITHOUT attaching, even from a terminal. It is refused with
  `--no-session`, `--gateway-only` and `--stamp-only`, and with no tmux it
  exits 1 (`tmux_missing`) before writing anything, never running the gateway
  in the foreground. `--json` (only with `--detach`) prints ONE document on
  stdout: `{contract_version, session, outcome, stamp: {verdict, changed},
  warnings: [{code, message}], error, human_steps}`, plus
  `restarted: "token_changed"` when it applies. `outcome` is `created`,
  `attached` or `restarted`.
- **Error codes** are the stamp's own (`hermes_not_found`,
  `model_base_url_required`, `model_required`, `hermes_install_failed`,
  `plugin_clone_failed`, `plugin_fetch_failed`, `channel_install_failed`,
  `legacy_name_conflict`, ...), except that the stamp's `harness_absent` reads
  `hermes_not_found` here. `human_steps` never carries a `command`: the app
  shows its own remedy.
- **A changed token restarts a live session.** When the stamp rewrote the
  0600 runtime-token file (measured by its fingerprint, never its value), a
  live session is killed and started again, as `burrow claude --detach` does.
- **`model_key_in_env`.** `--model-api-key-ref` still writes
  `CUSTOM_MODEL_API_KEY` into `$HERMES_HOME/.env` (the upstream defect is
  unchanged); its warning now carries this stable code so the app can disclose
  it. The other stamp warnings carry codes too.
- **One shared shape.** Every `--detach --json` document (claude, codex,
  hermes) extends `DetachBase` (`src/detach_document.ts`): `contract_version,
  session, state, created, human_steps, error`. The hermes document carries
  `state` and `created` with claude's and codex's meanings; `outcome`,
  `stamp`, `warnings` and `restarted` are its additive extras.
- **`status --json` reports a Hermes agent's channel.** Read from the
  gateway's own `$HERMES_HOME/logs/gateway.log`, which is where the plugin's
  `Burrow: joined runtime:` line lands (measured on a live gateway running
  burrow-channel-hermes 71a14f11: 17 lines there, 0 in every other log), and
  folded from the gateway's last start into the same record shape Claude's
  channel uses: `connected`, `connecting`, `not_connected`, `refused` (the
  plugin's HTTP 401/403 or join refusal) or `unknown` (no running gateway).
  The client's own `joined <topic>` counts too, since a reconnect logs only
  that. No wrapper process, and nothing is written: `status` stays read-only.
  Hermes rows keep `token_at_rest: file` (a keychain ref is materialised into
  the 0600 token file) and `token_in_child_env: false`.
- **`token_source` on every `status --json` agent row** (additive): where
  the token the agent starts from is sourced, with `token_at_rest`'s values.
  It equals `token_at_rest` for every kind but Hermes, whose copy at rest is
  the 0600 `file` the plugin reads while its source is the `keychain:` ref the
  app saved. The desktop app reads it to recognise its own Hermes agent after
  a relaunch instead of asking for the token again.
- **`burrow harness --json --for-app`** reports the hermes row's install as
  `mode: "app"` and drops its "set up from Terminal" note; OpenClaw and
  DeepSeek are unchanged, as is every row without the flag. The hermes row
  also carries `hermes_installable` and `hermes_missing_prerequisites`
  (additive; always present on that row): the pinned upstream installer needs
  `bash`, `git` and `curl` on PATH and fetches uv and Python itself.

## 0.27.3

**The OpenClaw channel pin moves to burrow-channel-openclaw 0.9.2.**
`OPENCLAW_CHANNEL_REF` is `7588d11a55b4e191d17b35482eb7957d664d7606` (was
`20c0e844ec447ec56da65dd5785bed7b6c1e558f`, v0.9.0), the 0.9.2 commit on main
(PR #36). It carries two client fixes:

- **0.9.2 (PR #36): reconnect after a heartbeat timeout.** Phoenix tears the
  socket down on a heartbeat timeout without running the client's close or
  error callbacks, so nothing scheduled a reconnect and the runtime went
  silent until it was restarted. A liveness watchdog now checks every 30 s and
  reconnects when the socket is disconnected or has carried no traffic for
  more than 120 s.
- **0.9.1 (PR #35): reconnect hardening.** A close or error from a socket the
  client has already replaced, and a join reply for a channel it has already
  left, no longer re-arm a reconnect, and the backoff now resets on join `ok`
  instead of socket open, so a socket that opens but is refused keeps backing
  off. On Node this is hardening, not a fix for a loop seen in the field.

The plugin's dependencies are unchanged. An agent picks this up on its next
`burrow openclaw` start, which moves the checkout to the new pin; a running
gateway keeps the old plugin until it is restarted. No npm publish is
involved: the plugin is loaded from this CLI's git checkout.

## 0.27.2

**The Claude Code plugin pin moves to burrow-channel-claude-code 0.5.1.**
`CLAUDE_CODE_CHANNEL_REF` is `6ea49cdaa8d62d2ef9fec768fb362233f180c1c4` (was
`f55cfb6a6a5b0409776fe1887f4c1d4cf4928175`, 0.5.0), the 0.5.1 commit on main
(PR #33). 0.5.1 stops a reconnect loop: the client now ignores close and error
events from a socket it has already replaced, and join replies for a channel it
has already left, and it clears its socket before disconnecting it. Before, the
old socket's close re-armed a reconnect that tore down the healthy session, so
a join timeout with the socket still open rejoined 29 times in 60 s; it now
joins once. The channel server's log wording is unchanged, so the channel-state
classifier needs no change. An agent picks it up on its next `burrow claude`
start; a running agent keeps its old plugin process until it is restarted.

## 0.27.1

**A Codex agent now sees the attachments on a message.** A patch release: a fix,
no changed default.

- **The Codex bridge passes attachment metadata into the turn**, for the current
  message and for each line of recent history. Before, only the text body was
  rendered, so a photo-only message reached the agent with nothing to act on and
  no way to fetch the image.
- **A message with attachments and no text is now actionable.** It was dropped as
  empty before.
- The agent is told to fetch an image with `attachment_get_inline`, using the
  attachment id from its URL. Retrieval stays on that authorized call; the bridge
  downloads nothing itself.

## 0.27.0

**The remote terminal follows a machine default, and `burrow doctor` says,
per folder, whether it is on and why.** A minor release: the default that
decides a plain launch changed (off before, now this machine's setting).

- **`burrow remote-terminal default [on|off]`** sets the machine default in
  `<config>/burrow/remote-terminal.json` (`$XDG_CONFIG_HOME/burrow`, else
  `~/.config/burrow`). With no argument it prints the value and the path. A
  missing, unreadable or malformed file reads as `off`. `on` writes only that
  file. `off` also clears the opt-in of every folder whose latest launch was
  not made with `--remote-terminal`, naming each one.
- **`--no-remote-terminal`** on `burrow claude`, `burrow hermes` and `burrow
  codex`: off for this launch, whatever the default. Both flags together is
  refused (exit 2), and neither ever reaches the harness's own argv.
- **One precedence, everywhere** (launch, `burrow restore`, `burrow watch`):
  this launch's flag, then the roster entry's (`true` for `--remote-terminal`,
  `false` for `--no-remote-terminal`), then the machine default, then off. A
  plain launch writes NO `remoteTerminal` key, so the entry follows the default
  rather than freezing today's value into it. The opt-in is still per launch:
  a plain relaunch after `--no-remote-terminal` returns to the default.
- **The default only supplies the opt-in.** Permission is unchanged
  (`src/terminal/permission.ts` is untouched): a kind outside the enableable
  list stays off, and under the default a launch says so once ("machine
  default is on, but refused: ...") instead of staying silent.
- **`burrow watch`** serves a folder with the default on and no marker (its
  latest roster session, unless launched with `--no-remote-terminal`), through
  the same permission check, and keeps the opt-in across the session's end.
- **`burrow codex --remote-terminal` / `--no-remote-terminal`**, with the same
  roster recording as `burrow claude`. Only the outer launch applies it; the
  pane's `burrow codex --no-session` relaunch carries neither flag and never
  writes the marker, and `--no-session --remote-terminal` is refused out loud,
  as for Hermes. This is step 1 of the backlog task "burrow codex
  --remote-terminal so agent-host stops writing burrow-cli's record" (01a1f4e7)
  for the persistent-session path only. Its `--no-session` shell session, the
  core `BURROW_CLI_REF` bump and the removal of agent-host's own marker writer
  stay with that task.
- **`burrow doctor` has a `remote-terminal` check** (install connection). It
  prints the machine default and its path once, then one line per agent folder:
  `<dir>  on|off  why: <reasons>  session: <name> <where>`. Reasons name every
  source holding it on (`flag`, `machine default`, `marker only` for a marker
  nothing else explains), or why it is off (`explicit off`, `not permitted:
  <reason>`, `no opt-in, machine default off`). Informational only: it never
  changes the exit code. Its tmux probes are read-only `has-session`.
- **A session on another tmux server is REPORTED, not supported.** The remote
  terminal serves only the default tmux server: the marker carries only a
  session name and every tmux command the bridge runs names no `-L`. A session
  started by hand under `tmux -L <name>` is found by listing the sockets in
  `${TMUX_TMPDIR:-/tmp}/tmux-<uid>/`, and doctor reports it as `on tmux server
  '<name>' (tmux -L <name>)`. `burrow watch` logs `agent session <name> is on
  tmux server '<server>', which the remote terminal does not serve` instead of
  only "agent session is gone". Relaunch such a session on the default server.

## 0.26.1

**The Claude channel entry names a burrow executable that exists.** 0.26.0
wrote `~/.local/bin/burrow` into every `burrow-channel` entry
(`<burrow> channel-run -- bun <index>`) whenever the CLI ran under its
installed launcher, without checking that the file was there. A host that
installs the launcher elsewhere (`XDG_BIN_HOME=/usr/local/bin`, as the agent
host image does) got an entry Claude Code could not spawn, so the channel never
started and the agent showed offline. Machines installed to the default
location (the curl install and the Mac app) were not affected.

- The rendered launcher now exports `BURROW_SELF`, its own absolute final path
  (install.sh substitutes it, like the library dir and the version).
- `resolveSelfBinary` tries, in order: an absolute argv `burrow` (a source
  checkout), `BURROW_SELF`, `~/.local/bin/burrow`, then `burrow` on `PATH`,
  and returns only a path that is an executable file. When none is, it throws
  naming every candidate: `burrow claude` fails with "could not set up Claude
  Code for Burrow: ..." and `burrow watch` installs no unit.
- A channel entry whose command does not exist now reads `stale`, so the next
  start rewrites it. This heals hosts 0.26.0 already broke. An entry whose
  command exists at a different path (a source checkout, a per-home symlink to
  the launcher) is still left alone.
- `burrow doctor` fails the channel check, naming the path, when the
  registered channel command does not exist.

## 0.26.0

**`status --json` reports whether each Claude agent's channel is really
connected.** Until now every row said `channel: "unknown"`, so the desktop app
showed a live session as running even while its channel could not join (a
token Burrow refused looked the same as a working agent).

- **`burrow channel-run -- <command>`** runs the Claude channel server and
  records its connection state. stdin and stdout are inherited (the MCP stream
  never passes through it), stderr is re-emitted unchanged, signals are
  forwarded and the exit code is the child's. Each of the channel's own log
  lines (`connecting`, `socket open`, `joined`, `socket closed`/`socket error`,
  a failed or timed-out join) moves a state file at
  `<state>/burrow/sessions/<session>.channel.json`, 0600, written atomically.
  It holds the state word, two times, a retry count and the channel's pid; never
  a log line, never a token. The session comes from `BURROW_SESSION`, which
  `burrow claude` now sets on the tmux session it creates (`-e`); without it
  the file is `runtime-<runtime id>.channel.json`.
- **Refused is told apart from an outage.** Burrow refuses a bad token at
  socket connect, which from the client looks like a network failure. After
  two failed connects with no socket open, `channel-run` runs the credential
  probe `burrow init` uses, once, at most once per 5 minutes per runtime, and
  records `refused` only when it answers `rejected`; unreachable stays
  `not_connected`. A later join clears it.
- **The channel entry now runs through it**: `burrow init`/`burrow claude`
  write `<burrow> channel-run -- bun <plugin>/src/index.ts`. An entry of the
  old shape counts as stale and is rewritten at the agent's next start, never
  under a live agent.
- **`status --json`**: `channel` is `connected`, `connecting`,
  `not_connected`, `refused` or `unknown`, and a new `channel_since` (ISO time
  or null) follows it. `contract_version` stays 1: both are additive, and a
  reader that maps an unknown string to `unknown` degrades safely. Hermes,
  OpenClaw, Codex and DeepSeek rows stay `unknown` (they do not run
  `channel-run`; out of scope for this release).
- **A changed token restarts a live session.** `burrow claude --detach`
  reused a live session even when the person had just saved a new token (the
  same keychain item, overwritten), so the agent kept the old one. Each
  session's launch record now carries `token_fp`: the first 16 hex of
  HMAC-SHA256 of the token it started with, under a random local key
  (`<state>/burrow/fingerprint.key`, 0600, made once). Never the token, and not
  a bare hash, which would be a dictionary oracle. A detached start of a live
  session whose fingerprint differs from the token it resolves now kills and
  recreates it (the stale-session recycle path, consent recorded first), and the
  `--detach --json` document carries `restarted: "token_changed"` (additive).
  A session from 0.25.0 or earlier has no fingerprint: it is restarted only when
  its channel is not `connected`. Terminal launches are unchanged.
- **One watchdog per machine.** A machine could run both the LaunchAgent and
  the `burrow-watch` tmux fallback: an install whose bootstrap failed started
  the fallback, and a later install whose bootstrap worked loaded the
  LaunchAgent and left the tmux session running; or the LaunchAgent was already
  loaded and an install whose bootout and bootstrap both failed started the
  fallback beside it. Now an install that activates the service removes the
  tmux fallback, and a failed activation asks the service manager first
  (`launchctl print`, `systemctl --user is-active`) and starts no fallback when
  the watchdog is already loaded. Same rule under systemd.
- **`burrow claude -p` no longer passes BURROW_SESSION on.** Run inside an
  agent's pane, a `-p` call (or a direct launch without tmux) inherited the
  agent's session name, so its short-lived channel overwrote that agent's
  channel file. It is removed from the child's environment.

## 0.25.0

**Consent before the launch warnings, and an idempotent detached start.** A
first run of the desktop app on a fresh Mac (2026-12-01) found the CLI
answering Claude Code's Bypass Permissions warning by itself, after the app had
already reported the start as failed, and a Retry that failed with "tmux could
not create" for a session that existed.

- **Claude Code's two risk-accepting launch warnings need the person's
  consent.** The Bypass Permissions warning and the development-channels
  warning are answered only for a session whose consent is recorded as granted
  (`<state>/burrow/sessions/<session>.consent.json`, read by the launch poll,
  the watchdog, `restore` and a restart alike). A terminal `burrow claude`
  records granted; `burrow claude --detach` records granted only with
  `--accept-launch-warnings` (the desktop app passes it only after the person
  agreed in the app), and otherwise stops at the screen, sends nothing, and
  exits 3 with `claude_first_run_question`, `waiting_on` naming the screen and a
  `consent_launch_warnings` step. Sessions from before this release (no
  record) are answered as before. `burrow consent [--root DIR] [--grant |
  --withhold] [--json]` shows or records it; the app's revoke is `--withhold`.
  Claude Code's approved `--channels` path does not remove the
  development-channels warning for burrow-channel: it registers only
  allowlisted channel plugins, and burrow-channel is a local `server:` entry.
- **A detached start is idempotent.** It answers (or reports) the screens on a
  session it reuses, so a start on a session parked at a first-run question no
  longer reports success. A session tmux has, whose agent the process list did
  not show, is reused when its pane shows Claude Code, and is no longer
  reported as "created and exited immediately". A same-name session with no
  Claude Code in it is replaced once, on purpose, instead of failing with
  "tmux could not create". `--detach --json` gains `waiting_on` (additive).
- **`status --json` before bun is a status document.** With bun absent the
  launcher answers `status --json` with the status shape (no connection, no
  agents) plus `error: bun_missing` and the `install_bun` step, exit 3, rather
  than the init document a reader of status cannot decode.

**The desktop app contract.** The Burrow desktop app drives the CLI with no
terminal. The verbs it runs were written on an unmerged 0.8.0 branch and never
reached main; they are now ported onto main's per-folder store, pane-status and
launch record, under `burrow` names. Each prints one JSON document (or NDJSON
for `login`) on stdout, human lines on stderr, and uses the stamp contract's
exit codes: 0 ok, 1 failed, 2 refused, 3 blocked on a person.

- **`burrow secret put|delete --keychain-service S --item NAME`.** Writes or
  deletes one macOS keychain item. The value comes from stdin only; `--value`,
  `--token`, `--password`, `-w` and positional arguments are refused. The item
  is labelled `Burrow CLI`. A `security` that hangs is killed after 10 s and
  reported as a `keychain_unlock` step.
- **`burrow init --burrow-url URL --runtime-id ID --token-ref REF
  [--keychain-service S] [--dir PATH] [--install-bun] [--no-supervisor] --json`.**
  The non-interactive init (`--suite-url` is accepted too). It saves `--dir`'s
  per-folder record (default: here) and never the machine-wide `config.json`,
  and it saves nothing until Burrow has accepted the credential. A token an
  earlier init saved beside the record is blanked. A missing keychain item is a
  `keychain_item_missing` step that names `burrow secret put`.
- **The launcher answers machine callers with bun absent.** `--json` and every
  `secret` call get the `install_bun` document (exit 3) instead of a prompt;
  `--install-bun` is consent to run the official bun installer first.
- **`burrow status --json`, additive under `contract_version` 1:**
  `connection.token_ref`, `connection.token_at_rest`, `watchdog {installed,
  loaded}`, `agents[].token_at_rest` and `agents[].token_in_child_env`. These
  are metadata; no token value appears anywhere.
- **`burrow harness --json [--root DIR]`** lists claude, codex, openclaw, hermes
  and deepseek: found on the given PATH or only at an official install location
  (with the exact PATH line), version, logged in, ready, and how to install.
  **`burrow harness install claude --yes --json`** runs Claude Code's official
  installer; every other harness gets an `install_harness` step. No package
  manager is ever run.
- **`burrow login claude|codex [--root DIR] --json --no-browser`** runs the
  harness's OWN sign-in and streams NDJSON events (`open_url`, `device_code`,
  `human_step`, `error`, then `done`). With `--no-browser` Claude's `$BROWSER`
  is a shim that only records the localhost-callback URL; no browser is opened.
  burrow never picks a login method and never relays a pasted code.
- **`burrow claude --detach [--json]` and `burrow codex --root DIR --detach
  [--json]`** start (or keep) the agent's session without attaching and without
  prompting, then report `{contract_version, session, state, created, ...,
  human_steps, error}`. A detached Claude start seeds exactly one key,
  `hasCompletedOnboarding: true`, before the session is created, and is read as
  pane-status reads it. No Claude sign-in exits 3 with `claude_login_required`
  and a `sign_in_claude` step; a Codex with no login exits 3 with
  `codex_login_required` and the `burrow login codex` step.
- **A folder connected only by `--token-ref` now starts.** `burrow claude` and
  `burrow codex` resolve the record's ref (the keychain through
  `/usr/bin/security`) in memory when no token is saved beside it. Before, such
  a folder had no token to write into Claude's entries.
- **One answerer per session.** A launch's dialog poll holds a pid claim file
  for its window. The watchdog's sweep and `pane-status --answer` skip a claimed
  session, so a freshly installed watchdog can no longer send a second key onto
  a dialog the launch is answering. A dead or stale claim lapses.
- **A running agent no longer reads as stale without a locale.** Every tmux
  call is made as a UTF-8 client (`tmux -u`). With no LANG (the desktop app runs
  the CLI under launchd), tmux 3.7b/3.8 printed the TAB in `-F` output as `_`,
  the pane parser found no session, and `burrow status` called a live agent
  `stale`: the app's start screen never left "Starting".
- **`curl ... | sh` can answer the replace prompt.** install.sh reads the answer
  from `/dev/tty` whenever stdin is not a terminal and `/dev/tty` opens; before,
  a piped install read the script itself, got nothing, and always kept the old
  version. `BURROW_INSTALL_PROMPT_STDIN=1` reads stdin instead (the tests).
  Behaviour change for unattended installs: `ssh -t host 'curl ... | sh'` over
  a different installed version now waits at the y/N replace prompt instead of
  silently keeping the old version, and there is no `--yes` override.
- **A cancelled `burrow login` reaps its harness.** On SIGTERM/SIGINT the CLI
  now waits for the harness to exit (SIGKILL after 2 s) before exiting itself.
  It used to exit right after the signal, which left the harness unreaped: in a
  container whose PID 1 does not reap, it stayed a zombie.

## 0.24.0

**New verb: `burrow pi --no-session`, the bridge for the managed
`openai_compatible` agent.** It runs the pi coding agent (`pi --mode rpc`,
pinned by the agent host) against any OpenAI-compatible endpoint and federates
it into Burrow. The agent host runs it; it has no tmux session of its own.
`burrow claude` and `burrow codex` are unchanged.

- **One reply per turn, by construction.** The bridge posts the turn's final
  text itself, once. No reply tool exists for the model: none is registered,
  and the MCP forwarder hides and refuses every tool that posts into a space
  (`burrow_reply`, `suite_reply` and their variants, `send_media`,
  `meeting_say`). A model that calls one gets an unknown-tool error and the
  turn still ends in exactly one reply.
- **Reasoning never posts.** A separate reasoning field is dropped, and inline
  `<think>…</think>` (closed, unclosed, or close-only) is stripped. Text that is
  only thinking posts nothing and clears typing.
- **No meeting voice.** The runtime join declares `features` without
  `meeting_voice`, so the install refuses a meeting invite honestly. App voice
  turns arrive as text and are answered as text.
- **Typing every 15 s while a turn runs**, so the install's 45 s no-reply
  watchdog never fires on a slow turn or a cold model.
- **Credentials stay outside the engine.** The bridge holds the runtime token
  and the endpoint key (`OPENAI_COMPATIBLE_API_KEY`). It serves `model.sock`
  (to the configured base URL only, key injected) and `mcp.sock` (to this
  install's MCP only, token injected). `burrow pi --engine-exec` runs a
  loopback shim beside the engine, so the engine sees only `127.0.0.1` ports.
  The bridge refuses to start an engine whose argv, env or generated config
  carries either secret.
- **Clean env.** The engine's environment is built from an allow-list (PATH,
  HOME, LANG, LC_ALL, LC_CTYPE, TERM, TZ, TMPDIR, plus its own settings), never
  by copying the parent's. The MCP and socket URLs come from the agent folder's
  saved connection; an inherited `BURROW_MCP_URL` / `SUITE_MCP_URL` is ignored
  by this verb. (The general fix for the other verbs is separate work.)
- **Config checked before boot, output redacted.** `pi --list-models` loads
  the generated config first. Every engine output line goes through a redactor
  (the key, the token, `Bearer` values, `sk-` keys, URL userinfo, `token=`
  parameters, JSON/YAML `apiKey`/`token` values) before it reaches the log or
  the status file. A failed check exits 3 with state `config_invalid`.
- **Endpoint down is a state, not a crash.** A refused or silent endpoint
  becomes one reply per turn ("I can't reach my model right now."), the process
  stays up, and `<root>/.burrow-pi/status.json` says `endpoint_unreachable`
  until a request succeeds again. `usage_event` frames carry
  `metadata.harness: "openai_compatible"`.

## 0.23.0

**The Codex bridge no longer drops waiting messages.** While a turn ran in a
space, `burrow codex` kept at most 5 waiting dispatches for it and silently
discarded the oldest past that, with a log line and nothing in the space. It
also ran one turn per waiting message, so a burst of ten cost ten turns in a
row, and the agent acted on early messages before it saw a later one that
superseded them. Now a backlog that built up during a turn is delivered as ONE
turn, in arrival order, newest last, under a header that says how many arrived
and that the last may supersede the rest. A single message renders exactly as
before.

**A backstop of 50 messages or 200000 characters remains, and crossing it is
said in the space.** Past either bound the oldest waiting messages are removed,
and when the backlog is handed to Codex the space gets one notice naming how
many were not delivered and from whom (message ids, first ten, then a count),
asking for a resend. The turn itself says that earlier messages were dropped. A
dispatch with no space has nowhere to post, so its losses are logged and told
to the agent only.

**A turn that fails to start is now reported in the space.** When the thread
or the turn could not be started, the bridge logged it and the messages were
gone. It now replies in the space that it could not start a turn for N
message(s), with the error, and clears the typing indicator.

**Upgrade note.** Every release from 0.7.0, where the bridge landed, through
0.22.0, 0.18.0 included, has the silent drop at 5. The fix is in the client, so
a Codex runtime gets it only when its operator runs `burrow update` and restarts
that runtime's `burrow codex` session. To check an old version's log for past
losses, grep it for `queue full, dropped the oldest waiting dispatch`; 0.23.0
no longer writes that line, and logs `backlog over limit, N not delivered`
instead.

## 0.22.0

**`burrow hermes --remote-terminal`.** The flag Claude agents already had,
for a Hermes agent's `burrow-<name>` session. Off by default and per launch:
a launch without it switches the terminal off again. It needs a session, so
with `--no-session` it is refused out loud, and it never reaches `hermes
gateway run`. Every `burrow hermes` launch that runs a session now also
records the stamped root as an agent folder (`<config>/agents/<key>.json`)
from its `burrow.json` identity: URL, runtime id and the token REF, never the
token, and no credentials file. Before this, a Hermes agent had no record
for `burrow watch` to find, so turning its terminal on took a hand-written
record and credentials file.

**`burrow watch` resolves a record's `tokenRef`.** The host connections read
the runtime token only from `<key>.credentials.json` or `tokenEnv`, and
silently skipped a folder whose record names its token by `tokenRef`, as a
stamped root's does. A `file:` ref is now read on each pass, with the same
owner and mode checks as the stamp. A `keychain:` ref is resolved once, in the
background. A folder that has a host feature on and no token watch can resolve
is now reported once in watch's log, naming the ref (never a value), instead
of being skipped without a word.

**A terminal the operator asked for survives a restart, a reboot and `burrow
restore`.** The roster entry now records `remoteTerminal: true` for a launch
made with the flag (`burrow claude` or `burrow hermes`). A relaunch that only
attaches updates it too. When the agent session ends, `burrow watch` still
detaches the terminal. It now clears the opt-in only when the launch did not
ask for it. Otherwise the opt-in stays on, and watch attaches the terminal
again once the session is back. `burrow restore` makes each replayed folder's
opt-in match its entry: on for an entry launched with the flag, even if an
older watch cleared it, and off for one launched without. A dry run changes
nothing.

## 0.21.0

**Channel tools are `burrow_reply`, `burrow_reply_chunk`, `burrow_reply_with_media`
and `burrow_typing`; the `suite_*` names are deprecated aliases.** The Codex
`burrow-channel` reply server (`burrow codex --reply-mcp`) lists the four
`burrow_*` tools first, then the four `suite_*` names. Each alias has the same
schema, a description that starts "Deprecated alias of", and is forwarded to the
bridge under its `burrow_*` name. The bridge accepts both names, so a reply
server from before this release still works against a newer bridge. The
DeepSeek federation plugin registers `burrow_reply` plus a `suite_reply` alias
that runs the same send path. The conventions text (`CLAUDE.md`,
`BURROW_CONVENTIONS.md`) now names the `burrow_*` tools, and names the
`suite_*` names once, as the fallback for an older channel plugin. That mention
also keeps core's agent-host `--check` passing, because the check still
requires `suite_reply`. The "always respond in channel" marker accepts either
name, so a `CLAUDE.md` seeded before the rename is not reported as missing it.

**The Claude Code plugin pin moves to burrow-channel-claude-code 0.5.0.**
`CLAUDE_CODE_CHANNEL_REF` is `f55cfb6a6a5b0409776fe1887f4c1d4cf4928175` (was
`e9641d9c66a505ae071c56ae469c6b5bbb15a827`, 0.4.3), the commit tagged 0.5.0,
kept on main by a merge commit (PR #32). 0.5.0 is the release that serves the
`burrow_*` channel tools beside the deprecated `suite_*` aliases. An agent picks
it up on its next `burrow claude` start; a running agent keeps its old plugin
process, which serves only the `suite_*` names, until then.
## 0.20.1

**The Hermes channel pin moves to burrow-channel-hermes 0.5.1**
(`HERMES_CHANNEL_REF` 71a14f11, PR #12). Current Hermes refuses to load 0.5.0
at all: its `platform_rename` module imported `gateway.status.is_gateway_running`,
a path Hermes removed on 2026-09-14 ("Plugin 'burrow-platform' not loaded: uses
1 import path(s) removed on 2026-09-14"), so the gateway started with no Burrow
platform and skipped every `burrow` session. 0.5.1 vendors a read-only copy of
that check; `burrow hermes`'s start-path migration behaves as in 0.20.0.

## 0.20.0

**The Hermes platform key moves from `startup_suite` to `burrow`, and an
existing home moves with it.** The channel pin moves to burrow-channel-hermes
0.5.0 (`HERMES_CHANNEL_REF`), which registers the gateway platform as `burrow`
and wraps Burrow messages in `<burrow-untrusted>`, so a Hermes agent no longer
reads the old product name in its prompt ("Platform: startup_suite", "No home
channel is set for Startup_Suite"). `TOOLSET_KEY` is now
`platform_toolsets.burrow`, and the installer's result line
`burrow-channel-hermes: installed`.

Hermes keys sessions, toolsets and the home channel on the platform name, so
the next `burrow hermes` START moves a home that still holds the old one:
`platform_toolsets.startup_suite` and `platforms.startup_suite` (the `/sethome`
home channel included) through `hermes config set` / `unset`, a
`STARTUP_SUITE_HOME_CHANNEL` `.env` mirror in place, and, last, the session
routes through the plugin's own `hermes_burrow_channel.platform_rename`, run
with Hermes's interpreter. All of it is inside the 0.12.2 snapshot-and-restore
transaction, only on a start (an attach to a running agent moves nothing), and
idempotent: a second start moves nothing. Old beside new refuses with exit 7.
Without the session move every existing chat would silently start a new
session. See README "The 0.20.0 rename".

## 0.19.0

**`burrow watch --host-only`: serve the host connections and never type.**
A long-running `watch` that only runs the host manager (config access and the
remote terminal, `src/host`): no halt sweep, no launch-dialog answers, no
telemetry, so it sends no `tmux send-keys` to any pane. It never self-installs
a service (its caller supervises it), and it refuses `--force` and `--once`.
It exists for a Burrow agent host, whose runner promises that nothing types
into a hosted agent's pane while it serves that agent's remote terminal. It is
a contract of its own, pinned by tests that fail if a host-only pass issues
any tmux command, not a side effect of `--dry-run`.

## 0.18.2

**The Claude Code plugin pin moves to burrow-channel-claude-code 0.4.3.**
`CLAUDE_CODE_CHANNEL_REF` is `e9641d9c66a505ae071c56ae469c6b5bbb15a827` (was
`c5993c6f0c00eca478caac6d84fcd32a9d9ff501`, 0.4.2). 0.4.3 declares the `attention_ack`
client feature: it acks each chat attention once it has handed it to Claude
Code, so core's delivery queue redelivers a message the plugin never got, and it
dedupes attentions by `message_id` across reconnects so a redelivery is shown
once. `burrow claude` moves a clean checkout that no running session uses to the
new pin on its next launch; a session already running keeps the plugin it
started with until it is restarted.

## 0.18.1

**The Claude Code plugin pin moves to burrow-channel-claude-code 0.4.2.**
`CLAUDE_CODE_CHANNEL_REF` is `c5993c6f0c00eca478caac6d84fcd32a9d9ff501` (was
`a77532e6623405c2eb9043d2d663a1e09a3e45f2`, 0.4.1). In 0.4.2 `suite_reply`
reports a reply as sent only when the server returns a message id: an ok ack
without one is now an error whose text starts `NOT POSTED` and says whether to
retry. A reply issued while the channel is not joined waits up to 15 s for the
rejoin instead of being pushed into a channel that is about to be discarded.
`burrow claude` moves a clean checkout that no running session uses to the new
pin on its next launch; a session already running keeps the plugin it started
with until it is restarted.

## 0.18.0

**`burrow codex` can run under a Codex permission profile, and pick its model.**
Codex 0.16x replaces `sandbox_mode` with permission profiles (`default_permissions`
and `[permissions.<name>]` in `config.toml`), which can confine what commands read,
not only what they write. But Codex treats a sandbox mode from any source, a
`thread/start` request included, as the legacy settings and then ignores the
profile, and the bridge always sent one. `--sandbox profile` sends none, on
`thread/start` and `thread/resume`, so the profile in the agent's `CODEX_HOME`
governs its commands; pair it with `--approvals decline`, since `accept` approves
a command's request to leave the profile. `--model ID` and `--effort LEVEL`
(`model_reasoning_effort`) are sent on every thread start and resume, so a restart
with another model moves the agent's existing threads too. All three are carried
into the tmux pane. Unset, nothing changes: the defaults are still `accept` and
`danger-full-access`, and Codex's config chooses the model.

## 0.17.1

**The plugin `bun install` can no longer hang a launch.** A first install on a
fresh host sat for minutes with dozens of idle registry connections while a
manual install finished in milliseconds, and nothing timed it out. It now runs
with `--network-concurrency=16` under a 90 s deadline per attempt
(`BURROW_BUN_INSTALL_TIMEOUT_MS`); on expiry the whole process tree is killed and
it retries up to 2 more times with backoff (`BURROW_BUN_INSTALL_RETRIES`,
`BURROW_BUN_INSTALL_BACKOFF_MS`). Each attempt and its outcome is printed, and if
all fail the launch warning names every attempt.

## 0.17.0

**Honest harness detection.** `claude.exe` (the process name of Claude Code
2.1.311) now counts as the agent, so `burrow claude` no longer reports "created
and exited immediately" and writes its roster entry. A folder with no roster
entry is no longer advertised as `claude_code`: the hello reads the folder's own
markers (`.codex/` or `AGENTS.md` without `CLAUDE.md` is `codex`; `CLAUDE.md` or
`.claude/` is `claude_code`) and says `unknown` when there are none. Core already
accepts any harness string and answers `unsupported_harness` for one it has no
adapter for.

## 0.16.0

**Config host: `file.delete`.** The Burrow web app can now delete a skill,
subagent or command file from an agent's folder. The hello advertises
`file.delete` in its capabilities; core only offers Delete to a host that does.
It is one regular file, under the same scope checks, per-path lock, hash
precondition and opt-in/actor-role check as `file.write`: a stale or missing hash
answers a conflict with `current_sha256` and deletes nothing. Secret files
(`.env*`, credentials files, `.codex/auth.json`) and directories are refused.
Deleting a skill's `SKILL.md` also removes its `<name>` directory if that is now
empty; nothing is ever deleted recursively.

## 0.15.0

**`burrow claude --remote-terminal`: let the owner open this agent's tmux
session from the Burrow web app, read-only until they switch to Can type.** Off
by default and per launch. The flag only records the opt-in on the folder's
connection; `burrow watch` attaches `terminal:<runtime id>` to the ONE outbound
socket it already holds for that folder (the same one the config host rides) and
runs the bridge in-process. There is no second socket, no inbound port and no
separate bridge process to start.

- Opens a pty only on a core `open`; the first attach is `tmux attach-session -r`.
  `in` frames are dropped while read-only, and each new `open` starts read-only.
- Detach, a socket drop and the agent session ending kill only the bridge's own
  tmux client; the opt-in is cleared when the session ends and by the next
  launch without the flag. No argv contains `kill-session` or `kill-server`.
- Bytes are forwarded as they are, sealed end to end with X25519, HKDF-SHA256
  and AES-256-GCM, never inspected or logged. The keys are ephemeral and
  unauthenticated: they hide the stream from a passive relay, not from one that
  swaps the hello keys.
- The permission is (federation kind) x (opt-in). The enableable kinds are the
  config host's own list; any other kind is hard-off with no override.
- The shared socket now carries binary frames (Phoenix V2) beside its JSON
  topics, and a folder gets a socket when either the config host or the
  terminal is on.

## 0.14.0

**Restart session from the Burrow install.** With config access on for the
folder, `burrow watch` answers `session.restart` and `session.tools` on
`runtime_host:<runtime id>`, through the same per-folder opt-in and actor-role
check as the file ops.

- `session.restart` relaunches the harness PROCESS with `tmux respawn-pane -k`
  and the exact pane command recorded in the roster, so claude keeps its
  injected `--continue` and the no-conversation fallback, and codex resumes its
  threads. A fresh process re-reads `CLAUDE.md`, settings and the MCP config.
  It is not `burrow watch --force`, which types into the live pane and never
  restarts anything. Refused when no session is recorded for the folder or it
  is not running.
- For claude the relaunch is watched by the same launch-dialog watcher as
  `burrow claude`, which writes the launch record; the reply carries only the
  outcome (`ready` | `timeout` | `gone`), never pane text.
- Tool snapshot before and after: for each MCP server the harness loads
  (approved `.mcp.json` servers; codex `[mcp_servers]`), `tools/list` with a 5 s
  timeout. A server that does not answer is `unreachable:<server>`. Only
  server and tool names leave the machine. "Before" is what the RUNNING process
  loaded: `burrow watch` takes a baseline when it first sees a pane process.
  The reply is `{outcome, resumed, before, after, before_basis, diff}`.
- The hello now advertises `capabilities: ["file", "session"]`.

## 0.13.0

**`burrow watch` can serve the agent's config files to the Burrow install, if
the owner turns that on for the folder.** The Configuration screen in Burrow
needs to read and edit `CLAUDE.md`, `AGENTS.md`, skills, `.mcp.json`,
`.claude/settings*.json` and `.codex/config.toml` on this machine, and the
sockets the harness holds die with the harness, so they cannot serve files
while a session restarts.

- `burrow config-access [DIR] off|owner|admins` sets, per agent folder, who the
  install may act for. **Off is the default**: with it off, `burrow watch` opens
  no socket for that folder at all. `owner` serves requests from the agent's
  owner; `admins` also serves install admins. Core names the actor's role in
  every request and the host checks it again here. Only an agent of the owner's
  own, in an install the owner belongs to, can be enabled; no flag widens that.
- With access on, `burrow watch` keeps ONE outbound socket per agent folder,
  joined on `runtime_host:<runtime id>` with a hello, reconnecting with backoff.
  The remote terminal attaches its own topic to that same socket
  (`src/host/socket.ts`); structured operations and terminal bytes never share
  a topic.
- Operations: `file.list`, `file.read`, `file.write` (with `expected_sha256`;
  a changed file is a conflict, never overwritten), `secret.set` (write-only).
  Paths are relative to the agent folder: `..`, absolute, `~`, a symlinked
  final component and any ancestor whose real path leaves the folder are
  refused; files open with `O_NOFOLLOW`; 512 KiB at most. A `CODEX_HOME` outside
  the folder (`--codex-home`) makes the `.codex/` paths unavailable, not followed.
- A write takes a per-path lock, checks the hash, writes a temp file in the same
  directory, fsyncs, re-hashes the target and renames. The window that remains
  (another writer between the re-hash and the rename) is documented in
  `src/host/ops.ts`.
- Secret values never leave the machine. `.env*`, `*credentials.json` and
  `.codex/auth.json` show names only; `.mcp.json`, `.claude/settings*.json` and
  `.codex/config.toml` show `[redacted]` for env, headers and bearer tokens.
  Writing a redacted file back keeps the values on disk. `config.toml` edits
  keep comments and key order.
- Nothing in `src/host` imports `tmux.ts` or touches a pane (a test asserts it).

## 0.12.3

**`burrow hermes` retries `hermes mcp test` once when, and only when, it timed
out connecting.** A correctly migrated home could be stamped `fail` because the
post-write `hermes mcp test burrow` hit Hermes's 30 s `connect_timeout` once
(`Connecting to MCP server 'burrow' timed out after 30s ...; CancelledError`).
That happened in 1 of 8 dry runs of the dingus migration on rock against
0.12.2. In that run no request reached the Burrow endpoint (its log has no
`POST /mcp` in the window), and every other test in those runs passed, the timed
ones in 1.2 to 1.6 s. The new interpreter is not the cause: in 5 measured runs
its first `import mcp` took 0.41 to 0.56 s and the bridge lived 0.6 to 0.7 s.

- A failure whose line is `✗ Connection failed (...)` naming `timed out after
  Ns` or `CancelledError`, with exit 1, is retried once, and the second result
  is what the stamp reports. The retry is announced on stderr.
- Every other failure is reported from the first call, as before: an auth
  error, a closed connection, a missing server, 0 tools, unparseable output.
- The 30 s bound is Hermes's and is unchanged.

## 0.12.2

**A failed `burrow hermes` start no longer leaves a pre-0.12.0 home
half-moved.** In 0.12.0 the start renamed the home's Hermes names (MCP entry,
plugin, token) before cloning the channel and running its installer, so any
later failure left `plugins.enabled` empty, the old plugin deleted, the new one
not installed, and `mcp_servers.burrow` naming the deleted plugin and the old
token path.

- The channel checkout is now brought to its pin BEFORE the rename, so a clone,
  fetch or checkout failure writes nothing in the home.
- From the rename to the end of the start, the home runs against a snapshot. A
  failure anywhere in that span (the rename itself, the installer, the mcp SDK
  install, the second installer run, the token-mode check, the managed
  config.yaml keys) restores it and then reports the original error. If the
  restore fails too, both errors are reported, with the paths not restored and
  where the snapshot was kept.
- **What the restore covers, and nothing else:** config.yaml, .env,
  plugins/.install-metadata.json and each installs/<key>/facts.json (bytes,
  mode, mtime); the plugin trees plugins/<old>/ and plugins/burrow-platform/
  (every file's inode, bytes, mode and mtime, and every directory's mode and
  mtime); and the token file under its old and its new name (the same inode,
  bytes, mode and mtime; its value is never read). A covered path that did not
  exist before the start is removed. It does NOT undo what Hermes writes beside
  those as a side effect of the same commands, measured at hermes-agent
  fdec926e: a new dependency-environment generation under
  installs/<key>/environments/ (both `plugins remove` and `plugins install`
  commit one; restoring facts.json makes Hermes select the old one again),
  backups/config/ rotation, cache/, lock files, the channel installer's
  .suite-channel/ record, and directory mtimes above the restored paths.
- A start whose post-write validation fails (`hermes config check`,
  `hermes mcp test`) is NOT rolled back: by then the home is fully moved to
  consistent new names, and the stamp records `fail`.
- **A shared channel checkout with local edits to tracked files is refused**
  (exit 2, `plugin_checkout_dirty`) before anything is written, naming the
  directory and each modified file, and giving `git -C <dir> diff` to inspect
  the edit. `git checkout --detach <ref>` aborts only
  when a modified file differs between HEAD and the ref, and otherwise carries
  the edit into the pinned ref silently. Untracked files do not refuse. The edit
  is never reset, stashed or discarded.
- **A start that cannot tell whether the agent is running renames nothing.**
  With tmux off the CLI's PATH, or a tmux probe failing for any reason other
  than "no server running", a root still holding old names is refused with
  exit 7 and nothing is written. If the agent is stopped, start it with
  `--no-session`. A root holding no old names starts as before.
- **Pin: burrow-channel-hermes v0.4.1**,
  `189683ae8a0c7272221d13d0fef0f4e14bb242e1` (PR #10, a merge commit on main;
  was v0.4.0, `4d64006`). Its MCP bridge sends
  `User-Agent: burrow-channel-hermes/<version>`. urllib's default
  `Python-urllib/3.x` is refused by the access proxy in front of at least one
  install's host with `403 error code: 1010` (measured 2026-10-20), which is why
  a hand-edited bridge sat in one machine's shared checkout. That edit is
  exactly what the dirty-checkout refusal above now catches: inspect it with
  `git -C ~/.local/share/burrow/burrow-channel-hermes diff`, then discard it
  yourself (`git -C <dir> checkout -- <file>`) once you no longer need it. The
  CLI never does that for you.
- **Rollback:** `BURROW_CLI_REF=v0.12.1 burrow update` reinstalls 0.12.1.

## 0.12.1

**The default GitHub org is `GetBurrowing`.** The org was renamed in place on
2026-10-19; this is the one-line flip 0.7.3 deferred to cutover:
`DEFAULT_GITHUB_OWNER` in `src/repo_source.ts` and `install.sh`'s default.
Every URL the CLI builds follows it: the installer and tarball, the commits
API, `burrow update`, the Claude Code plugin clone, the OpenClaw and Hermes
channel clones, the SSH recovery hint and the units' `Documentation=` lines.
`BURROW_GITHUB_OWNER` (and `SUITE_GITHUB_OWNER`) still override it, unchanged.

- **Why it could not wait.** Through 0.12.0 a fresh clone under
  `~/.local/share/burrow/` got an origin under the old org
  (`github.com/Startup-Suite/…`), so re-cloning undid a hand-repointed origin.
  And `github.com/Startup-Suite/burrow-cli` answers 404 (measured 2026-10-20):
  GitHub's org redirect follows the name each repo had when the org moved, and
  this repo was still `suite-cli` then. 0.12.0 and earlier reached this CLI's
  own files only through the `suite-cli` fallback. Under `GetBurrowing`,
  `burrow-cli` answers first and the fallback is not asked.
- **The `suite-cli` fallback stays.** `GetBurrowing/suite-cli` still redirects
  to `burrow-cli` (301), and the fallback names no org, so nothing in it needed
  to change.
- **Existing clones keep their origin.** Neither `burrow update` nor a start
  rewrites the origin of a checkout that already exists: `burrow update` only
  runs the installer, which replaces `~/.local/share/burrow/cli` from a
  tarball and touches no git checkout; the plugin and channel checkouts are
  cloned only when absent and are otherwise fetched from whatever `origin`
  they have. GitHub redirects the old URLs, so they keep working. To repoint
  one by hand: `git -C <checkout> remote set-url origin
  https://github.com/GetBurrowing/<repo>.git`.
- **Guards.** The repository-identity test now pins the default to
  `GetBurrowing`, keeps the one-source rule for that literal, and allows the old
  org's name in `src/` and `install.sh` only on one named historical comment.
  A new assertion pins the default plugin clone URL to
  `https://github.com/GetBurrowing/burrow-channel-claude-code.git`. Override
  tests use an invented org, so they cannot pass on the default by accident.
- **Rollback:** `BURROW_CLI_REF=v0.12.0 burrow update` reinstalls 0.12.0.

## 0.12.0

**Every other adapter moves to the burrow MCP ids.** 0.11.0 renamed Claude
Code's; this renames what codex, dsh, Hermes and OpenClaw register. No dual
support: writers write only the new ids, and `src/legacy_names.ts` is the one
module under `src/` that spells the old ones (a test now fails on the
substring `startup-suite` anywhere else in `src/`, comments included).

| Adapter | Before 0.12.0 | From 0.12.0 |
| --- | --- | --- |
| codex | `-c mcp_servers.startup-suite.…`, `-c mcp_servers.suite-channel.…`; reply serverInfo `suite-channel`; prompt tag `<channel source="startup-suite" …>` | `mcp_servers.burrow.…`, `mcp_servers.burrow-channel.…`; serverInfo `burrow-channel`; `<channel source="burrow" …>` |
| dsh | `.dsh/burrow.patch.yml` `serverName: startup-suite` | `serverName: burrow` |
| Hermes | config.yaml `mcp_servers.startup-suite`; plugin `startup-suite-platform`; `mcp-tokens/startup-suite-platform.runtime-token` | `mcp_servers.burrow`; `burrow-platform`; `mcp-tokens/burrow-platform.runtime-token` |
| OpenClaw | plugin id `startup-suite-channel-plugin`; channel id `startup-suite` (`channels.startup-suite`, `bindings[].match.channel`) | `burrow-channel-plugin`; `burrow` |

Tool names follow the server id where the harness prefixes them
(`mcp__burrow__task_ack`); the channel tools' own names (`suite_reply` …) and
the Hermes gateway platform key `startup_suite` (underscore; it keys Hermes
sessions and `platform_toolsets.startup_suite`) are unchanged.

**Pins.** burrow-channel-hermes v0.4.0, `4d64006780bc3c8011d034b20910c0aee06aa4c6`
(was v0.3.1). burrow-channel-openclaw v0.9.0,
`20c0e844ec447ec56da65dd5785bed7b6c1e558f` (was v0.8.0, `ad307416`). Both are
merge commits on their repos' main. The OpenClaw plugin is still loaded from
this CLI's own checkout through `plugins.load.paths`, not from npm.

**What moves on start, and what is refused.**

- **codex, dsh: nothing to move.** Neither persists the ids: codex takes them
  on the `codex app-server` argv, and dsh's patch file is regenerated on every
  start. The next start uses the new ids; an attach to a running agent does
  not change them. A resumed Codex thread is re-sent the new instructions.
- **Hermes: moved on the start path** (`burrow hermes`, `--no-session`,
  `--stamp-only`), before the v0.4.0 channel installer runs, because these
  persist and the installer alone would install a second generation beside
  the first. The MCP entry moves through `hermes config set` / `unset`; the old
  plugin is disabled and removed through `hermes plugins disable` / `remove`;
  the token file is renamed in place (same bytes, inode and `0600` mode). An
  old name beside its new one in any one place is refused with exit 7, naming
  the file and both names, and nothing moves. `--gateway-only` (a restore's
  relaunch) moves nothing: it runs no installer, and the old plugin reads the
  old token path, so the old names stay consistent until the next start.
- **OpenClaw: refused, not moved.** No OpenClaw root that a burrow-cli stamp
  wrote was found on the old ids when this was cut, so there is no migration:
  a start (`burrow openclaw`, `--no-session`, `--gateway-only`) on a root
  whose `openclaw.json` holds the old plugin or channel id exits 7 and writes
  nothing (`--stamp-only` keeps the contract's exit 2, error code
  `legacy_openclaw_ids`). The message names the file and prints the OpenClaw
  commands, scoped to that root, that clear them: `config unset
  channels.startup-suite`, `plugins uninstall startup-suite-channel-plugin
  --force`, `config unset plugins.entries.startup-suite-channel-plugin` (the
  uninstall leaves that entry behind as `{enabled: false}`, measured), and
  `config unset bindings[N]` for each old binding. Then start again.
  Existing OpenClaw sessions do not carry over: v0.9.0's session keys are
  `agent:<id>:burrow:…`.
- **Never under a running agent.** An attach to a live session (Hermes or
  OpenClaw) with old ids attaches without stamping, says the names are dealt
  with at the next start, and changes and refuses nothing new.

**Per-agent cutover.** codex, dsh and Hermes read their MCP config at process
start (no hot reload, unlike Claude Code's subagent files and settings), so
there is no staged-file kit as there was for 0.11.0: update the CLI, then
restart each agent through its own launcher, one at a time, when it is idle.

1. `burrow update`, then `burrow --version` reads `0.12.0`. Record `tmux ls`
   before and after: the update must not have restarted any agent session.
2. **Is it idle?** `tmux capture-pane -p -t "=burrow-<agent>" | tail -30`: no
   turn in progress, and nothing typed but unsent at the prompt (if there is,
   keep it and wait). An agent that is not running needs nothing now: it
   migrates at its next start.
3. **Restart through its own launcher**, never by starting a second copy:
   - under a systemd user unit (a dsh agent whose `ExecStop` kills its tmux
     session): `systemctl --user restart <unit>`;
   - started by hand or by a launcher script: `tmux kill-session -t
     "=burrow-<agent>"`, then the same launcher (`burrow deepseek --root DIR`,
     `burrow codex --root DIR`, `burrow hermes --root DIR …`).
4. **Check it came back on the new ids:**
   - dsh: `grep serverName <root>/.dsh/burrow.patch.yml` reads `burrow`, and
     the pane or log shows the `burrow` MCP server connected;
   - codex: the bridge's app-server argv carries `mcp_servers.burrow.`;
   - Hermes: `<root>/.hermes/config.yaml` has `mcp_servers.burrow` and no
     `startup-suite`, and `plugins/burrow-platform/` exists;
   - OpenClaw: the start either stamps the new ids or refuses with the
     commands above.
5. **Text that names a tool by its full name moves at the same restart**, as
   in 0.11.0: an `AGENTS.md` or prompt that says `mcp__startup-suite__*` or
   names the `suite-channel` server. Edit it while the agent is stopped, after
   backing it up.

## 0.11.1

**Fix: `burrow status` read a not-yet-restarted folder's channel as missing.**
Run from an agent folder whose agent still runs on the pre-0.11.0 ids, status
looked for `burrow-channel` in `claude mcp list` and printed `channel missing`
for a channel that was connected as `suite-channel` (seen on hive right after
`burrow update`). It now checks the id the folder has, as doctor already did.
Nothing is renamed; the agent's next start still does that.

## 0.11.0

**The last `suite` names this CLI wrote are renamed, on each agent's next
start.** No dual support: writers write only the new names, and a folder
holding an old name beside its new one is refused, not merged.

| Before | From 0.11.0 |
| --- | --- |
| MCP server id `suite-channel` | `burrow-channel` |
| MCP server id `startup-suite` | `burrow` |
| `--dangerously-load-development-channels server:suite-channel` | `server:burrow-channel` |
| config key `suiteUrl` | `burrowUrl` |
| pane wrapper `suite-claude-continue` | `burrow-claude-continue` |
| channel entry `SUITE_*` env copies | not written; `BURROW_*` only |

- **Every Burrow tool's name changes with the server id.** Claude Code names
  tools `mcp__<server id>__<tool>`: `mcp__startup-suite__task_ack` is now
  `mcp__burrow__task_ack`, `mcp__suite-channel__suite_reply` is
  `mcp__burrow-channel__suite_reply`. Subagent `tools:` allowlists, settings
  allow-lists, hooks and `CLAUDE.md` text that spell the old prefix must move
  at the SAME restart as the agent. Claude Code hot-reloads subagent files and
  settings, so editing them while the old agent runs breaks its subagents.
- **The rename runs on a start only** (`src/legacy_names.ts`, the one module
  that spells the old names): `burrow claude` with no live session for the
  folder, and `burrow restore`. It renames the folder's local-scope entries in
  `~/.claude.json` (through `claude mcp remove` + `add-json`), its
  `.mcp.json`, the `enabledMcpjsonServers` / `disabledMcpjsonServers` lists in
  its `.claude/settings*.json`, its record's and the machine config's
  `suiteUrl` key, and moves the channel entry's `SUITE_*` env to `BURROW_*`.
  All in one start: renaming the local entries alone would unshadow a
  `.mcp.json` still enabled under the old ids and connect the agent twice.
- **Never under a running agent** (the 0.10.3 rule). An attach, `-p`, and
  `burrow claude new` beside a live session rename nothing; `new` is refused
  (exit 7) while the folder still has old names. Until then status, doctor and
  the attach read the old names read-only.
- **Refused, not merged:** an old name beside its new one anywhere above
  stops the start with exit 7, naming the file and both names. Every place is
  checked before any is changed, so nothing is renamed.
- **Restore** rewrites a roster entry recorded with `server:suite-channel` or
  `suite-claude-continue` before replaying it; replayed as recorded, the
  agent would come up without its channel. Adoption still skips a pre-0.11.0
  fallback shell.
- **The dev-channels dialog** is answered for `server:burrow-channel` only. A
  session launched with the old flag holds for a human.
- **`burrow` is no longer a legacy alias** that convergence removes; it is the
  tools id. A leftover `suite` alias is still removed. An old id left at
  local scope fails convergence as "renamed at the next start"; at user scope
  it is reported with the `claude mcp remove` command, never removed.
- **Other harnesses** rename the `suiteUrl` key in `burrow.json` (and the
  codex bridge in its folder record) at their own start, beside the 0.10.2
  file rename. Their own MCP ids (Codex's `-c mcp_servers.startup-suite`,
  hermes-suite-channel's `mcp_servers.startup-suite`, OpenClaw's channel id)
  are not renamed by this release.

## 0.10.3

**Fix: an attach no longer renames an agent root under its running agent.**
0.10.2 said "a root whose agent is running keeps its old names until that
agent's next start". That was false. On hive on 2026-10-20 a watchdog re-ran
`burrow deepseek` against oddjob's live session; the run renamed the root,
then attached, and the running `dsh` was left holding
`--patch .../.dsh/suite.patch.yml`, a path that no longer existed.

- **`deepseek`** renames only on a path that starts the agent: `--no-session`
  (the process that execs `dsh`, which is also what the tmux session runs),
  and the tmux path once it has decided to create a session (none, or a stale
  one). Attaching to a live session renames nothing. It also no longer
  rewrites `.dsh/burrow.patch.yml` on every attach; the start writes it.
  Before it knows which it will do, it reads an unmigrated root through the
  old names, read-only (`readablePath` in `src/agent_root_names.ts`).
- **`hermes` and `openclaw`** (no flag): their stamp renames, so while the
  agent's session is live and the root still holds old names, the run skips
  the stamp and only attaches, saying so. The next start (`--gateway-only`)
  renames. A root already renamed is stamped on attach as before. Their
  running gateways hold none of the five paths, so 0.10.2 broke nothing live
  here; the stated rule was still false.
- **Unchanged:** `--gateway-only` and the `codex` bridge rename, and both
  are starts. `burrow status`, `burrow update` and `burrow restore` rename
  nothing themselves (`restore` replays the recorded start, which does).
  **`--stamp-only` still renames whether or not the agent is running.** It is
  an explicit rewrite of the root, not an attach, and it does not look at
  sessions.

## 0.10.2

The last `suite` names in an agent root are now `burrow` names. There is no
dual read: the first 0.10.2 run in each root renames what is there.

| Before | From 0.10.2 |
| --- | --- |
| `suite.json` | `burrow.json` |
| `.suite-stamp.json` | `.burrow-stamp.json` |
| `.suite-state.json` | `.burrow-state.json` (still `0600`) |
| `.suite-codex/` | `.burrow-codex/` |
| `.dsh/suite.patch.yml` | `.dsh/burrow.patch.yml` |

- **One-shot rename, in place** (`src/agent_root_names.ts`). Old present and
  new absent: `rename(2)`, which keeps mode and owner. Both present: the verb
  refuses, names both paths, and renames nothing (every entry is checked
  before any moves). Already migrated: nothing happens.
- **Where it runs:** wherever a verb resolves the agent root, before it reads
  it. That means the stamp (`hermes`, `openclaw`, including `--stamp-only`),
  their `--gateway-only` relaunch, `deepseek` (its `--root`, a cwd that holds
  the old identity, and the default `~/agents/<name>`), and the `codex` bridge
  process. `burrow status` and `burrow update` never rename. ~~A root whose
  agent is running keeps its old names until that agent's next start.~~
  **False as shipped; see 0.10.3.** `deepseek`, `hermes` and `openclaw`
  renamed before attaching to a live session.
- **A stamp survives the rename.** The inputs digest covers harness, writer
  version, Burrow URL, runtime id, token ref and the verb's non-secret inputs.
  None of those names a file in the root, so a renamed root still passes the
  `--gateway-only` gate without a restamp.

## 0.10.1

The agent-host features from core task 01a10322, which shipped only on the
`task/01a10322-…-pane-status` branch (pinned by core's agent host at
`3f80728`, 0.8.0), are now on main.

- **`burrow pane-status --session NAME [--answer]`**: one look at an agent's
  Claude Code pane as JSON, for a supervisor with no terminal. It prints one
  document and writes it to `<state>/burrow/sessions/<session>.status.json`
  (0600, atomic). The states are `ready`, `dialog`, `needs_login`,
  `unknown_dialog`, `starting`, `stuck` and `gone`. Login screens are
  recognised and reported, never answered.
- **The API-key confirmation is answered for the agent's own
  `ANTHROPIC_API_KEY` only.** Any other key, or no key, reads `needs_login`.
- **Unattended launches skip Claude Code 2.1.295's onboarding.**
  `BURROW_UNATTENDED=1` (set by the agent host's unit) seeds
  `hasCompletedOnboarding` before launch. A launch record beside the session
  log carries the `stuck` and `auth_error` states.
- **`needs_login`** is reported for a key rejected at startup and for no key
  at all.
- Ported to 0.10: the status file and launch record resolve through
  `<state>/burrow` like the session log; the env name is `BURROW_UNATTENDED`
  (was `SUITE_UNATTENDED`); messages say `burrow`.

## 0.10.0

The `suite` command alias is removed. `burrow` is the only command.

- **install.sh renders one launcher, `burrow`.** It no longer writes
  `<bin>/suite`, no longer announces an existing `suite` as the install it
  replaces, and its report has no `suite (alias)` row. A `suite` an earlier
  install left behind is not deleted: remove it once nothing invokes it.
- **The launcher and `cli.ts` drop the alias plumbing**: `BURROW_INVOKED_AS`,
  the stderr notice (`suite: this command is now burrow; ...`) and
  `BURROW_NO_DEPRECATION` are gone. The launcher's bun-bootstrap messages say
  `burrow:` instead of `suite:`.
- **`package.json` has one bin entry, `burrow`.** `--help` no longer mentions
  the alias.
- Unchanged: the `SUITE_*` environment fallbacks, the one-shot state migration
  (which still rebinds units that name `suite` to `burrow`), and the `suite`
  MCP server and `suite-*` tmux session names.

## 0.9.0

Burrow rename B2: what 0.8.0 left under the old names moves, once, on the first
0.9 run, and the CLI's repo becomes `burrow-cli`. No running agent is stopped,
orphaned or duplicated by any of it.

- **One-shot state migration** (`src/migrate.ts`, run from `cli.ts` before
  dispatch; skipped for `--version`, `--help`, `update`, `pane-status` and every
  `--stamp-only`; stderr only). Everything now resolves under `<data>/burrow`,
  `<state>/burrow` (roster, session logs) and `<config>/burrow`. An entry no
  live process references is renamed (across filesystems: copied to
  `<target>.incoming`, renamed into place, source removed); a live one is copied
  and the original left byte-identical; a refused one gets a
  `MOVED-TO-BURROW.txt` breadcrumb, is recorded in `<state>/burrow/migration.json`,
  keeps resolving to its old path for that entry only, and is retried on each
  run. The config dir moves an allowlist (`config.json`, `state.json`,
  `watch.env`, `agents`, `credentials.json`) and leaves anything else as
  foreign. `watch.env`'s `SUITE_TELEMETRY_AUTH` becomes `BURROW_TELEMETRY_AUTH`
  at 0600. Plugin checkouts are renamed as they move:
  `claude-code-suite-channel` -> `burrow-channel-claude-code`, and the openclaw
  and hermes equivalents. A lock serialises concurrent first runs; once done,
  a run reads `migration.json` and nothing else. Old dirs are never deleted;
  `burrow doctor` lists them and what still uses them. `install.sh` puts the
  library at `<data>/burrow/cli`; the old `<data>/suite/cli` is retired, not
  moved, because the running watch daemon executes from it.
- **Recorded paths are rewritten**: `~/.claude.json` channel entries (through
  the claude CLI, read back, restored on a failed add), `openclaw.json`
  `plugins.load.paths`, `.dsh` patch files and Hermes `config.yaml`, each with
  a backup. A dev checkout's agent is listed, never written.
- **Units**: `burrow-watch` and `burrow-agents` (launchd
  `technology.milvenan.burrow-*`), `KillMode=process` in both. The migration
  stops the old unit before starting the new one, carries enablement across and
  retires the old file to `*.retired-by-burrow-<ts>`; it never stops a unit
  whose cgroup holds a tmux server or pane, and the supervised daemon never
  stops its own unit.
- **tmux sessions are `burrow-*`.** A live `suite-X` is still found, attached
  and restored by every verb; a stale one is recycled and comes back as
  `burrow-X`. An entry running a dev checkout keeps its recorded name.
- **The Claude Code plugin is pinned.** `CLAUDE_CODE_CHANNEL_REF` is
  `a77532e6623405c2eb9043d2d663a1e09a3e45f2` (burrow-channel-claude-code 0.4.1).
  Before, an existing checkout was never pulled, so a host stayed on the commit
  it first cloned. `burrow claude` now holds it at the pin: at the pin it runs
  no git at all (HEAD is read from the files); behind it, clean and unused, it
  fetches only when the pin is missing, `checkout --detach`es the pin, runs
  `bun install` and records the pin in `node_modules/.burrow-cli-deps-ref`. A
  dirty, diverged or in-use checkout is left exactly where it is, with a
  launch warning saying why, and the agent starts anyway. Never reset, never
  forced. `HERMES_CHANNEL_REF` moves to `36e3d5398d724be0fe55232a7df536454ca189c9`
  (burrow-channel-hermes v0.3.1). `OPENCLAW_CHANNEL_REF` stays at v0.8.0.
- **Tags install.** `BURROW_CLI_REF=v0.8.0` used to 404, because `install.sh`
  read every non-SHA as a branch. A SHA and a full `refs/heads/*` or
  `refs/tags/*` ref are fetched as given; a bare name is tried as a branch, then
  as a tag on a 404, so a branch still wins. A failed install names every URL it
  tried and what each answered. The ref is now validated in `install.sh` too.
- **The repo is `burrow-cli`.** Every fetch of this CLI's own files (the
  installer, the tarball, the commits API) tries `burrow-cli` first and
  `suite-cli` only on a 404, so it works before `gh repo rename` and after it
  without relying on GitHub's redirect. Any other failure stops rather than
  falling back. `BURROW_CLI_REPO` names one repo instead. The channel repos are
  cloned by their own names: `burrow-channel-claude-code`,
  `burrow-channel-openclaw`, `burrow-channel-hermes`. The units'
  `Documentation=` and the README install line point at `burrow-cli`.
- **The product is Burrow in the code, the README and the docs.** Comments,
  messages, test names and the bundled dsh plugin's tool description say
  Burrow. The old name stays only on the lines `test/product_name.test.ts`
  lists, each with its reason: changelog entries before this one, the license
  holder, the GitHub org literal, and a verbatim pre-0.9 unit file. The test
  fails on an unlisted line, on a listed line that is gone, and on the product
  called by both names. In the shipped files the old repo name stays where
  the fallback fetches it, in the README's compatibility note, and in the
  OpenClaw plugin's on-disk deps marker, which existing checkouts carry. The README's
  Compatibility section now describes the one-shot move and its breadcrumbs
  in place of the config-dir existence rule.

## 0.8.1

Ported from the 2026-09-08 dsh working tree (most of which already landed
separately); this is the part that did not.

- **dsh agents can post into a Suite space: the federation plugin registers a
  `suite_reply` tool.** The hosted Suite MCP surface has no tool that posts a
  message into a space — only reads, plus `dm_create`, which is humans-only —
  and Claude-side agents get their `suite_reply` from a separate local MCP
  bridge (a 2026-08-31 product decision keeps the dsh send path named
  `suite_reply`). This closes the gap over the websocket the plugin already
  holds. The contract is honest about what the channel can answer: core never
  replies to a `reply` push (`handle_in` returns `{:noreply, socket}` on both
  branches), so the tool sends, listens ~1.5s for a separate `error` event,
  and resolves ok only if none arrives — a refusal check, not a delivery
  receipt. When `space_send_message` lands on the hosted surface this should
  be deleted in favour of it.
- **Registration of the tool is non-fatal, and `tools` is an optional nested
  inject.** The plugin ships in every `burrow deepseek` install, and dsh builds
  without a mounted tools service must lose the send path, not the agent.
  Cordis holds a plugin INACTIVE until every entry in its top-level `inject`
  mounts, so `tools` is never listed there: it is resolved by a nested
  `ctx.inject(['tools'], ...)` inside apply. A build without the service keeps
  that nested fiber inactive and the plugin alive; a build with it registers
  the tool (`TOOL-REGISTERED` on stderr), and a throwing `register` is logged
  loudly (`TOOL-REGISTER-FAILED`) and never rethrown — federation carries on
  either way. The tool itself arrives through `@deepseek-ai/dsh-tools`
  (`defineTool`).
- **The `session/event` live tool trace.** `tool/call` lines with truncated
  arguments and `tool/result` lines carrying only byte sizes are written to
  stderr as they are recorded, so a `burrow deepseek` pane shows what the
  agent is doing between ATTENTION and REPLY instead of a burst of history
  afterwards. Registered on `ctx` so it needs no per-session re-attach; the
  whole trace body is wrapped so it can never disturb the turn it describes.
- **Queued dispatches show typing.** A message queued behind a running turn
  in the same space pushes a `typing` indicator, so an agent that is visibly
  working is distinguishable from one that dropped the message.
- **`burrow deepseek` records its launches for restore-on-boot.** The verb
  now carries `restore` deps exactly as `burrow claude` does: a successful
  tmux session create records the session with kind `deepseek` and the full
  tmux argv, so `suite restore` can relaunch dsh agents alongside recorded
  claude ones. Injected, so tests record nothing.
- **Tests:** suite_reply resolves ok when no error event arrives within the
  grace window and `ok:false` with the error detail when one does; non-fatal
  registration when the tools service is missing or `register` throws; the
  queued `typing` push; the trace's truncation, byte counting and
  crash-proofing; deepseek launch recording (created yes, attach no).
- **Rollback:** `SUITE_CLI_REF=<merge-commit-of-0.8.0> suite update`
  reinstalls 0.8.0. It does not touch credentials or connections.

## 0.8.0

The command is now `burrow`. Everything that worked under `suite` still works;
README, [Compatibility](README.md#compatibility), lists what kept its old name
and why.

- **Two launchers.** `install.sh` writes `burrow` and `suite` (two rendered
  files, no symlink). `suite` prints one stderr line,
  `suite: this command is now burrow; suite keeps working as an alias`, and
  otherwise behaves identically: stdout is byte-for-byte the same, because
  `--version`, `status --json` and `--stamp-only` are machine-read.
  `BURROW_NO_DEPRECATION=1` silences it. The installer announces an existing
  `suite 0.7.x` by that name and offers to replace it; its last line is
  `burrow init`.
- **`BURROW_*` environment variables, `SUITE_*` still read.** Every variable is
  resolved by one function (`src/env_names.ts`): `BURROW_X` when set and
  non-empty, else `SUITE_X` with one deprecation line on stderr per name. Both
  set: `BURROW_X` wins, silently. Values the CLI writes for other programs (the
  channel MCP entry, the launcher, the installer environment of `burrow update`)
  carry both names. `BURROW_*` is stripped from harness children like
  `SUITE_*`, so a `BURROW_TOKEN` never reaches one.
- **Config dir.** `~/.config/burrow` on a new host; an existing
  `~/.config/suite` keeps being used when there is no `~/.config/burrow`.
  Nothing is migrated, copied or deleted.
- **MCP registration converges** on the unchanged names `startup-suite` and
  `suite-channel`. Leftover user- or local-scope alias entries named `suite` or
  `burrow` are removed, one printed row each, naming the host they pointed at.
- **Messages, help and docs say `burrow` and Burrow.** Every hint and error
  prefix comes from one constant, `CLI_NAME` in `src/version.ts`. The package is
  `burrow-cli`. `--burrow-url` is accepted beside `--suite-url` (and wins).
- **Conventions.** `src/claude_md.ts` exports `BURROW_CONVENTIONS`;
  `SUITE_CONVENTIONS` is the same string, kept for core's agent-host, which
  imports it. A folder with neither conventions file gets
  `BURROW_CONVENTIONS.md`; an existing `SUITE_CONVENTIONS.md` keeps its name and
  is still the one refreshed.
- **A failed convergence step no longer stops a launch.** When the channel
  plugin checkout (clone, fast-forward, `bun install`) or the MCP alias
  convergence fails, `burrow claude` and `burrow restore` print a
  `burrow: WARNING: ... failed for <folder>; launching anyway.` block and start
  the agent. A missing token or a refused `claude mcp add` still stops it.
- **Channel pins** move to the tagged Burrow plugin releases:
  `OPENCLAW_CHANNEL_REF` is `ad307416839aaf266ce6fd941dbcc25446e0445c`
  (burrow-channel-openclaw v0.8.0) and `HERMES_CHANNEL_REF` is
  `f1399d77eba86f898d0d32de8c8baa0a783a72ec` (burrow-channel-hermes v0.3.0).
  The Claude Code plugin is not pinned; a fresh checkout clones its main
  (burrow-channel-claude-code 0.4.0, a5a981bc, at release time).
- **Unchanged on purpose:** the lib and data dirs (`~/.local/share/suite/`),
  the watchdog and restore unit names and launchd labels, the binary path the
  units run, the tmux session prefix `suite-`, and the repo names.

## 0.7.3

- **The GitHub org is no longer hard-coded.** Every repo URL the CLI builds
  (its installer and tarball in `install.sh` and `suite update`, the commits
  API lookup, the Claude Code plugin clone, the OpenClaw and Hermes channel
  clones, the SSH recovery hint, and the units' `Documentation=` lines) now
  comes from one place, `src/repo_source.ts`, plus one default line in
  `install.sh`. `SUITE_GITHUB_OWNER` overrides the org. It is read from the
  process environment only, never from a config file, and must be a GitHub
  owner name (1-39 letters, digits or hyphens, not starting with a hyphen).
  Anything else is refused by name before a URL is built. Unset or empty means
  the default.
- **The default stays `Startup-Suite`.** URLs under it keep working after the
  org rename through GitHub's redirects. Flipping the default is a one-line
  change to `DEFAULT_GITHUB_OWNER` plus `install.sh`'s default, in a later
  patch release at cutover, once the new org exists.
- **`suite update` passes the owner, as it already passes the ref.** It exports
  the same `SUITE_GITHUB_OWNER` it built the installer URL from into the
  installer's environment, so the installer and the tarball cannot come from
  two orgs, and it prints the resolved `owner/repo` on every update.
- **Channel pins bumped.** `OPENCLAW_CHANNEL_REF` is now
  `b220c8b1240dc337f48fe2f92967816f84344582` (openclaw-suite-channel v0.7.0,
  PR #31: underscore tool names first, dotted fallback), and
  `HERMES_CHANNEL_REF` is now `71041456d605e2d3341a214e5c09e924148f3558`
  (hermes-suite-channel v0.2.0, PR #6: overridable install repo). Both are the
  tip of their repo's main.
- **The SSH recovery hint names the checkout's own repo.** Through 0.7.2 an
  auth failure fetching the OpenClaw or Hermes channel checkout suggested
  pointing it at the Claude Code plugin's remote.
- **Rollback:** `SUITE_CLI_REF=0688c5d4b1748b90da208aaef7d99f6dfa3842ab suite update`
  reinstalls 0.7.2. It does not touch credentials or connections. A tag is not
  an install ref (`install.sh` reads every non-SHA ref as a branch), so the
  release identity of 0.7.3 is its merge commit on main plus
  `suite --version`.

## 0.7.2

- **dsh `usage_event` names the task and stage it belongs to.** The
  suite-federation plugin now sends top-level `task_id` (from the dispatch
  signal, falling back to `context.task.id`) and `metadata.stage_id` (the plan
  stage whose status is `running`). Core matches usage reports to dispatches
  on those two keys; without them every dsh agent's client-side token and turn
  figures were unattributable. A dispatch with no task (a plain mention) sends
  null for both, never an invented id.

## 0.7.1

- **The connection is per agent folder, not per machine.** Through 0.7.0,
  `suite init` saved ONE connection per machine, so `suite init` in a second
  agent folder silently re-pointed the first: the next `suite claude` there
  treated its own MCP entries as stale and rewrote them with the other agent's
  runtime, URL and token. Now `suite init` saves the connection for one folder
  (the working directory, or `--dir PATH`) under
  `~/.config/suite/agents/<key>.json` plus a 0600 `.credentials.json`, outside
  the folder. `suite init` in folder B cannot change folder A's bytes.
- **The legacy machine connection is assigned to no folder.** A 0.7.0
  `config.json` / `credentials.json` connection is still read and reported
  (`suite status` prints it as `legacy`), but it is never written, deleted or
  used to identify or wire a folder. **Re-run `suite init` (or
  `suite init --from-mcp-json`) in each agent folder after upgrading.** Until
  then, `suite claude` in a folder that has Claude entries and no record
  leaves the entries as they are, registers nothing and says so; in a folder
  with neither, it asks the init questions when it has a terminal.
- **Existing entries are repaired when the agent is next started, not by
  `init`.** `suite init --from-mcp-json` alone does not rewrite a folder's local
  Claude entries; `suite init` never runs `claude`. Once a folder has a record,
  the next `suite claude` there, or the next `suite restore` that starts that
  folder's agent, compares the entries with the record and rewrites the ones
  that differ. `suite restore` now does that before replaying each `claude`
  roster entry. It skips an agent whose session is already live, and does not
  rewire it.
- **`suite init --from-mcp-json`** adopts the folder's own `.mcp.json`, so no
  token passes through an argv, a shell or a terminal. It refuses, naming fields
  and never values, when the entries are missing, name different hosts, or carry
  different tokens.
- **`suite doctor` has an `agents` check.** It fails on any cross-wired agent
  folder on the machine, where the record, the local Claude entry and
  `.mcp.json` name different runtimes or hosts, and on any user-scope Suite
  entry. It names the folder and the runtime ids, reads `~/.claude.json`
  directly, never runs `claude mcp get/list`, and writes nothing. Its `install`
  check reads this folder's record.
- **`suite status` lists every agent folder** with its runtime and install,
  from the same inventory as `--json`, so both count the same agents. A folder
  wired only by its Claude entries is listed as `(unrecorded — run suite init)`.
- **An unwired `suite claude` names the folder** it could not connect, and
  where to run `suite init`; so do the `suite codex` and `suite deepseek`
  refusals.
  **`suite status --json [--dir PATH]`** prints one document,
  `contract_version` 1, with `connection`, `legacy_connection` and an `agents`
  row per agent (`session`, `kind`, `root`, `runtime_id`, `suite_url`, `state`,
  `channel`, `verdict`, `recorded`, `wiring`). No token value or token field
  appears, and no row takes its runtime id from the legacy connection. See the
  README's status contract.
- **`suite watch` telemetry events carry `runtime_id`** from the event's folder
  record, or null.

## 0.7.0

- **`suite codex`: a Codex agent in Suite, through `codex app-server`.** It
  reuses the saved install connection, or asks for it inline. When Codex is
  not logged in, it runs Codex's own `codex login --device-auth`, which needs
  no browser on the host. It gives Codex the install's MCP tools plus a
  `suite-channel` server with `suite_reply`, `suite_typing`,
  `suite_reply_chunk` and `suite_reply_with_media`, as `-c` overrides, so no
  config file is edited and no token is in an argv. Each Suite space maps to
  one persistent Codex thread, which is resumed after a restart. Approval
  requests follow `--approvals accept|decline` (default `accept`, the parity
  of `suite claude`'s `--dangerously-skip-permissions`). It runs under the same
  tmux, restore and watchdog supervision as `suite claude`. `CODEX_HOME`
  defaults to `<root>/.codex`.
- **`suite restore` and `suite status` know the `codex` kind**, and adoption
  recognises a running `suite codex` bridge.

## 0.6.1

- **Agents come back with nobody at the keyboard.** Claude Code shows a
  full-screen "Loading development channels" warning on every launch with
  `--dangerously-load-development-channels`, and in a new folder it first asks
  whether the folder is trusted. Until someone answered, a restarted or
  rebooted agent sat there alive and silent. `suite claude` and `suite restore`
  now watch each session they start for up to 60 seconds and answer those
  dialogs — plus the bypass-permissions acceptance and the "New MCP server
  found" prompt (answered "Continue without", never an approval). `suite watch`
  answers one still on screen in a session it owns, as a backstop.
- **Only screens known word for word.** A dialog is answered only when its
  whole text matches the screen captured from Claude Code 2.1.288 (kept as test
  fixtures), with the folder it names being the folder the agent was launched
  in and the channel being `server:suite-channel` alone. The key depends on
  where the cursor is: two of these dialogs default to "No, exit". A reworded
  or unknown dialog gets no keys and one log line saying so.
- **Every key is logged** to `~/.local/state/suite/sessions/<session>.log`, and
  each tmux call targets the session by exact name (`=NAME:`), never a prefix.

## 0.6.0

- **`suite init` is harness-neutral.** It connects the machine to a Suite
  install and does nothing else: it checks `bun` and `tmux`, saves the URL,
  runtime id and token, and installs the watchdog. It no longer clones the
  Claude channel plugin, runs `claude mcp add` or writes `CLAUDE.md`. Before
  this, on a machine without Claude Code (a fresh Mac, or a DeepSeek-only box),
  init died at `claude mcp add` with `ENOENT: claude`.
- **`suite claude` does its own wiring.** Before each launch it clones the
  channel plugin if it is absent, writes `CLAUDE.md` if there is none, and
  registers each MCP entry that is missing or no longer matches the saved
  connection. It uses the saved connection and does not ask for credentials
  again. A folder that is already wired runs no `git`, `bun` or `claude mcp`.
  An existing plugin checkout is no longer pulled. Re-running init used to
  update it; update it with `git -C ~/.local/share/suite/claude-code-suite-channel pull`.
- **No chicken-and-egg.** `suite claude`, or `suite deepseek` from a terminal,
  on a machine with no saved connection now asks the init questions itself
  (URL, runtime id, token) and saves the answers. It no longer says "run suite
  init first". Off a terminal, `suite claude` warns and starts Claude without
  Suite wiring, which is what it did before. `suite deepseek` refuses as before.
- **The token is saved** in `~/.config/suite/credentials.json`, mode 600, next
  to `config.json`, so any harness verb can reuse it. Before this the only copy
  was inside Claude's MCP entries. A machine set up by 0.5.x is asked for its
  token once, and only if an entry has to be rewritten. With `--token-from-env
  VAR`, only the name is saved (config `tokenEnv`).
- **`suite deepseek` finds the token `suite init` saved.** Before this it read
  `state.json`, which init never wrote, so it always failed with "no runtime
  token found" unless the agent root had its own state file.
- **`suite doctor` reports two halves.** The install connection (`install`,
  `tmux`) comes first, then the claude harness. A missing, moved or unreadable
  Claude entry now points at `suite claude`. A rejected credential still points
  at `suite init`.
- `suite init --checkout` is accepted and ignored, with a note saying so.
- `suite hermes` and `suite openclaw` are unchanged. They take their identity
  from flags and the agent root's `suite.json`, and never depended on init.

## 0.5.1

- **`suite deepseek` works from the agent's folder.** `cd ~/agents/oddjob &&
  suite deepseek` now uses that folder's own `suite.json` and
  `.suite-state.json`, as `--root` does. Before this it fell back to the machine
  config and said to run `suite init`. When the agent's session is live the
  command attaches to it, and when the session is stale it is recycled, as
  `suite claude` does. `--root` still takes precedence. A parent directory of
  an agent root is not treated as that agent.
- **`suite deepseek` passes the agent's `env` block to the harness.**
  The `env` in `<root>/.suite-state.json` (`OPENROUTER_API_KEY`, `DSH_MODEL`,
  `DSH_PERMISSION_MODE`, ...) was never read. dsh therefore started without its
  model key, connected, and failed every turn with `MISSING_CREDENTIAL`. Those
  values now go into the environment only, and the argv guard covers them. The
  agent's values override both the inherited environment and the defaults. The
  patch declares the model that `DSH_MODEL` selects, so choosing a model other
  than the default no longer fails with `UNKNOWN_MODEL`. The command now warns
  when the OpenRouter route has no key.

## 0.5.0

- **`suite init` registers the MCP entries per agent directory, not per
  machine.** Both `suite-channel` and `startup-suite` are now added at local
  scope, from the agent directory. They used to be added at user scope, which
  is one entry shared by every Claude on the machine, so installing a second
  agent replaced the first agent's entries with the second one's Suite and
  runtime. On a real host that meant an agent's next restart would have
  federated into the other install as the other runtime. Nothing is written
  into the agent directory; the entries live in the mode-600 `~/.claude.json`
  under the directory's key. `init` never removes or rewrites a user-scope
  entry, because another agent may still depend on it. It warns when that entry
  names a different runtime, and this directory's own entry takes precedence
  here. A re-run replaces only this directory's entries. Agents that relied on
  the old user-scope entry keep working until you run `suite init` in their
  directory.

- **A new agent's first `suite claude` stays up again.** `suite claude` injects
  `--continue`, and in a directory with no conversation Claude exits 1 with "No
  conversation found to continue". The earlier retry (PR #21) ran from `suite
  claude` when the session was dead 1.5 s after launch, but Claude's development-channels warning
  (and, in a new directory, the workspace-trust prompt) keeps the process alive
  until it is answered. So the retry never fired, `suite claude` printed
  "started …", and the agent exited as soon as the dialog was accepted. The
  fallback now runs in the pane itself: `/bin/sh -c` runs claude with
  `--continue`, and if that exits non-zero it `exec`s claude without it. The
  relaunch shows the development-channels warning again, so a new agent asks
  for it twice. The
  argv still reaches claude as positional parameters and is never parsed as
  shell text. It does not retry after exit 0, after death by signal, or when the
  first run lasted 5 minutes or more, because a continued conversation that
  exits non-zero after that long has crashed, and restarting it fresh would drop
  the conversation without saying so. The restore roster records the wrapped
  command, and `suite restore --adopt` adopts the claude process under the
  shell, not the shell.

## 0.4.0

- **`suite hermes` and `suite openclaw`: stamp a Hermes or OpenClaw agent root
  Suite-ready, then run its gateway in a persistent tmux session.** Each agent's
  harness state lives under its root, never in `~/.hermes` or `~/.openclaw`,
  and neither verb installs, starts or restarts a daemon. The runtime token is
  accepted only by reference (`--token-ref file:<path>` or
  `--token-ref keychain:<item> --keychain-service <svc>`); a literal is refused.
- **`suite hermes` stamps a lean toolset for the Suite platform by default.**
  It sets `platform_toolsets.startup_suite: [hermes-webhook]` (web, vision and
  clarify, plus every enabled MCP server, so the Suite bridge stays) and no
  other toolset key. The reasons: a channel agent's capabilities come through
  the Suite MCP bundle, shell and file tools widen what untrusted chat can
  reach, and Hermes's own default makes the first prompt 16,633 tokens, which
  a 16K-context model cannot answer. `--full-toolset` opts out, removing the
  key only when it holds exactly that lean list. An operator's own value is
  never overwritten.
- **Stamp results report what happened, not what was planned.** Each action
  carries `applied`; a failed run lists the writes it never reached as
  `applied: false`, and a harness install that ran before a refusal is still
  listed. A run that fails after its first write records `fail` in
  `.suite-stamp.json`, so `suite status` and `--gateway-only` never act on an
  older `pass`.
- **A signalled gateway wrapper takes its gateway down.** The session exec
  forwards SIGTERM and SIGHUP (and SIGINT when no terminal delivered it) to the
  child and waits for it, instead of leaving it orphaned.
- **`--stamp-only` is a stable machine contract** for callers such as core's
  installer `setup channel` step: one JSON document on stdout
  (`contract_version: 1`, additive changes only), and exit codes 0 ok, 1 failed,
  2 refused, 3 blocked on a human. The README's "Stamp contract" section is the
  reference, and a test keeps it in step with what the code emits.
- **`suite status` lists stamped agents** with kind, root, session state and the
  last stamp verdict. A gateway that died takes its tmux session with it, so a
  recorded agent that is not running reads `stale`, not absent. Sessions of
  other kinds are now checked for their own process (`dsh`, `hermes`,
  `openclaw-gateway`), so they are no longer reported as a dead Claude.
- **The restore roster records `hermes` and `openclaw` agents**, and
  `suite restore --adopt` recognises their gateway sessions.

## 0.3.0

- **`suite init` no longer leaves an agent without the conventions just because
  the repo ships its own `CLAUDE.md`.** That filename carries two different
  documents — an agent's brief and a project's codebase guide — and `exists`
  cannot tell them apart, so in most mature repos `init` skipped, printed
  `present, left alone`, and the agent received none of the conventions with
  nothing saying so. An existing `CLAUDE.md` is still **never** written to.
  Instead the conventions go to `SUITE_CONVENTIONS.md`, a file the CLI owns
  outright and rewrites on every run, and `init` names what the existing file is
  missing plus the one line (`@SUITE_CONVENTIONS.md`) that loads it. A
  `CLAUDE.md` that already states the conventions gets no second file.

## 0.2.0

- **`suite init` seeds a starting `CLAUDE.md`** for new Suite agents — how a
  runtime is expected to behave on the platform, distilled from the briefs
  already in use. An existing file is never overwritten; a re-run reports
  `present, left alone`. The template is static and carries no identifiers.
- **Sessions are created with tmux mouse mode on**, scoped to the session and
  never `-g`. Without it, tmux turns a wheel event inside a full-screen app into
  arrow keys, so scrolling an agent walks its input history instead of its
  scrollback. New sessions only — reattaching never re-configures a session you
  are already working in. Note mouse mode also routes click-drag to tmux's
  selection, so a native selection needs the terminal's override modifier
  (Option on macOS).
- `--session` is wired through, so the flag the README documents exists.

## 0.1.0

First tagged version: `init`, `claude`, `doctor`, `status`, `update`, the POSIX
launcher and `install.sh`.
