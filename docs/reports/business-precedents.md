# Business precedents — how comparable products earn, and what it means for us

> Primary sources read **10 Dec 2026** (official docs, governance forums, project blogs, DefiLlama).
> DeFi figures are point-in-time DefiLlama snapshots. On DefiLlama, *fees* = gross paid by users,
> *revenue* = the protocol's own cut; that convention is used throughout. Anything marked
> `[ESTIMATE]` or `[INFERENCE]` is ours, not a cited fact.

## 1. Treasury / asset management

**Yearn Finance** — automated yield vaults routing deposits through strategies.
- **Fees:** 20% performance / 2% management historically; after [YIP-69](https://docs.yearn.fi/contributing/governance/yips/yip-69) fees are dynamic, factory vaults charge **10% performance**, single-asset vaults usually no management fee ([yVaults](https://docs.yearn.fi/getting-started/products/yvaults/overview)).
- **Scale:** TVL **$124.69M**, fees $822,605/30d, cumulative fees **$150.41M**, cumulative protocol revenue **$19.18M** ([DefiLlama](https://defillama.com/protocol/yearn-finance)).
- **Lesson:** performance fees ride AUM up *and* down; the protocol's cut is a thin slice (≈4% here) of the yield moved.

**Enzyme** — on-chain vault management; managers define their own fees.
- **Fees:** protocol charges **50 bps on AUM**, **25 bps** if paid in $MLN; managers stack management/performance fees on top ([Protocol Fees](https://docs.enzyme.finance/user-documentation/blue-general-info/protocol-fees)).
- **Scale:** TVL **$61.23M**, revenue $8,879/30d (≈$128K/yr), cumulative $118,624 ([DefiLlama](https://defillama.com/protocol/enzyme-finance)).
- **Lesson:** 25–50 bps of AUM is the market price of *technology*; the manager owns most of the fee stack, and bps only matters with AUM.

**Karpatkey / kpk** — non-custodial DAO treasury manager operating inside the client's own Safe, with permissions scoped by the **Zodiac Roles Modifier** (no custody).
- **Fees:** negotiated per client; visible precedent is the ENS Endowment at **0.5%/yr management, no performance fee** ($221,275 for H1 2026, "about 0.50% annualised", [ENS H1 2026 review](https://discuss.ens.domains/t/kpk-h1-2026-review-for-the-ens-endowment/22358)); its first Gnosis mandate was priced **3% of yield-farming profits in GNO** ([GIP-20](https://forum.gnosis.io/t/gip-20-karpatkey-dao-treasury-management/2233)).
- **Scale:** **$163.05M** across five mandates (Sep 2026) plus ~$218.5M in curated vaults; fee schedule "negotiated per client and not published" ([ChainWatch profile](https://chainwatchdaily.com/companies/kpk), citing kpk's Sept 2026 report).
- **Lesson:** the closest analogue to Blueprint B — bounded, non-custodial management sells as a **fixed % of AUM (≈0.5%)**, and the DAO's constraints (caps, allow-lists, IPS) *are* the product.

**Llama** — DAO service provider: treasury strategy, protocol engineering, analytics.
- **Fees:** fixed annual retainer + KPI bonus; Aave paid **$1.5M/12 months plus $0–500K**, 70% USDC / 30% AAVE ([Llama <> Aave](https://governance.aave.com/t/updated-proposal-llama-aave/9924)).
- **Scale:** Aave, Uniswap, Lido, dYdX, Nouns, Gitcoin; **acquired by River Protocol, Nov 2024** ([announcement](https://www.shreyashariharan.com/llama-is-acquired-by-river-protocol)).
- **Lesson:** services monetise as retainers (not protocol revenue) and exit rather than compound; fine for bootstrapping, weak as a durable business.

**Gauntlet** — DeFi risk parameterisation/simulation, later vault curation.
- **Fees:** fixed annual fee — Compound Year 6 **$450,000** quarterly ([proposal](https://www.comp.xyz/t/compound-x-gauntlet-year-6-renewal/8181)); the 2024 renewal was **$2.3M/yr** ([proposal](https://www.comp.xyz/t/gauntlet-compound-renewal-2024/5661)).
- **Scale:** $125M Series C (Jul 2026, secondary source) and Morpho vault curation ([CoinRadar](https://coinradardaily.com/companies/gauntlet)).
- **Lesson:** expertise prices as a **retainer** (mid-six to low-seven figures per DAO) with few large clients; durable economics moved to *curation* (managing assets, not advising).

**Maple** — institutional on-chain credit marketplace.
- **Fees:** borrower-paid **service fees** (annualised % of outstanding principal), **management fees** (% of gross interest), **strategy fees** (delegate + protocol, capped at 100% in sum) ([Fees](https://docs.maple.finance/technical-resources/protocol-overview/fees)).
- **Scale:** active AUM **$1.09B**, fees $10.23M/30d, protocol revenue $1.54M/30d, cumulative $30.53M ([DefiLlama](https://defillama.com/protocol/maple-finance)).
- **Lesson:** fees on *principal* and *spread* beat fees on AUM, but the protocol captures only ≈15% of gross fees.

## 2. Staking / yield aggregation

**Lido** — dominant liquid-staking protocol.
- **Fees:** **10% of staking rewards**, split node operators / DAO treasury ([Lido help](https://help.lido.fi/en/articles/5230596-what-fee-is-applied-by-lido-what-is-this-used-for)); the operator share is a cost of production, so DAO revenue is the remainder ([DefiLlama methodology](https://defillama.com/protocol/lido)).
- **Scale:** TVL **$14.096B**, fees $37.96M/30d, **DAO revenue $2.16M/30d**, cumulative $175.61M ([DefiLlama](https://defillama.com/protocol/lido)).
- **Lesson:** 10% of rewards is only ≈0.3%/yr of AUM at a 3% staking yield — this model needs *billions*; fee-on-yield is the right shape, scale is the moat.

**Rocket Pool** — decentralised liquid staking with operator bonds.
- **Fees:** one source — the fee charged to rETH holders, **currently 14%, paid to node operators** ([RPIP-003](https://rpips.rocketpool.net/tokenomics-explainers/003-rework-foundation)); Saturn cuts commission to 10% (8 ETH minipools) and **5%** (4 ETH megapools) ([Saturn 1](https://docs.rocketpool.net/upgrades/saturn-1/whats-new.html)).
- **Scale:** TVL **$696.06M**; protocol revenue **$0 until Jun 2026** (minipools pay no protocol cut), then $32,552/30d ([DefiLlama](https://defillama.com/protocol/rocket-pool)).
- **Lesson:** charging the *user* while paying the *operator* can leave the protocol with nothing; decide who gets the fee, not just its size.

**StakeWise** — liquid staking as a vault marketplace.
- **Fees:** **Vault fee 0–100%** set by each operator (DAO charges vault creators/stakers nothing) plus a **5% DAO fee on osETH rewards** ([Fees](https://docs.stakewise.io/docs/fees/intro)).
- **Scale:** TVL **$538.8M**, fees $586,556/30d, **DAO revenue $29,319/30d**, cumulative $2.95M ([DefiLlama](https://defillama.com/protocol/stakewise)).
- **Lesson:** two-sided pricing works (operators price the base, protocol taxes the leverage sleeve) but the 5% take is ≈5% of fees — marketplaces commoditise.

## 3. Protocol-owned liquidity / liquidity-as-a-service

**Olympus Pro** — "bonds-as-a-service": other protocols buy POL through Olympus bonds.
- **Fees:** **flat 3.3% on all bond payouts**, paid to the Olympus treasury ([announcement](https://olympusdao.medium.com/introducing-olympus-pro-d8db3052fca5)).
- **Scale:** **$45M bonded and >$2M revenue in four months** across 40 partners ($850K in Jan 2022 alone); bonds later **discontinued** ([2022 recap](https://olympusdao.medium.com/olympus-pro-in-2022-c21c4fedb2cc), [Botto docs](https://docs.botto.com/details/token-distribution/bonding)).
- **Lesson:** a take on capital formation monetises fast (3.3% of $45M ≈ $1.5M) but is tied to emissions cycles — a one-off, not a base case.

**Tokemak → Auto Finance** — liquidity-as-a-service, now automated LP vaults.
- **Fees:** profit-based fee on Autopool yield, minted as shares to a fee sink ([Token Terminal](https://tokenterminal.com/docs/queries/tt-contracts/tokemak_v2_ethereum)); rebranded $TOKE→$AUTO Feb 2026 ([blog](https://blog.auto.finance/post/toke-to-auto-migration-is-now-live)).
- **Scale:** TVL **$21.78M**, cumulative fees **$6.04M**, but 30d **revenue $50.51** and cumulative protocol revenue $1.29M ([DefiLlama](https://defillama.com/protocol/autofinance)).
- **Lesson:** ≈80% of those fees went to depositors; LaaS needs a *defined retained slice* or it is a cost centre.

**Balancer** — programmable AMM taking a share of LP fees.
- **Fees:** protocol keeps **50% of swap fees (v2)**, cut to **25% (v3)**; yield fees 50% → **10%**; BIP-919 routes **100% of protocol fees to the DAO treasury** ([Protocol Fee Operations](https://docs.balancer.fi/concepts/governance/protocol-fees.html)).
- **Scale:** TVL **$18.15M**, fees $51,353/30d, **revenue $1,472/30d**, cumulative fees $301.86M ([DefiLlama](https://defillama.com/protocol/balancer)).
- **Lesson:** halving the LP/protocol split in v3 shows a commoditised venue's weak pricing power; revenue tracks TVL/volume, which can vanish faster than fee policy adapts.

**Uniswap v2/v3/v4** — the DEX that both taxes LP fees and owns liquidity.
- **Fees:** protocol fee is a fraction of the LP fee — **1/6 (v2)**, **1/4–1/10 (v3, by tier)**, **up to 0.1% of swap amount additive (v4)**; activated across versions Dec 2025 ([Fees](https://developers.uniswap.org/docs/get-started/concepts/fees)). Governance-held POL earns LP fees directly ([UNIfication](https://gov.uniswap.org/t/unification-proposal/25881)).
- **Scale:** ≈**$985M of fees in 2025** (Jan–Oct, ≈$93M/mo) ([The Block](https://www.theblock.co/post/379288/1-billion-2025-fees-uniswap-eyes-governance-shift-protocol-burns)); protocol revenue ≈**$23.15M cumulative**, ≈$4.9M/30d ([Crypto Briefing](https://cryptobriefing.com/uniswap-23m-revenue-fee-switch)); ≈$28.2M Jan–Jul 2026 ([Token Terminal](https://tokenterminal.com/explorer/research-reports/uniswap-after-unification.pdf)).
- **Lesson:** two levers — skim a small slice of venue fees (1/6–1/10) or own the position and keep 100%; the skim is tiny per trade but scales with volume, and POL removes liquidity rent.

## 4. Safe + Zodiac as public goods

**Safe** — smart accounts; free contracts, subscription business.
- **Funding:** contracts/tooling open source; **SafeDAO** governs via the SAFE token with a community-treasury allocation ([tokenomics](https://safe.global/blog/safe-tokenomics)); the **Safe Ecosystem Foundation** funds work by grants/RFPs — Grants Wave 1 ≈$500K to 21 teams, OBRA ≈$1.3M outcomes-based, bug bounty up to $1M, $250K gas credits ([grants](https://safefoundation.org/grants)).
- **Charging:** **Safe{Wallet} Pro** = subscription SaaS: **Starter €189/mo, Business €669/mo, Enterprise custom**, with *onchain policies* a paid feature ([pricing](https://safe.global/pricing)).
- **Lesson:** nobody pays for the multisig primitive; the paid layer is *operations* (workspaces, policies, sponsorship, support), per-seat/per-Safe.

**Zodiac** — the permissions layer on Safe; free contracts, paid SaaS.
- **Public-goods era:** built by **Gnosis Guild** on GnosisDAO grants of **~$2.9M for one year** ([GIP-27](https://forum.gnosis.io/t/gip-27-gnosis-guild-treasury-allocation-to-gnosis-ltd/3429)) plus **$672K/yr for a 3-builder dOrg pod** ([dOrg](https://forum.gnosis.io/t/dorgs-proposal-for-funding-contributions-to-gnosis-zodiac/4193)); Roles/Delay/Scope stayed a free open standard.
- **Today:** **Zodiac Labs GmbH** sells Zodiac SaaS by usage — **Free** ($0; ≤$1M AUM / ≤$100K monthly volume / 3 vaults / 3 policies), **Starter $120/mo** (≤$2M / ≤$200K), **Team $250/mo** (≤$5M / ≤$500K), **Enterprise custom**; explicitly *"no transaction fees, no cut of the value you move — just a flat subscription"*, enforcement stays onchain and the Safe keeps working if the subscription lapses ([pricing](https://www.zodiac.eco/pricing), [FAQ](https://docs.zodiac.eco/guides/faq)).
- **Lesson (decisive for us):** the *permissions engine* is a public good funded by foundations/grants; the *paid* products are the managed service (% of AUM) or hosted tooling (subscription metered by AUM/volume). Nobody charges a licence for "bounded execution".

## 5. Bounded-permissions SaaS on EVM

| Product | What it is | How it charges | Scale |
|---|---|---|---|
| **kpk** | DAO treasury mandates executed through Zodiac Roles inside client Safes | **0.5%/yr of AUM**, negotiated per client | $163.05M mandates + $218.5M curated ([ChainWatch](https://chainwatchdaily.com/companies/kpk)) |
| **Zodiac SaaS** | Hosted policy engine, simulation, execution for Safes | **$0 / $120 / $250 per month**, Enterprise custom | usage-tiered; no public count ([pricing](https://www.zodiac.eco/pricing)) |
| **Safe Pro** | Team workspace + onchain policies on Safe | **€189 / €669 per month**, Enterprise custom | not disclosed ([pricing](https://safe.global/pricing)) |
| **CoW DAO** | Batch-auction DEX; a Safe/Zodiac-native DAO and a kpk client | **2 bps volume, 50% of limit-order surplus, 50% of quote improvement (cap 0.98%)** ([docs](https://docs.cow.fi/governance/fees)) | revenue **$3.17M/30d**, cumulative $51.83M ([DefiLlama](https://defillama.com/protocol/cowswap)) |
| **Coinshift / Parcel** | Safe-based treasury-ops dashboards | flat monthly fee per managed Safe; Coinshift **pivoted away** (Mar 2026, secondary: [Spark](https://www.spark.money/tools/crypto-dao-treasury-comparison)); Parcel/Llama shut down or were acquired ([Llama](https://www.shreyashariharan.com/llama-is-acquired-by-river-protocol)) | n/a |

- **Lesson:** the **execution venue** (CoW, Uniswap, Balancer) captures the largest revenue; the **permissions layer** (Zodiac) is monetised only as a modest subscription or inside a managed-service fee. Treasury-ops SaaS sold purely on top of Safe consolidated rather than compounded.

## Fee-model comparison

| Model | Who pays | Rate seen in the wild | Precedent | At a $5M treasury `[ESTIMATE]` |
|---|---|---|---|---|
| AUM management fee | Treasury | 0.5%/yr (kpk/ENS); 0.25–0.5%/yr (Enzyme) | kpk, Enzyme | **$25K/yr** |
| Performance fee on yield | Yield earned | 10–20% (Yearn); ≤20% pooled (Maple) | Yearn, Maple | **$5K–25K/yr** at 5–25% APY |
| Routed-volume / venue fee | Swap & lend flow | 2 bps (CoW); 1/6–1/10 of venue fee (Uniswap) | CoW, Uniswap | **$1K–10K/yr** `[ESTIMATE]` |
| Staking-reward cut | Staking rewards | 10% of rewards ≈ 0.3%/yr of AUM (Lido); 5–14% (RP/SW) | Lido, StakeWise | **$1K–3K/yr** on a staked sleeve |
| Bonding / POL take | Capital bonded | 3.3% one-off (Olympus Pro) | Olympus Pro | one-off, cyclical |
| Permissions/ops SaaS | Operators | $120–$250/mo (Zodiac); €189–669/mo (Safe Pro) | Zodiac, Safe Pro | **$1.4K–3K/yr** |
| Managed-service retainer | DAO | $450K–$2.3M/yr (Gauntlet); $1.5M/yr (Llama) | Gauntlet, Llama | not viable below ≈$100M AUM |
| Grant / foundation funding | Foundation | $0.67M–$2.9M/yr (Zodiac) | Gnosis Guild, dOrg | funds the build, not the run |

## What transfers to a Cardano bounded-treasury product

**Fits — and at what level.**

1. **AUM management fee, 25–100 bps/yr, with a floor.** Strongest precedent: kpk charges ≈0.5%/yr for exactly our proposition. On a $1–10M treasury a pure bps fee is trivially small (`[ESTIMATE]` $5K–50K/yr), so pair it with a **floor of ~$2K–10K/yr** `[ESTIMATE]` — Gauntlet's retainer, scaled down.
2. **Performance fee on net yield, 10–20%, zero below a benchmark/HWM.** Yearn's and Maple's demonstrated range; kpk/ENS shows a performance fee is optional when the management fee clears the cost base. Best fit for "an operator manages yield": it is zero when the operator adds nothing.
3. **A small take on routed volume, 1–5 bps, or 5–10% of yield.** CoW's volume bps and Uniswap's fraction-of-LP-fee prove a protocol can skim execution without pricing itself out. `[INFERENCE]` Our adapter sits on the DEX/lending path, so the equivalent is a bps charge on DEX orders or a share of LP/lend rewards — only material with volume.
4. **Permissions/ops SaaS, $100–500/mo (≈$1.2K–6K/yr), metered by AUM/volume.** Zodiac's Free/Starter/Team ladder and Safe Pro's €189–669/mo are the templates: flat subscription, *never* a cut of value moved, limits as the monetisation knob, on-chain contracts usable if billing stops. This is the only model that prices the *bounded-permissions* capability itself.
5. **Grant/foundation funding for the core contracts — the realistic first cheque.** Safe and Zodiac were built on multi-year foundation grants (GnosisDAO ≈$2.9M/yr; dOrg $672K/yr) *before* any subscription. Our `settings`/`smart_wallet`/`upgradeability` wiring is the same class of public good.
6. **POL/bonding take-rate, 1–3% one-off — opportunistic only.** Olympus Pro converted 3.3% of bonded capital to real money fast ($45M → >$2M), then died with the emissions cycle.

**Does not transfer.**

1. **Charging for the permissions engine / "bounded execution" itself.** No EVM project does: Zodiac's contracts are free and keep working after cancellation while Safe Pro/Zodiac SaaS charge for *operations around* them. A licence fee on the primitive would break the "your funds stay yours" argument that makes the model sellable.
2. **Deep AUM pricing on tiny treasuries.** 0.5% of $1M is $5K/yr — not a business. Combine a floor, a performance fee, or a grant line; the pure-bps model only works past ≈$100M AUM (why Lido needs billions for the same design).
3. **Staking-reward cuts as core revenue.** 10% of rewards ≈ 0.3%/yr of AUM at a ~3% staking yield; Rocket Pool shows the protocol can be left with *nothing* if the fee goes to operators. Staking is a baseline feature, not the P&L.
4. **Rocket-Pool-style "user pays, operator keeps".** Mis-assigning the fee forced a multi-year tokenomics rework; get the counterparty right up front.
5. **Standalone treasury-ops SaaS with no managed service.** Coinshift's pivot and Parcel/Llama's consolidation show the dashboard business is thin; durable EVM money sat either one layer down (the venue: CoW/Uniswap) or one layer up (the manager: kpk).
6. **A protocol fee switch like Uniswap's / Balancer's.** We do not own a venue, so there is no swap fee to tax; taking 25–50% of someone else's LP fee requires being the venue — a different product with a different cost base.

**Bottom line.** The precedents support a three-part model: a **floor plus 0.5%/yr management fee** on treasury assets, a **10–20% performance fee** on net yield above a benchmark, and a **$100–500/mo metered subscription** for the permissions/ops surface — with the core contracts **grant-funded** as public goods, and the operator's mandate **timelocked and revocable on-chain**: the property that lets a third party charge for operating without custody, exactly as kpk charges ENS.
