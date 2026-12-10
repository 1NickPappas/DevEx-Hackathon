//// Unit tests for the treasury settings predicate: a sane policy is
//// admissible; a zero-second delay, an unbounded cap, an empty allow-list and
//// out-of-band fee rates are not.
//// See `openspec/changes/bounded-liquidity-dao` (capability `bounded-treasury`).

use cardano/address.{VerificationKey}
use cardano/transaction.{OutputReference, placeholder}
use contracts_library/settings/types.{Close}
use treasury/settings.{
  AssetCap, FeeTerms, TreasurySettings, max_epoch_cap, min_apply_delay,
  validate_datum, validate_spend,
}

const vk = #"22222222222222222222222222222222222222222222222222222222"

const usdcx = #"00000000000000000000000000000000000000000000000000000000"

fn fee() -> FeeTerms {
  FeeTerms {
    beneficiary: VerificationKey(vk),
    management_rate_bps: 50,
    performance_rate_bps: 1_500,
    benchmark_bps: 300,
  }
}

fn sane() -> TreasurySettings {
  TreasurySettings {
    apply_delay: min_apply_delay,
    recipients: [VerificationKey(vk)],
    ada_cap_per_epoch: 50_000_000_000,
    asset_caps: [AssetCap { policy: usdcx, name: "USDCx", cap: 10_000_000 }],
    fee: fee(),
  }
}

fn admissible(settings: TreasurySettings) -> Bool {
  let data: Data = settings
  validate_datum(data)
}

test accepts_a_sane_policy() {
  admissible(sane())
}

test rejects_a_zero_second_delay() {
  !admissible(TreasurySettings { ..sane(), apply_delay: 0 })
}

test rejects_a_sub_floor_delay() {
  !admissible(TreasurySettings { ..sane(), apply_delay: min_apply_delay - 1 })
}

test rejects_a_zero_ada_cap() {
  !admissible(TreasurySettings { ..sane(), ada_cap_per_epoch: 0 })
}

test rejects_an_unbounded_ada_cap() {
  !admissible(TreasurySettings { ..sane(), ada_cap_per_epoch: max_epoch_cap + 1 })
}

test rejects_an_unbounded_asset_cap() {
  !admissible(
    TreasurySettings {
      ..sane(),
      asset_caps: [
        AssetCap { policy: usdcx, name: "USDCx", cap: max_epoch_cap + 1 },
      ],
    },
  )
}

test rejects_a_zero_asset_cap() {
  !admissible(
    TreasurySettings {
      ..sane(),
      asset_caps: [AssetCap { policy: usdcx, name: "USDCx", cap: 0 }],
    },
  )
}

test rejects_an_empty_allow_list() {
  !admissible(TreasurySettings { ..sane(), recipients: [] })
}

test rejects_an_out_of_band_fee() {
  !admissible(
    TreasurySettings {
      ..sane(),
      fee: FeeTerms {
        beneficiary: VerificationKey(vk),
        management_rate_bps: 6_000,
        performance_rate_bps: 1_500,
        benchmark_bps: 300,
      },
    },
  )
}

/// Closing a settings instance burns its one-shot NFT and permanently bricks
/// every consumer — the wallet's bounds, the upgradeability registry, every
/// forwarder — so the fork refuses it outright.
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
