/-
Treasury apply - the compiled `withdraw` handler, loaded once and shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). The
`withdraw` handler of `on-chain/validators/treasury_apply.ak` is the
permissionless settings-lifecycle authorizer: it delegates the whole decision to
`treasury/apply.authorizes`, which admits exactly the **creation** of a
self-identified settings instance and the **apply** of one.

`treasury_apply` is a *parameterized* validator with a single parameter, so the
compiled program has two top-level lambdas -

    \settings_token_name -> \ctx

- and the parameter is applied as `Data`. The handler's own redeemer, account and
transaction are read out of the `ScriptContext`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), NOT passed as CEK
arguments. Note the arity: one parameter plus the context, where
`Formal.Treasury.Registry` applies five parameters plus the context and
`Formal.Treasury.Settings` four.

`aiken build -u` dumps the *whole* compiled multivalidator once per declared
purpose, and for this validator `artifacts/treasury_apply.treasury_apply.withdraw.uplc`
and `...else.uplc` are byte-identical (`plutus.json` gives both the hash
`0e3af38b…`). So this flat is the wrapper - the purpose dispatch plus the
`else(_) { fail }` arm - not just the `withdraw` body.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.Apply.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasuryApplyWithdrawScript PlutusV3 flat_hex "Scripts/treasury_apply_withdraw.flat"

/-- The compiled `withdraw` handler of `validators/treasury_apply.ak`. -/
def withdrawValidator : Program := treasuryApplyWithdrawScript.script

end Formal.Treasury.Apply.Script
