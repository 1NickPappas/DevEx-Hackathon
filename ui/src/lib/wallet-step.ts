/**
 * How a wallet-driven step ends, and how an error becomes one of those ends.
 *
 * A step is built and signed by the visitor's own wallet, so "the wallet said
 * no" is a *normal* result, not a failure: it is its own outcome, and the panel
 * renders it as "nothing happened, you can try again" rather than as an error.
 * That distinction is only trustworthy if the signing wrapper tags its own
 * failures — a chain refusal and a cancelled signature both arrive as a rejected
 * promise, and only the wrapper knows which one it was — so
 * `SignatureDeclinedError` is thrown by `chain-context.ts`'s `signTx` and
 * recognised here.
 *
 * The same applies to a treasury the connected wallet did not deploy. The flows
 * rebuild a treasury's configuration from the chain, but the DAO settings seed is
 * a script parameter that only the deploying account's history holds, so they
 * throw their own `RecoveryError` — a third outcome, not a chain refusal and not
 * a transport failure.
 *
 * This module is deliberately free of MeshJS and React so it can be unit-tested
 * as the pure mapping it is.
 */

/** The visitor closed the wallet's popup or rejected the transaction it was asked to sign. */
export class SignatureDeclinedError extends Error {
  constructor(cause: unknown) {
    super(`the wallet declined to sign — ${messageOf(cause)}`);
    this.name = "SignatureDeclinedError";
  }
}

/** The most informative message an error carries. */
export function messageOf(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (err !== null && typeof err === "object" && "message" in err) return String(err.message);
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** Every outcome but success: the classifier never returns a `done`. */
export type StepFailure = Exclude<StepOutcome, { status: "done" }>;

/** What a step produced, or the honest reason there is nothing to show. */
export type StepOutcome =
  /** A flow reported the transaction(s) it submitted; nothing else is shown as done. */
  | { status: "done"; txIds: string[]; note: string }
  /** The visitor's wallet declined to sign. Normal, not a failure; nothing happened. */
  | { status: "declined"; message: string }
  /**
   * The connected wallet did not deploy this treasury, so the flow cannot drive
   * it. Not a failure of the request: the authority is the deployer's, by design.
   */
  | { status: "not-deployer"; message: string }
  /** The chain or a flow rule said no. The message is the flow's own, verbatim. */
  | { status: "refused"; message: string }
  /** Nothing could be reached (the port, the network). Not a chain refusal. */
  | { status: "unavailable"; message: string };

/**
 * Text that means "this never reached the chain": a fetch/transport failure, not
 * a ledger answer. Deliberately narrow — a validator's refusal is shown as a
 * refusal, never softened into "unreachable".
 */
const UNREACHABLE =
  /could not be reached|failed to fetch|fetch failed|network ?request failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|socket hang up|timeout|timed out|aborted/i;

/** The outcome an error is. `SignatureDeclinedError` is recognised by name, not `instanceof`. */
export function classifyStepError(err: unknown): StepFailure {
  if (err instanceof Error && err.name === "SignatureDeclinedError") {
    return { status: "declined", message: messageOf(err) };
  }
  if (err instanceof Error && err.name === "RecoveryError") {
    return { status: "not-deployer", message: messageOf(err) };
  }
  const message = messageOf(err);
  if (UNREACHABLE.test(message)) return { status: "unavailable", message };
  return { status: "refused", message };
}
