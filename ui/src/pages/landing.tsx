import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  CircleCheck,
  Coins,
  Landmark,
  Loader2,
  Scale,
  ShieldCheck,
  Users,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Shell } from "@/components/shell";
import { useDaoDirectory, type DirectoryState } from "@/lib/dao-directory";
import {
  asList,
  asNumber,
  DEPLOY_URL,
  type CreatedDao,
} from "@/lib/deploy-service";
import { daos, isActive, type Dao } from "@/mock/daos";
import { fmt } from "@/mock/treasury";

const principles = [
  {
    icon: Scale,
    title: "The community sets the bounds",
    body: "Token holders govern the recipient allow-list, the per-epoch caps, the asset allow-list and the service-fee terms. Every one of them is enforced on-chain, and none can change instantly — a change queues behind a mandatory apply delay.",
  },
  {
    icon: Users,
    title: "Elected operators move the money",
    body: "An M-of-N committee (or a bot) executes rebalances without a per-action vote and without ever holding custody. Below the signature floor, nothing moves.",
  },
  {
    icon: ShieldCheck,
    title: "Every spend is bounded",
    body: "Value may leave only to an approved credential or back to the treasury, only in an allow-listed asset, and only under the epoch's cap. The bounds are delegated restriction scripts, so no spend can skip one.",
  },
  {
    icon: Coins,
    title: "A governed service fee",
    body: "The operator is paid a share of what the treasury actually moves, capped and payable only to the approved beneficiary — so the community can prove what the operator can take.",
  },
];

function LandingHeader() {
  return (
    <header className="border-b bg-card">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-5 px-6 py-10">
        <div className="flex flex-wrap items-center gap-2">
          <Landmark className="size-5 text-muted-foreground" />
          <span className="text-sm font-medium">Bounded treasury</span>
          <Badge variant="outline" className="font-normal">
            sample data — the mock is hand-written; a DAO you deploy here is real and labelled
          </Badge>
        </div>
        <h1 className="max-w-3xl text-3xl font-semibold tracking-tight">
          A community-owned treasury. The community sets the bounds; elected operators move money
          inside them.
        </h1>
        <p className="max-w-3xl text-muted-foreground">
          The treasury is one on-chain wallet holding ADA and native tokens. Token holders govern the
          bounds — who may be paid, how much per epoch, in which assets, and what the operator may
          charge — and an elected M-of-N committee executes rebalances inside them, with no custody
          and no per-action vote.
        </p>
        <div className="flex flex-wrap gap-3">
          <Button asChild>
            <Link to="/dao/new">
              Create a DAO
              <ArrowRight />
            </Link>
          </Button>
          <Button variant="outline" asChild>
            <Link to="/control-room">Open the control room</Link>
          </Button>
        </div>
        <p className="text-sm text-muted-foreground">
          Never touched a blockchain?{" "}
          <Link to="/docs" className="font-medium text-foreground underline underline-offset-4">
            Read the guide
          </Link>{" "}
          — eight short pages, plain words.
        </p>
      </div>
    </header>
  );
}

/**
 * A treasury this site ships: Project X (this repository's real deployment,
 * mocked here) or one of the clearly-labelled illustrative ones.
 */
function MockRow({ dao }: { dao: Dao }) {
  const active = dao.proposals.filter(isActive).length;
  return (
    <Link
      to={`/dao/${dao.id}`}
      className="group flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card p-4 transition-colors hover:bg-muted/50"
    >
      <div className="flex min-w-[240px] flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-medium group-hover:underline">{dao.name}</h3>
          {dao.kind === "real" ? (
            <Badge variant="secondary" className="font-normal">
              live deployment
            </Badge>
          ) : (
            <Badge variant="outline" className="font-normal">
              illustrative
            </Badge>
          )}
        </div>
        <p className="text-sm text-muted-foreground">{dao.tagline}</p>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="flex flex-col">
          <span className="text-xs text-muted-foreground">holds</span>
          <span className="text-sm tabular-nums">
            {fmt(dao.assets[0].amount)} {dao.assets[0].asset}
            {dao.assets.length > 1 ? ` +${dao.assets.length - 1}` : ""}
          </span>
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-muted-foreground">operators</span>
          <span className="text-sm tabular-nums">
            {dao.operators.threshold} of {dao.operators.total}
          </span>
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-muted-foreground">active proposals</span>
          <span className="text-sm tabular-nums">{active}</span>
        </div>
        <ArrowRight className="size-4 text-muted-foreground" />
      </div>
    </Link>
  );
}

/**
 * A treasury the deployment service created from this browser. Its numbers are
 * the deployment's own — read from the service's response, never from the mock —
 * and the row says so instead of borrowing a mock field it does not have (the
 * deployment reports no balance).
 */
