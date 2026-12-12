/**
 * Put funds into an existing DAO's treasury, the way its validator requires.
 *
 * A treasury is a **script** address, and its wallet validator reads a
 * `WalletDatum` off the UTxO it spends. So a plain payment to that address does
 * not fund anything: the UTxO lands with no datum, the script refuses every
 * attempt to spend it, and the ADA is stuck. That is what
 * `preprod-tx --to <treasury address>` would do, and why this script exists
 * instead.
 *
 * A deposit is the same transfer done properly: it *spends* the wallet's own
 * UTxO and re-creates it at the same address with the same datum and more
 * value - the library's `Deposit` redeemer, `mConStr2([outIx])`. The datum is
 * repeated byte for byte as the chain holds it, so nothing here has to
 * reconstruct what the deployment's configuration was.
 *
 *   just -f off-chain/Justfile preprod-deposit                  # build only
 *   just -f off-chain/Justfile preprod-deposit --amount 5000000 --submit
 *
 * The treasury is the one `../.env` records for the network this machine is
 * configured for (`preprod-setup` and `demo-boot` write it). ADA only: a token
 * deposit would also have to be merged into the wallet's value per unit. See
 * docs/preprod.md.
 */

import { walletDepositRedeemer } from "@contracts-library/meshjs";
import {
  type Data,
  deserializeAddress,
  deserializeDatum,
  output,
  spend,
  type PlutusScript,
  type UTxO,
} from "@meshsdk/core";
import {
  buildWith,
  describeError,
  devnetFunder,
  makeProvider,
  NETWORK_NAME,
  ON_DEVNET,
  signAndSubmit,
  spendableUtxos,
  waitForTx,
} from "../lib/devnet.js";
import { scriptByHash, scriptRefCode } from "../lib/chain-recover.js";
import { WALLET_TOKEN_NAME } from "../lib/deploy.js";
import { recordFor } from "../lib/treasury-env.js";

/** Lovelace moved into the treasury: 5 ADA by default. */
function amountFromArgv(argv: readonly string[]): bigint {
  const at = argv.indexOf("--amount");
  if (at === -1) return 5_000_000n;
  const raw = argv[at + 1];
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `--amount wants a positive number of lovelace, got ${raw ?? "(nothing)"}`,
    );
  }
  return BigInt(parsed);
}

const AMOUNT = amountFromArgv(process.argv);
const SUBMIT = process.argv.includes("--submit");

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
        `is this the address ../.env records for ${NETWORK_NAME}?`,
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
  return await scriptByHash(walletScriptHash);
}

async function main(): Promise<void> {
  const provider = makeProvider();
  const funder = await devnetFunder(provider, 0n);
  console.log(`network: ${NETWORK_NAME}${ON_DEVNET ? " (a devnet)" : ""}`);
  console.log(`funder:  ${funder.address}`);

  const record = recordFor(NETWORK_NAME);
  if (record === null || record.network !== NETWORK_NAME) {
    throw new Error(
      `../.env records no treasury for ${NETWORK_NAME}. Deploy one first ` +
        `(\`just -f off-chain/Justfile preprod-setup\`) or run the demo boot.`,
    );
  }
  const walletAddress = record.addresses.wallet;
  if (walletAddress === undefined) {
    throw new Error(`../.env records a treasury for ${NETWORK_NAME} with no wallet address`);
  }
  const { scriptHash: walletScriptHash } = deserializeAddress(walletAddress);
  console.log(`treasury: ${walletAddress}`);

  const walletUtxos = await provider.fetchAddressUTxOs(walletAddress);
  const walletUtxo = walletStateUtxo(walletUtxos, walletScriptHash);
  const walletScript = await walletScriptOf(walletUtxos, walletScriptHash);
  const held = walletUtxo.output.amount.find((asset) => asset.unit === "lovelace");
  console.log(
    `holds:   ${Number(held?.quantity ?? "0") / 1e6} ADA at ${walletUtxo.input.txHash.slice(0, 16)}...`,
  );

  // The wallet's own value plus the deposit: same address, same datum - repeated
  // as the chain holds it, so nothing depends on the deployment's configuration.
  const value = walletUtxo.output.amount.map((asset) =>
    asset.unit === "lovelace"
      ? { unit: asset.unit, quantity: (BigInt(asset.quantity) + AMOUNT).toString() }
      : asset,
  );
  const parts = [
    spend.plutus({
      utxo: walletUtxo,
      script: walletScript,
      redeemer: { data: (tx: { output: (label: string) => number }) =>
          walletDepositRedeemer(tx.output(DEPOSIT_OUTPUT)) },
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
  ];

  const built = await buildWith(
    provider,
    funder,
    parts,
    spendableUtxos(await provider.fetchAddressUTxOs(funder.address)),
  );

  console.log("");
  console.log(`built a deposit of ${AMOUNT} lovelace into the treasury:`);
  console.log(`  spends: ${walletUtxo.input.txHash.slice(0, 16)}... (the wallet's own UTxO)`);
  console.log(`  pays:   ${Number(AMOUNT) / 1e6} ADA back to the same address, same datum`);

  if (!SUBMIT) {
    console.log("");
    console.log("not submitted. Re-run with --submit to send it from here.");
    return;
  }

  const txId = await signAndSubmit(funder, built);
  console.log(`  tx id:  ${txId}`);
  await waitForTx(provider, txId);

  const after = await provider.fetchAddressUTxOs(walletAddress);
  const grown = after.find(
    (utxo) =>
      utxo.output.plutusData !== undefined &&
      utxo.output.amount.some(
        (asset) => asset.unit === walletScriptHash + WALLET_TOKEN_NAME,
      ),
  );
  const now = grown?.output.amount.find((asset) => asset.unit === "lovelace");
  console.log("");
  console.log(
    `deposited and seen on ${NETWORK_NAME}: the treasury now holds ` +
      `${Number(now?.quantity ?? "0") / 1e6} ADA`,
  );
}

main().catch((err: unknown) => {
  console.error(`\n${describeError(err)}`);
  process.exitCode = 1;
});
