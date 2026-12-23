#!/usr/bin/env sh
# Production entrypoint: the Node T3 sidecar and the Bun server in one container.
# The sidecar is optional: without T3_BRIDGE_TOKEN the server runs with the
# Terminal 3 lane disabled and nothing else changes.
set -eu

if [ -n "${T3_BRIDGE_TOKEN:-}" ]; then
  node packages/t3/src/sidecar.ts &
  SIDECAR=$!
  trap 'kill $SIDECAR 2>/dev/null || true' EXIT INT TERM
else
  echo "[start] T3_BRIDGE_TOKEN unset: Terminal 3 lane disabled"
fi

exec bun run --cwd packages/server start