function CreatedRow({ dao }: { dao: CreatedDao }) {
  const threshold = asNumber(dao.params.threshold);
  const operators = asList(dao.params.operators);
  const feeBps = asNumber(dao.params.feeBps);
  const adaCap = asNumber(dao.params.adaCap);

  return (
    <Link
      to={`/dao/${dao.id}`}
      className="group flex flex-wrap items-center justify-between gap-4 rounded-lg border border-emerald-200 bg-emerald-50/30 p-4 transition-colors hover:bg-emerald-50/60"
    >
      <div className="flex min-w-[240px] flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-medium group-hover:underline">
            Treasury <span className="font-mono text-sm">{dao.id}</span>
          </h3>
          <Badge variant="accepted" className="gap-1 font-normal">
            <CircleCheck className="size-3" />
            created here — real deployment
          </Badge>
          {dao.network.length > 0 ? (
            <Badge variant="outline" className="font-normal">
              {dao.network}
            </Badge>
          ) : null}
        </div>
        <p className="text-sm text-muted-foreground">
          Deployed to {dao.network.length > 0 ? dao.network : "the service's network"} from this
          browser; every number here comes from that deployment's response.
        </p>
        <p className="font-mono text-xs break-all text-muted-foreground">tx {dao.txId}</p>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        {operators.length > 0 ? (
          <div className="flex flex-col">
            <span className="text-xs text-muted-foreground">operators</span>
            <span className="text-sm tabular-nums">
              {threshold ?? "M"} of {operators.length}
            </span>
          </div>
        ) : null}
        {adaCap !== undefined ? (
          <div className="flex flex-col">
            <span className="text-xs text-muted-foreground">ADA epoch cap (lovelace)</span>
            <span className="text-sm tabular-nums">{fmt(adaCap)}</span>
          </div>
        ) : null}
        {feeBps !== undefined ? (
          <div className="flex flex-col">
            <span className="text-xs text-muted-foreground">service fee</span>
            <span className="text-sm tabular-nums">{feeBps} bps</span>
          </div>
        ) : null}
        <ArrowRight className="size-4 text-muted-foreground" />
      </div>
    </Link>
  );
}

/**
 * The deployment service's own state, on the page: what it is being asked, what it
 * answered, or that it could not be reached — never a row in its place.
 */
function DirectoryNote({ state }: { state: DirectoryState }) {
  if (state.status === "loading") {
    return (
      <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        Asking the deployment service at <span className="font-mono">{DEPLOY_URL}</span> which
        treasuries have been created here…
      </p>
    );
  }
  if (state.status === "unreachable") {
    return (
      <div className="flex flex-col gap-1 rounded-lg border border-amber-200 bg-amber-50/50 px-3 py-2">
        <Badge variant="pending" className="w-fit gap-1 font-normal">
          <AlertTriangle className="size-3" />
          created treasuries could not be listed
        </Badge>
        <p className="text-xs text-amber-900">
          The deployment service at <span className="font-mono">{DEPLOY_URL}</span> could not be
          reached: {state.message}. The entries below are the ones this site ships — nothing is
          invented to fill the gap.
        </p>
      </div>
    );
  }
  if (state.daos.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        The deployment service at <span className="font-mono">{DEPLOY_URL}</span> reports no created
        treasury yet — nothing has been deployed through it.
      </p>
    );
  }
  return null;
}

export function Landing() {
  const { state } = useDaoDirectory();
  const created =
    state.status === "ready"
      ? [...state.daos].sort((a, b) => {
          const ta = Date.parse(a.createdAt);
          const tb = Date.parse(b.createdAt);
          if (Number.isNaN(ta) || Number.isNaN(tb)) return 0;
          return tb - ta;
        })
      : [];

  return (
    <Shell header={<LandingHeader />}>
      <div className="flex flex-col gap-8">
        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">How a treasury is bounded</h2>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {principles.map((p) => (
              <Card key={p.title} className="gap-3">
                <CardHeader>
                  <p.icon className="size-4 text-muted-foreground" />
                  <CardTitle className="text-base">{p.title}</CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-sm leading-relaxed text-muted-foreground">{p.body}</p>
                </CardContent>
              </Card>
            ))}
          </div>
        </section>

        <section className="flex flex-col gap-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-lg font-semibold">DAOs on the platform</h2>
          </div>
          <p className="max-w-3xl text-sm text-muted-foreground">
            Project X is this repository's real deployment on the local test network. The illustrative
            treasuries are hand-written examples — sample data, no chain, nothing signed. A treasury
            labelled <span className="font-medium text-foreground">created here</span> was deployed by
            this browser through the deployment service, to whatever network that service is pointed
            at (it names it on each row), and every number of its own comes from that deployment's
            response.
          </p>
          <DirectoryNote state={state} />
          <div className="flex flex-col gap-3">
            {created.map((dao) => (
              <CreatedRow key={dao.id} dao={dao} />
            ))}
            {daos.map((dao) => (
              <MockRow key={dao.id} dao={dao} />
            ))}
          </div>
        </section>
      </div>
    </Shell>
  );
}
