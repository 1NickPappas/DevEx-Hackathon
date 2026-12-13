/-
Library root: imports every proof module so `lake build` checks them all.
-/
import Formal.Common
import Formal.Treasury.Admin.Script
import Formal.Treasury.Admin.Datum
import Formal.Treasury.Apply.Script
import Formal.Treasury.Apply.Datum
import Formal.Treasury.AssetPeriodLimit.Script
import Formal.Treasury.AssetPeriodLimit.Cap
import Formal.Treasury.BoundsEffect.Script
import Formal.Treasury.BoundsEffect.Datum
import Formal.Treasury.FeeCap.Script
import Formal.Treasury.FeeCap.Datum
import Formal.Treasury.Index.Script
import Formal.Treasury.Index.Datum
import Formal.Treasury.LiquidityAdapter.Script
import Formal.Treasury.LiquidityAdapter.Datum
import Formal.Treasury.Settings.Script
import Formal.Treasury.Settings.Datum
import Formal.Treasury.Registry.Script
import Formal.Treasury.Registry.Datum
import Formal.Treasury.Stake.Script
import Formal.Treasury.Stake.Datum
import Formal.Treasury.StakeDelegation.Script
import Formal.Treasury.StakeDelegation.Datum
import Formal.Treasury.Venue.Script
import Formal.Treasury.Venue.Datum
import Formal.Treasury.VoteCancel.Script
import Formal.Treasury.VoteCancel.Cutoff
