/-
Treasury per-asset epoch spending cap - the compiled `withdraw` handler,
loaded once and shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). The
`withdraw` handler of `on-chain/validators/asset_period_limit.ak` is the
withdraw-0 (delegated spender) entry point: it matches on
`scriptContextScriptInfo` (`RewardingScript`), decodes the wallet's mutable
`AssetPeriodState` out of the NFT-bearing wallet UTxOs, and delegates the rule
to `treasury/asset_period_limit_logic.validate_withdraw`.

`asset_period_limit` is a *parameterized* validator (six parameters), so the
compiled handler has seven top-level lambdas -
`\wallet -> \wallet_token_name -> \interval -> \policy -> \asset_name ->
\max_spend -> \ctx` - and the six parameters are applied as `Data`.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.AssetPeriodLimit.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc assetPeriodLimitWithdrawScript PlutusV3 flat_hex "Scripts/asset_period_limit_withdraw.flat"

/-- The compiled `withdraw` handler of `validators/asset_period_limit.ak`. -/
def withdrawValidator : Program := assetPeriodLimitWithdrawScript.script

end Formal.Treasury.AssetPeriodLimit.Script
