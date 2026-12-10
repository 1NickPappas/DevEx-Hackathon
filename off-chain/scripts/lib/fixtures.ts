/**
 * Test-only minting fixtures for the DAO play script.
 *
 * `ALWAYS_TRUE` is a tiny always-approving Plutus V3 script (compiled Aiken,
 * embedded as CBOR) used as a stand-in governance-token minting policy — the
 * DAO only needs *a* token to stake, not a real policy. Adapted from
 * contracts-library/offchain/meshjs/e2e/src/fixtures.ts (Apache-2.0).
 */

import { applyCborEncoding, mConStr0, resolveScriptHash } from "@meshsdk/core";

import {
  type Account,
  newTxBuilder,
  signAndSubmit,
  waitForTx,
  type YaciProvider,
} from "./devnet.js";

function fixture(rawCompiledCode: string) {
  const cbor = applyCborEncoding(rawCompiledCode);
  return { cbor, hash: resolveScriptHash(cbor, "V3") };
}

export const ALWAYS_TRUE = fixture("5101010023259800a518a4d136564004ae69");

/** Mint `quantity` of `policy`+`tokenName` for `account` via the always-true
 * fixture minting script. Test-only + devnet-only. */
export async function mintTestToken(
  provider: YaciProvider,
  account: Account,
  quantity: bigint,
  policy: string,
  tokenName: string,
): Promise<void> {
  const col =
    (await account.wallet.getCollateral().catch(() => []))[0] ??
    (await account.wallet.getUtxos()).find(
      (u) =>
        u.output.amount.length === 1 &&
        BigInt(u.output.amount[0].quantity) >= 5_000_000n,
    );
  if (col === undefined)
    throw new Error("mintTestToken: the account has no collateral UTxO");
  const mintTx = await newTxBuilder(provider)
    .mintPlutusScriptV3()
    .mint(quantity.toString(), policy, tokenName)
    .mintRedeemerValue(mConStr0([]))
    .mintingScript(ALWAYS_TRUE.cbor)
    .txInCollateral(
      col.input.txHash,
      col.input.outputIndex,
      col.output.amount,
      col.output.address,
    )
    .changeAddress(account.address)
    .selectUtxosFrom(await account.wallet.getUtxos())
    .complete();
  await waitForTx(provider, await signAndSubmit(account, mintTx));
}
