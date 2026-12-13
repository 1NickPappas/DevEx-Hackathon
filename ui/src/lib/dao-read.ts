/**
 * The chain reader: `readDaos()` turns the directory entry and the treasury's own
 * UTxOs into the view model the pages already render (`@/mock/daos`).
 *
 * Discovery is one request — the entries at the directory policy's address — and
 * everything after it is per DAO, in the order DEMO_PREPROD.md's table gives:
 * the treasury address (via the treasury NFT), the balance, the wallet datum
 * (bounds and this epoch's spend), the wallet-config instance (the operators),
 * our fee-terms instance (the fee terms and anything queued behind the timelock),
 * the stake account, the proposals, and the votes. Each read is cached by
 * `chain.ts`, so a second look at a DAO costs nothing.
 *
 * Two failure rules, deliberately different:
 *
 *   - an **entry** whose datum will not decode is skipped and counted — an older
 *     deployment wrote five fields where six are expected, and that must not
 *     take the directory down with it;
 *   - anything **else** that fails (a missing treasury NFT, an unreadable config
 *     instance, a devnet that does not serve `/accounts`) degrades to the empty
 *     value and the DAO still renders with what could be read.
 *
 * What the chain does not carry is worth stating, because it shapes the view: a
 * bound's `Data` is its *state*, never its parameters. A cap, an allow-list and a
 * recipient list are compiled into the bound script, so the wallet datum can say
 * that a bound exists, what the deployment calls it, and how much this period has
 * moved through it — never the ceiling itself. Those numbers are left at zero
 * rather than invented, and the chain view renders the state it does have.
 */

import {
  deserializeAddress,
  resolveRewardAddress,
  scriptAddress,
  serializeAddressObj,
} from "@meshsdk/core";

import { INDEX_ADDRESS, INDEX_NETWORK_ID, INDEX_POLICY } from "@/index-address.generated";
import { accountInfo, addressUtxos, assetAddresses, type ChainUtxo } from "@/lib/chain";
import {
  assetPeriodStateFrom,
  decodeIndexDatum,
  decodeProposalDatum,
  decodeSettingsDatum,
  decodeVoteDatum,
  decodeWalletDatum,
  treasurySettingsFrom,
  walletConfigFrom,
  type DatumJson,
  type IndexDatum,
  type ProposalDatum,
  type SettingsDatum,
  type WalletDatum,
} from "@/lib/decoders";
import type { Dao, DaoMember, Proposal, ProposalStage } from "@/mock/daos";
import type { AssetAmount, Recipient } from "@/mock/treasury";

/** `stringToHex("treasury")` — the treasury NFT's asset name (`deploy.ts`). */
const TREASURY_NFT_NAME = "7472656173757279";

/** A script hash, in hex. */
const HASH_HEX = 56;

/** One delegated spending bound, as the wallet datum lists it. */
export type ChainBound = {
  scriptHash: string;
  /** The deployment's own word for this bound (`daos.json`), or a truncated hash. */
  label: string;
  /** Set when the bound's `Data` is a per-epoch accumulator. */
  period?: number;
  spent?: number;
};

/**
 * A DAO read from the chain. It is a `Dao` — the pages render it unchanged — plus
 * the facts the shared view model has no field for: the entry's own id, the
 * treasury hash, and the bound list with its on-chain state.
 */
export type ChainDao = Dao & {
  chain: {
    /** The entry's asset name, also the DAO's URL id. */
    entryName: string;
    /** The label the deployment wrote into the entry's datum. */
    entryId: string;
    treasuryHash: string;
    /**
     * The wallet-config settings instance's script hash. Not a number the page
     * shows: it is one of the wallet script's own parameters, so `adminAmong`
     * needs it to rebuild that script and test a credential against its hash.
     */
    settingsPolicy: string;
    bounds: ChainBound[];
  };
};

/** The display text `daos.json` carries for one entry (the frozen contract). */
type DaoLabels = {
  name?: string;
  tagline?: string;
  about?: string;
  operatorsLabel?: string;
  /** Bound script hash -> the deployment's word for that bound. */
  bounds?: Record<string, string>;
  /**
   * Extras the boot command may write, because the chain cannot carry them: a
   * cap and an allow-list are script parameters, so a wallet datum stores only
   * the accumulator, never the ceiling. Read when present, absent otherwise.
   */
  adaEpochCap?: number;
  assetEpochCaps?: Record<string, number>;
  assets?: string[];
  recipients?: Recipient[];
};

