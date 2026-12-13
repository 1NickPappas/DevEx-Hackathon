/**
 * The venue instance a treasury has adopted, as this build carries it.
 *
 * The venue's "provide liquidity" leg is driven by the shared flow
 * (`supplyVenueLiquidity`), which takes the instance as *data*: the deployment
 * record a local boot wrote, plus the venue's own compiled blueprint. Neither is
 * in git (see `scripts/bundle-venue.mjs`), so this build may carry none — and a
 * treasury may have adopted none — and both are normal states the panel says,
 * never a failure.
 *
 * Two things are loaded apart, because they are needed apart:
 *
 *  - `VENUE_ADOPTED_TREASURY` is one address, and it is what the panel gates the
 *    step on, so it is a plain import and costs nothing;
 *  - the record and the ~200 KB blueprint are only needed when the step is
 *    actually run, so they are imported on demand — like the flows themselves.
 */
import type {
  VenueBlueprint,
  VenueDeployment,
} from "../../../off-chain/src/flows/index.js";

/** The treasury the bundled venue was deployed against, or none when this build carries no record. */
export { VENUE_ADOPTED_TREASURY } from "@/venue.generated";

/** The adopted instance the venue flow takes, as its own two arguments. */
export type AdoptedVenue = { deployment: VenueDeployment; venue: VenueBlueprint };

/**
 * The instance this build carries, or `null` when it carries none. Never throws:
 * a build without a venue record is a state to state, not an error to raise.
 */
export async function adoptedVenue(): Promise<AdoptedVenue | null> {
  // Deliberately lazy, the way `wallet-flows.ts` loads the flows: a static import
  // would pull the ~200 KB venue blueprint into the chunk of every treasury page,
  // and this build carries no venue at all most of the time.
  const { VENUE_DEPLOYMENT, VENUE_BLUEPRINT } = await import("@/venue-bundle.generated");
  if (VENUE_DEPLOYMENT === null || VENUE_BLUEPRINT === null) return null;
  // The generated modules carry plain JSON; the flow's types describe what the
  // venue stages wrote there (the Node driver hands the same object in).
  return {
    deployment: VENUE_DEPLOYMENT as VenueDeployment,
    venue: VENUE_BLUEPRINT as VenueBlueprint,
  };
}
