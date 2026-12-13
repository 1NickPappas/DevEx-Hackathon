/**
 * Put funds into an existing DAO's treasury, the way its validator requires.
 *
 * The deposit itself lives in `lib/deposit.ts` (a plain payment to a treasury's
 * script address lands a datum-less UTxO the wallet can never spend); this is
 * the CLI over it. The treasury is the one `../.env` records for the network
 * this machine is configured for (`preprod-setup` and `demo-boot` write it).
 *
 *   just -f off-chain/Justfile preprod-deposit                  # build only
 *   just -f off-chain/Justfile preprod-deposit --amount 5000000 --submit
 *
 * ADA only: a token deposit would also have to be merged into the wallet's value
 * per unit. See docs/preprod.md.
 */

import { deserializeAddress } from "@meshsdk/core";

import {
  devnetFunder,
  makeProvider,
  NETWORK_NAME,
  ON_DEVNET,
  signAndSubmit
} from "../lib/devnet.js";
import {
  buildWith,
  describeError,
  spendableUtxos,
  waitForTx
} from "../../src/flows/chain.js";
import {
  depositParts
} from "../../src/flows/deposit.js";
import {
  WALLET_TOKEN_NAME
} from "../../src/flows/deploy.js";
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
  console.log(`treasury: ${walletAddress}`);

  const plan = await depositParts(provider, walletAddress, AMOUNT);
  const held = plan.walletUtxo.output.amount.find((asset) => asset.unit === "lovelace");
  console.log(
    `holds:   ${Number(held?.quantity ?? "0") / 1e6} ADA at ${plan.walletUtxo.input.txHash.slice(0, 16)}...`,
  );

  const built = await buildWith(
    provider,
    funder,
    plan.parts,
    spendableUtxos(await provider.fetchAddressUTxOs(funder.address)),
  );

  console.log("");
  console.log(`built a deposit of ${AMOUNT} lovelace into the treasury:`);
  console.log(`  spends: ${plan.walletUtxo.input.txHash.slice(0, 16)}... (the wallet's own UTxO)`);
  console.log(`  pays:   ${Number(AMOUNT) / 1e6} ADA back to the same address, same datum`);

  if (!SUBMIT) {
    console.log("");
    console.log("not submitted. Re-run with --submit to send it from here.");
    return;
  }

  const txId = await signAndSubmit(funder, built);
  console.log(`  tx id:  ${txId}`);
  await waitForTx(provider, txId);

  const { scriptHash: walletScriptHash } = deserializeAddress(walletAddress);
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
