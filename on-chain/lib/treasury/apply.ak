//// Permissionless settings-lifecycle authorizer (Blueprint B).
////
//// The settings contract's `apply_auth` credential is satisfied by a withdraw-0
//// from whatever script it names. Pointing it at a key turned that key into a
//// gate on applying a voted change: `validate_apply` already enforces the
//// timelock and the exact queued value, so the key could add nothing but the
//// power to stall the change forever by never applying it — and to brick
//// governance outright if the key is lost (design D11). This script replaces
//// that key. Any wallet may then drive the instance's lifecycle, because the
//// only actions that need an authorizer are already gated elsewhere.
////
//// > [!IMPORTANT]
//// > This script decides **who may trigger** an action on a settings instance,
//// > not **what is allowed**. It deliberately re-checks neither the delay nor
//// > the queued value: `validate_apply` is the single source of truth for both,
//// > and this script must never become a second, weaker copy of it that a
//// > future edit could diverge from.
////
//// Why one script answers two moments. The library hands a single
//// `apply_auth` credential to **both** the mint (`validate_mint`, at launch)
//// and the spend (`validate_apply`, at apply). A launch has no settings UTxO
//// to spend yet, so an authorizer that recognised only `Apply` would refuse
//// every launch — and no instance could ever be created. The credential is one
//// `Credential`, so one script must answer for both moments; it answers each
//// narrowly:
////
////  1. **creation** — the transaction is **born** an instance: exactly one
////     output at a script address `s` carrying the one-shot token
////     `(s, settings_token_name)`, that token minted `+1` in this very
////     transaction and held by **no** input. `s` is identified from the output
////     the same way the apply branch identifies it from the inputs: an address
////     whose payment credential is a script hash that also mints the token that
////     very output carries. This is not redundant with `validate_mint`'s seed
////     check — the ledger runs both. It stays as permissionless as apply: a
////     launcher can only spend their own one-shot seed UTxO, so *who may create
////     an instance* is still decided by whoever deploys it.
////  2. **apply** — a self-identified settings UTxO is spent with an `Apply`
////     redeemer.
////
//// Both branches are self-identified, never named: a transaction that mints
//// the token but sends it nowhere, re-mints over a live instance, or spends a
//// non-`Apply` settings UTxO is refused, so the withdraw-0 can never double as
//// a blanket "always approve" authorizer.
////
//// Why no settings-policy parameter: the instance must pin
//// `apply_auth = Script(this_hash)`, so this script's hash is fixed **before**
//// the instance exists. Taking the instance's policy as a parameter would make
//// this script's hash depend on the instance's while the instance's hash
//// depends on this one's — the unsatisfiable cycle `s ← e ← s` task 3.1 hit.
//// As in `bounds_effect`, the instance is therefore found **at run time**,
//// never named here.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability `dao-governance`).

use aiken/collection/list
use cardano/address.{Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId, has_nft_strict, quantity_of}
use cardano/transaction.{Input, Output, OutputReference, Spend, Transaction}
use contracts_library/settings/types.{Apply, SpendRedeemer}

/// Whether this transaction is one the instance's `apply_auth` should approve:
/// the **creation** of a settings instance, or an **apply** on one.
///
/// > [!WARNING]
/// > **Fails the transaction** when a settings UTxO is spent with a redeemer
/// > other than `Apply` (its redeemer is cast with `expect`). A plain absence of
/// > a settings input is not a failure: the creation branch covers the launch.
pub fn authorizes(settings_token_name: AssetName, self: Transaction) -> Bool {
  or {
    creates_settings_instance(self, settings_token_name),
    applies_settings_instance(self, settings_token_name),
  }
}

// ------------------------------------------------------- creation (the launch)

/// Whether the transaction is creating a settings instance: exactly one
/// self-identified settings output, its one-shot token minted `+1` here and
/// held by no input.
///
/// Tying the minted token to the output that **receives** it (not merely to
/// "some token named `settings_token_name`") keeps this about an actual
/// instance creation; requiring that no input already holds the token rules out
/// a re-mint over a live instance.
fn creates_settings_instance(
  self: Transaction,
  settings_token_name: AssetName,
) -> Bool {
  when
    list.filter_map(
      self.outputs,
      fn(output) { settings_output_policy(output, settings_token_name) },
    )
  is {
    [policy] -> and {
        quantity_of(self.mint, policy, settings_token_name) == 1,
        list.all(
          self.inputs,
          fn(input) {
            quantity_of(input.output.value, policy, settings_token_name) == 0
          },
        ),
      }
    _ -> False
  }
}

/// `Some(policy)` when `output` is a settings instance: an output at a script
/// address whose value carries a one-shot token minted under that same script
/// hash.
fn settings_output_policy(
  output: Output,
  settings_token_name: AssetName,
) -> Option<PolicyId> {
  when output.address.payment_credential is {
    Script(s) ->
      if has_nft_strict(output.value, s, settings_token_name) {
        Some(s)
      } else {
        None
      }
    VerificationKey(_) -> None
  }
}

// ------------------------------------------------------------ apply (the change)

/// Whether the transaction applies a self-identified settings instance: it
/// spends a settings UTxO whose `Spend` redeemer is `Apply`.
fn applies_settings_instance(
  self: Transaction,
  settings_token_name: AssetName,
) -> Bool {
  when
    list.find_map(
      self.inputs,
      fn(input) { settings_input_ref(input, settings_token_name) },
    )
  is {
    Some(own_ref) -> is_apply_redeemer(self, own_ref)
    None -> False
  }
}

/// `Some(own_ref)` when `input` is a settings UTxO. Both halves are needed: the
/// credential alone would match any script input, and the token alone would
/// match any UTxO that happens to hold a settings NFT under a policy that is
/// not its own address credential.
fn settings_input_ref(
  input: Input,
  settings_token_name: AssetName,
) -> Option<OutputReference> {
  when input.output.address.payment_credential is {
    Script(s) ->
      if has_nft_strict(input.output.value, s, settings_token_name) {
        Some(input.output_reference)
      } else {
        None
      }
    VerificationKey(_) -> None
  }
}

/// The redeemer recorded for the `Spend` purpose of `own_ref`, if any.
fn spend_redeemer(self: Transaction, own_ref: OutputReference) -> Option<Data> {
  list.find_map(
    self.redeemers,
    fn(pair) {
      when pair is {
        Pair(Spend(ref), data) ->
          if ref == own_ref {
            Some(data)
          } else {
            None
          }
        _ -> None
      }
    },
  )
}

/// Whether the settings input's own redeemer is `Apply` — the reason a bare
/// withdraw-0 cannot stand in for this instance's approval.
///
/// The redeemer is cast with `expect`, so a `Propose` or `Close` **fails the
/// transaction** rather than slipping through.
fn is_apply_redeemer(self: Transaction, own_ref: OutputReference) -> Bool {
  when spend_redeemer(self, own_ref) is {
    Some(redeemer) -> is_apply(redeemer)
    None -> False
  }
}

/// `True` iff `data` decodes as `Apply { .. }`. Any other redeemer fails.
fn is_apply(data: Data) -> Bool {
  expect Apply { .. }: SpendRedeemer = data
  True
}
