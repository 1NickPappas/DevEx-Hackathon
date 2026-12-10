/-
DAO smoke validator - the compiled `mint` handler, loaded once and shared.

`#import_uplc` reads the flat produced by `just flats` (gitignored). The
`mint` handler of `on-chain/validators/dao_smoke.ak` dispatches on the
`StakeTokenRedeemer` (`CreatePosition` / `CloseStakePosition`) and calls the
contracts-library predicates.
-/
import PlutusCore.UPLC

namespace Formal.DaoSmoke.Script

open PlutusCore.UPLC.Term (Program)

#import_uplc daoSmokeMintScript PlutusV3 flat_hex "Scripts/dao_smoke_mint.flat"

/-- The compiled `mint` handler of `validators/dao_smoke.ak`. -/
def mintValidator : Program := daoSmokeMintScript.script

end Formal.DaoSmoke.Script