/**
 * The labels, keyed by the entry's asset name. Vite inlines the file, so there is
 * no request for it; an absent or empty file leaves every DAO rendering by id.
 */
const labelModules = import.meta.glob<Record<string, DaoLabels>>("../preprod/daos.json", {
  eager: true,
  import: "default",
});

const labels: Record<string, DaoLabels> = Object.values(labelModules)[0] ?? {};

/** What one directory read produced, and how many entries it had to skip. */
export type DirectoryRead = { daos: ChainDao[]; skipped: number };

const short = (hash: string): string =>
  hash.length <= 16 ? hash : `${hash.slice(0, 10)}…${hash.slice(-4)}`;

/** `scriptAddress(hash)` + `serializeAddressObj` — the enterprise address a script hash lives at. */
function scriptAddr(hash: string): string {
  return serializeAddressObj(scriptAddress(hash), INDEX_NETWORK_ID);
}

/** A read that may fail without taking the whole DAO with it. */
async function attempt<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch {
    return fallback;
  }
}

/** The unit (policy + name, hex) of the first NFT minted under `policy`. */
function nftNameUnder(utxo: ChainUtxo, policy: string): string | null {
  for (const amount of utxo.amount) {
    if (amount.unit.length > HASH_HEX && amount.unit.startsWith(policy) && amount.quantity === "1") {
      return amount.unit.slice(HASH_HEX);
    }
  }
  return null;
}

// -------------------------------------------------------------------- balance

/** The treasury's holdings, summed over its UTxOs, ADA first. */
function sumBalance(utxos: ChainUtxo[]): AssetAmount[] {
  const byUnit = new Map<string, number>();
  for (const utxo of utxos) {
    for (const amount of utxo.amount) {
      byUnit.set(amount.unit, (byUnit.get(amount.unit) ?? 0) + Number(amount.quantity));
    }
  }
  const assets: AssetAmount[] = [{ asset: "ADA", amount: (byUnit.get("lovelace") ?? 0) / 1_000_000 }];
  for (const [unit, quantity] of byUnit) {
    if (unit === "lovelace") continue;
    assets.push({ asset: `${unit.slice(0, 8)}…${unit.slice(HASH_HEX, HASH_HEX + 8)}`, amount: quantity });
  }
  return assets;
}

/** The wallet datum among a treasury's UTxOs, or null when none carries one. */
function walletDatumOf(utxos: ChainUtxo[]): WalletDatum | null {
  for (const utxo of utxos) {
    if (utxo.inline_datum === null || utxo.inline_datum === undefined) continue;
    const wallet = decodeWalletDatum(utxo.inline_datum);
    if (wallet.ok) return wallet.value;
  }
  return null;
}

// --------------------------------------------------------------------- bounds

/**
 * The wallet datum's spenders, labelled and with their accumulator read out. The
 * `Data` of a per-epoch cap is `AssetPeriodState { period, acc_spend }`; a bound
 * that stores anything else is listed without a period.
 */
function readBounds(wallet: WalletDatum | null, entryLabels: DaoLabels): ChainBound[] {
  if (wallet === null) return [];
  return wallet.spenders.map((spender) => {
    const label = entryLabels.bounds?.[spender.scriptHash] ?? `bound ${short(spender.scriptHash)}`;
    const state = assetPeriodStateFrom(spender.data, "bound state");
    return state.ok
      ? { scriptHash: spender.scriptHash, label, period: state.value.period, spent: state.value.accSpend }
      : { scriptHash: spender.scriptHash, label };
  });
}

/** The bound whose label names ADA, else the first accumulator — the epoch's ADA spend. */
function adaBound(bounds: ChainBound[]): ChainBound | undefined {
  return (
    bounds.find((b) => b.spent !== undefined && /ada/i.test(b.label)) ??
    bounds.find((b) => b.spent !== undefined)
  );
}

// ------------------------------------------------------------------ proposals

/** The stage the view model has for each library status. */
function stageOf(status: ProposalDatum["status"]): ProposalStage {
  return status.kind === "Tally" ? "tally" : "voting";
}

