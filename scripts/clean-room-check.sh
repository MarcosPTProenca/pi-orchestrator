#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
OLD_HOME="$HOME"
CLEAN_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/pi-factory-clean-room.XXXXXX")"
CLEAN_HOME="$CLEAN_ROOT/home"
GH_BIN="$CLEAN_ROOT/bin"
mkdir -p "$CLEAN_HOME" "$GH_BIN"
trap 'rm -rf "$CLEAN_ROOT"' EXIT

if [[ -x "$OLD_HOME/.local/bin/gh.real" ]]; then
  ln -s "$OLD_HOME/.local/bin/gh.real" "$GH_BIN/gh"
  export PATH="$GH_BIN:$PATH"
fi

export HOME="$CLEAN_HOME"
export XDG_CONFIG_HOME="$CLEAN_HOME/.config"
export XDG_DATA_HOME="$CLEAN_HOME/.local/share"
export XDG_CACHE_HOME="$CLEAN_HOME/.cache"
export npm_config_cache="$CLEAN_ROOT/npm-cache"
export npm_config_userconfig=/dev/null

run_step() {
  echo "+ $*"
  (cd "$ROOT" && "$@")
  if [[ -e "$HOME/.pi/agent" ]]; then
    echo "clean-room check failed: command created $HOME/.pi/agent" >&2
    exit 1
  fi
}

run_step npm run bootstrap
run_step npm run doctor:complete
run_step npm test

echo "clean-room check passed with isolated HOME: $HOME"
