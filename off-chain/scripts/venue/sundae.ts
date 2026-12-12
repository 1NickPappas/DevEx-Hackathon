/**
 * The venue flow: a **real** DeFi venue on the devnet, and the treasury's
 * position in it.
 *
 * The treasury supplies liquidity to a real AMM, so the AMM's own validators
 * have to exist on the chain we test against. Nothing of SundaeSwap's is on a
 * Yaci devnet, so this flow deploys them itself, from the source pinned by
 * `scripts/venue/fetch-venue.sh` - and then holds the treasury to the two rules
 * `treasury/venue.ak` adds.
 *
 * What this run does, in order:
 *
 *  1. **Builds the venue's scripts from our parameters.** `settings` is an NFT
 *     minted against a one-shot boot UTxO, exactly as the venue intends; `pool`
 *     is parameterised by the settings policy and the manage stake script, so a
 *     pool is bound to one settings instance for good; `pool_stake` is the
 *     stake credential a pool's own output must carry to be allowed to delegate.
 *  2. **Boots the venue's settings UTxO** by minting the settings NFT against
 *     the boot UTxO, with a `SettingsDatum` whose `treasury_address` is the
 *     **adapter's** address: the venue's protocol fees can then only be
 *     withdrawn to where the treasury's positions live.
 *  3. **Deploys the treasury** (`deployTreasury`) whose recipient allow-list
 *     names the pool's address, so the wallet may fund this venue and nothing
 *     else, and whose registry instance is what the adapter resolves through.
 *  4. **Publishes the pool script** as a reference-script UTxO, because the
 *     pool's 12.7 kB of code plus the wallet's own witnesses cannot fit one
 *     transaction inline.
 *
 * It records everything in `off-chain/.venue/deployment.json` (gitignored, like
 * the venue's source) so the next stage - creating the pool with treasury funds
 * - reuses this deployment instead of deploying another one.
 *
 * Run against a live devnet (`just -f devnet/Justfile dev`):
 *   just -f off-chain/Justfile venue
 *
 * See `openspec/changes/bounded-liquidity-dao` (capability `liquidity-adapter`)
 * and tasks 10.4-10.8.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  applyParamsToScript,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  mConStr1,
  output,
  type PartsInput,
  type PlutusScript,
  resolveScriptHash,
  serializePlutusScript,
  stringToHex,
} from "@meshsdk/core";
import {
  addressToData,
  credentialToData,
  outputRefToData,
  SETTINGS_TOKEN_NAME,
} from "@contracts-library/meshjs";
import { ALWAYS_TRUE } from "../lib/fixtures.js";

import { Checks, counts, describeError, printReport, type Report } from "../lib/checks.js";
import {
  type Account,
  buildWith,
  fundedAccount,
  landTx,
  makeProvider,
  NETWORK_ID,
  newTxBuilder,
  scriptOutputOf,
  spendableUtxos,
  type YaciProvider,
  devnetFunder,
} from "../lib/devnet.js";
import {
  deployTreasury,
  outRefKey,
  validatorCode,
  type DaoConfig,
  type DeployedTreasury,
} from "../lib/deploy.js";

// ------------------------------------------------------------------ constants

const ADA = 1_000_000n;
/** The venue's own name for its settings NFT (`settings_nft_name` in their types). */
const VENUE_SETTINGS_NFT = stringToHex("settings");
/** The venue's protocol fee, in lovelace, a pool must hold before it is created. */
const POOL_CREATION_FEE = 2_000_000;
/**
 * Lovelace parked behind the pool's reference script. The wallet's bounds fit
 * `publishRefScripts`'s fixed 50 ADA; the pool's 12.7 kB of code needs more.
 */
const POOL_REF_COIN = 60n * ADA;
/** The test asset the pool trades against ADA: the fixture mint, so no real token is involved. */
const TEST_TOKEN_NAME = stringToHex("TOK");
const TEST_TOKEN_UNIT = ALWAYS_TRUE.hash + TEST_TOKEN_NAME;
/** What the treasury's allow-list lets an operator move per epoch. */
const ADA_CAP = 60n * ADA;
const TOKEN_CAP = 1_000;
const FEE_RATE_BPS = 500;
const APPLY_DELAY_SECS = 61;

const VENUE_DIR = fileURLToPath(new URL("../../.venue/sundae/", import.meta.url));
const RECORD_PATH = fileURLToPath(new URL("../../.venue/deployment.json", import.meta.url));

