/**
 * Attributing a local script-evaluation refusal to the script that produced it.
 *
 * The devnet harness evaluates every script locally - the same UPLC the ledger
 * runs - before submitting, so a refusal surfaces as a MeshJS `TxBuildError`
 * whose message reads `script evaluation failed: ...` and whose object graph
 * names the failing script. A check that only asserts "something threw" is
 * satisfied by a fee, sizing, datum-encoding or validity-range error; a check
 * that asserts WHICH script refused is not.
 *
 * This is the same attribution the treasury flows use (`govern.ts`,
 * `registry.ts`), lifted out so a new flow shares it instead of copying it.
 */

/** The first line of an error's message, for one-line evidence. */
export const firstLine = (err: unknown): string =>
  String((err as Error)?.message ?? err).split("\n")[0];

/** The script hash MeshJS reports for a failed local evaluation, if any. */
export function failingScript(err: unknown): string | undefined {
  const seen = new Set<unknown>();
  let node: unknown = err;
  for (let depth = 0; depth < 5; depth += 1) {
    if (node === null || typeof node !== "object" || seen.has(node)) break;
    seen.add(node);
    const o = node as Record<string, unknown>;
    for (const value of Object.values(o)) {
      if (typeof value === "string" && /^[0-9a-f]{56}$/i.test(value)) {
        return value.toLowerCase();
      }
    }
    node =
      o.cause ?? (o.details as Record<string, unknown> | undefined)?.cause;
  }
  return undefined;
}

/** What a refusal is expected to name. */
export interface RefusalExpectation {
  /** The refusing script's hash (one of these, when several are acceptable). */
  hash: string | string[];
  /**
   * The evaluator's part label - the message text before the first colon, e.g.
   * `spend` or `withdrawal "ADA epoch cap"`. Checked only when given: the
   * evaluator labels a mint failure differently from a spend or a withdrawal.
   */
  purpose?: string;
}

/** A caught failure attributed to a script, with the pass/fail decision. */
export interface Refusal {
  /** The failing script's hash, when the evaluator reported one. */
  script?: string;
  /** The evaluator's part label (the message before the first colon). */
  purpose: string;
  /** The error's first line. */
  message: string;
  /** Whether the error IS a script-evaluation refusal, not a sizing/encoding one. */
  isScriptFailure: boolean;
  /** Whether the refusal names the expected script (and purpose, when given). */
  matched: boolean;
}

/**
 * Attribute a caught failure to the script it names and decide whether the
 * refusal is the expected one. A refusal only matches when it IS a script
 * refusal AND names the expected script (AND the expected purpose, when given):
 * an incidental error is reported as a failure, so the assertion has teeth.
 */
export function attributeRefusal(
  failure: unknown,
  expected: RefusalExpectation,
): Refusal {
  const message = firstLine(failure);
  const script = failingScript(failure);
  const purpose = message.split(":")[0] ?? "";
  const hashes = Array.isArray(expected.hash) ? expected.hash : [expected.hash];
  const isScriptFailure = message.includes("script evaluation failed");
  const names = script !== undefined && hashes.includes(script);
  const rightPurpose =
    expected.purpose === undefined || purpose === expected.purpose;
  return {
    script,
    purpose,
    message,
    isScriptFailure,
    matched: isScriptFailure && names && rightPurpose,
  };
}
