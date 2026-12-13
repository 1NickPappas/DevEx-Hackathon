/-
Treasury index - the compiled `mint` handler, loaded once and shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). The `mint`
handler of `on-chain/validators/treasury_index.ak` is the DAO directory: a
parameterless policy whose hash is the one stable handle a client can hard-code,
and whose UTxOs (one per DAO, at that policy's own address) are the enumeration a
client queries.

`treasury_index` is a *parameterless* validator, so the compiled program has a
single top-level lambda -

    \ctx

- and the handler's own redeemer, policy and transaction are read out of the
`ScriptContext` (`scriptContextRedeemer`, `scriptContextScriptInfo`, and the
`MintingScript`'s own policy), NOT passed as CEK arguments. Note the arity: no
parameter plus the context, where `Formal.Treasury.Admin` applies one parameter
plus the context and `Formal.Treasury.Registry` five.

The validator also declares `spend`, whose body is `fail` (an entry is permanent
- it cannot be replaced or withdrawn after the fact), and `else(_) { fail }`.
`aiken build -u` writes the whole compiled multivalidator once per declared
purpose, so `artifacts/treasury_index.treasury_index.{mint,spend,else}.uplc` are
byte-identical: the flat is the wrapper, the two purpose dispatches and the
`else` arm included.
-/
import PlutusCore.UPLC

namespace Formal.Treasury.Index.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc treasuryIndexMintScript PlutusV3 flat_hex "Scripts/treasury_index_mint.flat"

/-- The compiled `mint` handler of `validators/treasury_index.ak`. -/
def mintValidator : Program := treasuryIndexMintScript.script

end Formal.Treasury.Index.Script
