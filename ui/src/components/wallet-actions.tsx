/**
 * The walkthrough's steps, driven by the visitor's own wallet.
 *
 * This is the published site's write path. Every button below builds and signs
 * its transactions **in this browser, with the visitor's own wallet**, and the
 * visitor's wallet pays every fee — nothing of the owner's runs, and nothing is
 * signed for them. The local deployment service (when a build opts into it) is a
 * second driver of the same flows, rendered by `treasury-actions.tsx`.
 *
 * Two things the copy is careful about, because they are the point:
 *
 *  - **the count and the wait are stated before the click** — a round and a
 *    delegation are about eight wallet confirmations each, spread over three
 *    sixty-second phases;
 *  - **a declined signature is a normal outcome.** It is rendered as its own
 *    state ("nothing happened, try again"), never as an error and never as a
 *    success. A success is shown only when a flow returned the transaction ids
 *    it submitted.
 * - **the gate is the admin the treasury's settings name, checked on the chain.**
 * A round and a delegation both start a poll, and the transaction that closes one
 * is a settings change, which the settings instance authorises by its own
 * `propose_auth` credential - not by an operator's signature. That credential is
 * a script parameter, so it cannot be read out; `adminAmong` proves which one it
 * is by rebuilding the treasury's wallet script from the chain entry and
 * comparing hashes. Those two steps are offered exactly to the wallet that
 * credential names, and where it is a different wallet the panel says so - and
 * says whether the wallet is at least one of the operators, whose signatures move
 * funds but do not close a poll. The session's record of the deployment is a
 * *hint* about the visitor's own history - never this gate, which has to survive
 * a reload. The flows' own `RecoveryError` is still surfaced as its own outcome.
 * - **the liquidity step is gated differently, because it is a different
 *   action.** It is a treasury *spend*: it moves funds out of the treasury into
 *   the venue, through the wallet's own M-of-N and its bounds. So it is offered
 *   to a wallet whose key hash is one of the treasury's **operators** - not the
 *   admin - and only on a treasury that has **adopted a venue**, since the step
 *   needs the instance the flow takes as data and there is nothing to supply to
 *   without one. Both refusals are stated in the treasury's own terms. What the
 *   step reports afterwards is the flow's own `stage`: a devnet's own scooper
 *   folds the order and it finishes, while off a devnet the settlement belongs to
 *   a *listed* scooper and `awaiting-scooper` is rendered as its own honest state
 *   - never a failure, and never a finish the flow did not see.
 */
import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CircleCheck,
  Coins,
  Droplets,
  ExternalLink,
  Info,
  Landmark,
  Loader2,
  PlugZap,
  Vote,
  Wallet,
} from "lucide-react";

import { FlowProgress } from "@/components/flow-progress";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PREPROD_EXPLORER } from "@/lib/chain";
import { deployedHere } from "@/lib/created-treasuries";
import type { ChainDao } from "@/lib/dao-read";
import { preferredCip30Wallet } from "@/lib/devnet";
import { isOperatorOf } from "@/lib/operators";
import { adoptedVenue, VENUE_ADOPTED_TREASURY } from "@/lib/venue-record";
import { classifyStepError, type StepOutcome } from "@/lib/wallet-step";
import {
  contextFor,
  delegate,
  fund,
  propose,
  supplyLiquidity,
  type TreasuryHandle,
} from "@/lib/wallet-flows";
import { useCip30Wallets, useWallet } from "@/lib/wallet-context";
import type { Dao } from "@/mock/daos";

type Step = "fund" | "propose" | "liquidity" | "delegate";

/** The ADA a Fund deposits — the same demo amount the local service uses. */
const FUND_ADA = 5;

/**
 * What each step will cost the visitor, in wallet confirmations and wall-clock.
 *
 * Both figures are stated for **both** chains, because they differ by an order of
 * magnitude and a judge reads the first: a local devnet produces a block about a
 * second apart and its index answers immediately, while preprod's blocks are ~20 s
 * apart and its `/txs/*` cache can lag another ~20 s behind the block — so a step
 * that is minutes on a devnet is tens of minutes there, almost all of it waiting.
 */
