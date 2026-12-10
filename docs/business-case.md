# Business case — Bounded Community-Run Liquidity & Yield DAO

> Evidence base: [`reports/business-precedents.md`](reports/business-precedents.md) (how comparable products earn) and
> [`reports/cardano-market.md`](reports/cardano-market.md) (market size, competitors, TAM).
> Scope: [`mvp.md`](mvp.md). Snapshot date for all market figures: **10 Dec 2026**.

## 1. The case in one paragraph

Cardano has **real money to move** (~$187M protocol treasury, ~$95M Intersect-administered budgets, ~$56M stablecoins) and **no boring, bounded way to move it** — AlphaGrowth's *Cardano DeFi Ecosystem Audit* (PRIME Phase 1, Sep 2026) scores *"multisig, smart account and Treasury tooling"* at **43.8/100**, the ecosystem's weakest category. Blueprint B is the missing primitive — a treasury where the community sets on-chain bounds and bounded operators manage yield and liquidity **without custody** — sold as the closest EVM analogue, **kpk (Karpatkey)**: 0.5%/yr to run a DAO's treasury inside the DAO's own account. We monetise the *service*, never the primitive, and the core contracts ship as a public good.

## 2. What we sell (the value, concretely)

| What the customer gets | Why they pay for it |
|---|---|
| **No-custody management** — funds stay in the customer's own `smart_wallet`; the operator has a mandate, not the keys | Removes the "multisig signer drains the treasury" risk that caps the whole category at 43.8 |
| **On-chain bounds** — recipient allow-list, per-epoch caps (ADA **and** per-asset), timelock | The community can prove the limits, not trust a policy document |
| **Speed** — operators rebalance without a per-action vote | DAOs stop being too slow to react to markets |
| **Yield on idle funds** — native staking (liquid, no lockup, no slashing) + DeFi deployment | Idle ADA earns 2–3% nominal by default |
| **Repointable without migration** — governed registry | A DEX/lending upgrade is a vote, not a treasury migration |
| **Revocable mandate** — the DAO can rotate operators and the provider | The customer can leave; that is what makes a fee sellable |

## 3. Who pays, and why now

**Segments, in order of willingness to pay:**

1. **Cardano DAOs and protocols with token treasuries** (Minswap, Liqwid, Indigo, DJED, …) — they hold capital, govern on-chain, and today manage it with *plain multisigs*: no caps, no timelock, no allow-list.
2. **Ecosystem budget holders** — Intersect-administered cohorts (~$95M) already run *custom* treasury contracts; they are the proof that the demand is real, and the product is a cheaper, reusable version of that.
3. **Organisations and companies** (Cardano-native companies, foundations, funds) that hold ADA + stablecoins and want yield without giving up custody.
4. **Later: retail/enterprise treasuries** as Cardano's stablecoin float grows (USDCx alone went 0 → $36M in ten months).

**Why now:** USDCx launched **27 Feb 2026** and stablecoins are now 65% USDCx — a treasury is no longer ADA-only, so per-asset bounds are suddenly necessary. The IOG **ContractsLibrary** (settings / smart_wallet / dao / upgradeability) has matured into reusable primitives, and the on-chain governance treasury itself is live, so "govern a treasury on Cardano" is now a normal thing to do.

## 4. Market, honestly sized

**The good:** there is real capital — a **$401.2M gross TAM** (protocol treasury $187.3M + Intersect budgets $94.7M + stablecoins $55.7M + DeFi TVL $38.5M + ~$25M token treasuries `[Estimate]`), and a **SAM of ≈$100M** after haircuts for capital that is already governed on-chain or already on custom contracts.

**The sobering part:** Cardano DeFi TVL is **$38.45M** and fell from **$133.1M (Q1 2026)**; the ecosystem is shallow (Minswap alone is ~27% of TVL). This is **not** a market you win by taxing flow — it is a market you win by being the **default primitive** before it grows. At 10–50 bps on a $100M SAM the recurring line is **$0.10–0.50M/yr** `[Estimate]`; the upside is optionality on the ecosystem, not today's TVL.

## 5. What the precedents teach

| Model | Rate seen in the wild | Precedent | Fits us? |
|---|---|---|---|
| **AUM management fee** | **0.5%/yr** (kpk/ENS); 25–50 bps (Enzyme) | kpk, Enzyme | **Yes — the core.** kpk is our exact analogue at $163M mandates |
| **Performance fee on yield** | 10–20% above HWM (Yearn, Maple) | Yearn, Maple | **Yes** — zero when the operator adds nothing |
| Routed-volume / venue fee | 2 bps (CoW); 1/6–1/10 of venue fee | CoW, Uniswap | Later — needs volume we do not have yet |
| Staking-reward cut | 10% of rewards ≈ 0.3%/yr of AUM | Lido | Baseline feature, **not** the P&L (needs billions) |
| POL / bonding take | 3.3% one-off | Olympus Pro | Opportunistic only; died with the emissions cycle |
| **Permissions/ops SaaS** | **$120–$250/mo** (Zodiac); €189–669/mo (Safe Pro) | Zodiac, Safe Pro | **Yes** — the only model that prices the *bounded-permissions* surface |
| Managed-service retainer | $0.45–2.3M/yr | Gauntlet, Llama | Not viable below ≈$100M AUM per client |
| Grant funding for the core | $0.67–2.9M/yr | Gnosis Guild, dOrg | **Yes** — the realistic first cheque, as Safe/Zodiac did |

