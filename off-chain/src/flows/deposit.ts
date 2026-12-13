/**
 * Funding a treasury the way its validator requires.
 *
 * A treasury is a **script** address, and its wallet validator reads a
 * `WalletDatum` off the UTxO it spends. So a plain payment to that address does
 * not fund anything: the UTxO lands with no datum, the script refuses every
 * attempt to spend it, and the ADA is stuck. That is what
 * `preprod-tx --to <treasury address>` would do, and why this module exists
 * instead.
 *
 * A deposit is the same transfer done properly: it *spends* the wallet's own
 * UTxO and re-creates it at the same address with the same datum and more
 * value - the library's `Deposit` redeemer, `mConStr2([outIx])`. The datum is
 * repeated byte for byte as the chain holds it, so nothing here has to
 * reconstruct what the deployment's configuration was. Only the wallet's own
 * `spend` handler runs: no delegated spender is invoked, so a deposit is
 * bounded by nothing but the ledger's own rules (see
 * `smart_wallet/withdrawal.ak`'s `Deposit` branch).
 *
 * `scripts/preprod/deposit.ts` is the CLI over this (`--amount`, `--submit`);
 * the deployment service's `POST /api/daos/:id/fund` is the HTTP one. Both go
 * through here, so neither can drift into a datum-less payment.
 */

import { walletDepositRedeemer } from "@contracts-library/meshjs";
import {
  type Data,
  deserializeAddress,
  deserializeDatum,
  output,
  type PartsInput,
  type PlutusScript,
  spend,
  type UTxO,
} from "@meshsdk/core";

import { scriptByHash, scriptRefCode } from "./chain-recover.js";
import {
  type Account,
  buildWith,
  type ChainProvider,
  landTx,
  spendableUtxos,
} from "./chain.js";
import { WALLET_TOKEN_NAME } from "./deploy.js";

/**
 * The label the deposit output carries. The redeemer names that output by label
 * rather than by index, so nothing here depends on where MeshJS puts the change.
 */
const DEPOSIT_OUTPUT = "deposit";

/** The wallet's own state UTxO: the one at its address carrying its NFT. */
function walletStateUtxo(utxos: readonly UTxO[], walletScriptHash: string): UTxO {
  const found = utxos.find(
    (utxo) =>
      utxo.output.plutusData !== undefined &&
      utxo.output.amount.some(
        (asset) =>
          asset.unit === walletScriptHash + WALLET_TOKEN_NAME && asset.quantity === "1",
      ),
  );
  if (found === undefined) {
    throw new Error(
      `none of the ${utxos.length} UTxO(s) at the treasury's address carries its ` +
        `state token (${walletScriptHash}${WALLET_TOKEN_NAME}) with an inline datum - ` +
        `is this the address the deployment recorded?`,
    );
  }
  return found;
}

/**
 * A datum as the chain holds it, in the shape MeshJS's builder encodes.
 *
 * `deserializeDatum` gives back its own tagged objects (`{int}`, `{bytes}`,
 * `{list}`, `{map}`, `{constructor, fields}`), which are *not* what the builder
 * takes: it takes a plain number for an integer, a hex string for a byte string,
 * an array for a list, a `Map` for an association map, and `{alternative,
 * fields}` for a constructor - the same model the contracts library builds its
 * datums with (`mConStr0([...])` over a JS `Map`). Handing it the decoded object
 * unchanged fails inside MeshJS, so the datum is translated here, and nothing
 * about its value changes.
 */
function meshJsData(value: unknown): Data {
  if (Array.isArray(value)) return value.map(meshJsData) as never;
  if (value !== null && typeof value === "object") {
    const node = value as Record<string, unknown>;
    if ("int" in node) return node.int as never;
    if ("bytes" in node) return node.bytes as never;
    if ("list" in node) return (node.list as unknown[]).map(meshJsData) as never;
    if ("map" in node) {
      const entries = (node.map as { k: unknown; v: unknown }[]).map(
        (entry) => [meshJsData(entry.k), meshJsData(entry.v)] as const,
      );
      return new Map(entries) as never;
    }
    if ("constructor" in node) {
      return {
        alternative: node.constructor,
        fields: (node.fields as unknown[]).map(meshJsData),
      } as never;
    }
    throw new Error(`unexpected datum node with keys: ${Object.keys(node).join(", ")}`);
  }
  return value as never;
}

