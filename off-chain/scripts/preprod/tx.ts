/**
 * Prepare a transaction that spends the funder's own UTxOs and pays itself
 * back, on whichever network this machine is configured for.
 *
 * This is the preprod counterpart to the devnet flows, and deliberately not one
 * of them: the flows run whole scenarios (`treasury-assemble`, `govern`,
 * `registry`) that brew a throwaway wallet and top it up from the local
 * devnet's faucet. Off a devnet there is no faucet and no throwaway wallet -
 * the funder is the MNEMONIC in `../.env`, holding real testnet ADA - so this
 * does the one thing that is safe and useful there: it shows the wallet's own
 * UTxOs, builds a real transaction over them, and reports what it costs.
 *
 * It does not move money unless asked. A run *builds* the transaction, prints
 * its inputs, outputs and fee, and leaves the signed CBOR on disk for you to
 * submit yourself (`cardano-cli`, a wallet, the Submit API). `--submit` hands
 * it to the network from here instead. Either way the spend is the funder's own
 * and the destination is the funder's own address, so a run can never send the
 * treasury's or anyone else's money anywhere.
 *
 *   just -f off-chain/Justfile preprod-tx                 # build, do not send
 *   just -f off-chain/Justfile preprod-tx --submit        # build and send
 *   just -f off-chain/Justfile preprod-tx --amount 5000000   # ADA 5, not 1
 *
 * See docs/preprod.md. Needs the same network in `../.env` that the wallet's
 * ADA is on.
 */

import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  describeError,
  devnetFunder,
  makeProvider,
  NETWORK_NAME,
  newTxBuilder,
  ON_DEVNET,
  signAndSubmit,
  spendableUtxos,
  waitForTx,
} from "../lib/devnet.js";

/** Lovelace moved: 1 ADA by default. A real spend on the wallet's own money. */
function amountFromArgv(argv: readonly string[]): bigint {
  const at = argv.indexOf("--amount");
  if (at === -1) return 1_000_000n;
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

/** Where the signed transaction is left for whoever submits it. */
const OUT_PATH = resolve(process.cwd(), ".preprod-tx.cbor");

/** Lovelace in one UTxO's amount list. */
function lovelaceOf(amount: readonly { unit: string; quantity: string }[]): bigint {
  const found = amount.find((asset) => asset.unit === "lovelace");
  return found === undefined ? 0n : BigInt(found.quantity);
}

async function main(): Promise<void> {
  const provider = makeProvider();
  const funder = await devnetFunder(provider);

  console.log(`network: ${NETWORK_NAME}${ON_DEVNET ? " (a devnet)" : ""}`);
  console.log(`funding wallet: ${funder.address}`);

  const utxos = await provider.fetchAddressUTxOs(funder.address);
  const available = utxos.reduce((sum, utxo) => sum + lovelaceOf(utxo.output.amount), 0n);
  console.log(
    `balance: ${available} lovelace (${Number(available) / 1e6} ADA) across ${utxos.length} UTxO(s)`,
  );
  if (available < AMOUNT) {
    throw new Error(
      `the wallet holds ${available} lovelace, less than the ${AMOUNT} this transaction ` +
        `moves. Fund it and retry, or build a smaller one with --amount.`,
    );
  }

  // Pay the amount back to the same address and let Mesh balance the rest:
  // `selectUtxosFrom` picks the wallets' UTxOs and covers the fee from them, so
  // the wallet ends up with everything except the fee and min-UTxO rounding.
  // (Supplying the input by hand *and* an empty selection asks Mesh to fund the
  // output twice, which fails with "no UTxOs are given for the payer".)
  const built = await newTxBuilder(provider)
    .txOut(funder.address, [{ unit: "lovelace", quantity: AMOUNT.toString() }])
    .changeAddress(funder.address)
    .selectUtxosFrom(spendableUtxos(await funder.wallet.getUtxos()))
    .complete();

  const signed = await funder.wallet.signTx(built, true);

  console.log("");
  console.log(`built a real transaction over the wallet's own UTxOs:`);
  console.log(`  pays:   ${AMOUNT} lovelace back to the same address`);
  console.log(`  signed: ${OUT_PATH}`);

  if (!SUBMIT) {
    console.log("");
    console.log(`not submitted. Send it yourself with, for example:`);
    console.log(`  cardano-cli conway transaction submit --tx-file ${OUT_PATH}`);
    console.log(`or re-run with --submit to have this machine submit it.`);
    await writeFile(OUT_PATH, signed);
    return;
  }

  const txId = await signAndSubmit(funder, built);
  console.log(`  tx id:  ${txId}`);
  await writeFile(OUT_PATH, signed);
  await waitForTx(provider, txId);
  console.log("");
  console.log(`submitted and seen on ${NETWORK_NAME}.`);
}

main().catch((err: unknown) => {
  console.error(`\n${describeError(err)}`);
  process.exitCode = 1;
});
