#!/usr/bin/env bash
# A PERSISTENT local devnet, started detached and left running.
#
# `just dev` starts the same devnet in the foreground (Ctrl-C stops it) for
# iterating in a terminal. This is the detached form, so `just local` at the
# project root can boot a whole local environment - devnet, the demo's DAOs and
# the DeFi venue - in one command and hand the shell back.
#
# Idempotent: when a devnet is already serving, it only republishes the
# connection details. Stop it with `just -f devnet/Justfile clean`.
#
# Invoked via `sh scripts/devnet-up.sh` (no exec bit; see the interface
# contract). Yaci DevKit supports Linux x64 and macOS arm64 (not Windows).
set -eu

API_URL="http://localhost:8080/api/v1/"
ADMIN_URL="http://localhost:10000"
LOG=".yaci-devnet.log"
DEADLINE=150

serving() { curl -fsS --max-time 3 "${API_URL}blocks/latest" >/dev/null 2>&1; }
faucet_ready() { curl -fsS --max-time 3 "${ADMIN_URL}/local-cluster/api/admin/devnet/tip" >/dev/null 2>&1; }

if serving; then
  echo "• a devnet is already serving at ${API_URL}"
  node scripts/set-env.mjs
  exit 0
fi

if ! command -v yaci-devkit >/dev/null 2>&1; then
  echo "✗ yaci-devkit is not installed — install it with:"
  echo "  npm install -g @bloxbean/yaci-devkit"
  exit 1
fi

echo "Starting a persistent Yaci devnet (logs: ${LOG}) ..."
# Start it in its own process group (its PGID is its PID) so `clean` can stop
# all of it at once: killing just the wrapper orphans the `yaci-cli` it spawns,
# which then keeps the node running. `setsid` does this on Linux; job control
# does it elsewhere (macOS), but dash turns job control off when there is no
# terminal, as in CI.
if command -v setsid >/dev/null 2>&1; then
  nohup setsid yaci-devkit up --enable-yaci-store >"$LOG" 2>&1 &
else
  set -m 2>/dev/null
  nohup yaci-devkit up --enable-yaci-store >"$LOG" 2>&1 &
  set +m
fi

echo "Waiting for the node, indexer and faucet (up to ${DEADLINE}s) ..."
waited=0
while [ "$waited" -lt "$DEADLINE" ]; do
  if serving && faucet_ready; then break; fi
  sleep 2
  waited=$((waited + 2))
done

if ! serving; then
  echo "✗ the devnet did not come up in ${DEADLINE}s. Recent log:"
  tail -n 40 "$LOG" 2>/dev/null || true
  echo "  Stop whatever half-started with: just -f devnet/Justfile clean"
  exit 1
fi

node scripts/set-env.mjs
echo "✓ devnet up at ${API_URL} — stop it with: just -f devnet/Justfile clean"