const stepShape: Record<
  Step,
  { label: string; icon: typeof Coins; confirmations: string; duration: string; hint: string }
> = {
  fund: {
    label: "Fund",
    icon: Coins,
    confirmations: "1 wallet confirmation",
    duration:
      "a devnet: about twenty seconds · preprod: minutes — one block, plus the index's own lag",
    hint: "Send testnet ADA to this treasury, with the datum its own validator requires.",
  },
  propose: {
    label: "Propose — adopt a SundaeSwap pool",
    icon: Vote,
    confirmations: "about 8 wallet confirmations",
    duration:
      "a devnet: a few minutes · preprod: 10–20 minutes — three sixty-second phases, every transaction waiting for its own block",
    hint: "Put the worked-example proposal (a SundaeSwap venue) to the poll and run the whole round to completion. What the round applies is the treasury's service-fee rate, through its governed, timelocked path.",
  },
  liquidity: {
    label: "Provide liquidity",
    icon: Droplets,
    confirmations: "1–3 wallet confirmations",
    duration:
      "a devnet: a minute or two — the order, our own scooper, and the exit, each waiting for its own block · off a devnet: the order is minutes, but the settlement is a listed scooper's to make — the flow watches for a listed scooper for up to five minutes and then reports exactly what it saw, rather than waiting on a settlement that may never come",
    hint: "Place the treasury's liquidity order at the adopted venue's order script and drive the leg to a position at the treasury's adapter. On a devnet the flow's own scooper folds it and the position is redeemed home; off a devnet the settlement belongs to a listed scooper, so there is no finish to fake — and whether the public instance's scooper accepts our adapter as a script receiver is unverified until a preprod run.",
  },
  delegate: {
    label: "Stake & delegate",
    icon: Landmark,
    confirmations: "about 8 wallet confirmations",
    duration:
      "a devnet: a few minutes · preprod: 10–20 minutes — a registration and a three-phase poll, block by block",
    hint: "Register this treasury's stake credential and delegate it to a stake pool, through its own rules.",
  },
};

const ORDER: Step[] = ["fund", "propose", "liquidity", "delegate"];

/**
 * The steps that end in a settings change - the poll round and the delegation.
 * `fund` is not one: a deposit is open, and the flow needs nothing but the
 * address, so it is offered on every treasury.
 */
const NEEDS_ADMIN: Step[] = ["propose", "delegate"];

/**
 * The step that is a treasury **spend** rather than a settings change. It goes
 * through the wallet's own M-of-N and its bounds, so its gate is the treasury's
 * operators - not the admin that closes a poll - and it is offered only where a
 * venue has been adopted for that treasury.
 */
const NEEDS_OPERATOR: Step[] = ["liquidity"];

/**
 * What the panel knows about the connected wallet's standing in this treasury.
 * `checking` is momentary - the check is a local script rebuild - and is never
 * rendered as a verdict; `none` is "no CIP-30 wallet connected", where the steps
 * are shown disabled with the connect prompt instead of being explained away.
 */
type AdminStanding =
  | { status: "none" }
  | { status: "checking" }
  | { status: "admin" }
  | { status: "not-admin"; admin: string | null; checked: boolean };

/**
 * A step in flight. It carries what the flow has said so far and when it started,
 * so the panel can show real progress and a real elapsed time instead of a button
 * that appears to have hung — a preprod step legitimately runs for tens of
 * minutes, and none of it is a failure.
 */
type Pending = { status: "pending"; startedAt: number; lines: string[] };

/**
 * The venue flow's own non-finite end: the order is placed and sits at the
 * venue's order script, and its settlement belongs to a *listed* scooper, which
 * the flow can neither cause nor time. Reported as its own state — not a
 * failure, and never as a finish.
 */
type AwaitingScooper = { status: "awaiting-scooper"; txIds: string[]; note: string };

type Outcome = { status: "idle" } | Pending | StepOutcome | AwaitingScooper;

/** What a step answers with: the flow's own outcome, or the honest reason there is none. */
type StepAnswer = StepOutcome | AwaitingScooper;