/**
 * The wallet's own script, as the deployment published it. Its hash *is* the
 * wallet address's payment credential, so the script is read back by that hash:
 * from the UTxO the deployment published it on when the provider hands the
 * reference script back (`scriptRef`, which the local store does), and from the
 * store's hash-to-code route when it does not (Blockfrost).
 */
async function walletScriptOf(
  provider: ChainProvider,
  utxos: readonly UTxO[],
  walletScriptHash: string,
): Promise<PlutusScript> {
  for (const utxo of utxos) {
    const ref = utxo.output.scriptRef;
    if (ref === undefined) continue;
    try {
      return scriptRefCode(ref);
    } catch {
      // Not a reference script this reader knows (some providers report its
      // *hash* here): ask the store for the code by hash instead.
    }
  }
  return await scriptByHash(provider, walletScriptHash);
}

/** What a deposit spends and what it pays back, before anything is built. */
export interface DepositPlan {
  /** The parts of the deposit transaction, ready for a builder. */
  parts: PartsInput;
  /** The wallet's own UTxO the deposit spends. */
  walletUtxo: UTxO;
  /** The wallet's script, read back off the chain by its own hash. */
  walletScript: PlutusScript;
  /** Lovelace the deposit adds. */
  amount: bigint;
}

/**
 * Plan a deposit of `amount` lovelace into the treasury at `walletAddress`.
 *
 * Read-only: it reads the wallet's state UTxO and its script off the chain and
 * returns the parts. Nothing is built or submitted.
 */
export async function depositParts(
  provider: ChainProvider,
  walletAddress: string,
  amount: bigint,
): Promise<DepositPlan> {
  const { scriptHash: walletScriptHash } = deserializeAddress(walletAddress);
  const walletUtxos = await provider.fetchAddressUTxOs(walletAddress);
  const walletUtxo = walletStateUtxo(walletUtxos, walletScriptHash);
  const walletScript = await walletScriptOf(provider, walletUtxos, walletScriptHash);

  // The wallet's own value plus the deposit: same address, same datum -
  // repeated as the chain holds it, so nothing depends on the deployment's
  // configuration.
  const value = walletUtxo.output.amount.map((asset) =>
    asset.unit === "lovelace"
      ? { unit: asset.unit, quantity: (BigInt(asset.quantity) + amount).toString() }
      : asset,
  );
  const parts = [
    spend.plutus({
      utxo: walletUtxo,
      script: walletScript,
      redeemer: {
        data: (tx: { output: (label: string) => number }) =>
          walletDepositRedeemer(tx.output(DEPOSIT_OUTPUT)),
      },
    }),
    output({
      label: DEPOSIT_OUTPUT,
      address: walletUtxo.output.address,
      value,
      // The chain holds the datum as CBOR, and the wallet's own validator runs
      // `UnConstrData` over whatever this output carries: hand MeshJS the
      // decoded `Data`, because a bare CBOR string would be written as a byte
      // string and the spend would be refused.
      datum: {
        type: "inline",
        data: meshJsData(deserializeDatum(walletUtxo.output.plutusData as string)),
      },
    }),
  ] as PartsInput;

  return { parts, walletUtxo, walletScript, amount };
}

/**
 * Deposit `amount` lovelace into the treasury at `walletAddress`, paid and
 * signed by `payer`, and wait for the chain to show it. Returns the tx hash.
 */
export async function depositInto(p: {
  provider: ChainProvider;
  payer: Account;
  walletAddress: string;
  amount: bigint;
  log?: (message: string) => void;
}): Promise<string> {
  const { provider, payer, walletAddress, amount } = p;
  const plan = await depositParts(provider, walletAddress, amount);
  return await landTx(
    provider,
    `deposit ${amount} lovelace into ${walletAddress.slice(0, 20)}...`,
    async (nowMs) =>
      buildWith(
        provider,
        payer,
        plan.parts,
        spendableUtxos(await provider.fetchAddressUTxOs(payer.address)),
        nowMs,
      ),
    [payer],
    p.log ?? (() => {}),
  );
}
