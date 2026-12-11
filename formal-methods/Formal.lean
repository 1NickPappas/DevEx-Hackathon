/-
Library root: imports every proof module so `lake build` checks them all.
-/
import Formal.Common
import Formal.Treasury.Apply.Script
import Formal.Treasury.Apply.Datum
import Formal.Treasury.AssetPeriodLimit.Script
import Formal.Treasury.AssetPeriodLimit.Cap
import Formal.Treasury.Settings.Script
import Formal.Treasury.Settings.Datum
import Formal.Treasury.Registry.Script
import Formal.Treasury.Registry.Datum
import Formal.Treasury.VoteCancel.Script
import Formal.Treasury.VoteCancel.Cutoff
