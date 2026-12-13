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

## The fee model

A treasury pays its operator a **service fee**: a share of the value it actually moved in a
transaction, at a rate the community sets, to a beneficiary the community names, changeable
only through the governed, timelocked path. Nothing about it needs an oracle or an off-chain
feed.

| Where | What |
|---|---|
| `on-chain/lib/treasury/settings.ak` | `TreasurySettings { apply_delay, fee: FeeTerms { beneficiary, rate_bps } }` — the terms live in the settings datum. `validate_datum` refuses an `apply_delay` below `min_apply_delay` (60 000 ms) or a `rate_bps` outside `[0, max_fee_bps]` (50%), at mint and at every apply |
| `on-chain/lib/treasury/fee_cap.ak` | `treasury_fee_cap`, a delegated **stateless** withdraw-0 on the wallet: for **every** asset the beneficiary receives, the amount received must be at most `rate_bps` of that asset's net outflow from the wallet in the same transaction — so **no movement means no fee**. It reads the terms from the settings UTxO as a **reference input** |
| the wallet's datum | `treasury_fee_cap` is one of the wallet's `Spender`s, so it runs on every spend; the terms themselves live in the settings instance, so changing a rate is a governed change, never a redeploy |

- The comparison is exact integer arithmetic (`charge * 10_000 <= rate_bps * moved`), so it
  can round in neither party's favour.
- A charge is a **dedicated output to the beneficiary**, which is what makes every fee
  auditable from the chain alone.
- The wallet's **recipient allow-list must also admit the beneficiary**, or no fee can leave
  at all — and the beneficiary has to be distinct from whoever *pays* the spend, because
  everything paid to the beneficiary counts as received, and a payer's own change would then
  read as an over-rate fee.
- Fees whose size depends on realized yield or on a fiat valuation are computed **off-chain**;
  the on-chain rule bounds their result. **No oracle is consulted on-chain** (capability
  `service-fees`).
- The terms are per instance: each client's settings instance carries its own rate and
  beneficiary, and the wallet's `treasury_fee_cap` spender is parameterised by that
  instance's policy — see the multi-tenant deployment below.

```bash
just -f off-chain/Justfile treasury-assemble   # the governed rate applied to what moved
just -f off-chain/Justfile govern              # a fee-term change behind the timelock
```

- `treasury-assemble` asserts the charge against the governed rate **applied to what moved**,
  on the deployed instance: `a charge that IS the governed rate of what moved (900000 = 500 bps
  x 18000000 moved; bound 900000)` is **accepted**, and `one lovelace above the governed rate of
  what moved (900001 charged against the same 18000000 moved; the rate admits 900000)` is
  **refused** by `withdrawal "service-fee rate cap"` — attributed to that spender, not to
  "something threw".
- `govern` runs the DAO round that changes the terms. The queued value is read back off the
  chain (`current unchanged: true; next == pinned expected: true; next_apply: …`), the
  mandatory timelock is proved by `Apply before next_apply elapses (the timelock gate) —
  refused by: treasury_settings.validate_spend -> validate_apply (validity lower bound <
  next_apply)`, the post-delay `Apply` needs no key — and `Propose raising the service fee to
  the ceiling and paying it to the deployer's key` is `refused by:
  treasury_settings.validate_spend -> is_authorized(propose_auth) (a key cannot change the fee
  terms)`.
- `just -f off-chain/Justfile tenants` deploys two instances whose fee terms differ in every
  field (delay, rate and beneficiary) and prints them side by side.

## Multi-tenant deployment

Treasury-as-a-service means many clients, and two instances must share nothing that matters:
not a settings UTxO, not a governance lifecycle, not a wallet, not a registry, not an
administrator.

```bash
just -f off-chain/Justfile tenants      # two clients, two independent stacks
```

