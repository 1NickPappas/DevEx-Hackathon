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
            this is the whole configuration surface — there is no hidden setting. Every field is
            optional: one you leave empty uses the service's own working default. Submitting asks the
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
          {serviceMissing ? null : (
            <Card className="gap-4 border-primary/40 bg-primary/5">
              <CardHeader className="gap-2">
                <CardTitle className="text-base">Deploy with demo defaults</CardTitle>
                <p className="text-xs text-muted-foreground">
                  One click, no fields. The service fills every parameter with its own working demo
                  values and returns the same record a hand-filled deployment returns.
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
                    A real deployment on {chainName} — one transaction per instance, tens of seconds,
                    and nothing signed in this browser.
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
                  serviceMissing ? "creating a DAO needs the local deployment service" : undefined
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
                  <span className="font-mono text-xs">{DEPLOY_URL}</span>. A real deployment takes
                  tens of seconds — nothing is shown until the chain answers.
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