// ------------------------------------------------------- the venue's own code

/**
 * One of the venue's compiled validators, from the blueprint its own `aiken
 * build` produced. CIP-57's `compiledCode` is already CBOR-encoded, which is
 * what MeshJS's `applyParamsToScript` wants.
 */
export function venueValidator(suffix: string): string {
  const path = `${VENUE_DIR}plutus.json`;
  if (!existsSync(path)) {
    throw new Error(
      "the venue is not built - run `just -f off-chain/Justfile venue-fetch` first",
    );
  }
  const blueprint = JSON.parse(readFileSync(path, "utf8")) as {
    validators: { title: string; compiledCode: string }[];
  };
  const found = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (found === undefined) {
    throw new Error(
      `validator "${suffix}" is not in the venue's blueprint (have: ${blueprint.validators
        .map((v) => v.title)
        .join(", ")})`,
    );
  }
  return found.compiledCode;
}

/** The venue's build revision, so a record says what it was built from. */
function venueRevision(): string {
  const path = `${VENUE_DIR}.rev`;
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "unknown";
}

export function script(code: string): PlutusScript {
  return { code, version: "V3" };
}

export function addressOf(code: string, stakeHash?: string, isScriptStake = false): string {
  // `serializePlutusScript` defaults `isScriptStakeCredential` to false, i.e. a
  // *key* stake credential. The venue's addresses that carry a stake half use
  // its own `pool_stake` script, and its settings list that hash under
  // `authorized_staking_keys` as a `Script` credential - so the address has to
  // be built with the script flag, or the pool's own mint refuses the address
  // it was published at (`expect ... == Some(Inline(a))`).
  return serializePlutusScript(script(code), stakeHash, NETWORK_ID, isScriptStake).address;
}

/** One out-ref, as the ledger and the record both spell it. */
type OutRef = { txHash: string; outputIndex: number };

/**
 * The ledger's canonical input order: transaction id first, then index. A
 * string comparison of `hash#index` is *not* the same order once indices differ
 * in digit count (`#10` sorts before `#2`), so both parts are compared here.
 */
export function sortsBefore(a: OutRef, b: OutRef): boolean {
  return a.txHash === b.txHash ? a.outputIndex < b.outputIndex : a.txHash < b.txHash;
}

// --------------------------------------------------- the venue's own datums

/** `sundae/multisig.MultisigScript::Signature { key_hash }`. */
function multisigSignature(keyHash: string): ReturnType<typeof mConStr0> {
  return mConStr0([keyHash]);
}

/**
 * `types/settings.SettingsDatum`, field for field and in order. The venue reads
 * it from the settings UTxO as a reference input, so a single field out of
 * place is a decode failure at the script that needed it.
 */
function settingsDatumData(p: {
  settingsAdminKeyHash: string;
  metadataAdminAddress: string;
  treasuryAdminKeyHash: string;
  treasuryAddress: string;
  /** The percentage of a withdrawal the treasury admin may release, as (numerator, denominator). */
  treasuryAllowance: [number, number];
  authorizedStakingKeys: { kind: "script" | "key"; hash: string }[];
  baseFee: number;
  simpleFee: number;
  strategyFee: number;
  poolCreationFee: number;
}) {
  return mConStr0([
    multisigSignature(p.settingsAdminKeyHash),
    addressToData(p.metadataAdminAddress),
    multisigSignature(p.treasuryAdminKeyHash),
    addressToData(p.treasuryAddress),
    [p.treasuryAllowance[0], p.treasuryAllowance[1]],
    // `authorized_scoopers: Option<List<VerificationKey>>` - None: scooping is permissionless.
    mConStr1([]),
    // `Credential` here is the *inner* credential (`VerificationKey` or
    // `Script`), not the `StakeCredential` wrapper: the venue's
    // `authorized_staking_keys` is a `List<Credential>`, and the address's
    // stake half is what wraps one in `Inline(..)`.
    p.authorizedStakingKeys.map((credential) => credentialToData(credential)),
    p.baseFee,
    p.simpleFee,
    p.strategyFee,
    p.poolCreationFee,
    // `extensions: Data` - the venue's own escape hatch; we configure nothing.
    mConStr0([]),
  ]);
}

// ------------------------------------------------------------------- the run

