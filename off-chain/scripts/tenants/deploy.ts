/**
 * The multi-tenant deployment: **two clients, two independent stacks**.
 *
 * Treasury-as-a-service means many clients, and the requirement is that two
 * instances share nothing that matters: not a settings UTxO, not a governance
 * lifecycle, not a wallet, not a registry, not an administrator. This flow
 * stands two deliberately contrasting clients up with one call each to
 * `deployTreasury()` - the same parameterised sequence the DAO-creation service
 * drives - and then proves the difference is real, not cosmetic:
 *
 *  1. **Each client deploys from a key of its own.** The deployer is the
 *     instance's administrator: the wallet config's M-of-N admin, the DAO
 *     settings' `propose_auth`/`apply_auth` and the fee terms' `apply_auth` are
 *     all that key, and each client's deployer is funded from the faucet
 *     separately. Two clients share only the validators.
 *  2. **Every per-instance parameter differs**: the apply delay (both above the
 *     60 000 ms floor), the fee rate and beneficiary, the ADA epoch cap, the
 *     per-asset cap and the asset it names, the recipient allow-list, the
 *     operator M-of-N set, and the registry's authorizer and timelock.
 *  3. **The parameters are enforced on-chain, not merely labelled.** A 3 ADA
 *     movement atlas's 2 ADA epoch cap refuses is *accepted* under boreal's
 *     600 ADA cap, and a payment boreal's allow-list admits is *refused* by
 *     atlas's - each refusal attributed to the bound that made it, and each
 *     paired with the accepted twin on the same wallet that shows the
 *     transaction itself is well-formed.
 *
 * Each client's deployment is recorded in the gitignored
 * `off-chain/.tenants/<client>/deployment.json`.
 *
 * **A deployment is one-shot-seeded and is never adopted here**: every run
 * stands up a *fresh* pair of instances and says so. That is the point of the
 * flow - two instances deploying independently - and a fresh pair is what the
 * checks below need; an earlier run's instances stay on-chain, untouched, and
 * simply stop being the ones this file records.
 *
 * Run against a live devnet (`just -f devnet/Justfile dev`):
 *   just -f off-chain/Justfile tenants
 *
 * See `openspec/changes/bounded-liquidity-dao` (task 5.4, design D14).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  type Asset,
  type PartsInput,
  referenceInput,
  resolveScriptHash,
  type SlotConfig,
  stringToHex,
} from "@meshsdk/core";
import { SETTINGS_TOKEN_NAME, walletDepositParts } from "@contracts-library/meshjs";

import {
  Checks,
  counts,
  describeError,
  printReport,
  type Report
} from "../../src/flows/checks.js";
import {
  useValidator
} from "../../src/flows/dao-round.js";
import {
  capPeriodWindow,
  deployTreasury,
  outRefKey,
  periodEnd,
  REGISTRY_MIN_APPLY_DELAY_MS,
  subtractAssets,
  submitSigned,
  walletDatumFor,
  type DaoConfig,
  type DeployedTreasury,
  type RegistryAuth,
  type Spender,
  type WalletState
} from "../../src/flows/deploy.js";
import {
  makeProvider,
  NETWORK_NAME,
  type YaciProvider
} from "../lib/devnet.js";
import {
  type Account,
  buildWith,
  chainNowMs,
  devnetSlotConfig,
  fundedAccount,
  landTx,
  scriptOutputOf,
  spendableUtxos,
  waitForTx
} from "../../src/flows/chain.js";
import {
  ALWAYS_TRUE
} from "../../src/flows/fixtures.js";
import {
  attributeRefusal,
  firstLine,
  type Refusal,
  type RefusalExpectation
} from "../../src/flows/refusal.js";
import { walletSpendPartsWithReferences } from "../../src/flows/deploy.js";
import { payerAddresses } from "../treasury/assemble.js";

// ------------------------------------------------------------------ constants

const ADA = 1_000_000n;

/**
 * The period the epoch caps charge to, in ms: the same grid `treasury-assemble`
 * uses (a whole number of slots), so the period a transaction's validity range
 * falls in is unambiguous.
 */
const INTERVAL_MS = 1_000_000;

/** What each client's own deployer is funded with, in ADA (a deployment parks ~300). */
const TENANT_FUNDING_ADA = 1_200;

/** ADA deposited into each wallet, so a spend has change to leave behind. */
const WALLET_FUNDING = 20n * ADA;

/** The fixture mint the per-asset caps name: no real token is involved. */
const FIXTURE_POLICY = ALWAYS_TRUE.hash;

