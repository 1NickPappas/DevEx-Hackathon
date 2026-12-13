/**
 * The three walkthrough steps a deployed treasury can take, driven by the
 * **local deployment service**.
 *
 * This panel is a *local-devnet* driver, and it is opt-in: it renders nothing
 * unless `VITE_DEPLOY_URL` was set explicitly at build time
 * (`DEPLOY_CONFIGURED`). The published site sets nothing, so it never points at
 * the visitor's own machine — it renders the wallet-driven panel
 * (`wallet-actions.tsx`) instead, where every step is built and signed by the
 * visitor's own wallet.
 *
 * Each button asks the service to build and submit real transactions for *this*
 * treasury — funding it, running a poll round, registering and delegating its
 * stake credential. What is shown afterwards is only what the response
 * confirmed: the tx ids it returned, linked to preprod's explorer, or the
 * service's own error. A 404 is not a failure of the request: it says this
 * deployment does not run that step yet, and the panel says exactly that.
 */
import { useEffect, useState } from "react";
import { AlertTriangle, CircleCheck, Coins, ExternalLink, Landmark, Loader2, Vote } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PREPROD_EXPLORER } from "@/lib/chain";
import {
  DEPLOY_CONFIGURED,
  DEPLOY_URL,
  describeService,
  delegateDao,
  fundDao,
  proposeDao,
  type DeployFailure,
} from "@/lib/deploy-service";

type Step = "fund" | "propose" | "delegate";

/** The worker a step turns into: the service holds the keys, this browser does not. */
const stepShape: Record<
  Step,
  { label: string; icon: typeof Coins; hint: string; run: (daoId: string) => Promise<StepDone | DeployFailure> }
> = {
  fund: {
    label: "Fund",
    icon: Coins,
    hint: "Send testnet ADA to this treasury, with the datum its own validator requires.",
    run: async (daoId) => {
      const result = await fundDao(daoId);
      if (!result.ok) return result.failure;
      return {
        txIds: [result.txId],
        note: `deposited ${result.amountAda.toLocaleString("en-US")} ADA into this treasury`,
      };
    },
  },
  propose: {
    label: "Propose — adopt a SundaeSwap pool",
    icon: Vote,
    hint: "Put the worked-example proposal (a SundaeSwap venue) to the poll and run the whole round to completion. What the round applies is the treasury's service-fee rate, through its governed, timelocked path.",
    run: async (daoId) => {
      const result = await proposeDao(daoId, { kind: "venue", venue: "SundaeSwap" });
      if (!result.ok) return result.failure;
      return {
        txIds: result.txIds,
        note:
          (result.winner !== undefined
            ? `the round closed as ${result.status}; the winner is ${result.winner}`
            : `the round closed as ${result.status}`) +
          "; the change it applied is the treasury's service-fee rate, through its governed, timelocked path",
      };
    },
  },
  delegate: {
    label: "Stake & delegate",
    icon: Landmark,
    hint: "Register this treasury's stake credential and delegate it to a stake pool, through its own rules.",
    run: async (daoId) => {
      const result = await delegateDao(daoId);
      if (!result.ok) return result.failure;
      return {
        txIds: result.txIds,
        note: `stake credential ${result.stakeAddress} delegated to ${result.poolId}`,
      };
    },
  },
};

const ORDER: Step[] = ["fund", "propose", "delegate"];

/** What a step produced, or the service's reason there is nothing to show. */
type StepDone = { txIds: string[]; note: string };

type Outcome =
  | { status: "idle" }
  | { status: "pending" }
  | ({ status: "done" } & StepDone)
  | { status: "failed"; failure: DeployFailure };

/** Distinguish a step result from a failure by the field it carries. */
function isFailure(value: StepDone | DeployFailure): value is DeployFailure {
  return "kind" in value;
}

const idleOutcomes: Record<Step, Outcome> = {
  fund: { status: "idle" },
  propose: { status: "idle" },
  delegate: { status: "idle" },
};

/** One tx the service confirmed, linked to the explorer. */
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

