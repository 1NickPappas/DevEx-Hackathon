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
  type ChainProvider,
  newTxBuilder,
  signAndSubmit,
  waitForTx,
} from "./chain.js";

function fixture(rawCompiledCode: string) {
  const cbor = applyCborEncoding(rawCompiledCode);
  return { cbor, hash: resolveScriptHash(cbor, "V3") };
}

export const ALWAYS_TRUE = fixture("5101010023259800a518a4d136564004ae69");

/**
 * The unsigned fixture mint, built from the chain's current UTxO set. The caller
 * signs, submits and waits - so it can rebuild around an input set the chain has
 * moved on. Test-only + devnet-only.
 */
export async function mintTestTokenParts(
  provider: ChainProvider,
  account: Account,
  quantity: bigint,
  policy: string,
  tokenName: string,
): Promise<string> {
  // Read the account's UTxOs from the chain, not from the wallet: MeshJS caches
  // its set for ten seconds, so a caller that mints moments after its own
  // transaction would be handed inputs that transaction already spent (the node
  // rejects the whole mint as `BadInputsUTxO`). A pure-lovelace UTxO is also
  // what the collateral has to be.
  const utxos = await provider.fetchAddressUTxOs(account.address);
  const col = utxos.find(
    (u) =>
      u.output.amount.length === 1 &&
      BigInt(u.output.amount[0]!.quantity) >= 5_000_000n,
  );
  if (col === undefined)
    throw new Error("mintTestToken: the account has no collateral UTxO");
  return newTxBuilder(provider)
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
    .selectUtxosFrom(utxos)
    .complete();
}

/** Mint `quantity` of `policy`+`tokenName` for `account` via the always-true
 * fixture minting script, and return the transaction hash. Test-only +
 * devnet-only. */
export async function mintTestToken(
  provider: ChainProvider,
  account: Account,
  quantity: bigint,
  policy: string,
  tokenName: string,
): Promise<string> {
  const hash = await signAndSubmit(
    provider,
    account,
    await mintTestTokenParts(provider, account, quantity, policy, tokenName),
  );
  await waitForTx(provider, hash);
  return hash;
}
