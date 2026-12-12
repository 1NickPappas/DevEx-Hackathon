/**
 * The decoders, against datums a real deployment wrote.
 *
 * Every accept fixture is a datum captured from a chain - all of them from the
 * devnet's own Project X deployment, `curl`ed off the UTxOs the reader reads
 * (`inline_datum` is the raw hex) - so the field order and the encoding are the
 * contracts', not this file's. Each decoder is also handed a real datum of the
 * wrong shape and must refuse it with a reason instead of throwing.
 *
 * The one exception is the five-field directory entry: it is the shape the
 * previous deployment wrote, rebuilt with MeshJS's own encoder, because no such
 * entry survives on the devnet. It is here to pin the reader's "skip, do not
 * crash" rule on the stale entry a directory can still hold.
 */
import { describe, expect, it } from "vitest";

import {
  assetPeriodStateFrom,
  decodeAssetPeriodState,
  decodeIndexDatum,
  decodeProposalDatum,
  decodeSettingsDatum,
  decodeTreasurySettings,
  decodeVoteDatum,
  decodeWalletConfig,
  decodeWalletDatum,
  treasurySettingsFrom,
  type Decoded,
} from "@/lib/decoders";

// ------------------------------------------------------------------ fixtures

/** Project X's directory entry: `IndexDatum { id, treasury, proposal, vote, settings, config }`. */
const INDEX_DATUM =
  "d8799f5f584031333966653437303362626539623134343734396137383736303865393333663831613531353038623031333938333163376466383461643366626439346365422331ff581c72279018d54791d3789914324b00a5368fe76993223200400eb43c66581ce7f6d0e02f88002089ed2816b264696cd1b48092b615df4fdb804325581c22e674fcb6e5f756a28e527203fbe4b3233caa6ffca0a668c347ae74581ceb451b6ac7b5a6d7d1a5d7d3961ecba01f6f3e1e3cb1df9a1d681876581c07abe63a7aa0859ac7ece2d8d2240b5b7e20e89fc2c636c4c9e9045cff";

/** The same entry as the previous deployment wrote it: five fields, no `config`. */
const STALE_INDEX_DATUM =
  "d8799f5f5840336133373365663563386232663564636235386236613265316638636664346133633965306237643261366634633865316235643961336637633265366234614431642330ff581c1d221150000000000000000000000000000000000000000000000000581c2b3c4d5e000000000000000000000000000000000000000000000000581c3c4d5e6f000000000000000000000000000000000000000000000000581c4d5e6f70000000000000000000000000000000000000000000000000ff";

/** The treasury's own UTxO: `WalletDatum { spenders, depositors }`, six bounds. */
const WALLET_DATUM =
  "d8799fa6581c848444e341c1788f5b05142380c3467e579ba01df3a24e79186609d500581c84c23f0a409acbbf7969e5af568b1b7097d3afe978f85c0e39ed1c60d8799f0000ff581cf8ea7bd97cdefe4dc259805a66eea20c45d502ea54d714d93dca0c4400581c86f2c952d8b9d24ab14caef14d758098f6ce54c8e5af6242ebd7c65fd8799f0000ff581cf4427da79bceb14349f216f87654a7338d3e9234bbabe7dde5eea32500581c8ce19041bb21d234f159b45108c2905be725a5a17a9e9d534d2595e300a0ff";

/** The ADA epoch cap's own `Data`: `AssetPeriodState { period, acc_spend }`. */
const ASSET_PERIOD_STATE_DATUM = "d8799f0000ff";

/** The wallet-config instance's `current`: `WalletConfig { members, threshold }`, 3 of 5. */
const WALLET_CONFIG_DATUM =
  "d8799f9f581cbcad259100d235c5eb1018c2703b8c4c88241cd758139d1de10c7cb7581c0e93d0b9d691c54ef9d4a7c3d954f5bd21444fba6b85da66fc60d93c581c3b57dd549a227c76e163f57fc9172593db431d9c64036af25e117bf8581c1a55577d864856b3921063dbb264dc21b5c9d33cfee9eaeb35152fc2581cdce10429d965f18fff7c047c512195cdd12e392d2b8840ed406f3b43ff03ff";

/**
 * The fee-terms instance with a change already queued behind the timelock:
 * `SettingsDatum { current, next, next_apply }` (3600000 ms, 200 bps -> 150 bps).
 */