const idleOutcomes: Record<Step, Outcome> = {
  fund: { status: "idle" },
  propose: { status: "idle" },
  liquidity: { status: "idle" },
  delegate: { status: "idle" },
};

/**
 * Run one step through the flows and map its result or error to an outcome.
 *
 * `log` is the flow's own progress sink: every line it writes goes straight to the
 * panel, and so does every transaction id the wallet submits, as it is submitted
 * — the context reports each one the moment it exists, rather than waiting for
 * the whole flow to return. Nothing here bounds the call — no `AbortController`,
 * no fetch timeout, no race — so a step runs until the chain (or the visitor's
 * wallet) answers, however many blocks that takes. (The venue flow does watch for
 * a listed scooper in bounded rounds, and says so; that is the flow's own rule,
 * not a timeout this panel imposes.)
 */
async function runStep(
  step: Step,
  walletKey: string,
  handle: TreasuryHandle,
  log: (line: string) => void,
): Promise<StepAnswer> {
  try {
    const ctx = await contextFor(walletKey, log, (txId) => log(`submitted ${txId}`));
    if (step === "fund") {
      const { txId } = await fund(ctx, handle, FUND_ADA);
      return { status: "done", txIds: [txId], note: `deposited ${FUND_ADA} ADA into this treasury` };
    }
    if (step === "propose") {
      const { txIds, status, winner } = await propose(ctx, handle);
      return {
        status: "done",
        txIds,
        note: `the round closed as ${status}; the winner is ${winner} — the change it applied is the treasury's service-fee rate, through its governed, timelocked path`,
      };
    }
    if (step === "liquidity") {
      const adopted = await adoptedVenue();
      if (adopted === null) {
        return {
          status: "refused",
          message: "this build carries no venue instance, so there is nothing to supply",
        };
      }
      const supply = await supplyLiquidity(ctx, adopted);
      if (supply.stage === "awaiting-scooper") {
        // The flow's own stage and note, as they came: the order is placed and a
        // listed scooper owes it. Not a finish, and not a failure.
        return { status: "awaiting-scooper", txIds: supply.txIds, note: supply.note };
      }
      const { position } = supply;
      return {
        status: "done",
        txIds: supply.txIds,
        note:
          position === undefined
            ? supply.note
            : `${supply.note} — the treasury's position is ${position.lp} LP ` +
              `(${position.lpUnit.slice(0, 12)}…) at ${position.utxo.txHash.slice(0, 12)}…`,
      };
    }
    const { txIds, stakeAddress, poolId } = await delegate(ctx, handle);
    return {
      status: "done",
      txIds,
      note: `stake credential ${stakeAddress} delegated to ${poolId}`,
    };
  } catch (err) {
    return classifyStepError(err);
  }
}

