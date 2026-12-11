/**
 * Staking - what the treasury's wallet actually does about its stake credential.
 *
 * The pitch claims "idle ada in the smart_wallet stays delegated, earning native
 * staking rewards". Before proving anything, this flow establishes what is
 * implemented:
 *
 *   - the library's `smartWalletScriptAddress` builds the wallet's address with
 *     **no** stake credential (an enterprise script address), and every builder
 *     in this repo - `assemble.ts` included - uses it. The ada in the shipped
 *     wallet is therefore not delegated at all, and earns nothing. The first
 *     check pins exactly that;
 *   - the library's `validate_mint` checks only the **payment** credential of the
 *     wallet output, and documents that the stake credential chosen at mint is
 *     permanent: every later path (spend, deposit, update, close) requires the
 *     continuation at the input's address (`smart_wallet/checks.ak`:
 *     `output.address == old_address`).
 *
 * So the property the pitch needs is a property of the **contract**, not of the
 * shipped deployment: mint the wallet at a base address whose stake credential is
 * registered and delegated, and no spend can move the wallet off it. This flow
 * proves that end to end on the devnet - mint at a base address, register and
 * delegate the credential to the pool the devnet's block producer operates, spend
 * the wallet in bounds through the library's own builder, and read the delegation
 * back - then proves the rule that makes it structural: a spend whose
 * continuation leaves the base address is refused by the wallet validator.
 *
 * Nothing on-chain changes: the gap is off-chain (the library's address builder
 * omits the stake credential), which is why the first check is a finding about
 * the shipped deployment rather than about the contract.
 *
 * Note what is deliberately NOT claimed: rewards. A devnet epoch is 600 slots
 * (~10 minutes) and rewards settle epochs later, so a flow run can prove the
 * delegation state - registered, delegated, and preserved across a spend - but
 * not accrued rewards. The read-back prints the account's rewards for honesty.
 */
import { pathToFileURL } from "node:url";

import {
  authorizationParts,
  launchParts,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  walletConfigToData,
  walletDatumToData,
  walletMintRedeemer,
  walletSpendParts,
  walletSpendRedeemer,
  type Credential,
  type WalletDatum,
} from "@contracts-library/meshjs";
import {
  type AccountInfo,
  certificate,
  deserializeAddress,
  guard,
  mint,
  output,
  type PartEntry,
  type PartsInput,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  serializePlutusScript,
  serializePoolId,
  serializeRewardAddress,
  spend,
  stringToHex,
  type UTxO,
} from "@meshsdk/core";

import { Checks, counts, describeError, printReport, type Report } from "../lib/checks.js";
import { attributeRefusal, firstLine, type RefusalExpectation } from "../lib/refusal.js";
import {
  type Account,
  buildWith,
  fundedAccount,
  makeProvider,
  NETWORK_ID,
  scriptOutputOf,
  signAndSubmit,
  STORE_URL,
  waitForTx,
  type YaciProvider,
} from "../lib/devnet.js";

/** The wallet's identifying NFT name - the same one `assemble.ts` mints. */
const WALLET_TOKEN_NAME = stringToHex("treasury");
/** The M-of-N floor the wallet's `WalletConfig` carries (one member, one vote). */
const THRESHOLD = 1;
/** Lovelace in the wallet's first output. */
const WALLET_MIN_COIN = 5_000_000n;
/** Label of the wallet's continuation output, which the mint redeemer points at. */
const WALLET_OUTPUT = "wallet";
/** The devnet's `keyDeposit` protocol parameter, stated on the certificate. */
const KEY_DEPOSIT = 2_000_000n;
/** Ada paid out of the wallet by the in-bounds spend. */
const PAYOUT = 1_000_000n;

/**
 * Mirror of the library's `walletMintParts` with one difference: the wallet
 * output sits at `address` instead of `smartWalletScriptAddress(script)`, so the
 * wallet can carry a stake credential - the mint rule checks only the payment
 * credential. No delegated scripts are registered: both datum maps are empty.
 */