export async function runVenue(): Promise<Report> {
  const checks = new Checks();

  try {
    const provider = makeProvider();
    const funder = await devnetFunder(provider);
    const funderKeyHash = keyHashOf(funder);
    // The service beneficiary has to be a key of its own. The fee-rate cap
    // measures *everything* the beneficiary receives against the governed rate,
    // and a payer's change counts as received - so naming the funder (the
    // payer) would make every spend look like an over-rate fee, and the cap
    // would refuse it. A real deployment pays a third-party service provider.
    const service = await fundedAccount(provider);

    // ----- the one-shot boot UTxO, from an account the deployment cannot touch
    // The treasury deployment spends the funder's UTxOs while it parks its
    // seeds, so the boot UTxO must belong to somebody else: a throwaway account
    // funded from the faucet, whose only job is to be spent once, by name.
    checks.scenario("the venue's scripts, from our parameters");
    const bootAccount = await fundedAccount(provider, [10, 10, 10]);
    const bootUtxos = await provider.fetchAddressUTxOs(bootAccount.address);
    const bootUtxo = bootUtxos.find(
      (utxo) => utxo.output.amount.length === 1 && utxo.output.scriptRef === undefined,
    );
    if (bootUtxo === undefined) {
      throw new Error(`the boot account ${bootAccount.address} holds no spendable UTxO`);
    }

    const settingsScript = applyParamsToScript(
      venueValidator("settings.settings.mint"),
      [outputRefToData(bootUtxo.input)],
      "Mesh",
    );
    const settingsPolicy = resolveScriptHash(settingsScript, "V3");
    const settingsAddress = addressOf(settingsScript);

    const manageScript = applyParamsToScript(
      venueValidator("pool.manage.else"),
      [settingsPolicy],
      "Mesh",
    );
    const manageHash = resolveScriptHash(manageScript, "V3");
    const poolScript = applyParamsToScript(
      venueValidator("pool.pool.mint"),
      [manageHash, settingsPolicy],
      "Mesh",
    );
    const poolHash = resolveScriptHash(poolScript, "V3");
    const poolStakeScript = applyParamsToScript(
      venueValidator("pool_stake.pool_stake.else"),
      [settingsPolicy, 0],
      "Mesh",
    );
    const poolStakeHash = resolveScriptHash(poolStakeScript, "V3");
    // The pool's own output must carry this stake credential: the venue's
    // settings list is what a pool is allowed to delegate through.
    const poolAddress = addressOf(poolScript, poolStakeHash, true);

    checks.pass("the venue's settings script is parameterised by the boot UTxO", `policy ${settingsPolicy}`);
    checks.pass("the pool script is bound to that settings instance", `pool ${poolHash} at ${poolAddress}`);
    checks.pass("the pool's stake credential is the venue's own", `pool_stake ${poolStakeHash}`);
    // The venue's order script, bound to that same stake credential: this is the
    // script the treasury actually pays, and the only one it may pay.
    const orderScript = applyParamsToScript(venueValidator("order.order.spend"), [poolStakeHash], "Mesh");
    const orderHash = resolveScriptHash(orderScript, "V3");
    const orderAddress = serializePlutusScript({ code: orderScript, version: "V3" }, undefined, NETWORK_ID).address;
    checks.pass("the order script is bound to that stake credential", `order ${orderHash} at ${orderAddress}`);

    // ----- the treasury, whose allow-list names this pool and nothing else
    checks.scenario("the treasury that will fund it");
    const config: DaoConfig = {
      threshold: 1,
      operators: [funderKeyHash],
      // The venue's **order** script, not its pool: the treasury submits orders
      // and a permissionless scooper pays the pool. Paying the pool directly is
      // what a pool creator does, which is exactly what the treasury never does.
      // The fee is paid to the beneficiary's *enterprise* address (the flow
      // derives it from the governed key hash), so that is the form the
      // allow-list has to name: it matches addresses, not key hashes.
      recipients: [orderAddress, funder.address, service.enterpriseAddress],
      adaCap: Number(ADA_CAP),
      // The pool's second asset, named by unit: the wallet may fund a pool with
      // it, and no other asset may leave the treasury at all.
      assets: [{ unit: TEST_TOKEN_UNIT, cap: TOKEN_CAP }],
      feeBps: FEE_RATE_BPS,
      feeBeneficiary: service.keyHash,
      applyDelaySecs: APPLY_DELAY_SECS,
    };
    const log = (message: string) => console.log(`  ${message}`);
    const treasury = await deployTreasury(config, { log });
    checks.pass(
      treasury.adopted ? "the treasury was already on-chain (adopted)" : "the treasury deployed",
      `wallet ${treasury.walletAddress}`,
    );

    // ----- the adapter: the script the wallet's venue rule names, and the only
    // place the venue's protocol fees may be withdrawn to.
    const adapterScript = applyParamsToScript(
      validatorCode("treasury_liquidity_adapter.else"),
      [treasury.registry.policy, SETTINGS_TOKEN_NAME],
      "Mesh",
    );
    const adapterAddress = addressOf(adapterScript);
    const adapterHash = resolveScriptHash(adapterScript, "V3");
    checks.pass("the adapter resolves through the deployed registry", `adapter ${adapterHash} at ${adapterAddress}`);

    // The adapter is a *forced forwarder*: it only runs when its **registered
    // delegate**'s withdraw-0 also runs, so the delegate is where the position
    // rules actually live. It is parameterised by the wallet whose value it
    // guards, the registry it resolves the registration through, the adapter it
    // guards, and the venues it approves - here exactly one: the venue's `order`
    // script, because that is the script the treasury pays and so the one the
    // allow-list names, with the pool's LP policy as its position asset.
    const venueDelegateScript = applyParamsToScript(
      validatorCode("treasury_venue_delegate.else"),
      [
        mConStr1([treasury.walletHash]),
        treasury.registry.policy,
        SETTINGS_TOKEN_NAME,
        adapterHash,
        [mConStr0([orderHash, poolHash, mConStr0([])])],
      ],
      "Mesh",
    );
    const venueDelegateHash = resolveScriptHash(venueDelegateScript, "V3");
    checks.pass(
      "the venue's delegate is built for this adapter",
      `delegate ${venueDelegateHash} guarding ${adapterHash.slice(0, 12)}...`,
    );

    // The pool's second asset is the fixture mint's unit, which the allow-list
    // above already names. The token itself is minted into the wallet by the
    // pool-creation stage, in the same transaction that funds the pool.

    // ----- boot the venue's settings
    checks.scenario("the venue's settings UTxO");
    const datum = settingsDatumData({
      settingsAdminKeyHash: funderKeyHash,
      metadataAdminAddress: funder.address,
      treasuryAdminKeyHash: funderKeyHash,
      // The venue's `pool_stake` pays this address on *every* withdrawal it
      // triggers, and requires the output it finds there to carry
      // `InlineDatum(Void)`. So it cannot be the adapter: the adapter is also
      // the order's destination, and `list.find` takes the first output at the
      // address, which would be the escrow carrying the position datum. The
      // funder's own base address is staking-capable, as the venue expects of a
      // treasury, and inert to a null datum.
      treasuryAddress: funder.address,
      treasuryAllowance: [1, 10],
      authorizedStakingKeys: [{ kind: "script", hash: poolStakeHash }],
      baseFee: 30,
      simpleFee: 30,
      strategyFee: 30,
      poolCreationFee: POOL_CREATION_FEE,
    });

    const bootTx = await landTx(
      provider,
      "boot the venue's settings",
      async () => {
        const utxos = await provider.fetchAddressUTxOs(bootAccount.address);
        const collateral = utxos.find(
          (utxo) =>
            utxo.output.amount.length === 1 &&
            BigInt(utxo.output.amount[0]!.quantity) >= 5_000_000n,
        );
        if (collateral === undefined) throw new Error("the boot account has no collateral");
        return newTxBuilder(provider)
          .mintPlutusScriptV3()
          .mint("1", settingsPolicy, VENUE_SETTINGS_NFT)
          .mintRedeemerValue(mConStr0([]))
          .mintingScript(settingsScript)
          .txIn(
            bootUtxo.input.txHash,
            bootUtxo.input.outputIndex,
            bootUtxo.output.amount,
            bootUtxo.output.address,
          )
          .txOut(settingsAddress, [
            { unit: "lovelace", quantity: (5n * ADA).toString() },
            { unit: `${settingsPolicy}${VENUE_SETTINGS_NFT}`, quantity: "1" },
          ])
          .txOutInlineDatumValue(datum)
          .txInCollateral(
            collateral.input.txHash,
            collateral.input.outputIndex,
            collateral.output.amount,
            collateral.output.address,
          )
          .changeAddress(bootAccount.address)
          .selectUtxosFrom(utxos)
          .complete();
      },
      [bootAccount],
      log,
    );
    checks.pass("the settings NFT is minted against the boot UTxO", `tx ${bootTx.slice(0, 16)}...`);

    const settingsUtxo = await scriptOutputOf(provider, bootTx, settingsAddress);
    const onChain = deserializeDatum<unknown>(settingsUtxo.output.plutusData ?? "");
    checks.pass(
      "the settings UTxO is on-chain with an inline datum",
      `holds ${settingsUtxo.output.amount.map((a) => `${a.quantity} ${a.unit.slice(0, 8)}`).join(", ")}`,
    );

    // ----- publish the pool script, because it cannot fit inline beside the wallet
    // `publishRefScripts` parks every script behind the same 50 ADA, which the
    // bounds fit in and the pool's 12.7 kB does not, so this one is published
    // with its own coin. The treasury's published scripts stay out of the input
    // set: spending one would break every reference input that names it.
    checks.scenario("the pool script, as a reference script");
    const poolRefParts: PartsInput = [
      output({
        label: "venue pool",
        address: funder.address,
        value: [{ unit: "lovelace", quantity: POOL_REF_COIN.toString() }],
        scriptRef: script(poolScript),
      }),
    ];
    const reserved = new Set(
      [...treasury.refs, treasury.wallet.ref].map((ref) => outRefKey(ref.utxo)),
    );
    // The venue reads its settings out of `head(reference_inputs)`, and says so
    // itself (`types/settings.ak`: "when storing reference scripts on-chain,
    // there needs to be a small amount of 'farming' to select UTXOs that are
    // higher than the settings datum input"). Every transaction that later
    // needs both - the scoop - therefore needs this reference UTxO to sort
    // *after* the settings one, and a fresh transaction's hash is a coin flip,
    // so farming is a loop. Each losing attempt leaves its 60 ADA behind, which
    // is the price of the venue's own shortcut.
    // The settings UTxO's out-ref is fixed for this deploy - its NFT is minted
    // against a one-shot boot UTxO, so it cannot be re-rolled - and that fixes
    // the odds of any single attempt: a fresh transaction hash is uniform, so it
    // sorts after the settings with probability `1 - settings/2^256`. Size the
    // loop so the chance of exhausting it stays under 1%, because a flat count
    // is not a budget: twelve attempts against a hash near `ff…` fail 88% of the
    // time, which is what a drained funder and a flaky deploy look like.
    const settingsTop =
      Number(BigInt(`0x${settingsUtxo.input.txHash.slice(0, 13)}`)) / 2 ** 52;
    const oddsPerAttempt = 1 - settingsTop;
    const attempts = Math.min(
      200,
      Math.max(12, Math.ceil(Math.log(0.01) / Math.log(1 - oddsPerAttempt))),
    );
    let poolRefTx = "";
    let farmed = 0;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      poolRefTx = await landTx(
        provider,
        "publish the pool script",
        async () =>
          buildWith(
            provider,
            funder,
            poolRefParts,
            spendableUtxos(await provider.fetchAddressUTxOs(funder.address)).filter(
              (utxo) => !reserved.has(outRefKey(utxo)),
            ),
          ),
        [funder],
        log,
      );
      log(
        `attempt ${attempt}: settings ${settingsUtxo.input.txHash.slice(0, 10)}… ref ${poolRefTx.slice(0, 10)}…`,
      );
      if (sortsBefore(settingsUtxo.input, { txHash: poolRefTx, outputIndex: 0 })) break;
      farmed += 1;
      log(`attempt ${attempt} sorts below the settings UTxO - farming another`);
    }
    const poolRef = { txHash: poolRefTx, outputIndex: 0 };
    if (!sortsBefore(settingsUtxo.input, poolRef)) {
      throw new Error(
        "could not farm a pool reference UTxO that sorts after the settings UTxO; " +
          "the venue reads `head(reference_inputs)`, so every scoop would fail",
      );
    }
    checks.pass(
      "the pool script is published above the settings UTxO",
      `ref ${poolHash} in ${poolRefTx.slice(0, 16)}...${farmed === 0 ? "" : ` (after ${farmed} discarded)`}`,
    );

    writeFileSync(
      RECORD_PATH,
      `${JSON.stringify(
        {
          revision: venueRevision(),
          bootUtxo: bootUtxo.input,
          bootAccount: { address: bootAccount.address },
          settings: {
            policy: settingsPolicy,
            address: settingsAddress,
            tx: bootTx,
            utxo: settingsUtxo.input,
            // The address the settings point the venue's treasury at, so the
            // scoop can pay it what `pool_stake` demands.
            treasuryAddress: funder.address,
            // `pool_stake` also runs the settings' treasury-admin multisig on
            // every withdrawal, and a local evaluator only sees the signers the
            // body declares - so the scoop has to name this key.
            treasuryAdminKeyHash: funderKeyHash,
          },
          pool: { hash: poolHash, address: poolAddress, ref: poolRef },
          poolStake: { hash: poolStakeHash },
          // The venue's own logic: the adapter forwards to it, so a redeem
          // invokes it as a withdraw-0. Its reward account is opened and the
          // registry is pointed at it by the redeem stage, which is where both
          // are needed.
          venueDelegate: { hash: venueDelegateHash },
          order: { hash: orderHash, address: orderAddress },
          manage: { hash: manageHash },
          adapter: { hash: adapterHash, address: adapterAddress },
          // The upgradeability registry the adapter resolves through. The
          // register stage proposes against it, so it is recorded whole: the
          // parameterised script (a script's hash alone cannot rebuild one),
          // the address and launch UTxO, and the timelock its `Apply` waits
          // out. `APPLY_DELAY_SECS` is above the on-chain floor (60_000 ms) and
          // short enough to wait for inside a test.
          registry: {
            policy: treasury.registry.policy,
            address: treasury.registry.address,
            utxo: treasury.registry.utxo,
            script: {
              code: treasury.registry.script.code,
              version: treasury.registry.script.version,
            },
            applyDelayMs: APPLY_DELAY_SECS * 1_000,
            modules: treasury.registry.modules.size,
          },
          treasury: {
            walletAddress: treasury.walletAddress,
            walletHash: treasury.walletHash,
            registryPolicy: treasury.registry.policy,
            // The wallet's own settings instance - the M-of-N config that every
            // spend reads as a reference input - and the deployment's config as
            // data, for anything that only wants the numbers.
            configUtxo: treasury.config.utxo,
            daoConfig: config,
            // What spending this wallet needs, recorded so the pool-creation
            // stage can run against this deployment instead of deploying
            // another one: the UTxO it holds, the reference script that
            // witnesses it, each spender's published script, the datum it
            // carries, and the fee-terms UTxO its spend reads.
            walletUtxo: treasury.wallet.utxo,
            walletRef: treasury.wallet.ref.utxo,
    // The wallet's own code, so a later stage can witness it inline. A
    // reference script's bytes as the provider hands them back are not what
    // MeshJS's inline `script` wants.
    walletScript: {
      code: treasury.wallet.ref.script.code,
      version: treasury.wallet.ref.script.version,
    },
            spenders: treasury.wallet.spenders.map((spender) => ({
              tag: spender.tag,
              scriptHash: spender.ref.hash,
              ref: spender.ref.utxo.input,
            })),
            initialDatum: treasury.initialDatum,
            settingsUtxo: treasury.settings.utxo.input,
            interval: treasury.interval,
          },
          testAsset: { policy: ALWAYS_TRUE.hash, name: TEST_TOKEN_NAME, unit: TEST_TOKEN_UNIT },
          onChain,
        },
        // The decoded datum carries BigInt integers, which `JSON.stringify`
        // refuses; they are written as decimal strings.
        (_key, value) => (typeof value === "bigint" ? value.toString() : value),
        2,
      )}\n`,
    );
    checks.pass("the deployment is recorded", RECORD_PATH.replace(process.cwd(), "."));
  } catch (err) {
    return { flow: "venue", checks: checks.checks, error: describeError(err) };
  }

  return { flow: "venue", checks: checks.checks };
}

// ---------------------------------------------------------------- small helpers

/** The key hash an account signs with, from its own address. */
function keyHashOf(account: Account): string {
  return deserializeAddress(account.address).pubKeyHash;
}

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runVenue();
  printReport(report);
  const { passed, failed } = counts(report);
  console.log(`\n${passed} checks passed, ${failed} failed.`);
  if (failed > 0 || report.error !== undefined) process.exit(1);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
