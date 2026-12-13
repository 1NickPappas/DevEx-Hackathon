/-
Treasury stake credential - the compiled `withdraw` and `publish` handlers,
loaded once and shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). Both
handlers come from `on-chain/validators/treasury_stake.ak`, the wallet's script
stake credential: the treasury address is
`payment = Script(treasury_payment_hash), stake = Script(this_hash)`, so this
credential answers reward *withdrawals* (permissionless harvest into the wallet)
and stake *certificates* (registration; delegation only through a DAO poll whose
winner is the fixed `delegation_effect`).

`treasury_stake` is a *parameterized* multivalidator with four parameters
(`treasury_payment_hash`, `wallet_token_name`, `proposal_policy`,
`delegation_effect`), so each compiled handler has five top-level lambdas -

    \treasury_payment_hash -> \wallet_token_name -> \proposal_policy ->
    \delegation_effect -> \ctx

- and the four parameters are applied as `Data`. The handlers' own redeemer,
account, certificate and transaction are read out of the `ScriptContext`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), NOT passed as CEK
arguments. Note the arity: four parameters plus the context, where
`Formal.Treasury.Settings` applies four parameters plus the context to a single
purpose and `Formal.Treasury.Registry` five.

The stake script's own hash is deliberately **not** a parameter: both purposes
hand the validator its own credential (`account` on `withdraw`, the
certificate's `credential` on `publish`), and the ledger only dispatches this
script for its own credential, so a parameter would be a second source of truth
a mis-deployment could point elsewhere.

`aiken build -u` writes the whole compiled multivalidator once per declared
purpose, so `artifacts/treasury_stake.treasury_stake.withdraw.uplc`,
`...publish.uplc` and `...else.uplc` are byte-identical: the flat is the wrapper,
both purpose dispatches and the `else` arm included. That is why this single
`withdraw` flat serves the proof of both handlers
(`Formal/Treasury/Stake/Datum.lean`), exactly as `Formal.Treasury.FeeCap` does
with its own byte-identical dumps.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.Stake.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasuryStakeWithdrawScript PlutusV3 flat_hex "Scripts/treasury_stake_withdraw.flat"

/-- The compiled `withdraw` handler of `validators/treasury_stake.ak`. Its flat
is byte-identical to the validator's `publish` dump. -/
def withdrawValidator : Program := treasuryStakeWithdrawScript.script

end Formal.Treasury.Stake.Script