function walletMintAtAddress(p: {
  script: PlutusScript;
  address: string;
  walletTokenName: string;
  seedUtxo: UTxO;
  datum: WalletDatum;
  admin: Credential;
}): PartsInput {
  const policyId = resolveScriptHash(p.script.code, p.script.version);
  return [
    authorizationParts(p.admin, undefined),
    mint.plutus({
      script: p.script,
      redeemer: { data: (tx) => walletMintRedeemer(tx.output(WALLET_OUTPUT)) },
      assets: { [p.walletTokenName]: 1n },
    }),
    spend.pubKey({ utxo: p.seedUtxo }),
    output({
      label: WALLET_OUTPUT,
      address: p.address,
      value: {
        lovelace: WALLET_MIN_COIN,
        [policyId + p.walletTokenName]: 1n,
      },
      datum: { type: "inline", data: walletDatumToData(p.datum) },
    }),
  ];
}

/**
 * Mirror of the library's `walletSpendParts` with one difference: the wallet's
 * continuation goes to `continuationAddress` instead of the input's address,
 * which the library hardcodes. It is how this flow attempts the spend that would
 * move the wallet off its base address and shed its stake credential.
 */
function walletSpendTo(p: {
  script: PlutusScript;
  walletUtxo: UTxO;
  settingsUtxo: UTxO;
  datum: WalletDatum;
  continuationAddress: string;
  signers: string[];
}): PartEntry[] {
  return [
    p.signers.map((keyHash) => guard.pubKey({ keyHash })),
    spend.plutus({
      utxo: p.walletUtxo,
      script: p.script,
      redeemer: { data: walletSpendRedeemer() },
    }),
    referenceInput({ utxo: p.settingsUtxo }),
    output({
      label: WALLET_OUTPUT,
      address: p.continuationAddress,
      value: p.walletUtxo.output.amount,
      datum: { type: "inline", data: walletDatumToData(p.datum) },
    }),
  ];
}

/**
 * Poll the indexer until the stake address reports `pool` as its delegation (or
 * the deadline passes), and return the last account read. Delegation lands with
 * the certificate's block; the indexer can lag a block behind.
 */
async function waitForDelegation(
  provider: YaciProvider,
  stakeAddress: string,
  pools: string[],
): Promise<AccountInfo> {
  let account = await provider.fetchAccountInfo(stakeAddress);
  const deadline = Date.now() + 30_000;
  while (!pools.includes(account.poolId ?? "") && Date.now() < deadline) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 1_000);
    await promise;
    account = await provider.fetchAccountInfo(stakeAddress);
  }
  return account;
}

// ------------------------------------------------------------------- the run

