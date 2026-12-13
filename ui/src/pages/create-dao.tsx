import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CircleCheck,
  ExternalLink,
  Loader2,
  PlugZap,
  Plus,
  Trash2,
  Wallet,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Shell } from "@/components/shell";
import { Textarea } from "@/components/ui/textarea";
import { DeployProgress } from "@/components/deploy-progress";
import { Modal } from "@/components/ui/modal";
import { addressLabels, AddressesCard, DeploymentCard } from "@/components/deployment-record";
import type { DeployEvent } from "@/lib/deploy-steps";
import { PREPROD_EXPLORER } from "@/lib/chain";
import { useDaoDirectory } from "@/lib/dao-directory";
import { rememberTreasury } from "@/lib/created-treasuries";
import { preferredCip30Wallet } from "@/lib/devnet";
import { useCip30Wallets, useWallet } from "@/lib/wallet-context";
import { classifyStepError, type StepFailure } from "@/lib/wallet-step";
import {
  contextFor,
  deploy as deployWithWallet,
  type DeploymentAddresses,
} from "@/lib/wallet-flows";
import {
  deployDao,
  DEPLOY_CONFIGURED,
  DEPLOY_URL,
  describeService,
  type CreatedDao,
  type DeployAsset,
  type DeployFailure,
  type DeployParams,
} from "@/lib/deploy-service";

const lines = (value: string) =>
  value
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

function Section({
  title,
  why,
  children,
}: {
  title: string;
  why: string;
  children: React.ReactNode;
}) {
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        <p className="text-xs text-muted-foreground">{why}</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">{children}</CardContent>
    </Card>
  );
}

function CreateHeader() {
  // Its own read rather than a prop: this component is rendered on its own, and
  // the badge must name the real chain even then. The read is made only when a
  // service is actually part of this build.
  const [target, setTarget] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!DEPLOY_CONFIGURED) return;
    void describeService().then((service) => setTarget(service?.network));
  }, []);
  const chainName = target ?? "the service's network";

  return (
    <header className="border-b bg-card">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-3 px-6 py-8">
        <Link
          to="/"
          className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          All DAOs
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-semibold tracking-tight">Create a DAO</h1>
          <Badge variant="outline" className="font-normal">
            built and signed in your browser, by your own wallet
          </Badge>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          The deployment is built and signed <span className="font-medium text-foreground">in this
          browser, by your own wallet</span> — nothing of ours has to be running. It is about{" "}
          <span className="font-medium text-foreground">ten to twelve transactions</span>, each
          confirmed in your wallet, and it parks roughly{" "}
          <span className="font-medium text-foreground">450 test ADA</span> in reference-script
          outputs (most of it recoverable). Your wallet pays every transaction and every fee.
        </p>
        {DEPLOY_CONFIGURED ? (
          <p className="max-w-3xl text-sm text-muted-foreground">
            A local devnet service is also reachable on this machine (
            <span className="font-mono text-xs">{DEPLOY_URL}</span>). It can drive the same
            deployment, and the form below submits through it to{" "}
            {chainName} — for local development only.
          </p>
        ) : null}
      </div>
    </header>
  );
}

type DeployState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "created"; dao: CreatedDao }
  | { status: "failed"; failure: DeployFailure };

/** The real result of a 201: the service's own record, with nothing added or substituted. */
function CreatedResult({ dao }: { dao: CreatedDao }) {
  return (
    <>
      <Card className="gap-3 border-emerald-300 bg-emerald-50/40">
        <CardHeader className="gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="accepted" className="gap-1 font-normal">
              <CircleCheck className="size-3" />
              deployed — a real transaction on {dao.network.length > 0 ? dao.network : "the network it reported"}
            </Badge>
            {dao.network.length > 0 ? (
              <Badge variant="outline" className="font-normal">
                {dao.network}
              </Badge>
            ) : null}
          </div>
          <CardTitle className="text-base">
            The treasury was created, as <span className="font-mono text-sm">{dao.id}</span>
          </CardTitle>
          <p className="max-w-3xl text-sm text-emerald-900">
            Everything below came back from the deployment itself: the tx id, the funder and every
            address. Nothing here is a placeholder, and the treasury now appears in the directory on
            the DAOs page.
          </p>
        </CardHeader>
        <CardContent>
          <Button variant="outline" size="sm" asChild>
            <Link to={`/dao/${dao.id}`}>
              Open the treasury
              <ArrowRight />
            </Link>
          </Button>
        </CardContent>
      </Card>
      <DeploymentCard dao={dao} />
      <AddressesCard dao={dao} />
    </>
  );
}

