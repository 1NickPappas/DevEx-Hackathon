import { NavLink, useLocation } from "react-router-dom";

import { cn } from "@/lib/utils";

const tabs = [
  { to: "/", label: "DAOs" },
  { to: "/control-room", label: "Control room" },
  { to: "/evidence", label: "Evidence" },
  { to: "/docs", label: "Docs" },
];

export function TopNav() {
  const { pathname } = useLocation();
  const daoArea = pathname === "/" || pathname.startsWith("/dao");

  return (
    <nav className="border-b bg-card">
      <div className="mx-auto flex max-w-[1400px] gap-1 px-6">
        {tabs.map((t) => {
          const active =
            t.to === "/control-room"
              ? pathname.startsWith("/control-room")
              : t.to === "/evidence"
                ? pathname.startsWith("/evidence")
                : t.to === "/docs"
                  ? pathname.startsWith("/docs")
                  : daoArea;
          return (
            <NavLink
              key={t.to}
              to={t.to}
              className={cn(
                "-mb-px border-b-2 px-3 py-3 text-sm font-medium transition-colors",
                active
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {t.label}
            </NavLink>
          );
        })}
      </div>
    </nav>
  );
}
