//// Treasury liquidity adapter (Blueprint B) — a forced forwarder.
////
//// The adapter is the script the treasury's venue-facing positions live under
//// and the address the wallet's recipient allow-list points at. It enforces
//// nothing itself: every purpose forwards to the logic registered for its own
//// hash in the upgradeability registry (a settings UTxO), so the DAO can
//// repoint the adapter's logic — a DEX v2 pool, a different lending venue —
//// through governance plus the mandatory timelock, **without migrating any
//// treasury UTxO**.
////
//// > [!CAUTION]
//// > Forwarding is forced and the adapter admits any purpose once the
//// > registered delegate's withdraw-0 is present, so the delegate must
//// > validate every item mapped to it (`delegated_to`). Never register the
//// > adapter for itself.
////
//// ## Provenance
////
//// The library package ships **no validator** for its forwarder - only the
//// supported `lib/` modules - so a forwarder needs a declaration somewhere,
//// and this is that declaration: the body is the library's supported
//// `contracts_library/upgradeability/forward.validate_forward` and nothing
//// else. Under the same parameters it compiles to the same script hash as the
//// library's **example** forwarder (`counter_forwarder`, wired off-chain from
//// `@contracts-library/meshjs`'s examples entry point). It lives here rather
//// than being imported from an examples path so that production code depends
//// only on the library's supported surface. Our contribution to
//// upgradeability is the registry's datum policy
//// (`treasury_registry_settings`), not this glue.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability
//// `liquidity-adapter`).

use cardano/assets.{AssetName, PolicyId}
use cardano/script_context.{ScriptContext}
use contracts_library/upgradeability/forward.{validate_forward}

validator treasury_liquidity_adapter(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  else(ctx: ScriptContext) {
    validate_forward(
      settings_policy,
      settings_token_name,
      ctx.info,
      ctx.transaction,
    )
  }
}
