//// Permissionless settings-lifecycle authorizer — the withdraw-0 that satisfies
//// a settings instance's `apply_auth`, for the two moments that credential
//// covers and nothing else: **creating** the instance (the library authorises
//// the launch with `apply_auth` too, so an authorizer that only knew `Apply`
//// would refuse every launch) and **applying** a queued change.
////
//// Deploy one instance per settings instance, parameterised by the same
//// `settings_token_name` the instance mints. See `treasury/apply` for both
//// rules, and for why this script takes no settings-policy parameter.
////
//// > [!IMPORTANT]
//// > This script decides **who may trigger** an action on a settings instance,
//// > not **what is allowed**: the timelock and the exact queued value are
//// > enforced by `treasury_settings.validate_spend -> validate_apply`, the
//// > single source of truth. Never add a weaker copy of either check here.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability `dao-governance`).

use cardano/address.{Credential}
use cardano/assets.{AssetName}
use cardano/transaction.{Transaction}
use treasury/apply.{authorizes}

validator treasury_apply(settings_token_name: AssetName) {
  withdraw(_redeemer: Data, _account: Credential, self: Transaction) {
    authorizes(settings_token_name, self)
  }

  else(_) {
    fail
  }
}
