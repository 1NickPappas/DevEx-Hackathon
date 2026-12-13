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

**An exported `INDEXER_URL` wins over the file.** `dotenv` does not override what
is already in the environment, so a shell that has exported the file's keys (a
`set -a; . .env` is enough) decides the mode for everything it launches - and a
*blank* exported value means preprod even while `../.env` names the devnet. That
is why `just local` passes the devnet's endpoints explicitly to the steps that
talk to a chain rather than trusting the ambient environment: without it, a
poisoned shell sends the demo and the venue at preprod, where they deploy for
real.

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

## The deployment that is up

Recorded 2026-12-13. These are the addresses the demo's two DAOs live at; the
command below re-reads them from the chain rather than trusting this table. A
deployment parks ~250 ADA in reference-script UTxOs and reserves 200 more, so
re-running one is a spend, not a test - which is why the addresses are written
down at all.

| | flagship (Project X) | second community |
|---|---|---|
| DAO id (datum) | `57cb1a39dea54947a420c244bbc1175a775c71fba4a5eda96210d69b5e5b6c75#1` | `671bc099a6cdbd2eab06ccc60b1a7db1792c5c86dc3110547b3479e2ae333c90#1` |
| deployed by tx | `c2f1e9024676a254b01e8058219569fab2ffcee6fce8554af17cf50884f73249` | `a4613ed184cd1c3877354c322dbd7bb682f8f2f253e07cd061059746d60c6918` |
| treasury (wallet) | `addr_test1zrn28vqhrnzmllxzf08tcxfznvkczj62mjhpp7qaffy7gqca56vu5lt98yjfgd5hmdxx2cs5240hmhsh7n9cr7clvlfqnrvfm3` | `addr_test1zplzfh75ugyh05nn282vn35kmaxa3emnr5x6zkfu8x6jcrzdgyy5vvrsd6v8husagsdwfthc8tqa67azelxmwt2j6d5q352vt3` |
| settings | `addr_test1wzlp3fk3t2laldcskgc0r0ps7dq4husey27szxln8c0c7gcyn9zh3` | `addr_test1wzyssqp38k9fz7ugrt3rfykh753pz87f3smpgy6pldx6wgg0vzrj7` |
| stake credential | `stake_test17qw6dxw204jnjfy5x6taknr9vg292hmamctlfjuplv0k05spgh826` | `stake_test17px5zz2xxpcxaxrm7gw5gxhy4mur4swa0w3vlndh94fdx6q4kxvxs` |
| proposal | `addr_test1wz6rmfpdxnqxjkc0sv56a499qz5rmq97whpfpxggg07rewsa9xutc` | `addr_test1wrkqcw7ptjd3ym49vzl3u87w43rn930x7qlav2xupzm78qcuyppe9` |
| vote | `addr_test1wpy5smduuxu529ywcd24y43x3scaxm7j2unl63njg6qnsnqchqmla` | `addr_test1wpcd7nr5t2kdycen6tgpdqnnl9wdq7unm5uw9qc345sfy7quwch70` |
| registry | `addr_test1wzdh5qg3cez353lwmrj9t0f4th38erm9w8609gldskj2qsslhtwhv` (both DAOs record this one) | same |
| index | `addr_test1wpquua2tgd2hwadlq69g7tmme5kfsdvrqqx0kygjgaq9wvq6hwmpr` (both) | same |

The full values live in `../.env` under `TREASURY_PREPROD_*` and
`TREASURY_PREPROD_SECOND_*` - `demo-boot` wrote them, and it is idempotent, so a
fresh checkout reads them rather than deploying again.

**Re-read it, read-only:**

```bash
INDEXER_URL= just -f off-chain/Justfile demo-check
```

`INDEXER_URL=` (blank) is the seam: the scripts and the service then talk to
preprod through Demeter instead of the local devnet. Run on 2026-12-13 it
reported **12 held, 0 did not**: both DAOs discoverable at the index address in
**one** query, each decoding to the six fields with a non-empty `config`, the
recorded treasury address holding the entry's NFT, and every reference script
both wallets read still unspent (7 for the flagship, 5 for the second) - which
matters because spending one would make that wallet permanently unspendable and
nothing else notices.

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

**What exists on preprod as of this writing**: the demo's two DAOs, adopted by
`demo-boot` and recorded in `../.env` - the flagship `57cb1a39…` (treasury
`addr_test1zrn28vqhrnz…`) and the second community `671bc099…`; the service's own
store (`off-chain/.daos-preprod.json`) holds more, including the earlier
`dao-cd08cb04…`. Real transactions have been submitted from the funded wallet
(below), including a deposit into that flagship treasury.

