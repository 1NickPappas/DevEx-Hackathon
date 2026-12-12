import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, ArrowLeft, ArrowRight, CircleCheck, Loader2, Plus, Trash2 } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Shell } from "@/components/shell";
import { Textarea } from "@/components/ui/textarea";
import { AddressesCard, DeploymentCard } from "@/components/deployment-record";
import { useDaoDirectory } from "@/lib/dao-directory";
import {
  deployDao,
  DEPLOY_URL,
  describeService,
  type CreatedDao,
  type DeployAsset,
  type DeployFailure,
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

function CreateHeader({ serviceMissing }: { serviceMissing: boolean }) {
  // Its own read rather than a prop: this component is rendered on its own, and
  // the badge must name the real chain even then.
  const [target, setTarget] = useState<string | undefined>(undefined);
  useEffect(() => {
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
            {serviceMissing
              ? "needs the local deployment service — nothing is signed by this browser"
              : `deploys to ${chainName} — nothing is signed by this browser`}
          </Badge>
        </div>
        {serviceMissing ? (
          <p className="max-w-3xl text-sm text-muted-foreground">
            This site does not run a deployment service, so nothing can be deployed from here. The
            form below is the whole configuration surface a deployment takes, and the treasuries on
            the DAOs page are read from the chain. `just demo-boot` deploys them on a local devnet;
            run the service locally to submit from this page.
          </p>
        ) : (
          <p className="max-w-3xl text-sm text-muted-foreground">
            One form per deployment. Every field here is a parameter the contracts actually take, so
            this is the whole configuration surface — there is no hidden setting. Submitting asks the
            deployment service at <span className="font-mono text-xs">{DEPLOY_URL}</span> to build and
            submit the whole stack to the network the service is pointed at, so it takes tens of seconds and produces a
            real transaction. This page shows nothing until the chain answers, and your browser wallet
            is never asked to sign.
          </p>
        )}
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

export function CreateDao() {
  const { refresh, state } = useDaoDirectory();
  const [threshold, setThreshold] = useState("3");
  const [operators, setOperators] = useState(
    ["4a7c…9f21", "b8e1…3d47", "1f95…c608", "e2d4…7a19", "6c30…f8b2"].join("\n"),
  );
  const [recipients, setRecipients] = useState(
    ["SundaeSwap pool v3 — a41a…b77e", "FluidTokens lending — 167b…7e1b"].join("\n"),
  );
  const [adaCap, setAdaCap] = useState("50000");
  const [assets, setAssets] = useState([
    { asset: "USDCx", cap: "5000" },
    { asset: "SNEK", cap: "20000" },
  ]);
  const [feeRate, setFeeRate] = useState("200");
  const [beneficiary, setBeneficiary] = useState("d91c…5d9a");
  const [applyDelay, setApplyDelay] = useState("60");
  const [delayUnit, setDelayUnit] = useState("seconds");
  const [deploy, setDeploy] = useState<DeployState>({ status: "idle" });
  const [target, setTarget] = useState<string | undefined>(undefined);

  // What the service is pointed at, so the copy names the real chain instead of
  // assuming the local devnet. Undefined while it answers-or-not; nothing here
  // blocks on it.
  useEffect(() => {
    void describeService().then((service) => setTarget(service?.network));
  }, []);

  const chainName = target ?? "the service's network";
  // No service answered: this page cannot deploy, and it says so rather than
  // showing a form whose only outcome is a failure card.
  const serviceMissing = state.status === "unreachable";

  const operatorList = lines(operators);
  const recipientList = lines(recipients);
  const thresholdNum = Number.parseInt(threshold, 10);
  const thresholdValid =
    Number.isInteger(thresholdNum) && thresholdNum >= 1 && thresholdNum <= operatorList.length;

  const adaCapNum = Number.parseInt(adaCap, 10);
  const feeBpsNum = Number.parseInt(feeRate, 10);
  const delayAmount = Number(applyDelay);
  const delayUnitSecs = delayUnit === "hours" ? 3_600 : delayUnit === "days" ? 86_400 : 1;
  const delaySecs = Math.round(delayAmount * delayUnitSecs);
  const assetRows: DeployAsset[] = assets
    .map((row) => ({ unit: row.asset.trim(), cap: Number.parseInt(row.cap, 10) }))
    .filter((row) => row.unit.length > 0 || Number.isFinite(row.cap));
  const numbersValid =
    Number.isFinite(adaCapNum) &&
    Number.isFinite(feeBpsNum) &&
    Number.isFinite(delayAmount) &&
    delayAmount > 0;
  const canSubmit = thresholdValid && numbersValid && beneficiary.trim().length > 0;

  const submit = async () => {
    setDeploy({ status: "pending" });
    const result = await deployDao({
      threshold: thresholdNum,
      operators: operatorList,
      recipients: recipientList,
      adaCap: adaCapNum,
      assets: assetRows,
      feeBps: feeBpsNum,
      feeBeneficiary: beneficiary.trim(),
      applyDelaySecs: delaySecs,
    });
    if (result.ok) {
      setDeploy({ status: "created", dao: result.dao });
      // The new treasury is now in the directory the DAOs pages read.
      void refresh();
    } else {
      setDeploy({ status: "failed", failure: result.failure });
    }
  };

  return (
    <Shell header={<CreateHeader serviceMissing={serviceMissing} />}>
      <div className="grid max-w-[1100px] gap-6 lg:grid-cols-[1fr_300px]">
        <div className="flex flex-col gap-5">
          {serviceMissing ? (
            <Card className="gap-3">
              <CardHeader>
                <CardTitle className="text-base">This page cannot deploy here</CardTitle>
                <p className="text-xs text-muted-foreground">
                  Creating a DAO needs the local deployment service, and this deployment does not run
                  one. The form below is the configuration surface the contracts take; `just
                  demo-boot` deploys these DAOs on a local devnet, and running the service locally
                  makes this page submit.
                </p>
              </CardHeader>
            </Card>
          ) : null}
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
                Every numeric field — the caps, the fee rate and the delay — has to be a number before
                this can be submitted.
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                onClick={() => void submit()}
                disabled={!canSubmit || deploy.status === "pending" || serviceMissing}
                title={
                  serviceMissing ? "creating a DAO needs the local deployment service" : undefined
                }
              >
                {deploy.status === "pending" ? <Loader2 className="animate-spin" /> : null}
                {deploy.status === "pending"
                  ? "Deploying…"
                  : serviceMissing
                    ? "Deploy — needs the local service"
                    : `Deploy to ${chainName}`}
              </Button>
              {deploy.status === "pending" ? (
                <p className="max-w-xl text-sm text-muted-foreground">
                  Building and submitting one transaction per instance: settings + wallet + DAO +
                  registry, on {chainName} at{" "}
                  <span className="font-mono text-xs">{DEPLOY_URL}</span>. A real deployment takes
                  tens of seconds — nothing is shown until the chain answers.
                </p>
              ) : null}
            </div>
            {deploy.status === "created" ? <CreatedResult dao={deploy.dao} /> : null}
            {deploy.status === "failed" ? <DeployFailureCard failure={deploy.failure} /> : null}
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
