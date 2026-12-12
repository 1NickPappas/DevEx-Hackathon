//// Treasury — the service-fee rate cap.
////
//// A delegated, **stateless** withdraw-0 script for the treasury wallet: for
//// every asset the beneficiary receives, the amount MUST NOT exceed
//// `rate_bps` of that asset's net outflow from the wallet in the same
//// transaction. No movement therefore means no fee.
////
//// The beneficiary and the rate are read from the **settings** UTxO, so the
//// community changes them through the same governed, timelocked path as the
//// bounds — there is exactly one source of truth, and no redeploy to change a
//// rate.
////
//// What this deliberately does **not** do: it never consults a price, a
//// benchmark or any other off-chain feed. Fees whose size depends on realized
//// yield or on a fiat valuation are computed off-chain, and their *result* is
//// what this cap bounds. That keeps the treasury free of any oracle
//// dependency (see `docs/business-case.md` and the `service-fees` spec).
////
//// See `openspec/changes/bounded-liquidity-dao` (capability `service-fees`).

use aiken/collection/list
use cardano/address.{Credential}
use cardano/assets.{AssetName, Assets, PolicyId, quantity_of}
use cardano/transaction.{Output, Transaction}
use contracts_library/settings/utils.{get_settings_datum}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use treasury/settings.{TreasurySettings, max_fee_bps}

/// Whether the rate is usable: `0` bps means no fee is ever chargeable (a
/// legitimate community choice), and a rate above `max_fee_bps` is nonsense.
pub fn params_valid(rate_bps: Int) -> Bool {
  rate_bps >= 0 && rate_bps <= max_fee_bps
}

/// The community's current fee terms, read from the settings UTxO.
///
/// > [!WARNING]
/// > The settings UTxO must be a **reference input** whose `current` decodes to
/// > `TreasurySettings`; otherwise the transaction **fails**.
pub fn fee_terms(
  self: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> (Credential, Int) {
  let settings_datum = get_settings_datum(
    self,
    settings_policy,
    settings_token_name,
  )
  expect settings: TreasurySettings = settings_datum.current
  (settings.fee.beneficiary, settings.fee.rate_bps)
}

/// Every asset the community's beneficiary receives is at most the community's
/// rate of the wallet's net outflow of that asset.
///
/// > [!WARNING]
/// > Fails the transaction when the wallet's UTxOs are not identifiable (the
/// > wallet must be a `Script` credential whose NFT-bearing UTxOs sit at its
/// > own address), and treats any asset with no net outflow as a zero budget.
///
/// > [!WARNING]
/// > "Receives" is everything paid to the beneficiary, so a deployment that
/// > names the **payer** as its beneficiary is refused on every spend: the
/// > payer's own change counts as received. The beneficiary is meant to be a
/// > third-party service provider; keep it distinct from whoever pays.
pub fn fee_within_rate(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  let (beneficiary, rate_bps) = fee_terms(
    self,
    settings_policy,
    settings_token_name,
  )
  if params_valid(rate_bps) {
    let fee = received(self.outputs, beneficiary)
    and {
      // Ada is bounded like any other asset; it is not part of `flatten`.
      within(
        assets.lovelace_of(fee),
        outflow_lovelace(self, wallet, wallet_token_name),
        rate_bps,
      ),
      list.all(
        list.filter(assets.flatten(fee), fn(entry) { entry.1st != #"" }),
        fn(entry) {
          let (policy, name, amount) = entry
          within(
            amount,
            outflow(self, wallet, wallet_token_name, policy, name),
            rate_bps,
          )
        },
      ),
    }
  } else {
    False
  }
}

/// `amount * 10_000 <= rate_bps * moved`, with an inflow (negative `moved`)
/// treated as a zero budget. Exact integer arithmetic, no rounding.
fn within(amount: Int, moved: Int, rate_bps: Int) -> Bool {
  let movable = if moved > 0 {
    moved
  } else {
    0
  }
  amount * 10_000 <= rate_bps * movable
}

/// Everything the transaction pays to `beneficiary`.
fn received(outputs: List<Output>, beneficiary: Credential) -> Assets {
  list.foldl(
    list.filter(
      outputs,
      fn(output) { output.address.payment_credential == beneficiary },
    ),
    assets.zero,
    fn(output, acc) { assets.merge(acc, output.value) },
  )
}

/// The wallet's net ada outflow: summed over its NFT-bearing UTxOs, inputs
/// minus outputs.
fn outflow_lovelace(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Int {
  assets.lovelace_of(wallet_inputs(self, wallet, wallet_token_name)) - assets.lovelace_of(
    wallet_outputs(self, wallet, wallet_token_name),
  )
}

/// The wallet's net outflow of one token.
fn outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  policy: PolicyId,
  name: AssetName,
) -> Int {
  quantity_of(wallet_inputs(self, wallet, wallet_token_name), policy, name) - quantity_of(
    wallet_outputs(self, wallet, wallet_token_name),
    policy,
    name,
  )
}

fn wallet_inputs(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Assets {
  sum_at_credential(
    list.map(self.inputs, fn(input) { input.output }),
    wallet,
    wallet_token_name,
  )
}

fn wallet_outputs(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Assets {
  sum_at_credential(self.outputs, wallet, wallet_token_name)
}
