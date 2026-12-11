/**
 * The deployment record, as the deployment service returned it — the tx id, the
 * funder, the network and the addresses.
 *
 * Shared by the `/dao/new` result card (right after a 201) and a created
 * treasury's own page, so the two never drift. Nothing here converts a value:
 * every field is printed exactly as the response carried it.
 */
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { asText, type CreatedDao } from "@/lib/deploy-service";

/** The roles the deployment's scripts play, in the order the service names them. */
export const addressLabels: Record<string, string> = {
  settings: "settings — the governed parameters",
  wallet: "smart wallet — the treasury itself",
  stakeCredential: "stake credential — the treasury's own stake script",
  proposal: "proposal",
  vote: "vote",
  registry: "upgrade registry",
};

export function DeploymentCard({ dao }: { dao: CreatedDao }) {
  const funder = asText(dao.funder);
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">The deployment</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        <dl className="flex flex-col gap-2 text-xs">
          <div className="flex flex-col gap-0.5">
            <dt className="text-muted-foreground">Transaction</dt>
            <dd className="font-mono break-all">{dao.txId}</dd>
          </div>
          {dao.network.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              <dt className="text-muted-foreground">Network</dt>
              <dd>{dao.network}</dd>
            </div>
          ) : null}
          {dao.createdAt.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              <dt className="text-muted-foreground">Created</dt>
              <dd>{dao.createdAt}</dd>
            </div>
          ) : null}
          <div className="flex flex-col gap-0.5">
            <dt className="text-muted-foreground">Funder</dt>
            <dd className="font-mono break-all">{funder.length > 0 ? funder : "—"}</dd>
          </div>
        </dl>
        <p className="text-xs text-muted-foreground">
          The funder is the account the deployment service paid from; it is a throwaway key on the
          local test network, never a real one.
        </p>
      </CardContent>
    </Card>
  );
}

export function AddressesCard({ dao }: { dao: CreatedDao }) {
  const known = Object.keys(addressLabels)
    .filter((key) => key in dao.addresses)
    .map((key) => [key, dao.addresses[key]] as const);
  const extra = Object.entries(dao.addresses).filter(([key]) => !(key in addressLabels));

  if (known.length === 0 && extra.length === 0) {
    return (
      <Card className="gap-3">
        <CardHeader>
          <CardTitle className="text-base">Addresses</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            The deployment returned no addresses. Nothing is shown in their place.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">Addresses</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ul className="flex flex-col divide-y rounded-lg border text-xs">
          {[...known, ...extra].map(([key, value]) => (
            <li key={key} className="flex flex-col gap-0.5 px-3 py-2">
              <span className="text-muted-foreground">{addressLabels[key] ?? key}</span>
              <span className="font-mono break-all">{asText(value)}</span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">
          Printed exactly as the service returned them, keyed by the role each script plays in this
          deployment.
        </p>
      </CardContent>
    </Card>
  );
}
