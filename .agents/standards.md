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
| `just local` | **A whole local environment in one command**: build, a persistent devnet, the demo's DAOs, the DeFi venue |

`build`, `test`, `clean`, the demo targets (`demo-boot`, `demo-check`, `demo`) and `local`
are the aggregated ones. `dev` is per-component and is never aggregated. `local` is the one
that *needs* a chain and *leaves* one running; `build`/`test`/`clean` never touch a devnet
(`just test` starts its own throwaway one).

## Per component

```bash
just -f <dir>/Justfile --list   # list a component's targets
just -f <dir>/Justfile dev      # long-running mode (only where it exists)
```

| Component | Build | Test | Dev |
|---|---|---|---|
| `on-chain/` — Aiken | `just build-on-chain` | `just test-on-chain` | — |
| `off-chain/` — MeshJS | `just build-off-chain` | `just test-off-chain` | `just -f off-chain/Justfile dev` |
| `ui/` — Vite + React | `just -f ui/Justfile build` (`build-preprod` for the deployed demo) | `just -f ui/Justfile test` (typecheck + vitest) | `just -f ui/Justfile dev` |
| `devnet/` — Yaci DevKit | — | `just test-integration` | `just -f devnet/Justfile dev` |
| `formal-methods/` — Lean-Blaster | — | `just verify` | — |

## Devnet & DAO

```bash
just local                           # the whole local environment: devnet (persistent) + demo DAOs + venue
just -f devnet/Justfile up           # start a persistent devnet in the BACKGROUND and leave it running (what `local` calls)
just -f devnet/Justfile dev          # the same devnet in the foreground (Ctrl-C stops it)
just -f devnet/Justfile clean        # stop it and clear those .env keys
just test-integration                # ephemeral devnet: smoke test, then teardown
just -f off-chain/Justfile dao-play  # deploy Settings + stake validator, create a stake position
just -f off-chain/Justfile treasury-assemble  # publish the bounds as reference scripts, put all of them on ONE wallet, prove each on-chain
just -f off-chain/Justfile venue-fetch # fetch + build the venue's own contracts (SundaeSwap V3) at a pinned revision, into off-chain/.venue/
#   ... and build them ONLY through this target. Their own test module is
#   clause-guard-era code that does not compile under our Aiken, so a raw
#   `aiken build` inside off-chain/.venue/sundae reports "1 error, 13 warnings"
#   (a PoolRedeemer/ManageRedeemer inference failure) on a tree that is fine -
#   fetch-venue.sh is what sets that module aside.
just -f off-chain/Justfile venue # the venue flow: deploy a real AMM and a treasury that may only fund it, boot the venue's settings, record it
just -f off-chain/Justfile venue-boot # fetch + deploy + fund in one go, against the treasury that is already deployed
just -f off-chain/Justfile venue-order # the treasury's own order flow: build, sign and submit a real liquidity order to that AMM
just -f off-chain/Justfile e2e         # the whole app in one run (DAO -> proposal -> treasury -> venue order, stopping before the scoop) + .e2e/report.md of every tx
just -f off-chain/Justfile serve     # the DAO-creation HTTP interface on http://localhost:8787 (long-running; needs a devnet)
```

### The DAO-creation service (`serve`)

`just -f off-chain/Justfile serve` starts a small HTTP service on **port 8787**
(the devnet owns 8080/1337/10000/3001) that deploys a treasury for real — the same
`deployTreasury()` (`off-chain/scripts/lib/deploy.ts`) that `treasury-assemble` drives,
with the configuration from the request body instead of hardcoded demo values.

```bash
curl -s http://localhost:8787/api/daos | jq          # what it has deployed
curl -s -X POST http://localhost:8787/api/daos -H 'content-type: application/json' -d '{
  "threshold": 2,
  "operators": ["<56-hex key hash>", "<56-hex key hash>"],
  "recipients": ["<56-hex credential hash>", "addr_test1..."],
  "adaCap": 50000000,
  "assets": [{ "unit": "<policy id><asset name hex>", "cap": 1000 }],
  "feeBps": 200,
  "feeBeneficiary": "<56-hex key hash>",
  "applyDelaySecs": 60
}' | jq
```

- `POST /api/daos` → **201** `{ id, createdAt, txId, network, params, addresses, funder }`
  with the real addresses and transaction id of the deployment it just landed; **400**
  for a malformed body (types, hex, `1 <= threshold <= operators.length`); **502** when
  the chain refused it (`refusedBy` names the refusing script) or the devnet is
  unreachable (the error names the endpoint it tried).
- The body is validated **structurally only**: the settings validator's own datum check
  (sub-floor apply delay, out-of-band fee rate) and the bounds' parameter checks (a
  negative cap) are left to the chain, and a refusal is reported as a 502 — a refused
  deployment is the contract doing its job.
- A deployment is not instant (~ten transactions) and **not idempotent**: it is funded
  from the devnet's own funded mnemonic (topped up from the faucet when short), and
  concurrent POSTs are serialized. Created DAOs are stored in `off-chain/.daos.json`
  (gitignored). CORS allows `http://localhost:5173`, the UI's dev server.

**Never invoke the `yaci-devkit` CLI while a devnet is running** — not even `yaci-devkit --help` or `--version`: every invocation kills the running `yaci-cli` process, and the devnet with it (then the next `up` fails on a held port 10000 until the strays are cleared). To read its options, read the installed package under `$(npm root -g)/@bloxbean/yaci-devkit`; to restart the devnet, use `just -f devnet/Justfile dev` and wait for port 8080.

