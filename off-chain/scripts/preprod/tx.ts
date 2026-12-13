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
 * it to the network from here instead.
 *
 * The destination defaults to the funder's own address, so a plain run moves
 * nothing but the fee. `--to` pays an explicit address instead - the one way to
 * send funds somewhere that is not this wallet, e.g. an existing DAO's treasury
 * on preprod, to show the money arriving where that DAO's bounds govern it. The
 * address is decoded and its network checked before anything is built, so a
 * typo, a truncated bech32 or an address on another network is refused rather
 * than paid.
 *
 *   just -f off-chain/Justfile preprod-tx                 # build, do not send
 *   just -f off-chain/Justfile preprod-tx --submit        # build and send
 *   just -f off-chain/Justfile preprod-tx --amount 5000000   # ADA 5, not 1
 *   just -f off-chain/Justfile preprod-tx --to addr_test1... --amount 2000000
 *
 * See docs/preprod.md. Needs the same network in `../.env` that the wallet's
 * ADA is on.
 */

import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { deserializeAddress } from "@meshsdk/core";
import {
  devnetFunder,
  makeProvider,
  NETWORK_NAME,
  ON_DEVNET,
  signAndSubmit
} from "../lib/devnet.js";
import {
  describeError,
  newTxBuilder,
  spendableUtxos,
  waitForTx
} from "../../src/flows/chain.js";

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

/** Where to pay, when `--to` names an address; undefined means the wallet itself. */
function destinationFromArgv(argv: readonly string[]): string | undefined {
  const at = argv.indexOf("--to");
  if (at === -1) return undefined;
  const raw = argv[at + 1];
  if (raw === undefined || raw.startsWith("--")) {
    throw new Error("--to wants an address, got nothing");
  }
  return raw;
}

/**
 * An address to pay, checked before anything is built. `deserializeAddress` is
 * the bech32/checksum test: it throws on a truncated or mistyped address, which
 * is the mistake that would burn the funds. The network is checked too - a
 * mainnet address on a testnet network is a payment to nowhere.
 */
function checkedDestination(address: string): string {
  try {
    deserializeAddress(address);
  } catch (err) {
    throw new Error(
      `--to is not a decodable address (${describeError(err)}): ${address}`,
    );
  }
  const mainnet = address.startsWith("addr1");
  if (NETWORK_NAME === "mainnet" && !mainnet) {
    throw new Error("--to is a testnet address but this machine is on mainnet");
  }
  if (NETWORK_NAME !== "mainnet" && mainnet) {
    throw new Error(
      `--to is a mainnet address but this machine is configured for ${NETWORK_NAME}`,
    );
  }
  return address;
}

const AMOUNT = amountFromArgv(process.argv);
const SUBMIT = process.argv.includes("--submit");
/** The `--to` value, unresolved: `main` validates it, so a refusal reads cleanly. */
const DESTINATION_RAW = destinationFromArgv(process.argv);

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
  const DESTINATION =
    DESTINATION_RAW === undefined ? undefined : checkedDestination(DESTINATION_RAW);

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

  const to = DESTINATION ?? funder.address;
  // Pay the amount to the destination and let Mesh balance the rest:
  // `selectUtxosFrom` picks the wallets' UTxOs and covers the fee from them, so
  // the wallet ends up with everything except the fee and min-UTxO rounding.
  // (Supplying the input by hand *and* an empty selection asks Mesh to fund the
  // output twice, which fails with "no UTxOs are given for the payer".)
  const built = await newTxBuilder(provider)
    .txOut(to, [{ unit: "lovelace", quantity: AMOUNT.toString() }])
    .changeAddress(funder.address)
    .selectUtxosFrom(spendableUtxos(await funder.wallet.getUtxos()))
    .complete();

  const signed = await funder.wallet.signTx(built, true);

  console.log("");
  console.log(`built a real transaction over the wallet's own UTxOs:`);
  console.log(
    `  pays:   ${AMOUNT} lovelace to ${to}` +
      `${DESTINATION === undefined ? " (the wallet itself)" : ""}`,
  );
  if (DESTINATION !== undefined) {
    console.log(
      `  note:   that is not this wallet's address - the funds leave it, and a ` +
        `script address only becomes spendable if the output carries the datum its ` +
        `validator reads (\`preprod-deposit\` funds a treasury that way)`,
    );
  }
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
