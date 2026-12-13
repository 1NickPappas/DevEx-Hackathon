---
name: setup
description: Set this repo up locally or against preprod, and run its tests on either. Use when someone asks how to start the project, how to bring up the local devnet or the demo, how to point it at preprod, which test command to run for what, or when a setup or test step fails or hangs.
allowed-tools: Bash(just:*), Bash(npm:*), Bash(aiken:*), Bash(lsof:*), Bash(docker:*), Bash(npx:*)
license: MIT
compatibility: Needs just, aiken, node and docker (a local devnet runs in containers). Preprod needs a Demeter key and a funded testnet wallet.
metadata:
  author: DevEx-Hackathon
  version: "1.0"
---

You bring this repo up - locally or against preprod - and run its tests on either. The
canonical commands live in [`../standards.md`](../standards.md); the `.env` rules are in
[`../../AGENTS.md`](../../AGENTS.md). What follows is the order to do things in, and the
traps that actually bite.

## First: which chain am I on?

`INDEXER_URL` in `.env` decides it, and nothing else does:

- **blank** -> preprod, over the Demeter Blockfrost port in the same file.
- **a URL** -> that local devnet (Yaci writes its own URL there).

`just -f devnet/Justfile dev` writes it; `just -f devnet/Justfile clean` blanks it again.
So which chain you are on is one command, never a guess:

```bash
grep '^INDEXER_URL=' .env
```

## Local, from a fresh clone

```bash
cp .env.example .env                  # blank INDEXER_URL is fine - the devnet fills it
just build                            # on-chain first, so blueprint/plutus.json exists
just local                            # build, a PERSISTENT devnet, the demo's DAOs and a venue
just -f off-chain/Justfile serve      # the DAO-creation service, :8787 (optional)
just -f ui/Justfile dev               # the app, :5173
```

`just local` is the one that needs a chain and leaves one running. `build`, `test` and
`clean` never touch a devnet. Stop it with `just -f devnet/Justfile clean`.

Traps:

- **Port 8080 must be free** before a devnet starts (Yaci Store listens there). A stray
  `yaci-devkit` from an earlier run holds it and the devnet then reports "Yaci Store Port
  8080 is not available" - find it with `lsof -nP -iTCP:8080 -sTCP:LISTEN` and kill it.
- **Docker must be running.**
- A component's `dev` is never aggregated: run it as `just -f <dir>/Justfile dev`.

## Preprod

```bash
# .env: fill the DEMETER_* block (Blockfrost alone is enough for the flows) and MNEMONIC
just -f off-chain/Justfile preprod-tx --submit    # a real transaction from that wallet
INDEXER_URL= just demo-boot                       # the demo's DAOs, on preprod
```

[`../../docs/preprod.md`](../../docs/preprod.md) is the runbook: what each command costs
and what to do when one fails. Two things to internalise before spending anything:

- **A step takes tens of minutes**, not seconds - every transaction waits for its own
  block, and the index lags behind it. A poll is three 60-second phases. Nothing times out
  by design: a panel that looks idle is waiting, not broken.
- **A deployment is the expensive one** (~450 test ADA parked in reference scripts, most of
  it recoverable); a deposit is a few ADA of fees. `--submit` is what spends - without it,
  these commands only build and print.

## Tests

| command | what it covers |
|---|---|
| `just test` | the aggregate: build, the Aiken checks, the off-chain tests, a **throwaway** devnet integration run, then `verify` |
| `just -f on-chain/Justfile test` | the Aiken checks alone (182 of them) |
| `just -f off-chain/Justfile test` | the off-chain unit tests |
| `just -f ui/Justfile test` | the UI's vitest suites |
| `just -f formal-methods/Justfile verify` | the Lean proofs of the compiled bytecode |
| `just -f devnet/Justfile test` | the devnet integration test on its own |

Traps:

- **`just test` starts its own throwaway devnet**, so no second devnet may be running and
  port 8080 must be free (see above).
- **The devnet's treasury is stateful.** The UI's `spend.devnet.test.ts` asserts against a
  treasury the demo deployed, so on a devnet whose state has moved on three of its tests
  fail with ledger refusals. That is the chain, not the code: reset the devnet and
  `just demo-boot`, or knowingly ignore those three.
- **Preprod is not a test target for the heavy flows.** The proof flows run on the local
  devnet; preprod runs the walkthrough's steps and the runbook's commands, deliberately.
- **A `git push` that hangs after an HTTP 401** is the credential helper, not the network:
  `ls-remote` still works, because a public read needs no auth. Push with the token in the
  URL, or fix the helper.

## When something fails

1. Which chain? (`grep '^INDEXER_URL=' .env`)
2. Is a devnet already running, and is port 8080 free?
3. Is `.env` missing keys a step was supposed to *write* (`TREASURY_*`, `DEMO_*`)? A fresh
   clone has none - they appear after a deployment.
4. Re-run the *narrowest* command: a component's `test`, not `just test`.