/** atlas's ADA epoch cap: 2 ADA, deliberately too tight for the movement below. */
const ATLAS_ADA_CAP = 2n * ADA;
/** boreal's ADA epoch cap: 600 ADA, comfortably above it. */
const BOREAL_ADA_CAP = 600n * ADA;
/** The movement atlas's cap refuses and boreal's accepts. */
const BIG_MOVEMENT = 3n * ADA;
/**
 * A movement inside atlas's cap, so a refusal can only be the allow-list. It is
 * above the ledger's own min-UTxO for the payout output (~0.97 ADA here), which
 * is what the first attempt at 0.5 ADA ran into.
 */
const SMALL_MOVEMENT = (3n * ADA) / 2n;

/**
 * The permissionless registry authorizer's hash. It is a parameter of the
 * registry script, so naming it here is how the checks say which instance's
 * registry is authorised by the script and which by a client's own key.
 */
const TREASURY_APPLY_HASH = resolveScriptHash(
  useValidator("treasury_apply.withdraw", [SETTINGS_TOKEN_NAME]).code,
  "V3",
);

const RECORD_DIR = fileURLToPath(new URL("../../.tenants/", import.meta.url));
const recordPathOf = (client: string): string => `${RECORD_DIR}${client}/deployment.json`;

// --------------------------------------------------------------------- types

/** One client: the parameters its instances are built from, and how its registry is authorised. */
interface Tenant {
  /** The directory its record lands in: `.tenants/<client>/deployment.json`. */
  client: string;
  /** The label every check about it carries. */
  label: string;
  config: DaoConfig;
  /** The registry's `apply_auth` (omitted: the permissionless `treasury_apply` script). */
  registryAuth?: RegistryAuth;
  /** How the checks and the record spell that authorizer. */
  registryAuthLabel: string;
}

/** One client's run: its tenant, its keys, and what `deployTreasury` built. */
interface Instance {
  tenant: Tenant;
  deployer: Account;
  /** The accounts that sign the wallet's spends: its operators, the deployer first. */
  signers: Account[];
  deployed: DeployedTreasury;
}

/** One movement out of a wallet: where to, and how much. */
interface Movement {
  to: string;
  ada: bigint;
}

// ------------------------------------------------------------------ the flow

