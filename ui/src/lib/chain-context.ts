/**
 * The browser's *write* context: everything the off-chain flows need, built from
 * the visitor's own CIP-30 wallet, a MeshJS provider, and the blueprint this
 * build carries.
 *
 * This is the whole of the UI's write plumbing, and it exists so the published
 * site needs nothing of the owner's running: the flows in `off-chain/src/flows/`
 * are parameterised over a `ChainContext` (one implementation, two drivers — the
 * Node scripts pass a mnemonic-backed account, the browser passes the visitor's
 * wallet), and this module is the browser driver's construction.
 *
 * Two rules it keeps:
 *
 *  - **The wallet is the visitor's, and only ever asked to sign.** `BrowserWallet`
 *    is enabled on a click and exposed as the narrow surface the flows call;
 *    every signature comes from the extension's own popup, and a refusal is
 *    tagged (`SignatureDeclinedError`) so the panel can read it as the normal
 *    answer it is.
 *  - **The provider reads the same chain the pages read.** `chainTarget()` is the
 *    MeshJS side of `chain.ts`: same URL, same key, same Demeter trick (the key
 *    rides as the first host label, because MeshJS cannot set the `dmtr-api-key`
 *    header).
 *
 * The MeshJS import is here, not in `chain.ts`: the mock pages must not pay for
 * MeshJS, and this module is loaded only where a wallet write happens.
 */
import { BlockfrostProvider, BrowserWallet } from "@meshsdk/core";

import type { ChainContext, ChainProvider } from "../../../off-chain/src/flows/index.js";
import { bundledBlueprint, type Blueprint } from "../../../off-chain/src/contract.js";
import { CHAIN_IS_DEVNET, CHAIN_KEY, CHAIN_URL } from "@/lib/chain";
import { providerPlan, type ProviderTarget } from "@/lib/chain-provider-url";
import { SignatureDeclinedError } from "@/lib/wallet-step";

/** Build the provider a target names. */
function providerOf(target: ProviderTarget): BlockfrostProvider {
  if (target.kind === "project-id") return new BlockfrostProvider(target.projectId);
  const provider = new BlockfrostProvider(target.url);
  if (target.projectId !== undefined) {
    // `BlockfrostProvider` keeps its axios instance private and its URL mode
    // omits the `project_id` header `chain.ts` sends, so the one field is set
    // by name here.
    const withAxios = provider as unknown as {
      _axiosInstance?: { defaults: { headers: Record<string, string> } };
    };
    if (withAxios._axiosInstance !== undefined) {
      withAxios._axiosInstance.defaults.headers["project_id"] = target.projectId;
    }
  }
  return provider;
}

/**
 * The provider the flows read, evaluate and submit through, and the
 * Blockfrost-compatible base URL they `fetch` directly — the write side of
 * `chain.ts`, pointed at the same port with the same key. Which constructor call
 * that is (and why) is decided in `chain-provider-url.ts`.
 */
function chainTarget(onTx?: (txId: string) => void): { provider: ChainProvider; storeUrl: string } {
  const plan = providerPlan(CHAIN_URL, CHAIN_KEY);
  const provider: ChainProvider = providerOf(plan.provider);
  if (onTx !== undefined) {
    // The flows submit through the provider (a browser wallet only signs), so this
    // is where every transaction id the deployment produces can be seen — and
    // reported the moment it exists, rather than when the whole flow returns.
    const submit = provider.submitTx.bind(provider);
    provider.submitTx = async (tx: string) => {
      const hash = await submit(tx);
      onTx(hash);
      return hash;
    };
  }
  // A devnet is a different chain *shape* to the flows - one registered pool, a
  // faucet, second-long blocks - and `devnet` is how a driver states it. Unset
  // means a public network (preprod), where the pool list and minutes-long
  // confirmation budgets apply.
  if (CHAIN_IS_DEVNET) provider.devnet = true;
  return { provider, storeUrl: plan.storeUrl };
}

/** The blueprint this build carries, or a message saying it carries none. */
function blueprintOrThrow(): Blueprint {
  if (bundledBlueprint === null) {
    throw new Error(
      "this build carries no on-chain blueprint, so it cannot build a transaction — rebuild the UI after `just build` has produced blueprint/plutus.json",
    );
  }
  return bundledBlueprint;
}

/**
 * Build the `ChainContext` the flows run against, from the visitor's wallet.
 *
 * `BrowserWallet.enable` is what opens the extension's popup; it is called only
 * from a click (the connect control or a step's own button). The wallet is
 * exposed as the narrow surface the flows call — its used addresses, its change
 * address, its UTxOs and `signTx` — and nothing else of the extension is
 * reachable from a flow.
 */
export async function buildChainContext(
  walletKey: string,
  log?: (line: string) => void,
  onTx?: (txId: string) => void,
): Promise<ChainContext> {
  const browserWallet = await BrowserWallet.enable(walletKey);
  const networkId = await browserWallet.getNetworkId();
  const { provider, storeUrl } = chainTarget(onTx);
  return {
    wallet: {
      getUsedAddresses: () => browserWallet.getUsedAddresses(),
      getChangeAddress: () => browserWallet.getChangeAddress(),
      getUtxos: () => browserWallet.getUtxos(),
      // Every signature failure is tagged here: a wallet that declines and a
      // chain that refuses both reject the same promise, and only this wrapper
      // knows which one happened. See `wallet-step.ts`.
      signTx: async (tx: string, partialSign?: boolean) => {
        try {
          return await browserWallet.signTx(tx, partialSign);
        } catch (err) {
          throw new SignatureDeclinedError(err);
        }
      },
    },
    provider,
    networkId,
    blueprint: blueprintOrThrow(),
    storeUrl,
    log,
  };
}

/** A logger that writes each line to the console, for a flow's own progress. */
export function consoleLogger(prefix: string): (line: string) => void {
  return (line) => console.info(`[${prefix}] ${line}`);
}
