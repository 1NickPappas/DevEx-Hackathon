import { Link, useParams } from "react-router-dom";
import type { ReactNode } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Clock,
  Coins,
  Loader2,
  Scale,
  ShieldCheck,
  Users,
  XCircle,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Shell } from "@/components/shell";
import { DaoHeader } from "@/components/dao-header";
import { useDaoDirectory } from "@/lib/dao-directory";
import { DEPLOY_URL } from "@/lib/deploy-service";
import { CreatedDaoDetail } from "@/pages/created-dao";
import {
  epochUsage,
  findDao,
  isActive,
  proposalStageLabels,
  type Dao,
  type Proposal,
  type ProposalStage,
} from "@/mock/daos";
import { fmt } from "@/mock/treasury";

const stageVariant: Record<
  ProposalStage,
  "default" | "secondary" | "outline" | "accepted" | "refused" | "pending"
> = {
  voting: "default",
  tally: "pending",
  queued: "pending",
  executed: "accepted",
  cancelled: "outline",
  defeated: "refused",
};

function Tally({ tally, threshold }: { tally: NonNullable<Proposal["tally"]>; threshold?: number }) {
  const total = tally.yes + tally.no + tally.abstain;
  const share = (n: number) => (total === 0 ? 0 : (n / total) * 100);
  const marker = threshold && total > 0 ? Math.min(100, (threshold / total) * 100) : null;

  return (
    <div className="flex flex-col gap-2">
      <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-muted">
        <div className="flex h-full">
          <div className="h-full bg-emerald-500" style={{ width: `${share(tally.yes)}%` }} />
          <div className="h-full bg-rose-400" style={{ width: `${share(tally.no)}%` }} />
          <div
            className="h-full bg-muted-foreground/30"
            style={{ width: `${share(tally.abstain)}%` }}
          />
        </div>
        {marker !== null ? (
          <div
            className="absolute top-0 h-full w-px bg-foreground/70"
            style={{ left: `${marker}%` }}
            title="execute threshold"
          />
        ) : null}
      </div>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs">
        <span className="tabular-nums">
          <span className="font-medium text-emerald-700">yes {fmt(tally.yes)}</span>
          <span className="text-muted-foreground"> · no {fmt(tally.no)} · abstain {fmt(tally.abstain)}</span>
          <span className="text-muted-foreground"> {tally.unit}</span>
        </span>
        {threshold !== undefined ? (
          <span className="tabular-nums text-muted-foreground">
            {fmt(threshold)} {tally.unit} needed to execute
          </span>
        ) : null}
      </div>
    </div>
  );
}