export async function runTenants(): Promise<Report> {
  const checks = new Checks();
  try {
    const provider = makeProvider();
    const slotConfig = await devnetSlotConfig(provider);
    const log = (message: string): void => console.log(`  ${message}`);

    // ----- two clients, two deployers ---------------------------------------
    checks.scenario("two clients, two deployers");
    const atlasDeployer = await fundedAccount(provider, [TENANT_FUNDING_ADA]);
    const borealDeployer = await fundedAccount(provider, [TENANT_FUNDING_ADA]);
    const atlasMember = await fundedAccount(provider, [10]);
    const borealMember = await fundedAccount(provider, [10]);
    const atlasBeneficiary = await fundedAccount(provider, [10]);
    const borealBeneficiary = await fundedAccount(provider, [10]);
    /** An address only boreal's allow-list names: atlas's rules have to refuse it. */
    const borealPayee = await fundedAccount(provider, [10]);
    checks.pass(
      "each client deploys from a key of its own (and that key administers its instances)",
      `atlas  ${atlasDeployer.address} (${atlasDeployer.keyHash})\n` +
        `boreal ${borealDeployer.address} (${borealDeployer.keyHash})`,
    );

    const atlas: Tenant = {
      client: "atlas",
      label: "atlas",
      config: {
        threshold: 1,
        operators: [atlasDeployer.keyHash, atlasMember.keyHash],
        recipients: [
          ...(await payerAddresses(atlasDeployer)),
          atlasBeneficiary.enterpriseAddress,
        ],
        adaCap: Number(ATLAS_ADA_CAP),
        assets: [{ unit: FIXTURE_POLICY + stringToHex("ATLAS"), cap: 100 }],
        feeBps: 100,
        feeBeneficiary: atlasBeneficiary.keyHash,
        applyDelaySecs: 61,
      },
      // No `registryAuth`: the permissionless `treasury_apply` authorizer, as
      // every deployment before this one has used.
      registryAuthLabel: `Script(treasury_apply ${TREASURY_APPLY_HASH.slice(0, 12)}...) - permissionless`,
    };
    const boreal: Tenant = {
      client: "boreal",
      label: "boreal",
      config: {
        threshold: 2,
        operators: [borealDeployer.keyHash, borealMember.keyHash],
        recipients: [
          ...(await payerAddresses(borealDeployer)),
          borealPayee.enterpriseAddress,
          borealBeneficiary.enterpriseAddress,
        ],
        adaCap: Number(BOREAL_ADA_CAP),
        assets: [{ unit: FIXTURE_POLICY + stringToHex("BOREAL"), cap: 1_000_000 }],
        feeBps: 500,
        feeBeneficiary: borealBeneficiary.keyHash,
        applyDelaySecs: 120,
      },
      // The registry's lifecycle is this client's own key here, where atlas's is
      // permissionless: one validator, a different `apply_auth` parameter.
      registryAuth: { credential: { kind: "key", hash: borealDeployer.keyHash } },
      registryAuthLabel: `Key(${borealDeployer.keyHash}) - the client's own`,
    };

    const deployTenant = async (
      tenant: Tenant,
      deployer: Account,
      member: Account,
    ): Promise<Instance> => {
      const path = recordPathOf(tenant.client);
      const previous = recordedMintTx(path);
      log(
        `\n=== ${tenant.label}: ${previous === undefined ? "deploying a fresh instance" : `a previous run recorded ${previous}; it stays on-chain, untouched - deploying a fresh instance`} ===`,
      );
      const deployed = await deployTreasury(tenant.config, {
        provider,
        funder: deployer,
        interval: INTERVAL_MS,
        log,
        ...(tenant.registryAuth === undefined ? {} : { registryAuth: tenant.registryAuth }),
      });
      checks.record(
        `${tenant.label}: deployed fresh, never adopted - a deployment is one-shot-seeded, so a re-run stands up a second pair`,
        true,
        `mint tx ${deployed.mintTx}\n` +
          (previous === undefined
            ? "no earlier record for this client"
            : `the earlier record's instance (${previous}) is left on-chain, untouched`),
      );
      return { tenant, deployer, signers: [deployer, member], deployed };
    };

    checks.scenario("atlas: its own settings, wallet, DAO and registry");
    const atlasRun = await deployTenant(atlas, atlasDeployer, atlasMember);
    checks.pass(
      "atlas: one instance, four parts, all its own",
      `settings ${atlasRun.deployed.settings.policy} @ ${atlasRun.deployed.settings.address}\n` +
        `wallet   ${atlasRun.deployed.walletHash} @ ${atlasRun.deployed.walletAddress}\n` +
        `DAO      proposal ${atlasRun.deployed.dao.proposalPolicy} @ ${atlasRun.deployed.dao.proposalAddr}\n` +
        `registry ${atlasRun.deployed.registry.policy} @ ${atlasRun.deployed.registry.address}`,
    );

    checks.scenario("boreal: its own settings, wallet, DAO and registry");
    const borealRun = await deployTenant(boreal, borealDeployer, borealMember);
    checks.pass(
      "boreal: one instance, four parts, all its own",
      `settings ${borealRun.deployed.settings.policy} @ ${borealRun.deployed.settings.address}\n` +
        `wallet   ${borealRun.deployed.walletHash} @ ${borealRun.deployed.walletAddress}\n` +
        `DAO      proposal ${borealRun.deployed.dao.proposalPolicy} @ ${borealRun.deployed.dao.proposalAddr}\n` +
        `registry ${borealRun.deployed.registry.policy} @ ${borealRun.deployed.registry.address}`,
    );

    // ----- the two instances, side by side ----------------------------------
    //
    // Every one of these is a script hash, an address or a datum value the
    // ledger sees: the parameters are not a label on a shared instance, they are
    // what the instance's scripts *are*.
    checks.scenario("independence: the two instances, side by side");
    const sideBySide = (title: string, a: string, b: string): void => {
      checks.record(
        title,
        a !== b && a.length > 0 && b.length > 0,
        `atlas  ${a}\nboreal ${b}`,
      );
    };
    sideBySide(
      "the settings instances (fee terms + apply delay) are different scripts at different addresses",
      `${atlasRun.deployed.settings.policy} @ ${atlasRun.deployed.settings.address}`,
      `${borealRun.deployed.settings.policy} @ ${borealRun.deployed.settings.address}`,
    );
    sideBySide(
      "the wallets are different scripts at different addresses",
      `${atlasRun.deployed.walletHash} @ ${atlasRun.deployed.walletAddress}`,
      `${borealRun.deployed.walletHash} @ ${borealRun.deployed.walletAddress}`,
    );
    sideBySide(
      "the wallet configs (the operator M-of-N the wallet reads) are different scripts",
      `${atlasRun.deployed.config.policy} @ ${atlasRun.deployed.config.address}`,
      `${borealRun.deployed.config.policy} @ ${borealRun.deployed.config.address}`,
    );
    sideBySide(
      "the registries are different scripts at different addresses",
      `${atlasRun.deployed.registry.policy} @ ${atlasRun.deployed.registry.address}`,
      `${borealRun.deployed.registry.policy} @ ${borealRun.deployed.registry.address}`,
    );
    sideBySide(
      "the DAOs are different: a different proposal policy and vote validator",
      `${atlasRun.deployed.dao.proposalPolicy} @ ${atlasRun.deployed.dao.voteAddr}`,
      `${borealRun.deployed.dao.proposalPolicy} @ ${borealRun.deployed.dao.voteAddr}`,
    );
    sideBySide(
      "the treasury stake credentials are different scripts",
      atlasRun.deployed.stakeHash,
      borealRun.deployed.stakeHash,
    );
    sideBySide(
      "the fee terms differ in every field: apply delay, rate and beneficiary",
      `${atlasRun.deployed.settings.applyDelayMs} ms, ${atlasRun.tenant.config.feeBps} bps to ${atlasRun.tenant.config.feeBeneficiary}`,
      `${borealRun.deployed.settings.applyDelayMs} ms, ${borealRun.tenant.config.feeBps} bps to ${borealRun.tenant.config.feeBeneficiary}`,
    );
    sideBySide(
      "the registry authorizers differ: a permissionless script, or the client's own key",
      atlasRun.tenant.registryAuthLabel,
      borealRun.tenant.registryAuthLabel,
    );
    sideBySide(
      "the registry timelocks differ (both above the 60 000 ms floor)",
      `${atlasRun.tenant.config.applyDelaySecs * 1_000} ms`,
      `${borealRun.tenant.config.applyDelaySecs * 1_000} ms`,
    );
    checks.record(
      "both registries are deployed above the on-chain timelock floor",
      atlasRun.tenant.config.applyDelaySecs * 1_000 >= REGISTRY_MIN_APPLY_DELAY_MS &&
        borealRun.tenant.config.applyDelaySecs * 1_000 >= REGISTRY_MIN_APPLY_DELAY_MS,
      `floor ${REGISTRY_MIN_APPLY_DELAY_MS} ms; atlas ${atlasRun.tenant.config.applyDelaySecs * 1_000} ms, ` +
        `boreal ${borealRun.tenant.config.applyDelaySecs * 1_000} ms`,
    );
    checks.record(
      "the ADA epoch caps differ (the scripts are parameterised by the cap)",
      atlasRun.tenant.config.adaCap !== borealRun.tenant.config.adaCap,
      `atlas  ${atlasRun.tenant.config.adaCap} lovelace per period\n` +
        `boreal ${borealRun.tenant.config.adaCap} lovelace per period`,
    );
    checks.record(
      "the per-asset caps differ, and so does the asset each one names",
      JSON.stringify(atlasRun.tenant.config.assets) !==
        JSON.stringify(borealRun.tenant.config.assets),
      `atlas  ${atlasRun.tenant.config.assets.map((a) => `${a.cap} of ${a.unit}`).join(", ")}\n` +
        `boreal ${borealRun.tenant.config.assets.map((a) => `${a.cap} of ${a.unit}`).join(", ")}`,
    );
    checks.record(
      "the operator M-of-N sets differ",
      JSON.stringify(atlasRun.tenant.config.operators) !==
        JSON.stringify(borealRun.tenant.config.operators) ||
        atlasRun.tenant.config.threshold !== borealRun.tenant.config.threshold,
      `atlas  ${atlasRun.tenant.config.threshold}-of-${atlasRun.tenant.config.operators.length}\n` +
        `boreal ${borealRun.tenant.config.threshold}-of-${borealRun.tenant.config.operators.length}`,
    );
    checks.record(
      "the recipient allow-lists differ",
      JSON.stringify(atlasRun.tenant.config.recipients) !==
        JSON.stringify(borealRun.tenant.config.recipients),
      `atlas  ${atlasRun.tenant.config.recipients.join(", ")}\n` +
        `boreal ${borealRun.tenant.config.recipients.join(", ")}`,
    );
    checks.record(
      "one directory, two entries: `treasury_index` takes no parameters, so both clients write to the same address",
      atlasRun.deployed.addresses.index === borealRun.deployed.addresses.index,
      `${atlasRun.deployed.addresses.index}\n` +
        `each deployment mints its own entry there, in its own mint transaction ` +
        `(${atlasRun.deployed.mintTx.slice(0, 16)}... / ${borealRun.deployed.mintTx.slice(0, 16)}...)`,
    );

    // ----- the bounds, side by side -----------------------------------------
    //
    // `boundsFor` attaches the same *kinds* of bound to both wallets, in the
    // same order; every hash differs because every one of them is parameterised
    // by this instance's wallet, interval and caps.
    const boundKind = (tag: string): string =>
      tag.startsWith("per-asset epoch cap") ? "per-asset epoch cap" : tag;
    checks.record(
      "both wallets carry the same bound kinds",
      atlasRun.deployed.spenders.length === borealRun.deployed.spenders.length,
      `atlas  ${atlasRun.deployed.spenders.map((s) => boundKind(s.tag)).join(", ")}\n` +
        `boreal ${borealRun.deployed.spenders.map((s) => boundKind(s.tag)).join(", ")}`,
    );
    const sharedBounds = atlasRun.deployed.spenders.filter((s) =>
      borealRun.deployed.spenders.some((o) => o.ref.hash === s.ref.hash),
    );
    checks.record(
      "no bound script is shared between the two wallets",
      sharedBounds.length === 0,
      sharedBounds.length === 0
        ? `${atlasRun.deployed.spenders.length} bounds each, none in common`
        : `shared: ${sharedBounds.map((s) => s.tag).join(", ")}`,
    );
    for (const [index, spender] of atlasRun.deployed.spenders.entries()) {
      const other = borealRun.deployed.spenders[index];
      if (other === undefined) continue;
      sideBySide(
        `${boundKind(spender.tag)} is a per-instance script`,
        spender.ref.hash,
        other.ref.hash,
      );
    }

    // ----- fund the wallets, so a spend has change to leave ------------------
    checks.scenario("the wallets, funded so the bounds can be exercised");
    for (const instance of [atlasRun, borealRun]) {
      await fundWallet(provider, instance, checks, log);
    }

    // ----- independence with teeth ------------------------------------------
    //
    // A refusal is only evidence when the *same* transaction is accepted
    // somewhere: the accepted twin proves the body, the witnesses, the datums
    // and the validity window are all sound, so the refusal can only be the
    // instance's parameter. Each pair below is the same builder, the same
    // operator signatures and the same amount; only the instance differs.
    checks.scenario("independence with teeth: the parameters are enforced on-chain");
    const atlasAdaCap = boundOf(atlasRun.deployed.spenders, "ADA epoch cap");
    const atlasAllowList = boundOf(atlasRun.deployed.spenders, "recipient allow-list");
    // The evaluator labels a bound's withdraw-0 with the label we gave it, so a
    // refusal names the bound itself and not only its script hash.
    const names = (spender: Spender): RefusalExpectation => ({
      hash: spender.ref.hash,
      purpose: `withdrawal "${spender.tag}"`,
    });

    /** Build (never submit) one movement out of an instance's wallet. */
    const refused = (instance: Instance, movement: Movement) => async () =>
      buildWith(
        provider,
        instance.deployer,
        (await planMovement({ provider, slotConfig, instance, movement })).parts,
      );

    // ----- the allow-list, first: atlas's period accumulator is still empty ---
    //
    // The order is not cosmetic. atlas's ADA epoch cap is 2 ADA per period, so a
    // movement *after* one of its own spends would be charged the running total
    // and the cap would refuse it too - and the evaluator names the first bound
    // to fail, which would be the cap. Run first, at 1.5 ADA inside a 2 ADA cap,
    // the only rule that can refuse it is the allow-list.
    const allowListRefusal = await expectRefused(checks, {
      label: `atlas: a ${lovelace(SMALL_MOVEMENT)} payment to a payee only boreal's allow-list names is refused by its own recipient allow-list`,
      expected: names(atlasAllowList),
      why:
        `the same payment is accepted by boreal (the next check), whose allow-list does name the payee; ` +
        `the amount is inside atlas's ${lovelace(ATLAS_ADA_CAP)} cap, so the cap cannot be what refused it, ` +
        `and atlas's own wallet spends fine (the check after that)`,
      build: refused(atlasRun, { to: borealPayee.enterpriseAddress, ada: SMALL_MOVEMENT }),
    });

    // atlas accepts a movement inside its 2 ADA cap: the twin that shows its
    // wallet, its config and its bounds are all live and its own rules pass.
    const atlasSmall = await planMovement({
      provider,
      slotConfig,
      instance: atlasRun,
      movement: { to: atlasDeployer.address, ada: SMALL_MOVEMENT },
    });
    await expectAccepted(checks, {
      provider,
      instance: atlasRun,
      label: `atlas: a ${lovelace(SMALL_MOVEMENT)} movement inside its ${lovelace(ATLAS_ADA_CAP)} cap is accepted`,
      plan: atlasSmall,
      log,
    });

    // The same payment under boreal's rules: accepted, because its allow-list
    // names the payee - the twin that proves atlas's refusal was its own list.
    const borealPay = await planMovement({
      provider,
      slotConfig,
      instance: borealRun,
      movement: { to: borealPayee.enterpriseAddress, ada: SMALL_MOVEMENT },
    });
    await expectAccepted(checks, {
      provider,
      instance: borealRun,
      label: `boreal: the same ${lovelace(SMALL_MOVEMENT)} payment to that payee is accepted`,
      plan: borealPay,
      log,
    });

    // atlas's own rules refuse a movement past its cap: attributed to the ADA
    // epoch cap spender, so the refusal names the parameter that made it.
    const capRefusal = await expectRefused(checks, {
      label: `atlas: a ${lovelace(BIG_MOVEMENT)} movement is refused by its own ADA epoch cap`,
      expected: names(atlasAdaCap),
      why:
        `the identical transaction is accepted under boreal's ${lovelace(BOREAL_ADA_CAP)} cap, so what ` +
        `refused it is this instance's cap parameter (${atlasRun.tenant.config.adaCap} lovelace), ` +
        `read from this wallet's own datum accumulator`,
      build: refused(atlasRun, { to: atlasDeployer.address, ada: BIG_MOVEMENT }),
    });

    // The same amount under boreal's 600 ADA cap - the twin that proves the
    // *cap* is what refused, not the movement.
    const borealBig = await planMovement({
      provider,
      slotConfig,
      instance: borealRun,
      movement: { to: borealDeployer.address, ada: BIG_MOVEMENT },
    });
    await expectAccepted(checks, {
      provider,
      instance: borealRun,
      label: `boreal: the same ${lovelace(BIG_MOVEMENT)} movement, under its ${lovelace(BOREAL_ADA_CAP)} cap, is accepted`,
      plan: borealBig,
      log,
    });
    checks.record(
      "the two refusals are two different bound scripts, not one blanket refusal",
      capRefusal?.script !== undefined &&
        allowListRefusal?.script !== undefined &&
        capRefusal.script !== allowListRefusal.script,
      `atlas's ADA epoch cap ${capRefusal?.script ?? "(unreported)"} (${atlasAdaCap.tag})\n` +
        `atlas's recipient allow-list ${allowListRefusal?.script ?? "(unreported)"} (${atlasAllowList.tag})`,
    );

    // ----- the records ------------------------------------------------------
    checks.scenario("the records");
    for (const instance of [atlasRun, borealRun]) {
      writeRecord(instance);
      checks.pass(
        `${instance.tenant.label}: the deployment is recorded`,
        recordPathOf(instance.tenant.client).replace(process.cwd(), "."),
      );
    }
  } catch (err) {
    return { flow: "tenants", checks: checks.checks, error: describeError(err) };
  }

  return { flow: "tenants", checks: checks.checks };
}