export async function runStaking(): Promise<Report> {
  const checks = new Checks();
  try {
    const provider = makeProvider();
    console.log(`Connecting to the Yaci devnet at ${STORE_URL} ...`);
    const owner = await fundedAccount(provider, [10_000, 10_000, 5_000]);
    const payee = await fundedAccount(provider, [2_000]);
    const ownerCred: Credential = { kind: "key", hash: owner.keyHash };

    /** Build, sign with the payer, submit and wait; the ledger must accept it. */
    async function accepted(
      label: string,
      payer: Account,
      parts: PartsInput,
    ): Promise<string> {
      let hash: string;
      try {
        const tx = await buildWith(provider, payer, parts);
        hash = await signAndSubmit(payer, tx);
        await waitForTx(provider, hash);
      } catch (err) {
        checks.fail(label, `expected ACCEPTED, got: ${firstLine(err)}`);
        throw err;
      }
      checks.pass(label, `accepted (${hash.slice(0, 16)}...)`);
      return hash;
    }

    /**
     * Build, expecting the script layer to refuse it. A refusal only counts when
     * it is a script refusal naming the script the check belongs to.
     */
    async function refused(
      label: string,
      expected: RefusalExpectation,
      build: () => Promise<string>,
    ): Promise<void> {
      let failure: unknown;
      let tx: string | undefined;
      try {
        tx = await build();
      } catch (err) {
        failure = err;
      }
      if (failure === undefined) {
        checks.fail(label, `the transaction was ACCEPTED (${tx?.slice(0, 16)}...)`);
        return;
      }
      const refusal = attributeRefusal(failure, expected);
      const hashes = Array.isArray(expected.hash) ? expected.hash : [expected.hash];
      const actual =
        refusal.script === undefined
          ? " (no script hash reported)"
          : ` [script ${refusal.script}]`;
      if (refusal.matched) {
        checks.pass(
          label,
          `refused by ${hashes.join(" | ")} (${expected.purpose ?? "any purpose"})\n` +
            `evaluator:  ${refusal.message}${actual}`,
        );
        return;
      }
      checks.fail(
        label,
        `refused, but NOT by ${hashes.join(" | ")} (${expected.purpose ?? "any purpose"}):\n` +
          `${refusal.message}${actual}`,
      );
    }

    // --- the base M-of-N config (the wallet's `WalletConfig`) ----------------
    const configSeed = (await owner.wallet.getUtxos())[0];
    const config = settingsScript({
      seedUtxo: configSeed.input,
      proposeAuth: ownerCred,
      applyAuth: ownerCred,
      applyDelay: 4_000,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const configAddr = settingsScriptAddress(config, NETWORK_ID);
    const configPolicy = resolveScriptHash(config.code, config.version);
    const configHash = await accepted(
      "launch the wallet's M-of-N config (one member, threshold one)",
      owner,
      launchParts({
        script: config,
        seedUtxo: configSeed,
        datum: {
          current: walletConfigToData({
            members: [owner.keyHash],
            threshold: THRESHOLD,
          }),
          next: null,
          nextApply: null,
        },
        applyAuth: ownerCred,
        networkId: NETWORK_ID,
      }),
    );
    const configUtxo = await scriptOutputOf(provider, configHash, configAddr);

    // --- the wallet, and the two addresses it can sit at ---------------------
    const walletSeed = (await owner.wallet.getUtxos())[0];
    const wallet = smartWalletScript({
      seedUtxo: walletSeed.input,
      settingsPolicy: configPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: WALLET_TOKEN_NAME,
      admin: ownerCred,
    });
    const walletHash = resolveScriptHash(wallet.code, wallet.version);
    /** What the library's own builder produces (used by every deployment here). */
    const walletAddr = smartWalletScriptAddress(wallet, NETWORK_ID);
    /** The same script, with the owner's key as the address's stake credential. */
    const walletBaseAddr = serializePlutusScript(
      wallet,
      owner.keyHash,
      NETWORK_ID,
    ).address;
    /** The reward account those two spellings of the wallet share. */
    const stakeAddress = serializeRewardAddress(owner.keyHash, false, NETWORK_ID);

    checks.scenario("what the shipped wallet does about stake");
    const shipped = deserializeAddress(walletAddr);
    // `deserializeAddress` spells an absent stake part as an empty string.
    const shippedStake = shipped.stakeCredentialHash || undefined;
    checks.record(
      "the library's builder puts the wallet at an enterprise address: no stake credential, so the ada in it cannot be delegated",
      shipped.scriptHash === walletHash && shippedStake === undefined,
      `smartWalletScriptAddress(Script(${walletHash.slice(0, 12)}...)) = ${walletAddr}; ` +
        `payment = Script(${shipped.scriptHash?.slice(0, 12)}...), ` +
        `stake credential: ${shippedStake ?? "(none)"} - ` +
        `the wallet flow in this repo (assemble.ts) mints with this builder, ` +
        `so the shipped wallet's ada is not delegated`,
    );

    checks.scenario("a wallet minted with a stake credential");
    const walletDatum: WalletDatum = { spenders: [], depositors: [] };
    const mintHash = await accepted(
      "mint the wallet at a base address (payment = the wallet script, stake = the owner's key)",
      owner,
      walletMintAtAddress({
        script: wallet,
        address: walletBaseAddr,
        walletTokenName: WALLET_TOKEN_NAME,
        seedUtxo: walletSeed,
        datum: walletDatum,
        admin: ownerCred,
      }),
    );
    let walletUtxo = await scriptOutputOf(provider, mintHash, walletBaseAddr);
    const atBase = deserializeAddress(walletUtxo.output.address);
    checks.record(
      "the mint rule accepts a base address: it checks only the payment credential",
      walletUtxo.output.address === walletBaseAddr &&
        atBase.scriptHash === walletHash &&
        atBase.stakeCredentialHash === owner.keyHash,
      `wallet UTxO ${walletUtxo.input.txHash.slice(0, 16)}...#${walletUtxo.input.outputIndex} ` +
        `at ${walletUtxo.output.address}; payment = Script(${atBase.scriptHash?.slice(0, 12)}...), ` +
        `stake credential = Key(${atBase.stakeCredentialHash?.slice(0, 12)}...)`,
    );

    checks.scenario("the stake credential, registered and delegated");
    // The pool the devnet's block producer operates: its cold key hash is the
    // block's slot leader, which is the pool id.
    const poolHex = (await provider.fetchLatestBlock()).slotLeader;
    const poolId = serializePoolId(poolHex);
    await accepted(
      `register and delegate the wallet's stake credential to ${poolId}`,
      owner,
      [
        certificate.stakeRegistrationAndDelegation({
          stake: { type: "KEY", value: owner.keyHash },
          pool: poolHex,
          deposit: KEY_DEPOSIT,
        }),
      ],
    );
    const account = await waitForDelegation(provider, stakeAddress, [
      poolId,
      poolHex,
    ]);
    checks.record(
      "the chain reports the wallet's stake credential registered and delegated to that pool",
      account.poolId === poolId || account.poolId === poolHex,
      `accounts/${stakeAddress} -> pool_id ${account.poolId ?? "(none)"} ` +
        `(expected ${poolId} / ${poolHex}); controlled ${account.balance} lovelace; ` +
        `rewards ${account.rewards} - delegation state, not accrual: ` +
        `rewards settle at epoch boundaries`,
    );

    checks.scenario("a spend does not undelegate it");
    // (a) The spend that would move the wallet off its base address - and so
    //     shed the stake credential - must be refused by the wallet validator.
    await refused(
      "a spend whose continuation leaves the base address is refused by the wallet validator",
      { hash: walletHash, purpose: "spend" },
      async () =>
        buildWith(
          provider,
          owner,
          walletSpendTo({
            script: wallet,
            walletUtxo,
            settingsUtxo: configUtxo,
            datum: walletDatum,
            continuationAddress: walletAddr,
            signers: [owner.keyHash],
          }),
        ),
    );

    // (b) The in-bounds spend, built by the library's own `walletSpendParts`:
    //     its continuation is the input's address, i.e. the base address.
    const spendHash = await accepted(
      "spend the wallet in bounds: the library's builder keeps the continuation at the input's address",
      owner,
      walletSpendParts({
        script: wallet,
        walletUtxo,
        settingsUtxo: configUtxo,
        datum: walletDatum,
        payoutAddress: payee.address,
        payoutAmount: [{ unit: "lovelace", quantity: PAYOUT.toString() }],
        changeAmount: walletUtxo.output.amount.map((asset) =>
          asset.unit === "lovelace"
            ? {
                unit: asset.unit,
                quantity: (BigInt(asset.quantity) - PAYOUT).toString(),
              }
            : asset,
        ),
        signers: [owner.keyHash],
      }),
    );
    walletUtxo = await scriptOutputOf(provider, spendHash, walletBaseAddr);
    const afterSpend = deserializeAddress(walletUtxo.output.address);
    const accountAfter = await provider.fetchAccountInfo(stakeAddress);
    checks.record(
      "the delegation survives the spend: same base address, same pool",
      walletUtxo.output.address === walletBaseAddr &&
        afterSpend.stakeCredentialHash === owner.keyHash &&
        (accountAfter.poolId === poolId || accountAfter.poolId === poolHex),
      `continuation ${walletUtxo.input.txHash.slice(0, 16)}...#${walletUtxo.input.outputIndex} ` +
        `at ${walletUtxo.output.address} (payment = Script(${afterSpend.scriptHash?.slice(0, 12)}...), ` +
        `stake credential = Key(${afterSpend.stakeCredentialHash?.slice(0, 12)}...)); ` +
        `accounts/${stakeAddress} -> pool_id ${accountAfter.poolId ?? "(none)"}, ` +
        `controlled ${accountAfter.balance} lovelace`,
    );
  } catch (err) {
    return { flow: "staking", checks: checks.checks, error: describeError(err) };
  }
  return { flow: "staking", checks: checks.checks };
}

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runStaking();
  printReport(report);
  const { passed, failed } = counts(report);
  console.log(`\n${passed} checks passed, ${failed} failed.`);
  if (failed > 0 || report.error !== undefined) process.exit(1);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
