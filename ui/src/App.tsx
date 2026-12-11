import { NavLink, Route, Routes } from "react-router-dom";

import { TreasuryHeader } from "@/components/treasury-header";
import { Console } from "@/pages/console";
import { Evidence } from "@/pages/evidence";
import { cn } from "@/lib/utils";

const tabs = [
  { to: "/", label: "Control room" },
  { to: "/evidence", label: "Evidence" },
];

export default function App() {
  return (
    <div className="min-h-dvh bg-background">
      <TreasuryHeader />
      <nav className="border-b bg-card">
        <div className="mx-auto flex max-w-[1400px] gap-1 px-6">
          {tabs.map((t) => (
            <NavLink
              key={t.to}
              to={t.to}
              end={t.to === "/"}
              className={({ isActive }) =>
                cn(
                  "-mb-px border-b-2 px-3 py-3 text-sm font-medium transition-colors",
                  isActive
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )
              }
            >
              {t.label}
            </NavLink>
          ))}
        </div>
      </nav>
      <main className="mx-auto max-w-[1400px] px-6 py-6">
        <Routes>
          <Route path="/" element={<Console />} />
          <Route path="/evidence" element={<Evidence />} />
        </Routes>
      </main>
    </div>
  );
}
