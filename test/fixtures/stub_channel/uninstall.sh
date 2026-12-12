#!/usr/bin/env bash
# A stand-in for burrow-channel-hermes's uninstall.sh, for test/hermes.test.ts.
#
# The observable contract of the real one at the pinned HERMES_CHANNEL_REF,
# and only that: unset `mcp_servers.burrow`; `hermes plugins remove` the
# plugin; when the install record exists, put config.yaml back from
# .suite-channel/config.yaml.pre-install BYTE FOR BYTE when its parsed value,
# minus the empty `plugins:` bookkeeping the install added, equals the
# pre-install one, and otherwise (edited since) keep the file and remove only
# that bookkeeping, saying "edited after the install"; remove the token file,
# the record and the twelve BURROW_/SUITE_ .env lines; end stdout with exactly
# `burrow-channel-hermes: uninstalled`. The YAML comparison runs in the stub
# hermes (`__stub-uninstall-config`), which has a YAML parser.
#
# Each call is recorded under $HOME/uninstaller-calls/<n>/argv (NUL separated).
set -euo pipefail

log() { printf 'burrow-channel-hermes: %s\n' "$*" >&2; }
die() { printf 'burrow-channel-hermes: error: %s\n' "$*" >&2; exit 1; }

LOG="$HOME/uninstaller-calls"
mkdir -p "$LOG"
n=$(find "$LOG" -mindepth 1 -maxdepth 1 -type d | wc -l)
CALL="$LOG/$((n + 1))"
mkdir -p "$CALL"
printf '%s\0' "$@" >"$CALL/argv"

HH="" HB="hermes" PY=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --hermes-home) HH="$2"; shift 2 ;;
    --hermes) HB="$2"; shift 2 ;;
    --python) PY="$2"; shift 2 ;;
    *) die "unknown argument: $1" ;;
  esac
done
[ -n "$HH" ] || die "--hermes-home is required"
[ -d "$HH" ] || die "no Hermes home at $HH"
[ -n "$PY" ] || die "the stub requires --python (the CLI always passes it)"
export HERMES_HOME="$HH"

if "$HB" config get mcp_servers.burrow >/dev/null 2>&1; then
  "$HB" config unset mcp_servers.burrow >&2
  log "removed MCP server burrow"
fi
if [ -e "$HH/plugins/burrow-platform" ]; then
  "$HB" plugins remove burrow-platform >&2
  log "removed plugin burrow-platform"
fi
RECORD_DIR="$HH/.suite-channel"
[ ! -f "$RECORD_DIR/record" ] || "$HB" __stub-uninstall-config "$RECORD_DIR" >&2
# Failure knob (the remove_incomplete tests): `keep-token` in $HOME/uninstaller-knob leaves the token file.
KNOB=""
[ ! -f "$HOME/uninstaller-knob" ] || read -r KNOB <"$HOME/uninstaller-knob" || true
TP="$HH/mcp-tokens/burrow-platform.runtime-token"
[ "$KNOB" = keep-token ] || [ ! -e "$TP" ] || { rm -f "$TP"; log "removed the token file $TP"; }
ENV_CREATED=0
if [ -f "$RECORD_DIR/record" ]; then
  ! grep -qx 'mcp_tokens_existed=0' "$RECORD_DIR/record" || rmdir "$HH/mcp-tokens" 2>/dev/null || true
  ! grep -qx 'env_existed=0' "$RECORD_DIR/record" || ENV_CREATED=1
fi
[ ! -d "$RECORD_DIR" ] || { rm -rf "$RECORD_DIR"; log "removed the install record $RECORD_DIR"; }
ENV_FILE="$HH/.env"
if [ -f "$ENV_FILE" ]; then
  re='^[[:space:]]*(export[[:space:]]+)?(BURROW|SUITE)_(URL|RUNTIME_ID|RUNTIME_TOKEN_FILE|RUNTIME_TOKEN|ALLOW_ALL_USERS|ALLOWED_USERS)[[:space:]]*='
  out="" removed=0
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" =~ $re ]]; then removed=1; else out+="$line"$'\n'; fi
  done <"$ENV_FILE"
  if [ "$removed" = 1 ]; then
    printf '%s' "$out" >"$ENV_FILE.tmp"
    chmod 600 "$ENV_FILE.tmp"
    mv -f "$ENV_FILE.tmp" "$ENV_FILE"
    log "removed the Burrow keys from $ENV_FILE"
  fi
  if [ "$ENV_CREATED" = 1 ] && [ ! -s "$ENV_FILE" ]; then rm -f "$ENV_FILE"; fi
fi
log "restart the gateway if it is running: hermes gateway restart"
printf '%s\n' "burrow-channel-hermes: uninstalled"
