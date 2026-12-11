//// Unit tests for the per-asset epoch spending limit: within the cap is
//// accepted, over the cap is rejected, periods roll over, and the measured
//// outflow is the named asset — not lovelace.

use aiken/interval
use cardano/address.{Script, from_script}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/smart_wallet/types.{WalletDatum}
use treasury/asset_period_limit_logic.{
  AssetPeriodState, initial_state_valid, params_valid, validate_withdraw,
}

const own_hash =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const wallet_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const asset_policy =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const wallet_token = "wallet"

const asset_name = "USDCx"

const interval_ms = 1_000

const max_spend = 100

fn nft() -> Assets {
  assets.from_asset(wallet_policy, wallet_token, 1)
}

fn wallet_value(value: Assets) -> Assets {
  assets.merge(value, nft())
}

fn state_data(s: AssetPeriodState) -> Data {
  let d: Data = s
  d
}

fn wallet_output(value: Assets, period_state: AssetPeriodState) -> Output {
  Output {
    address: from_script(wallet_policy),
    value: wallet_value(value),
    datum: InlineDatum(
      WalletDatum {
        spenders: [Pair(own_hash, state_data(period_state))],
        depositors: [],
      },
    ),
    reference_script: None,
  }
}

fn wallet_input(value: Assets, period_state: AssetPeriodState) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: wallet_output(value, period_state),
  }
}

fn validate_tx(tx: Transaction) -> Bool {
  validate_withdraw(
    tx,
    Script(wallet_policy),
    wallet_token,
    own_hash,
    interval_ms,
    asset_policy,
    asset_name,
    max_spend,
  )
}

fn validate(
  input: Assets,
  output: Assets,
  at: Int,
  current: AssetPeriodState,
  next: AssetPeriodState,
) -> Bool {
  validate_tx(
    Transaction {
      ..placeholder,
      inputs: [wallet_input(input, current)],
      outputs: [wallet_output(output, next)],
      validity_range: interval.between(at, at),
    },
  )
}

fn state(period: Int, acc_spend: Int) -> AssetPeriodState {
  AssetPeriodState { period, acc_spend }
}

fn tokens(quantity: Int) -> Assets {
  assets.from_asset(asset_policy, asset_name, quantity)
}

// ------------------------------------------------------- initial_state_valid

test initial_state_zero_valid() {
  initial_state_valid(state_data(state(0, 0)))
}

test initial_state_non_zero_rejected() fail {
  initial_state_valid(state_data(state(2000, 0)))
}

// -------------------------------------------------------------- params_valid

test params_reject_zero_interval() fail {
  params_valid(0, max_spend)
}

test params_reject_negative_budget() fail {
  params_valid(interval_ms, -1)
}

// ------------------------------------------------------------------ the cap

test within_cap_accepted() {
  // 40 out, 30 already spent this period → 70 <= 100.
  validate(tokens(100), tokens(60), 1500, state(2000, 30), state(2000, 70))
}

test at_cap_accepted() {
  validate(tokens(100), tokens(0), 1500, state(2000, 0), state(2000, 100))
}

test over_cap_rejected() fail {
  // 40 out, 80 already spent → 120 > 100.
  validate(tokens(100), tokens(60), 1500, state(2000, 80), state(2000, 120))
}

test wrong_next_state_rejected() fail {
  validate(tokens(100), tokens(60), 1500, state(2000, 30), state(2000, 71))
}

test a_stale_continuation_is_refused() fail {
  // 40 leaves the wallet (100 → 60), so the continuation must report
  // 30 + 40. Presenting the stored 30 instead would let a spender reset the
  // accumulator and spend the same headroom again.
  validate(tokens(100), tokens(60), 1500, state(2000, 30), state(2000, 30))
}

// --------------------------------------------------------------- rollover

test lower_at_the_period_boundary_rolls_over() {
  // The validity lower bound 2000 is *exactly* the end of the stored period
  // (2000). Periods are `[start, end)`, so this transaction is in the period
  // ending 3000 and the previous 90 is discarded, not charged against the cap.
  validate(tokens(100), tokens(60), 2000, state(2000, 90), state(3000, 40))
}

test rollover_resets_the_accumulator() {
  // The previous 90 is discarded, not carried over.
  validate(tokens(100), tokens(60), 2500, state(2000, 90), state(3000, 40))
}

test rollover_wrong_period_rejected() fail {
  validate(tokens(100), tokens(60), 2500, state(2000, 30), state(2000, 40))
}

// --------------------------------------------------- per-asset, not lovelace

test only_the_capped_asset_counts() {
  // A 1_000-lovelace outflow with no movement of the capped asset does not
  // touch the cap: the script measures (policy, asset_name), not lovelace.
  validate(
    assets.from_lovelace(1_000),
    assets.from_lovelace(0),
    1500,
    state(2000, 100),
    state(2000, 100),
  )
}
