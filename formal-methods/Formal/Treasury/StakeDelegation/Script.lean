/-
Treasury stake-delegation effect - the compiled `withdraw` handler, loaded once
and shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). The
`withdraw` handler of `on-chain/validators/treasury_stake_delegation.ak` is the
DAO-authorised stake-delegation effect: a poll candidate whose withdraw-0 is the
authorization the treasury's stake credential (`Formal.Treasury.Stake`) looks for
before it lets a delegation certificate through.

`treasury_stake_delegation` is a *parameterized* validator with a single
parameter (`proposal_policy`, the proposal validator's own hash), so the compiled
program has two top-level lambdas -

    \proposal_policy -> \ctx

- and the parameter is applied as `Data`. The handler's own redeemer and account
are read out of the `ScriptContext` (`scriptContextRedeemer`,
`scriptContextScriptInfo`), NOT passed as CEK arguments. Note the arity: one
parameter plus the context, where `Formal.Treasury.Registry` applies five
parameters plus the context and `Formal.Treasury.Settings` four.

The validator declares only `withdraw` and `else(_) { fail }`, and
`aiken build -u` dumps the whole compiled multivalidator once per declared
purpose, so `artifacts/treasury_stake_delegation.treasury_stake_delegation.withdraw.uplc`
and `...else.uplc` are byte-identical: the flat is the wrapper, the purpose
dispatch included.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.StakeDelegation.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasuryStakeDelegationWithdrawScript PlutusV3 flat_hex "Scripts/treasury_stake_delegation_withdraw.flat"

/-- The compiled `withdraw` handler of
`validators/treasury_stake_delegation.ak`. -/
def withdrawValidator : Program := treasuryStakeDelegationWithdrawScript.script

end Formal.Treasury.StakeDelegation.Script