/** One proposal UTxO as a row the pages render. The chain carries no title. */
function proposalFrom(utxo: ChainUtxo, datum: ProposalDatum, name: string): Proposal {
  const status = datum.status;
  const start = datum.startTime;
  const votingEnds = start + datum.timingConfig.draftLength + datum.timingConfig.votingLength;
  const tallyEnds = votingEnds + datum.timingConfig.tallyLength;

  const deadline =
    status.kind === "Voting"
      ? `voting ends ${new Date(votingEnds).toISOString()}`
      : status.kind === "Tally"
        ? `tally ends ${new Date(tallyEnds).toISOString()}`
        : `draft ends ${new Date(start + datum.timingConfig.draftLength).toISOString()}`;

  const summary =
    status.kind === "Draft"
      ? `A draft collecting cosigners (${status.cosigningStake} staked so far).`
      : status.kind === "Voting"
        ? "Voting is open; the tally below is counted from the vote UTxOs."
        : `Voting closed; the votes were tallied (${status.votes.join(" / ")}).`;

  return {
    id: name,
    title: `Proposal ${short(name)}`,
    summary,
    author: `proposal ${short(utxo.tx_hash)}`,
    stage: stageOf(status),
    threshold: datum.thresholds.execute,
    deadline,
  };
}

/**
 * Count votes cast on one proposal. The library's `voted_option` indexes the
 * proposal's `results`, and the flows vote 0 for yes, 1 for no and 2 for abstain.
 */
function tallyVotes(votes: { votedOption: number; stake: number }[]): {
  yes: number;
  no: number;
  abstain: number;
} {
  const tally = { yes: 0, no: 0, abstain: 0 };
  for (const vote of votes) {
    if (vote.votedOption === 0) tally.yes += vote.stake;
    else if (vote.votedOption === 1) tally.no += vote.stake;
    else tally.abstain += vote.stake;
  }
  return tally;
}

/** The first settings instance datum at a script hash's own address, or null. */
async function settingsAt(policy: string): Promise<SettingsDatum | null> {
  const utxos = await attempt(() => addressUtxos(scriptAddr(policy)), []);
  for (const utxo of utxos) {
    if (utxo.inline_datum === null || utxo.inline_datum === undefined) continue;
    const decoded = decodeSettingsDatum(utxo.inline_datum);
    if (decoded.ok) return decoded.value;
  }
  return null;
}

// ---------------------------------------------------------------------- stake

function stakeFrom(address: string, account: { pool_id?: string | null } | null): Dao["stake"] {
  let stakeCredentialHash = "";
  try {
    stakeCredentialHash = deserializeAddress(address).stakeCredentialHash ?? "";
  } catch {
    stakeCredentialHash = "";
  }
  if (stakeCredentialHash.length === 0) {
    return {
      status: "specified",
      note: "the treasury is an enterprise address, so nothing is delegated",
    };
  }
  if (account !== null && account.pool_id) {
    return { status: "delegated", note: `delegated to ${account.pool_id}` };
  }
  return {
    status: "specified",
    note: "the stake credential is a script; a poll registers and delegates it, and none has run yet",
  };
}

/** The queued change behind the timelock, in the deployment's own terms. */
function queuedFrom(
  next: DatumJson | null,
  nextApply: number | null,
  current: { fee: { rateBps: number } } | null,
): Dao["settings"]["queued"] {
  if (next === null) return null;
  const appliesAt = nextApply !== null ? new Date(nextApply).toISOString() : "one delay from now";
  const proposed = treasurySettingsFrom(next);
  if (proposed.ok && current !== null && proposed.value.fee.rateBps !== current.fee.rateBps) {
    return { what: `fee rate ${current.fee.rateBps} → ${proposed.value.fee.rateBps} bps`, appliesAt };
  }
  return { what: "a new settings value", appliesAt };
}

// -------------------------------------------------------------------- the DAO

/** The deployment's own words, or honest fallbacks that never invent a number. */
function describeDao(entry: IndexDatum, entryLabels: DaoLabels): Pick<Dao, "name" | "tagline" | "about"> {
  return {
    name: entryLabels.name ?? entry.id,
    tagline: entryLabels.tagline ?? "A treasury discovered on-chain through the DAO directory.",
    about:
      entryLabels.about ??
      "Read from the chain: the directory entry names this treasury's wallet, its proposals and its vote validator.",
  };
}

