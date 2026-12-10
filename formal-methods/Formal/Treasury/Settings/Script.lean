/-
Treasury settings - the compiled `mint` handler, loaded once and shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). The `mint`
handler of `on-chain/validators/treasury_settings.ak` is launch: it hands the
contracts-library `settings` reference mint rule the instance's `seed_utxo`,
`settings_token_name`, `apply_auth` and its own policy, together with
`treasury/settings.validate_datum` as the datum predicate.

`treasury_settings` is a *parameterized* validator (four parameters), so the
compiled handler has five top-level lambdas -

    \seed_utxo -> \propose_auth -> \apply_auth -> \settings_token_name -> \ctx

- and the four parameters are applied as `Data`. The handler's own `redeemer`
(`MintRedeemer`) and `own_policy` are read out of the `ScriptContext`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), NOT passed as CEK
arguments.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.Settings.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasurySettingsMintScript PlutusV3 flat_hex "Scripts/treasury_settings_mint.flat"

/-- The compiled `mint` handler of `validators/treasury_settings.ak`. -/
def mintValidator : Program := treasurySettingsMintScript.script

end Formal.Treasury.Settings.Script
