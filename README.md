# DevEx-Hackathon

**A treasury a community owns, and operators who can act inside bounds they cannot break.**

Idle funds in a DAO treasury keep earning native staking rewards, while the people who hold
the governance token decide the *policy*: which venues are allowed, how much may move per
epoch, what a service fee may cost. They do not vote on every trade. The treasury is a
script whose spending rules are enforced on-chain, so an elected operator can rebalance
inside those bounds without asking - and a phished key can do no more than the bounds
allow. Governance itself is a poll (propose, vote, tally, close), and a settings change
takes effect through a timelock rather than immediately.

Participant: **Nick Pappas** · [whitepaper (PDF)](whitepaper.pdf)

A Cardano protocol project, scaffolded with [cardano-init](https://github.com/input-output-hk/cardano-init).

| Role | Tool | Directory |
|------|------|-----------|
| On-chain | Aiken | `on-chain/` |
| Off-chain | MeshJS (TypeScript) | `off-chain/` |
| Devnet | Yaci DevKit | `devnet/` |
| Formal methods | Lean-Blaster (Lean 4 + Z3) | `formal-methods/` |

## The code

Two things carry the weight of correctness here.

**Aiken tests - 182 checks, and they are scenarios, not unit tests.** Each validator is
exercised the way the ledger exercises it: a whole transaction built and run against the
compiled handler, accepted where it should be, and rejected by the *same* fixture with
exactly one field changed where it should not be. Alongside those are the attempts to
cheat - a transaction that pays an unapproved recipient, spends past an epoch cap, names a
venue that is not on the allow-list, or slips a timelock - each asserted to fail, and each
paired with a twin asserted to pass, so a rejection can never be vacuous.

```bash
just test-on-chain        # 182 checks
```

**Lean - the compiled bytecode, proved.** Aiken compiles to UPLC; Lean-Blaster loads that
bytecode into Lean 4, runs it through the CEK machine on a concrete `ScriptContext`, and
Z3 discharges the goal - the handler accepts what it should and rejects what it should.
Every one of the fourteen validators has a module - 13 modules cover them, `Venue` serving
two - and the suite reports 194 proved and 0 falsified. The theorems are paired the same way
the Aiken tests are: an acceptance on an in-bounds context, and a rejection on the same
fixture with one field moved - `ada_fee_within_rate_accepts` next to
`ada_fee_over_rate_rejected`, `before_cutoff_accepts` next to `at_the_boundary_rejects`.

```bash
just verify               # the Lean proofs, via Lean-Blaster and Z3
```

## Architecture

```
DevEx-Hackathon/
├── Justfile                    # Task orchestration (build / test / clean)
├── on-chain/                   # Aiken — validators; produces the CIP-57 blueprint
├── off-chain/                  # MeshJS — transaction building & submission
├── devnet/                     # Yaci DevKit — local throwaway chain
├── formal-methods/             # Lean-Blaster — proofs of the compiled validators
├── blueprint/                  # plutus.json (the on-chain → off-chain contract)
├── openspec/                   # Specs and change proposals
└── .env.example                # Template for the shared connection variables (.env is gitignored)
```

The components compose through a small **interface contract** — the `blueprint/` file and
the `.env` keys — never through direct imports across directories.

## Quick start

```bash
just build    # Build all components (on-chain first, so the blueprint exists)
just test     # Build the blueprint, then run every component's tests
just clean    # Remove build artifacts
```

### Run it locally, end to end

One command from a fresh clone to something you can click through:

```bash
just local                            # devnet (left running) + the demo's DAOs + the DeFi venue
just -f off-chain/Justfile serve      # the DAO-creation service, on port 8787
just -f ui/Justfile dev               # the app, http://localhost:5173
```

`just local` builds everything, starts a **persistent** devnet, deploys the demo's
preconfigured DAOs and a real AMM venue against a treasury, and hands the shell back.
It is deliberately not part of `build`/`test`/`clean` — those must never need a devnet, and
`just test` brings its own throwaway one. Stop the devnet with
`just -f devnet/Justfile clean`.

## Components

- **On-chain (`on-chain/`)** — the Aiken validators. `just build-on-chain` compiles them and
  writes `blueprint/plutus.json`; `just test-on-chain` runs the Aiken checks.
- **Off-chain (`off-chain/`)** — MeshJS transaction building & submission. It reads the
  blueprint and `.env`; `just build-off-chain` / `just test-off-chain`.
- **Devnet (`devnet/`)** — a local Yaci DevKit chain. `just test-integration` runs an
  ephemeral devnet end-to-end; `just -f devnet/Justfile dev` starts a persistent one and
  publishes its connection details to `.env`.
- **Formal methods (`formal-methods/`)** — Lean-Blaster (Lean 4 + Z3) proofs of the compiled
  validators. `just verify` runs the proofs.

Long-running modes (`dev`) live per component and are not aggregated. List a component's
targets with `just -f <dir>/Justfile --list`.

## Network

The active network is set by a single variable — `CARDANO_NETWORK` — which every component
reads at runtime. It lives in `.env`, a **gitignored** file: copy the committed template
once, then edit it. This project ships targeting **preprod** (what the demo runs on):

```bash
cp .env.example .env
```

To target another network, edit that one line to `preview`, `preprod`, or `mainnet` and
re-run your component's `just` task. Public networks also require a
[Demeter](https://demeter.run) API key — `DEMETER_BLOCKFROST_KEY` in the same `.env`
(`DEMETER_API_KEY` is the older name for that value; see `.env.example` and
`off-chain/.env.example`). A component that provisions a local
endpoint writes its connection keys into `.env` for you — never hand-wire them.

## The demo

The project ships a demo of the whole stack: a small set of DAOs deployed ahead of judging,
and this UI reading them straight from the chain with no backend of ours.

```bash
just demo-boot                      # deploy the demo's DAOs to the local devnet
INDEXER_URL= just demo-boot         # the same, against preprod
just demo-check                     # prove they are discoverable in one query
just -f ui/Justfile build-preprod    # the bundle to deploy, preprod values baked in
```

[`DEMO_PREPROD.md`](DEMO_PREPROD.md) is the plan: what every number on screen is read from,
what has to be deployed first, what it costs, and what it deliberately leaves out.

Two things to know before building for judging:

- **The Blockfrost key is public by construction.** A static bundle cannot keep a secret, so
  the demo gets its own port, rate-limited, to be rotated once judging ends. The plan argues
  why the alternative — a proxy — was rejected.
- **Creating a DAO needs the local service** (`just -f off-chain/Justfile serve`). The
  deployed demo does not run one and says so, rather than showing a button that cannot work.

### On preprod

The same scripts run against a public network; `.env` decides which (blank `INDEXER_URL`
means "the provider in `.env`", i.e. preprod). [`docs/preprod.md`](docs/preprod.md) is the
runbook — the wallet, what each command costs, and what to do when one fails.

```bash
just -f off-chain/Justfile preprod-tx --submit       # a real transaction from the funded wallet
just -f off-chain/Justfile preprod-deposit --submit  # fund an existing DAO's treasury, the way its validator requires
just -f off-chain/Justfile preprod-setup --venue minswap-v2 --check  # re-derive the venue's script from the chain
```

## Where to look

- **`AGENTS.md`** — guidance for AI coding agents (`CLAUDE.md` imports it).
- **`.agents/standards.md`** — the canonical commands for every component.
- **`openspec/`** — the spec-driven workflow: capabilities in `openspec/specs/`, in-flight
  changes in `openspec/changes/`.
