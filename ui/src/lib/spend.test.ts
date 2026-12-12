/**
 * The spend builder's own rules, against a real deployment's wallet datum.
 *
 * The fixtures are the devnet's Project X, read off the chain: the wallet datum
 * the reader decodes (`inline_datum` is the raw hex), its six bound hashes with
 * the deployment's own words for them, and two answers the node's evaluator
 * actually gave - one acceptance with every redeemer's budget, one refusal in
 * the envelope a devnet's port wraps around it. Nothing here touches the
 * network; the integration test next door does.
 */
import { describe, expect, it } from "vitest";

import { decodeWalletDatum, type DatumJson, type WalletDatum } from "@/lib/decoders";
import {
  chargedPeriod,
  lovelaceBound,
  nextDatum,
  subtractAssets,
  windowFor,
  wrapCborBytes,
  type BoundRef,
  type RefScript,
} from "@/lib/spend";
import { parseLedgerAnswer, scriptNames } from "@/lib/spend-context";

// ------------------------------------------------------------------ fixtures

/** Project X's wallet UTxO datum: `WalletDatum { spenders, depositors }`. */
const WALLET_DATUM =
  "d8799fa6581cca20b5a58d9dee6723f99e76b9e21a35d35735f854570e79477997bf00581cda192d3cc1d44859e362c80bf6e3280922bfdef7869a75c410b12af7d8799f1b000001a2668c4b001a02625a00ff581cd24daf93942690a0381e554786f4c6378866a53648ea1aeba2a99c4a00581ce32eed8c0daf49a256c2e3ecb27c4957099ed9342e9f9086f14ed0cdd8799f1b000001a2668c4b0000ff581c758b7f2c5d10e6f3b53f9ea8e2e1f78e10bf9b031e8ea40a54ea763a00581c76aa8472fa061c95aa287cc1dd6f8aeb603ea33343d628bbd2296fd300a0ff";

/** The bound hashes in that datum, each with the label the deployment wrote. */
const BOUND_LABELS: Record<string, string> = {
  ca20b5a58d9dee6723f99e76b9e21a35d35735f854570e79477997bf: "recipient allow-list",
  da192d3cc1d44859e362c80bf6e3280922bfdef7869a75c410b12af7: "ADA epoch cap",
  d24daf93942690a0381e554786f4c6378866a53648ea1aeba2a99c4a: "asset allow-list",
  e32eed8c0daf49a256c2e3ecb27c4957099ed9342e9f9086f14ed0cd: "per-asset epoch cap (bd3ae991b5aa...)",
  "758b7f2c5d10e6f3b53f9ea8e2e1f78e10bf9b031e8ea40a54ea763a": "service-fee rate cap",
  "76aa8472fa061c95aa287cc1dd6f8aeb603ea33343d628bbd2296fd3": "transaction-fee cap",
};

/** The period the wallet's accumulators belong to, and what they hold. */
const PERIOD = 1_797_016_800_000;
const SPENT = 40_000_000n;

/** The node's answer when every script ran, captured from `POST /utils/txs/evaluate`. */
const ACCEPTED_ANSWER = `{
  "type" : "jsonwsp/response",
  "version" : "1.0",
  "servicename" : "ogmios",
  "methodname" : "EvaluateTx",
  "result" : {
    "EvaluationResult" : {
      "spend:0" : { "memory" : 1379885, "steps" : 455565696 },
      "withdraw:0" : { "memory" : 259868, "steps" : 96030518 },
      "withdraw:1" : { "memory" : 240873, "steps" : 79249229 },
      "withdraw:2" : { "memory" : 453526, "steps" : 145908102 },
      "withdraw:3" : { "memory" : 665031, "steps" : 232162253 },
      "withdraw:4" : { "memory" : 419630, "steps" : 138056717 },
      "withdraw:5" : { "memory" : 388470, "steps" : 128727439 }
    }
  }
}`;