const SETTINGS_DATUM =
  "d8799fd8799f1a0036ee80d8799fd8799f581cdce10429d965f18fff7c047c512195cdd12e392d2b8840ed406f3b43ff18c8ffffd8799fd8799f1a0036ee80d8799fd8799f581cdce10429d965f18fff7c047c512195cdd12e392d2b8840ed406f3b43ff1896ffffffd8799f1b000001a2669e8310ffff";

/** The `current` field above: `TreasurySettings { apply_delay, fee }` on its own. */
const TREASURY_SETTINGS_DATUM =
  "d8799f1a0036ee80d8799fd8799f581cdce10429d965f18fff7c047c512195cdd12e392d2b8840ed406f3b43ff18c8ffff";

/** A proposal left in `Voting`, with its create/accept thresholds and one result. */
const PROPOSAL_DATUM =
  "d8799fd8799f1a000186a019c3501a000186a01927101a00030d40ffd8799f193a98193a98193a98ff1b000001a266675610d87a809f581c299bdcae2b76499a2f46dbbdbfd85a482857150aa14b833f421492f6ffff";

/** The vote cast on it: `VoteDatum { stake_owner, proposal, voted_option, stake }`. */
const VOTE_DATUM =
  "d8799fd8799f581c0e93d0b9d691c54ef9d4a7c3d954f5bd21444fba6b85da66fc60d93cff58203fcc5300cc7b158d66aa1e5cfbf056e9f7652b79b5425702aea0e4089c6917fa001a00030d40ff";

// ------------------------------------------------------------------- helpers

function valueOf<T>(decoded: Decoded<T>): T {
  if (!decoded.ok) throw new Error(`expected a decode, got: ${decoded.reason}`);
  return decoded.value;
}

function reasonOf<T>(decoded: Decoded<T>): string {
  if (decoded.ok) throw new Error("expected a refusal, got a decode");
  return decoded.reason;
}

// ------------------------------------------------------------- the directory

describe("decodeIndexDatum", () => {
  it("accepts Project X's entry", () => {
    const entry = valueOf(decodeIndexDatum(INDEX_DATUM));

    expect(entry.id).toBe("139fe4703bbe9b144749a787608e933f81a51508b0139831c7df84ad3fbd94ce#1");
    expect(entry.treasury).toBe("72279018d54791d3789914324b00a5368fe76993223200400eb43c66");
    expect(entry.proposalPolicy).toBe("e7f6d0e02f88002089ed2816b264696cd1b48092b615df4fdb804325");
    expect(entry.vote).toBe("22e674fcb6e5f756a28e527203fbe4b3233caa6ffca0a668c347ae74");
    expect(entry.settings).toBe("eb451b6ac7b5a6d7d1a5d7d3961ecba01f6f3e1e3cb1df9a1d681876");
    expect(entry.config).toBe("07abe63a7aa0859ac7ece2d8d2240b5b7e20e89fc2c636c4c9e9045c");
  });

  it("refuses the previous deployment's five-field entry, by reason and not by throwing", () => {
    const decoded = decodeIndexDatum(STALE_INDEX_DATUM);
    expect(decoded.ok).toBe(false);
    expect(reasonOf(decoded)).toContain("expected 6");
  });
});

// --------------------------------------------------------------- the wallet

describe("decodeWalletDatum", () => {
  it("accepts the treasury's six bounds and its empty depositors", () => {
    const wallet = valueOf(decodeWalletDatum(WALLET_DATUM));

    expect(wallet.spenders).toHaveLength(6);
    expect(wallet.depositors).toHaveLength(0);
    expect(wallet.spenders.map((s) => s.scriptHash)).toContain(
      "84c23f0a409acbbf7969e5af568b1b7097d3afe978f85c0e39ed1c60",
    );
  });

  it("holds a bound's accumulator in the spenders map", () => {
    const wallet = valueOf(decodeWalletDatum(WALLET_DATUM));
    const ada = wallet.spenders.find(
      (s) => s.scriptHash === "84c23f0a409acbbf7969e5af568b1b7097d3afe978f85c0e39ed1c60",
    );

    const state = assetPeriodStateFrom(ada!.data);
    expect(valueOf(state)).toEqual({ period: 0, accSpend: 0 });
  });

  it("refuses the directory entry (six fields, not the two maps)", () => {
    const decoded = decodeWalletDatum(INDEX_DATUM);
    expect(decoded.ok).toBe(false);
    expect(reasonOf(decoded)).toContain("expected 2");
  });
});

// ------------------------------------------------------- the operators' config