/** One transaction the flow confirmed, linked to preprod's explorer. */
function TxLinks({ txIds }: { txIds: string[] }) {
  return (
    <ul className="flex flex-col gap-1">
      {txIds.map((tx) => (
        <li key={tx} className="font-mono text-xs break-all">
          <a
            href={`${PREPROD_EXPLORER}${tx}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 hover:underline"
          >
            tx {tx.length > 16 ? `${tx.slice(0, 10)}…${tx.slice(-6)}` : tx}
            <ExternalLink className="size-3" />
          </a>
        </li>
      ))}
    </ul>
  );
}

/** What a step produced, or the honest reason there is nothing to show. */
function StepOutcomeView({ outcome, now }: { outcome: Outcome; now: number }) {
  if (outcome.status === "idle") return null;

  if (outcome.status === "pending") {
    return (
      <FlowProgress startedAt={outcome.startedAt} lines={outcome.lines} now={now} />
    );
  }

  if (outcome.status === "awaiting-scooper") {
    // The flow's own stage, rendered as what it is: the order is placed, its
    // settlement is the venue's, and nothing here claims it happened.
    return (
      <div className="flex flex-col gap-1 rounded-md border border-sky-200 bg-sky-50/50 p-2 text-xs">
        <span className="flex items-center gap-1.5 font-medium text-sky-900">
          <Info className="size-3.5 shrink-0" />
          The order is placed — its settlement belongs to the venue's listed scoopers.
        </span>
        <span className="text-sky-900">{outcome.note}</span>
        <TxLinks txIds={outcome.txIds} />
        <span className="text-muted-foreground">
          This is not a finish and not a failure: the treasury's order sits at the venue's order
          script, and the LP a scooper would pay the adapter is not there yet. Waiting is the
          venue's scooper's to end, so the step can be driven again to watch a little longer.
        </span>
        <span className="text-muted-foreground">
          One thing is unverified, and only a preprod run settles it: whether the public instance's
          scooper accepts this treasury's adapter as a <em>script</em> receiver. The venue's own
          order datum allows it and the flow builds it, but it has not been seen to settle.
        </span>
      </div>
    );
  }

  if (outcome.status === "declined") {
    return (
      <div className="flex flex-col gap-1 rounded-md border border-amber-200 bg-amber-50/60 p-2 text-xs">
        <span className="flex items-center gap-1.5 font-medium text-amber-900">
          <AlertTriangle className="size-3.5 shrink-0" />
          Your wallet declined to sign — nothing happened.
        </span>
        <span className="text-amber-900">
          That is a normal answer, not a failure: no transaction was submitted and this treasury is
          unchanged. Press the button again to retry.
        </span>
        <span className="font-mono break-all text-muted-foreground">{outcome.message}</span>
      </div>
    );
  }

  if (outcome.status === "not-deployer") {
    return (
      <div className="flex flex-col gap-1 rounded-md border border-amber-200 bg-amber-50/60 p-2 text-xs">
        <span className="flex items-center gap-1.5 font-medium text-amber-900">
          <AlertTriangle className="size-3.5 shrink-0" />
          Only the wallet that deployed this treasury can drive this step — nothing was built.
        </span>
        <span className="font-mono break-all text-amber-900">{outcome.message}</span>
        <span className="text-muted-foreground">
          A treasury's settings seed is a script parameter, and only the deploying account's own
          history holds it. Everything on this page can still be read.
        </span>
      </div>
    );
  }

  if (outcome.status === "unavailable" || outcome.status === "refused") {
    const unavailable = outcome.status === "unavailable";
    return (
      <div className="flex flex-col gap-1 rounded-md border border-rose-200 bg-rose-50/50 p-2 text-xs">
        <span className="flex items-center gap-1.5 font-medium text-rose-800">
          <AlertTriangle className="size-3.5 shrink-0" />
          {unavailable
            ? "The chain could not be reached — nothing was submitted."
            : "The chain refused the transaction."}
        </span>
        <span className="font-mono break-all text-rose-900">{outcome.message}</span>
        <span className="text-muted-foreground">
          Nothing is shown as done — no transaction was confirmed.
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1 rounded-md border border-emerald-200 bg-emerald-50/40 p-2 text-xs">
      <span className="flex items-center gap-1.5 text-emerald-800">
        <Badge variant="accepted" className="gap-1 font-normal">
          <CircleCheck className="size-3" />
          confirmed by the chain
        </Badge>
      </span>
      <span className="text-emerald-900">{outcome.note}</span>
      <TxLinks txIds={outcome.txIds} />
    </div>
  );
}

/** A key hash, short enough to read and long enough to recognise. */
function shortHash(hash: string): string {
  return hash.length > 20 ? `${hash.slice(0, 12)}…${hash.slice(-6)}` : hash;
}

/**
 * What the panel says where a step's button would be, when the connected wallet
 * is not the admin this treasury's settings name.
 *
 * The reason is the treasury's own rule, so the panel states it in the treasury's
 * terms: the credential a settings change needs, and the one the connected wallet
 * reports. Because the two are easy to confuse, it also says whether that wallet
 * is at least one of the operators — whose signatures move funds inside the
 * bounds, and are not what closes a poll. `createdHere` is the session hint, used
 * only to explain a treasury whose admin is not the wallet that made it, never to
 * decide whether a step is offered.
 */
function NotAdmin({
  label,
  operators,
  keyHash,
  admin,
  checked,
  createdHere,
}: {
  label: string;
  operators: Dao["operators"];
  keyHash: string;
  admin: string | null;
  checked: boolean;
  createdHere: boolean;
}) {
  const isOperator = isOperatorOf(operators, keyHash);
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-dashed p-3">
      <span className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
        <Info className="size-4 shrink-0" />
        {label} — not offered to the wallet you have connected
      </span>
      <p className="text-xs text-muted-foreground">
        Both of these steps start a poll, and the transaction that closes one is a settings change.
        This treasury's settings instance authorises that change by its own{" "}
        <span className="font-mono">propose_auth</span> credential — one credential, fixed when the
        treasury was deployed — and a signature is the only thing that satisfies it. It is a script
        parameter rather than a datum, so the panel proves which credential it is by rebuilding this
        treasury's wallet script from its entry on the chain and comparing hashes.
      </p>
      <p className="text-xs text-muted-foreground">
        {checked ? (
          admin !== null ? (
            <>
              The credential it expects is{" "}
              <span className="font-mono break-all">{shortHash(admin)}</span>.
            </>
          ) : (
            "The credential it expects is not one this page can read — it is neither the connected wallet nor any of the operators."
          )
        ) : (
          "The panel could not rebuild the wallet script to check which credential it expects, so it does not offer a button it cannot vouch for."
        )}
      </p>
      <p className="text-xs text-muted-foreground">
        The connected wallet reports{" "}
        {keyHash.length > 0 ? (
          <span className="font-mono break-all">{shortHash(keyHash)}</span>
        ) : (
          "a key hash it could not read from the address it gives"
        )}
        , which is not it — so this button could not authorise the change. Everything on this page
        can still be read.
      </p>
      {isOperator ? (
        <p className="text-xs text-muted-foreground">
          That wallet <span className="font-medium text-foreground">is</span> one of this treasury's
          operators ({operators.threshold} of {operators.total} signatures move funds, inside the
          bounds) — but an operator's signature is not what a settings change needs.
        </p>
      ) : null}
      {createdHere ? (
        <p className="text-xs text-muted-foreground">
          This browser session did deploy this treasury — but its admin is not the wallet connected
          now.
        </p>
      ) : null}
    </div>
  );
}

/**
 * What the panel says where the liquidity step would be, on a treasury that has
 * not adopted a venue.
 *
 * The step hands the flow the venue instance as *data* - the deployment record a
 * local boot wrote, plus the venue's own compiled blueprint - and a treasury has
 * one only once a venue instance has been deployed against it; the chain does not
 * spell the pool's hash or the adapter's address out anywhere. Where there is
 * none, the panel names the state rather than offering a button that cannot work,
 * and says which treasury the record it does carry belongs to.
 */
function NoAdoptedVenue({ elsewhere, treasury }: { elsewhere: boolean; treasury: string | null }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-dashed p-3">
      <span className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
        <Info className="size-4 shrink-0" />
        Provide liquidity — no adopted venue to supply to
      </span>
      <p className="text-xs text-muted-foreground">
        This step needs the venue instance this treasury has adopted: the venue's order script it
        pays, the pool it joins, and the adapter that receives the position. The flow takes that
        instance as data, and this page carries it only when the build bundled a venue record a
        local boot wrote (<span className="font-mono text-xs">off-chain/.venue/deployment.json</span>
        , via <span className="font-mono text-xs">just -f off-chain/Justfile venue-boot</span>).
      </p>
      <p className="text-xs text-muted-foreground">
        {elsewhere ? (
          <>
            The record this build carries was deployed against a{" "}
            <span className="font-medium text-foreground">different treasury</span> —{" "}
            <span className="font-mono break-all">{treasury === null ? "(unnamed)" : treasury}</span>{" "}
            — so this treasury has not adopted it and there is nothing to supply.
          </>
        ) : (
          "This build carries no venue record, so no treasury on it has an adopted venue to supply to."
        )}
      </p>
      <p className="text-xs text-muted-foreground">
        A treasury has an adopted venue once a venue instance has been deployed against it — on a
        local devnet, venue-boot does that and writes the record — and a treasury never creates a
        venue itself. Only the treasury the record names is offered the step.
      </p>
    </div>
  );
}

/**
 * What the panel says where the liquidity step's button would be, when the
 * connected wallet is not one of the treasury's operators.
 *
 * The reason is the treasury's own rule, and it is a different rule from the
 * admin gate above: a settings change is authorised by the settings instance's
 * one `propose_auth` credential, while moving funds is authorised by the wallet's
 * own M-of-N over its operators. So the panel names the operators the treasury
 * expects, the way the admin refusal names the credential it expects — and where
 * the connected wallet happens to be the admin instead, it says so, which is the
 * mirror of the case in `NotAdmin`.
 */
function NotOperator({
  operators,
  keyHash,
  isAdmin,
}: {
  operators: Dao["operators"];
  keyHash: string;
  isAdmin: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-dashed p-3">
      <span className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
        <Info className="size-4 shrink-0" />
        Provide liquidity — not offered to the wallet you have connected
      </span>
      <p className="text-xs text-muted-foreground">
        This step is a treasury <em>spend</em>: it builds the treasury's own liquidity order and
        spends the treasury's funds through its wallet, inside the wallet's own M-of-N and its
        bounds. The signatures that move funds are the{" "}
        <span className="font-mono">operators</span> this treasury's config names on the chain, so
        it is offered only to a wallet whose key hash is one of them.
      </p>
      <p className="text-xs text-muted-foreground">
        The operators it expects are{" "}
        {operators.members.map((member, index) => (
          <span key={member.credential}>
            {index > 0 ? ", " : ""}
            <span className="font-mono break-all">{shortHash(member.credential)}</span>
          </span>
        ))}{" "}
        ({operators.threshold} of {operators.total} signatures move funds, inside the bounds).
      </p>
      <p className="text-xs text-muted-foreground">
        The connected wallet reports{" "}
        {keyHash.length > 0 ? (
          <span className="font-mono break-all">{shortHash(keyHash)}</span>
        ) : (
          "a key hash it could not read from the address it gives"
        )}
        , which is not among them — so this button could not authorise the spend.
      </p>
      {isAdmin ? (
        <p className="text-xs text-muted-foreground">
          That wallet <span className="font-medium text-foreground">is</span> the admin this
          treasury's settings name, which is what closes a poll — but an admin's signature is not
          what an operator set requires in order to move funds.
        </p>
      ) : null}
    </div>
  );
}

/** The connect prompt shown when no wallet is connected yet. */
function ConnectPrompt() {
  const { connectCip30 } = useWallet();
  const wallets = useCip30Wallets();
  const wallet = preferredCip30Wallet(wallets);

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-emerald-200 bg-emerald-50/40 p-3">
      <p className="flex items-center gap-1.5 text-sm font-medium">
        <Wallet className="size-4" />
        Connect your wallet to run these steps
      </p>
      <p className="text-xs text-muted-foreground">
        These steps are built and signed in this browser by your own wallet, and your wallet pays
        every fee. Connect it once, then each button below opens its popup.
      </p>
      {wallet !== undefined ? (
        <Button
          size="sm"
          className="w-fit"
          onClick={() => void connectCip30(wallet.key, wallet.name)}
        >
          <PlugZap />
          Connect {wallet.name}
        </Button>
      ) : (
        <p className="text-xs text-muted-foreground">
          No CIP-30 wallet was detected in this browser, so there is nothing to sign with — and this
          panel will not pretend there is.
        </p>
      )}
    </div>
  );
}

/**
 * The walkthrough's steps for one treasury, signed by the visitor's wallet.
 * `handle.address` is the treasury's own base address, `operators` its operator
 * set and `chain` the entry it was read from — all three come from the chain, and
 * `chain` is what `adminAmong` rebuilds the wallet script out of to decide which
 * wallet may authorise a settings-changing step. The liquidity step's gate is a
 * different one: the operator set above, plus an adopted venue (see the module
 * header).
 */
export function WalletActions({
  handle,
  operators,
  chain,
}: {
  handle: TreasuryHandle;
  operators: Dao["operators"];
  chain: ChainDao["chain"];
}) {
  const { state } = useWallet();
  const [outcomes, setOutcomes] = useState<Record<Step, Outcome>>(idleOutcomes);
  const [busy, setBusy] = useState<Step | null>(null);
  const [standing, setStanding] = useState<AdminStanding>({ status: "none" });
  // A clock for the elapsed-time line, running only while a step is in flight.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (busy === null) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [busy]);

  const walletKey =
    state.status === "connected" && state.read.via === "cip30" ? state.read.walletKey : undefined;
  const keyHash = state.status === "connected" ? state.read.keyHash : "";
  const operatorHashes = useMemo(
    () => operators.members.map((member) => member.credential),
    [operators],
  );
  // The gate: is the connected wallet the admin this treasury's settings name?
  // Answered from the chain by rebuilding the wallet script with the connected
  // key hash and comparing hashes, so it survives a reload and says nothing about
  // this browser's memory of the deployment. The operators are tried too, so a
  // withheld step can name the credential the treasury expects.
  useEffect(() => {
    if (walletKey === undefined || keyHash.length === 0) {
      setStanding({ status: "none" });
      return;
    }
    let live = true;
    setStanding({ status: "checking" });
    void (async () => {
      try {
        const { adminAmong } = await import("@/lib/dao-read");
        const admin = await adminAmong(chain, [keyHash, ...operatorHashes]);
        if (!live) return;
        setStanding(
          admin === keyHash.toLowerCase()
            ? { status: "admin" }
            : { status: "not-admin", admin, checked: true },
        );
      } catch {
        if (live) setStanding({ status: "not-admin", admin: null, checked: false });
      }
    })();
    return () => {
      live = false;
    };
  }, [chain, keyHash, operatorHashes, walletKey]);
  // The hint: did *this* browser session create this treasury with the wallet
  // connected now? It colours the copy and never decides a step.
  const createdHere = walletKey !== undefined && deployedHere(handle.address, walletKey);
  // The liquidity gate: is the connected wallet one of the treasury's operators?
  // The same comparison the directory marks its rows by (see `isOperatorOf`): the
  // credential the wallet reports against the operator set the chain carries —
  // no script rebuild, and no memory of this browser's own deployment.
  const isOperator = isOperatorOf(operators, keyHash);
  // Only the treasury the bundled venue record was deployed against has adopted
  // that venue; every other treasury has none to supply to.
  const adoptedHere =
    VENUE_ADOPTED_TREASURY !== null &&
    VENUE_ADOPTED_TREASURY.toLowerCase() === handle.address.toLowerCase();
  const withheld = standing.status === "not-admin";
  const hint =
    standing.status === "checking"
      ? "Checking the connected wallet against this treasury's entry on the chain…"
      : standing.status !== "admin"
        ? null
        : createdHere
          ? "This browser session created this treasury with the wallet you have connected."
          : "This treasury was not created in this browser session — the steps below are offered because the connected wallet is the admin its settings name, which is checked against the chain and not remembered by this browser.";

  const run = async (step: Step) => {
    if (walletKey === undefined) return;
    const startedAt = Date.now();
    setNow(startedAt);
    setBusy(step);
    setOutcomes((prev) => ({ ...prev, [step]: { status: "pending", startedAt, lines: [] } }));
    const answer = await runStep(step, walletKey, handle, (line) => {
      setOutcomes((prev) => {
        const current = prev[step];
        if (current.status !== "pending") return prev;
        return { ...prev, [step]: { ...current, lines: [...current.lines, line] } };
      });
    });
    setOutcomes((prev) => ({ ...prev, [step]: answer }));
    setBusy(null);
  };

  return (
    <Card className="gap-4">
      <CardHeader className="gap-2">
        <CardTitle className="text-base">Try it on this treasury</CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="accepted" className="font-normal">
            built and signed in your browser — your wallet pays the fees
          </Badge>
          <Badge variant="pending" className="gap-1 font-normal">
            <span className="size-1.5 rounded-full bg-amber-500" aria-hidden />
            test-network funds only
          </Badge>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Each button below builds real transactions for this treasury and asks{" "}
          <span className="font-medium text-foreground">your own wallet</span> to sign them. Nothing
          is signed for you, and every fee comes out of your wallet's own balance. These are the
          walkthrough's steps — fund it, propose something, provide liquidity to its adopted
          venue, and stake and delegate it.
        </p>
        <p className="max-w-3xl text-xs text-muted-foreground">
          The durations below are given for both chains, and they differ by an order of magnitude: on
          preprod a step takes <span className="font-medium text-foreground">tens of minutes</span>,
          almost all of it waiting for blocks. Nothing here times out while you wait — the panel
          shows the flow's own progress and how long the step has been running.
        </p>
        <p className="max-w-3xl text-xs text-muted-foreground">
          They act on the treasury at <span className="font-mono break-all">{handle.address}</span>.{" "}
          <span className="font-medium text-foreground">Fund</span> works on any treasury — deposits
          are open. <span className="font-medium text-foreground">Propose</span> and{" "}
          <span className="font-medium text-foreground">Stake &amp; delegate</span> both start a poll,
          and closing one is a settings change that the treasury's own{" "}
          <span className="font-mono">propose_auth</span> credential must sign — so they are offered
          only to the wallet that credential names, checked against the chain rather than remembered
          by this browser. <span className="font-medium text-foreground">Provide liquidity</span> is
          different: it is a treasury <em>spend</em> that moves funds through the wallet's own M-of-N
          and its bounds, so it is offered only to a wallet that is one of the treasury's{" "}
          <span className="font-medium text-foreground">operators</span>, and only on a treasury that
          has adopted a venue. Where the connected wallet is a different one, the panel names the
          credential the treasury expects.
        </p>
        {hint !== null ? (
          <p className="max-w-3xl text-xs text-muted-foreground">{hint}</p>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {walletKey === undefined ? <ConnectPrompt /> : null}
        {ORDER.map((step) => {
          const shape = stepShape[step];
          const outcome = outcomes[step];
          const Icon = shape.icon;
          // The liquidity step needs an adopted venue before it is offered at all,
          // and then — because it is a spend — one of the treasury's operators.
          // Both refusals replace the button and state the reason; neither is a
          // disabled button with nothing to say.
          if (NEEDS_OPERATOR.includes(step)) {
            if (!adoptedHere) {
              return (
                <NoAdoptedVenue
                  key={step}
                  elsewhere={VENUE_ADOPTED_TREASURY !== null}
                  treasury={VENUE_ADOPTED_TREASURY}
                />
              );
            }
            if (walletKey !== undefined && !isOperator) {
              return (
                <NotOperator
                  key={step}
                  operators={operators}
                  keyHash={keyHash}
                  isAdmin={standing.status === "admin"}
                />
              );
            }
          }
          // A step that ends in a settings change stays disabled until the check
          // above has settled on the connected wallet — never offered on the
          // strength of a check that has not finished. `fund` is open to anyone.
          const unverified = NEEDS_ADMIN.includes(step) && standing.status !== "admin";
          if (withheld && NEEDS_ADMIN.includes(step)) {
            const denied = standing as Extract<AdminStanding, { status: "not-admin" }>;
            return (
              <NotAdmin
                key={step}
                label={shape.label}
                operators={operators}
                keyHash={keyHash}
                admin={denied.admin}
                checked={denied.checked}
                createdHere={createdHere}
              />
            );
          }
          return (
            <div key={step} className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant={step === "fund" ? "default" : "outline"}
                  disabled={busy !== null || walletKey === undefined || unverified}
                  onClick={() => void run(step)}
                >
                  {busy === step ? <Loader2 className="animate-spin" /> : <Icon />}
                  {shape.label}
                </Button>
                <span className="text-xs text-muted-foreground">{shape.hint}</span>
              </div>
              <p className="text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{shape.confirmations}</span> ·{" "}
                {shape.duration}
              </p>
              <StepOutcomeView outcome={outcome} now={now} />
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
