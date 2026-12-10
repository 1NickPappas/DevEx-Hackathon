//// Treasury settings — the community-set terms a treasury is run under.
////
//// This is the value carried by the `settings` UTxO; the `treasury_settings`
//// validator commits it behind the library's delayed-apply pattern.
////
//// What lives here, and what deliberately does not. The **fee terms** (who is
//// paid, what share) and the **apply delay** are governed values, so they live
//// in the settings datum and change only through `Propose -> apply_delay ->
//// Apply`. The **spending bounds** (recipient allow-list, asset allow-list,
//// epoch caps) are per-instance parameters of the wallet's delegated
//// restriction scripts: a cap is a compile-time parameter, so it cannot be
//// raised without a governed `UpdatePermissions` on the wallet, and there is
//// no window in which the cap is absent. Mirroring them here would be a second
//// source of truth that nothing enforces.
////
//// Blueprint B fork (see `openspec/changes/bounded-liquidity-dao`, capability
//// `bounded-treasury`): the reference `settings` validator accepts any
//// well-formed value and can be closed. Our predicate rejects a sub-floor
//// apply delay and an out-of-band fee rate, and `Close` is refused outright.

use cardano/address.{Credential}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/settings/reference
use contracts_library/settings/types.{Close, SettingsDatum, SpendRedeemer}

/// The smallest timelock a policy may declare (1 minute, in milliseconds).
///
/// This floors the *deployment's* choice, it is not a recommendation: a real
/// treasury should declare hours or days. It is one minute here so that the
/// community's delayed-apply round is demonstrable on a devnet, where chain
/// time tracks wall clock. Raising it is a one-constant change.
pub const min_apply_delay: Int = 60_000

/// The largest fee rate, in basis points (50%).
pub const max_fee_bps: Int = 5_000

/// The treasury's service-fee terms.
pub type FeeTerms {
  /// Who the fee is paid to. The wallet's recipient allow-list must also admit
  /// this credential, so a fee can never leave to one the community has not
  /// approved.
  beneficiary: Credential,
  /// The share of the value the treasury moves that may be charged as a fee, in
  /// basis points. `0` means no fee is ever chargeable. Rates that depend on
  /// realized yield or on a fiat valuation are computed off-chain; this bound
  /// caps their result, and no oracle is consulted on-chain.
  rate_bps: Int,
}

/// The community's terms for the treasury.
pub type TreasurySettings {
  /// The mandatory timelock between proposing a change and applying it.
  apply_delay: Int,
  /// The service-fee terms.
  fee: FeeTerms,
}

/// Whether `data` is an admissible policy. This is the library's
/// `validate_datum` hook: it runs at mint and at every apply, so a policy can
/// never *become* degenerate by being applied.
///
/// > [!CAUTION]
/// > A value that is not `TreasurySettings`-shaped **fails the transaction**
/// > rather than returning `False` (same contract as the library's typed
/// > predicate): it cannot be used as a `||` fallback.
pub fn validate_datum(data: Data) -> Bool {
  expect settings: TreasurySettings = data
  and {
    settings.apply_delay >= min_apply_delay,
    settings.fee.rate_bps >= 0,
    settings.fee.rate_bps <= max_fee_bps,
  }
}

/// Validate a settings spend, refusing `Close` outright.
///
/// > [!CAUTION]
/// > Closing burns the one-shot NFT and permanently bricks **every** consumer
/// > of the instance - the wallet's bounds, the upgradeability registry, any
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
/// here is corruption, not an attack - `validate_datum` bounded it at mint and
/// at every apply.
fn current_delay(datum: Option<SettingsDatum>) -> Int {
  expect Some(SettingsDatum { current, .. }) = datum
  expect settings: TreasurySettings = current
  expect settings.apply_delay >= min_apply_delay
  settings.apply_delay
}