/** The service's answer, verbatim — or the fact that there was no answer at all. */
function DeployFailureCard({ failure }: { failure: DeployFailure }) {
  if (failure.kind === "unreachable") {
    return (
      <Card className="gap-4 border-rose-300 bg-rose-50/50">
        <CardHeader className="gap-2">
          <Badge variant="refused" className="w-fit gap-1 font-normal">
            <AlertTriangle className="size-3" />
            could not reach the deployment service
          </Badge>
          <CardTitle className="text-base">Nothing was deployed.</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="text-sm">{failure.message}</p>
          <dl className="flex flex-col gap-1 text-xs">
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-muted-foreground">Endpoint tried:</dt>
              <dd className="font-mono break-all">{DEPLOY_URL}/api/daos</dd>
            </div>
          </dl>
          <p className="text-sm text-rose-900">
            The service that builds and submits this deployment is not running, so no treasury was
            created. Nothing is rendered in its place: no tx id, no address, no stand-in.
          </p>
        </CardContent>
      </Card>
    );
  }

  const refused = failure.kind === "refused";
  return (
    <Card className="gap-4 border-rose-300 bg-rose-50/50">
      <CardHeader className="gap-2">
        <Badge variant="refused" className="w-fit gap-1 font-normal">
          <AlertTriangle className="size-3" />
          {refused ? "the chain refused the transaction" : "the service rejected the request"}
        </Badge>
        <CardTitle className="text-base">Nothing was deployed.</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm">{failure.error}</p>
        {failure.detail !== undefined ? (
          <p className="font-mono text-xs break-all text-rose-900">{failure.detail}</p>
        ) : null}
        {refused && failure.refusedBy !== undefined ? (
          <p className="text-sm text-rose-900">
            Refused by script{" "}
            <span className="font-mono break-all text-xs">{failure.refusedBy}</span>.
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          The service's own message is shown verbatim, and no treasury is shown in its place.
        </p>
      </CardContent>
    </Card>
  );
}

type WalletDeployState =
  | { status: "idle" }
  | { status: "pending"; startedAt: number; events: DeployEvent[] }
  | {
      status: "created";
      addresses: DeploymentAddresses;
      txIds: string[];
      events: DeployEvent[];
      startedAt: number;
    }
  | { status: "failed"; outcome: StepFailure; events: DeployEvent[]; startedAt: number };

/** The tx ids a wallet deployment confirmed, linked to the explorer. */
function WalletTxLinks({ txIds }: { txIds: string[] }) {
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

/**
 * The published site's create path: the demo deployment, built and signed **by
 * the visitor's own wallet**. It states the cost before the click — the count of
 * confirmations and the ADA it parks — and shows a success only when the flow
 * returned the transactions it submitted. A declined signature is its own state.
 */
function WalletDeployCard() {
  const { state, connectCip30 } = useWallet();
  const wallets = useCip30Wallets();
  const { refreshChain } = useDaoDirectory();
  const [outcome, setOutcome] = useState<WalletDeployState>({ status: "idle" });
  // The modal that tells the visitor where the DAO they just made now sits.
  const [createdOpen, setCreatedOpen] = useState(false);
  // A clock for the elapsed-time line, running only while the deployment is in
  // flight. The flow is allowed to run for tens of minutes; nothing bounds it.
  const running = outcome.status === "pending";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [running]);

  const wallet = preferredCip30Wallet(wallets);
  const walletKey =
    state.status === "connected" && state.read.via === "cip30" ? state.read.walletKey : undefined;

  const run = async () => {
    if (walletKey === undefined) return;
    const startedAt = Date.now();
    setNow(startedAt);
    setOutcome({ status: "pending", startedAt, events: [] });
    // Every line and every submitted transaction, in order: the step list is
    // derived from this, so a step's explorer link appears the moment its
    // transaction id does — never at the end of the deployment.
    const push = (event: DeployEvent) =>
      setOutcome((prev) =>
        prev.status === "pending" ? { ...prev, events: [...prev.events, event] } : prev,
      );
    const keptEvents = (prev: WalletDeployState): DeployEvent[] =>
      prev.status === "pending" ? prev.events : [];
    try {
      const ctx = await contextFor(
        walletKey,
        (line) => push({ kind: "line", line }),
        (txId) => push({ kind: "tx", txId }),
      );
      const result = await deployWithWallet(ctx, {});
      setOutcome((prev) => ({
        status: "created",
        ...result,
        events: keptEvents(prev),
        startedAt,
      }));
      setCreatedOpen(true);
      // The later steps rebuild this treasury from the chain, and only the wallet
      // that deployed it can — so this session records which treasury is whose,
      // and the panel on its page is live from here.
      rememberTreasury({
        address: result.addresses.wallet,
        walletKey,
        txIds: result.txIds,
      });
      // The deployment wrote the DAO's directory entry, so the chain's list is
      // re-read - skipping the session's read cache, which holds the list from
      // before that transaction - and the new treasury appears in it.
      void refreshChain(true);
    } catch (err) {
      setOutcome((prev) => ({
        status: "failed",
        outcome: classifyStepError(err),
        events: keptEvents(prev),
        startedAt,
      }));
    }
  };

  return (
    <Card className="gap-4 border-primary/40 bg-primary/5">
      <CardHeader className="gap-2">
        <CardTitle className="text-base">Deploy with demo defaults</CardTitle>
        <p className="text-xs text-muted-foreground">
          One click, no fields. The demo supplies every parameter — a 1-of-1 operator set from your
          own wallet, sixty-second poll phases, and a sixty-second apply delay — and the flow returns
          the addresses and transaction ids it deployed.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-1 rounded-lg border bg-background/60 p-3 text-xs">
          <span className="font-medium">Before you click</span>
          <span className="text-muted-foreground">
            About <span className="font-medium text-foreground">ten to twelve transactions</span>,
            each confirmed in your wallet's own popup and each waiting for its own block —{" "}
            <span className="font-medium text-foreground">tens of minutes on preprod</span> (a
            couple of minutes on a local devnet). It parks roughly{" "}
            <span className="font-medium text-foreground">450 test ADA</span> in reference-script
            outputs — most of it recoverable later — and{" "}
            <span className="font-medium text-foreground">your wallet pays every fee</span>. The
            deployment is not timed out; the panel below shows its progress while you wait.
          </span>
        </div>

        {walletKey === undefined ? (
          wallet !== undefined ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="outline"
                onClick={() => void connectCip30(wallet.key, wallet.name)}
              >
                <PlugZap />
                Connect {wallet.name} to deploy
              </Button>
              <span className="text-xs text-muted-foreground">
                The deployment is signed by your wallet, so one has to be connected first.
              </span>
            </div>
          ) : (
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <Wallet className="size-4" />
              No CIP-30 wallet was detected in this browser, so there is nothing to deploy with.
            </p>
          )
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => void run()} disabled={outcome.status === "pending"}>
              {outcome.status === "pending" ? <Loader2 className="animate-spin" /> : <Wallet />}
              {outcome.status === "pending" ? "Deploying…" : "Deploy with demo defaults"}
            </Button>
            <span className="max-w-xl text-xs text-muted-foreground">
              Each transaction opens your wallet's popup. Leave the page open until it finishes.
            </span>
          </div>
        )}

        {outcome.status === "pending" || outcome.status === "created" ? (
          <DeployProgress
            events={outcome.events}
            startedAt={outcome.startedAt}
            now={now}
            status={outcome.status}
          />
        ) : null}

        {outcome.status === "created" ? (
          <div className="flex flex-col gap-3 rounded-lg border border-emerald-200 bg-emerald-50/40 p-3">
            <Badge variant="accepted" className="w-fit gap-1 font-normal">
              <CircleCheck className="size-3" />
              deployed — every transaction signed by your wallet
            </Badge>
            <p className="text-sm text-emerald-900">
              The flow confirmed the transactions below. The treasury also wrote its directory entry,
              so it appears in the DAOs list once the chain has it.
            </p>
            <WalletTxLinks txIds={outcome.txIds} />
            <Button variant="outline" size="sm" className="w-fit" asChild>
              <Link to="/">
                Open the DAOs list
                <ArrowRight />
              </Link>
            </Button>
            <ul className="flex flex-col divide-y rounded-lg border bg-background/60 text-xs">
              {Object.entries(outcome.addresses).map(([key, value]) => (
                <li key={key} className="flex flex-col gap-0.5 px-3 py-2">
                  <span className="text-muted-foreground">{addressLabels[key] ?? key}</span>
                  <span className="font-mono break-all">
                    {typeof value === "string" ? value : JSON.stringify(value)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {outcome.status === "failed" ? (
          <DeployProgress
            events={outcome.events}
            startedAt={outcome.startedAt}
            now={now}
            status="failed"
          />
        ) : null}

        {outcome.status === "failed" ? (
          outcome.outcome.status === "declined" ? (
            <div className="flex flex-col gap-1 rounded-md border border-amber-200 bg-amber-50/60 p-3 text-xs">
              <span className="flex items-center gap-1.5 font-medium text-amber-900">
                <AlertTriangle className="size-3.5 shrink-0" />
                Your wallet declined to sign — nothing was deployed.
              </span>
              <span className="text-amber-900">
                That is a normal answer, not a failure: no transaction was submitted. Press the
                button again to retry.
              </span>
              <span className="font-mono break-all text-muted-foreground">
                {outcome.outcome.message}
              </span>
            </div>
          ) : (
            <div className="flex flex-col gap-1 rounded-md border border-rose-200 bg-rose-50/50 p-3 text-xs">
              <span className="flex items-center gap-1.5 font-medium text-rose-800">
                <AlertTriangle className="size-3.5 shrink-0" />
                {outcome.outcome.status === "unavailable"
                  ? "The chain could not be reached — nothing was deployed."
                  : "The chain refused a transaction — nothing was deployed."}
              </span>
              <span className="font-mono break-all text-rose-900">{outcome.outcome.message}</span>
              <span className="text-muted-foreground">
                Nothing is shown in its place: no tx id, no address, no stand-in.
              </span>
            </div>
          )
        ) : null}
      </CardContent>

      {createdOpen ? (
        <Modal title="Your DAO is live" onClose={() => setCreatedOpen(false)}>
          <p className="text-sm text-muted-foreground">
            Your DAO is deployed. Find it in the DAOs list and click it to carry on with the
            walkthrough — it is the one highlighted for you.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button asChild onClick={() => setCreatedOpen(false)}>
              <Link to="/">
                Find your DAO
                <ArrowRight />
              </Link>
            </Button>
            <Button variant="ghost" onClick={() => setCreatedOpen(false)}>
              Dismiss
            </Button>
          </div>
        </Modal>
      ) : null}
    </Card>
  );
}

export function CreateDao() {
  const { refresh, state } = useDaoDirectory();
  // Every field starts empty on purpose: a field left untouched is omitted from
  // the request, so the service fills it with its own working demo default. The
  // hints are plain-language format notes — never a placeholder hash, which would
  // be submitted as if it were a real value.
  const [threshold, setThreshold] = useState("");
  const [operators, setOperators] = useState("");
  const [recipients, setRecipients] = useState("");
  const [adaCap, setAdaCap] = useState("");
  const [assets, setAssets] = useState<{ asset: string; cap: string }[]>([]);
  const [feeRate, setFeeRate] = useState("");
  const [beneficiary, setBeneficiary] = useState("");
  const [applyDelay, setApplyDelay] = useState("");
  const [delayUnit, setDelayUnit] = useState("seconds");
  const [deploy, setDeploy] = useState<DeployState>({ status: "idle" });
  // Which control is running, so its own button — not the other one — says so.
  const [pendingPath, setPendingPath] = useState<"demo" | "form" | null>(null);
  const [target, setTarget] = useState<string | undefined>(undefined);

  // What the service is pointed at, so the copy names the real chain instead of
  // assuming the local devnet. Undefined while it answers-or-not; nothing here
  // blocks on it — and the request is made only when a service is part of this
  // build, so the published site never calls one.
  useEffect(() => {
    if (!DEPLOY_CONFIGURED) return;
    void describeService().then((service) => setTarget(service?.network));
  }, []);

  const chainName = target ?? "the service's network";
  // The service-backed controls cannot deploy: either no service is part of this
  // build (the published site), or one is and it did not answer. Either way they
  // say so rather than showing a form whose only outcome is a failure card.
  const serviceMissing = !DEPLOY_CONFIGURED || state.status === "unreachable";

  const operatorList = lines(operators);
  const recipientList = lines(recipients);
  // A field the visitor left empty stays out of the request; the service's own
  // default fills it, which is what makes the demo body `{}` valid too.
  const edited = (value: string) => value.trim().length > 0;

  const thresholdNum = Number.parseInt(threshold, 10);
  const thresholdValid =
    !edited(threshold) ||
    (Number.isInteger(thresholdNum) &&
      thresholdNum >= 1 &&
      (!edited(operators) || thresholdNum <= operatorList.length));

  const adaCapNum = Number.parseInt(adaCap, 10);
  const feeBpsNum = Number.parseInt(feeRate, 10);
  const delayAmount = Number(applyDelay);
  const delayUnitSecs = delayUnit === "hours" ? 3_600 : delayUnit === "days" ? 86_400 : 1;
  const delaySecs = Math.round(delayAmount * delayUnitSecs);
  const delayValid = !edited(applyDelay) || (Number.isFinite(delayAmount) && delayAmount > 0);

  // Only the asset rows the visitor filled in are sent, and each needs both halves.
  const assetRows: DeployAsset[] = [];
  let assetsValid = true;
  for (const row of assets) {
    const unit = row.asset.trim();
    const cap = Number.parseInt(row.cap, 10);
    if (unit.length === 0 && !edited(row.cap)) continue;
    if (unit.length === 0 || !Number.isFinite(cap)) {
      assetsValid = false;
      break;
    }
    assetRows.push({ unit, cap });
  }

  const numbersValid =
    (!edited(adaCap) || Number.isFinite(adaCapNum)) &&
    (!edited(feeRate) || Number.isFinite(feeBpsNum)) &&
    delayValid;
  const canSubmit = thresholdValid && numbersValid && assetsValid;

  /** Only the fields the visitor actually filled in — every other one is the service's default. */
  const buildParams = (): Partial<DeployParams> => {
    const params: Partial<DeployParams> = {};
    if (edited(threshold)) params.threshold = thresholdNum;
    if (operatorList.length > 0) params.operators = operatorList;
    if (recipientList.length > 0) params.recipients = recipientList;
    if (edited(adaCap)) params.adaCap = adaCapNum;
    if (assetRows.length > 0) params.assets = assetRows;
    if (edited(feeRate)) params.feeBps = feeBpsNum;
    if (edited(beneficiary)) params.feeBeneficiary = beneficiary.trim();
    if (edited(applyDelay)) params.applyDelaySecs = delaySecs;
    return params;
  };

  const send = async (path: "demo" | "form", params: Partial<DeployParams>) => {
    setPendingPath(path);
    setDeploy({ status: "pending" });
    const result = await deployDao(params);
    if (result.ok) {
      setDeploy({ status: "created", dao: result.dao });
      // The new treasury is now in the directory the DAOs pages read.
      void refresh();
    } else {
      setDeploy({ status: "failed", failure: result.failure });
    }
  };

  return (
    <Shell header={<CreateHeader />}>
      <div className="grid max-w-[1100px] gap-6 lg:grid-cols-[1fr_300px]">
        <div className="flex flex-col gap-5">
          {/* The published path: the demo deployment, signed by the visitor's own
              wallet. Always present — it needs nothing of ours running. */}
          <WalletDeployCard />
          {DEPLOY_CONFIGURED && serviceMissing ? (
            <Card className="gap-3">
              <CardHeader>
                <CardTitle className="text-base">The local deployment service did not answer</CardTitle>
                <p className="text-xs text-muted-foreground">
                  This build opted into the local service (<span className="font-mono">VITE_DEPLOY_URL</span>)
                  but it is not reachable right now, so the service-backed controls below are
                  disabled. The wallet-driven deployment above does not need it.
                </p>
              </CardHeader>
            </Card>
          ) : null}
          {serviceMissing ? null : (
            <Card className="gap-4 border-primary/40 bg-primary/5">
              <CardHeader className="gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle className="text-base">Deploy with demo defaults (local service)</CardTitle>
                  <Badge variant="outline" className="font-normal">
                    local devnet only — the service holds the keys
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  One click, no fields. The local service fills every parameter with its own working
                  demo values and returns the same record a hand-filled deployment returns. This card
                  exists only in a build that opted into the service.
                </p>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    onClick={() => void send("demo", {})}
                    disabled={deploy.status === "pending"}
                  >
                    {deploy.status === "pending" && pendingPath === "demo" ? (
                      <Loader2 className="animate-spin" />
                    ) : (
                      <ArrowRight />
                    )}
                    {deploy.status === "pending" && pendingPath === "demo"
                      ? "Deploying…"
                      : "Deploy with demo defaults"}
                  </Button>
                  <p className="max-w-xl text-sm text-muted-foreground">
                    A real deployment on {chainName} through the local service — about ten to twelve
                    transactions, each waiting for its own block (a few minutes on preprod, faster on
                    a local devnet). Nothing is signed in this browser on this path.
                  </p>
                </div>
                {deploy.status === "created" && pendingPath === "demo" ? (
                  <CreatedResult dao={deploy.dao} />
                ) : null}
                {deploy.status === "failed" && pendingPath === "demo" ? (
                  <DeployFailureCard failure={deploy.failure} />
                ) : null}
              </CardContent>
            </Card>
          )}
          <Section
            title="Signature floor — M of N"
            why="Every spend needs at least M of the N configured operators. The operator set is a governed setting, so the DAO can rotate operators later."
          >
            <div className="flex flex-wrap items-end gap-4">
              <div className="flex w-28 flex-col gap-1.5">
                <Label htmlFor="threshold">Threshold (M)</Label>
                <Input
                  id="threshold"
                  inputMode="numeric"
                  value={threshold}
                  onChange={(e) => setThreshold(e.target.value)}
                  aria-invalid={!thresholdValid}
                  placeholder="3"
                />
              </div>
              <p className="pb-2 text-sm text-muted-foreground">
                of <span className="tabular-nums text-foreground">{operatorList.length}</span>{" "}
                operators
              </p>
              {!thresholdValid ? (
                <p className="pb-2 text-sm text-rose-700">
                  M must be between 1 and {operatorList.length}.
                </p>
              ) : null}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="operators">Operators — one payment key hash per line</Label>
              <Textarea
                id="operators"
                value={operators}
                onChange={(e) => setOperators(e.target.value)}
                rows={5}
                placeholder="One payment key hash per line — leave empty for the demo default"
              />
            </div>
          </Section>

          <Section
            title="Recipient allow-list"
            why="A spend may pay only a credential on this list, or the treasury itself — its own change outputs are always allowed."
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="recipients">Recipients — one script credential per line</Label>
              <Textarea
                id="recipients"
                value={recipients}
                onChange={(e) => setRecipients(e.target.value)}
                rows={3}
                placeholder="One script or key credential per line — leave empty for the demo default"
              />
              <p className="text-xs text-muted-foreground">
                {recipientList.length}{" "}
                {recipientList.length === 1 ? "credential" : "credentials"} on the allow-list.
              </p>
            </div>
          </Section>

          <Section
            title="Per-epoch spending caps"
            why="A cap is per epoch, not per transaction: it bounds the cumulative outflow between two epoch boundaries. These are fixed at deployment, so raising one is a governed permission update."
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="adaCap">ADA epoch cap</Label>
              <Input
                id="adaCap"
                inputMode="numeric"
                value={adaCap}
                onChange={(e) => setAdaCap(e.target.value)}
                placeholder="50000000000 (lovelace)"
              />
            </div>

            <Separator />

            <div className="flex flex-col gap-3">
              <span className="text-sm font-medium">Asset allow-list and per-asset caps</span>
              <div className="flex flex-col gap-2">
                {assets.map((row, i) => (
                  <div key={i} className="flex items-end gap-2">
                    <div className="flex flex-1 flex-col gap-1.5">
                      <Label htmlFor={`asset-${i}`}>Asset (policy id + name)</Label>
                      <Input
                        id={`asset-${i}`}
                        value={row.asset}
                        onChange={(e) =>
                          setAssets((prev) =>
                            prev.map((r, j) => (j === i ? { ...r, asset: e.target.value } : r)),
                          )
                        }
                        placeholder="policy id + asset name, hex"
                      />
                    </div>
                    <div className="flex w-40 flex-col gap-1.5">
                      <Label htmlFor={`cap-${i}`}>Epoch cap</Label>
                      <Input
                        id={`cap-${i}`}
                        inputMode="numeric"
                        value={row.cap}
                        onChange={(e) =>
                          setAssets((prev) =>
                            prev.map((r, j) => (j === i ? { ...r, cap: e.target.value } : r)),
                          )
                        }
                        placeholder="per-epoch cap, in this asset's units"
                      />
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Remove asset"
                      onClick={() => setAssets((prev) => prev.filter((_, j) => j !== i))}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                ))}
              </div>
              <Button
                variant="outline"
                size="sm"
                className="w-fit"
                onClick={() => setAssets((prev) => [...prev, { asset: "", cap: "" }])}
              >
                <Plus />
                Add asset
              </Button>
              <p className="text-xs text-muted-foreground">
                Only assets on this list may leave the treasury, and each is capped in its own units —
                the treasury consults no oracle.
              </p>
            </div>
          </Section>

          <Section
            title="Service fee"
            why="The operator is paid a share of what the treasury actually moves, capped at this rate and payable only to the beneficiary."
          >
            <div className="flex flex-wrap items-end gap-4">
              <div className="flex w-40 flex-col gap-1.5">
                <Label htmlFor="feeRate">Rate (bps)</Label>
              <Input
                id="feeRate"
                inputMode="numeric"
                value={feeRate}
                onChange={(e) => setFeeRate(e.target.value)}
                placeholder="200"
              />
              </div>
              <p className="pb-2 text-sm text-muted-foreground">
                = <span className="tabular-nums text-foreground">
                  {Number.isNaN(Number(feeRate)) ? "—" : Number(feeRate) / 100}%
                </span>{" "}
                of what actually moves
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="beneficiary">Beneficiary credential</Label>
              <Input
                id="beneficiary"
                value={beneficiary}
                onChange={(e) => setBeneficiary(e.target.value)}
                placeholder="a payment key hash or script hash"
              />
            </div>
          </Section>

          <Section
            title="Apply delay"
            why="The minimum wait between a bounds change being approved and taking effect. The deployment floor is enforced on-chain, so a proposal cannot shorten it."
          >
            <div className="flex flex-wrap items-end gap-4">
              <div className="flex w-40 flex-col gap-1.5">
                <Label htmlFor="applyDelay">Delay</Label>
                <Input
                  id="applyDelay"
                  inputMode="numeric"
                  value={applyDelay}
                  onChange={(e) => setApplyDelay(e.target.value)}
                  placeholder="60"
                />
              </div>
              <div className="flex w-40 flex-col gap-1.5">
                <Label htmlFor="delayUnit">Unit</Label>
                <select
                  id="delayUnit"
                  value={delayUnit}
                  onChange={(e) => setDelayUnit(e.target.value)}
                  className="flex h-9 w-full rounded-md border bg-background px-3 py-1 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]"
                >
                  <option value="seconds">seconds</option>
                  <option value="hours">hours</option>
                  <option value="days">days</option>
                </select>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              The devnet floor is one minute; production deployments should declare hours or days.
            </p>
          </Section>

          <div className="flex flex-col gap-4">
            {!numbersValid ? (
              <p className="text-sm text-rose-700">
                Every field you filled in — a cap, the fee rate and the delay — has to be a number.
              </p>
            ) : null}
            {!assetsValid ? (
              <p className="text-sm text-rose-700">
                An asset row needs both a unit and a per-epoch cap; a row you leave empty is ignored.
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                onClick={() => void send("form", buildParams())}
                disabled={!canSubmit || deploy.status === "pending" || serviceMissing}
                title={
                  serviceMissing
                    ? "this form needs the local deployment service — the card above deploys with your own wallet instead"
                    : undefined
                }
              >
                {deploy.status === "pending" && pendingPath === "form" ? (
                  <Loader2 className="animate-spin" />
                ) : null}
                {deploy.status === "pending" && pendingPath === "form"
                  ? "Deploying…"
                  : serviceMissing
                    ? "Deploy — needs the local service"
                    : `Deploy to ${chainName}`}
              </Button>
              {deploy.status === "pending" ? (
                <p className="max-w-xl text-sm text-muted-foreground">
                  Building and submitting one transaction per instance: settings + wallet + DAO +
                  registry, on {chainName} at{" "}
                  <span className="font-mono text-xs">{DEPLOY_URL}</span>. A real deployment is about
                  ten to twelve transactions — nothing is shown until the chain answers.
                </p>
              ) : null}
            </div>
            {deploy.status === "created" && pendingPath !== "demo" ? (
              <CreatedResult dao={deploy.dao} />
            ) : null}
            {deploy.status === "failed" && pendingPath !== "demo" ? (
              <DeployFailureCard failure={deploy.failure} />
            ) : null}
          </div>
        </div>

        <aside className="flex flex-col gap-4">
          <Card className="gap-3">
            <CardHeader>
              <CardTitle className="text-base">What this deploys</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2 text-sm text-muted-foreground">
              <p>
                A <span className="text-foreground">settings</span> instance (operator config and fee
                terms), the <span className="text-foreground">smart wallet</span> with the bounds
                above as delegated restriction scripts, a{" "}
                <span className="text-foreground">DAO</span> (stake, proposal, vote) that governs
                the settings, and an <span className="text-foreground">upgradeability registry</span>{" "}
                for the liquidity adapter.
              </p>
              <p className="text-xs">
                Each client is an independent set of instances — no shared settings UTxO, no shared
                governance lifecycle.
              </p>
            </CardContent>
          </Card>

          <Card className="gap-3">
            <CardHeader>
              <CardTitle className="text-base">What the bounds cannot do</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2 text-sm text-muted-foreground">
              <p>
                No bound may be settable to a value that defeats it: a zero or sub-floor apply delay
                and an out-of-band fee rate are rejected on-chain, and a non-positive cap is rejected
                at registration. The staking card reads{" "}
                <span className="font-medium text-foreground">specified</span> until the off-chain
                mint lands.
              </p>
            </CardContent>
          </Card>
        </aside>
      </div>
    </Shell>
  );
}