// ------------------------------------------------------------------- spends

/** `2 ADA`, for a check's title. */
const lovelace = (amount: bigint): string => `${Number(amount) / 1_000_000} ADA`;

/** The mint transaction an earlier run recorded for a client, if there is one. */
function recordedMintTx(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const record: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof record !== "object" || record === null || !("mintTx" in record)) return "(unknown)";
  return typeof record.mintTx === "string" ? record.mintTx : "(unknown)";
}

/** The spender a refusal must name, by its `boundsFor` tag. */
function boundOf(spenders: Spender[], tag: string): Spender {
  const found =
    spenders.find((s) => s.tag === tag) ?? spenders.find((s) => s.tag.startsWith(`${tag} (`));
  if (found === undefined) {
    throw new Error(`no bound "${tag}" among ${spenders.map((s) => s.tag).join(", ")}`);
  }
  return found;
}

/**
 * The parts of one movement out of a wallet, and the accumulator state it leaves
 * behind - the same arithmetic `treasury-assemble` plans its spends with: the
 * epoch caps charge to a period of `INTERVAL_MS`, the validity window has to sit
 * inside one period, and each accumulator carries the period's running total.
 */
async function planMovement(p: {
  provider: YaciProvider;
  slotConfig: SlotConfig;
  instance: Instance;
  movement: Movement;
}): Promise<{ parts: PartsInput; next: WalletState }> {
  const { wallet, spenders, config, settings } = p.instance.deployed;
  const { validFrom, validUntil } = capPeriodWindow(
    p.slotConfig,
    await chainNowMs(p.provider),
    INTERVAL_MS,
  );
  const period = periodEnd(validFrom, INTERVAL_MS);
  const samePeriod = wallet.state.period === period;
  const carried = (unit: string): bigint => (samePeriod ? wallet.state.assets[unit] ?? 0n : 0n);
  const next: WalletState = {
    period,
    ada: (samePeriod ? wallet.state.ada : 0n) + p.movement.ada,
    assets: Object.fromEntries(
      Object.keys(wallet.state.assets).map((unit) => [unit, carried(unit)]),
    ),
  };
  const payout: Asset[] = [{ unit: "lovelace", quantity: p.movement.ada.toString() }];
  const parts = walletSpendPartsWithReferences({
    wallet: wallet.ref,
    walletUtxo: wallet.utxo,
    // The wallet's base M-of-N config: the instance's own operator set.
    settingsUtxo: config.utxo,
    datum: walletDatumFor(spenders, period, next),
    payoutAddress: p.movement.to,
    payoutAmount: payout,
    changeAmount: subtractAssets(wallet.utxo.output.amount, payout),
    signers: p.instance.signers.map((account) => account.keyHash),
    spenders,
    validFrom,
    validUntil,
    mode: "reference",
  });
  return {
    // The fee-rate cap reads the governed fee terms from the settings UTxO, so
    // every spend of a wallet whose datum lists it has to name it.
    parts: [...(parts as unknown[]), referenceInput({ utxo: settings.utxo })] as PartsInput,
    next,
  };
}

