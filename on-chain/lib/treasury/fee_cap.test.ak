//// Unit tests for the service-fee rate cap: a charge within the governed rate
//// (read from the settings UTxO) of what the treasury moved is accepted; a
//// charge above it, any charge when nothing moved, and an unusable rate are
//// all rejected.

use cardano/address.{Script, from_script, from_verification_key}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types as settings_types
use contracts_library/smart_wallet/types.{WalletDatum}
use treasury/fee_cap.{fee_within_rate, params_valid}
use treasury/settings.{FeeTerms, TreasurySettings, min_apply_delay}

const wallet_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const wallet_token = "wallet"

const settings_policy =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const settings_token_name = "settings"

const beneficiary = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const usdcx_policy = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

fn nft() -> Assets {
  assets.from_asset(wallet_policy, wallet_token, 1)
}

fn wallet_value(value: Assets) -> Assets {
  assets.merge(value, nft())
}

fn wallet_output(value: Assets) -> Output {
  Output {
    address: from_script(wallet_policy),
    value: wallet_value(value),
    datum: InlineDatum(WalletDatum { spenders: [], depositors: [] }),
    reference_script: None,
  }
}

fn wallet_input(value: Assets) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: wallet_output(value),
  }
}

fn beneficiary_output(value: Assets) -> Output {
  Output {
    address: from_script(beneficiary),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

/// Somebody who is not the community's named beneficiary.
const third_party = #"11111111111111111111111111111111111111111111111111111111"

fn third_party_output(value: Assets) -> Output {
  Output {
    address: from_verification_key(third_party),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

/// The community's policy, with the given fee rate.
fn policy(rate_bps: Int) -> TreasurySettings {
  TreasurySettings {
    apply_delay: min_apply_delay,
    fee: FeeTerms { beneficiary: Script(beneficiary), rate_bps },
  }
}

/// The settings reference input carrying `policy(rate_bps)` as `current`.
fn settings_ref(rate_bps: Int) -> Input {
  let current: Data = policy(rate_bps)
  Input {
    output_reference: OutputReference {
      transaction_id: tx_id,
      output_index: 99,
    },
    output: Output {
      address: from_script(settings_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(settings_policy, settings_token_name, 1),
      datum: InlineDatum(
        settings_types.SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

/// A spend moving `wallet_in` → `wallet_out` and paying `outs` besides, under
/// a policy whose rate is `rate_bps`.
fn validate_outputs(
  wallet_in: Assets,
  wallet_out: Assets,
  outs: List<Output>,
  rate_bps: Int,
) -> Bool {
  fee_within_rate(
    Transaction {
      ..placeholder,
      inputs: [wallet_input(wallet_in)],
      outputs: [wallet_output(wallet_out), ..outs],
      reference_inputs: [settings_ref(rate_bps)],
    },
    Script(wallet_policy),
    wallet_token,
    settings_policy,
    settings_token_name,
  )
}

/// A spend moving `wallet_in` → `wallet_out` and paying `fee` to the
/// community's beneficiary, under a policy whose rate is `rate_bps`.
fn validate(
  wallet_in: Assets,
  wallet_out: Assets,
  fee: Assets,
  rate_bps: Int,
) -> Bool {
  validate_outputs(wallet_in, wallet_out, [beneficiary_output(fee)], rate_bps)
}

fn ada(amount: Int) -> Assets {
  assets.from_lovelace(amount)
}

fn usdcx(amount: Int) -> Assets {
  assets.from_asset(usdcx_policy, "USDCx", amount)
}

// ------------------------------------------------------------------ the rate

test params_accept_zero_rate() {
  params_valid(0)
}

test params_reject_an_over_max_rate() fail {
  params_valid(10_001)
}

test no_fee_is_always_accepted() {
  validate(ada(100_000_000), ada(100_000_000), assets.zero, 500)
}

test ada_fee_within_rate_accepted() {
  // 100 ada out, 1 ada fee, 5% → 1 <= 5.
  validate(ada(200_000_000), ada(100_000_000), ada(1_000_000), 500)
}

test ada_fee_over_rate_rejected() fail {
  // 100 ada out, 6 ada fee, 5% → 6 > 5.
  validate(ada(200_000_000), ada(100_000_000), ada(6_000_000), 500)
}

test no_movement_no_fee() fail {
  // The wallet's ada is unchanged: the budget is zero.
  validate(ada(100_000_000), ada(100_000_000), ada(1_000_000), 500)
}

test zero_rate_rejects_any_fee() fail {
  validate(ada(200_000_000), ada(100_000_000), ada(1), 0)
}

test unusable_rate_rejected() fail {
  validate(ada(200_000_000), ada(100_000_000), ada(1_000_000), 10_001)
}

// ---------------------------------------------------------------- multi-asset

test token_fee_at_the_rate_accepted() {
  // 1_000 USDCx out, 10 USDCx fee, 1% → 10 == 10 (boundary).
  validate(
    assets.merge(ada(100_000_000), usdcx(2_000)),
    assets.merge(ada(100_000_000), usdcx(1_000)),
    usdcx(10),
    100,
  )
}

test token_fee_over_rate_rejected() fail {
  validate(
    assets.merge(ada(100_000_000), usdcx(2_000)),
    assets.merge(ada(100_000_000), usdcx(1_000)),
    usdcx(11),
    100,
  )
}

test a_token_fee_needs_that_token_to_move() fail {
  // Ada moves but USDCx does not: no USDCx budget, whatever the rate.
  validate(
    assets.merge(ada(200_000_000), usdcx(1_000)),
    assets.merge(ada(100_000_000), usdcx(1_000)),
    usdcx(1),
    10_000,
  )
}

// --------------------------------------------- what the rate does not bound

test a_fee_to_a_third_party_is_not_the_beneficiarys_fee() {
  // The cap bounds what the *named* beneficiary receives, and this pays 6 ada -
  // over the 5% cap of the 100 ada outflow - to somebody else, while the
  // beneficiary receives 1 ada, within the cap. A payment elsewhere is an
  // ordinary outflow, constrained by the wallet's allow-list and the epoch caps
  // rather than by this rate: a cap that summed the payments to every output
  // would refuse this transaction.
  validate_outputs(
    ada(200_000_000),
    ada(100_000_000),
    [third_party_output(ada(6_000_000)), beneficiary_output(ada(1_000_000))],
    500,
  )
}
