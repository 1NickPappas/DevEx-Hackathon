/**
 * Plutus-Data decoders for every datum the DAO pages read.
 *
 * One rule, everywhere: a decoder never throws. A stale entry, a datum written
 * by an older deployment, or a value the contracts do not actually produce must
 * surface as `{ ok: false, reason }` so the reader can skip that one record and
 * keep going — a page that crashes on an unexpected byte string is worse than a
 * page that says it could not read one entry.
 *
 * The shapes mirror the on-chain types field for field (see
 * on-chain/lib/treasury/*.ak and the library's `contracts_library/`), so the
 * field order here is the contract, not a convenience. `deserializeDatum` from
 * MeshJS turns the datum CBOR into the JSON-shaped Plutus Data below:
 *
 *   Constr n [..]  ->  { constructor: n, fields: [..] }
 *   Int            ->  { int: bigint }
 *   ByteArray      ->  { bytes: "hex" }
 *   List<T>        ->  { list: [..] }
 *   Pairs<K,V>     ->  { map: [{ k, v }, ..] }
 */

import { deserializeDatum } from "@meshsdk/core";

/**
 * The JSON shape MeshJS's `deserializeDatum` produces. A constructor's
 * alternative and an integer both come back as `bigint` (a `BigNum`), so both
 * widths are accepted throughout.
 */
export type DatumJson =
  | { constructor: number | bigint; fields: DatumJson[] }
  | { int: bigint | number }
  | { bytes: string }
  | { list: DatumJson[] }
  | { map: { k: DatumJson; v: DatumJson }[] };

/** A decode that either produced a value or says why it could not. */
export type Decoded<T> = { ok: true; value: T } | { ok: false; reason: string };

const ok = <T>(value: T): Decoded<T> => ({ ok: true, value });
const fail = (reason: string): Decoded<never> => ({ ok: false, reason });

// ----------------------------------------------------------------- primitives