/** Build, sign with the payer and the operators, submit and wait; the ledger must accept it. */
async function expectAccepted(
  checks: Checks,
  p: {
    provider: YaciProvider;
    instance: Instance;
    label: string;
    plan: { parts: PartsInput; next: WalletState };
    log: (message: string) => void;
  },
): Promise<string> {
  const { deployer, signers, deployed } = p.instance;
  let hash: string;
  try {
    hash = await landTx(
      p.provider,
      p.label,
      async () =>
        buildWith(
          p.provider,
          deployer,
          p.plan.parts,
          spendableUtxos(await p.provider.fetchAddressUTxOs(deployer.address)),
        ),
      signers,
      p.log,
    );
  } catch (err) {
    checks.fail(p.label, `expected ACCEPTED, got: ${firstLine(err)}`);
    throw err;
  }
  deployed.wallet.utxo = await scriptOutputOf(p.provider, hash, deployed.wallet.address);
  deployed.wallet.state = p.plan.next;
  checks.pass(
    p.label,
    `accepted (${hash.slice(0, 16)}...; the period accumulator now holds ` +
      `${lovelace(deployed.wallet.state.ada)} of the instance's cap)`,
  );
  return hash;
}

/**
 * Build, expecting the ledger to refuse the transaction - and to be refused by
 * the script the check belongs to. A refusal that is not the expected script (a
 * fee, sizing, datum-encoding or validity-range error, or a different bound
 * firing) is recorded as a failure with the ACTUAL refuser, so the assertion has
 * teeth.
 */
