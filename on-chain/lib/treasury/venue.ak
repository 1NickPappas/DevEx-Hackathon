//// Treasury — DeFi venues: the community's allow-list and the two rules that
//// keep a position inside the treasury's own scripts.
////
//// A *venue* is a DeFi protocol the treasury may supply funds to: a DEX pool,
//// a lending market. Each entry names the venue's script credential — the only
//// script the treasury's value may reach on its way out — and the policy that
//// mints the position the venue hands back (an LP token, a lending receipt).
////
//// The allow-list is a **deployment parameter** of both scripts below, so
//// supporting another pool or another protocol is a governed
//// `UpdatePermissions` on the wallet (the bound) plus a registry repoint (the
//// delegate) — never a migration of the treasury's UTxOs. Two rules, one per
//// direction of the money:
////
//// * [`validate_funding`](#validate_funding) — run as a wallet bound. Funding
////   an allow-listed venue MUST bring that venue's position back to the
////   adapter, labelled. Value leaving the wallet for a venue with no position
////   returning is refused.
//// * [`validate_position_spend`](#validate_position_spend) — run by the
////   adapter's registered delegate. A position UTxO may only move to the
////   treasury's own wallet, back to the adapter, or to an allow-listed venue.
////   **No key address is ever a legal destination**, so no operator can take
////   custody, and an unapproved venue cannot receive treasury value.
////
//// Neither rule consults a price, an oracle or any other off-chain feed: what
//// the treasury may *do* is bounded on-chain, what a position is *worth* is
//// not claimed here.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability
//// `liquidity-adapter`).

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{Credential, Script}
use cardano/assets.{Assets, PolicyId, flatten}
use cardano/transaction.{InlineDatum, Output, Transaction}
use contracts_library/upgradeability/delegate.{Delegated}

/// What a venue is, so a client can render a position without decoding the
/// venue's own datum.
pub type VenueKind {
  Dex
  Lending
}

/// One approved venue.
pub type Venue {
  /// The venue's script credential: the only script the treasury's value may
  /// reach on its way out.
  script: ScriptHash,
  /// The policy that mints the venue's position asset — what must come back to
  /// the adapter.
  position_policy: PolicyId,
  kind: VenueKind,
}

/// The label every adapter position carries.
///
/// The position's *value* already identifies it; this datum makes two
/// positions at one venue distinguishable, and lets a client read what a
/// position is - and which interactions it admits - without knowing the
/// venue's own schema.
pub type PositionDatum {
  venue: ScriptHash,
  position: PolicyId,
  kind: VenueKind,
  opened_at: Int,
}

/// Whether a deployment's allow-list is well formed: every venue has a
/// non-empty position policy, no venue claims the adapter's own hash (which
/// would let the funding rule pass with the treasury's own value), and no
/// venue is listed twice (a duplicate would make the rule's attribution
/// ambiguous).
pub fn venues_valid(venues: List<Venue>, adapter: ScriptHash) -> Bool {
  list.all(
    venues,
    fn(venue) {
      and {
        venue.position_policy != #"",
        venue.script != adapter,
        list.count(venues, fn(other) { other.script == venue.script }) == 1,
      }
    },
  )
}

/// The funding rule, run as a wallet bound on every spend: funding an
/// allow-listed venue MUST return that venue's position to the adapter.
///
/// The rule is conditional on purpose. A spend that touches no venue is
/// unaffected, so this bound composes with the treasury's other bounds and
/// with the governance and staking flows, which never pay a venue.
pub fn validate_funding(
  self: Transaction,
  adapter: ScriptHash,
  venues: List<Venue>,
) -> Bool {
  list.all(
    venues,
    fn(venue) {
      or {
        !pays_venue(self.outputs, venue),
        position_returned(self.outputs, adapter, venue, venues),
      }
    },
  )
}

/// The custody rule, run by the adapter's registered delegate: everything a
/// position transaction produces goes to the treasury's wallet, back to the
/// adapter, or to an allow-listed venue, and every adapter output stays
/// labelled.
///
/// > [!CAUTION]
/// > Every kind `delegated_to` reports must be decided here. The forwarder
/// > admits all five once this script runs, so an ignored kind passes
/// > unchecked: only spends are handled, and the other four are refused.
pub fn validate_position_spend(
  self: Transaction,
  wallet: Credential,
  adapter: ScriptHash,
  venues: List<Venue>,
  items: Delegated,
) -> Bool {
  and {
    items.mints == [],
    items.withdrawals == [],
    items.certificates == [],
    items.votes == [],
    items.inputs != [],
    list.all(
      self.outputs,
      fn(output) { destination_allowed(output, wallet, adapter, venues) },
    ),
    list.all(
      position_outputs(self.outputs, adapter),
      fn(output) { position_label(output, venues) },
    ),
  }
}

fn pays_venue(outputs: List<Output>, venue: Venue) -> Bool {
  list.any(
    outputs,
    fn(output) { output.address.payment_credential == Script(venue.script) },
  )
}

fn position_returned(
  outputs: List<Output>,
  adapter: ScriptHash,
  venue: Venue,
  venues: List<Venue>,
) -> Bool {
  let at_adapter = position_outputs(outputs, adapter)
  expect [_, ..] = at_adapter
  and {
    list.all(at_adapter, fn(output) { position_label(output, venues) }),
    list.any(at_adapter, fn(output) { holds_position(output.value, venue) }),
  }
}

fn position_outputs(outputs: List<Output>, adapter: ScriptHash) -> List<Output> {
  list.filter(
    outputs,
    fn(output) { output.address.payment_credential == Script(adapter) },
  )
}

/// Whether the output's value carries at least one asset minted under the
/// venue's position policy. Structural: it reads the value, never the datum,
/// so it cannot fail the transaction from inside a `list.any`.
fn holds_position(value: Assets, venue: Venue) -> Bool {
  list.any(
    flatten(value),
    fn(entry) {
      let (policy, _name, amount) = entry
      policy == venue.position_policy && amount > 0
    },
  )
}

/// Whether the output's label names an allow-listed venue, with that venue's
/// own position policy. Fails the transaction when the datum is absent, is not
/// inline, or does not decode — an unlabelled adapter output is a rejection,
/// not an exception.
fn position_label(output: Output, venues: List<Venue>) -> Bool {
  expect InlineDatum(data) = output.datum
  expect position: PositionDatum = data
  list.any(
    venues,
    fn(venue) {
      and {
        venue.script == position.venue,
        venue.position_policy == position.position,
        venue.kind == position.kind,
      }
    },
  )
}

/// A position may only leave the treasury for the treasury's own wallet, back
/// to the adapter, or to an allow-listed venue. A key address is never legal.
fn destination_allowed(
  output: Output,
  wallet: Credential,
  adapter: ScriptHash,
  venues: List<Venue>,
) -> Bool {
  let destination = output.address.payment_credential
  if destination == wallet {
    True
  } else {
    when destination is {
      Script(hash) -> or {
          hash == adapter,
          list.any(venues, fn(venue) { venue.script == hash }),
        }
      _ -> False
    }
  }
}
