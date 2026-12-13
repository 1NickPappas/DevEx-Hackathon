/**
 * A treasury created through the deployment service, rendered from the record the
 * service returned.
 *
 * This is the opposite of `src/mock/*`: nothing here is hand-written, and the page
 * says so. Every value — the tx id, the addresses, the parameters, the funder, the
 * network — is printed exactly as the deployment response carried it, and no value
 * is invented or converted. A treasury created here has no proposals and no
 * spending history, and the page states that plainly rather than borrowing the
 * mock's proposals.
 */
import { Link } from "react-router-dom";
import { ArrowLeft, CircleCheck, Coins, FileText, Landmark, KeyRound, Users } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Shell } from "@/components/shell";
import { AddressesCard, DeploymentCard } from "@/components/deployment-record";
import { TreasuryActions } from "@/components/treasury-actions";
import { asList, asNumber, asText, type CreatedDao } from "@/lib/deploy-service";

/** The deployment parameter names, labelled. A name the service sends that is not here shows as itself. */
const paramLabels: Record<string, string> = {
  threshold: "Threshold (M of N)",
  operators: "Operators — payment key hashes",
  recipients: "Recipient allow-list — script or key hashes",
  adaCap: "ADA epoch cap (lovelace)",
  assets: "Assets — unit and per-epoch cap",
  feeBps: "Service fee (bps)",
  feeBeneficiary: "Fee beneficiary",
  applyDelaySecs: "Apply delay (seconds)",
};

function CreatedHeader({ dao }: { dao: CreatedDao }) {
  return (
    <header className="border-b bg-card">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-3 px-6 py-5">
        <div className="flex items-start gap-3">
          <Landmark className="mt-0.5 size-5 text-muted-foreground" />
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-base font-semibold">
                Treasury <span className="font-mono text-sm">{dao.id}</span>
              </h1>
              <Badge variant="accepted" className="gap-1 font-normal">
                <CircleCheck className="size-3" />
                created here — a real deployment on {dao.network.length > 0 ? dao.network : "the service's network"}
              </Badge>
              {dao.network.length > 0 ? (
                <Badge variant="outline" className="font-normal">
                  {dao.network}
                </Badge>
              ) : null}
            </div>
            <p className="font-mono text-xs break-all text-muted-foreground">tx {dao.txId}</p>
            <p className="max-w-3xl text-sm text-muted-foreground">
              Deployed from this browser through the deployment service. Everything on this page came
              from that deployment's response — no number here is hand-written and nothing is read
              from the mock.
            </p>
          </div>
        </div>
      </div>
    </header>
  );
}

/** A parameter value, printed as the service sent it. */
function ParamValue({ name, value }: { name: string; value: unknown }) {
  if (name === "assets" && Array.isArray(value)) {
    return (
      <ul className="flex flex-col gap-1">
        {value.map((entry, i) => {
          const record =
            typeof entry === "object" && entry !== null && !Array.isArray(entry)
              ? (entry as Record<string, unknown>)
              : null;
          return (
            <li key={i} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-mono break-all">
                {record !== null ? asText(record.unit) : asText(entry)}
              </span>
              <span className="text-muted-foreground">
                cap {record !== null ? asText(record.cap) : "—"}
              </span>
            </li>
          );
        })}
      </ul>
    );
  }
  if (Array.isArray(value)) {
    return (
      <ul className="flex flex-col gap-1">
        {value.map((entry, i) => (
          <li key={i} className="font-mono break-all">
            {asText(entry)}
          </li>
        ))}
      </ul>
    );
  }
  return <span className="font-mono break-all">{asText(value)}</span>;
}