async function expectRefused(
  checks: Checks,
  p: {
    label: string;
    expected: RefusalExpectation;
    /** Why this refusal is evidence, printed with it. */
    why: string;
    build: () => Promise<unknown>;
  },
): Promise<Refusal | undefined> {
  let failure: unknown;
  try {
    await p.build();
  } catch (err) {
    failure = err;
  }
  if (failure === undefined) {
    checks.fail(p.label, "the transaction was ACCEPTED");
    return undefined;
  }
  const refusal = attributeRefusal(failure, p.expected);
  const hashes = Array.isArray(p.expected.hash) ? p.expected.hash : [p.expected.hash];
  const actual =
    refusal.script === undefined ? " (no script hash reported)" : ` [script ${refusal.script}]`;
  if (refusal.matched) {
    checks.pass(
      p.label,
      `rejected by ${hashes.join(" | ")} (${p.expected.purpose ?? "any purpose"})\n` +
        `evidence:  ${p.why}\n` +
        `evaluator: ${refusal.message}${actual}`,
    );
    return refusal;
  }
  checks.fail(
    p.label,
    `refused, but NOT by ${hashes.join(" | ")} (${p.expected.purpose ?? "any purpose"}):\n` +
      `${refusal.message}${actual}`,
  );
  return refusal;
}