**Two decisive lessons.** (1) **Nobody charges for the primitive** — Zodiac's contracts are free and keep working after cancellation; Safe Pro and Zodiac SaaS charge for *operations around* them. (2) **A pure bps fee is not a business on small treasuries** (0.5% of $1M = $5K/yr), so pair it with a **floor** and a performance fee.

## 6. Business model

**Three parts, matching the precedents:**

1. **Management fee — 0.5%/yr of treasury AUM, floor $5K/yr.** The kpk/ENS precedent, priced for a small market.
2. **Performance fee — 15% of net yield above a benchmark (HWM).** Yearn's shape; aligns the operator with the treasury.
3. **Operations SaaS — $150–500/mo** for the hosted permissions/ops surface (simulation, allow-list management, reporting). Zodiac's ladder, **never** a cut of value moved.

**And the core is a public good.** The `settings`/`smart_wallet`/`dao`/`upgradeability` wiring ships open-source, funded by **grants** (the Safe/Zodiac path: GnosisDAO funded Zodiac at ≈$2.9M/yr before any subscription) — which is also how we win the primitive.

**Explicitly rejected:** a licence fee on bounded execution; deep bps on tiny treasuries; staking cuts as core revenue; a venue fee switch (we own no venue).

## 7. Revenue scenarios

Assumes 0.5%/yr management (floored), 15% performance on a 3% gross yield (≈0.45% of AUM), $150/mo SaaS. `[Estimate]`

| Stage | Clients | AUM | Management | Performance | SaaS | **Recurring/yr** |
|---|---|---|---|---|---|---|
| **Pilot (Y1)** | 3 | $5M | $25K | $22.5K | $5.4K | **≈$53K** |
| **Early (Y2)** | 10 | $30M | $150K | $135K | $18K | **≈$303K** |
| **Scale (Y3)** | 20 | $100M (full SAM) | $500K | $450K | $36K | **≈$986K** |

Plus **grant funding** for the core (target $250K–1M/yr `[Estimate]`) while the recurring line builds. Honest read: a **~$1M/yr business at full SAM penetration today**, with the real upside being that the same product scales with Cardano's treasury and stablecoin growth — and that the *primitive* becomes the default.

## 8. Go-to-market

1. **Land one pilot DAO** (a protocol treasury or an Intersect-funded cohort): deploy the four contracts, run one governed rebalance, publish the addresses. The deliverable is a *reference deployment*, not a slide.
2. **Turn the pilot into the template** — a one-command deploy + a published security model; the 43.8 category has no packaged answer.
3. **Sell the mandate, not the code** — the pitch is kpk's: "your treasury, your keys, our operators, on-chain limits you wrote."
4. **Publish the primitive** — open-source core + a grant application (Intersect / Catalyst / the contracts-library ecosystem) to fund it.
5. **Expand the adapter** — one DEX leg (Minswap V2) and one lending leg first; each new venue is a config change, not new code.

## 9. Competition and moat

| Competitor | What it is | Why we differ |
|---|---|---|
| **Mesh Multisig** | Free open-source M-of-N Cardano treasury wallet | A signer set, not a *bounded* mandate: no per-asset caps, no allow-list, no timelock, no yield mandate |
| **Intersect / Sundae Labs treasury contracts** | Audited treasury for ecosystem budgets | Purpose-built, not reusable or general; we are the packaged, DAO-facing version |
| **IOG ContractsLibrary** | The building blocks we compose | We assemble them into a product + a managed service; we do not compete with the library |
| **Clarity / Summon Vaults** | DAO tooling / intent-based treasuries | No packaged on-chain bounds + managed execution |
| **Do nothing (plain multisig)** | The status quo, rated 43.8 | The whole point |

**Moat:** the assembled, audited-shaped product + the operator mandate + the deployed reference + the venue adapters. Not the contracts (public good) and not the bounds idea (well known) — the *packaging and the trust*.

## 10. Risks

| Risk | Mitigation |
|---|---|
| **Tiny, shrinking market** ($38M TVL, down from $133M) | Price for a floor, fund the core with grants, and sell the primitive before the market grows |
| **Beta, unaudited dependency** (contracts-library "ready-to-audit") | Pin versions, scope an audit, start with small pilot AUM |
| **A free competitor** (Mesh multisig) | Compete on *bounds + mandate + yield*, which a multisig does not express |
| **Fee resistance on small treasuries** | Floor + performance fee + SaaS; never a cut of value moved |
| **Operator trust** | Revocable on-chain mandate; caps + allow-list mean the operator *cannot* misallocate |
| **Cardano DeFi depth** | Venue-agnostic adapter: new venues are config, and staking yield works with zero DeFi |

## 11. What this implies for the build

The MVP must ship a **monetisation path**, not just the bounds. Concretely (see the OpenSpec change `bounded-liquidity-dao`):

- a **`service-fees` capability** — a governed, capped, allow-listed service fee (management + performance) charged to a beneficiary;
- **multi-tenant deployment** — each client gets its own instance;
- a **revocable operator mandate** — the DAO can rotate operators and the provider;
- the **core stays a public good** — no licence on the primitive.
