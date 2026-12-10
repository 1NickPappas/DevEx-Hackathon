# Cardano DeFi venues for Blueprint B

Scope: the DEX / lending venues a **Plutus-script treasury** (`smart_wallet` UTxO) could supply to, and
whether that is possible *from a script*, on **preprod**. Sources checked 2026-12-10; `[INFERENCE]` marks
deductions not stated verbatim by a source.

**Naming note.** No live Cardano protocol called *Surlend* is listed by DefiLlama's Cardano lending set
(11 protocols) or cardano.org's app directory; the Cardano pooled lender in that name family is
**Surf Lending** (ex-*Flow Lending*, by Flow Labs). *Suilend* is a different protocol on Sui. This report
treats **Surf Lending** as the intended "Surlend" venue.

## Comparison

| Venue | Model | Position held as | Script can supply / hold? | Published on-chain refs | Preprod? | Fees / APY / key risk |
|---|---|---|---|---|---|---|
| **SundaeSwap V3** (+V4) | Batched constant-product AMM, permissioned "scoopers" | LP tokens (native asset) | **Yes, first-class**: order `owner` is a `MultisigScript` with a `Script` branch; `destination` is `Address`+`Datum` | CIP-57 `plutus.json`; audit §3.b hashes; deployed order address only via Tx3 registry | **No** — SDK/registry profiles are `preview` + `mainnet` | Pool bid/ask fee per 10k + protocol fee ≤ `max_protocol_fee`; risk: order liveness (must be scooped) |
| **Minswap V2** (V1 legacy) | Batched constant-product AMM, whitelisted batchers | LP tokens (`f5808c2c…` policy) | **Yes**: order `canceller` "can be PubKey or **Script**"; `success_receiver_datum`/`refund_receiver_datum` | Hashes + ref-script UTxOs for **preprod and mainnet** in repo/SDK | **Yes** (documented `deployed/preprod/references.json`) | Base fee 0.05–20% (typ. 0.3%) + batcher fee; risk: batcher must include your order |
| **FluidTokens** V4 | P2P loans + lender pools (static/dynamic), bonds as NFTs | Lender / borrower **bond NFT** | **Yes, explicitly**: pool "owned by a single user (can be wallet or **script**)"; "lender bond can have datum to be compatible with PlutusV2 scripts" | CIP-57 blueprint hashes; **no** published mainnet addresses (docs "Developers" = coming soon) | Not documented `[INFERENCE]` mainnet-only | Lender-set APR (docs example 4% base, +2%/month perpetual); 10% liquidation penalty; risk: no public API/SDK |
| **Surf Lending** | Isolated pooled lending, jump-rate, perpetual loans | **fToken** (native asset, pool share) | **Likely yes** — fTokens are native assets and withdrawals are queued orders `[INFERENCE]` | No blueprint/addresses published; source repo linked from docs returns 404 (observed 2026-12-10) | Yes — "V2 public testnet" docs | 1% opening fee, 20% of interest to stakers, 15% liquidation; borrow APR 5%→25% at high utilisation |
| **Lenfi** | Peer-to-pool + P2P, NFT-identified pools | Pool NFT, borrower NFT, liquidity token | **Plausible but undocumented** `[INFERENCE]` | `src/validators.json` hashes + `deployedValidators.json` per-validator deployment refs | Not documented `[INFERENCE]` mainnet-only | 1.5 ADA pool fee/interaction, 1–2% of interest, 2.5% liquidation; ~$88k TVL (Dec 2026) |

## SundaeSwap