/** Everything one entry and its treasury produce, or null when the entry is unreadable. */
async function readDao(utxo: ChainUtxo, policy: string): Promise<ChainDao | null> {
  const entryName = nftNameUnder(utxo, policy);
  if (entryName === null || utxo.inline_datum === null || utxo.inline_datum === undefined) return null;
  const decoded = decodeIndexDatum(utxo.inline_datum);
  if (!decoded.ok) return null;
  const entry = decoded.value;
  const entryLabels = labels[entryName] ?? {};

  // The treasury's base address, via the NFT it mints under its own script hash.
  const treasuryAddresses = await attempt(
    () => assetAddresses(entry.treasury + TREASURY_NFT_NAME),
    [],
  );
  const address = treasuryAddresses[0]?.address ?? "";
  const treasuryUtxos = address.length > 0 ? await attempt(() => addressUtxos(address), []) : [];

  const bounds = readBounds(walletDatumOf(treasuryUtxos), entryLabels);
  const ada = adaBound(bounds);

  // The operators: the wallet-config instance's `current` is the M-of-N set.
  const configDatum = await settingsAt(entry.config);
  const config = configDatum !== null ? walletConfigFrom(configDatum.current) : null;

  // The fee terms, and whatever is queued behind the timelock.
  const settingsDatum = await settingsAt(entry.settings);
  const current = settingsDatum !== null ? treasurySettingsFrom(settingsDatum.current) : null;

  // The stake account behind the treasury's base address.
  const account = await attempt(
    async () => {
      if (address.length === 0) return null;
      return await accountInfo(resolveRewardAddress(address));
    },
    null,
  );

  // Proposals and votes live at their validators' own addresses.
  const proposalUtxos = await attempt(() => addressUtxos(scriptAddr(entry.proposalPolicy)), []);
  const voteUtxos = await attempt(() => addressUtxos(scriptAddr(entry.vote)), []);

  const votes: { proposal: string; votedOption: number; stake: number }[] = [];
  for (const voteUtxo of voteUtxos) {
    if (voteUtxo.inline_datum === null || voteUtxo.inline_datum === undefined) continue;
    const vote = decodeVoteDatum(voteUtxo.inline_datum);
    if (vote.ok) {
      votes.push({
        proposal: vote.value.proposal,
        votedOption: vote.value.votedOption,
        stake: vote.value.stake,
      });
    }
  }

  const proposals: Proposal[] = [];
  for (const proposalUtxo of proposalUtxos) {
    if (proposalUtxo.inline_datum === null || proposalUtxo.inline_datum === undefined) continue;
    const name = nftNameUnder(proposalUtxo, entry.proposalPolicy);
    if (name === null) continue;
    const datum = decodeProposalDatum(proposalUtxo.inline_datum);
    if (!datum.ok) continue;
    const proposal = proposalFrom(proposalUtxo, datum.value, name);
    if (datum.value.status.kind === "Tally") {
      const tallied = datum.value.status.votes.map((stake, option) => ({ votedOption: option, stake }));
      proposal.tally = { ...tallyVotes(tallied), unit: "staked" };
    } else {
      const counted = tallyVotes(votes.filter((v) => v.proposal === name));
      if (counted.yes + counted.no + counted.abstain > 0) {
        proposal.tally = { ...counted, unit: "staked" };
      }
    }
    proposals.push(proposal);
  }

  const members: DaoMember[] = (config?.ok ? config.value.members : []).map((hash, index) => ({
    label: `member ${index + 1}`,
    credential: hash,
  }));

  const feeTerms =
    current !== null && current.ok
      ? {
          rateBps: current.value.fee.rateBps,
          rateLabel: `${current.value.fee.rateBps / 100}% of what actually moves`,
          beneficiary: { label: "the fee beneficiary", credential: current.value.fee.beneficiary.hash },
        }
      : {
          rateBps: 0,
          rateLabel: "not readable from this settings instance",
          beneficiary: { label: "unknown", credential: "" },
        };

  return {
    // The id in the URL is the entry's asset name — the seed transaction id.
    // The validator lets one transaction mint two entries, and those share the
    // name: only the datum's own `id` (`<txHash>#<index>`) tells them apart, so
    // a deep link to such a pair is ambiguous. Nothing here needs the name to be
    // unique; the labels file is keyed by it either way.
    id: entryName,
    kind: "real",
    ...describeDao(entry, entryLabels),
    address,
    assets: sumBalance(treasuryUtxos),
    epoch: {
      number: ada?.period ?? 0,
      spentAda: (ada?.spent ?? 0) / 1_000_000,
      spentByAsset: {},
    },
    bounds: {
      adaEpochCap: entryLabels.adaEpochCap ?? 0,
      assetEpochCaps: entryLabels.assetEpochCaps ?? {},
      assets: entryLabels.assets ?? [],
      recipients: entryLabels.recipients ?? [],
    },
    operators: {
      threshold: config?.ok ? config.value.threshold : 0,
      total: members.length,
      label: entryLabels.operatorsLabel ?? "the operators",
      members,
    },
    feeTerms,
    settings: {
      applyDelayLabel:
        current !== null && current.ok ? `${current.value.applyDelay / 1000} s` : "unknown",
      queued: queuedFrom(
        settingsDatum?.next ?? null,
        settingsDatum?.nextApply ?? null,
        current !== null && current.ok ? current.value : null,
      ),
    },
    stake: stakeFrom(address, account),
    proposals,
    chain: {
      entryName,
      entryId: entry.id,
      treasuryHash: entry.treasury,
      settingsPolicy: entry.config,
      bounds,
    },
  };
}

