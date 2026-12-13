/**
 * Whether a connected wallet is one of a treasury's operators.
 *
 * The directory marks the rows a wallet can move funds in by this, and the
 * treasury page's "provide liquidity" step - a treasury *spend* - is offered by
 * it; the admin gate is a different credential entirely.
 *
 * The comparison is the wallet's own key hash against the operator set the
 * chain's wallet-config instance carries — never a count on a card, and never
 * this browser's record of a deployment. An empty key hash (no wallet
 * connected) matches nothing.
 *
 * It lives apart from `dao-read.ts` because that module pulls MeshJS, and both
 * callers must stay able to reach this one without it.
 */
import type { Dao } from "@/mock/daos";

export function isOperatorOf(operators: Dao["operators"], keyHash: string): boolean {
  const wanted = keyHash.trim().toLowerCase();
  return (
    wanted.length > 0 &&
    operators.members.some((member) => member.credential.toLowerCase() === wanted)
  );
}