function ProposalCard({ proposal }: { proposal: Proposal }) {
  const stage = proposal.stage;
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <CardHeader className="gap-3 border-b bg-muted/30 py-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{proposal.author}</span>
            <h3 className="font-semibold leading-tight">{proposal.title}</h3>
          </div>
          <Badge variant={stageVariant[stage]} className="shrink-0">
            {proposalStageLabels[stage]}
          </Badge>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">{proposal.summary}</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 py-4">
        {proposal.tally ? (
          <Tally tally={proposal.tally} threshold={proposal.threshold} />
        ) : null}
        {proposal.deadline ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock className="size-3.5" />
            {proposal.deadline}
          </p>
        ) : null}
        {proposal.resolvedAt || proposal.effect ? (
          <div className="flex flex-col gap-1">
            {proposal.resolvedAt ? (
              <p className="text-xs text-muted-foreground">{proposal.resolvedAt}</p>
            ) : null}
            {proposal.effect ? (
              <p className="text-sm leading-relaxed text-muted-foreground">{proposal.effect}</p>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Roles({ dao }: { dao: Dao }) {
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">Who can do what</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5 text-sm">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Users className="size-4 text-muted-foreground" />
            <span className="font-medium">
              Operators — {dao.operators.threshold} of {dao.operators.total}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {dao.operators.label}. Every spend needs at least {dao.operators.threshold} of{" "}
            {dao.operators.total} signatures, and only inside the bounds.
          </p>
          <ul className="flex flex-col divide-y rounded-lg border text-xs">
            {dao.operators.members.map((m) => (
              <li key={m.credential} className="flex items-center justify-between gap-3 px-3 py-2">
                <span>{m.label}</span>
                <span className="font-mono text-muted-foreground">{m.credential}</span>
              </li>
            ))}
          </ul>
        </div>

        <Separator />

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <Coins className="size-4 text-muted-foreground" />
            <span className="font-medium">Service-fee beneficiary</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {dao.feeTerms.beneficiary.label} ·{" "}
            <span className="font-mono">{dao.feeTerms.beneficiary.credential}</span>
          </p>
          <p className="text-xs text-muted-foreground">
            Paid at {dao.feeTerms.rateBps} bps — {dao.feeTerms.rateLabel} — and only to this
            credential. A fee anywhere else is refused on-chain.
          </p>
        </div>

        <Separator />

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <Scale className="size-4 text-muted-foreground" />
            <span className="font-medium">Who may change the bounds</span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            The token-holder DAO. The operator M-of-N config and the fee terms live in a settings
            UTxO and change only through <span className="text-foreground">Propose → apply delay →
            Apply</span> ({dao.settings.applyDelayLabel}). The spending bounds — the allow-lists and
            the epoch caps — are per-instance parameters, so raising one registers a new script and
            deregisters the old, through the wallet's governed permission update, which the DAO
            authorises too. Operators are bounded executors, not administrators.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <ShieldCheck className="size-4 text-muted-foreground" />
            <span className="font-medium">Who may close the wallet</span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            The DAO, not a key: the wallet's admin is a script that forwards to the DAO's
            authorisation.
          </p>
        </div>

        <Separator />

        <div className="flex flex-col gap-1.5">
          <span className="font-medium">Staking</span>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {dao.stake.note}. The card reads{" "}
            <span className="font-medium text-foreground">{dao.stake.status}</span> until the
            off-chain mint lands.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

function Treasury({ dao }: { dao: Dao }) {
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">Treasury and bounds</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5 text-sm">
        <div className="flex flex-col gap-3">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            This epoch's spend against the caps
          </span>
          {["ADA", ...dao.bounds.assets.filter((a) => a !== "ADA")].map((asset) => {
            const cap =
              asset === "ADA" ? dao.bounds.adaEpochCap : dao.bounds.assetEpochCaps[asset] ?? 0;
            const spent =
              asset === "ADA" ? dao.epoch.spentAda : dao.epoch.spentByAsset[asset] ?? 0;
            return (
              <div key={asset} className="flex flex-col gap-1.5">
                <div className="flex items-baseline justify-between text-xs">
                  <span>{asset}</span>
                  <span className="tabular-nums text-muted-foreground">
                    {fmt(spent)} / {fmt(cap)}
                  </span>
                </div>
                <Progress value={epochUsage(dao, asset)} className="h-1.5" />
              </div>
            );
          })}
        </div>

        <Separator />

        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Recipient allow-list
          </span>
          <ul className="flex flex-col divide-y rounded-lg border text-xs">
            {dao.bounds.recipients.map((r) => (
              <li key={`${r.kind}-${r.label}`} className="flex flex-col gap-0.5 px-3 py-2">
                <div className="flex items-center justify-between gap-3">
                  <span>{r.label}</span>
                  <Badge variant="outline" className="font-normal">
                    {r.kind}
                  </Badge>
                </div>
                <span className="text-muted-foreground">{r.note}</span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            A spend must pay one of these credentials, or the treasury itself. A signature floor
            cannot stop a majority that turns hostile; a credential list can. The list names
            credentials — wiring the liquidity adapter to these venues is future work.
          </p>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Asset allow-list
          </span>
          <div className="flex flex-wrap gap-1.5">
            {dao.bounds.assets.map((a) => (
              <Badge key={a} variant="secondary" className="font-normal">
                {a}
              </Badge>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            Only these assets may leave the treasury.
          </p>
        </div>

        {dao.settings.queued ? (
          <>
            <Separator />
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Queued behind the timelock
              </span>
              <p>{dao.settings.queued.what}</p>
              <p className="text-xs text-muted-foreground">{dao.settings.queued.appliesAt}</p>
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}

function NotFound({ note }: { note?: ReactNode }) {
  return (
    <Shell
      header={
        <header className="border-b bg-card">
          <div className="mx-auto flex max-w-[1400px] items-center gap-2 px-6 py-5">
            <XCircle className="size-5 text-muted-foreground" />
            <h1 className="text-base font-semibold">No such DAO</h1>
          </div>
        </header>
      }
    >
      <div className="flex max-w-xl flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          This mock ships four DAOs. Pick one from the list, or create a new configuration.
        </p>
        {note}
        <Link to="/" className="flex items-center gap-1.5 text-sm font-medium hover:underline">
          <ArrowLeft className="size-4" />
          Back to the DAOs
        </Link>
      </div>
    </Shell>
  );
}

/** One of the DAOs this site ships: Project X, or an illustrative treasury. */
function MockDaoDetail({ dao }: { dao: Dao }) {
  const active = dao.proposals.filter(isActive);
  const history = dao.proposals.filter((p) => !isActive(p));

  return (
    <Shell header={<DaoHeader dao={dao} />}>
      <div className="flex flex-col gap-6">
        <Link
          to="/"
          className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          All DAOs
        </Link>

        <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
          <section className="flex flex-col gap-4">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-lg font-semibold">Proposals</h2>
              <span className="text-sm text-muted-foreground">
                {active.length} live · {history.length} resolved
              </span>
            </div>

            {active.map((p) => (
              <ProposalCard key={p.id} proposal={p} />
            ))}

            {history.length > 0 ? (
              <div className="mt-2 flex flex-col gap-3">
                <h3 className="text-sm font-medium text-muted-foreground">History</h3>
                <div className="flex flex-col divide-y rounded-lg border bg-card">
                  {history.map((p) => (
                    <div key={p.id} className="flex flex-wrap items-start gap-3 p-4">
                      <div className="flex min-w-[220px] flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{p.title}</span>
                          <Badge variant={stageVariant[p.stage]} className="font-normal">
                            {proposalStageLabels[p.stage]}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">{p.summary}</p>
                        {p.effect ? (
                          <p className="text-xs text-muted-foreground">{p.effect}</p>
                        ) : null}
                      </div>
                      {p.resolvedAt ? (
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {p.resolvedAt}
                        </span>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <p className="px-1 text-xs text-muted-foreground">
              Every verdict this platform renders corresponds to an accept/refuse pair our contracts
              assert — a real transaction on a Yaci devnet where a flow covers it, an{" "}
              <span className="font-mono">aiken check</span> case otherwise.
            </p>
          </section>

          <aside className="flex flex-col gap-6">
            <Roles dao={dao} />
            <Treasury dao={dao} />

            {dao.kind === "real" ? (
              <Card className="gap-3">
                <CardHeader>
                  <CardTitle className="text-base">The control room</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <p className="text-sm text-muted-foreground">
                    The scenario rail for this deployment: one accepted spend, then every way it gets
                    refused — each card naming the flow or test that asserts it.
                  </p>
                  <Link
                    to="/control-room"
                    className="flex w-fit items-center gap-1.5 text-sm font-medium hover:underline"
                  >
                    Open the control room
                    <ArrowRight className="size-4" />
                  </Link>
                </CardContent>
              </Card>
            ) : (
              <Card className="gap-3">
                <CardContent className="pt-6 text-xs text-muted-foreground">
                  The control room covers the live deployment only, so an illustrative treasury has
                  no rail of its own.
                </CardContent>
              </Card>
            )}
          </aside>
        </div>
      </div>
    </Shell>
  );
}

/** The directory is still being read, so a non-mock id cannot be resolved yet. */
function DirectoryLookup({ id }: { id: string | undefined }) {
  return (
    <Shell
      header={
        <header className="border-b bg-card">
          <div className="mx-auto flex max-w-[1400px] items-center gap-2 px-6 py-5">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
            <h1 className="text-base font-semibold">Looking up {id}…</h1>
          </div>
        </header>
      }
    >
      <p className="max-w-xl text-sm text-muted-foreground">
        This id is not one of the DAOs this site ships, so it is being looked up in the deployment
        service's directory at <span className="font-mono text-xs">{DEPLOY_URL}</span>.
      </p>
    </Shell>
  );
}

/**
 * One page, three sources, never mixed: the DAOs this site ships (mock), the
 * deployments the service reports (real, rendered from its own response), and —
 * when that service cannot be reached — that fact, rather than an invented DAO.
 */
export function DaoDetail() {
  const { id } = useParams();
  const directory = useDaoDirectory();
  const dao = id ? findDao(id) : undefined;

  if (dao) return <MockDaoDetail dao={dao} />;

  if (directory.state.status === "loading") return <DirectoryLookup id={id} />;

  if (directory.state.status === "ready") {
    const created = directory.state.daos.find((d) => d.id === id);
    if (created) return <CreatedDaoDetail dao={created} />;
    return <NotFound />;
  }

  return (
    <NotFound
      note={
        <p className="text-sm text-amber-900">
          This id may belong to a treasury created here, but that cannot be checked either: the
          deployment service at <span className="font-mono text-xs">{DEPLOY_URL}</span> could not be
          reached ({directory.state.message}). Only the DAOs this site ships can be shown right now.
        </p>
      }
    />
  );
}