/**
 * Put `WALLET_FUNDING` into a wallet through the library's own deposit path - an
 * output at the wallet's address without a `WalletDatum` would be unspendable,
 * so a treasury is funded by spending its own UTxO and re-creating it with more
 * value.
 */
async function fundWallet(
  provider: YaciProvider,
  instance: Instance,
  checks: Checks,
  log: (message: string) => void,
): Promise<void> {
  const { deployer, deployed } = instance;
  const before = BigInt(
    deployed.wallet.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
  );
  const tx = await buildWith(
    provider,
    deployer,
    walletDepositParts({
      script: deployed.walletScript,
      walletUtxo: deployed.wallet.utxo,
      datum: walletDatumFor(deployed.spenders, deployed.wallet.state.period, deployed.wallet.state),
      deposit: [{ unit: "lovelace", quantity: WALLET_FUNDING.toString() }],
    }),
    spendableUtxos(await provider.fetchAddressUTxOs(deployer.address)),
  );
  const hash = await submitSigned(provider, [deployer], tx);
  await waitForTx(provider, hash);
  deployed.wallet.utxo = await scriptOutputOf(provider, hash, deployed.wallet.address);
  log(`${instance.tenant.label}: wallet funded (${hash.slice(0, 16)}...)`);
  checks.pass(
    `${instance.tenant.label}: the wallet holds ${lovelace(WALLET_FUNDING)} for the bounds to move`,
    `${lovelace(before)} at mint + a ${lovelace(WALLET_FUNDING)} deposit at ${outRefKey(deployed.wallet.utxo)}`,
  );
}

