#!/usr/bin/env bash
# Fetch and build the venue's contracts for the local devnet.
#
# The treasury supplies liquidity to a *real* DeFi venue, so the venue's own
# validators have to be on the chain we test against. Nothing about SundaeSwap
# exists on a Yaci devnet, so we deploy their published source ourselves —
# exactly what `docs/reports/cardano-defi.md` concludes is the only path to a
# local DEX leg (`settings`, `pool`, `order` are Aiken, so they build with our
# toolchain; a Haskell venue could not be rebuilt here at all).
#
# The revision is pinned: the script hashes our flow deploys are a function of
# this source, so an unpinned clone would silently change what we tested.
# Their own `validators/tests/` module uses clause guards, which Aiken removed,
# so it is set aside for the build and restored afterwards — we deploy their
# validators, never their test fixtures.
set -euo pipefail

REV=be33466b7dbe0f8e6c0e0f46ff23737897f45835
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="$(cd "$HERE/../.." && pwd)/.venue/sundae"

if [ -f "$DIR/plutus.json" ] && [ "$(cat "$DIR/.rev" 2>/dev/null || true)" = "$REV" ]; then
  echo "venue: already built at ${REV:0:8}"
  exit 0
fi

echo "venue: fetching sundae-contracts at ${REV:0:8}"
rm -rf "$DIR"
mkdir -p "$DIR"
git -C "$DIR" init --quiet
git -C "$DIR" remote add origin https://github.com/SundaeSwap-finance/sundae-contracts.git
git -C "$DIR" fetch --quiet --depth 1 origin "$REV"
git -C "$DIR" checkout --quiet FETCH_HEAD

mv "$DIR/validators/tests" "$DIR/validators/_tests_set_aside"
( cd "$DIR" && aiken build >/dev/null )
mv "$DIR/validators/_tests_set_aside" "$DIR/validators/tests"
printf '%s\n' "$REV" > "$DIR/.rev"

echo "venue: built, script hashes:"
jq -r '.validators[] | "  \(.title)\t\(.hash)"' "$DIR/plutus.json"
