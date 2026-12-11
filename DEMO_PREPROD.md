# The preprod demo — what a reviewer opens, and what must be deployed first

The plan for the demo that is **live on preprod**. It exists to answer one
question: what has to be true before a judge can open a URL, click, and feel the
product — with numbers read from the chain rather than a fixture.

Read `README.md` for what the project is, `openspec/` for what it promises, and
`ui/Justfile` for what the UI is today. This file is only about the deployment.

## The three rules, and what each one decides

**1. No backend.** Reads go from the browser straight to Demeter's Blockfrost
port; anything signed is built in the browser and signed by the wallet; submission
is `POST /tx/submit` on the same port. Nothing of ours runs server-side. The
off-chain service (`off-chain/scripts/serve.ts`) is a **local dev tool** and is
not part of what is deployed — the deployed UI must never require it.

The consequence: whatever the UI shows has to be derivable from chain reads
alone, and every write has to be buildable in the browser.

**2. Preconfigured.** A DAO cannot be created from a browser page. `POST
/api/daos` is a ~ten-transaction deployment of six bound scripts, three settings
instances, a stake credential and a registry; it costs minutes and hundreds of ADA
of parked min-UTxO, and a page cannot hold a session open that long. So the demo
ships a small, known set of DAOs deployed ahead of time, and the UI's job is to
make them feel alive and let a judge act inside one.

**3. Real, not mock.** Every number on the demo pages is read from preprod. The
existing mock (`ui/src/mock/`) stays in the repository as the labelled fallback
for when preprod is unreachable, and as the shape the real reader must produce.

## The one handle that makes this possible without a backend

Until recently the chain could not answer "which DAOs exist?" — every identifier
a deployment produces is a function of its seed UTxO, so no two DAOs share a
script hash and there was nothing stable to ask about. The `dao-directory`
capability (see `openspec/changes/bounded-liquidity-dao/specs/dao-directory/`)
fixes exactly that, and nothing else:

- a **parameterless** policy, so its hash — and the address entries live at — is
  identical for every deployment;
- **one entry UTxO per DAO** at that policy's own address, minted in the same
  transaction that mints the wallet NFT;
- an **inline datum** naming the hashes a client cannot derive.

So discovery is one call with no wildcard, no key and no index service:

```
GET {BLOCKFROST}/addresses/{index_address}/utxos     -> one entry per DAO
```

Verified on a local devnet: after two deployments, that one query returned both
entries, each carrying the script hash that had rejected that run's
out-of-bounds spends.

The index address is not configured — it is derived at build time from
`blueprint/plutus.json` (`treasury_index.treasury_index.mint` applied to zero
parameters, then `resolveScriptHash` + `serializePlutusScript`), so it cannot
drift from the compiled validators. Copy the blueprint into the UI build the way
`off-chain/scripts/bundle-blueprint.mjs` already does.

## Where each thing on screen comes from

The UI's view model is the existing `Dao` type (`ui/src/mock/daos.ts`). Keeping
it, and writing a real reader that *produces* it, is the whole implementation
strategy: pages do not change shape, only their source does.

