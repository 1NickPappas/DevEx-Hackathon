import { Link, useParams } from "react-router-dom";
import { useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CircleCheck,
  Clock,
  Coins,
  Landmark,
  Loader2,
  Scale,
  ShieldCheck,
  Users,
  XCircle,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Shell } from "@/components/shell";
import { DaoHeader } from "@/components/dao-header";
import { TreasuryActions } from "@/components/treasury-actions";
import { WalletActions } from "@/components/wallet-actions";
import { CHAIN_URL } from "@/lib/chain";
import { useDaoDirectory } from "@/lib/dao-directory";
import type { ChainDao } from "@/lib/dao-read";
import { preferredCip30Wallet, truncateAddress } from "@/lib/devnet";
import { demoKeysConfigured, submitRebalance, type SubmitOutcome } from "@/lib/submit";
import { useCip30Wallets, useWallet } from "@/lib/wallet-context";
import { signWithCip30Wallet, walletMessage } from "@/lib/wallet-sign";
import { DEPLOY_CONFIGURED, DEPLOY_URL } from "@/lib/deploy-service";
import type { SpendCase } from "@/lib/spend";
import { runCase, signAndAsk, type CaseOutcome } from "@/lib/spend-context";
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
          // `whitespace-nowrap`: the figure and what it clears are one phrase -
          // split across two lines, the number reads as missing.
          <span className="whitespace-nowrap tabular-nums text-muted-foreground">
            <span className="font-medium text-foreground">{fmt(threshold)}</span> {tally.unit}{" "}
            needed to execute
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
            credentials; a venue on it is also held to the position rule below.
          </p>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            DeFi positions
          </span>
          {dao.positions?.length ? (
            <ul className="flex flex-col gap-2">
              {dao.positions.map((position) => (
                <li
                  key={`${position.venue}-${position.asset.label}`}
                  className="flex flex-col gap-1.5 rounded-lg border p-3 text-xs"
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-medium">{position.venue}</span>
                    <Badge variant="outline" className="font-normal">
                      {position.kind === "Dex" ? "DEX pool" : "Lending market"}
                    </Badge>
                  </div>
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="text-muted-foreground">{position.asset.label}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {fmt(position.asset.amount)} · opened {position.openedAt}
                    </span>
                  </div>
                  <ul className="flex flex-col gap-1 pt-1">
                    {position.interactions.map((interaction) => (
                      <li key={interaction.what} className="flex flex-col gap-0.5">
                        <span>{interaction.what}</span>
                        <span className="text-muted-foreground">{interaction.bound}</span>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">
              No DeFi positions. Value only reaches a venue the community listed, and only with
              that venue&rsquo;s position coming back to the adapter — so this treasury either
              holds positions it can account for, or it holds nothing.
            </p>
          )}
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

function NotFound({ note, directoryRead }: { note?: ReactNode; directoryRead: boolean }) {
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
          No DAO answers to this id: not one this site ships
          {directoryRead ? ", not one the chain's directory holds" : ""}
          {DEPLOY_CONFIGURED ? ", and not one the deployment service reports" : ""}. Pick one from
          the list, or create a new configuration.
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

/**
 * The body both a shipped DAO and a chain-read DAO render: the proposals, then
 * the roles and bounds beside them. Only the header and the bounds card differ —
 * a shipped treasury has hand-written caps, a chain treasury has the bounds' own
 * on-chain state.
 */
function DaoBody({ dao, boundsCard, controlRoom }: { dao: Dao; boundsCard: ReactNode; controlRoom: boolean }) {
  const active = dao.proposals.filter(isActive);
  const history = dao.proposals.filter((p) => !isActive(p));

  return (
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

          {active.length === 0 && history.length === 0 ? (
            <p className="rounded-lg border bg-card p-4 text-xs text-muted-foreground">
              No proposal is live under this DAO's proposal policy right now.
            </p>
          ) : null}

          <p className="px-1 text-xs text-muted-foreground">
            Every verdict this platform renders corresponds to an accept/refuse pair our contracts
            assert — a real transaction on a Yaci devnet where a flow covers it, an{" "}
            <span className="font-mono">aiken check</span> case otherwise.
          </p>
        </section>

        <aside className="flex flex-col gap-6">
          <Roles dao={dao} />
          {boundsCard}

          {controlRoom ? (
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
          ) : null}
        </aside>
      </div>
    </div>
  );
}

/** One of the DAOs this site ships: Project X, or an illustrative treasury. */
function MockDaoDetail({ dao }: { dao: Dao }) {
  return (
    <Shell header={<DaoHeader dao={dao} />}>
      <DaoBody dao={dao} boundsCard={<Treasury dao={dao} />} controlRoom={dao.kind === "real"} />
    </Shell>
  );
}

/** The header of a chain-read DAO: the treasury's own address and balance. */
function ChainHeader({ dao }: { dao: ChainDao }) {
  return (
    <header className="border-b bg-card">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-5 px-6 py-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <Landmark className="mt-0.5 size-5 text-muted-foreground" />
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-base font-semibold">{dao.name}</h1>
                <Badge variant="accepted" className="gap-1 font-normal">
                  <CircleCheck className="size-3" />
                  read from the chain
                </Badge>
                <Badge variant="outline" className="font-normal">
                  no backend — <span className="font-mono">{CHAIN_URL}</span>
                </Badge>
              </div>
              <p className="font-mono text-xs break-all text-muted-foreground">
                {dao.address.length > 0 ? dao.address : "no treasury address found on this chain"}
              </p>
              <p className="text-sm text-muted-foreground">{dao.tagline}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="gap-1 font-normal">
              <Users className="size-3" />
              {dao.operators.threshold} of {dao.operators.total} operators
            </Badge>
            <Badge variant="secondary" className="gap-1 font-normal">
              <ShieldCheck className="size-3" />
              {dao.chain.bounds.length} bounds on the wallet
            </Badge>
            <Badge
              variant={dao.stake.status === "delegated" ? "accepted" : "pending"}
              className="font-normal"
            >
              stake credential: {dao.stake.status}
            </Badge>
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
          <div className="flex flex-wrap gap-6">
            {dao.assets.map((b) => (
              <div key={b.asset} className="flex flex-col">
                <span className="text-xs text-muted-foreground">{b.asset}</span>
                <span className="text-lg font-semibold tabular-nums">{fmt(b.amount)}</span>
              </div>
            ))}
          </div>

          <div className="flex flex-col">
            <span className="text-xs text-muted-foreground">
              this period's ADA spend, from the wallet datum
            </span>
            <span className="text-lg font-semibold tabular-nums">{fmt(dao.epoch.spentAda)}</span>
            {dao.epoch.number > 0 ? (
              <span className="text-xs text-muted-foreground">
                period ends {new Date(dao.epoch.number).toISOString()}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </header>
  );
}

/**
 * The bounds card for a chain-read DAO. It shows exactly what the chain carries:
 * the bound's hash, the deployment's word for it, and — for a per-epoch cap —
 * the period it is charged to and what has moved through it. A cap's ceiling and
 * an allow-list's entries are script parameters, so they are named as absent
 * rather than rendered as a zero.
 */
function ChainTreasury({ dao }: { dao: ChainDao }) {
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">Bounds, as the wallet carries them</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        <p className="text-xs leading-relaxed text-muted-foreground">
          Every spend must run each of these delegated scripts. The wallet datum lists them by hash
          and holds each bound's mutable state; the deployment's own words for a hash come from the
          labels file. A ceiling and an allow-list are compiled into the bound script, so the datum
          stores the accumulator, not the limit.
        </p>

        {dao.chain.bounds.length === 0 ? (
          <p className="text-xs text-amber-900">
            No bound could be read from the wallet datum at this treasury.
          </p>
        ) : (
          <ul className="flex flex-col divide-y rounded-lg border text-xs">
            {dao.chain.bounds.map((b) => (
              <li key={b.scriptHash} className="flex flex-col gap-0.5 px-3 py-2">
                <div className="flex items-center justify-between gap-3">
                  <span>{b.label}</span>
                  <span className="font-mono text-muted-foreground">
                    {b.scriptHash.slice(0, 10)}…{b.scriptHash.slice(-4)}
                  </span>
                </div>
                {b.spent !== undefined ? (
                  <span className="text-muted-foreground">
                    spent {fmt(b.spent)} this period
                    {b.period !== undefined && b.period > 0
                      ? `, period ends ${new Date(b.period).toISOString()}`
                      : ", no period started yet"}
                  </span>
                ) : (
                  <span className="text-muted-foreground">stateless on this wallet</span>
                )}
              </li>
            ))}
          </ul>
        )}

        <Separator />

        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Staking
          </span>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {dao.stake.note}. The card reads{" "}
            <span className="font-medium text-foreground">{dao.stake.status}</span> from the
            treasury's own base address.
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

/** The four spends the panel puts to the ledger, in the panel's own words. */
const CASE_LABELS: Record<SpendCase, string> = {
  allowed: "A rebalance inside the caps",
  "over-cap": "A payment past the epoch cap",
  unapproved: "A payment to an address the deployment never listed",
  "below-floor": "A payment signed below the operator floor",
};

type AskState =
  | { status: "idle" }
  | { status: "asking"; kase: SpendCase }
  | { status: "done"; kase: SpendCase; outcome: CaseOutcome; signedBy?: string }
  | { status: "submitted"; outcome: SubmitOutcome };

/**
 * The ledger's own verdict on four spends of one treasury.
 *
 * Each case is built as a real transaction - the wallet's own script and every
 * bound witnessed by reference, one payout, the wallet's continuation datum - and
 * handed to the node's own evaluator, which runs the real scripts under the real
 * ledger rules and costs nothing. What is shown is what the node answered: the
 * scripts it ran, or the one that refused. Nothing here re-implements a rule, and
 * where the ledger cannot be asked the panel says that rather than answering
 * itself.
 */
function LedgerVerdicts({ dao }: { dao: ChainDao }) {
  const [state, setState] = useState<AskState>({ status: "idle" });
  /** Whether this build holds the demo's operator keys, so the fourth case can land. */
  const signs = demoKeysConfigured();
  /** The visitor's own wallet, when one is connected: the only other signer. */
  const connected = useWallet().state;
  const wallet = preferredCip30Wallet(useCip30Wallets());
  const walletKey = connected.status === "connected" && connected.read.via === "cip30" ? wallet?.key : undefined;

  const ask = async (kase: SpendCase) => {
    setState({ status: "asking", kase });
    if (kase === "allowed" && signs) {
      setState({ status: "submitted", outcome: await submitRebalance(dao) });
      return;
    }
    setState({ status: "done", kase, outcome: await runCase(dao, kase) });
  };

  /**
   * The visitor's wallet signs the same transaction, and the node is asked again
   * with that signature inside it: the answer is about their transaction, not
   * ours. A decline is reported as a decline.
   */
  const askSigned = async (kase: SpendCase) => {
    if (walletKey === undefined) return;
    setState({ status: "asking", kase });
    const outcome = await signAndAsk(dao, kase, async (tx: string) => {
      try {
        return await signWithCip30Wallet(walletKey, tx);
      } catch (err) {
        throw new Error(walletMessage(err));
      }
    });
    setState({ status: "done", kase, outcome, signedBy: connected.status === "connected" ? connected.read.address : undefined });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Scale className="size-4 text-muted-foreground" />
          Ask the ledger
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Each case is built as a real spend of this treasury and sent to the node's evaluator at{" "}
          <span className="font-mono text-xs">{CHAIN_URL}</span>. The answer is the ledger's own -
          the scripts it ran, or the one that refused - and nothing is signed unless you ask a
          wallet to sign it. The
          transaction is built against the chain as it stands now, so a wallet whose state moves
          between the read and the ask is reported as the ledger reports it.
        </p>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(CASE_LABELS) as SpendCase[]).map((kase) => (
            <Button
              key={kase}
              size="sm"
              variant="outline"
              disabled={state.status === "asking"}
              onClick={() => void ask(kase)}
            >
              {state.status === "asking" && state.kase === kase ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : null}
              {CASE_LABELS[kase]}
            </Button>
          ))}
        </div>
        {walletKey === undefined ? null : (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-muted-foreground">
              Your connected wallet ({wallet?.name ?? walletKey}) can sign an attempt: the node is
              then asked again with your signature inside the transaction, and it is that
              transaction - not ours - whose answer is shown. A key that is not on the committee is
              refused by whichever bound answers first.
            </p>
            <div className="flex flex-wrap gap-2">
              {(Object.keys(CASE_LABELS) as SpendCase[]).map((kase) => (
                <Button
                  key={kase}
                  size="sm"
                  variant="secondary"
                  disabled={state.status === "asking"}
                  onClick={() => void askSigned(kase)}
                >
                  {state.status === "asking" && state.kase === kase ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : null}
                  Sign with your wallet: {CASE_LABELS[kase]}
                </Button>
              ))}
            </div>
          </div>
        )}
        {signs ? (
        <p className="text-xs text-muted-foreground">
          The demo's operator keys are configured in this build (a local, opt-in mode - the deployed
          site ships no keys), so the in-bounds case is submitted: it is signed with them, sent, and
          the epoch counter is read back from the chain. The three refusals are never signed.
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          Nothing is signed in this browser: every case below is a transaction handed to the ledger's
          evaluator, and no key is in this build. Connect your own wallet above to sign an attempt.
        </p>
      )}
      {state.status === "done" && state.signedBy !== undefined ? (
        <p className="text-xs text-muted-foreground">
          Signed by the wallet you connected,{" "}
          <span className="font-mono">{truncateAddress(state.signedBy)}</span> - the verdict below is
          the node's answer to that signed transaction.
        </p>
      ) : null}
      {state.status === "done" ? <Verdict outcome={state.outcome} /> : null}
      {state.status === "submitted" ? <Submitted outcome={state.outcome} /> : null}
      </CardContent>
    </Card>
  );
}

/** What a submitted rebalance did, in the chain's own terms. */
function Submitted({ outcome }: { outcome: SubmitOutcome }) {
  if (outcome.kind === "submitted") {
    const moved = outcome.after.accSpend - outcome.before.accSpend;
    return (
      <div className="space-y-2 rounded-md border p-3 text-sm">
        <div className="flex items-center gap-2">
          <Badge variant="accepted">Landed</Badge>
          <span className="text-muted-foreground">
            {fmt(Number(moved) / 1_000_000)} ADA paid out of the treasury
          </span>
        </div>
        <ul className="space-y-1 text-xs text-muted-foreground">
          <li className="font-mono">
            tx {outcome.txHash}
            {outcome.block === null ? "" : ` in block ${outcome.block}`}
          </li>
          <li>
            this epoch's spend: {fmt(Number(outcome.before.accSpend) / 1_000_000)} ADA to{" "}
            {fmt(Number(outcome.after.accSpend) / 1_000_000)} ADA, read back from the wallet's own
            UTxO
          </li>
          <li>fee {fmt(Number(outcome.fee))} lovelace</li>
        </ul>
      </div>
    );
  }
  return (
    <div className="rounded-md border border-dashed p-3 text-sm">
      <p className="flex items-center gap-2 font-medium">
        <XCircle className="size-4 text-muted-foreground" />
        {outcome.kind === "refused" ? "The ledger refused it, so nothing was signed" : "Nothing was submitted"}
      </p>
      <p className="mt-1 text-muted-foreground">
        {outcome.kind === "unconfigured"
          ? "this build holds no operator keys"
          : outcome.kind === "refused"
            ? outcome.reason
            : outcome.reason}
      </p>
    </div>
  );
}

/** What the ledger said, in its own terms. */
function Verdict({ outcome }: { outcome: CaseOutcome }) {
  if (!outcome.ok) {
    return (
      <div className="flex flex-col gap-1 rounded-md border border-dashed p-3 text-sm">
        <span className="flex items-center gap-2 font-medium">
          <XCircle className="size-4 text-muted-foreground" />
          This spend could not be put to the ledger
        </span>
        <span className="text-muted-foreground">{outcome.reason}</span>
      </div>
    );
  }

  const { verdict } = outcome;
  if (verdict.kind === "unreachable") {
    return (
      <div className="flex flex-col gap-1 rounded-md border border-dashed p-3 text-sm">
        <span className="flex items-center gap-2 font-medium">
          <XCircle className="size-4 text-muted-foreground" />
          The ledger could not be asked
        </span>
        <span className="text-muted-foreground">{verdict.answer}</span>
      </div>
    );
  }

  const accepted = verdict.kind === "accepted";
  return (
    <div className="flex flex-col gap-2 rounded-md border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={accepted ? "accepted" : "refused"}>
          {accepted ? "The ledger accepted it" : "The ledger refused it"}
        </Badge>
        <span className="text-muted-foreground">{outcome.note}</span>
      </div>
      {accepted ? (
        <ul className="flex flex-col gap-1 text-muted-foreground">
          {verdict.budgets.map((budget) => (
            <li key={budget.pointer} className="font-mono text-xs">
              {budget.pointer} {budget.script} - memory {fmt(budget.memory)}, steps{" "}
              {fmt(budget.steps)}
            </li>
          ))}
        </ul>
      ) : (
        <ul className="flex flex-col gap-1">
          {verdict.failures.length === 0 ? (
            <li className="text-muted-foreground">
              The node refused the transaction without naming a script. Its own answer is below.
            </li>
          ) : (
            verdict.failures.map((failure) => (
              <li key={failure.pointer}>
                <span className="font-medium">{failure.script}</span>{" "}
                <span className="text-muted-foreground">
                  ({failure.pointer}) {failure.message}
                </span>
              </li>
            ))
          )}
        </ul>
      )}
      <details>
        <summary className="cursor-pointer text-xs text-muted-foreground">
          The node's own answer
        </summary>
        <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs">
          {verdict.answer}
        </pre>
      </details>
    </div>
  );
}

/** A DAO read from the chain, rendered from the chain's own answers. */
function ChainDaoDetail({ dao }: { dao: ChainDao }) {
  return (
    <Shell header={<ChainHeader dao={dao} />}>
      <div className="flex flex-col gap-6">
        {/* The published path: every step built and signed by the visitor's own
            wallet. The service-backed panel below renders only in a build that
            opted into the local service. */}
        {dao.address.length > 0 ? (
          <WalletActions
            handle={{ address: dao.address }}
            operators={dao.operators}
            chain={dao.chain}
          />
        ) : null}
        <TreasuryActions daoId={dao.id} />
        <DaoBody dao={dao} boundsCard={<ChainTreasury dao={dao} />} controlRoom={false} />
        <LedgerVerdicts dao={dao} />
      </div>
    </Shell>
  );
}

/** The directory is still being read, so an id that is not a mock cannot be resolved yet. */
function DirectoryLookup({ id, where }: { id: string | undefined; where: ReactNode }) {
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
        This id is not one of the DAOs this site ships, so it is being looked up {where}.
      </p>
    </Shell>
  );
}

/**
 * One page, three sources, never mixed: the DAOs this site ships (mock), the
 * DAOs read from the chain's directory, and the deployments the service reports
 * (rendered from its own response). When a source cannot be reached the page says
 * so rather than inventing a DAO.
 */
export function DaoDetail() {
  const { id } = useParams();
  const directory = useDaoDirectory();
  const dao = id ? findDao(id) : undefined;

  if (dao) return <MockDaoDetail dao={dao} />;

  const chainDao =
    directory.chain.status === "ready" ? directory.chain.daos.find((d) => d.id === id) : undefined;
  if (chainDao) return <ChainDaoDetail dao={chainDao} />;

  if (directory.chain.status === "loading" || directory.state.status === "loading") {
    return (
      <DirectoryLookup
        id={id}
        where={
          DEPLOY_CONFIGURED ? (
            <>
              in the chain's directory at <span className="font-mono text-xs">{CHAIN_URL}</span>, and
              in the deployment service's at <span className="font-mono text-xs">{DEPLOY_URL}</span>
            </>
          ) : (
            <>
              in the chain's directory at <span className="font-mono text-xs">{CHAIN_URL}</span>
            </>
          )
        }
      />
    );
  }

  const chainNote =
    directory.chain.status === "unreachable"
      ? `The chain's directory at ${CHAIN_URL} could not be read (${directory.chain.message}).`
      : directory.chain.status === "ready"
        ? `The chain's directory holds ${directory.chain.daos.length} readable ${
            directory.chain.daos.length === 1 ? "entry" : "entries"
          }, and none has this id.`
        : "";

  if (directory.state.status === "ready") {
    const created = directory.state.daos.find((d) => d.id === id);
    if (created) return <CreatedDaoDetail dao={created} />;
    return (
      <NotFound
        directoryRead={directory.chain.status === "ready"}
        note={<p className="text-sm text-amber-900">{chainNote}</p>}
      />
    );
  }

  // No service is part of this build: the only sources are the chain's directory
  // and the mock, and the note says which of those failed to hold this id.
  if (directory.state.status === "not-configured") {
    return (
      <NotFound
        directoryRead={directory.chain.status === "ready"}
        note={<p className="text-sm text-amber-900">{chainNote}</p>}
      />
    );
  }

  return (
    <NotFound
      directoryRead={directory.chain.status === "ready"}
      note={
        <p className="text-sm text-amber-900">
          This id may belong to a treasury created here, but that cannot be checked either: the
          deployment service at <span className="font-mono text-xs">{DEPLOY_URL}</span> could not be
          reached ({directory.state.message}). {chainNote} Only the DAOs this site ships can be
          shown right now.
        </p>
      }
    />
  );
}
