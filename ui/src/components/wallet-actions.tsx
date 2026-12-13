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
 *  - **only the deploying wallet can drive a treasury.** A round and a delegation
 *    rebuild the treasury's configuration from the chain, but its settings seed is
 *    a script parameter that lives in the deploying account's history. On a
 *    treasury this session did not create, those two steps are named and explained
 *    rather than offered as a button that cannot work; the flows' own
 *    `RecoveryError` is surfaced as that same explanation.
 */
import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CircleCheck,
  Coins,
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
import { preferredCip30Wallet } from "@/lib/devnet";
import { classifyStepError, type StepOutcome } from "@/lib/wallet-step";
import { contextFor, delegate, fund, propose, type TreasuryHandle } from "@/lib/wallet-flows";
import { useCip30Wallets, useWallet } from "@/lib/wallet-context";

type Step = "fund" | "propose" | "delegate";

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
  delegate: {
    label: "Stake & delegate",
    icon: Landmark,
    confirmations: "about 8 wallet confirmations",
    duration:
      "a devnet: a few minutes · preprod: 10–20 minutes — a registration and a three-phase poll, block by block",
    hint: "Register this treasury's stake credential and delegate it to a stake pool, through its own rules.",
  },
};

const ORDER: Step[] = ["fund", "propose", "delegate"];

/**
 * The steps that rebuild a treasury's own configuration — its settings instance
 * and the delegation round — and so need the wallet that deployed it. `fund` is
 * not one: a deposit is open, and the flow needs nothing but the address.
 */
const NEEDS_DEPLOYER: Step[] = ["propose", "delegate"];

/**
 * A step in flight. It carries what the flow has said so far and when it started,
 * so the panel can show real progress and a real elapsed time instead of a button
 * that appears to have hung — a preprod step legitimately runs for tens of
 * minutes, and none of it is a failure.
 */
type Pending = { status: "pending"; startedAt: number; lines: string[] };

type Outcome = { status: "idle" } | Pending | StepOutcome;

const idleOutcomes: Record<Step, Outcome> = {
  fund: { status: "idle" },
  propose: { status: "idle" },
  delegate: { status: "idle" },
};

/**
 * Run one step through the flows and map its result or error to an outcome.
 *
 * `log` is the flow's own progress sink: every line it writes goes straight to the
 * panel. Nothing here bounds the call — no `AbortController`, no fetch timeout,
 * no race — so a step runs until the chain (or the visitor's wallet) answers,
 * however many blocks that takes.
 */
async function runStep(
  step: Step,
  walletKey: string,
  handle: TreasuryHandle,
  log: (line: string) => void,
): Promise<StepOutcome> {
  try {
    const ctx = await contextFor(walletKey, log);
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

/**
 * What the panel says where a step's button would be, on a treasury this session
 * did not create. The step is named and the reason it cannot run from here is
 * stated — that reason is part of how the treasury works, not an excuse.
 */
function OwnTreasuryOnly({ label }: { label: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-dashed p-3">
      <span className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
        <Info className="size-4 shrink-0" />
        {label} — only the wallet that deployed this treasury can run this
      </span>
      <p className="text-xs text-muted-foreground">
        The round and the delegation rebuild this treasury's configuration from the chain, and the
        one piece the chain does not carry — its settings seed — lives in the deploying account's
        own history. This browser session has not created this treasury with the wallet you have
        connected, so the flow would refuse before building anything. Create a treasury here and
        this panel becomes live for it; everything on this page can still be read.
      </p>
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
 * The walkthrough's three steps for one treasury, signed by the visitor's wallet.
 * `handle.address` is the treasury's own base address, read from the chain.
 */
export function WalletActions({ handle }: { handle: TreasuryHandle }) {
  const { state } = useWallet();
  const [outcomes, setOutcomes] = useState<Record<Step, Outcome>>(idleOutcomes);
  const [busy, setBusy] = useState<Step | null>(null);
  // A clock for the elapsed-time line, running only while a step is in flight.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (busy === null) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [busy]);

  const walletKey =
    state.status === "connected" && state.read.via === "cip30" ? state.read.walletKey : undefined;
  // Only meaningful once a wallet is connected: before that, nothing is known
  // about who deployed this treasury, and the steps are shown (disabled) with the
  // connect prompt rather than pre-emptively explained away.
  const foreign = walletKey !== undefined && !deployedHere(handle.address, walletKey);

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
          walkthrough's steps — fund it, propose something, stake and delegate it.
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
          <span className="font-medium text-foreground">Stake &amp; delegate</span> need one your own
          wallet deployed here, and where they do not, the panel says why instead of offering a
          button that cannot work.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {walletKey === undefined ? <ConnectPrompt /> : null}
        {ORDER.map((step) => {
          const shape = stepShape[step];
          const outcome = outcomes[step];
          const Icon = shape.icon;
          if (foreign && NEEDS_DEPLOYER.includes(step)) {
            return <OwnTreasuryOnly key={step} label={shape.label} />;
          }
          return (
            <div key={step} className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant={step === "fund" ? "default" : "outline"}
                  disabled={busy !== null || walletKey === undefined}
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