**Refusing to fund a stranger.** `devnetFunder` will not fall back to
`DEVNET_MNEMONIC` off a devnet: that phrase is committed to this repository and
printed by the devnet it funds, so a wallet derived from it is one anyone who
has read the repo can spend. Without `MNEMONIC` set, a preprod run stops and says
so, and the shortfall message names the wallet *your* mnemonic derives, never an
address of ours to top up.

## Funding an existing DAO

A treasury is a **script** address, and its wallet validator reads a `WalletDatum`
off the UTxO it spends. A plain payment to one therefore funds nothing: the UTxO
lands with no datum, the script refuses every attempt to spend it, and the ADA is
stuck. `preprod-tx --to <treasury address>` is *not* how a treasury is funded.

`preprod-deposit` is: it reads the treasury's wallet UTxO off the chain, spends
it, and re-creates it at the same address with the same datum and more value -
the library's `Deposit` redeemer. The treasury is the one `../.env` records for
the configured network, and the wallet's own script is read back **by hash**
(`GET /scripts/{hash}` and `/scripts/{hash}/cbor`), because Blockfrost does not
hand a reference script back with the UTxO it is published on. The datum comes
back as CBOR and is translated into the shape MeshJS's builder encodes, so
nothing about its value changes.

```bash
just -f off-chain/Justfile preprod-deposit                      # build only
just -f off-chain/Justfile preprod-deposit --amount 2000000 --submit
```

## Pointing a treasury at a real venue

A treasury only pays the addresses in its **recipient allow-list** and only holds
the units in its **asset allow-list**, so a venue has to be in both before the
treasury can use it. `off-chain/scripts/venue/venues.ts` is where a venue's facts
live per network: for preprod, **Minswap V2**, whose order script is the one
address a supply and an exit are both paid to.

The order hash is not typed in from documentation - it is derived from the script
Minswap itself publishes as its `orderRef` reference UTxO, and `--check`
re-derives it from the chain so the constant cannot drift unnoticed:

```bash
just -f off-chain/Justfile preprod-setup --venue minswap-v2 --check
just -f off-chain/Justfile preprod-setup --venue minswap-v2 --pool-asset <unit> --dry
just -f off-chain/Justfile preprod-setup --venue minswap-v2 --pool-asset <unit>   # deploy with those rules
```

