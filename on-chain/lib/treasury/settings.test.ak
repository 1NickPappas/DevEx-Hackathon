//// Unit tests for the treasury settings predicate: a sane policy is
//// admissible; a zero-second delay, a sub-floor delay, a negative fee rate and
//// an out-of-band fee rate are not, and `Close` is refused outright.
//// See `openspec/changes/bounded-liquidity-dao` (capability `bounded-treasury`).

use cardano/address.{VerificationKey}
use cardano/transaction.{OutputReference, placeholder}
use contracts_library/settings/types.{Close}
use treasury/settings.{
  FeeTerms, TreasurySettings, max_fee_bps, min_apply_delay, validate_datum,
  validate_spend,
}

const vk = #"22222222222222222222222222222222222222222222222222222222"

fn fee(rate_bps: Int) -> FeeTerms {
  FeeTerms { beneficiary: VerificationKey(vk), rate_bps }
}

fn sane() -> TreasurySettings {
  TreasurySettings { apply_delay: min_apply_delay, fee: fee(500) }
}

fn admissible(settings: TreasurySettings) -> Bool {
  let data: Data = settings
  validate_datum(data)
}

test accepts_a_sane_policy() {
  admissible(sane())
}

test accepts_a_longer_delay() {
  admissible(TreasurySettings { ..sane(), apply_delay: min_apply_delay * 10 })
}

test rejects_a_zero_second_delay() {
  !admissible(TreasurySettings { ..sane(), apply_delay: 0 })
}

test rejects_a_sub_floor_delay() {
  !admissible(TreasurySettings { ..sane(), apply_delay: min_apply_delay - 1 })
}

test accepts_a_zero_rate() {
  admissible(TreasurySettings { ..sane(), fee: fee(0) })
}

test accepts_the_max_rate() {
  admissible(TreasurySettings { ..sane(), fee: fee(max_fee_bps) })
}

test rejects_a_negative_rate() {
  !admissible(TreasurySettings { ..sane(), fee: fee(-1) })
}

test rejects_an_out_of_band_rate() {
  !admissible(TreasurySettings { ..sane(), fee: fee(max_fee_bps + 1) })
}

/// Closing a settings instance burns its one-shot NFT and permanently bricks
/// every consumer - the wallet's bounds, the upgradeability registry, every
/// forwarder - so the fork refuses it outright.
test close_is_refused() fail {
  let own_ref =
    OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    }
  validate_spend(
    VerificationKey(vk),
    VerificationKey(vk),
    None,
    Close,
    own_ref,
    placeholder,
  )
}