## The demo: boot it, prove it, build it

The demo a judge opens is this UI plus a small set of DAOs deployed ahead of the event.
[`../DEMO_PREPROD.md`](../DEMO_PREPROD.md) is the plan; these are the commands.

```bash
just demo-boot                      # local devnet: deploy the DAOs, leave the demo's state,
                                    # write ui/src/preprod/daos.json and the record in .env
INDEXER_URL= just demo-boot         # the preprod path — the same command, the other chain
just demo-check                     # prove it: ONE query at the index address, one entry per
                                    # DAO, six fields each with a non-empty config hash
just -f ui/Justfile build-preprod    # the deployed bundle: preprod values baked in from .env
```

A run is **resumable**. The boot reads the chain before it writes anything and adopts
whatever part of the configuration is already there — a deployment is a pure function of
the blueprint, so a rerun derives the same addresses and recognises them — and it writes
the record as each piece lands rather than at the end, so an interrupted run leaves a
usable one. A second `demo-boot`, or one following an interrupted run, therefore deploys
only what is missing and re-parks no reference scripts; its summary is the proof:
`steps landed: (none)`, `steps adopted: …`, `steps skipped: (none)`. Only the demo's own
steps re-land, and only when the chain no longer shows them (an epoch boundary, say).
A provider request that never answers hangs the run - the HTTP client has no timeout - so
interrupt it and run the same command again; that is what the resume is for.

`demo-boot` reads the funder's balance first and refuses below its own floor rather than
half-deploying a DAO: a preprod run parks `(bounds + 1) × 50 ADA` of reference scripts per
DAO, permanently, plus a reserve. `build-preprod` maps the repository's
`DEMETER_BLOCKFROST_URL`/`_KEY` onto the `VITE_` names Vite needs, and refuses a bundle
pointed at a chain on this machine.

### The directory entry — the one seam between on-chain and any client

The `treasury_index` validator takes **no parameters**: one script, one address, for every
DAO in existence. A DAO writes a single entry UTxO there, so **one query to one address
lists every DAO** — no indexer config, no backend, no wildcard, no server of ours.

| # | Field | Meaning |
|---|---|---|
| 0 | `id` | the label, `<seed tx id>#<index>` (the deployment's; a client uses it as its id) |
| 1 | `treasury` | the wallet script hash — also the treasury NFT's policy |
| 2 | `proposal_policy` | under which each proposal mints its NFT |
| 3 | `vote` | the vote validator's hash |
| 4 | `settings` | the **fee-terms** (`treasury_settings`) instance |
| 5 | `config` | the **wallet-config** instance — where the operators are |

The address is a function of the compiled validator, so it **changes whenever the validator
changes**: derive it from `blueprint/plutus.json` (what `useValidator(title, [])` resolves,
and what `ui/scripts/bundle-blueprint.mjs` and `off-chain/scripts/lib/entry.ts` both do).
Never write it down. A client that reads an entry it cannot decode must skip and say so, not
crash — the address outlives the schema.

## Preprod

The same code, the other chain: `.env` decides (`INDEXER_URL` blank means "the provider in
`.env`"). [`../docs/preprod.md`](../docs/preprod.md) is the runbook. Nothing here spends
without `--submit`.

```bash
just -f off-chain/Justfile preprod-tx             # build a real transaction over the wallet's own UTxOs
just -f off-chain/Justfile preprod-tx --submit     # …and send it
just -f off-chain/Justfile preprod-tx --to addr_test1... --amount 2000000 --submit  # pay an explicit address
just -f off-chain/Justfile preprod-deposit --submit # put funds into an existing DAO's treasury, datum and all
just -f off-chain/Justfile preprod-setup           # deploy (or report) the demo's DAO on preprod
just -f off-chain/Justfile preprod-setup --force   # …deploying even when one is recorded
just -f off-chain/Justfile preprod-setup --venue minswap-v2 --check   # re-derive the venue's script from its own UTxO
just -f off-chain/Justfile preprod-setup --venue minswap-v2 --pool-asset <unit> --dry  # the rules a deployment would carry
```

- **`--to` is the only way funds leave the wallet.** Without it a `preprod-tx` pays the
  funder's own address back and moves nothing but the fee. The address is decoded and its
  network checked before anything is built, so a typo is refused rather than paid.
- **A treasury is a script address.** A plain payment to one is *unspendable* — its wallet
  validator reads a `WalletDatum` off the UTxO it spends. `preprod-deposit` is how a
  treasury is funded: it spends the wallet's own UTxO and re-creates it at the same address
  with the same datum and more value (the library's `Deposit` redeemer).
- **A venue has to be in the treasury's rules before it can be used.** `--venue` puts the
  venue's order script in the recipient allow-list and `--pool-asset <unit>` puts the pool's
  tokens in the asset allow-list; `--dry` prints exactly what a deployment would carry, and
  `--check` re-derives the venue's order hash from its own published reference UTxO. The
  profiles are in `off-chain/scripts/venue/venues.ts`.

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
  the project ships targeting **preprod** (what the demo runs on). `.env` is **gitignored**
  — create it once from the committed template: `cp .env.example .env`.
- Public networks also need a Demeter key — `DEMETER_BLOCKFROST_KEY` (the Blockfrost port;
  `DEMETER_API_KEY` is the older name for the same value).
- A local devnet's `dev` writes `INDEXER_URL` / `YACI_ADMIN_URL`; consumers read them and fall
  back to the public provider when blank. **Never hand-write these keys** (see Golden rule 3).
