/-
Treasury venue - the two compiled handlers, loaded once and shared.

`#import_uplc` reads the flats produced by `just flats` (gitignored). Each is
the *whole* compiled multivalidator of its validator: `aiken build -u` dumps the
program once per declared purpose, and for each of the two validators the
`.publish`, `.withdraw` and `.else` dumps are byte-identical (`plutus.json` gives
one hash per validator), so the flat under test carries the purpose dispatch,
both purpose bodies and the `else(_) { fail }` arm.

`treasury_venue_bound` (`validators/treasury_venue_bound.ak`) is the delegated
wallet spender that carries the venue allow-list and runs
`treasury/venue.validate_funding` on every spend. It is a *parameterized*
validator with four parameters (`wallet`, `wallet_token_name`, `adapter`,
`venues`), so the compiled program has five top-level lambdas -

    \wallet -> \wallet_token_name -> \adapter -> \venues -> \ctx

- and the parameters are applied as `Data`. The handler's own redeemer, account
and transaction are read out of the `ScriptContext` (`scriptContextRedeemer`,
`scriptContextScriptInfo`, `scriptContextTxInfo`), NOT passed as CEK arguments.
Note the arity: four parameters plus the context, where
`Formal.Treasury.BoundsEffect` applies three parameters plus the context,
`Formal.Treasury.LiquidityAdapter` two and `Formal.Treasury.Apply` one.

`treasury_venue_delegate` (`validators/treasury_venue_delegate.ak`) is the logic
the liquidity adapter's registry points at: it runs
`treasury/venue.validate_position_spend` over the items `delegated_to` reports.
It is a *parameterized* validator with five parameters (`wallet`,
`settings_policy`, `settings_token_name`, `adapter`, `venues`), so the compiled
program has six top-level lambdas -

    \wallet -> \settings_policy -> \settings_token_name -> \adapter -> \venues -> \ctx

- the deepest arity in this tree (`Formal.Treasury.Registry` applies five
parameters plus the context).

Both counts are visible in the dumps' prefixes (`(lam i_0 (lam i_1 …`), and the
same arity is what `Free Index N` reports if a parameter is forgotten.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.Venue.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasuryVenueBoundWithdrawScript PlutusV3 flat_hex "Scripts/treasury_venue_bound_withdraw.flat"
#import_uplc treasuryVenueDelegateWithdrawScript PlutusV3 flat_hex "Scripts/treasury_venue_delegate_withdraw.flat"

/-- The compiled `withdraw` handler of `validators/treasury_venue_bound.ak`. -/
def boundValidator : Program := treasuryVenueBoundWithdrawScript.script

/-- The compiled `withdraw` handler of `validators/treasury_venue_delegate.ak`. -/
def delegateValidator : Program := treasuryVenueDelegateWithdrawScript.script

end Formal.Treasury.Venue.Script
