//// Treasury settings — the community-set bounds a treasury wallet enforces.
////
//// This is the value carried by the `settings` UTxO; the `treasury_settings`
//// validator commits it behind the library's delayed-apply pattern.
////
//// Blueprint B fork (see `openspec/changes/bounded-liquidity-dao`,
//// capability `bounded-treasury`): the reference `settings` validator accepts
//// any well-formed value. Our predicate rejects the two degenerate policies
//// the spec forbids — a zero-second apply delay and an unbounded spending cap
//// — and keeps the fee terms inside a sane band.

use aiken/collection/list
use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/settings/reference
use contracts_library/settings/types.{Close, SettingsDatum, SpendRedeemer}

/// The smallest timelock a policy may declare (1 hour, in milliseconds).
pub const min_apply_delay: Int = 3_600_000

/// The largest per-epoch cap any asset may declare (1e15 lovelace = 1bn ADA).
pub const max_epoch_cap: Int = 1_000_000_000_000_000

/// The largest fee rate, in basis points (50%).
pub const max_fee_bps: Int = 5_000

/// A per-asset epoch spending cap, keyed on policy id **and** asset name so a
/// multi-token treasury caps each token, not just ADA.
pub type AssetCap {
  policy: PolicyId,
  name: AssetName,
  cap: Int,
}

/// The operator's service-fee terms (capability `service-fees`).
pub type FeeTerms {
  /// Who the fee is paid to; must also appear in `recipients`.
  beneficiary: Credential,
  /// Annual management fee on the treasury's assets, in basis points.
  management_rate_bps: Int,
  /// Share of yield above `benchmark_bps`, in basis points.
  performance_rate_bps: Int,
  /// The yield benchmark below which no performance fee is charged, in bps.
  benchmark_bps: Int,
}

/// The bounds a treasury wallet enforces, read from the settings UTxO.
pub type TreasurySettings {
  /// The timelock applied to the next change (>= `min_apply_delay`).
  apply_delay: Int,
  /// Recipients a spend may pay — the approved venues' script credentials.
  recipients: List<Credential>,
  /// ADA that may leave the treasury within one epoch.
  ada_cap_per_epoch: Int,
  /// Per-asset epoch caps.
  asset_caps: List<AssetCap>,
  /// The operator's service fee.
  fee: FeeTerms,
}

/// Is this proposed policy admissible?
///
/// Rejects a sub-floor apply delay (so a proposal cannot set a zero-second
/// delay), a zero, negative or unbounded cap, an empty recipient allow-list,
/// and out-of-band fee rates.
///
/// > [!WARNING]
/// > A value that is not `TreasurySettings`-shaped **fails the transaction**
/// > rather than returning `False` (same contract as the library's typed
/// > predicate): it cannot be used as a `||` fallback.
pub fn validate_datum(data: Data) -> Bool {
  expect settings: TreasurySettings = data
  and {
    settings.apply_delay >= min_apply_delay,
    settings.ada_cap_per_epoch > 0,
    settings.ada_cap_per_epoch <= max_epoch_cap,
    settings.recipients != [],
    list.all(
      settings.asset_caps,
      fn(cap) { cap.cap > 0 && cap.cap <= max_epoch_cap },
    ),
    settings.fee.management_rate_bps >= 0,
    settings.fee.management_rate_bps <= max_fee_bps,
    settings.fee.performance_rate_bps >= 0,
    settings.fee.performance_rate_bps <= max_fee_bps,
    settings.fee.benchmark_bps >= 0,
  }
}

/// Validate a settings spend, refusing `Close` outright.
///
/// > [!CAUTION]
/// > Closing burns the one-shot NFT and permanently bricks **every** consumer
/// > of the instance — the wallet's bounds, the upgradeability registry, any
/// > forwarder. A treasury's settings instances must outlive their treasury, so
/// > this fork refuses `Close` rather than trusting `apply_auth` to never
/// > approve it.
///
/// The timelock applied to a proposal is the **current** policy's
/// `apply_delay`, which `validate_datum` has already bounded below by
/// `min_apply_delay` (at mint and at every apply), so the community can change
/// the delay over time without ever dropping below the floor.
pub fn validate_spend(
  propose_auth: Credential,
  apply_auth: Credential,
  datum: Option<SettingsDatum>,
  redeemer: SpendRedeemer,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  when redeemer is {
    Close -> fail
    _ ->
      reference.reference_spend(
        propose_auth,
        apply_auth,
        current_delay(datum),
        datum,
        redeemer,
        own_ref,
        self,
        validate_datum,
      )
  }
}

/// The timelock the *current* policy declares. A malformed or sub-floor datum
/// here is corruption, not an attack — `validate_datum` bounded it at mint and
/// at every apply.
fn current_delay(datum: Option<SettingsDatum>) -> Int {
  expect Some(SettingsDatum { current, .. }) = datum
  expect settings: TreasurySettings = current
  expect settings.apply_delay >= min_apply_delay
  settings.apply_delay
}
