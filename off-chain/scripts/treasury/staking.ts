/**
 * Staking - the treasury's stake credential, proved on a devnet.
 *
 * The pitch claims "idle ada in the smart_wallet stays delegated, earning
 * native staking rewards". What makes that true is where the wallet's address
 * puts its stake half: a wallet at an **enterprise** address has no stake
 * credential at all, so its ada cannot be delegated and earns nothing. The
 * library's own `smartWalletScriptAddress` builds exactly that
 * (`serializePlutusScript(script, undefined, networkId)`), so this flow opens by
 * pinning the trap - and `assemble.ts`, the deployment, builds the treasury's
 * address itself, with `stake = the treasury stake credential`.
 *
 * That credential is a **script** (`on-chain/lib/treasury/stake.ak`), which is
 * what makes the property structural rather than a promise:
 *
 *   - `validate_mint` checks only the output's PAYMENT credential, and every
 *     later path (spend, deposit, update, close) requires the continuation at
 *     the input's address, so a wallet minted at a base address cannot be moved
 *     off it, and its stake credential cannot be swapped;
 *   - registration is permissionless (`accept_registration` accepts the
 *     deposit-carrying `RegisterCredential` and refuses everything else), so the
 *     credential can be brought to life by anyone;
 *   - **delegation is a DAO decision**. The `publish` rule refuses every
 *     certificate but registration unless the transaction closes a poll whose
 *     declared winner is the fixed `treasury_stake_delegation` effect and whose
 *     immutable `results` commit the target pool at index 1. No key moves the
 *     treasury's stake, and a certificate cannot pick its own pool.
 *
 * This flow proves that chain end to end on the devnet: deploy the DAO and the
 * delegation effect, mint the wallet at a base address whose stake is the stake
 * credential, register the credential through its own `publish` handler, close
 * a delegation poll (propose -> vote -> tally -> close with the certificate) and
 * read the controlling pool back off the ledger, then prove the refusals that
 * make it a rule rather than a hope: a delegation certificate with no poll
 * behind it is refused by the stake credential (a paying key is not a vote), a
 * zero withdrawal is refused by it, and a spend whose continuation leaves the
 * base address is refused by the wallet validator.
 *
 * Note what is deliberately NOT claimed: **rewards**. A devnet epoch is ~10
 * minutes, rewards settle epochs later, and a freshly registered reward account
 * holds nothing - so there is no harvest to make, and the withdrawal rule's
 * positive half (a positive withdrawal must land in a wallet continuation)
 * cannot be exercised here. What is exercised is the rule that the credential
 * refuses to act as anyone's zero-withdrawal witness. The delegation state -
 * registered, delegated to the poll's pool, and preserved across a spend - is
 * what a devnet permits asserting, and it is asserted.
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
  spend,
  stringToHex,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  Checks,
  counts,
  describeError,
  printReport,
  type Report
} from "../../src/flows/checks.js";
import {
  delegationCertificate,
  delegationEffect,
  fundStakeToken,
  keyCred,
  launchDao,
  registerScriptCredential,
  rewardAddressOf,
  runPollRound,
  stakeRegistrationPart,
  treasuryStakeScript,
  zeroWithdrawal
} from "../../src/flows/dao-round.js";
import {
  attributeRefusal,
  firstLine,
  type RefusalExpectation
} from "../../src/flows/refusal.js";
import {
  makeProvider,
  signAndSubmit,
  STORE_URL,
  type YaciProvider
} from "../lib/devnet.js";
import {
  chainNowMs,
  type Account,
  buildWith,
  fundedAccount,
  NETWORK_ID,
  scriptOutputOf,
  spendableUtxos,
  waitForTx,
  partsAt,
  type PartsOrNow,
} from "../../src/flows/chain.js";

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
    ...p.signers.map((keyHash) => guard.pubKey({ keyHash })),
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
    const proposer = await fundedAccount(provider, [10_000, 10_000]);
    const voter = await fundedAccount(provider, [10_000, 10_000]);
    const ownerCred = keyCred(owner);

    /** Build, sign with the payer, submit and wait; the ledger must accept it. */
    async function accepted(
      label: string,
      payer: Account,
      parts: PartsOrNow,
    ): Promise<string> {
      let hash: string;
      try {
        const tx = await buildWith(
          provider,
          payer,
          await partsAt(parts, await chainNowMs(provider)),
        );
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
          `refused by ${hashes.join(" | ")} (evaluator part: "${refusal.purpose}")` +
            `\nevaluator:  ${refusal.message}${actual}`,
        );
        return;
      }
      checks.fail(
        label,
        `refused, but NOT by ${hashes.join(" | ")} (${expected.purpose ?? "any purpose"}):\n` +
          `${refusal.message}${actual}`,
      );
    }

    // --- the wallet's M-of-N config (the library `settings` instance) --------
    const configSeed = spendableUtxos(await owner.wallet.getUtxos())[0];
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

    // --- the DAO the stake credential answers to ----------------------------
    //
    // The stake credential's parameters pin the proposal validator and the fixed
    // delegation effect, so both must exist before it does. The DAO is launched
    // rather than merely hashed: a poll needs its thresholds, and a delegation
    // needs a poll.
    const dao = await launchDao({ provider, payer: owner, accepted });
    const effect = delegationEffect(dao.proposalPolicy);
    const effectHash = resolveScriptHash(effect.code, effect.version);
    const effectRegistered = await registerScriptCredential(
      provider,
      owner,
      effectHash,
    );
    console.log(
      `  DAO settings at ${dao.settingsAddr}; delegation effect ${effectHash} ` +
        `(withdraw account registered: ${effectRegistered})`,
    );

    // --- the wallet, and the two addresses it can sit at --------------------
    const walletSeed = spendableUtxos(await owner.wallet.getUtxos())[0];
    const wallet = smartWalletScript({
      seedUtxo: walletSeed.input,
      settingsPolicy: configPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: WALLET_TOKEN_NAME,
      admin: ownerCred,
    });
    const walletHash = resolveScriptHash(wallet.code, wallet.version);
    /** What the library's own builder produces. */
    const walletAddr = smartWalletScriptAddress(wallet, NETWORK_ID);
    /** The treasury's script stake credential: the stake half of its address. */
    const stake = treasuryStakeScript({
      treasuryPaymentHash: walletHash,
      walletTokenName: WALLET_TOKEN_NAME,
      proposalPolicy: dao.proposalPolicy,
      delegationEffect: effectHash,
    });
    const stakeHash = resolveScriptHash(stake.code, stake.version);
    /** The address this deployment mints at: payment = wallet, stake = the credential. */
    const walletBaseAddr = serializePlutusScript(
      wallet,
      stakeHash,
      NETWORK_ID,
    ).address;
    const stakeAddress = rewardAddressOf(stakeHash);

    checks.scenario("the library's builder, and the address the deployment uses");
    const shipped = deserializeAddress(walletAddr);
    // `deserializeAddress` spells an absent stake part as an empty string.
    const shippedStake = shipped.stakeCredentialHash || undefined;
    checks.record(
      "the library's builder puts a wallet at an enterprise address: no stake credential, so the ada in it could not be delegated",
      shipped.scriptHash === walletHash && shippedStake === undefined,
      `smartWalletScriptAddress(Script(${walletHash.slice(0, 12)}...)) = ${walletAddr}; ` +
        `payment = Script(${shipped.scriptHash?.slice(0, 12)}...), ` +
        `stake credential: ${shippedStake ?? "(none)"} - ` +
        `the library hardcodes that; assemble.ts builds the treasury's address itself`,
    );

    const walletDatum: WalletDatum = { spenders: [], depositors: [] };
    const mintHash = await accepted(
      "mint the wallet at a base address (payment = the wallet script, stake = the treasury stake credential)",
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
      "the mint rule accepts the base address: it checks only the payment credential",
      walletUtxo.output.address === walletBaseAddr &&
        atBase.scriptHash === walletHash &&
        atBase.stakeCredentialHash === stakeHash,
      `wallet UTxO ${walletUtxo.input.txHash.slice(0, 16)}...#${walletUtxo.input.outputIndex} ` +
        `at ${walletUtxo.output.address}; payment = Script(${atBase.scriptHash?.slice(0, 12)}...), ` +
        `stake credential = Script(${stakeHash.slice(0, 12)}...) = the treasury stake credential`,
    );

    // --- registration is the credential's own publish rule ------------------
    checks.scenario("the stake credential, registered by its own publish handler");
    await accepted(
      `register the treasury's script stake credential (RegisterCredential, deposit ${KEY_DEPOSIT} lovelace)`,
      owner,
      [stakeRegistrationPart({ stake, deposit: KEY_DEPOSIT })],
    );
    const registered = await provider.fetchAccountInfo(stakeAddress);
    checks.record(
      "the ledger reports the credential registered - the publish rule accepted RegisterCredential",
      registered.active,
      `accounts/${stakeAddress} -> active: ${registered.active}; ` +
        `deposit ${registered.deposit ?? "(not reported)"}; ` +
        `pool_id ${registered.poolId ?? "(none)"}; controlled ${registered.balance} lovelace, ` +
        `rewards ${registered.rewards}`,
    );

    // --- delegation is a DAO decision --------------------------------------
    checks.scenario("delegation is a poll, not a signature");
    // The pool the devnet's block producer operates: its cold key hash is the
    // block's slot leader, which is the pool id.
    const poolHex = (await provider.fetchLatestBlock()).slotLeader;
    const poolId = serializePoolId(poolHex);

    // A certificate with no poll behind it - paying the fee with the owner's key
    // - must be refused by the credential itself.
    await refused(
      "a delegation certificate with no poll behind it (a paying key is not a vote)",
      { hash: stakeHash },
      () =>
        buildWith(provider, owner, [
          delegationCertificate({ stake, pool: poolHex }),
        ]),
    );

    await fundStakeToken(provider, proposer, 1_000_000n);
    await fundStakeToken(provider, voter, 1_000_000n);
    const poll = await runPollRound({
      provider,
      dao,
      proposer,
      voter,
      // `results = [delegation effect, pool]`: option 0 is the executed winner,
      // option 1 is the pool commitment the credential reads.
      results: [effectHash, poolHex],
      label: "delegation poll",
      accepted,
    });
    const delegateHash = await accepted(
      `close the poll with the delegation certificate (pool = results[1] = ${poolId})`,
      proposer,
      await poll.closure(effect, (from) => [
        delegationCertificate({ stake, pool: poolHex }),
        validity({ from }),
      ]),
    );
    const account = await waitForDelegation(provider, stakeAddress, [
      poolId,
      poolHex,
    ]);
    checks.record(
      "the ledger reports the pool the poll committed controlling the treasury's stake",
      account.poolId === poolId || account.poolId === poolHex,
      `delegation tx ${delegateHash.slice(0, 16)}...; accounts/${stakeAddress} -> ` +
        `pool_id ${account.poolId ?? "(none)"} (expected ${poolId} / ${poolHex}); ` +
        `controlled ${account.balance} lovelace; rewards ${account.rewards} - ` +
        `delegation state, not accrual: rewards settle at epoch boundaries and a ` +
        `devnet run is minutes long`,
    );

    // --- what the credential refuses ---------------------------------------
    checks.scenario("what the stake credential refuses");
    await refused(
      "a zero withdrawal (the credential refuses to be anyone's withdraw-0 witness)",
      { hash: stakeHash, purpose: "withdrawal" },
      () => buildWith(provider, owner, [zeroWithdrawal(stake)]),
    );

    // --- and the delegation survives a spend -------------------------------
    checks.scenario("a spend cannot move the wallet off its base address");
    await refused(
      "a spend whose continuation leaves the base address is refused by the wallet validator",
      { hash: walletHash, purpose: "spend" },
      () =>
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

    const spendHash = await accepted(
      "spend in bounds: the library's builder keeps the continuation at the input's address",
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
        afterSpend.stakeCredentialHash === stakeHash &&
        (accountAfter.poolId === poolId || accountAfter.poolId === poolHex),
      `continuation ${walletUtxo.input.txHash.slice(0, 16)}...#${walletUtxo.input.outputIndex} ` +
        `at ${walletUtxo.output.address} (payment = Script(${afterSpend.scriptHash?.slice(0, 12)}...), ` +
        `stake credential = Script(${afterSpend.stakeCredentialHash?.slice(0, 12)}...)); ` +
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
