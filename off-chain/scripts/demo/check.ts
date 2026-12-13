/**
 * Prove the demo is discoverable, the way a client would: **one** query at the
 * index address, and nothing else.
 *
 * It reads the ids the boot recorded in `../.env`, asks the index address for
 * its UTxOs once, and checks that each demo DAO is there with a datum that
 * decodes to the six fields the frozen contract names - in particular a
 * non-empty `config`, the hash a client cannot derive and the operators live
 * behind. Addresses are then resolved from those hashes (one extra, sequential
 * read per DAO) so a human can see the record and the chain agree.
 *
 * An entry that does not decode is *expected* on a long-lived devnet: the datum
 * gained its sixth field after the first entries were minted, so stale entries
 * are counted and reported, never treated as this run's failure.
 *
 *   just demo-check
 *
 * Exits non-zero on any failed check, so it can gate a hand-off.
 */

import { deserializeAddress, deserializeDatum } from "@meshsdk/core";

import {
  makeProvider,
  NETWORK_NAME,
  ON_DEVNET,
  STORE_URL_DISPLAY,
  type YaciProvider
} from "../lib/devnet.js";
import {
  entriesAtIndex,
  indexAddress,
  treasuryAddressOf
} from "../../src/flows/entry.js";
import { readEnv, recordFor, recordPrefix } from "../lib/treasury-env.js";

const HASH_28 = /^[0-9a-f]{56}$/;

/** One expectation: a DAO the boot recorded, and the name it is discoverable under. */
interface Expected {
  label: string;
  /** The entry's asset name, from `.env`'s `TREASURY[_SECOND]_DAO_ID`. */
  id: string | undefined;
  /** The treasury's base address, from `.env`, to cross-check the chain read. */
  wallet: string | undefined;
}

/**
 * This network's record, and how many DAOs it says it holds. A preset can leave
 * the second community out (`DEMO_SECOND=0`), and `demo-boot` records how many
 * it deployed as `<prefix>DAOS` - so there is no second entry to insist on then.
 * The record is per network: the devnet and preprod deployments live under their
 * own prefixes in the same `.env`.
 */
const values = readEnv();
const flagship = recordFor(NETWORK_NAME, values);
const second = recordFor(NETWORK_NAME, values, "SECOND_");
const secondDeployed = values.get(`${recordPrefix(NETWORK_NAME)}DAOS`) !== "1";

const expected: Expected[] = [
  {
    label: "flagship (Project X)",
    id: flagship?.id,
    wallet: flagship?.addresses["wallet"],
  },
  ...(secondDeployed
    ? [
        {
          label: "second community",
          id: second?.id,
          wallet: second?.addresses["wallet"],
        },
      ]
    : []),
];

const checks: { ok: boolean; what: string; detail: string }[] = [];
const record = (ok: boolean, what: string, detail: string): void => {
  checks.push({ ok, what, detail });
};

/** Every script published as a reference at one address, by script hash. */
async function publishedScripts(
  provider: YaciProvider,
  address: string | undefined,
): Promise<Map<string, string>> {
  const published = new Map<string, string>();
  if (address === undefined || address === "") return published;
  for (const utxo of await provider.fetchAddressUTxOs(address)) {
    const hash = utxo.output.scriptHash?.toLowerCase();
    if (hash !== undefined && utxo.output.scriptRef !== undefined) {
      published.set(hash, `${utxo.input.txHash}#${utxo.input.outputIndex}`);
    }
  }
  return published;
}

/**
 * The bound script hashes a wallet UTxO's inline datum lists.
 *
 * Its first field is the spender map, keyed by each bound's script hash - the
 * scripts a reference-witness spend of that wallet has to find published.
 */
function boundHashes(plutusData: string | undefined): string[] {
  if (plutusData === undefined) return [];
  const datum = deserializeDatum(plutusData) as unknown as {
    fields?: { map?: { k: { bytes?: string } }[] }[];
  };
  const entries = datum.fields?.[0]?.map ?? [];
  return entries.flatMap((entry) =>
    entry.k.bytes === undefined ? [] : [entry.k.bytes.toLowerCase()],
  );
}