| On screen | Read from |
|---|---|
| the DAO list | one call: `/addresses/{index}/utxos`; each UTxO is one DAO |
| the DAO's id / its URL | the entry's asset name — a spent input's tx id; `/dao/<name>` |
| name, tagline, about | `ui/src/preprod/daos.json` (labels; the chain carries no display name) |
| treasury address | the entry's `treasury` hash → `/assets/{treasury + 7472656173757279}/addresses`, because that hash is the treasury NFT's policy and `7472656173757279` is `"treasury"` (the NFT's name) |
| balance | `/addresses/{treasury}/utxos`, summed |
| bounds: caps, allow-listed assets, recipients | the treasury UTxO's inline `WalletDatum.spenders` — one `(ScriptHash, Data)` pair per bound, the `Data` being that bound's own configuration |
| epoch spent so far | the same pairs: each cap bound's `Data` is `(period, spent)`, so the epoch number and what it has spent come from the wallet datum — not from a separate call |
| operators: members, threshold, roles | the wallet **config instance**'s `current` = `WalletConfig { members, threshold }` — **needs one on-chain field that does not exist yet; see below** |
| fee terms, and a change queued behind the timelock | the entry's `settings` hash → `/addresses/{settings}/utxos` → `SettingsDatum { current, next, next_apply }` |
| stake: delegated pool, rewards | the treasury is a **base** address, so its bech32 decodes to the stake credential → `/accounts/{stake_address}` |
| proposals, with stage and tally | the entry's `proposal_policy` → `/assets/policy/{policy}` (one NFT per proposal) → each proposal's UTxO datum, `ProposalDatum { thresholds, timing_config, start_time, status, results }`, where `status` is `Draft { cosigning_stake } | Voting | Tally { votes }` |
| votes on a proposal | the entry's `vote` hash → address via `serializeAddressObj(scriptAddress(hash), 0)` → `/addresses/{vote}/utxos` → `VoteDatum { stake_owner, proposal, voted_option, stake }` |

Every request above is a plain Blockfrost HTTP call, so Kupo is not needed for
the demo; it stays an alternative for the two queries it serves better.

## The one on-chain change this plan needs first

`IndexDatum` carries the treasury, proposal, vote and settings hashes. It does
**not** carry the **wallet config instance's** hash — and the operators, which are
the first thing the DAO page must show, are the `WalletConfig` in *that*
instance's datum. The client cannot derive it: the instance is parameterized by
the wallet hash *and* by the bounds effect pinned to the operator set.

So, before the demo's DAOs are deployed, add `config: PolicyId` (and optionally
`registry: PolicyId`) to `IndexDatum` and to the mint rule's checks. It is a
small change — one field, the tests' fixtures, and the deploy passing one more
hash — and the demo needs a redeploy regardless, so it costs nothing extra.

The fallback if that change is not made: the labels file carries each
preconfigured DAO's config address, which is enough for the demo's known DAOs and
wrong for any DAO the directory discovers. Prefer the field.

Note the redeploy is not optional in any case: the preprod DAO already deployed
(`TREASURY_DAO_ID=dao-cd08cb04949a`, recorded in `.env`) predates the directory
policy and therefore has **no entry**, so it cannot appear in the demo at all.

## Preconfiguration

### The DAO set

Two DAOs is the right number: one to be the product, one to prove that a single
query returns several.

| DAO | Bounds | Operators | State to leave it in |
|---|---|---|---|
| **Project X** — the flagship | all six (`recipient allow-list`, `ADA epoch cap`, `asset allow-list`, `per-asset epoch cap`, `service-fee rate cap`, `transaction-fee cap`) | 3-of-5 ("the liquidity committee"), including the demo key below | ADA + a preprod test token; an epoch **partly** spent so the caps read as live; one proposal in `Voting` with a real tally; one change queued behind the timelock (`next` + `next_apply`); the stake credential delegated to a real pool |
| **Second community** | three (recipient allow-list, ADA epoch cap, service-fee rate cap) | 2-of-3 | small balance; one proposal in `Draft`; nothing queued |

Leaving that state behind is the difference between a demo that reads as live and
one that reads as empty. Each item is a transaction from the existing flows
(`treasury-assemble`, `govern`) run once, deliberately, before the URL is handed
out — not something the UI does.

### The labels file

`ui/src/preprod/daos.json`, keyed by the entry's asset name:

```json
{
  "2f4cb3…/3a373ef5…": {
    "name": "Project X",
    "tagline": "The treasury this repository deploys and proves.",
    "about": "…",
    "kind": "real"
  }
}
```