/** Parse a datum's CBOR into the JSON shape above. Never throws. */
function parseDatum(cbor: string): Decoded<DatumJson> {
  try {
    const parsed: unknown = deserializeDatum(cbor);
    if (parsed === null || typeof parsed !== "object") {
      return fail("datum did not decode to a Plutus value");
    }
    return ok(parsed as DatumJson);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * A constructor node. `in` cannot narrow it — every object has a `constructor` —
 * so the shape is tested field by field.
 */
type ConstrNode = Extract<DatumJson, { fields: DatumJson[] }>;

function isConstr(d: DatumJson): d is ConstrNode {
  const candidate = d as Partial<ConstrNode>;
  const index = candidate.constructor;
  return (typeof index === "number" || typeof index === "bigint") && Array.isArray(candidate.fields);
}

/** A constructor's alternative as a number. */
const constrIndex = (d: ConstrNode): number => Number(d.constructor);

function asConstr(d: DatumJson, index: number, fields: number, what: string): Decoded<DatumJson[]> {
  if (!isConstr(d)) return fail(`${what}: not a constructor`);
  if (constrIndex(d) !== index) {
    return fail(`${what}: constructor ${constrIndex(d)}, expected ${index}`);
  }
  if (d.fields.length !== fields) {
    return fail(`${what}: ${d.fields.length} fields, expected ${fields}`);
  }
  return ok(d.fields);
}

function asBytes(d: DatumJson, what: string): Decoded<string> {
  if (!("bytes" in d) || typeof d.bytes !== "string") return fail(`${what}: not a byte string`);
  return ok(d.bytes);
}

function asInt(d: DatumJson, what: string): Decoded<number> {
  if (!("int" in d)) return fail(`${what}: not an integer`);
  if (typeof d.int !== "bigint" && typeof d.int !== "number") {
    return fail(`${what}: not an integer`);
  }
  return ok(Number(d.int));
}

function asList(d: DatumJson, what: string): Decoded<DatumJson[]> {
  if (!("list" in d) || !Array.isArray(d.list)) return fail(`${what}: not a list`);
  return ok(d.list);
}

function asMap(d: DatumJson, what: string): Decoded<{ k: DatumJson; v: DatumJson }[]> {
  if (!("map" in d) || !Array.isArray(d.map)) return fail(`${what}: not a map`);
  return ok(d.map);
}

/** `Option<T>`: `Constr 0 [t]` is `Some`, `Constr 1 []` is `None`. */
function asOption(d: DatumJson, what: string): Decoded<DatumJson | null> {
  if (!isConstr(d)) return fail(`${what}: not an option`);
  if (constrIndex(d) === 1 && d.fields.length === 0) return ok(null);
  if (constrIndex(d) === 0 && d.fields.length === 1) return ok(d.fields[0]);
  return fail(`${what}: not a well-formed option`);
}

/** A byte string read as UTF-8 text (the entry's `id` label). */
function hexToText(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------- credentials

export type Credential = { kind: "key" | "script"; hash: string };

/** `Credential = Constr 0 [hash]` (key) | `Constr 1 [hash]` (script). */
function credentialFrom(node: DatumJson, what: string): Decoded<Credential> {
  if (!isConstr(node)) return fail(`${what}: not a credential`);
  const kind = constrIndex(node) === 0 ? "key" : constrIndex(node) === 1 ? "script" : null;
  if (kind === null) return fail(`${what}: constructor ${constrIndex(node)}, expected 0 or 1`);
  if (node.fields.length !== 1) return fail(`${what}: ${node.fields.length} fields, expected 1`);
  const hash = asBytes(node.fields[0], `${what}.hash`);
  if (!hash.ok) return hash;
  return ok({ kind, hash: hash.value });
}

// ------------------------------------------------------------- index (entry)

/**
 * The DAO directory entry (`on-chain/lib/treasury/index.ak`):
 * `Constr 0 [id, treasury, proposal_policy, vote, settings, config]` — six byte
 * strings, in that order. The frozen contract; a 5-field entry from before the
 * `config` field was added refuses here, which is the point.
 */
export type IndexDatum = {
  /** The deployment's label, `"<seedTxHash>#<index>"`. */
  id: string;
  /** The treasury wallet's script hash (== the treasury NFT's policy). */
  treasury: string;
  /** The proposal validator's hash (== the proposal NFT's policy). */
  proposalPolicy: string;
  /** The vote validator's hash. */
  vote: string;
  /** Our `treasury_settings` instance's hash (the fee terms). */
  settings: string;
  /** The wallet-config settings instance's hash (the operators). */
  config: string;
};

const INDEX_FIELDS: (keyof IndexDatum)[] = [
  "id",
  "treasury",
  "proposalPolicy",
  "vote",
  "settings",
  "config",
];

export function decodeIndexDatum(cbor: string): Decoded<IndexDatum> {
  const node = parseDatum(cbor);
  if (!node.ok) return node;
  const fields = asConstr(node.value, 0, 6, "IndexDatum");
  if (!fields.ok) return fields;

  const hashes: string[] = [];
  for (let i = 1; i < INDEX_FIELDS.length; i += 1) {
    const hash = asBytes(fields.value[i], `IndexDatum.${INDEX_FIELDS[i]}`);
    if (!hash.ok) return hash;
    if (hash.value.length !== 56) {
      return fail(`IndexDatum.${INDEX_FIELDS[i]}: ${hash.value.length / 2} bytes, expected 28`);
    }
    hashes.push(hash.value);
  }

  const id = asBytes(fields.value[0], "IndexDatum.id");
  if (!id.ok) return id;
  if (id.value.length === 0) return fail("IndexDatum.id: empty");

  return ok({
    id: hexToText(id.value),
    treasury: hashes[0],
    proposalPolicy: hashes[1],
    vote: hashes[2],
    settings: hashes[3],
    config: hashes[4],
  });
}

// ------------------------------------------------------------------- wallet

/** One delegated withdraw-0 script: its hash and the `Data` it stores. */
export type DelegatedScript = { scriptHash: string; data: DatumJson };

/** `WalletDatum = Constr 0 [spenders, depositors]`, each a `Pairs<ScriptHash, Data>`. */
export type WalletDatum = { spenders: DelegatedScript[]; depositors: DelegatedScript[] };

function delegatedScripts(node: DatumJson, what: string): Decoded<DelegatedScript[]> {
  const entries = asMap(node, what);
  if (!entries.ok) return entries;
  const out: DelegatedScript[] = [];
  for (const entry of entries.value) {
    const hash = asBytes(entry.k, `${what}.key`);
    if (!hash.ok) return hash;
    out.push({ scriptHash: hash.value, data: entry.v });
  }
  return ok(out);
}

export function decodeWalletDatum(cbor: string): Decoded<WalletDatum> {
  const node = parseDatum(cbor);
  if (!node.ok) return node;
  const fields = asConstr(node.value, 0, 2, "WalletDatum");
  if (!fields.ok) return fields;

  const spenders = delegatedScripts(fields.value[0], "WalletDatum.spenders");
  if (!spenders.ok) return spenders;
  const depositors = delegatedScripts(fields.value[1], "WalletDatum.depositors");
  if (!depositors.ok) return depositors;
  return ok({ spenders: spenders.value, depositors: depositors.value });
}

/** `AssetPeriodState = Constr 0 [period, acc_spend]` — a cap bound's mutable state. */
export type AssetPeriodState = { period: number; accSpend: number };

export function assetPeriodStateFrom(node: DatumJson, what = "AssetPeriodState"): Decoded<AssetPeriodState> {
  const fields = asConstr(node, 0, 2, what);
  if (!fields.ok) return fields;
  const period = asInt(fields.value[0], `${what}.period`);
  if (!period.ok) return period;
  const accSpend = asInt(fields.value[1], `${what}.acc_spend`);
  if (!accSpend.ok) return accSpend;
  return ok({ period: period.value, accSpend: accSpend.value });
}

export function decodeAssetPeriodState(cbor: string): Decoded<AssetPeriodState> {
  const node = parseDatum(cbor);
  if (!node.ok) return node;
  return assetPeriodStateFrom(node.value);
}

// ----------------------------------------------------------------- settings

/** The library's `SettingsDatum = Constr 0 [current, next, next_apply]`. */
export type SettingsDatum = {
  current: DatumJson;
  next: DatumJson | null;
  nextApply: number | null;
};

function settingsDatumFrom(node: DatumJson): Decoded<SettingsDatum> {
  const fields = asConstr(node, 0, 3, "SettingsDatum");
  if (!fields.ok) return fields;

  const next = asOption(fields.value[1], "SettingsDatum.next");
  if (!next.ok) return next;

  const nextApplyNode = asOption(fields.value[2], "SettingsDatum.next_apply");
  if (!nextApplyNode.ok) return nextApplyNode;
  let nextApply: number | null = null;
  if (nextApplyNode.value !== null) {
    const asNumber = asInt(nextApplyNode.value, "SettingsDatum.next_apply");
    if (!asNumber.ok) return asNumber;
    nextApply = asNumber.value;
  }

  return ok({ current: fields.value[0], next: next.value, nextApply });
}

export function decodeSettingsDatum(cbor: string): Decoded<SettingsDatum> {
  const node = parseDatum(cbor);
  if (!node.ok) return node;
  return settingsDatumFrom(node.value);
}

/** The wallet-config instance's `current`: `WalletConfig = Constr 0 [members, threshold]`. */
export type WalletConfig = { members: string[]; threshold: number };

export function walletConfigFrom(node: DatumJson): Decoded<WalletConfig> {
  const fields = asConstr(node, 0, 2, "WalletConfig");
  if (!fields.ok) return fields;

  const members = asList(fields.value[0], "WalletConfig.members");
  if (!members.ok) return members;
  const hashes: string[] = [];
  for (const member of members.value) {
    const hash = asBytes(member, "WalletConfig.members[]");
    if (!hash.ok) return hash;
    hashes.push(hash.value);
  }

  const threshold = asInt(fields.value[1], "WalletConfig.threshold");
  if (!threshold.ok) return threshold;
  return ok({ members: hashes, threshold: threshold.value });
}

export function decodeWalletConfig(cbor: string): Decoded<WalletConfig> {
  const node = parseDatum(cbor);
  if (!node.ok) return node;
  return walletConfigFrom(node.value);
}

/** Our `TreasurySettings = Constr 0 [apply_delay, FeeTerms]`. */
export type TreasurySettings = {
  applyDelay: number;
  fee: { beneficiary: Credential; rateBps: number };
};

export function treasurySettingsFrom(node: DatumJson): Decoded<TreasurySettings> {
  const fields = asConstr(node, 0, 2, "TreasurySettings");
  if (!fields.ok) return fields;

  const applyDelay = asInt(fields.value[0], "TreasurySettings.apply_delay");
  if (!applyDelay.ok) return applyDelay;

  const fee = asConstr(fields.value[1], 0, 2, "FeeTerms");
  if (!fee.ok) return fee;
  const beneficiary = credentialFrom(fee.value[0], "FeeTerms.beneficiary");
  if (!beneficiary.ok) return beneficiary;
  const rateBps = asInt(fee.value[1], "FeeTerms.rate_bps");
  if (!rateBps.ok) return rateBps;

  return ok({
    applyDelay: applyDelay.value,
    fee: { beneficiary: beneficiary.value, rateBps: rateBps.value },
  });
}

export function decodeTreasurySettings(cbor: string): Decoded<TreasurySettings> {
  const node = parseDatum(cbor);
  if (!node.ok) return node;
  return treasurySettingsFrom(node.value);
}

// ----------------------------------------------------------- dao (library)

export type ProposalThresholds = {
  create: number;
  cosign: number;
  accept: number;
  vote: number;
  execute: number;
};

export type ProposalTimingConfig = { draftLength: number; votingLength: number; tallyLength: number };

export type ProposalStatus =
  | { kind: "Draft"; cosigningStake: number }
  | { kind: "Voting" }
  | { kind: "Tally"; votes: number[] };

/** The library's `ProposalDatum = Constr 0 [thresholds, timing_config, start_time, status, results]`. */
export type ProposalDatum = {
  thresholds: ProposalThresholds;
  timingConfig: ProposalTimingConfig;
  startTime: number;
  status: ProposalStatus;
  /** One execution-effect hash per vote option. */
  results: string[];
};

export function decodeProposalDatum(cbor: string): Decoded<ProposalDatum> {
  const node = parseDatum(cbor);
  if (!node.ok) return node;
  const fields = asConstr(node.value, 0, 5, "ProposalDatum");
  if (!fields.ok) return fields;

  const thresholds = asConstr(fields.value[0], 0, 5, "ProposalThresholds");
  if (!thresholds.ok) return thresholds;
  const thresholdKeys = ["create", "cosign", "accept", "vote", "execute"] as const;
  const parsedThresholds = {} as ProposalThresholds;
  for (let i = 0; i < thresholdKeys.length; i += 1) {
    const value = asInt(thresholds.value[i], `ProposalThresholds.${thresholdKeys[i]}`);
    if (!value.ok) return value;
    parsedThresholds[thresholdKeys[i]] = value.value;
  }

  const timing = asConstr(fields.value[1], 0, 3, "ProposalTimingConfig");
  if (!timing.ok) return timing;
  const timingKeys = ["draftLength", "votingLength", "tallyLength"] as const;
  const parsedTiming = {} as ProposalTimingConfig;
  for (let i = 0; i < timingKeys.length; i += 1) {
    const value = asInt(timing.value[i], `ProposalTimingConfig.${timingKeys[i]}`);
    if (!value.ok) return value;
    parsedTiming[timingKeys[i]] = value.value;
  }

  const startTime = asInt(fields.value[2], "ProposalDatum.start_time");
  if (!startTime.ok) return startTime;

  const status = proposalStatusFrom(fields.value[3]);
  if (!status.ok) return status;

  const results = asList(fields.value[4], "ProposalDatum.results");
  if (!results.ok) return results;
  const resultHashes: string[] = [];
  for (const result of results.value) {
    const hash = asBytes(result, "ProposalDatum.results[]");
    if (!hash.ok) return hash;
    resultHashes.push(hash.value);
  }

  return ok({
    thresholds: parsedThresholds,
    timingConfig: parsedTiming,
    startTime: startTime.value,
    status: status.value,
    results: resultHashes,
  });
}

function proposalStatusFrom(node: DatumJson): Decoded<ProposalStatus> {
  if (!isConstr(node)) return fail("ProposalStatus: not a constructor");
  if (constrIndex(node) === 0) {
    const fields = asConstr(node, 0, 1, "ProposalStatus.Draft");
    if (!fields.ok) return fields;
    const stake = asInt(fields.value[0], "ProposalStatus.Draft.cosigning_stake");
    if (!stake.ok) return stake;
    return ok({ kind: "Draft", cosigningStake: stake.value });
  }
  if (constrIndex(node) === 1) {
    const fields = asConstr(node, 1, 0, "ProposalStatus.Voting");
    if (!fields.ok) return fields;
    return ok({ kind: "Voting" });
  }
  if (constrIndex(node) === 2) {
    const fields = asConstr(node, 2, 1, "ProposalStatus.Tally");
    if (!fields.ok) return fields;
    const votes = asList(fields.value[0], "ProposalStatus.Tally.votes");
    if (!votes.ok) return votes;
    const parsed: number[] = [];
    for (const vote of votes.value) {
      const value = asInt(vote, "ProposalStatus.Tally.votes[]");
      if (!value.ok) return value;
      parsed.push(value.value);
    }
    return ok({ kind: "Tally", votes: parsed });
  }
  return fail(`ProposalStatus: constructor ${constrIndex(node)}, expected 0..2`);
}

/** The library's `VoteDatum = Constr 0 [stake_owner, proposal, voted_option, stake]`. */
export type VoteDatum = {
  stakeOwner: Credential;
  proposal: string;
  votedOption: number;
  stake: number;
};

export function decodeVoteDatum(cbor: string): Decoded<VoteDatum> {
  const node = parseDatum(cbor);
  if (!node.ok) return node;
  const fields = asConstr(node.value, 0, 4, "VoteDatum");
  if (!fields.ok) return fields;

  const owner = credentialFrom(fields.value[0], "VoteDatum.stake_owner");
  if (!owner.ok) return owner;
  const proposal = asBytes(fields.value[1], "VoteDatum.proposal");
  if (!proposal.ok) return proposal;
  const votedOption = asInt(fields.value[2], "VoteDatum.voted_option");
  if (!votedOption.ok) return votedOption;
  const stake = asInt(fields.value[3], "VoteDatum.stake");
  if (!stake.ok) return stake;

  return ok({
    stakeOwner: owner.value,
    proposal: proposal.value,
    votedOption: votedOption.value,
    stake: stake.value,
  });
}