`off-chain/scripts/tenants/deploy.ts` stands two deliberately contrasting clients up with one
`deployTreasury()` call each — the same parameterised sequence `treasury-assemble` and
`serve` drive. Per client it builds the **settings** instance (fee terms + apply delay), the
**wallet** with its bounds published as reference scripts, the **DAO** (library settings +
stake + proposal + our `treasury_vote` fork) and the **upgrade registry**. Each client
deploys from a key of its own, and that key administers its instances (the wallet config's
M-of-N admin, the DAO's `propose_auth`/`apply_auth`, the fee terms' `apply_auth`).

| Parameter | atlas | boreal |
|---|---|---|
| apply delay | 61 000 ms | 120 000 ms |
| fee rate / beneficiary | 100 bps / its own key | 500 bps / its own key |
| ADA epoch cap | 2 ADA | 600 ADA |
| per-asset cap | 100 of one unit | 1 000 000 of another |
| recipient allow-list | its own payer + its own beneficiary | its own payer + a venue payee + its own beneficiary |
| operator M-of-N | 1-of-2 | 2-of-2 |
| registry authorizer | `Script(treasury_apply)` — permissionless | `Key` — the client's own |
| registry timelock | 61 000 ms | 120 000 ms |

Both timelocks are above the on-chain floor (`treasury/registry_settings.min_apply_delay`,
60 000 ms), which the registry checks **at mint**: the timelock is a deployment parameter, so
a governed `Apply` can never shorten it. The registry's authorizer is a parameter too, which
is why one validator can give one client a permissionless lifecycle and another a keyed one.

The run prints the two instances side by side — every script hash, address and policy token,
and every bound's script — and then proves the parameters are enforced **on-chain**, not
merely labelled:

- a 1.5 ADA payment to a payee only boreal's allow-list names is **refused by atlas's
  recipient allow-list** (attributed to that spender) and **accepted** by boreal: the same
  builder, amount, witnesses and validity window;
- a 3 ADA movement is **refused by atlas's ADA epoch cap** (attributed) and **accepted**
  under boreal's 600 ADA cap;
- each refusal is paired with an accepted twin on the same wallet, so a malformed fixture
  cannot pass for a parameter that refused.

