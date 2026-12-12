//// The DAO directory: one permanent on-chain entry per deployment, so a client
//// with no off-chain service can find every DAO.
////
//// Every other identifier this project deploys is a *function* of its seed UTxO
//// - the wallet, its bounds, the settings instance, the registry - so no two
//// DAOs share a script hash, and a client cannot ask "which DAOs exist?":
//// there is nothing stable to ask about. An asset-name query still needs the
//// policy first, and the managed Kupo port refuses wildcard patterns outright
//// (`"wildcard patterns are not supported"`), so no indexer can enumerate them
//// either.
////
//// This validator supplies the missing stable handle, and nothing else:
////
//// - A **parameterless** minting policy, so its hash is identical for every
////   deployment. That hash is the one thing a client can hard-code, and the
////   one address it can query: the UTxOs at `Script(this policy)`.
//// - **One entry UTxO per DAO**, at that policy's *own* address, so discovery
////   is a single request with no wildcard, no index service and no key -
////   `GET /addresses/{index_address}/utxos` on any indexer.
//// - An entry is **permanent**: `spend` always fails, so the datum a client
////   reads cannot be replaced or withdrawn after the fact.
////
//// ## What an entry is, and what it is not
////
//// An entry is a *claim* published by a deployment. It names the DAO, its
//// treasury address, and the policies a client needs to enumerate that DAO's
//// proposals and votes. The mint rules make an entry unique, well-formed, and
//// impossible to publish without a treasury deployment in the same transaction
//// - but a parameterless policy *cannot* check that the treasury is this
//// project's wallet script, because that script's hash is a function of the
//// deployment's seed and so is unknowable here. The directory is therefore
//// permissionless by construction: a client that needs certainty verifies the
//// claimed addresses against the chain (that the named treasury holds the
//// `treasury` NFT, that its datum decodes) rather than trusting the entry.
////
//// ## The rules, and why each one exists
////
//// 1. **Exactly one asset** under this policy, quantity exactly `+1`. A second
////    entry, or a burn, cannot ride along in the same transaction.
//// 2. **The name is a spent input's transaction id.** An input can be spent
////    once, ever, so the name is globally unique and can never be re-minted -
////    the one-shot guarantee, without a seed parameter to hang it on.
//// 3. **The token lands at this policy's own address**, in exactly one output,
////    with an inline `IndexDatum` whose `id` is non-empty. An entry is
////    well-formed by construction, and one address lists every one of them.
//// 4. **The transaction mints the `treasury` NFT under the very policy the
////    entry names as its treasury.** So an entry cannot be published without a
////    wallet deployment in the same transaction: the claimed treasury address
////    and the minted treasury NFT are the same script.

use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, Assets, PolicyId, flatten, has_nft_strict, tokens}
use cardano/transaction.{InlineDatum, Output, Transaction}

/// The name of the treasury's own NFT, as `smart_wallet` mints it. Hard-coded
/// because this validator is parameterless: a parameter here would change the
/// policy hash per deployment and defeat the entire point of the directory.
pub const treasury_token_name: AssetName = "treasury"

/// What one entry publishes about one DAO. Every field is something a client
/// cannot work out alone: seed-derived script hashes, and the proposal policy
/// that enumerates that DAO's proposals.
///
/// Script hashes rather than `Address` values, deliberately: an `Address` is a
/// constructor with two credential constructors inside it, so encoding one (and
/// decoding it again in a browser) is hand-rolled Plutus Data on both sides,
/// while a hash is a byte string. The client rebuilds whatever address form it
/// needs - and can sidestep it entirely by enumerating the treasury NFT
/// (`/assets/{treasury}{treasury NFT}/addresses` yields the treasury address).
pub type IndexDatum {
  /// A display label for the DAO. Non-empty: an entry must be identifiable.
  id: ByteArray,
  /// The treasury wallet's script hash. **Verified** by rule 4 below: the
  /// transaction must mint the treasury NFT under exactly this policy.
  treasury: PolicyId,
  /// The proposal validator's hash. Proposals each mint an NFT under it, so
  /// given this, every proposal the DAO has ever made is enumerable by policy.
  proposal_policy: PolicyId,
  /// The vote validator's script hash, where vote UTxOs live.
  vote: PolicyId,
  /// The settings instance's script hash.
  settings: PolicyId,
  /// The **wallet-config** settings instance's script hash. The operators live
  /// in *that* instance and nowhere else: its `current` value is
  /// `WalletConfig { members, threshold }`, and the smart wallet reads it as a
  /// reference input on every spend. A client cannot derive it - the instance is
  /// parameterized by the wallet hash *and* by the bounds effect pinned to the
  /// operator set - which is exactly why the entry has to carry it.
  config: PolicyId,
}

/// Validate the mint of one directory entry.
pub fn validate_mint(policy: PolicyId, self: Transaction) -> Bool {
  let Transaction { inputs, outputs, mint, .. } = self

  // (1) exactly one asset under this policy, and only one: `expect` a
  // single-pair dict, so a second minted name fails the match outright.
  expect [Pair(name, quantity)] = mint |> tokens(policy) |> dict.to_pairs()

  // (2) the name is the transaction id of an input spent here.
  let from_input =
    list.any(inputs, fn(i) { i.output_reference.transaction_id == name })

  // (3) the token lands at this policy's own address, in exactly one output.
  expect [entry] =
    outputs |> list.filter(fn(o) { has_nft_strict(o.value, policy, name) })

  expect
    Output {
      address: Address { payment_credential: Script(entry_script), .. },
      datum: InlineDatum(raw),
      ..
    } = entry

  expect IndexDatum { id, treasury, config, .. } = raw

  and {
    quantity == 1,
    from_input,
    entry_script == policy,
    id != "",
    // The entry must name an operator set: a deployment always has one, and a
    // client that cannot find it cannot show who may move the funds.
    config != "",
    // (4) the treasury NFT is minted under exactly the policy the entry names.
    mints_treasury_nft_for(mint, treasury),
  }
}

/// Does `mint` carry `+1` of the `treasury` NFT under `treasury_policy`?
fn mints_treasury_nft_for(mint: Assets, treasury_policy: PolicyId) -> Bool {
  list.any(
    flatten(mint),
    fn(t) {
      t.1st == treasury_policy && t.2nd == treasury_token_name && t.3rd == 1
    },
  )
}
