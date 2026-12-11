//// DAO-authorised stake-delegation effect (Blueprint B).
////
//// A delegation poll lists this script as its executable option
//// (`results = [delegation_effect, pool]`). When the poll closes, the library's
//// proposal validator forces the winner's withdraw-0 to be present, and
//// `am_i_the_winner` makes this script refuse unless the closure named it. That
//// is the trust chain: the community votes on the poll, the poll's immutable
//// `results` carries the pool, and this script's withdraw-0 is the **fixed**
//// authorizer the stake credential looks for.
////
//// Why this effect takes no stake hash. The stake credential names this script
//// by hash, so this script must be deployable **before** the stake credential.
//// Parameterising it by the stake validator's hash would close the cycle
//// `stake <- effect <- stake`, which has no fixed point to deploy. The
//// certificate check therefore lives in the stake credential's `publish`
//// handler (`treasury/stake`), not here: this script only proves that the poll
//// named it and that the poll carries the `[effect, pool]` commitment. The
//// stake credential re-reads the same poll and checks the certificate target.
////
//// Why the effect is not parameterised by the pool. A per-pool effect would
//// change hash with the pool, and the stake credential cannot know the params
//// behind an arbitrary script hash at run time. The per-pool design was
//// rejected because "some poll winner withdrew" lets any winning effect (e.g.
//// a bounds change) co-sign a delegation to a pool the community never voted
//// for. A fixed effect plus the poll's own pool slot closes that.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability
//// `bounded-treasury`).

use aiken/crypto.{ScriptHash}
use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}
use treasury/stake.{authorized_target}

/// Whether this transaction is a poll that named this effect the winner and
/// carries the `[effect, pool]` commitment. The certificate itself is checked
/// by the stake credential, which is the validator the delegation certificate
/// is published under.
///
/// > [!WARNING]
/// > Fails the transaction unless the single proposal input is closed with
/// > `EndProposal { winner: Some(this_hash) }`, this effect's withdraw-0 is
/// > present, and the poll's `results` is exactly `[this_hash, pool]`.
pub fn authorizes(
  proposal_policy: PolicyId,
  own_hash: ScriptHash,
  self: Transaction,
) -> Bool {
  when authorized_target(proposal_policy, own_hash, self) is {
    Some(_) -> True
    None -> False
  }
}
