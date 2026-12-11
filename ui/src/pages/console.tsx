import { useState } from "react";
import { ChevronLeft, ChevronRight, PlayCircle, RotateCcw } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { VerdictCard } from "@/components/verdict-card";
import { cn } from "@/lib/utils";
import { groupLabels, scenarios, tour, type Group, type Scenario } from "@/mock/scenarios";

const groups = Object.keys(groupLabels) as Group[];

export function Console() {
  const [selectedId, setSelectedId] = useState<string>(scenarios[0].id);
  const [tourStep, setTourStep] = useState<number | null>(null);

  const selected: Scenario =
    scenarios.find((s) => s.id === selectedId) ?? scenarios[0];
  const onTour = tourStep !== null;

  function pick(id: string) {
    setSelectedId(id);
    setTourStep(null);
  }

  function step(delta: number) {
    if (tourStep === null) return;
    const next = Math.min(tour.length - 1, Math.max(0, tourStep + delta));
    setTourStep(next);
    setSelectedId(tour[next].id);
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
      <aside className="flex flex-col gap-4">
        <div className="flex flex-col gap-2 rounded-lg border bg-card p-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">Guided tour</h2>
            <Badge variant="outline" className="font-normal">
              {tour.length} steps
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            One accepted spend, then the ways it gets refused — including the two we found by
            running the flows on a real chain.
          </p>
          <div className="flex items-center gap-2">
            {onTour ? (
              <>
                <Button size="sm" variant="outline" onClick={() => step(-1)} disabled={tourStep === 0}>
                  <ChevronLeft />
                  Prev
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => step(1)}
                  disabled={tourStep === tour.length - 1}
                >
                  Next
                  <ChevronRight />
                </Button>
                <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                  {tourStep + 1} / {tour.length}
                </span>
              </>
            ) : (
              <Button
                size="sm"
                onClick={() => {
                  setTourStep(0);
                  setSelectedId(tour[0].id);
                }}
              >
                <PlayCircle />
                Start the tour
              </Button>
            )}
          </div>
          {onTour ? (
            <Button size="sm" variant="ghost" onClick={() => setTourStep(null)} className="justify-start">
              <RotateCcw />
              Leave the tour
            </Button>
          ) : null}
        </div>

        <nav className="flex flex-col gap-4">
          {groups.map((group) => {
            const items = scenarios.filter((s) => s.group === group);
            if (items.length === 0) return null;
            return (
              <div key={group} className="flex flex-col gap-1">
                <h3 className="px-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {groupLabels[group]}
                </h3>
                {items.map((s) => (
                  <button
                    key={s.id}
                    onClick={() => pick(s.id)}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                      s.id === selected.id
                        ? "bg-secondary font-medium text-secondary-foreground"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        s.verdict === "accepted" ? "bg-emerald-500" : "bg-rose-500",
                      )}
                    />
                    <span className="truncate">{s.title}</span>
                  </button>
                ))}
              </div>
            );
          })}
        </nav>
      </aside>

      <section className="flex flex-col gap-4">
        <VerdictCard scenario={selected} />
        <p className="px-1 text-xs text-muted-foreground">
          Every card here mirrors an assertion our contracts make: a real transaction on a Yaci
          devnet where a flow covers it, an <span className="font-mono">aiken check</span> case
          otherwise. The{" "}
          <span className="font-medium text-foreground">Evidence</span> tab explains what each layer
          can and cannot see.
        </p>
      </section>
    </div>
  );
}