async function main(): Promise<void> {
  console.log(`network:  ${NETWORK_NAME}${ON_DEVNET ? " (local devnet)" : ""}`);
  console.log(`chain:    ${STORE_URL_DISPLAY}`);

  const missing = expected.filter((e) => e.id === undefined || e.id === "");
  if (missing.length > 0) {
    throw new Error(
      `../.env records no deployment id for ${missing.map((e) => e.label).join(", ")}. ` +
        "Run `just demo-boot` first.",
    );
  }

  // The one query. Everything below is either this answer or an address
  // resolved from it, so a client needs exactly this call to list the DAOs.
  const provider = makeProvider();
  const entries = await entriesAtIndex(provider);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const stale = entries.filter((entry) => entry.datum === null);

  console.log("");
  console.log(`the one query returned ${entries.length} entry/entries` +
    (stale.length > 0 ? ` (${stale.length} stale, skipped)` : ""));

  // One read shared by the per-DAO checks below: every script published as a
  // reference sits at the funder's address, and every reference-witness spend
  // of a treasury wallet reads them.
  const funder = flagship?.funder ?? "(no funder address recorded)";
  const published = await publishedScripts(provider, flagship?.funder);

  const lines: string[] = [];
  for (const want of expected) {
    const entry = byName.get(want.id!);
    if (entry === undefined) {
      record(false, `${want.label}: discoverable`, `no entry named ${want.id} at the index address`);
      continue;
    }
    record(true, `${want.label}: discoverable`, `one entry, asset name ${entry.name}`);

    const datum = entry.datum;
    const sixFields =
      datum !== null && HASH_28.test(datum.config) && datum.config !== "";
    record(
      sixFields,
      `${want.label}: decodes to six fields with a non-empty config`,
      datum === null
        ? `does not decode: ${entry.problem}`
        : `id="${datum.id}", treasury ${datum.treasury.slice(0, 12)}..., config ${datum.config}`,
    );
    if (datum === null) continue;

    const hashes = [
      datum.treasury,
      datum.proposalPolicy,
      datum.vote,
      datum.settings,
      datum.config,
    ];
    record(
      hashes.every((hash) => HASH_28.test(hash)),
      `${want.label}: all five hashes are 28 bytes`,
      hashes.join(" "),
    );
    record(
      datum.id.startsWith(`${entry.name}#`),
      `${want.label}: the label is the entry's own name`,
      `id="${datum.id}"`,
    );

    // One extra read per DAO, sequential: the treasury's address, from the
    // entry's `treasury` hash (the NFT's policy) and the NFT's name.
    const resolved = await treasuryAddressOf(provider, datum.treasury);
    record(
      resolved !== null && resolved === want.wallet,
      `${want.label}: the recorded treasury address is the one holding the NFT`,
      resolved === null
        ? "the asset route answered nothing (the index has not caught up?)"
        : `${resolved}${resolved === want.wallet ? " == ../.env" : ` != ../.env (${want.wallet})`}`,
    );

    // Every script a reference-witness spend of this wallet reads has to still
    // be published: its own wallet script, plus one per bound its datum lists.
    // Spend one of those 50 ADA UTxOs (a coin selector will, given the chance)
    // and the wallet can no longer be spent at all - nothing else notices.
    const walletUtxos = await provider.fetchAddressUTxOs(want.wallet!);
    const walletUtxo = walletUtxos[0];
    if (walletUtxo === undefined) {
      record(
        false,
        `${want.label}: reference scripts still unspent`,
        `no UTxO at ${want.wallet}`,
      );
      continue;
    }
    const bounds = boundHashes(walletUtxo.output.plutusData);
    const needed = [deserializeAddress(want.wallet!).scriptHash.toLowerCase(), ...bounds];
    const spent = needed.filter((hash) => !published.has(hash));
    record(
      spent.length === 0,
      `${want.label}: all ${needed.length} reference scripts still unspent`,
      spent.length === 0
        ? `wallet script + ${bounds.length} bound(s), all at ${funder}`
        : `spent: ${spent.map((hash) => hash.slice(0, 12)).join(", ")} - ` +
          "a reference-witness spend of this wallet can no longer be built",
    );

    lines.push(
      [
        `  ${want.label}`,
        `    name:              ${entry.name}`,
        `    id (datum):        ${datum.id}`,
        `    treasury:          ${datum.treasury}`,
        `    proposal_policy:   ${datum.proposalPolicy}`,
        `    vote:              ${datum.vote}`,
        `    settings:          ${datum.settings}`,
        `    config:            ${datum.config}`,
        `    treasury address:  ${resolved ?? "(unresolved)"}`,
      ].join("\n"),
    );
  }

  console.log("");
  console.log("the demo's entries, as read back:");
  for (const line of lines) console.log(line);

  console.log("");
  console.log("checks:");
  for (const check of checks) {
    console.log(`  ${check.ok ? "v" : "x"} ${check.what}`);
    if (!check.ok) console.log(`      ${check.detail}`);
  }

  const failed = checks.filter((check) => !check.ok).length;
  console.log("");
  console.log(
    `${checks.length - failed} held, ${failed} did not ` +
      `(${entries.length} entries, ONE query; ${expected.length} demo DAO(s) expected)`,
  );

  if (failed > 0) {
    process.exitCode = 1;
    return;
  }

  const deployment = expected
    .map((want) => byName.get(want.id!)?.datum)
    .filter((datum) => datum !== undefined);
  console.log("");
  console.log("paste into the judging checklist:");
  console.log(
    `  ${deployment.length}/${expected.length} preconfigured DAOs discoverable at ` +
      `the index address ${indexAddress()} in ONE request; each decodes to six ` +
      "fields with a non-empty config hash.",
  );
  const scripts = checks.filter((check) => check.what.includes("reference scripts"));
  console.log(
    `  ${scripts.filter((check) => check.ok).length}/${scripts.length} of those ` +
      `wallets' reference scripts are still unspent (one read at ${funder}).`,
  );
  for (const want of expected) {
    const datum = byName.get(want.id!)?.datum;
    if (datum != null && want.wallet !== undefined) {
      console.log(`  ${want.label}: treasury ${want.wallet}, id ${datum.id}`);
    }
  }
}

main().catch((err: unknown) => {
  console.error(`\ndemo check failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
