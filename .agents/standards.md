# Standards — the commands

The canonical, runnable commands for this repo. Everything is driven by
[`just`](https://just.systems). Run the aggregated targets from the root; run a
component's targets with `-f`. High-level guidance lives in [`../AGENTS.md`](../AGENTS.md).

## Aggregated (from the root)

| Command | Does |
|---|---|
| `just build` | Build all components (on-chain first, so the blueprint exists) |
| `just test` | Build the blueprint, then run every component's tests in role order |
| `just clean` | Remove build artifacts (and `blueprint/plutus.json`) |

`build`, `test`, `clean` are the **only** aggregated targets. `dev` is per-component and is
never aggregated.

## Per component

```bash
just -f <dir>/Justfile --list   # list a component's targets
just -f <dir>/Justfile dev      # long-running mode (only where it exists)
```

| Component | Build | Test | Dev |
|---|---|---|---|
| `on-chain/` — Aiken | `just build-on-chain` | `just test-on-chain` | — |
| `off-chain/` — MeshJS | `just build-off-chain` | `just test-off-chain` | `just -f off-chain/Justfile dev` |
| `devnet/` — Yaci DevKit | — | `just test-integration` | `just -f devnet/Justfile dev` |
| `formal-methods/` — Lean-Blaster | — | `just verify` | — |

## Devnet & DAO

```bash
just -f devnet/Justfile dev          # start a persistent Yaci devnet; writes INDEXER_URL / YACI_ADMIN_URL into .env
just -f devnet/Justfile clean        # stop it and clear those .env keys
just test-integration                # ephemeral devnet: smoke test, then teardown
just -f off-chain/Justfile dao-play  # deploy Settings + stake validator, create a stake position
just -f off-chain/Justfile treasury-assemble  # publish the bounds as reference scripts, put all of them on ONE wallet, prove each on-chain
```

**Never invoke the `yaci-devkit` CLI while a devnet is running** — not even `yaci-devkit --help` or `--version`: every invocation kills the running `yaci-cli` process, and the devnet with it (then the next `up` fails on a held port 10000 until the strays are cleared). To read its options, read the installed package under `$(npm root -g)/@bloxbean/yaci-devkit`; to restart the devnet, use `just -f devnet/Justfile dev` and wait for port 8080.

## Running the flows as tests

The treasury flows *are* the integration suite: each `runX()` records one check per
assertion, so a single run is both the CLI report and vitest's named tests.

```bash
npx vitest run                                 # everything (needs a devnet; skips without one)
npx vitest run tests/treasury/registry.test.ts  # one flow
npx vitest run -t "above the ADA epoch cap"     # one check (still pays the flow's wall time)
just -f off-chain/Justfile test-flow registry   # the middle one, as a recipe
```

The suite is **sequential on purpose** (`fileParallelism: false`, single worker, no
shuffle): every flow spends from the same faucet account, so concurrent files fail with
fake UTxO-contention errors. With no devnet reachable the treasury files **skip** rather
than fail, so `just test` stays honest offline.

Selection is per **flow**. A flow's steps are stateful and ordered — check 20 needs the
deploy and steps 1..19 — so naming a single check cannot skip the work before it.

A rejection check asserts *which* script refused (`scripts/lib/refusal.ts`), not merely
that something threw: a fee, sizing, datum-encoding or validity-range error would
otherwise pass as if a bound had fired.

## Formal verification (Lean-Blaster)

```bash
cd formal-methods
just z3      # install the pinned Z3 4.15.2 (macOS arm64) into ~/.local        [once]
just deps    # fetch Blaster / PlutusCore / CardanoLedgerApi via lake           [once]
just verify  # aiken build -u -> encode UPLC to Scripts/*.flat -> lake build
```

Cross-check a proof against Aiken's own interpreter on the same compiled handler
and the same `Data` — `(con unit ())` means the context is accepted:

```bash
cd ../on-chain && aiken uplc eval artifacts/<module>.<validator>.<purpose>.uplc <params...> <ctx>
```

The **first** run in a fresh clone takes minutes rather than seconds: `.lake/`
(Lean deps *and* the build cache), `Scripts/*.flat` and `on-chain/artifacts/` are
all gitignored, so the clone compiles the Lean toolchain dependencies and
re-discharges every SMT goal from scratch. `blasterProven` carries no proof term,
so this is deliberate: nothing checked in is ever trusted as "already proven".

## Aiken UPLC (feeds the formal pipeline)

```bash
cd on-chain && aiken build -u                                  # dump textual UPLC to artifacts/
aiken uplc encode --hex artifacts/<module>.<val>.<handler>.uplc # flat hex (what #import_uplc reads)
```

## Environment

- `CARDANO_NETWORK` in `.env` selects the network (`preview` | `preprod` | `mainnet`);
  the project ships targeting **preview**. `.env` is **gitignored** — create it once from
  the committed template: `cp .env.example .env`.
- Public networks also need `DEMETER_API_KEY` (Demeter's Blockfrost-compatible API).
- A local devnet's `dev` writes `INDEXER_URL` / `YACI_ADMIN_URL`; consumers read them and fall
  back to the public provider when blank. **Never hand-write these keys** (see Golden rule 3).