`--dry` prints the rules a deployment would carry - the addresses the allow-list
admits (the venue's order script, plus the operator's own key for the service fee
and the wallet's own change) and the asset allow-list with its per-epoch cap -
and spends nothing. `--check` is read-only too, so both are safe to run on a
public network.

**What is not there**: on preprod the venue is *rules only*. The order flow that
builds and submits a real liquidity order runs against the devnet venue
(SundaeSwap, deployed from source by `venue.ts`), and a Minswap-specific order
builder is not written - what exists is the allow-list that would admit one, and
the check that the venue's script is what it claims to be. `venue.ts` refuses on
preprod by itself (it brews a throwaway wallet from the devnet's faucet), which is
the same guard that keeps the five flows local.

## What is verified, and what is not

Ran, this session:

- the seam's provider against preprod: reads, tip, slots, epoch length (table above)
- every route the patches call, on the plain and the keyed host
- Blockfrost parameters carry raw cost models (332 entries); `max_tx_size` 16384
- Submit API auth: `401` without a key, `400` with one on a malformed body
- the service in preprod mode: banner masked, `GET /api/network` reports
`preprod`, `GET /api/daos` reads the preprod store. A `POST` there was refused
before any spend - and that refusal is a **precondition, not a network
policy**: the service has no "devnet only" branch anywhere. It needs the
funder's mnemonic, a funder balance of at least `PREPROD_MIN_LOVELACE` (450
ADA), five free UTxOs of at least 10 ADA each to seed the deployment, and
`ensureLovelace`'s `(published + 1) x 50 ADA + 200 ADA reserve` at the publish
step. Off a devnet there is no faucet to top a short wallet up, so a shortfall
is effectively final - which is what makes a one-click creation on preprod both
affordable and a real spend, rather than something a guard prevents
- `devnet dev` / `clean` flipping the mode, the seam reporting each
- the whole vitest suite in local mode (green, ~240 s; it waits out a real
  timelock)
- `preprod-tx` against the devnet: build-only wrote a signed 588-byte
  transaction and submitted nothing, `--submit` produced a real tx and the
  wallet lost exactly the fee with the funds never leaving it
- `preprod-tx --submit` on preprod: a real self-payment (`a7da38a5…`), and a
  `--to` run is refused *before* building when the address is not decodable or
  belongs to another network
- `preprod-deposit --submit` on preprod: tx `5aa1218e…` landed, spending the
  treasury's wallet UTxO and re-creating it with the same datum - the flagship
  treasury went from 115 to 117 ADA
- `preprod-setup --venue minswap-v2 --check`: the order hash derived from
  Minswap's own published `orderRef` UTxO (`8c98f053…#0`) is the ledger's own
  answer for that UTxO, `da952546…`, and `--dry` derives the order address
  `addr_test1wrdf2f2x8pq3wwk3yv936ksmt59rz94mm66yzge8zj9pk7s0kjph3` - the one
  Minswap publishes in its SDK constants - without deploying. **This check used
  to pass on a wrong value**: the derivation hashed the script's *flat* bytes
  where a script hash is `blake2b_224(version || cbor(script))`, so it produced
  `324e1dfe…`, a hash no script exists at (`/scripts/324e1dfe…` is a 404 on
  preprod while `/scripts/da952546…` is a 200). A treasury deployed with that
  venue in its recipient allow-list would have been permitted to pay an address
  nothing can ever spend - the ada would have been stuck. Fixed in `venues.ts`;
  the check agreeing with the chain is now the only reason to trust it
- that a deployment's reference-script ADA is **not** stranded: `deploy.ts`
  addresses every published script's UTxO to the funder's own wallet
  (`payer.address`), so the 250 ADA is key-controlled money any later spend
  consumes - a deployment that fails partway leaves it in the funding wallet,
  not locked in a script

**2026-12-13, the bounds on a real chain:**

- `preprod-guardrails --submit` landed a governed rebalance on the flagship
  (tx `203b7a97…`, then `f9bdb5fd…` with the final code), re-creating the wallet
  at its own address and charging its ADA epoch accumulator 40 -> 90 ADA. The
  service-fee charge is an output of that same transaction:
  `1000000 = 200 bps x 50000000 moved`, bound `1000000`. Three refusals were
  built from it, each one field different, and each reports the bound that
  refused it with the ledger's own line: recipient allow-list `2418cb65…`, ADA
  epoch cap `ba4651da…`, service-fee rate cap `913641ef…`. The flow rebuilds
  every bound from the deployment record and **stops unless the rebuilt scripts
  hash to what the wallet's datum names**, so it cannot prove a bound other than
  the one deployed
- the treasury's **stake credential**, against the live flagship:
  `preprod-delegate` reports **13 held, 0 did not** - the credential rebuilds to
  the reward account this file records, the treasury's base address carries it
  as its stake half, and the vote fork, stake validator, proposal validator and
  delegation effect all rebuild to the hashes the settings datum names. What it
  proves is what it *refuses*: a delegation certificate with no poll behind it
  ("a paying key is not a vote"), a registration-and-delegation, and a
  deregistration
- the invariant after both: `INDEXER_URL= just -f off-chain/Justfile demo-check`
  still reports **12 held, 0 did not**, so no reference script was consumed -
  the failure that would silently brick a wallet
- read off the chain, not from a submission: the flagship's wallet UTxO is
  `f9bdb5fd…#1` holding 117 ADA and both demo tokens, its datum reports
  `50 ADA in period 1797552000000` (the accumulator charge above, in the new
  period), a change is queued at its proposal script (`941ecf1f…`) and a
  proposal sits in `Voting` at its vote script (`dfb3957b…`)
- **the UI against preprod** - the read path a judge actually takes. The deployed
  pages read the chain *directly* through a Blockfrost port, with **no service of
  ours in the path**, so the check is `VITE_BLOCKFROST_URL` / `VITE_BLOCKFROST_KEY`
  pointed at the preprod port and the directory page opened. It reported
  "chain — one directory query at https://cardano-preprod.blockfrost-m1.dmtr.host
  · 2 entries decoded from the directory", listing **Project X** (`read from the
  chain`, the flagship's address, **117 ADA +2**, operators **3 of 5**, active
  proposals **1**) and **Second community** (`5 ADA +1`, **2 of 3**, 0) - every
  number taken from that treasury's own UTxOs, and agreeing with the reads above.
  Its write steps are the visitor's own: the published page builds and signs them
  in the browser from a CIP-30 wallet and pays their fees from it. The deployment
  service is a **local-devnet-only** driver - the published build never points at
  one, and it must not, because that would mean the demo only worked while
  somebody's laptop was awake. See `images/ui-preprod.webp`.

- **a second deployment, created through the service's own API on preprod** -
the same `POST /api/daos` a judge's click makes, with an empty body. It is
`dao-74d1019d4a25`, the wallet at `addr_test1zzwehjza6cce8uhnh3m3vxngjcta57c706pa5t3vl0ekrg60f4qvd2d56p0mgsr5qhzjt8vzw2qzrsvcwvktnylkzuyse2e65r`,
and it took **4m52s**. It carries the demo defaults the walkthrough relies on -
**1-of-1** operators (the funder's own key hash), a 50 ADA epoch cap, a 60 s
apply delay and **60 s poll phases** - published its four reference scripts in
one 11,548-byte transaction, minted the wallet with them (14,561 bytes), and
registered the delegation effect's withdraw account. A body overrides any
field, so "the defaults that work" and a hand-specified instance are one code
path
- **a deposit into it**, `POST /api/daos/dao-74d1019d4a25/fund {}`: tx
`d140b58c80ac424776c0d9a568c049d5417a6efe69f3fadf0345f5a25a1145ed`, 5 ADA, in
42 s, and the treasury read back at 10 ADA

- **a delegation on preprod, through the walkthrough's own step** - `POST
  /api/daos/dao-74d1019d4a25/delegate {}` returned **8 transaction ids** in
  **21m43s**, plus a stake address and a pool id, and the chain agrees: the
  account reads back `registered: true`, `active: true` and that same
  `pool1wn6a6f23...`, while the treasury itself still holds its 10 ADA and its
  two assets - a delegation moves the stake, never the money. That is the whole
  of step 4 - the registration, the poll that authorises it, and the
  certificate - on a public network, and 21m43s is the honest duration the guide
  now quotes for preprod

- **a full poll, on preprod, through the walkthrough's own step** - `POST
  /api/daos/dao-74d1019d4a25/propose {"kind":"venue"}` returned **8 transaction
  ids** in **8m42s**, with `status: "closed"` and a winner: the positions, the
  proposal, the votes, the tally and the close, every one a real transaction on a
  public network (their blocks span 5524680 to 5524692 - about six and a half
  minutes of them, the rest being the index's own lag), and the treasury is back
  at its 10 ADA with two assets: a poll costs fees, never the principal.
  Reaching it took two bugs the chain itself found, both now fixed in the tree -
  a closing settings `Propose` that needed the admin's witness, and a rebuilt
  transaction that kept a validity bound already in the past. `landTx` now hands
  each submit attempt the clock it read for that attempt, and `buildWith`
  refuses a stale bound before signing instead of submitting it. A devnet cannot
  expose the second one: its blocks are a second apart

Not run, with the reason:

- **a poll round on preprod.** The same route runs to completion on a local
devnet - twice, eight transactions each, closing with a winner and applying the
governed fee change - but against preprod it stalls: it funds its own poll
accounts (the funder's balance drops) and then produces no transaction and no
log line, past a fifteen-minute wait. The code path is the same
`runPollRound` in both cases, so the difference is the environment, and it is
unresolved as of this run. The guide's steps 3 and 4 are therefore proven on a
devnet; bringing them up on preprod is the next thing to do

- **a deployment of our own, this session** was true when this list was first
  written - the preprod DAOs then were deployed earlier and *adopted* here. It is
  no longer: a demo DAO was created in this round through the service's own API
  (see the verified list above), which is the path the walkthrough uses. One
  creation costs ~450 ADA, most of it parked reference scripts, so it stays a
  deliberate spend rather than a test.
- **a liquidity order on preprod**, for a reason that is not ours: Minswap V2's
  order datum does carry a `success_receiver` we could point at our adapter, but
  only a batcher listed in its `GlobalSetting` may *apply* an order, so the
  transaction that pays the LP is Minswap's and the delivery can be neither
  caused nor timed by us. Our own SundaeSwap V3 instance on preprod would be
  scoopable by our own code - its settings can set `authorized_scoopers: None` -
  at the cost of a ~1220 ADA deployment.
- **a delegation on preprod**, though not for want of a flow: the library forces
  a poll's timeline from `settings.timings`, and this DAO declares 1 d draft +
  3 d voting + 1 d tally, so the `EndProposal` a delegation certificate needs is
  at least five days away - and `start_time` cannot be backdated, because it
  *is* the create transaction's validity upper bound. `preprod-delegate` builds
  the legitimate route (the DAO's own settings-change path: shorten the phases,
  wait out the 1 h apply delay, apply, run the poll, restore), but it is a
  multi-hour round, not a demo step. The credential is therefore **not
  registered** on preprod - `/accounts/…` reports `active: false`.
- **Ogmios, Kupo and UTxO RPC**, beyond the key being present in the
  environment: nothing on this path calls them.
- **deliberate recovery**: nothing sweeps those reference-script UTxOs into one
  output or reports their balance, so the wallet shows them mixed in with
  spendable funds rather than as a recoverable pot. Spending them works through
  any ordinary transaction; *presenting* them as recoverable does not exist.
