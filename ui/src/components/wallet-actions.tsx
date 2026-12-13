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
 */
import { useEffect, useMemo, useState } from "react";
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
import type { ChainDao } from "@/lib/dao-read";
import { preferredCip30Wallet } from "@/lib/devnet";
import { classifyStepError, type StepOutcome } from "@/lib/wallet-step";
import { contextFor, delegate, fund, propose, type TreasuryHandle } from "@/lib/wallet-flows";
import { useCip30Wallets, useWallet } from "@/lib/wallet-context";
import type { Dao } from "@/mock/daos";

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
 * The steps that end in a settings change - the poll round and the delegation.
 * `fund` is not one: a deposit is open, and the flow needs nothing but the
 * address, so it is offered on every treasury.
 */
const NEEDS_ADMIN: Step[] = ["propose", "delegate"];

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
  const isOperator = operators.members.some(
    (member) => member.credential.toLowerCase() === keyHash.toLowerCase(),
  );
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
 * `handle.address` is the treasury's own base address, `operators` its operator
 * set and `chain` the entry it was read from — all three come from the chain, and
 * `chain` is what `adminAmong` rebuilds the wallet script out of to decide which
 * wallet may authorise a step.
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
          <span className="font-medium text-foreground">Stake &amp; delegate</span> both start a poll,
          and closing one is a settings change that the treasury's own{" "}
          <span className="font-mono">propose_auth</span> credential must sign — so they are offered
          only to the wallet that credential names, checked against the chain rather than remembered
          by this browser. Where the connected wallet is a different one, the panel names the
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