It carries **display text only** — nothing a client could read from the chain.
An entry with no label still renders, using its id; that is the honest behaviour
and it is what makes the file a label layer rather than a directory. A small
script writes it from the deployment record, so the two cannot disagree.

This file is also where a preconfigured DAO's config address would go if the
`IndexDatum` change is not made.

### The ADA it parks

A deployment's reference scripts are permanent — every later transaction of that
deployment treats them as part of what it ships — and each one parks
`REF_SCRIPT_COIN = 50 ADA`.

| | Flagship | Second | Total |
|---|---|---|---|
| reference scripts | 6 × 50 = 300 ADA | 3 × 50 = 150 ADA | 450 ADA |
| entries (3 ADA each) | 3 | 3 | 6 ADA |
| settings, registry, wallet min-coin | ~11 ADA | ~11 ADA | 22 ADA |
| transaction fees (~10 txs at ~0.85 ADA) | ~9 ADA | ~9 ADA | 18 ADA |
| **parked or spent** | **~325 ADA** | **~175 ADA** | **~500 ADA** |

Plus whatever the two treasuries are meant to hold. This is testnet ADA and the
parked half is never recoverable, which is fine, but the funder must hold five
hundred of it before the demo is deployed. Check the funder's balance first; a
second deployment is not free.

### The keys

The signed flows need an operator. A judge will not have an operator's key, so
the bundle ships a **demo operator key** (a throwaway preprod key, in the bundle
because there is nowhere else to put it) that signs when the judge clicks.

That is not a hole in the demo, it is the demo: the on-chain bounds are what
limit what that key can do, and the whole point of the product is that an
operator — including a leaked one — moves funds only inside the allow-list and
under the caps. Say so on the page, keep the treasury's balance small, and let
the refusals below be the proof.

The key needs a little testnet ADA for fees **unless** the spend takes its fee
from the treasury's own UTxO; which of the two it is must be settled when the
first flow is built, since Mesh's coin selection will otherwise reach for UTxOs
the signer does not have.

## The flows

Tiered by how much of the pitch they carry per unit of work. Tier 1 must ship
before the URL is handed out; tier 2 is what makes a judge believe it.

### Tier 1 — the core idea, read-only, no signing

Nothing here needs a wallet, which is why it is first: it works for a judge with
no Lace, no testnet ADA, on any browser.

| Flow | What it shows | Reads |
|---|---|---|
| **Open the landing page** | every DAO in the system, from one query, with no service behind it | one `/addresses/{index}/utxos` |
| **Open a DAO** | the treasury as a real UTxO: balance, the bounds written on it, this epoch's spend against each cap, the fee terms, the stake | the treasury UTxO + its datum |
| **See who can move money** | the elected operators, the threshold, the fee beneficiary — the "no single signer can drain it" claim, as data | the config + fee-terms instances |
| **Read the proposals** | live stage, the tally, the bar it has to clear, what a passed proposal is waiting for | the proposal policy, then the proposal UTxOs |
| **See a change queued behind the timelock** | governance with a delay, not instant control | `SettingsDatum.next`/`next_apply` |
| **The evidence page** (exists) | each claim pointing at the test or proof that asserts the same verdict | the repository, unchanged |

### Tier 2 — the guardrails, signed (the money shot)

Four flows, three of which **fail**. All reuse one builder with one field
changed, which is the same construction the test suites use for their refusal
twins.

| Flow | What a judge sees | How |
|---|---|---|
| **Rebalance inside the bounds** — 40 ADA to an allow-listed recipient | it works, immediately, with no vote; the epoch's spend visibly increments | build, sign, submit (costs a fee; leaves a real mark on chain) |
| **Withdraw over the epoch cap** | the chain refuses, quoting the ledger's own evaluator error | build, then **evaluate only** |
| **Send to an address that is not on the allow-list** | refused | build, then evaluate only |
| **Spend with fewer signatures than the floor** | refused — the M-of-N floor is on-chain, not in the UI | build with one signature, then evaluate only |

