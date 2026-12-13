import { Route, Routes } from "react-router-dom";

import { ConnectWelcome } from "@/components/connect-welcome";
import { Shell } from "@/components/shell";
import { TreasuryHeader } from "@/components/treasury-header";
import { DaoDirectoryProvider } from "@/lib/dao-directory";
import { WalletProvider } from "@/lib/wallet-context";
import { Console } from "@/pages/console";
import { CreateDao } from "@/pages/create-dao";
import { DaoDetail } from "@/pages/dao-detail";
import { Docs } from "@/pages/docs";
import { Evidence } from "@/pages/evidence";
import { Landing } from "@/pages/landing";
import { WalletPage } from "@/pages/wallet";

export default function App() {
  return (
    <WalletProvider>
      <DaoDirectoryProvider>
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route path="/dao/new" element={<CreateDao />} />
          <Route path="/dao/:id" element={<DaoDetail />} />
          <Route path="/docs" element={<Docs />} />
          <Route path="/docs/:slug" element={<Docs />} />
          <Route path="/wallet" element={<WalletPage />} />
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
        {/* App-level, so a wallet that connects anywhere is greeted. */}
        <ConnectWelcome />
      </DaoDirectoryProvider>
    </WalletProvider>
  );
}
