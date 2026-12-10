# DevEx-Hackathon

A Cardano protocol project, scaffolded with [cardano-init](https://github.com/input-output-hk/cardano-init).

| Role | Tool | Directory |
|------|------|-----------|
| On-chain | Aiken | `on-chain/` |
| Off-chain | MeshJS (TypeScript) | `off-chain/` |
| Devnet | Yaci DevKit | `devnet/` |
| Formal methods | Lean-Blaster (Lean 4 + Z3) | `formal-methods/` |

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
once, then edit it. This project ships targeting **preview**:

```bash
cp .env.example .env
```

To target another network, edit that one line to `preview`, `preprod`, or `mainnet` and
re-run your component's `just` task. Public networks also require a
[Demeter](https://demeter.run) API key (`DEMETER_API_KEY`), set alongside it in
`off-chain/.env.local` (see `off-chain/.env.example`). A component that provisions a local
endpoint writes its connection keys into `.env` for you — never hand-wire them.

## Where to look

- **`AGENTS.md`** — guidance for AI coding agents (`CLAUDE.md` imports it).
- **`.agents/standards.md`** — the canonical commands for every component.
- **`openspec/`** — the spec-driven workflow: capabilities in `openspec/specs/`, in-flight
  changes in `openspec/changes/`.
