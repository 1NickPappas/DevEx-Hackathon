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
| bounds: which scripts they are, and each one's own state | the treasury UTxO's inline `WalletDatum.spenders` — one `(ScriptHash, Data)` pair per bound, the `Data` being that bound's own accumulator. **A ceiling and an allow-list are not in there**: both are compiled *into* the bound script, so the chain never publishes them. Which hash is "the ADA epoch cap", and what the cap is, are the deployment's own words for its own parameters — so they come from the labels file, and the UI must not imply it read them |
| epoch spent so far, and when the period ends | the same pairs: each cap bound's `Data` is `(period end, accumulator)`, so the spend-so-far comes from the wallet datum in the call above — no extra request. The ceiling it is measured against is a script parameter, not on chain |
| operators: members, threshold, roles | the wallet **config instance**'s `current` = `WalletConfig { members, threshold }`, at the address the entry's `config` field names — a field added for exactly this, since a client cannot derive that instance (see below) |
| fee terms, and a change queued behind the timelock | the entry's `settings` hash → `/addresses/{settings}/utxos` → `SettingsDatum { current, next, next_apply }` |
| stake: delegated pool, rewards | the treasury is a **base** address, so its bech32 decodes to the stake credential → `/accounts/{stake_address}` |
| proposals, with stage and tally | the entry's `proposal_policy` → `/assets/policy/{policy}` (one NFT per proposal) → each proposal's UTxO datum, `ProposalDatum { thresholds, timing_config, start_time, status, results }`, where `status` is `Draft { cosigning_stake } | Voting | Tally { votes }` |
| votes on a proposal | the entry's `vote` hash → address via `serializeAddressObj(scriptAddress(hash), 0)` → `/addresses/{vote}/utxos` → `VoteDatum { stake_owner, proposal, voted_option, stake }` |

Every request above is a plain Blockfrost HTTP call, so Kupo is not needed for
the demo; it stays an alternative for the two queries it serves better.

Note the two things the chain deliberately does not publish — a **name**, and a
**ceiling** — and that the plan's answer to both is the same file. Neither is an
oversight in the contracts: a bound is a *script*, and a compiled parameter is
not data. It does mean the chain alone cannot render "40,000 of 50,000", and that
claim must never be made on screen without the labels file behind it.

## The on-chain field this plan needed, and now has

`IndexDatum` carried the treasury, proposal, vote and settings hashes but
**not** the wallet-config instance's — and the operators, which are the first
thing the DAO page must show, are the `WalletConfig { members, threshold }` in
*that* instance's datum. A client cannot derive it: the instance is parameterized
by the wallet hash *and* by the bounds effect pinned to the operator set.

So the entry now carries `config: PolicyId`, and the mint rule refuses an entry
whose config hash is empty — an entry always names an operator set. `aiken check`
is 150 checks, 0 errors, and a deployment's mint with the six-field datum is
accepted on the devnet.

What that costs is worth stating: adding the field changed the compiled script,
so the index **address changed with it**. The old entries stayed at the old
address, and nothing was migrated. That is exactly why the address is derived
from `blueprint/plutus.json` at build time and never written down — it is a
function of the code, so it has to track the code.

