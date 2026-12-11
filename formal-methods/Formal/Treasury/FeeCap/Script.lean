/-
Treasury fee cap - the compiled `publish` and `withdraw` handlers, loaded once
and shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). The
handlers of `on-chain/validators/treasury_fee_cap.ak` are the delegated
withdraw-0 of a treasury wallet: `publish` registers the script in the wallet's
`spenders` map (validating its own initial `Data` as the canonical stateless
marker), and `withdraw` applies the service-fee rate cap by delegating to
`treasury/fee_cap.fee_within_rate`.

`treasury_fee_cap` is a *parameterized* multivalidator with four parameters
(`wallet`, `wallet_token_name`, `settings_policy`, `settings_token_name`), so
the compiled program has five top-level lambdas -

    \wallet -> \wallet_token_name -> \settings_policy -> \settings_token_name -> \ctx

- and the four parameters are applied as `Data`. The handlers' own redeemer,
certificate, account and transaction are read out of the `ScriptContext`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), NOT passed as CEK
arguments. Note the arity: four parameters plus the context, where
`Formal.Treasury.Registry` applies five parameters plus the context and
`Formal.Treasury.Apply` one.

`aiken build -u` dumps the *whole* compiled multivalidator once per declared
purpose, and for this validator
`artifacts/treasury_fee_cap.treasury_fee_cap.publish.uplc`,
`...withdraw.uplc` and `...else.uplc` are byte-identical (`plutus.json` gives all
three the hash `0df6b474…`). So this one flat is the whole wrapper - the
`publish` dispatch, the `withdraw` dispatch and the `else(_) { fail }` arm - and
both handled purposes are provable from it.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.FeeCap.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasuryFeeCapWithdrawScript PlutusV3 flat_hex "Scripts/treasury_fee_cap_withdraw.flat"

/-- The compiled `withdraw` (equivalently `publish`) handler of
`validators/treasury_fee_cap.ak`. -/
def withdrawValidator : Program := treasuryFeeCapWithdrawScript.script

end Formal.Treasury.FeeCap.Script
