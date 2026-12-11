/-
Treasury admin - the compiled `withdraw` handler, loaded once and shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). The
`withdraw` handler of `on-chain/validators/treasury_admin.ak` is the wallet's
`admin` credential: `smart_wallet.admin` is a `Credential`, so a `Script`
credential is satisfied by the mere *presence* of a withdraw-0, and this script
turns that presence into a verdict. It delegates the whole decision to
`contracts_library/dao/proposal/effect.am_i_the_winner`.

`treasury_admin` is a *parameterized* validator with a single parameter
(`proposal_policy`, the proposal validator's own hash), so the compiled program
has two top-level lambdas -

    \proposal_policy -> \ctx

- and the parameter is applied as `Data`. The handler's own redeemer, account
and transaction are read out of the `ScriptContext`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), NOT passed as CEK
arguments. Note the arity: one parameter plus the context, where
`Formal.Treasury.Registry` applies five parameters plus the context and
`Formal.Treasury.Settings` four.

`aiken build -u` dumps the *whole* compiled multivalidator once per declared
purpose, and for this validator `artifacts/treasury_admin.treasury_admin.withdraw.uplc`
and `...else.uplc` are byte-identical (`plutus.json` gives both the hash
`22055563…`). So this flat is the wrapper - the purpose dispatch plus the
`else(_) { fail }` arm - not just the `withdraw` body.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.Admin.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasuryAdminWithdrawScript PlutusV3 flat_hex "Scripts/treasury_admin_withdraw.flat"

/-- The compiled `withdraw` handler of `validators/treasury_admin.ak`. -/
def withdrawValidator : Program := treasuryAdminWithdrawScript.script

end Formal.Treasury.Admin.Script