/** The node's answer when a bound refused, as the devnet's port wraps it. */
const REFUSED_ANSWER =
  '{"status_code":400,"error":"Bad Request","message":"{\\n  \\"type\\" : \\"jsonwsp/response\\",\\n  \\"version\\" : \\"1.0\\",\\n  \\"servicename\\" : \\"ogmios\\",\\n  \\"methodname\\" : \\"EvaluateTx\\",\\n  \\"result\\" : {\\n    \\"EvaluationFailure\\" : {\\n      \\"code\\" : 3010,\\n      \\"message\\" : \\"Some scripts of the transactions terminated with error(s).\\",\\n      \\"data\\" : [ {\\n        \\"validator\\" : {\\n          \\"index\\" : 2,\\n          \\"purpose\\" : \\"withdraw\\"\\n        },\\n        \\"error\\" : {\\n          \\"code\\" : 3012,\\n          \\"message\\" : \\"Some of the scripts failed to evaluate to a positive outcome.\\"\\n        }\\n      } ]\\n    }\\n  }\\n}"}';

// --------------------------------------------------------------------- setup

/** A reference-script UTxO for a bound. The pure rules never read its bytes. */
function referenceOf(hash: string): RefScript {
  return {
    hash,
    utxo: { input: { txHash: hash, outputIndex: 0 }, output: { address: "", amount: [] } },
  };
}

function wallet(): WalletDatum {
  const decoded = decodeWalletDatum(WALLET_DATUM);
  if (!decoded.ok) throw new Error(`the wallet fixture did not decode: ${decoded.reason}`);
  return decoded.value;
}

function bounds(datum: WalletDatum): BoundRef[] {
  return datum.spenders.map((spender) => ({
    hash: spender.scriptHash,
    ref: referenceOf(spender.scriptHash),
    label: BOUND_LABELS[spender.scriptHash],
    state: spender.data,
  }));
}

// ---------------------------------------------------------------------- tests

describe("wrapCborBytes", () => {
  it("writes the byte-string header the length needs", () => {
    expect(wrapCborBytes("aabb")).toBe("42aabb");
    expect(wrapCborBytes("aa".repeat(23))).toBe(`57${"aa".repeat(23)}`);
    expect(wrapCborBytes("aa".repeat(24))).toBe(`5818${"aa".repeat(24)}`);
    expect(wrapCborBytes("aa".repeat(300))).toBe(`59012c${"aa".repeat(300)}`);
  });
});

describe("the wallet's own state", () => {
  it("names the bound that accumulates lovelace, by its label", () => {
    const found = lovelaceBound(bounds(wallet()));
    expect(found?.hash).toBe("da192d3cc1d44859e362c80bf6e3280922bfdef7869a75c410b12af7");
  });

  it("falls back to the first accumulator for a wallet with no labels", () => {
    const unlabelled = bounds(wallet()).map((bound) => ({ ...bound, label: undefined }));
    const found = lovelaceBound(unlabelled);
    // The deployment writes the ADA cap first among the stateful bounds.
    expect(found?.hash).toBe("da192d3cc1d44859e362c80bf6e3280922bfdef7869a75c410b12af7");
  });

  it("reads the period the accumulators belong to", () => {
    expect(chargedPeriod(bounds(wallet()))).toBe(PERIOD);
  });

  it("charges the lovelace accumulator and leaves every other bound alone", () => {
    const datum = wallet();
    const next = nextDatum(datum, bounds(datum), { period: PERIOD, lovelace: SPENT });
    expect(next.ok).toBe(true);
    if (!next.ok) return;

    const charged = next.value.spenders.find(
      (s) => s.scriptHash === "da192d3cc1d44859e362c80bf6e3280922bfdef7869a75c410b12af7",
    );
    expect(charged?.data).toEqual({
      constructor: 0n,
      fields: [{ int: PERIOD }, { int: SPENT + SPENT }],
    });
    for (const spender of next.value.spenders) {
      if (spender.scriptHash === charged?.scriptHash) continue;
      const before = datum.spenders.find((s) => s.scriptHash === spender.scriptHash);
      expect(spender.data).toEqual(before?.data as DatumJson);
    }
    expect(next.value.depositors).toEqual(datum.depositors);
  });
});