Evaluate-only for the refusals matters: `/utils/txs/evaluate` runs the real
scripts under the real ledger rules, costs nothing, needs no fee, and can be
repeated all afternoon. Submitting them would cost ADA and leave nothing behind.
The UI's job is to show the evaluator's message as the verdict rather than
swallowing it.

The allowed case is worth submitting exactly once per judge, because the cap
counter in the treasury's datum then reads higher on reload — the product
changed state, which a fixture cannot do.

### Tier 3 — governance

Voting is real but heavy: a full round is nine transactions (two stake positions,
propose, accept, vote, end-voting, tally, close, apply). So:

- **display** a proposal in `Voting` with its live tally, its deadline and the
  bar it must clear — read-only, and it carries most of the story;
- **cast one vote** if the browser flow is built: a stake position plus a vote,
  both small transactions, and the tally visibly moves;
- drive a **full round** from the CLI (`just -f off-chain/Justfile govern`) if the
  demo needs the whole arc, and show its transactions as proof rather than
  pretending the browser did it.

### Not in the browser, deliberately

- **Creating a DAO.** `POST /api/daos` stays a local, or CLI, action. The page
  says what it costs and offers the command; it does not pretend to run it.
- **The registry upgrade.** Read-only, if shown at all.

## The request budget

The Demeter ports are the scarce resource, not the browser: Blockfrost allows
20 requests/second (its stated port limit), so the rule is simply **never poll and
never fan out per UTxO**.

| View | Requests | Notes |
|---|---|---|
| landing page | 1 | the directory query; the entries already carry everything else the list shows |
| one DAO page, cold | ~8 | treasury address (1) + balance (1) + wallet datum (same response) + config (1) + fee terms (1) + stake account (1) + proposal policy assets (1) + proposals (1) + votes (1) |
| one DAO page, after that | 0 | the responses are cached for the session |
| a refusal demo | 0 submitted | one `/utils/txs/evaluate` call |
| an allowed rebalance | 1 read + 1 submit | then one refresh of the treasury UTxO |

A judge opening both DAOs cold costs under 20 requests — one second of the port's
budget. Without polling, the demo cannot exhaust it. Two rules keep it that way:
cache every response per session, and never re-read on a timer.

## The key is in the bundle

A static site has no place to hide an API key, so the Blockfrost key shipped in
the bundle is **public**. That is acceptable only because it is a preprod key
with a rate limit, and it must be treated as spent the moment the URL is:

- create a **separate Demeter port** for the demo so rotating it does not disturb
  the development ports;
- **rotate it after judging**;
- keep the rate limit in mind — 20 requests/second is the abuse ceiling, and the
  read budget above means a legitimate visitor uses a fraction of it.

If the key must stay private, the only way is a proxy — twenty lines in front of
Blockfrost, which is a backend, which is what this plan is avoiding. Prefer the
rotatable key and say so in the README.

## Build and hosting

The demo is the repository's own UI, built with preprod values baked in:

```bash
just -f ui/Justfile build      # tsc + vite build -> ui/dist/, static
```

Build-time variables (baked, so they are visible):

| Variable | Value |
|---|---|
| `VITE_BLOCKFROST_URL` | the demo's Demeter Blockfrost port |
| `VITE_BLOCKFROST_KEY` | the demo's key (public by construction) |
| `VITE_PREPROD_LABELS` | whether to read `ui/src/preprod/daos.json` |

Host wherever static files go (GitHub Pages, Netlify, Vercel); set the base path
for a project page. Add a build recipe that takes the preprod values, so the
deployed bundle cannot accidentally be the devnet one.

Keep the mock reachable: if preprod or the key fails, the pages fall back to the
labelled mock and say which mode they are in. A demo that shows a blank screen
because a rate limit tripped is worse than one that says so.

## Implementation order

Each step ends somewhere observable, so the demo can be handed over at any point.