function Parameters({ dao }: { dao: CreatedDao }) {
  const entries = Object.entries(dao.params);
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">What this treasury was deployed with</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {entries.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            The deployment returned no parameters. Nothing is shown in their place.
          </p>
        ) : (
          <dl className="flex flex-col divide-y rounded-lg border text-xs">
            {entries.map(([key, value]) => (
              <div key={key} className="flex flex-col gap-1 px-3 py-2">
                <dt className="text-muted-foreground">{paramLabels[key] ?? key}</dt>
                <dd className="flex flex-col gap-1">
                  <ParamValue name={key} value={value} />
                </dd>
              </div>
            ))}
          </dl>
        )}
        <p className="text-xs text-muted-foreground">
          These are the parameters this deployment was made with, as the service reported them. A
          bound is fixed at deployment — changing one is a governed permission update, never a datum
          edit.
        </p>
      </CardContent>
    </Card>
  );
}

function Roles({ dao }: { dao: CreatedDao }) {
  const threshold = asNumber(dao.params.threshold);
  const operators = asList(dao.params.operators);
  const feeBps = asNumber(dao.params.feeBps);
  const beneficiary = dao.params.feeBeneficiary;
  const applyDelay = asNumber(dao.params.applyDelaySecs);

  return (
    <Card className="gap-5">
      <CardHeader>
        <CardTitle className="text-base">Who can do what</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5 text-sm">
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <Users className="size-4 text-muted-foreground" />
            <span className="font-medium">
              {operators.length > 0
                ? `Operators — ${threshold ?? "M"} of ${operators.length}`
                : "Operators"}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {operators.length > 0
              ? `Every spend needs at least ${threshold ?? "M"} of ${operators.length} signatures, and only inside the bounds below.`
              : "The deployment did not report an operator set."}
          </p>
        </div>

        <Separator />

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <Coins className="size-4 text-muted-foreground" />
            <span className="font-medium">Service fee</span>
          </div>
          {feeBps === undefined ? (
            <p className="text-xs text-muted-foreground">
              The deployment did not report a fee rate.
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {feeBps} bps of what actually moves, payable only to{" "}
              <span className="font-mono">{asText(beneficiary) || "the reported beneficiary"}</span>.
            </p>
          )}
        </div>

        <Separator />

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <KeyRound className="size-4 text-muted-foreground" />
            <span className="font-medium">Apply delay</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {applyDelay === undefined
              ? "An apply delay was not reported."
              : `${applyDelay} seconds between a bounds change being approved and taking effect — the deployment floor is enforced on-chain, so a proposal cannot shorten it.`}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

export function CreatedDaoDetail({ dao }: { dao: CreatedDao }) {
  return (
    <Shell header={<CreatedHeader dao={dao} />}>
      <div className="flex flex-col gap-6">
        <Link
          to="/"
          className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          All DAOs
        </Link>

        <TreasuryActions daoId={dao.id} />

        <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
          <section className="flex flex-col gap-4">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-lg font-semibold">Proposals</h2>
            </div>

            <Card className="gap-3">
              <CardHeader className="gap-3 border-b bg-muted/30 py-4">
                <div className="flex items-start gap-3">
                  <FileText className="mt-0.5 size-4 text-muted-foreground" />
                  <div className="flex flex-col gap-1">
                    <h3 className="font-semibold leading-tight">
                      Nothing has been proposed on this treasury yet
                    </h3>
                    <p className="max-w-3xl text-sm text-muted-foreground">
                      A treasury created here starts empty: it has no proposals to show and no
                      spending history. This page shows the deployment record instead — the tx id, the
                      addresses and the parameters below — and no proposal is read or invented for it.
                    </p>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="flex flex-col gap-2 py-4">
                <p className="text-sm text-muted-foreground">
                  Spend the treasury and its bounds answer; propose a change and the DAO votes on it.
                  Neither has happened for this one.
                </p>
              </CardContent>
            </Card>

            <Parameters dao={dao} />

            <p className="px-1 text-xs text-muted-foreground">
              This page is not a mock. It renders one deployment's own record, and it is the only place
              this site shows a treasury whose numbers came from a service rather than from
              <span className="font-mono"> src/mock/</span>.
            </p>
          </section>

          <aside className="flex flex-col gap-6">
            <DeploymentCard dao={dao} />
            <AddressesCard dao={dao} />
            <Roles dao={dao} />
          </aside>
        </div>
      </div>
    </Shell>
  );
}