describe("the validity window", () => {
  it("sits in the last slot of the period the accumulators belong to", () => {
    const window = windowFor(bounds(wallet()), 0);
    expect(window).toEqual({
      ok: true,
      validFrom: PERIOD - 1000,
      validUntil: PERIOD,
      period: PERIOD,
    });
  });

  it("refuses to name a period for a wallet that was never charged", () => {
    const uncharged = bounds(wallet()).map((bound) => ({
      ...bound,
      state: { constructor: 0, fields: [{ int: 0 }, { int: 0 }] } as DatumJson,
    }));
    const window = windowFor(uncharged, 0);
    expect(window.ok).toBe(false);
    if (!window.ok) expect(window.reason).toContain("epoch interval");
  });

  it("uses the moment itself for a wallet with no accumulator at all", () => {
    const stateless = bounds(wallet()).filter(
      (bound) => !("fields" in bound.state) || bound.state.fields.length !== 2,
    );
    expect(windowFor(stateless, 5_000)).toEqual({
      ok: true,
      validFrom: 4_000,
      validUntil: 5_000,
      period: 0,
    });
  });
});

describe("scriptNames", () => {
  it("names a withdrawal by the ledger's own order: the script hashes'", () => {
    const datum = wallet();
    const name = scriptNames(bounds(datum));
    expect(name("withdraw:0")).toBe("service-fee rate cap");
    expect(name("withdraw:2")).toBe("recipient allow-list");
    expect(name("withdraw:4")).toBe("ADA epoch cap");
    expect(name("spend:0")).toBe("the treasury's wallet script");
  });
});

describe("parseLedgerAnswer", () => {
  const datum = wallet();
  const name = scriptNames(bounds(datum));

  it("reads an acceptance's budgets and names each redeemer", () => {
    const verdict = parseLedgerAnswer(ACCEPTED_ANSWER, true, name);
    expect(verdict.kind).toBe("accepted");
    if (verdict.kind !== "accepted") return;
    expect(verdict.budgets.map((b) => b.pointer)).toEqual([
      "spend:0",
      "withdraw:0",
      "withdraw:1",
      "withdraw:2",
      "withdraw:3",
      "withdraw:4",
      "withdraw:5",
    ]);
    expect(verdict.budgets[0].script).toBe("the treasury's wallet script");
    expect(verdict.budgets[3].script).toBe("recipient allow-list");
    expect(verdict.budgets[3].memory).toBe(453_526);
  });

  it("reads a refusal out of the envelope a devnet's port wraps it in", () => {
    const verdict = parseLedgerAnswer(REFUSED_ANSWER, false, name);
    expect(verdict.kind).toBe("refused");
    if (verdict.kind !== "refused") return;
    expect(verdict.failures).toHaveLength(1);
    expect(verdict.failures[0].pointer).toBe("withdraw:2");
    expect(verdict.failures[0].script).toBe("recipient allow-list");
    expect(verdict.failures[0].message).toContain("failed to evaluate");
  });

  it("says so when the answer is not a node's JSON at all", () => {
    const verdict = parseLedgerAnswer("<html>404</html>", false, name);
    expect(verdict.kind).toBe("unreachable");
  });
});

describe("subtractAssets", () => {
  it("takes the payout off the wallet's own value", () => {
    expect(
      subtractAssets(
        [
          { unit: "lovelace", quantity: "115000000" },
          { unit: "abc", quantity: "100" },
        ],
        [{ unit: "lovelace", quantity: "40000000" }],
      ),
    ).toEqual([
      { unit: "lovelace", quantity: "75000000" },
      { unit: "abc", quantity: "100" },
    ]);
  });
});