1. **The reader.** `ui/src/lib/chain.ts` (one cached Blockfrost fetch, and the
   index address derived from the blueprint) and `ui/src/lib/dao-read.ts`
   (`readDaos(): Promise<Dao[]>` producing the existing view model).
   *Acceptance:* the landing page lists the locally deployed devnet DAOs with no
   service running — the same test as the one-query proof above.
2. **The provider.** Point the landing page and `/dao/:id` at the reader, with the
   mock as the labelled fallback; retire `dao-directory.tsx`'s service fetch from
   the deployed build.
   *Acceptance:* with the service stopped, both pages show real devnet data.
3. **The decoders.** `WalletDatum`, `SettingsDatum`, `ProposalDatum`,
   `VoteDatum`, `WalletConfig` — small pure functions with unit tests.
   *Acceptance:* a unit test decodes one real datum captured from devnet, and
   another test refuses a wrong constructor.
4. **The `IndexDatum` field** (`config`, optionally `registry`), its Aiken tests,
   and the deploy passing it.
   *Acceptance:* `aiken check` green; the deploy's entry carries the config hash;
   the DAO page shows the operators by decoding that instance.
5. **The preconfiguration.** A preprod deploy script that deploys the two DAOs,
   leaves them in the state in the table above, and writes `daos.json`.
   *Acceptance:* one query returns both entries with both labels, from a cold
   browser, with no service.
6. **Tier 2.** The builders, the evaluate-only refusals, the allowed submission,
   and the verdict UI.
   *Acceptance:* the three refusals each show the evaluator's refusal; the allowed
   case submits and the epoch counter increments on reload.
7. **The docs page and the host.** One MDX page for judges ("how to try this, and
   what is real on this page"), the preprod build recipe, and the deployed URL.
   *Acceptance:* the URL works from a fresh browser with no local setup.

## The script a judge follows

The page should walk a judge through this, but the plan is:

1. **Open the URL.** No wallet, no setup. The landing page lists two DAOs.
   *Point at:* one query returned both — that is the directory policy doing it.
2. **Open Project X.** The balance, the caps, this epoch's spend against each
   cap, the operators and the threshold, the fee terms, the stake.
   *Point at:* every number is read from the treasury's own UTxO. Change the
   epoch and the page changes.
3. **Read the proposals.** One is live and mid-vote, with a tally; one change is
   queued behind the timelock.
4. **Click "rebalance 40 ADA"** (inside the bounds). It goes through with no vote
   — and the epoch's spend is higher when the page reloads.
   *Point at:* the transaction hash on preprod.
5. **Click "withdraw 200,000 ADA"**, then **"send to an unapproved address"**,
   then **"sign with one of three"**. Each is refused, with the ledger's own
   evaluator message on screen. Nothing was spent.
   *Point at:* the bounds are the chain's, not the page's — the same transaction
   built differently is accepted in step 4.
6. **Open the second community.** It appeared in the same single query; it has
   its own caps, its own operators, its own proposals.
7. **Open the docs page** if the reviewer wants the words rather than the
   buttons.

## Risks, and what this plan does not do

- **A public key.** Covered above: separate port, rotate after judging.
- **State drift.** The preconfigured DAOs are live and mutable: the epoch cap
  resets on its own schedule, a proposal's deadline passes, a queued change
  applies. The demo should be re-checked before judging, and the labels file
  regenerated if it is redeployed.
- **Mesh in the bundle.** `@meshsdk/core` is lazy-loaded today; keep it that way
  so the read-only pages stay fast.
- **Not a product.** No auth, no multi-user state, no persistence beyond the
  chain. Everything the demo needs is deliberately preconfigured.
- **Not creating DAOs in the browser**, and not pretending to. The honest version
  of that flow is a CLI and a link to its transactions.
- **The formal proofs are not run by the demo.** They are pointed at, in the
  evidence page, which is unchanged.
