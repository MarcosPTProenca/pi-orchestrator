#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
CLEAN_HOME="$(mktemp -d "${TMPDIR:-/tmp}/pi-factory-clean-home.XXXXXX")"
trap 'rm -rf "$CLEAN_HOME"' EXIT

export HOME="$CLEAN_HOME"
export XDG_CONFIG_HOME="$CLEAN_HOME/.config"
export XDG_DATA_HOME="$CLEAN_HOME/.local/share"
export XDG_CACHE_HOME="$CLEAN_HOME/.cache"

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
