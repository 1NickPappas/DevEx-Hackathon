/**
 * The venue flow, a registry stage: **register the venue's delegate in the
 * treasury's own upgradeability registry**.
 *
 * The adapter (`treasury_liquidity_adapter.else`, a *forced forwarder*) only
 * spends its position when the registry's map names the adapter's own hash with
 * the delegate's hash as its value, AND the delegate's withdraw-0 runs. The
 * venue deploy leaves the treasury's registry empty, so a position parked at the
 * adapter cannot be spent until this entry exists - which is why registration
 * is the last prerequisite of the treasury's exit from the venue.
 *
 * This mirrors `scripts/treasury/registry.ts`'s key-authorised round, but
 * against **the treasury's registry** the venue deploy recorded rather than one
 * this flow deploys:
 *
 *   1. read the registry UTxO the deployment names, and read its map back off
 *      the chain (`readRegistry`) - not asserted from what was sent;
 *   2. `Propose` a map whose `current` names the adapter (`adapter.hash`) with
 *      the delegate (`venueDelegate.hash`) as its value, signed with the
 *      funder key (the registry's `propose_auth`); the change is queued, not
 *      live, and the read-back proves it;
 *   3. wait out the deployed `apply_delay` - read from the registry's own
 *      queued datum (`next_apply`), never hardcoded - and submit the
 *      permissionless `Apply` (`apply_auth = treasury_apply`, no key needed),
 *      paid by a third party;
 *   4. read the map back: it now reports the adapter -> the delegate. That
 *      read-back is the proof.
 *
 * Re-running is safe: if the entry is already present the flow says so and
 * stops without proposing a duplicate.
 *
 * Run: `just -f off-chain/Justfile venue-register` (needs a devnet running and
 * a deployment from `venue`). See scripts/venue/sundae.ts.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  applyParts,
  type Credential,
  proposeParts,
  proposalTiming,
  readRegistry,
  registeredDelegate,
  type Registry,
  registryToData,
  type ScriptAuthorizer,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
} from "@contracts-library/meshjs";
import {
  type Data,
  deserializeDatum,
  mConStr0,
  type PlutusScript,
  resolveScriptHash,
} from "@meshsdk/core";

import {
  Checks,
  counts,
  describeError,
  printReport,
  type Report
} from "../../src/flows/checks.js";
import {
  keyCred,
  scriptCred,
  useValidator
} from "../../src/flows/dao-round.js";
import {
  devnetFunder,
  makeProvider,
  STORE_URL
} from "../lib/devnet.js";
import {
  buildWith,
  chainNowMs,
  type ChainProvider,
  fundedAccount,
  landTx,
  scriptOutputOf
} from "../../src/flows/chain.js";

const RECORD = fileURLToPath(new URL("../../.venue/deployment.json", import.meta.url));

/** The propose transaction's validity window (ms); it anchors `next_apply`. */
const PROPOSE_TTL_MS = 15_000;

/** Milliseconds taken past the chain-time boundary before acting. */
const PHASE_SLACK = 3_000;

interface OutRef {
  txHash: string;
  outputIndex: number;
}

interface Deployment {
  adapter: { hash: string; address: string };
  venueDelegate: { hash: string };
  registry: {
    policy: string;
    address: string;
    utxo: OutRef;
    script: { code: string; version: string };
    applyDelayMs: number;
    modules: number;
    delegateRegisteredAt?: string;
  };
}

function readRecord(): Deployment {
  if (!existsSync(RECORD)) {
    throw new Error(`no deployment at ${RECORD} - run the venue stage first`);
  }
  return JSON.parse(readFileSync(RECORD, "utf8")) as Deployment;
}