describe("decodeWalletConfig", () => {
  it("accepts the 3-of-5 operator set", () => {
    const config = valueOf(decodeWalletConfig(WALLET_CONFIG_DATUM));

    expect(config.threshold).toBe(3);
    expect(config.members).toHaveLength(5);
    expect(config.members[0]).toBe("bcad259100d235c5eb1018c2703b8c4c88241cd758139d1de10c7cb7");
  });

  it("refuses a proposal (five fields, not two)", () => {
    const decoded = decodeWalletConfig(PROPOSAL_DATUM);
    expect(decoded.ok).toBe(false);
    expect(reasonOf(decoded)).toContain("expected 2");
  });
});

// ---------------------------------------------------------- the fee terms

describe("decodeSettingsDatum", () => {
  it("accepts the instance and reads the queued change", () => {
    const settings = valueOf(decodeSettingsDatum(SETTINGS_DATUM));

    expect(settings.nextApply).toBe(1797017994000);
    const next = valueOf(treasurySettingsFrom(settings.next!));
    expect(next.fee.rateBps).toBe(150);
  });

  it("refuses a vote (four fields, not three)", () => {
    const decoded = decodeSettingsDatum(VOTE_DATUM);
    expect(decoded.ok).toBe(false);
    expect(reasonOf(decoded)).toContain("expected 3");
  });
});

describe("decodeTreasurySettings", () => {
  it("accepts the current value: a 1 h delay and a 200 bps fee", () => {
    const terms = valueOf(decodeTreasurySettings(TREASURY_SETTINGS_DATUM));

    expect(terms.applyDelay).toBe(3_600_000);
    expect(terms.fee.rateBps).toBe(200);
    expect(terms.fee.beneficiary).toEqual({
      kind: "key",
      hash: "dce10429d965f18fff7c047c512195cdd12e392d2b8840ed406f3b43",
    });
  });

  it("refuses a proposal (five fields, not two)", () => {
    const decoded = decodeTreasurySettings(PROPOSAL_DATUM);
    expect(decoded.ok).toBe(false);
    expect(reasonOf(decoded)).toContain("expected 2");
  });
});

// ------------------------------------------------------------- the poll round

describe("decodeProposalDatum", () => {
  it("accepts the proposal left in voting", () => {
    const proposal = valueOf(decodeProposalDatum(PROPOSAL_DATUM));

    expect(proposal.thresholds.execute).toBe(200_000);
    expect(proposal.timingConfig.draftLength).toBe(15_000);
    expect(proposal.startTime).toBe(1797014378000);
    expect(proposal.status).toEqual({ kind: "Voting" });
    expect(proposal.results).toEqual([
      "299bdcae2b76499a2f46dbbdbfd85a482857150aa14b833f421492f6",
    ]);
  });

  it("refuses the directory entry (six fields, not five)", () => {
    const decoded = decodeProposalDatum(INDEX_DATUM);
    expect(decoded.ok).toBe(false);
    expect(reasonOf(decoded)).toContain("expected 5");
  });
});

describe("decodeVoteDatum", () => {
  it("accepts the vote cast on the proposal", () => {
    const vote = valueOf(decodeVoteDatum(VOTE_DATUM));

    expect(vote.stakeOwner).toEqual({
      kind: "key",
      hash: "0e93d0b9d691c54ef9d4a7c3d954f5bd21444fba6b85da66fc60d93c",
    });
    expect(vote.proposal).toBe("3fcc5300cc7b158d66aa1e5cfbf056e9f7652b79b5425702aea0e4089c6917fa");
    expect(vote.votedOption).toBe(0);
    expect(vote.stake).toBe(200_000);
  });

  it("refuses a proposal (five fields, not four)", () => {
    const decoded = decodeVoteDatum(PROPOSAL_DATUM);
    expect(decoded.ok).toBe(false);
    expect(reasonOf(decoded)).toContain("expected 4");
  });
});

// ------------------------------------------------------- a bound's own state

describe("decodeAssetPeriodState", () => {
  it("accepts a cap bound's accumulator", () => {
    expect(valueOf(decodeAssetPeriodState(ASSET_PERIOD_STATE_DATUM))).toEqual({
      period: 0,
      accSpend: 0,
    });
  });

  it("refuses the directory entry (six fields, not two)", () => {
    const decoded = decodeAssetPeriodState(INDEX_DATUM);
    expect(decoded.ok).toBe(false);
    expect(reasonOf(decoded)).toContain("expected 2");
  });
});