/**
 * Every DAO the directory publishes, and how many entries could not be read.
 *
 * Discovery is one call. An entry that fails to decode — an older deployment's
 * five-field datum, say — is skipped and counted rather than throwing, so one
 * stale entry never hides the rest.
 *
 * `fresh` skips the session's read cache on the discovery call. A page that has
 * just written a directory entry is the case for it: the cache holds the list
 * from before that transaction, so the new DAO would otherwise be missing from
 * the very list it was just told to appear in. The per-DAO reads below are left
 * alone — a new entry's own addresses were never cached.
 */
export async function readDirectory(fresh = false): Promise<DirectoryRead> {
  if (INDEX_ADDRESS === null || INDEX_POLICY === null) {
    throw new Error(
      "The DAO directory address is not built in — run `npm run bundle-blueprint` (or `just -f ui/Justfile test`).",
    );
  }
  const entries = await addressUtxos(INDEX_ADDRESS, 1, fresh);
  const daos: ChainDao[] = [];
  let skipped = 0;
  for (const entry of entries) {
    const dao = await readDao(entry, INDEX_POLICY);
    if (dao === null) skipped += 1;
    else daos.push(dao);
  }
  return { daos, skipped };
}

/** `readDaos()` - the directory, without the skip count. */
export async function readDaos(fresh = false): Promise<ChainDao[]> {
  return (await readDirectory(fresh)).daos;
}

/**
 * Which of `candidates` is the admin this treasury was built with, or `null`.
 *
 * The Propose and Stake & delegate buttons both start a poll, and the transaction
 * that closes one is a settings change: it is authorised by the settings
 * instance's `propose_auth`, which a deployment sets to one credential - the same
 * one the wallet script carries as its `admin`. Neither is in a datum. Both are
 * script *parameters*, and a parameter cannot be read back out of a hash.
 *
 * It can be *checked*, though, and that is what this does. The wallet script's
 * hash is a pure function of its parameters, the chain carries that hash (the
 * directory entry's `treasury` field), and every other parameter is on the entry
 * - so rebuilding the script with a candidate credential and comparing the two
 * hashes is a proof that the candidate is the admin, not a guess. It is the same
 * test the flows' own `treasuryAt` makes before they will build anything, and the
 * rebuild is the contracts library's own `smartWalletScript`, so this is the
 * deployment's parameterisation rather than a copy of it.
 *
 * `null` means the admin is a credential no part of the entry names - not that
 * the treasury has none.
 */
export async function adminAmong(
  chain: ChainDao["chain"],
  candidates: readonly string[],
): Promise<string | null> {
  const unique = [
    ...new Set(
      candidates.filter((hash) => hash.length > 0).map((hash) => hash.toLowerCase()),
    ),
  ];
  if (unique.length === 0) return null;
  // The seed is the entry's own label, `"<txHash>#<index>"`. Anything else means
  // this entry is not one the wallet script can be rebuilt from.
  const [txHash = "", index = ""] = chain.entryId.split("#");
  const outputIndex = Number(index);
  if (!/^[0-9a-f]{64}$/i.test(txHash) || !Number.isInteger(outputIndex) || outputIndex < 0) {
    return null;
  }
  // Loaded on demand: this pulls the contracts library and MeshJS in, and only a
  // page that has both a treasury and a connected wallet ever needs it.
  const [{ SETTINGS_TOKEN_NAME, smartWalletScript }, { resolveScriptHash }] = await Promise.all([
    import("@contracts-library/meshjs"),
    import("@meshsdk/core"),
  ]);
  const walletHash = chain.treasuryHash.toLowerCase();
  for (const candidate of unique) {
    const script = smartWalletScript({
      seedUtxo: { txHash, outputIndex },
      settingsPolicy: chain.settingsPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: TREASURY_NFT_NAME,
      admin: { kind: "key", hash: candidate },
    });
    if (resolveScriptHash(script.code, script.version).toLowerCase() === walletHash) {
      return candidate;
    }
  }
  return null;
}
