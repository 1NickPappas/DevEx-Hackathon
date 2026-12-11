import { Route, Routes } from "react-router-dom";

import { Shell } from "@/components/shell";
import { TreasuryHeader } from "@/components/treasury-header";
import { Console } from "@/pages/console";
import { CreateDao } from "@/pages/create-dao";
import { DaoDetail } from "@/pages/dao-detail";
import { Docs } from "@/pages/docs";
import { Evidence } from "@/pages/evidence";
import { Landing } from "@/pages/landing";

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/dao/new" element={<CreateDao />} />
      <Route path="/dao/:id" element={<DaoDetail />} />
      <Route path="/docs" element={<Docs />} />
      <Route path="/docs/:slug" element={<Docs />} />
      <Route
        path="/control-room"
        element={
          <Shell header={<TreasuryHeader />}>
            <Console />
          </Shell>
        }
      />
      <Route
        path="/evidence"
        element={
          <Shell header={<TreasuryHeader />}>
            <Evidence />
          </Shell>
        }
      />
      <Route path="*" element={<Landing />} />
    </Routes>
  );
}
