/-
Treasury bounds change - the compiled `withdraw` handler, loaded once and
shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). The
`withdraw` handler of `on-chain/validators/treasury_bounds_effect.ak` is a DAO
poll candidate: one deployed instance per proposed bounds value, with
`expected` pinned to that value. It delegates the whole decision to
`treasury/bounds_effect.authorizes`.

`treasury_bounds_effect` is a *parameterized* validator with three parameters
(`proposal_policy`, `settings_token_name`, `expected`), so the compiled program
has four top-level lambdas -

    \proposal_policy -> \settings_token_name -> \expected -> \ctx

- and the parameters are applied as `Data`. The handler's own redeemer, account
and transaction are read out of the `ScriptContext`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), NOT passed as CEK
arguments. Note the arity: three parameters plus the context, where
`Formal.Treasury.Registry` applies five parameters plus the context and
`Formal.Treasury.Settings` four.

`aiken build -u` dumps the *whole* compiled multivalidator once per declared
purpose, and for this validator
`artifacts/treasury_bounds_effect.treasury_bounds_effect.withdraw.uplc` and
`...else.uplc` are byte-identical (`plutus.json` gives both the hash
`465cc516…`). So this flat is the wrapper - the purpose dispatch plus the
`else(_) { fail }` arm - not just the `withdraw` body.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.BoundsEffect.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasuryBoundsEffectWithdrawScript PlutusV3 flat_hex "Scripts/treasury_bounds_effect_withdraw.flat"

/-- The compiled `withdraw` handler of `validators/treasury_bounds_effect.ak`. -/
def withdrawValidator : Program := treasuryBoundsEffectWithdrawScript.script

end Formal.Treasury.BoundsEffect.Script
