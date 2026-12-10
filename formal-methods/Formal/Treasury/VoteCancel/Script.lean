/-
Treasury vote cancel - the compiled `spend` handler, loaded once and shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). The `spend`
handler of `on-chain/validators/treasury_vote.ak` dispatches on the
`VoteRedeemer`; its `Cancel` arm reads the DAO settings out of a reference
input and delegates the rule to `treasury/vote_cancel.validate_vote_cancel`
(the pre-deadline cancel lock under test).

`treasury_vote` is a *parameterized* multivalidator (five parameters), so the
compiled handler has six top-level lambdas -

    \staked_token_policy -> \staked_token_name -> \settings_policy ->
    \settings_token_name -> \cancel_cutoff -> \ctx

- and the five parameters are applied as `Data`. The handler's own `datum`,
`redeemer` and `own_ref` are read out of the `ScriptContext`
(`scriptContextScriptInfo` = `SpendingScript`, `scriptContextRedeemer`), NOT
passed as CEK arguments.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.VoteCancel.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasuryVoteSpendScript PlutusV3 flat_hex "Scripts/treasury_vote_spend.flat"

/-- The compiled `spend` handler of `validators/treasury_vote.ak`. -/
def voteSpendValidator : Program := treasuryVoteSpendScript.script

end Formal.Treasury.VoteCancel.Script