Each client's record is written to the gitignored
`off-chain/.tenants/<client>/deployment.json`: its parameters, addresses, UTxOs, spender
hashes and mint transaction. A deployment is one-shot-seeded and is **never adopted** here —
every run stands a *fresh* pair up and says so in its log and in its own check ("deployed
fresh, never adopted … a re-run stands up a second pair"), leaving an earlier pair on-chain
and untouched. Adopting one would prove nothing about two instances deploying independently;
adoption is what `serve` and `demo-boot` do.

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
just -f off-chain/Justfile preprod-guardrails      # prove the LIVE flagship treasury's bounds, deploying nothing
just -f off-chain/Justfile preprod-guardrails --submit  # …and land the allowed rebalance (the refusals never are)
just -f off-chain/Justfile preprod-delegate        # the LIVE flagship's stake credential: register, poll, delegate
just -f off-chain/Justfile preprod-delegate --submit  # …and land the round, closed with the delegation certificate
```

- **`preprod-guardrails` is `treasury-assemble`'s preprod counterpart**: instead of
  deploying a wallet and driving each bound out of bounds on a devnet, it proves a
  deployment that is already live — the one the seam names (blank `INDEXER_URL` is
  preprod's flagship; a devnet URL is that devnet's own deployment, and it says so). It
  reads that wallet's UTxO and the `WalletDatum` off the chain, *rebuilds every bound from
  the parameters `.env` records* until the rebuilt script hashes are the ones the datum
  names (a mismatch stops the run — it never proves a different bound), and then, from one
  snapshot of that state, builds the **allowed rebalance** — the treasury paying an
  allow-listed operator inside its ADA epoch cap, re-creating the wallet at its own address
  with the accumulator charged, and paying the governed beneficiary a service fee inside the
  community's rate — plus **three refusals, each one field from that same transaction** (an
  unapproved recipient, one lovelace more than the ADA epoch cap has left, and one lovelace
  above the governed rate). Each refusal reports the bound that refused it, its script hash
  and the evaluator's own line; `--submit` sends the rebalance, re-reads the wallet and its
  accumulator, and records the fee charge on chain. `--evaluate` also asks the port's own
  evaluator about the rebalance before sending it.
- **The ADA epoch cap can only be refused by a treasury holding more than the cap.** The
  bound is `accumulated + moved ≤ max_spend` over the wallet's *own* net outflow, and that
  can never exceed the wallet's balance — so proving the flagship's 100 ADA cap needs the
  treasury above ~107 ADA (100 + the fee's own output floor + a continuation floor). The
  flow checks this and names the shortfall instead of faking a refusal; top it up with
  `preprod-deposit`. The accepted rebalance moves ~50 ADA (a 1 ADA fee at the governed 200
  bps), so a run leaves the treasury ~51 ADA lighter and the period's accumulator charged:
  a re-run needs the next cap period (preprod's are 5 days) as well as the balance.

- **`preprod-delegate` is `staking`'s preprod counterpart**, and the treasury's stake half is
  what it drives. The wallet sits at a base address, so its ada *can* be delegated — but the
  stake credential is the script `on-chain/lib/treasury/stake.ak`, whose `publish` rule
  decides every certificate that touches it. **Registration is permissionless**: the
  library's `withdraw_zero.accept_registration` accepts a deposit-carrying
  `RegisterCredential` and refuses everything else — the flow builds that certificate, and
  shows the credential refusing both a deregistration (the reward account stays alive) and a
  registration-and-delegation (a registration cannot smuggle a delegation past the vote).
  `deployTreasury` already sent the registration, so on the live flagship this half is
  verified rather than sent. **Delegation is a DAO decision**: the certificate must name the
  pool the poll committed at `results[1]`, the transaction must spend a poll the library's
  `am_i_the_winner` recognises — closed with `EndProposal { winner }` naming the fixed
  `treasury_stake_delegation` effect, whose withdraw-0 must be present — and exactly one
  certificate may touch the credential. The flow adopts the live deployment hash for hash (as
  `preprod-guardrails` does: the wallet, the DAO's three validators, the delegation effect),
  proves a delegation certificate with **no poll behind it** is refused by the credential
  itself, then runs a full round — two stake positions under the DAO's own staked token
  (minted under the always-true fixture policy, so the stake is permissionless), propose,
  accept, vote, end voting, tally — and closes it with the certificate. The acceptance read
  is `GET /accounts/{stake address}` through the port: registered, with `pool_id` set to the
  pool the poll committed; the flow never trusts its own submission.
- **A poll's timeline is the DAO settings instance's, and the flagship's phases are a day,
  three days and a day.** The proposal mint rule forces `timing_config = settings.timings`
  and `start_time` to equal the create transaction's validity upper bound, and `EndProposal`
  needs a lower bound at or after `tally_end` — so under the phases the flagship was deployed
  with, a delegation certificate cannot be built inside one session. `preprod-delegate`
  shortens them through the DAO's **own** settings path (a `Propose` of the three lengths,
  the instance's apply delay, its `Apply`, authorised by the `propose_auth`/`apply_auth` the
  deployment pinned to the funder), runs the round, and **puts the original value back byte
  for byte** — in a `finally`, so a round that fails cannot leave a live deployment
  short-phased. Nothing about the delegation authorisation is bent: the poll is still
  proposed, voted, tallied and closed, and the effect must win. The phases are the DAO's own
  value, changed by the DAO's own rule and restored.
- **Delegation is provable today; rewards are not.** The ledger records the pool with the
  certificate, so the account route answers as soon as the block lands. A reward account
  accrues nothing until the epochs *after* its first delegation, and preprod's are five days
  long: "baseline yield visible" cannot honestly mean a balance here. What is provable is the
  delegation state the rewards will be paid against.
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
