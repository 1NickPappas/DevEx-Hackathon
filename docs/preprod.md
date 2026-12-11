# Running on preprod through Demeter

How this repository runs against the Cardano **preprod** testnet via
[Demeter](https://demeter.run), while staying on the local Yaci DevKit devnet
for the flows and the tests. Everything here was probed against the real ports
before it was written; the last section says exactly what has and has not run.

## One switch, two modes

`INDEXER_URL` in the shared `../.env` decides which chain the off-chain code
talks to. The devnet lifecycle owns that key, and it is the only switch:

| `INDEXER_URL` | mode | what answers |
|---|---|---|
| a URL (`http://localhost:8080/api/v1/`) | **local devnet** | Yaci DevKit |
| empty | **preprod** | Demeter's Blockfrost port for `CARDANO_NETWORK` |
| unset | local devnet | the default, so a fresh checkout stays local |

```bash
just -f devnet/Justfile dev     # local:  writes the URL, port and admin URL
just -f devnet/Justfile clean   # preprod: blanks INDEXER_URL and drops the admin key
```

`dev` and `clean` are one command each because they are the same act seen twice:
provision a local endpoint, or clear it. Both were run this session and the seam
reported `ON_DEVNET: true` / `false` accordingly.

**The default is the local devnet.** The repo's headline path - the UI's
Create-a-DAO form, the five flows, the vitest suite - is the local one, and a
fresh clone must keep working without a funded wallet or a public endpoint.

## The seam: one base URL, no new provider

`off-chain/scripts/lib/devnet.ts` is the seam. It resolves the mode, exposes
`STORE_URL`, and the rest of the code is unchanged: the same `YaciProvider`, the
same offline (Scalus) evaluator, the same sign/submit/wait helpers, the same
call sites.

Three facts make that possible, each verified by running the repo's own
`makeProvider()` against the real preprod port:

| call | result |
|---|---|
| `fetchAddressUTxOs` | 39 utxos, on a real preprod address |
| `fetchUTxOs(txHash)` | 2 utxos |
| `chainNowMs` | the chain tip |
| `devnetSlotConfig` | derived from the tip (`slotLength 1000`, `epochLength 432000`) |
| `devnetEpochMs` | 432000000 ms - preprod's real 5-day epoch, not the 10-minute devnet fallback |

1. **Blockfrost answers the same paths a devnet does**, unprefixed:
   `/blocks/latest`, `/epochs/latest/parameters` (raw cost models, 332 entries),
   `/epochs/latest`, `/tx/submit`, `/addresses/{address}/utxos`. Yaci Store
   imitates that API, which is why one client serves both.
2. **The key rides in the first host label** -
   `https://{key}.{network}.blockfrost-m1.dmtr.host`. MeshJS's providers send no
   auth header, so this is the documented MeshJS path, and it is why the provider
   needs no patch.
3. **Scripts are evaluated offline** (Scalus), so `POST /utils/txs/evaluate` -
   which costs **10 requests** per call against the port - is never used. Cost
   models and the epoch length are read once from the chain instead.

Because the key is *in the URL*, `STORE_URL_DISPLAY` exists and every
human-visible use - the service banner, both unreachable messages, the refusal
payload - prints the masked form. The port key is never in a log or an API
answer. On a devnet the mask is a no-op.

## Which port does what

Only **Blockfrost** is required. The others are wired in the environment and
have clients installed, but nothing on this path calls them yet.

| port | used by | limit (Flexible) |
|---|---|---|
| Blockfrost (`blockfrost-m1`) | required: reads, tip, cost models, epoch, submit | 20 req/s |
| Ogmios (`ogmios-m1`) | planned: streaming / mempool | 5 connections |
| Kupo (`kupo-m1`) | planned: the UI's indexer reads | 20 req/s |
| Submit API (`submitapi-m1`) | unused: Blockfrost already submits | 5 tx/min |
| UTxO RPC (`utxorpc-m1`) | unused: gRPC, no client installed | 20 req/s |

`@meshsdk/core` 2.0.1 already ships `BlockfrostProvider`, `OgmiosProvider`,
`KupoProvider` and `U5CProvider`, so nothing needs installing to use them later.

Three gotchas worth keeping:

- **Kupo has no `/addresses` endpoint.** Address lookups go through
  `/matches/{pattern}`, so the UI's direct indexer read cannot simply be
  repointed at Kupo when its turn comes.
- **The Submit API is not in Demeter's current docs** - it is a legacy-issued
  port. It works: with the key it accepts the route and fails only on the
  transaction (`400`), and without a key it is `401`.
- **Blockfrost sits behind Dolos (MiniBF)**, so a few blockfrost.io endpoints
  (mempool, metrics, NutLink) are absent. None are used here.

## Living within the limits

- **Requests are made sequentially.** Every flow reads and submits one
  transaction at a time; nothing is parallelised, so the request rate stays far
  under 20/s.
- **Submissions are serialised** by the deployment service (one process-wide
  queue), which is also what the Submit API's 5/minute wants.
- **A deployment is ~10 transactions** and publishes one reference script per
  bound - 50 ADA each, four bounds with no assets, plus a 200 ADA reserve
  (`ensureLovelace`'s `(bounds + 1) x 50 ADA + 200 ADA`) - so it parks
  **450 ADA** with no assets, more with each configured asset. One deployment
  per network per session is the budget.
- **`429` on this port comes back with an empty body and no `Retry-After`**, so
  a burst is visibly a rate limit rather than a chain error. The flows submit
  one at a time and read with retries, which is what keeps this from happening.
- **Reads may lag ~20 s** (address/account/epoch responses are cached), so a
  just-submitted transaction can look absent for a while. `waitForTx` retries
  with a budget that reflects this: 90 s on a devnet, **600 s on preprod**. The
  first real preprod run is what set that number - tx `d98cba27…` was already in
  block 5517296 when a 90 s budget gave up on it, so a shorter wait abandons
  deployments that succeeded.

## What runs where

| surface | local devnet | preprod |
|---|---|---|
| the five flows (`assemble`, `lend`, `delegate`, `govern`, `registry`) | yes - and the suite's home | no (see below) |
| vitest suite | yes, needs the devnet up | skipped by design |
| deployment service (`just -f off-chain/Justfile serve`) | yes | yes |
| UI (`ui/`) | yes | yes, through the service |

The **flows stay local**: they brew a throwaway wallet and fund it from the
devnet's faucet (`fundedAccount`), so on a public network that helper refuses
rather than acting as a wallet-breaker. The service and the UI are the
network-agnostic pair - the UI has no chain code of its own, it reads and writes
through the service, so pointing the service at preprod moves the whole surface.

The service keeps **one store per network** (`off-chain/.daos.json` local,
`off-chain/.daos-preprod.json` preprod, both gitignored), and reports the
network it is on in each record and at `GET /api/network`, so the UI can say
which chain it is about to deploy to instead of assuming.

## Setting it up

1. **Get testnet ADA.** Create or use a wallet (Lace on preprod), then use the
   faucet linked from
   [docs.cardano.org/cardano-testnets/tools/faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/).
   Send **at least 450 ADA** to it: a deployment with no assets parks
   `5 x 50 = 250 ADA` in reference-script UTxOs (recoverable - they are the
   DAO's own UTxOs) and reserves 200 ADA more, and `ensureLovelace` checks it
   exactly before publishing anything.
2. **Put the mnemonic in `.env`.** `MNEMONIC=` is the one value no script can
   derive. The key stays out of git (`.env` is gitignored); `off-chain/.env.local`
   works too.
3. **Run against preprod.**

   ```bash
   just -f off-chain/Justfile serve        # in one terminal
   just -f off-chain/Justfile preprod-setup # in another: one DAO, idempotent
   just -f ui/Justfile dev                  # then open the landing page
   ```

4. **Back to the local devnet.** Preprod is a *choice*, and one that sticks: the
   steps above leave `INDEXER_URL` blank, so `serve` comes up on preprod until
   something changes it. `just -f devnet/Justfile dev` flips it back (it writes
   `INDEXER_URL` again and starts a devnet), and `just -f devnet/Justfile clean`
   flips to preprod *and stops the devnet* - so do not run `clean` expecting to
   keep a local chain. Restart `serve` after either: it reads the mode at
   startup, so a running service keeps the network it was born with.

**A finished deployment leaves two records** (both gitignored, neither in git):
the service's store (`.daos-preprod.json`) for the directory, and the
`TREASURY_*` keys `../.env` for whatever needs the addresses later. The service
writes the second one, not the client, so a client that times out does not take
the record with it. `preprod-setup` reads them back and redeploys nothing.

**What exists on preprod as of this writing**: `dao-cd08cb04949a`, minted in
`cd08cb04…` (block 5517325), with the settings/wallet/stake/proposal/vote/registry
addresses in `../.env`.

**Refusing to fund a stranger.** `devnetFunder` will not fall back to
`DEVNET_MNEMONIC` off a devnet: that phrase is committed to this repository and
printed by the devnet it funds, so a wallet derived from it is one anyone who
has read the repo can spend. Without `MNEMONIC` set, a preprod run stops and says
so, and the shortfall message names the wallet *your* mnemonic derives, never an
address of ours to top up.

## What is verified, and what is not

Ran, this session:

- the seam's provider against preprod: reads, tip, slots, epoch length (table above)
- every route the patches call, on the plain and the keyed host
- Blockfrost parameters carry raw cost models (332 entries); `max_tx_size` 16384
- Submit API auth: `401` without a key, `400` with one on a malformed body
- the service in preprod mode: banner masked, `GET /api/network` reports
  `preprod`, `GET /api/daos` reads the preprod store, and a `POST` was refused
  by the funding guard **before any spend**
- `devnet dev` / `clean` flipping the mode, the seam reporting each
- the whole vitest suite in local mode (green, ~240 s; it waits out a real
  timelock)
- `preprod-tx` against the devnet: build-only wrote a signed 588-byte
  transaction and submitted nothing, `--submit` produced a real tx and the
  wallet lost exactly the fee with the funds never leaving it
- that a deployment's reference-script ADA is **not** stranded: `deploy.ts`
  addresses every published script's UTxO to the funder's own wallet
  (`payer.address`), so the 250 ADA is key-controlled money any later spend
  consumes - a deployment that fails partway leaves it in the funding wallet,
  not locked in a script

Not run, with the reason:

- **a real preprod deployment.** It needs a funded `MNEMONIC`, which only the
  wallet's owner can supply. The service is in place and refuses safely until
  then.
- **the UI against preprod.** Follows from the deployment above; the service is
  the only thing the UI talks to, and it is verified.
- **Ogmios, Kupo and UTxO RPC**, beyond the key being present in the
  environment: nothing on this path calls them.
- **deliberate recovery**: nothing sweeps those reference-script UTxOs into one
  output or reports their balance, so the wallet shows them mixed in with
  spendable funds rather than as a recoverable pot. Spending them works through
  any ordinary transaction; *presenting* them as recoverable does not exist.
