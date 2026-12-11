import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, Info, Plus, Trash2 } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Shell } from "@/components/shell";
import { Textarea } from "@/components/ui/textarea";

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
            mock — nothing is submitted
          </Badge>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          One form per deployment. Every field here is a parameter the contracts actually take, so
          this is the whole configuration surface — there is no hidden setting. Nothing is signed and
          no transaction is built.
        </p>
      </div>
    </header>
  );
}

export function CreateDao() {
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
  const [submitted, setSubmitted] = useState(false);

  const operatorList = lines(operators);
  const recipientList = lines(recipients);
  const thresholdNum = Number.parseInt(threshold, 10);
  const thresholdValid =
    Number.isInteger(thresholdNum) && thresholdNum >= 1 && thresholdNum <= operatorList.length;

  return (
    <Shell header={<CreateHeader />}>
      <div className="grid max-w-[1100px] gap-6 lg:grid-cols-[1fr_300px]">
        <div className="flex flex-col gap-5">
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

          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => setSubmitted(true)} disabled={!thresholdValid}>
              Deploy (mock)
            </Button>
            {submitted ? (
              <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
                <Info className="size-4" />
                Nothing was submitted — this is a mock. A real deployment would build one transaction
                per instance: settings + wallet + DAO + registry.
              </p>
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
