/**
 * The first thing a visitor sees after connecting a wallet: what to do next.
 *
 * It hangs off the existing CIP-30 connect path and is dismissible. Dismissing it
 * does not remove the nudge — the loud "Create a DAO" affordance in the nav keeps
 * pulsing until a DAO exists, which is what this modal points at.
 */
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { BookOpen } from "lucide-react";

import { LoudCreateLink } from "@/components/loud-create";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useWallet } from "@/lib/wallet-context";

export function ConnectWelcome() {
  const { state } = useWallet();
  const connected = state.status === "connected" && state.read.via === "cip30";
  const [dismissed, setDismissed] = useState(false);
  // Re-arm on each new connection, so a second connect is greeted again.
  const wasConnected = useRef(false);
  useEffect(() => {
    if (connected && !wasConnected.current) setDismissed(false);
    wasConnected.current = connected;
  }, [connected]);

  if (!connected || dismissed) return null;

  return (
    <Modal title="You're connected" onClose={() => setDismissed(true)}>
      <p className="text-sm text-muted-foreground">
        Follow the walkthrough and try creating a DAO — your wallet builds and signs it, and nothing
        of ours has to be running.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <LoudCreateLink onClick={() => setDismissed(true)} />
        <Button variant="outline" asChild onClick={() => setDismissed(true)}>
          <Link to="/docs/walkthrough">
            <BookOpen />
            Open the walkthrough
          </Link>
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Test-network funds only. Your wallet pays every fee.
      </p>
    </Modal>
  );
}