The preprod DAO already deployed (`TREASURY_DAO_ID=dao-cd08cb04949a`, recorded in
`.env`) predates the directory policy entirely and has **no entry**, so it cannot
appear in the demo at all: the redeploy is not optional.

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
  "3a373ef5…": {
    "name": "Project X",
    "tagline": "The treasury this repository deploys and proves.",
    "about": "…",
    "operatorsLabel": "the liquidity committee",
    "bounds": { "1d221150…": "ADA epoch cap" }
  }
}
```

It carries **display text only** — nothing a client could read from the chain.
Two entries need it for reasons that are worth being explicit about: the DAO's
name (the chain has an id, not a name), and the **bounds' labels** (the chain
stores a bound as a script hash with its own data; that a given hash is "the ADA
epoch cap" is the deployment's own word for it). An entry with no label still
renders, using its id, which is what makes this a label layer rather than a
directory. The boot command writes it from the deployment it just made, so the
two cannot disagree.

### The ADA it parks

A deployment's reference scripts are permanent — every later transaction of that
deployment treats them as part of what it ships — and each one parks
`REF_SCRIPT_COIN = 50 ADA`.

Permanent is a rule the code has to keep, not a fact the chain enforces. A published
script is an ordinary UTxO carrying a `scriptRef`, so a builder handed every UTxO the
payer holds will happily spend the very scripts a later spend needs as reference inputs.
A boot that does that does not fail where it happens: it fails later, at the first
reference-witness spend, and only on the runs whose coin selection picked them — which is
how the demo's flagship came to hold 155 ADA and never rebalance. So a builder gets only
UTxOs without a `scriptRef`, and `just demo-check` asserts that each demo DAO's scripts are
still unspent, because nothing else in the suite notices when they are gone.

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

## Booting it

Two commands, and the same two for preprod — the only difference is which chain
`.env` points at (`INDEXER_URL` blank means preprod; a URL means the devnet, and
the devnet recipes flip that key for you).

| Command | What it does |
|---|---|
| `just demo-boot` | boots the demo: **adopts** whatever of it is already on-chain and deploys only what is missing, leaves it in the state the table above describes, writes the labels file and the deployment record **as each deployment lands**, then reads discovery back off the chain |
| `just demo-check` | proves discovery on its own — one query at the index address, one entry per DAO, each decoding to six fields with a non-empty config hash — and prints a paste-ready summary |
| `just demo` | boot, then prove |

There is no separate preprod recipe, and that is the point: `just demo-boot` with
`INDEXER_URL` blank **is** the preprod path, because the only thing that differs is
which chain the one env seam points at.

The rule the rest of this plan rests on: **every flow is exercised locally first**,
and preprod is a single final run of the same command against the other chain. A
devnet boot is safe to repeat — it is a throwaway chain. A preprod boot is safe
exactly once per deployment the funder can afford, which is why the command reads
the balance first and refuses below its own floor rather than failing halfway
through with a half-deployed DAO.

### Resuming, and two networks in one `.env`

A boot is **resumable**, because a deployment is the expensive part and a run can
stop after it. It finds the DAO by the entry's own asset name (the wallet's seed
transaction), derives the whole deployment from that seed, **verifies every
derived address and hash against the chain**, and adopts the deployment instead
of minting a second one. If a deployment is only half there, it names the
instance or reference script that is missing and stops. The state steps are
idempotent by reading the chain — a spend inside this cap period, a queued
change, a live proposal — so a re-run lands only what is not already true. A run
that stopped after the flagship (its record and labels are written as it lands)
is finished by running the same command again: it adopts the flagship, deploys
the second community, and lands only the steps that are not yet true.

Each network's record and labels are kept **apart**, so a boot on one chain never
destroys the other's:

- the record is written under its network's prefix — `TREASURY_LOCAL_DEVNET_*`
  for a devnet, `TREASURY_PREPROD_*` for preprod, with `SECOND_` before the
  field name for the second community — and `just demo-check` reads the record
  matching the network `INDEXER_URL` points at;
- `ui/src/preprod/daos.json` carries every network's rows, each naming the
  `network` it describes, and a boot rewrites only its own;
- switching between the two is just `INDEXER_URL`: blank for preprod, a URL for
  the devnet (`just demo-boot` fills in the devnet one for you).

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

The demo is the repository's own UI, built with preprod values baked in. In order:

```bash
INDEXER_URL= just demo-boot          # 1. deploy the DAOs, write the labels and the record
just -f ui/Justfile build-preprod    # 2. tsc + vite build -> ui/dist/, static
# 3. host ui/dist wherever static files go
```

Step 1 before step 2, always: the build *imports* `ui/src/preprod/daos.json`, so the
labels are whatever the last boot wrote. A bundle built before the boot it describes
shows unlabelled DAOs — read from the chain, but nameless.

Two build-time variables, and only two — both baked into the bundle, both
therefore public:

| Variable | Value |
|---|---|
| `VITE_BLOCKFROST_URL` | the demo's Demeter Blockfrost port |
| `VITE_BLOCKFROST_KEY` | the demo's key (public by construction, see above) |

Everything else the build derives on its own: the directory address comes from
`blueprint/plutus.json`, so the bundle always matches the contracts it was built
from, and `ui/src/preprod/daos.json` is read unconditionally.

The one seam that does not line up by itself is the env file: the repository
names that port `DEMETER_BLOCKFROST_URL`/`DEMETER_BLOCKFROST_KEY`, and Vite only
exposes `VITE_`-prefixed variables. So `build-preprod` maps the one to the other
and hands them to the build. It exists for the reason every other recipe in this
repository exists: a deployed bundle must not be the devnet one by accident,
because a human forgot to export two variables.

Hosted on GitHub Pages from the repository itself - no second account, no manual
upload:

| | |
|---|---|
| the site | `https://1nickpappas.github.io/DevEx-Hackathon/` |
| the workflow | `.github/workflows/demo-pages.yml` - compiles the contracts, builds the UI on any push to `main` touching `ui/**` or `on-chain/**`, then deploys |
| the two values | repository secrets `VITE_BLOCKFROST_URL` / `VITE_BLOCKFROST_KEY`, so they are not in the repository (they still end up in the bundle - see "A public key" above) |
| the base path | `/<repo>/`, which is why `build-preprod` takes `--base` |