/** `txHash#outputIndex`, the key the ledger names an input by. */
const refKey = (ref: OutRef): string => `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;

/** The short form of a 28-byte hash, for logs. */
const short = (hash: string): string => `${hash.slice(0, 12)}...`;

/** A POSIX-ms timestamp as human-readable evidence. */
const asDate = (ms: number) => new Date(ms).toISOString();

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

/** A registry map rendered for logs. */
function renderRegistry(registry: Registry): string {
  if (registry.size === 0) return "{} (empty)";
  return [...registry]
    .map(([key, value]) => `${short(key)} -> ${short(value)}`)
    .join(", ");
}

// ------------------------------------------------------------ reading a datum

/** The value inside an `Option`, MeshJS-encoded as `Constr 0 []` | `Constr 0 [v]`. */
function someOf(value: unknown): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const node = value as Record<string, unknown>;
  const ctor = Number(
    Object.hasOwn(node, "constructor") ? node.constructor : node.alternative,
  );
  if (ctor !== 0 || !Array.isArray(node.fields)) return undefined;
  return node.fields.length === 1 ? node.fields[0] : undefined;
}

/** An `Int` node (`{ int }`, a number, or a bigint) as a number. */
function asInt(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (value !== null && typeof value === "object") {
    const node = value as Record<string, unknown>;
    if (Object.hasOwn(node, "int")) return Number(node.int);
  }
  return undefined;
}

/** Decode an inline `SettingsDatum` into `{ current, next, nextApply }`. */
function decodeSettingsDatum(plutusData: string): SettingsDatum {
  const d = deserializeDatum<Record<string, unknown>>(plutusData);
  const fields = Array.isArray(d.fields) ? d.fields : [];
  const ctor = Number(
    Object.hasOwn(d, "constructor") ? d.constructor : d.alternative,
  );
  if (ctor !== 0 || fields.length !== 3) {
    throw new Error("settings datum is not Constr 0 [current, next, next_apply]");
  }
  const next = someOf(fields[1]);
  const nextApply = asInt(someOf(fields[2]));
  return {
    current: fields[0] as Data,
    next: (next ?? null) as Data | null,
    nextApply: nextApply ?? null,
  };
}

/** Poll until the devnet's chain time reaches `targetMs`. */
async function waitUntilChainTimeMs(provider: ChainProvider,
  targetMs: number,
  timeoutMs = 300_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await chainNowMs(provider)) >= targetMs) return;
    await sleep(1_000);
  }
  throw new Error(`devnet did not reach time ${targetMs} within ${timeoutMs}ms`);
}

/**
 * Record what installed the entry, without disturbing the rest. The module
 * count is refreshed too, so the record agrees with the chain. `txHash` is
 * omitted on a re-run (the entry is already registered), which keeps the
 * original timestamp.
 */
function recordRegistration(modules: number, txHash?: string): void {
  const raw = JSON.parse(readFileSync(RECORD, "utf8")) as Record<string, unknown>;
  const registry = (raw.registry ?? {}) as Record<string, unknown>;
  if (txHash !== undefined) registry.delegateRegisteredAt = txHash;
  registry.modules = modules;
  raw.registry = registry;
  writeFileSync(
    RECORD,
    `${JSON.stringify(raw, (_key, value) => (typeof value === "bigint" ? value.toString() : value), 2)}\n`,
  );
}

// ------------------------------------------------------------------- the run

export async function runRegister(): Promise<Report> {
  const checks = new Checks();
  try {
    const provider = makeProvider();
    const funder = await devnetFunder(provider);
    const record = readRecord();

    const registryScript: PlutusScript = {
      code: record.registry.script.code,
      version: record.registry.script.version as PlutusScript["version"],
    };
    const registryAddr = record.registry.address;
    const registryPolicy = record.registry.policy;
    const rebuilt = resolveScriptHash(registryScript.code, registryScript.version);
    if (rebuilt !== registryPolicy) {
      throw new Error(
        `the recorded registry script rebuilds to ${rebuilt}, but the record names ` +
          `${registryPolicy}: re-run the venue deploy`,
      );
    }

    const adapterHash = record.adapter.hash;
    const delegateHash = record.venueDelegate.hash;
    console.log(
      `Connecting to the Yaci devnet at ${STORE_URL} ...\n` +
        `Registering ${short(adapterHash)} -> ${short(delegateHash)} in the treasury's registry ` +
        `(policy ${short(registryPolicy)}, timelock ${record.registry.applyDelayMs} ms)`,
    );

    // The current registry UTxO: the launch one until a Propose moves it, so it
    // is read from the chain every run rather than trusted from the record. The
    // registry's one-shot NFT is what tells it apart from change.
    const nftUnit = `${registryPolicy}${SETTINGS_TOKEN_NAME}`;
    const atAddress = await provider.fetchAddressUTxOs(registryAddr);
    const registryUtxo = atAddress.find((utxo) =>
      utxo.output.amount.some((asset) => asset.unit === nftUnit && asset.quantity === "1"),
    );
    if (registryUtxo === undefined) {
      throw new Error(
        `no registry UTxO carrying the NFT ${nftUnit} at ${registryAddr} - re-run the venue deploy`,
      );
    }

    checks.scenario("the treasury's registry");
    const current = readRegistry(registryUtxo);
    checks.record(
      "the registry UTxO is on-chain and its map reads back",
      true,
      `readRegistry(${refKey(registryUtxo.input)}) = { ${renderRegistry(current)} }` +
        ` (${current.size} registered module(s))`,
    );

    // Re-running must not propose a duplicate: if the entry is already exactly
    // what we would install, there is nothing to do.
    if (current.get(adapterHash) === delegateHash) {
      console.log(
        `\nThe adapter is already registered to this delegate - nothing to propose.`,
      );
      checks.record(
        "the entry is already present; no change proposed",
        registeredDelegate(registryUtxo, adapterHash) === delegateHash,
        `readRegistry(${refKey(registryUtxo.input)})[adapter] = ${short(delegateHash)}`,
      );
      recordRegistration(current.size, record.registry.delegateRegisteredAt);
      return { flow: "venue-register", checks: checks.checks };
    }

    const live = decodeSettingsDatum(registryUtxo.output.plutusData!);
    if (live.next !== null) {
      throw new Error(
        "the registry already carries a pending change; wait for its `next_apply` " +
          `(${asDate(live.nextApply ?? 0)}) and apply it before proposing`,
      );
    }

    const target = new Map(current);
    target.set(adapterHash, delegateHash);

    // ----- the Propose: signed by the registry's `propose_auth` key (the funder)
    checks.scenario("Propose the entry (key-authorised)");
    const validFrom = await chainNowMs(provider);
    const timing = proposalTiming({
      validFrom,
      applyDelay: record.registry.applyDelayMs,
      ttlMs: PROPOSE_TTL_MS,
    });
    const proposeHash = await landTx(
      provider,
      "register: Propose",
      async () =>
        buildWith(
          provider,
          funder,
          proposeParts({
            script: registryScript,
            settingsUtxo: registryUtxo,
            // The chain-decoded map is not MeshJS's own map encoding, so the
            // current value is re-encoded from the read registry.
            datum: { current: registryToData(current), next: null, nextApply: null },
            newValue: registryToData(target),
            validFrom,
            proposeAuth: keyCred(funder),
            applyDelay: record.registry.applyDelayMs,
            ttlMs: PROPOSE_TTL_MS,
          }),
        ),
      [funder],
    );
    checks.pass(
      "the Propose is accepted (propose_auth = the funder key)",
      `tx ${proposeHash.slice(0, 16)}...; next_apply ${asDate(timing.nextApply)}`,
    );

    let queuedUtxo = await scriptOutputOf(provider, proposeHash, registryAddr);
    const queued = decodeSettingsDatum(queuedUtxo.output.plutusData!);
    checks.record(
      "the change is queued, not live: current untouched, next is pending",
      queued.next !== null &&
        queued.nextApply === timing.nextApply &&
        !readRegistry(queuedUtxo).has(adapterHash),
      `current = { ${renderRegistry(readRegistry(queuedUtxo))} }; ` +
        `next = Some({ adapter -> ${short(delegateHash)} }); ` +
        `next_apply ${asDate(queued.nextApply ?? 0)}`,
    );

    // ----- wait out the timelock, then the permissionless Apply
    // The `apply_auth` is the permissionless `treasury_apply` withdraw-0 (the
    // same authorizer the deployment wired), so the Apply needs no key - and
    // its stake credential is already registered by the deployment.
    const applyScript = useValidator("treasury_apply.withdraw", [SETTINGS_TOKEN_NAME]);
    const applyAuth: Credential = scriptCred(resolveScriptHash(applyScript.code, "V3"));
    const applyAuthorizer: ScriptAuthorizer = {
      scriptCbor: applyScript.code,
      redeemer: mConStr0([]),
    };

    const waitStarted = Date.now();
    console.log(
      `\n  the change opens at ${asDate(queued.nextApply ?? 0)}; waiting out the ` +
        `registry's ${record.registry.applyDelayMs / 1_000}s timelock on chain ...`,
    );
    await waitUntilChainTimeMs(provider, (queued.nextApply ?? 0) + PHASE_SLACK);
    const waitedMs = Date.now() - waitStarted;

    checks.scenario("Apply the matured change (permissionless)");
    // Paid by a third party, never the proposer: the authorisation is the
    // `treasury_apply` withdraw-0, not a key.
    const payer = await fundedAccount(provider);
    const applyHash = await landTx(
      provider,
      "register: Apply",
      async () =>
        buildWith(
          provider,
          payer,
          applyParts({
            script: registryScript,
            settingsUtxo: queuedUtxo,
            datum: {
              current: registryToData(current),
              next: registryToData(target),
              nextApply: queued.nextApply,
            },
            validFrom: await chainNowMs(provider),
            applyAuth,
            authorizer: applyAuthorizer,
          }),
        ),
      [payer],
    );
    checks.pass(
      "the post-delay Apply is accepted, paid by a third party (no registry key needed)",
      `tx ${applyHash.slice(0, 16)}... (waited ${(waitedMs / 1_000).toFixed(1)}s)`,
    );

    // ----- read the map back off the chain: this is the deliverable's proof
    queuedUtxo = await scriptOutputOf(provider, applyHash, registryAddr);
    const applied = readRegistry(queuedUtxo);
    const resolves = registeredDelegate(queuedUtxo, adapterHash);
    checks.record(
      "the registry now maps the adapter to the delegate, read back off the chain",
      applied.size === 1 && applied.get(adapterHash) === delegateHash && resolves === delegateHash,
      `readRegistry(${refKey(queuedUtxo.input)}) = { ${renderRegistry(applied)} } ` +
        `(${applied.size} registered module(s)); registeredDelegate(adapter) = ${short(resolves)}`,
    );

    recordRegistration(applied.size, applyHash);
    checks.pass(
      "the registration is recorded for the exit stage",
      `registry.delegateRegisteredAt = ${applyHash.slice(0, 16)}...`,
    );

    return { flow: "venue-register", checks: checks.checks };
  } catch (err) {
    return { flow: "venue-register", checks: checks.checks, error: describeError(err) };
  }
}

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runRegister();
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
