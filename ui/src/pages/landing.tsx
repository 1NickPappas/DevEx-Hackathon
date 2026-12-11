import { Link } from "react-router-dom";
import { ArrowRight, Coins, Landmark, Scale, ShieldCheck, Users } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Shell } from "@/components/shell";
import { daos, isActive } from "@/mock/daos";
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
            mock — sample data, no chain, nothing signed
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

export function Landing() {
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
            <p className="text-sm text-muted-foreground">
              One live deployment, then illustrative treasuries that show the same shape.
            </p>
          </div>
          <div className="flex flex-col gap-3">
            {daos.map((dao) => {
              const active = dao.proposals.filter(isActive).length;
              return (
                <Link
                  key={dao.id}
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
            })}
          </div>
        </section>
      </div>
    </Shell>
  );
}