The workflow re-runs when the *blueprint* changes, for a reason worth stating: the
directory address the page queries is derived from `blueprint/plutus.json` at build
time, so a stale blueprint deploys a page that reads an address no deployment ever
used - a page that looks perfect and finds nothing.

Keep the mock reachable: if preprod or the key fails, the pages fall back to the
labelled mock and say which mode they are in. A demo that shows a blank screen
because a rate limit tripped is worse than one that says so.

## Implementation order

Each step ends somewhere observable, so the demo can be handed over at any point.
What is done is marked done, and the acceptance is what "done" meant.

1. **The reader.** *(done)* `ui/src/lib/chain.ts` — one cached Blockfrost fetch,
   no polling, and the index address derived from the blueprint at build time —
   plus `ui/src/lib/dao-read.ts`, which produces the existing `Dao` view model.
   *Acceptance:* with no service running, the landing page lists the deployed
   devnet DAOs; confirmed in a browser, not only in a test.
2. **The provider.** *(done, with one deliberate difference)* The landing page and
   `/dao/:id` read the chain, and the mock is the labelled fallback. The service
   fetch was **not** retired: it stays the local *write* seam, and when no service
   answers while the chain does, the pages say nothing about it — a deployed demo
   must not open on an error box about a service it deliberately does not have.
   *Acceptance:* with the service stopped, both pages show real devnet data; met.
3. **The decoders.** *(done)* `WalletDatum`, `WalletConfig`, `SettingsDatum`,
   `TreasurySettings`, `ProposalDatum`, `VoteDatum`, the period-limit state —
   pure, never-throwing, over datums captured from the live devnet.
   *Acceptance:* 17 unit tests, an accept and a refusal for each, plus a devnet
   test asserting `decoded + skipped === entry count`, so an entry that will not
   decode can never be silently dropped. Met: 21 tests green.
4. **The `IndexDatum` field.** *(done)* `config: PolicyId`, the mint refusing an
   empty one, its Aiken tests, and the deploy passing it. `registry` was not
   needed for any demo flow.
   *Acceptance:* `aiken check` 150 checks, 0 errors; a deployment's mint with the
   six-field datum accepted on the devnet; the DAO page decodes the operators from
   exactly that instance. Met.
5. **The preconfiguration.** *(done locally)* `just demo-boot` deploys the two
   DAOs, leaves the state the table above describes, and writes `daos.json` from
   the deployment that made it; `just demo-check` reads discovery back off the
   chain in one query.
   *Acceptance:* met on the devnet. The **preprod run is the last step and is
   gated on the funder holding the figure the command itself computes** — it
   refuses below it rather than half-deploying.
6. **Tier 2.** *(done)* The builders and the verdict panel: each case is a real spend
   built against the chain as it stands, posted to the node's own evaluator
   (`/utils/txs/evaluate`), and shown with the ledger's answer - the scripts that
   ran, or the one that refused, named by that bound's own label. A refusal is
   never signed and never submitted. Where the demo's operator keys are configured
   at build time, the in-bounds case is *submitted* and reports the landed tx and
   the counter the chain now shows; without them it is evaluated, and the page says
   which mode it is in.
