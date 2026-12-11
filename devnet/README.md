# Devnet — Yaci DevKit

[Yaci DevKit](https://devkit.yaci.xyz) runs a private Cardano **devnet** on your
machine: a local node plus the **Yaci Store** indexer, which exposes a
**Blockfrost-compatible API** (`http://localhost:8080/api/v1/`). You deploy and
exercise your contracts against it end-to-end — no public testnet, no real
funds. A built-in faucet tops up test wallets on demand.

It is a development/testing tool, never deployed, which is why it fills the
**devnet** role rather than infrastructure.

## Tasks

| Command | What it does |
|---|---|
| `just test` | **Self-contained.** Spins up a throwaway devnet, runs the components' integration suites against it, then tears it down — one command, no `just dev` first. If `yaci-devkit` isn't installed, it skips and passes (so CI without it stays green). |
| `just dev` | Start a **persistent** devnet (for iterating on the off-chain treasury flows) and write its connection details into `../.env`. Long-running — Ctrl-C to stop. |
| `just clean` | Stop the devnet and clear the connection details from `../.env`. |
| `just build` | No-op (a devnet has nothing to build). |

**Launch `just dev` detached** — `setsid -f just -f devnet/Justfile dev > /dev/null 2>&1 < /dev/null`
— whenever it is not running in a terminal you are watching. Run under a
command deadline it is killed when that deadline expires, and the devnet dies
with it: `../.env` still names `http://localhost:8080/api/v1/` while nothing
listens on 8080, so every later run fails against a URL that looks configured.
(That is also why a failure from the MeshJS provider can surface as
`XMLHttpRequest is not defined` — an unreachable endpoint's real error is
swallowed by the provider's browser-only error path.) To recover: run `just clean`
to blank the stale key, then launch again.

A devnet started with `nohup`/`&` also **ends with the session that started it**,
leaving exactly that stale `.env`. `just clean` handles both cases and is a
no-op when nothing is running, so the recovery is the same either way.

`just test` drives the devnet lifecycle in `scripts/devnet-test.sh` (start →
wait until the chain is advancing and the faucet can fund an address → run each
component's vitest integration suite → always tear down). `just dev` is only for
interactive work where you want a devnet to stay up.

## How off-chain connects to it

`just dev` writes the standard connection keys into the shared `../.env`:

```
INDEXER_URL=http://localhost:8080/api/v1/
INDEXER_PORT=8080
YACI_ADMIN_URL=http://localhost:10000
```

Off-chain components read `INDEXER_URL` and, when it is set, talk to this local
devnet (MeshJS uses its `YaciProvider`); when it is absent they fall back to a
public provider (Demeter's Blockfrost-compatible API). Nothing about the off-chain code is
Yaci-specific — it just reacts to the presence of `INDEXER_URL`. This is the
interface contract's connection seam, owned by whichever component provisions a
local endpoint.

## Installing Yaci DevKit

`just dev` uses the npm-distributed CLI:

```bash
npm install -g @bloxbean/yaci-devkit
```

Prefer the Docker distribution? Download it and replace the last line of the
`dev` recipe with the devkit directory's `./bin/devkit.sh start`. See the
[DevKit docs](https://devkit.yaci.xyz/introduction) for both paths.

## Funding test wallets

Inside the running devnet shell you can top up any address:

```
devnet:default> topup addr_test1... 1000
```

or fund programmatically from off-chain via the admin API at `YACI_ADMIN_URL`
(MeshJS: `await provider.addressTopup(address, lovelace)`).

## The integration suites

The devnet smoke test is now the components' own vitest suites: `just test`
points `INDEXER_URL` at the ephemeral devnet and runs `off-chain`'s flows
against it, so a real deploy/spend round-trip is what proves the seam. Add a
flow under `off-chain/tests/` and it is picked up automatically; components
without a devnet running self-skip, keeping CI green.