// ------------------------------------------------------------------ the record

/** One client's deployment, as `deployment.json` spells it. */
function recordOf(instance: Instance): unknown {
  const { tenant, deployer, deployed } = instance;
  return {
    flow: "tenants",
    client: tenant.client,
    label: tenant.label,
    network: NETWORK_NAME,
    recordedAt: new Date().toISOString(),
    // A deployment is one-shot-seeded: every run stands a fresh pair up rather
    // than adopting what an earlier run left behind.
    adopted: false,
    deployer: { address: deployer.address, keyHash: deployer.keyHash },
    parameters: {
      ...tenant.config,
      intervalMs: INTERVAL_MS,
      registryAuth: tenant.registryAuthLabel,
    },
    addresses: deployed.addresses,
    wallet: {
      hash: deployed.walletHash,
      address: deployed.walletAddress,
      utxo: outRefKey(deployed.wallet.utxo),
      reference: outRefKey(deployed.wallet.ref.utxo),
      spenders: deployed.spenders.map((spender) => ({
        tag: spender.tag,
        scriptHash: spender.ref.hash,
        ref: outRefKey(spender.ref.utxo),
      })),
    },
    settings: {
      policy: deployed.settings.policy,
      address: deployed.settings.address,
      utxo: outRefKey(deployed.settings.utxo),
      applyDelayMs: deployed.settings.applyDelayMs,
    },
    walletConfig: {
      policy: deployed.config.policy,
      address: deployed.config.address,
      utxo: outRefKey(deployed.config.utxo),
      applyDelayMs: deployed.config.applyDelayMs,
    },
    registry: {
      policy: deployed.registry.policy,
      address: deployed.registry.address,
      utxo: outRefKey(deployed.registry.utxo),
      applyAuth: tenant.registryAuthLabel,
      timelockMs: tenant.config.applyDelaySecs * 1_000,
    },
    dao: {
      settings: deployed.dao.settingsAddr,
      settingsPolicy: deployed.dao.settingsPolicy,
      proposal: deployed.dao.proposalAddr,
      proposalPolicy: deployed.dao.proposalPolicy,
      vote: deployed.dao.voteAddr,
    },
    stake: { hash: deployed.stakeHash, address: deployed.stakeAddress },
    mintTx: deployed.mintTx,
  };
}

/** Write one client's record under `.tenants/<client>/deployment.json`. */
function writeRecord(instance: Instance): void {
  const path = recordPathOf(instance.tenant.client);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `${JSON.stringify(
      recordOf(instance),
      // The decoded datums carry BigInt integers, which `JSON.stringify`
      // refuses; they are written as decimal strings.
      (_key, value) => (typeof value === "bigint" ? value.toString() : value),
      2,
    )}\n`,
  );
}

// ---------------------------------------------------------------- small helpers

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runTenants();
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
