/**
 * The one thing the visitor's own wallet is asked to do: sign a transaction this
 * page built, so the ledger's answer comes back with their signature inside it.
 *
 * Nothing else calls it, and nothing calls it without a click. The wallet's
 * answer is used verbatim - a decline or a wrong network is reported as exactly
 * that, never softened into a claim that something was signed.
 */
import { BrowserWallet } from "@meshsdk/core";

/** The extension's own error text, for the panel to repeat. */
export function walletMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Sign `txHex` with the connected CIP-30 wallet. `partialSign` is on: the
 * transaction is not complete until the ledger has answered, and a signature over
 * a body the ledger will refuse is the point of the exercise - the visitor's key
 * is in the transaction and the chain says what it makes of it.
 */
export async function signWithCip30Wallet(walletKey: string, txHex: string): Promise<string> {
  const wallet = await BrowserWallet.enable(walletKey);
  return wallet.signTx(txHex, true);
}
