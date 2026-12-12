//// Shared fixtures for the venue module's tests.
////
//// `venue.test.ak` exercises each rule in isolation and `lifecycle.test.ak`
//// walks the deployment's end-to-end lifecycle; both build their transactions
//// from the constants and helpers below, so the two suites cannot disagree
//// about the addresses, hashes or output shapes they hand the rules.
////
//// The constants are a deployment's real values — a 28-byte script hash, a
//// 28-byte policy id, a 32-byte transaction id — so every fixture encodes the
//// same way the ledger's would, and a rule that reads a credential or an asset
//// sees exactly the bytes a chain would carry.

use aiken/crypto.{ScriptHash}
use cardano/address.{Script, from_script, from_verification_key}
use cardano/assets.{Assets, PolicyId, from_asset, from_lovelace}
use cardano/transaction.{
  Datum, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  placeholder,
}
use contracts_library/upgradeability/delegate.{Delegated}
use treasury/venue.{
  Dex, PositionDatum, Venue, VenueKind, validate_funding,
  validate_position_spend,
}

/// The adapter: the treasury's script the position UTxOs live at.
pub const adapter: ScriptHash =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

/// The allow-listed venue's `order` script — the only script the treasury pays.
pub const pool: ScriptHash =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

/// The policy that mints the venue's position asset (the LP token).
pub const lp_policy: PolicyId =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

/// The treasury's own wallet script.
pub const wallet: ScriptHash =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

/// A second venue, for the cases that need one that is *not* allow-listed.
pub const other_pool: ScriptHash =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

pub const other_policy: PolicyId =
  #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

/// The operator's verification key — a key address, which no position may reach.
pub const operator: ByteArray =
  #"11111111111111111111111111111111111111111111111111111111"

pub const tx_id: ByteArray =
  #"0000000000000000000000000000000000000000000000000000000000000000"

pub fn ada(amount: Int) -> Assets {
  from_lovelace(amount)
}

pub fn lp(amount: Int) -> Assets {
  from_asset(lp_policy, "LP", amount)
}

pub fn dex(script: ScriptHash, position_policy: PolicyId) -> Venue {
  Venue { script, position_policy, kind: Dex }
}

/// The allow-listed venue.
pub fn venue() -> Venue {
  dex(pool, lp_policy)
}

/// The deployment's allow-list.
pub fn venues() -> List<Venue> {
  [venue()]
}

pub fn at_script(script: ScriptHash, value: Assets, datum: Datum) -> Output {
  Output { address: from_script(script), value, datum, reference_script: None }
}

pub fn at_key(key: ByteArray, value: Assets) -> Output {
  Output {
    address: from_verification_key(key),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

/// The venue's pool output: the treasury's value at the venue.
pub fn pool_output(value: Assets) -> Output {
  at_script(pool, value, NoDatum)
}

/// An adapter output carrying a position, labelled with `venue`.
pub fn position_output(
  value: Assets,
  held: ScriptHash,
  position: PolicyId,
  kind: VenueKind,
) -> Output {
  at_script(
    adapter,
    value,
    InlineDatum(PositionDatum { venue: held, position, kind, opened_at: 1_000 }),
  )
}

/// The position this venue hands back, labelled.
pub fn returned_position() -> Output {
  position_output(lp(100), pool, lp_policy, Dex)
}

/// A wallet output: value coming home to the treasury.
pub fn wallet_output(value: Assets) -> Output {
  at_script(wallet, value, NoDatum)
}

/// The funding rule, run against the deployment's allow-list.
pub fn funding(outputs: List<Output>) -> Bool {
  validate_funding(Transaction { ..placeholder, outputs }, adapter, venues())
}

/// The custody rule, run against the deployment's allow-list.
pub fn custody(outputs: List<Output>, items: Delegated) -> Bool {
  validate_position_spend(
    Transaction { ..placeholder, outputs },
    Script(wallet),
    adapter,
    venues(),
    items,
  )
}

pub fn adapter_input() -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: returned_position(),
  }
}

/// A delegate that saw one adapter UTxO spent and nothing else.
pub fn spends_only() -> Delegated {
  Delegated {
    inputs: [adapter_input()],
    mints: [],
    withdrawals: [],
    certificates: [],
    votes: [],
  }
}