- **What**: constant-product AMM with a stableswap variant; orders are escrowed then executed in batches by
  allow-listed scoopers ([contracts repo](https://github.com/SundaeSwap-finance/sundae-contracts),
  [V3 spec](https://cdn.sundaeswap.finance/SundaeV3.pdf)). V3 contracts are Aiken/Plutus V2; the app also
  runs V4 pools (SDK `Contract.v4.ts`).
- **Contract model**: a liquidity action is literally "send value to the order script address with an
  `OrderDatum`", then a scooper spends it against a pool
  ([`lib/types/order.ak`](https://github.com/SundaeSwap-finance/sundae-contracts/blob/main/lib/types/order.ak)):
  `OrderDatum { pool_ident, owner, max_protocol_fee, destination, details, extension }`, where
  `details` ∈ `Swap | Deposit{assets:(a,b)} | Withdrawal{amount} | Donation | Record | Strategy`.
  `Deposit` offers "at most two quantities … resulting in LP tokens paid to the output"; `Withdrawal` burns LP.
- **Can a script hold a position? Yes — this is a designed feature.**
  - `owner: MultisigScript` includes `Script { script_hash }`
    ([`Contract.v3.ts`](https://github.com/SundaeSwap-finance/sundae-sdk/blob/main/packages/core/src/DatumBuilders/ContractTypes/Contract.v3.ts)).
  - `order.ak` header: "we use sundae.multisig, which allows multisig orders, or even orders that can be
    'cancelled' by a script!"
  - `Destination.Fixed { address, datum }` — the spec says the datum exists so results can compose with other
    protocols, "such as paying the results of a swap back to a treasury contract"; `Destination::Self` returns
    the result "to the exact same address and datum it came from".
  - Whitepaper: because of `MultisigScript`, "DAOs and protocols can create orders against the Sundae protocol
    while also being able to cancel those orders safely", with funds returned to the protocol's treasury.
- **Documented hashes**: the [CIP-57 `plutus.json`](https://github.com/SundaeSwap-finance/sundae-contracts/blob/main/plutus.json)
  lists `settings` `6d9d7aca…`, `pool` `e0302560…`, `order` `fa6a58bb…`, `pool_stake` `4399813d…`,
  `manage` `e0fccbbf…`; the [V3 audit §3.b](https://cdn.sundaeswap.finance/audits/sundae-v3.pdf) prints the same
  seven launch hashes plus `protocol_boot_utxo`. **Caveat**: `order` and `pool` are parameterized
  (`order(stake_script_hash)`, `pool(settings_policy_id)`), so the deployed credential must be derived with
  parameters; the canonical per-network order address lives in the
  [Tx3 registry config](https://tx3.land/protocol/SundaeSwap-finance/sundae-v3) (preview/mainnet only).
- **Fees / risks**: per-pool `bidFeesPer_10Thousand` / `askFeesPer_10Thousand` in the `PoolDatum`, protocol fee
  bounded by the order's `max_protocol_fee`, plus settings-level `baseFee`/`simpleFee`/`strategyFee`
  ([`pool.ak`](https://github.com/SundaeSwap-finance/sundae-contracts/blob/main/validators/pool.ak),
  [spec](https://cdn.sundaeswap.finance/SundaeV3.pdf)); listed pools charge roughly 0.03–0.3% on
  [app.sundae.fi](https://app.sundae.fi/liquidity). LP APY is volume-driven and volatile (single-digit % in
  blue-chip pools, higher in incentives-heavy ones) `[INFERENCE]`. Risks: scooping liveness (an unexecuted order
  just sits there until cancelled by `owner`), min-ADA deposits per order, ~2–3 ADA order overhead.

## Minswap

- **What**: constant-product AMM V2 with batching; each user action is an "Order" UTxO that a **whitelisted
  batcher** applies to a pool ([spec](https://github.com/minswap/minswap-dex-v2/blob/main/amm-v2-docs/amm-v2-specs.md)).
  V1 remains live for legacy pairs (some memecoins still route there) `[INFERENCE]`.
- **Contract model**: five validators (order, pool, factory, authen minting policy, expired-order cancel) +
  batching/expiry stake scripts. A supply action = pay value to the order enterprise address with an
  `OrderDatum` whose `step` is `Deposit` (or `ZapOut`/`Withdraw` for exits).
- **Can a script hold a position? Yes.**
  - Spec: the order "can only be applied to the liquidity pool by Batcher or cancelled by User's payment
    signature / **Script Owner Representation (in case Owner is a Smart Contract)**"; `canceller` is "the
    address's payment credential … can by PubKey or **Script**" (4 authorization modes incl. `SpendScript`,
    `WithdrawScript`, `MintScript`).
  - `success_receiver_datum` / `refund_receiver_datum`, and "If sender is a script address, the output have to
    attach the defined datum" — i.e. LP tokens can come back to a script address under a datum the DAO controls.
- **Documented hashes** (mainnet, from the [README](https://github.com/minswap/minswap-dex-v2) and
  [SDK constants](https://github.com/minswap/sdk/blob/main/src/types/constants.ts)): order `c3e28c36…`,
  pool `ea07b733…`, factory `7bc5fbd4…`, global setting = LP policy `f5808c2c…`; order enterprise address
  `addr1w8p79rpk…`. **Preprod**: order `da952546…`, pool `d6ba9b75…`, LP policy `d6aae205…`, with reference
  UTxOs in [`deployed/preprod/references.json`](https://github.com/minswap/minswap-dex-v2/blob/main/deployed/preprod/references.json).
  Aiken CIP-57 blueprint in [`plutus.json`](https://github.com/minswap/minswap-dex-v2/blob/main/plutus.json);
  build with parameters via `src/build-plutus.ts` (so a local Yaci deployment is possible).
- **Fees / risks**: base fee numerator 5–2000 (=0.05–20%, default 0.3%) with a 16.6–50% fee-sharing cut;
  batcher fee ≤ `max_batcher_fee`; no deposit/withdraw fee beyond tx cost. APY is volume-driven and volatile
  `[INFERENCE]`. Risks: batcher whitelist + liveness (orders can expire, then anyone cancels and refunds to
  `refund_receiver`), datum-hash coupling, LP token accounting per pool.

## FluidTokens

- **What**: Cardano lending with **peer-to-peer** loans plus **lender liquidity pools** (static and dynamic),
  and NFT bonds representing positions ([repo](https://github.com/FluidTokens/ft-cardano-loans-v4),
  [docs](https://docs.fluidtokens.com/cardano/lending)). Contracts are Aiken, **Plutus V3**.
- **Contract model**: pools, requests, loans and repayments are each identified by a unique NFT; lender and
  borrower positions are **bond NFTs** that can be transferred/sold; repayments are paid to the lender's address
  with a specified datum. Validators: `pool_manager`, `lender_manager`, `loan`, `bond`, `asset_manager`,
  `collateral`-adjacent actions, `oracle`, `dutch_auction`.
- **Can a script lend? Yes — documented.** Repo README: "Static lending pools: owned by a single user (**can be
  wallet or script**)"; "Native multisig wallet support"; "**Lender bond can have datum to be compatible with
  PlutusV2 scripts**"; a loan request "can be accepted if the lender is a specific user (wallet or script)".
  That is the cleanest script-lending story of the four.
- **Documented refs**: blueprint hashes only — `bond.mint` `eeb52c51…`, `asset_manager` `7a9171c5…`,
  `general_spend` `27c3a2fc…`, `lender_manager` `f8c92c6f…`. No mainnet script addresses / API in public docs
  ("Developers → Coming Soon"), and no public testnet; you must take addresses from the app team `[INFERENCE]`.
- **Fees / APY**: lender sets APR (docs example 4% base; perpetual loans add +2%/month); liquidation penalty 10%
  (5% lender / 5% platform); minimum fees per asset (1 USDM/USDA/USDCx, 5 ADA). LTV 66% / liquidation threshold
  80% for USDM, USDA, USDCx, iUSD, SNEK, FLDT. Risks: manual/keeper liquidations, oracle dependence, contract
  version churn (V3 app vs V4 repo), no published integration path.

## Surf Lending ("Surlend") and Lenfi

- **Surf**: isolated pooled lending; supplying mints **fTokens** that track your share
  ([docs](https://docs.surflending.org/surf-mainnet-protocol/3.-supplying-assets)), borrow against CNT collateral,
  perpetual loans, withdrawals settle through an order queue. Fees: 1% opening, 20% of interest to stakers, 15%
  liquidation, no deposit/withdraw fee; borrow APR 5% base rising to 25% past 90% utilisation
  ([fees](https://docs.surflending.org/surf-mainnet-protocol/6.-fee-structure),
  [rates](https://docs.surflending.org/surf-mainnet-protocol/8.-interest-rate-model)). A script *should* be able
  to hold fTokens and drive supply/withdraw, but there is no blueprint, no address list, and the linked source
  repo (`flow-lending/flow-lending-smart-contracts`) currently 404s — integration risk is high `[INFERENCE]`.
- **Lenfi**: peer-to-pool + P2P; pools and borrower positions are NFTs, a Pool Manager NFT controls the pool's
  stake certificates ([docs](https://lenfi.gitbook.io/docs/liquidity-pools/pool-manager-nft)); interest is a
  utilisation curve with base 3%, optimal utilisation 45%
  ([interest](https://lenfi.gitbook.io/docs/liquidity-pools/interest-rate)); fees 1.5 ADA per interaction,
  1–2% of interest, 2.5% liquidation ([fees](https://lenfi.gitbook.io/docs/liquidity-pools/protocol-fees)).
  The [contracts repo](https://github.com/lenfiLabs/lenfi-smart-contracts) publishes per-validator hashes
  (`nft_pool` `ef9764ef…`, `nft_borrower` `601b31eb…`, `pool` `4f0ea56a…`, `collateral` `c7e01eda…`) and a
  `deployedValidators.json` of deployment refs. Low TVL (~$88k, DefiLlama) and no explicit script-supplier
  documentation → not an MVP candidate.

## Recommendation for the hackathon MVP (preprod)

**Primary: Minswap V2 on preprod.** It is the only listed venue with (a) a *documented* preprod deployment including reference-script UTxOs, (b) published script hashes **and** a CIP-57 blueprint, (c) an order datum that explicitly supports a **script owner/canceller** and a **datum-bearing success receiver** — exactly what the `smart_wallet` adapter needs — and (d) open-source contracts you can re-deploy to Yaci for M2 if the hosted batcher is idle. The adapter transaction is: wallet UTxO → order script with a `Deposit` order (`success_receiver` = adapter/treasury script + our datum) → batcher scoops → the LP-token UTxO lands back at our script.

**Secondary / stretch: SundaeSwap V3 on preview.** Its datum is the most expressive (`MultisigScript` owner with a `Script` branch, `Destination::Self`, per-order `max_protocol_fee`), but there is **no preprod deployment**: the SDK and the Tx3 profiles ship `preview` + `mainnet`. Use it only if the team accepts preview for the demo, or deploy the V3 order/pool scripts yourself against a settings UTxO on Yaci.

**Lending leg**: pick **FluidTokens** if you can get addresses from the team — it is the only lender whose docs state that both the pool owner and the lender bond may be a **script** with a datum. **Surf** is the better product (2nd-largest Cardano lender by TVL) but publishes no contracts to integrate against; **Lenfi** is too small and too undocumented for a one-week MVP.

## Multi-token (ADA + native tokens) handling

- Cardano values are multi-asset at the ledger level, so **one `smart_wallet` UTxO can hold ADA + USDCx + USDM +
  DJED**; every venue above prices fees/min-UTxO in ADA, so keep a lovelace buffer per position.
- Both DEX order datums are **pair-scoped**: Sundae `Deposit{assets:(a,b)}` and Minswap `Deposit` take exactly
  two assets, so the adapter must select a pool the treasury actually holds (USDM/USDCx, USDM/DJED, ADA/USDM …;
  USDCx launched Feb 2026 and USDM/DJED/USDA/iUSD are the native stablecoins —
  [cardano.org/stablecoins](https://cardano.org/stablecoins)).
- **One UTxO per position.** An order consumes its UTxO and returns LP tokens to a script output; two positions
  returning to the same script address with the same datum would be merged/ambiguous. Tag each position with a
  unique NFT or a distinct datum field, and let the adapter script validate the round-trip (LP in, LP out).
- The treasury's per-asset epoch cap (our `smart_wallet` fork) must therefore key on **policy id + asset name**,
  and the recipient allow-list on the **venue script credential** — not on a wallet address.