/** The service's own answer to a step, or the fact that there was no answer. */
function StepOutcome({ outcome }: { outcome: Outcome }) {
  if (outcome.status === "idle") return null;

  if (outcome.status === "pending") {
    return (
      <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin" />
        Building and submitting real transactions — roughly twenty seconds per block on preprod
        (faster on a local devnet). Nothing is shown until the service answers.
      </p>
    );
  }

  if (outcome.status === "failed") {
    const { failure } = outcome;
    return (
      <div className="flex flex-col gap-1 rounded-md border border-rose-200 bg-rose-50/50 p-2 text-xs">
        <span className="flex items-center gap-1.5 font-medium text-rose-800">
          <AlertTriangle className="size-3.5 shrink-0" />
          {failure.kind === "not-implemented"
            ? "This deployment does not run that step yet."
            : failure.kind === "unreachable"
              ? "The deployment service could not be reached."
              : failure.kind === "refused"
                ? "The chain refused the transaction."
                : "The service rejected the request."}
        </span>
        <span className="text-rose-900">
          {failure.kind === "unreachable" ? failure.message : failure.error}
        </span>
        {failure.kind !== "unreachable" && failure.detail !== undefined ? (
          <span className="font-mono break-all text-rose-900">{failure.detail}</span>
        ) : null}
        <span className="text-muted-foreground">
          Nothing is shown as done — the service confirmed no transaction.
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1 rounded-md border border-emerald-200 bg-emerald-50/40 p-2 text-xs">
      <span className="flex items-center gap-1.5 text-emerald-800">
        <Badge variant="accepted" className="gap-1 font-normal">
          <CircleCheck className="size-3" />
          confirmed by the service
        </Badge>
      </span>
      <span className="text-emerald-900">{outcome.note}</span>
      <TxLinks txIds={outcome.txIds} />
    </div>
  );
}

/**
 * The walkthrough's three steps for one deployment, driven by the local service.
 * It reads the network from the service (`GET /api/network`) so the copy names
 * the chain, and says plainly that these transactions spend testnet funds and
 * that the service — not this browser — holds the keys.
 *
 * Renders nothing at all when `VITE_DEPLOY_URL` was not set: the published site
 * has no service, so this panel is not part of it.
 */
export function TreasuryActions({ daoId }: { daoId: string }) {
  if (!DEPLOY_CONFIGURED) return null;
  const [outcomes, setOutcomes] = useState<Record<Step, Outcome>>(idleOutcomes);
  const [busy, setBusy] = useState<Step | null>(null);
  const [network, setNetwork] = useState<{ network: string; onDevnet: boolean } | undefined>(undefined);
  const [networkRead, setNetworkRead] = useState(false);

  useEffect(() => {
    let live = true;
    void describeService().then((service) => {
      if (!live) return;
      setNetwork(service);
      setNetworkRead(true);
    });
    return () => {
      live = false;
    };
  }, []);

  const run = async (step: Step) => {
    setBusy(step);
    setOutcomes((prev) => ({ ...prev, [step]: { status: "pending" } }));
    const answer = await stepShape[step].run(daoId);
    setOutcomes((prev) => ({
      ...prev,
      [step]: isFailure(answer) ? { status: "failed", failure: answer } : { status: "done", ...answer },
    }));
    setBusy(null);
  };

  return (
    <Card className="gap-4">
      <CardHeader className="gap-2">
        <CardTitle className="text-base">Try it on this treasury</CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          {network !== undefined ? (
            <Badge variant="pending" className="gap-1 font-normal">
              <span className="size-1.5 rounded-full bg-amber-500" aria-hidden />
              {network.network} — testnet funds only
            </Badge>
          ) : networkRead ? (
            <Badge variant="outline" className="font-normal">
              the service reported no network yet
            </Badge>
          ) : null}
          <Badge variant="outline" className="font-normal">
            local devnet only — the service holds the keys
          </Badge>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Each button asks the local deployment service at{" "}
          <span className="font-mono text-xs">{DEPLOY_URL}</span> to build and submit real
          transactions for this treasury. This panel exists only in a build that opted into that
          service (<span className="font-mono text-xs">VITE_DEPLOY_URL</span>), and it spends testnet
          funds, not real money. On the published site the same steps are driven by the visitor's own
          wallet instead.
        </p>
        {networkRead && network === undefined ? (
          <p className="max-w-3xl text-xs text-amber-900">
            The service reported no network, so it may not be running. The buttons below try anyway
            and will report exactly what the service answers.
          </p>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {ORDER.map((step) => {
          const shape = stepShape[step];
          const outcome = outcomes[step];
          const Icon = shape.icon;
          return (
            <div key={step} className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant={step === "fund" ? "default" : "outline"}
                  disabled={busy !== null}
                  onClick={() => void run(step)}
                >
                  {busy === step ? <Loader2 className="animate-spin" /> : <Icon />}
                  {shape.label}
                </Button>
                <span className="text-xs text-muted-foreground">{shape.hint}</span>
              </div>
              <StepOutcome outcome={outcome} />
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
