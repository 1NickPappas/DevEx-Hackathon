# Safe (safe.global)

> Primary sources: [docs.safe.global](https://docs.safe.global/home) ·
> [safe-smart-account](https://github.com/safe-global/safe-smart-account) ·
> [safe-global org](https://github.com/safe-global) · [safe.global](https://safe.global/)

## What Safe is

Safe is an open-source, modular **smart account** stack: an audited contract core plus the
tooling and infrastructure to integrate it ([docs.safe.global](https://docs.safe.global/home),
[Safe Infrastructure](https://docs.safe.global/home/safe-core)). Its core primitive is a
**multi-signature account**: a list of *owners* plus a *threshold* (1..N) — once the threshold
of owners has confirmed a transaction, it executes ([Smart Account Concepts](https://docs.safe.global/advanced/smart-account-concepts)).

Accounts are deployed as a minimal **proxy** that delegates to a singleton Safe contract,
so the same core address is reused across networks (Safe Singleton Factory / Safe Proxy
Factory); the L2 variant is `SafeL2` ([Smart Account Overview](https://docs.safe.global/advanced/smart-account-overview)).

## Security model

- **Secure default.** "A threshold of owners must confirm a transaction before execution …
  without trusting any additional contract — for example, a module, guard, or fallback
  handler" ([Overview](https://docs.safe.global/advanced/smart-account-overview)). This is the
  property that makes a bare Safe safe: *who* authorizes is enforced in core.
- **No private key.** A contract account cannot be authenticated by the EVM, so the Safe
  performs its own authentication; signatures are verified in code, supporting EIP-1271 and
  EIP-712, with signature type and encoding handled by the account
  ([Concepts](https://docs.safe.global/advanced/smart-account-concepts), [Glossary](https://docs.safe.global/home/glossary)).
- **Owners are flexible.** An owner may be an EOA, another smart account, or a passkey
  ([Overview](https://docs.safe.global/advanced/smart-account-overview)).
- **Track record.** Audited and tested since 2018, formally verified contracts, "$100B+
  secured", 200+ projects building on it ([Safe Infrastructure](https://docs.safe.global/home/safe-core)).

### Transaction flow

- **Safe transaction** — `execTransaction(to, value, data, operation, …, signatures)`; the
  signatures are checked against owners and threshold, then executed. `operation` is
  `CALL` (0) or `DELEGATECALL` (1).
- **Module transaction** — `execTransactionFromModule(...)` / `…ReturnData(...)`; a module
  can "bypass signature verification logic to execute transactions through a Safe"
  ([Concepts](https://docs.safe.global/advanced/smart-account-concepts)).
- **Batching** — multiple simple calls are combined via the Safe library contracts
  (`MultiSend`) and executed as one transaction ([Overview](https://docs.safe.global/advanced/smart-account-overview)).

## Extended execution: modules

**Safe Modules** are smart-contract extensions that "operate alongside Safe's core
multi-signature mechanism, allowing automated actions or custom transaction logic"
([Safe Modules](https://docs.safe.global/advanced/smart-account-modules)). A module is added
with `enableModule()` by threshold-confirmed owners, and executes through
`execTransactionFromModule`, which **skips the multisig check**. Docs list two core risks:

- Benefits: automation, enhanced security (whitelists, rate limits, spending caps),
  scalability, flexibility.
- Warning: "Safe Modules can be a security risk since they can execute arbitrary
  transactions. … A malicious module can take over a Safe."
- Module management and module logic are security-critical; delegate calls run foreign code
  in the Safe's context (full control).

Shipped modules include [Allowance](https://github.com/safe-global/safe-modules/tree/main/modules/allowances),
[Recovery](https://github.com/safe-global/safe-modules/tree/main/modules/recovery),
[4337](https://github.com/safe-global/safe-modules/tree/main/modules/4337), and
[Passkey](https://github.com/safe-global/safe-modules/tree/main/modules/passkey)
([Overview](https://docs.safe.global/advanced/smart-account-overview),
[safe-modules](https://github.com/safe-global/safe-modules)).

## Extended restriction: guards

**Safe Guards** (contracts ≥ v1.3.0) "make checks before and after a Safe transaction" and
exist to add "restrictions on top of the `n`-out-of-`m` scheme". A guard can inspect every
parameter pre-execution and the final state post-execution
([Safe Guards](https://docs.safe.global/advanced/smart-account-guards)). A module guard
(`setModuleGuard`) constrains module transactions ([setModuleGuard](https://docs.safe.global/reference-smart-account/guards/setModuleGuard)).
Warning: a guard has "full power to block Safe transaction execution", so a broken guard can
DoS the account. Guards cannot *start* transactions — they only veto or admit.

## Safe{Core} SDK

The [Safe SDK](https://docs.safe.global/sdk/overview) abstracts smart-account setup and
operation in four kits ([safe-core-sdk](https://github.com/safe-global/safe-core-sdk)):

| Kit | Purpose |
| --- | --- |
| **Starter Kit** | High-level entry point into a Safe: user operations, multisig transactions, messages |
| **Protocol Kit** | Create/configure accounts, sign and execute transactions, batching, modules, guards |
| **API Kit** | TypeScript client for the Safe Transaction Service (state, history, proposals) |
| **Relay Kit** | Relaying and gas abstraction; integrate ERC-4337 accounts, sponsored / ERC-20 gas ([Relay Kit](https://docs.safe.global/sdk/relay-kit)) |

## ERC-4337 and account abstraction

ERC-4337 adds a `UserOperation` pseudo-transaction, bundled by *Bundlers* into the singleton
`EntryPoint`, which validates and executes it against smart accounts; Paymasters enable paying
gas in ERC-20 or sponsorship ([ERC-4337 overview](https://docs.safe.global/advanced/erc-4337/overview)).
Safe supports 4337 **not in core** but via the
[Safe4337Module](https://github.com/safe-global/safe-modules/blob/main/modules/4337/contracts/Safe4337Module.sol),
enabled as a module *and* fallback handler, limited to the `EntryPoint`; it validates
`validateUserOp` against the Safe owners and executes `executeUserOp`. It requires Safe
**v1.4.1+** ([Safe and ERC-4337](https://docs.safe.global/advanced/erc-4337/4337-safe)).

## Transaction service

The Safe Transaction Service is a **REST API** that indexes executed transactions, on-chain
confirmations, configuration changes, and token transfers per chain; the
[Queue Service](https://docs.safe.global/core-api/safe-queue-service-overview) handles
transaction *proposals*, off-chain signatures, messages, and delegates
([Transaction Service](https://docs.safe.global/core-api/transaction-service-overview),
[safe-transaction-service](https://github.com/safe-global/safe-transaction-service)). The API
Kit is the TypeScript client for it.

## Safe Apps

Safe Apps are third-party web applications that run in the Safe Apps marketplace and interact
with a Safe through the **Safe Apps SDK**; they "aren't owned, controlled, maintained, or
audited by Safe" ([Glossary](https://docs.safe.global/home/glossary),
[safe-apps-sdk](https://github.com/safe-global/safe-apps-sdk)). A Safe App is therefore part of
the *interface layer* — it proposes transactions the owners still sign.

## What Safe does NOT enforce by itself

The core account is **only a threshold gate on who authorizes**. It does not constrain
*what* the authorized signers (or a module) may do:

| Constraint | Enforced by Safe core alone? | Where it can come from |
| --- | --- | --- |
| Who may authorize | **Yes** — owners + threshold | — |
| Which target/function may be called | No | Guard (e.g. Zodiac Scope), module logic |
| How much value/token may leave | No | Allowance/spending-limit module, guard |
| Timelock / review window | No | Delay-style module/modifier |
| Allow-list of dApps/contracts | No | Module, guard, Roles-style modifier |
| Delegate-call protection | No | Guard / module options |

An m-of-n signer can send funds **anywhere, in any amount**, and a module can "execute
arbitrary transactions" or "take over a Safe" — the docs say so explicitly ([modules](https://docs.safe.global/advanced/smart-account-modules),
[glossary](https://docs.safe.global/home/glossary)). Spending limits, timelocks, and whitelists
are described as *added* capabilities, not defaults ([AI agents](https://docs.safe.global/home/ai-overview)).
Everything "bounded" therefore lives in modules and guards — which is exactly the layer Zodiac
provides (see [`zodiac.md`](./zodiac.md)).
