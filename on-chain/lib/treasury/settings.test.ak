//// Tests for the treasury settings predicate, and scenario tests for the
//// spend paths the validator actually runs.
////
//// The predicate is asserted directly: a sane policy is admissible; a
//// zero-second delay, a sub-floor delay, a negative fee rate and an
//// out-of-band fee rate are not. The scenario tests below build full
//// transactions - the settings UTxO carrying an inline datum, its
//// continuation, the redeemer, the validity range, the signatories - and call
//// the same library function the validator calls
//// (`contracts_library/settings/reference`), so the fork's deltas are
//// exercised as they run on chain: the timelock lives in the *datum* (there is
//// no delay parameter to read), the predicate gates a *continuation* as well
//// as a hand-built value, and `Close` is refused outright.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability
//// `bounded-treasury`).

use aiken/collection/list
use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{Apply, Close, Propose, SettingsDatum}
use treasury/settings.{
  FeeTerms, TreasurySettings, max_fee_bps, min_apply_delay, validate_datum,
  validate_spend,
}

const vk = #"22222222222222222222222222222222222222222222222222222222"

fn terms(apply_delay: Int) -> TreasurySettings {
  TreasurySettings {
    apply_delay,
    fee: FeeTerms { beneficiary: VerificationKey(vk), rate_bps: 500 },
  }
}

fn sane() -> TreasurySettings {
  terms(min_apply_delay)
}

// ------------------------------------------------------------- the predicate

fn admissible(settings: TreasurySettings) -> Bool {
  let data: Data = settings
  validate_datum(data)
}

test accepts_a_sane_policy() {
  admissible(sane())
}

test accepts_a_longer_delay() {
  admissible(terms(min_apply_delay * 10))
}

test rejects_a_zero_second_delay() {
  !admissible(terms(0))
}

test rejects_a_sub_floor_delay() {
  !admissible(terms(min_apply_delay - 1))
}

test accepts_a_zero_rate() {
  admissible(TreasurySettings { ..sane(), fee: fee(0) })
}

test accepts_the_max_rate() {
  admissible(TreasurySettings { ..sane(), fee: fee(max_fee_bps) })
}

test rejects_a_negative_rate() {
  !admissible(
    TreasurySettings { ..sane(), fee: FeeTerms { ..sane().fee, rate_bps: -1 } },
  )
}

test rejects_an_out_of_band_rate() {
  !admissible(
    TreasurySettings {
      ..sane(),
      fee: FeeTerms { ..sane().fee, rate_bps: max_fee_bps + 1 },
    },
  )
}

/// Closing a settings instance burns its one-shot NFT and permanently bricks
/// every consumer - the wallet's bounds, the upgradeability registry, every
/// forwarder - so the fork refuses it outright. The fixture is a live close
/// (the settings UTxO spent, the NFT burned, `apply_auth` present), so the
/// refusal is the `Close` arm's and not a malformed transaction's.
test close_is_refused_in_a_live_context() fail {
  validate_spend(
    VerificationKey(proposer),
    VerificationKey(applier),
    Some(instance()),
    Close,
    ref(0),
    close_tx(),
  )
}