7. **The docs and the host.** *(half)* `just -f ui/Justfile build-preprod` exists
   and is verified — the bundle carries the preprod URL — and the "Is this real?"
   page is rewritten to match what the pages now actually do. Left: a
   judge-facing "how to try this deployment" page, and the deployed URL.
   *Acceptance for the remainder:* the URL works from a fresh browser with no
   local setup.

## The script a judge follows

Two paths, and the first is the one to hand a judge.

**The walkthrough** (`Docs -> Walkthrough`, and the panel on any treasury): the
visitor connects their own wallet, and every step is built and signed **in the
browser** - nothing of ours runs, and nothing of ours pays. Create a treasury
with the demo defaults (1-of-1 operators, a 60 s apply delay, 60 s poll phases),
fund it, put the venue proposal to a poll that closes and applies a governed
change, register and delegate the treasury's own stake credential, then watch
the treasury's page change as each lands. It is real preprod: every step is a
transaction on a public testnet, paid by the visitor's wallet, and the page
links each one. What a visitor needs is testnet ADA - a creation parks
reference-script UTxOs (**~450 tADA**, mostly recoverable), a deposit is a few
tADA, and a poll or a delegation costs fees. The deployment service is a
**local-devnet-only** tool: the published build never points at one.

**The guardrail panel**, below - the money shot, because it puts the ledger's own
refusals on screen. The plan for it:

1. **Open the URL.** No wallet, no setup. The landing page lists the deployed DAOs.
   *Point at:* one query returned them all - that is the directory policy doing it.
2. **Open Project X.** Balance, the six bounds with this period's spend against
   each, the operators and the threshold, the fee terms, the stake state.
   *Point at:* every number is read from the treasury's own UTxO. The ceiling beside
   each bound is the deployment's parameter, which the chain does not carry - a bound
   is a script, and a compiled limit is not data.
3. **Read the proposals.** One live and mid-vote, its tally counted from the vote
   UTxOs; one change queued behind the timelock.
4. **Click "A rebalance inside the caps"** - the panel's first case. The ledger
   accepts it: the wallet script and all six bounds ran, each with its own budget.
   In the deployed bundle the demo's operator keys are configured, so this case is
   also *submitted*, and the counter on the page is re-read from the chain after it.
   *Point at:* the transaction hash, and the counter before -> after.
5. **Click "A payment past the epoch cap"**, then **"A payment to an address the
   deployment never listed"**, then **"A payment signed below the operator floor"**.
   Each is refused, named by the script that refused it, with the node's own
   evaluator message on screen. Nothing is signed and nothing is spent.
   *Point at:* the bounds are the chain's, not the page's - the same builder that is
   accepted in step 4 is refused here by changing one field.
6. **Open the second community.** It appeared in the same single query; it has
   its own caps, its own operators, its own proposals.
7. **Open the docs page** if the reviewer wants the words rather than the
   buttons.

## The whole flow in one run, and the report it leaves

Everything above is per-flow. There is also one command that walks the whole
application in order and writes down what it did:

```bash
just -f off-chain/Justfile e2e     # a local run needs the devnet up
```

It runs, as one sequential test, DAO creation (the Settings instance and the
treasury, with every bound), a governance proposal that passes, the treasury
funding a real venue, and the treasury's own liquidity order - and stops there,
before the scooper. Each step's checks must pass, and every transaction it
submits is recorded:

- `off-chain/.e2e/report.md` - the network, the endpoint, the date, each step in
  order with its check counts, and every transaction hash, linked to an explorer
  when the network is not the local devnet.
- `off-chain/.e2e/report.json` - the same, machine-readable.

**Against preprod it is the same command.** The run takes its network from the
repo's own `.env` seam, so a blank `INDEXER_URL` means preprod (Demeter) and a
funded mnemonic is all it needs. That run *is* the report of record - the honest
version of "create a DAO in the browser", as a CLI and a list of real
transactions. It signs and spends real funds, so it is run deliberately, once,
never by the demo page.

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
