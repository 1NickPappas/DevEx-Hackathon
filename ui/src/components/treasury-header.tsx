import { Landmark, ShieldCheck, Users } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { adaEpochUsage, fmt, treasury } from "@/mock/treasury";

export function TreasuryHeader() {
  const usage = adaEpochUsage();

  return (
    <header className="border-b bg-card">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-5 px-6 py-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <Landmark className="mt-0.5 size-5 text-muted-foreground" />
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-base font-semibold">{treasury.label}</h1>
                <Badge variant="outline" className="font-normal">
                  mock — sample data, no chain, nothing signed
                </Badge>
              </div>
              <p className="font-mono text-xs text-muted-foreground">{treasury.address}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="gap-1 font-normal">
              <Users className="size-3" />
              {treasury.operators.threshold} of {treasury.operators.total} operators
            </Badge>
            <Badge variant="secondary" className="gap-1 font-normal">
              <ShieldCheck className="size-3" />
              bounds enforced on-chain
            </Badge>
            <Badge
              variant={treasury.stake.status === "delegated" ? "accepted" : "pending"}
              className="font-normal"
            >
              stake credential: {treasury.stake.status}
            </Badge>
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
          <div className="flex flex-wrap gap-6">
            {treasury.balance.map((b) => (
              <div key={b.asset} className="flex flex-col">
                <span className="text-xs text-muted-foreground">{b.asset}</span>
                <span className="text-lg font-semibold tabular-nums">{fmt(b.amount)}</span>
              </div>
            ))}
          </div>

          <div className="min-w-[260px] flex-1">
            <div className="flex items-baseline justify-between text-xs">
              <span className="text-muted-foreground">
                epoch {treasury.epoch.number} — ADA spent
              </span>
              <span className="tabular-nums">
                {fmt(treasury.epoch.spentAda)} / {fmt(treasury.bounds.adaEpochCap)}
              </span>
            </div>
            <Progress value={usage} className="mt-2 h-2" />
            <p className="mt-2 text-xs text-muted-foreground">
              A per-epoch cap, not a per-transaction one: the ceiling applies to everything the
              committee moves between two epoch boundaries.
            </p>
          </div>
        </div>
      </div>
    </header>
  );
}
