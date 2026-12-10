# Zodiac (Gnosis Guild)

> Primary sources: [docs.zodiac.eco](https://docs.zodiac.eco/developers) ·
> [Zodiac repo](https://github.com/gnosisguild/zodiac) ·
> [Roles Modifier docs](https://docs.zodiac.eco/developers/roles) ·
> [Delay Modifier docs](https://docs.zodiac.eco/developers/delay)

## What Zodiac is

Zodiac is "a composable design philosophy for DAOs … a collection of tools built according to
an open standard" and "the operating system for onchain organizations": it adds a **permission
layer on top of a Safe** so scoped operators can act *without* the multisig, while owners keep
full control and can revoke at any time ([repo](https://github.com/gnosisguild/zodiac),
[developers](https://docs.zodiac.eco/developers)). Current docs: `docs.zodiac.eco`; legacy:
`zodiac.wiki` ([Roles](https://docs.roles.gnosisguild.org/)). The repo moved to
`zodiaceco/zodiac-deployments`; core contracts (`Module`, `Modifier`, `BaseGuard`) live in
[zodiac-core](https://github.com/zodiaceco/zodiac-core).

It is an **open standard with four roles** ([repo](https://github.com/gnosisguild/zodiac),
[Concepts](https://docs.zodiac.eco/developers/concepts)):

| Role | What it is |
| --- | --- |
| **Avatar** | A programmable account that holds assets and executes — usually a **Safe**. Exposes `IAvatar` (`execTransactionFromModule`, `enableModule`, …). |
| **Module** | A contract enabled by the Avatar that implements decision logic and can tell the Avatar to execute. "The avatar does not check what a module sends." |
| **Modifier** | A contract **between** a module and the Avatar that applies a rule and forwards only what passes (Roles, Delay). It is a module from the Avatar's view. |
| **Guard** | Pre/post checks on every transaction of an Avatar or module (Scope). A guard cannot start a transaction. |

A module with `operation = 1` (delegate call) runs foreign code in the Safe's context and "gives
full control of the Safe" — only allow verified targets ([Concepts](https://docs.zodiac.eco/developers/concepts)).
Deployments are minimal EIP-1167 proxies over audited mastercopies (Module Proxy Factory).

## The tool collection

Verified against the repo's README and each tool's own repository:

### Modifiers (the enforcement engine)

| Tool | What it does |
| --- | --- |
| **[Roles](https://github.com/gnosisguild/zodiac-modifier-roles)** ([docs](https://docs.zodiac.eco/developers/roles)) | Fine-grained, role-based access control: allowed targets, allowed functions, allowed parameters, and whether value/`delegatecall` are permitted. Checks every role-member call onchain and **reverts all others**. |
| **[Delay](https://github.com/gnosisguild/zodiac-modifier-delay)** ([docs](https://docs.zodiac.eco/developers/delay)) | Enforces a time delay between a module initiating a transaction and the Avatar executing it: a review/veto window for owners. |

### Modules (decision logic)

| Tool | What it does |
| --- | --- |
| **[Reality](https://github.com/gnosisguild/zodiac-module-reality)** | Executes based on [Reality.eth](https://reality.eth.link/) oracle outcomes (typically Snapshot proposals). Min bond, cooldown, and answer-expiration are configurable. |
| **[Bridge](https://github.com/zodiaceco/zodiac-module-bridge)** | Lets an address on one chain control an Avatar on another via an Arbitrary Message Bridge. |
| **[Exit](https://github.com/zodiaceco/zodiac-module-exit)** | Redeem a designated token for a relative share of the Avatar's assets (Moloch-style `rageQuit()`). |
| **[Governor](https://github.com/zodiaceco/zodiac-module-oz-governor)** | An opinionated OpenZeppelin Governor wired to control an Avatar via on-chain governance. |
| **[Optimistic Governor](https://docs.outcome.finance/optimistic-governance/what-is-the-optimistic-governor)** (Outcome Finance) | Executes from Snapshot results, governed by UMA's optimistic oracle and off-chain rules. |
| **[Tellor](https://github.com/tellor-io/snapshot-zodiac-module)** (Tellor) | Snapshot-based execution using the Tellor oracle. |
| **[Safe Minion](https://github.com/HausDAO/MinionSummonerV2/blob/main/contracts/SafeMinion.sol)** (DAOhaus) | Moloch v2 proposals drive a Safe. |
| **[Usul](https://github.com/SekerDAO/Usul)** (SekerDAO) | Tokenized DeGov with a time-boxed proposal core and swappable voting contracts. |

### Guards

| Tool | What it does |
| --- | --- |
| **[Scope](https://github.com/gnosisguild/zodiac-guard-scope)** | Limits the addressable contracts/functions the **multisig owners** (or a mod) may call. Delegate-call permission is per address. |
| **[Meta](https://github.com/cardstack/cardstack-meta-guard)** (Cardstack) | Chains multiple guards behind one guard ("multiple checking processes"). |

The Zodiac App (app.zodiac.eco) and the **Constellations** TypeScript SDK author/apply
permissions and wire the contracts ([developers](https://docs.zodiac.eco/developers)).

## Roles: how a policy is enforced

A role is a `bytes32` **role key** + **members** + **targets**; the Roles Modifier checks every
call and reverts everything not permitted ([Roles](https://docs.zodiac.eco/developers/roles),
[Permission model](https://docs.zodiac.eco/developers/roles/permissions)).

- **Clearance per target:** `None` (default, cannot call the target), `Target` (can call every
  function of the target), `Function` (only explicitly listed functions of that target).
- **Configuration verbs:** `allowTarget` (all functions), `scopeTarget` + `allowFunction`
  (specific selector), `scopeFunction(…, conditions)` (parameter tree); `revoke*` to remove.
- **Execution options** per allowed call — a 2-bit matrix of *send value* (ETH) and *delegatecall*.
- **Allowances** are quotas that refill on a schedule (per-token spending limits); **conditions**
  can limit parameters. Wildcards accept every call/parameter "forever — until you revoke it".
- **Versions:** Roles **v2** is current (mastercopy 2.1.1; **2.1.0 has a known vulnerability**);
  v1 is legacy; v3 (slippage `WithinRatio`, priced allowances, expiring memberships, relayed
  transactions, signature scoping) is in development with no deployments yet
  ([Roles](https://docs.zodiac.eco/developers/roles), [Security](https://docs.zodiac.eco/developers/security)).

## Delay: review window

The Delay Modifier "puts a waiting period between a decision and its execution"
([Delay](https://docs.zodiac.eco/developers/delay)):

1. A module calls `execTransactionFromModule`; the transaction is queued and `TransactionAdded` is emitted.
2. A **cooldown** (seconds) runs; the owner can cancel queued txs (`setTxNonce`).
3. After cooldown, **anyone** can call `executeNextTx`; the modifier verifies the hash and forwards to the Safe.
4. An optional **expiration** windows validity; expired transactions never execute.

The queue is strictly **FIFO**, and the Delay only wraps the module path that goes through it —
owners signing directly, or modules enabled directly on the Safe, are not delayed.

## Safe + Zodiac: the combination

Zodiac is designed to sit on a Safe: the Safe is the Avatar (asset holder + ultimate authority),
and Zodiac's modifiers/guards add the bounds Safe's core intentionally lacks (see
[`safe.md`](./safe.md)). The canonical wiring is a **chain of modifiers**
([Concepts](https://docs.zodiac.eco/developers/concepts), [Delay](https://docs.zodiac.eco/developers/delay)):

```text
Safe (owners, threshold)  ──enableModule──▶  Delay Modifier  ──enableModule──▶  Roles Modifier
        ▲                                                                            │
        └────────────────── execTransactionFromModule ◀──── (scoped call) ───────────┘
                    avatar = Safe for both; Roles' target = Delay
```

The result is **bounded, role-scoped operator execution**:

- **Roles** gives a hot key/bot/agent exactly the calls it needs — allow-listed targets,
  selectors, parameter conditions, spend allowances, and an explicit *no-delegatecall /
  no-value* default — so an operator can manage positions at machine speed.
- **Delay** inserts a **timelock/veto window** between the operator's decision and execution,
  which owners (or a guardian) can cancel.
- **Scope** optionally bounds what the **owners themselves** may do, closing the "m-of-n can
  send funds anywhere" gap even for direct multisig transactions.

So an operator gets *active-management speed*, while the owners keep *strict guardrails and
ultimate control* — owners can revoke a permission at any time, and the delay means a
compromised operator key is not instantly drain-the-treasury. This is the direct analogue of
Ethereum's Safe + Zodiac "scoped operator allowances + allow-listed dApps" pattern that inspired
Blueprint B. Caveats ([Concepts](https://docs.zodiac.eco/developers/concepts),
[Permission model](https://docs.zodiac.eco/developers/roles/permissions),
[Scope](https://github.com/gnosisguild/zodiac-guard-scope)): modules bypass the multisig;
delegatecall is full control; a wildcard target accepts every call forever; `approve` without a
spender condition is as powerful as `transfer`; a broken guard can brick the Avatar; Delay's
FIFO head can stall the queue until it expires.

## Mapping to our Cardano blueprint

Our blueprint composes IOG's [contracts-library](https://github.com/input-output-hk/contracts-library)
(beta, unaudited) — `settings` (config registry with `propose_auth`/`apply_auth`, read by
reference input) + `smart_wallet` (allow-listed operator transactions) + `upgradeability`
(registry of logic-script hashes) — with the library's pluggable **`Credential`** authorization
model (a pubkey hash *or* a script hash; script authorizers are satisfied by a withdraw-0 call).
Sources: [`AGENTS.md`](../../AGENTS.md), [`INVESTIGATIONS.md`](../../INVESTIGATIONS.md).

| Zodiac concept (EVM) | Blueprint equivalent (Cardano / contracts-library) |
| --- | --- |
| **Avatar** — Safe holds assets, executes | The DAO/treasury script (Smart wallet acting as fund holder); cardinality of assets is on-chain, not in an EVM account. `[INFERENCE]` |
| **Multisig owners + threshold** | `Credential` owners (`owner`/`delegatee`, `apply_auth`); native script or `smart_wallet` script standing in for a key. Grounded in `INVESTIGATIONS.md §6, §8`. |
| **Roles Modifier** — allowed targets/functions/params + allowances + send/delegate options | `smart_wallet`'s allow-listed operator transactions + `settings` bounds (protocol settings UTxO read via reference input). `[INFERENCE]` |
| **Scope Guard** — limit what the owners themselves may call | `settings` allow-lists/bounds + `Credential` authorizers gating each action. `[INFERENCE]` |
| **Delay Modifier** — queue → cooldown → execute, cancellable | `settings` two-transaction flow: **Propose → wait `apply_delay` → Apply** (the `applyDelay`/validity-window mechanic). Grounded in `INVESTIGATIONS.md §7, §10d`. |
| **Reality / Governor modules** — off-chain signal → on-chain execution | DAO vote → per-option **effect scripts** (withdraw-0, `am_i_the_winner`). Grounded in `INVESTIGATIONS.md §8`. |
| **Modifier chain / composability**; module path | The **`Credential` seam**: consuming contracts state *that* authorization is needed, never *how*; a multisig, DAO, or smart wallet can stand in without the consumer knowing. Grounded in `INVESTIGATIONS.md §6`. |
| **Upgradeability** — logic registry | contracts-library `upgradeability`: registry = a `Map<ScriptHash, ScriptHash>` stored as a settings `current` value, changed through the Settings **Propose → Apply** (thus governed and timelocked). Forced (beacon/repoint) vs opt-in (migration). Grounded in `INVESTIGATIONS.md §11d`. |

Key structural difference to keep in mind: on EVM, Zodiac's enforcement is **call-path
interception** (the module/modifier contract reverts disallowed calls). On Cardano, the
equivalent is **datum/config conformance plus credentials** — `settings` carries the bounds and
allow-lists in a UTxO that validators read by **reference input**, and authorization is a
`Credential` satisfied by a signature or by a withdraw-0 script call. Both yield the same goal:
bounded, role-scoped operator execution + delay/timelock + allow-lists, with the owners holding
the ultimate kill switch. `[INFERENCE]`
