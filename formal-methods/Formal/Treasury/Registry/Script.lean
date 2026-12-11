/-
Treasury registry settings - the compiled `mint` and `spend` handlers, loaded
once and shared.

`#import_uplc` reads the flats produced by `just flats` (gitignored). Both
handlers come from `on-chain/validators/treasury_registry_settings.ak`, the
upgradeability registry's settings instance: the `current` value of its datum is
the registry map (`Map<own_hash, delegate_hash>`) and the validator's own
`validate_datum` is the library's `registry.decode_registry`, so a governed
`Apply` can never install a value no forwarder can decode.

`treasury_registry_settings` is a *parameterized* multivalidator (five
parameters), so each compiled handler has six top-level lambdas -

    \seed_utxo -> \propose_auth -> \apply_auth -> \apply_delay ->
    \settings_token_name -> \ctx

- and the five parameters are applied as `Data`. The handler's own redeemer,
datum and `own_ref` are read out of the `ScriptContext`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), NOT passed as CEK
arguments. Note the arity: five parameters plus the context, where
`Formal.Treasury.Settings` applies four parameters plus the context.

The `mint` handler is `and { validate_deployment(apply_delay),
reference.reference_mint(...) }` - the deployment's timelock is a compile-time
parameter, so the only moment it can be checked is launch, and it is checked by
the *validator body*, not by the datum predicate (a registry's `current` is a
bare map with nowhere to carry a delay).

The `spend` handler delegates to `treasury/registry_settings.validate_spend`,
which refuses `Close` outright and otherwise applies the library's
`Propose -> apply_delay -> Apply` protocol with the deployment's delay.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.Registry.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasuryRegistrySettingsMintScript PlutusV3 flat_hex "Scripts/treasury_registry_settings_mint.flat"
#import_uplc treasuryRegistrySettingsSpendScript PlutusV3 flat_hex "Scripts/treasury_registry_settings_spend.flat"

/-- The compiled `mint` handler of `validators/treasury_registry_settings.ak`. -/
def mintValidator : Program := treasuryRegistrySettingsMintScript.script

/-- The compiled `spend` handler of `validators/treasury_registry_settings.ak`. -/
def spendValidator : Program := treasuryRegistrySettingsSpendScript.script

end Formal.Treasury.Registry.Script
