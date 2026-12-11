/**
 * The DAO-creation service — a local HTTP interface onto a **real** treasury
 * deployment.
 *
 *   POST /api/daos   deploy the whole stack for one configuration, from the
 *                    devnet's funded account; 201 with the real addresses and
 *                    tx id, 400 for a malformed body, 502 when the chain
 *                    refused it (or the devnet is not there to ask).
 *   GET  /api/daos   everything it has deployed, from the store.
 *
 * The deployment itself is `lib/deploy.ts` (`deployTreasury`), the same code
 * `assemble.ts` drives; this file is only transport, validation, serialization
 * and the store. It never invents an address, a tx id or an id: every value it
 * answers with comes out of the deployment it just ran.
 *
 * Two things the shape of this file is about:
 *
 *  - **A deployment is not instant, and not idempotent.** It submits ~ten
 *    transactions from one funder account, so two POSTs at once would fight
 *    over the funder's UTxOs. Every deployment therefore runs inside one
 *    process-wide queue (`serialize`), and the store is written by atomic
 *    rename, so a reader never sees a half-written file.
 *  - **A refused deployment is a feature.** The body is validated only
 *    structurally; the settings validator's own datum check (a sub-floor apply
 *    delay, an out-of-band fee rate) and the bounds' own parameter checks (a
 *    negative cap, a zero period) are left to the chain, and their refusal is
 *    surfaced as a 502 naming the script that refused.
 *
 * Run it with `just -f off-chain/Justfile serve` (see `.agents/standards.md`).
 * The devnet owns 8080/1337/10000/3001; this service owns **8787**.
 */

import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  type DaoConfig,
  type DeploymentAddresses,
  classifyFailure,
  deployTreasury,
  parseDaoConfig,
} from "./lib/deploy.js";
import {
  STORE_URL,
  STORE_URL_DISPLAY,
  NETWORK_NAME,
  ON_DEVNET,
  describeError,
} from "./lib/devnet.js";
import { treasuryKeys, writeEnv } from "./lib/treasury-env.js";

/** The port the interface is fixed at (the devnet owns 8080/1337/10000/3001). */
const PORT = Number(process.env.DEPLOY_PORT ?? process.env.PORT ?? 8787);
/** The browser origins allowed to call this service. */
const ALLOWED_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];
/** The store: created DAOs, as JSON. Gitignored — one file per network, so a
 * preprod run never lists local devnet deployments as its own. */
const STORE_PATH =
  process.env.DAOS_FILE ??
  join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    ON_DEVNET ? ".daos.json" : ".daos-preprod.json",
  );
/** A body larger than this is not a DAO configuration. */
const MAX_BODY_BYTES = 1_000_000;
/** How the service names the chain it deploys to, in logs and in refusals. */
const CHAIN = ON_DEVNET ? "the local devnet" : `the ${NETWORK_NAME} chain`;

/** One deployment as the service reports (and stores) it. */
export interface DaoRecord {
  id: string;
  createdAt: string;
  txId: string;
  network: string;
  params: DaoConfig;
  addresses: DeploymentAddresses;
  /** The address every deployment transaction was paid from. */
  funder: string;
}

/** The devnet could not be reached at all — distinct from the chain refusing. */
class DevnetUnreachable extends Error {
  constructor(
    readonly endpoint: string,
    readonly cause: string,
  ) {
    super(`${CHAIN} is unreachable at ${STORE_URL_DISPLAY}`);
  }
}

/** A body the service refuses before anything reaches the chain. */
class BadRequest extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------- the store

/** Every record the store holds; an absent file is an empty directory. */
async function loadDaos(): Promise<DaoRecord[]> {
  let text: string;
  try {
    text = await readFile(STORE_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) {
    throw new Error(`${STORE_PATH} does not hold a JSON array of DAOs`);
  }
  return parsed as DaoRecord[];
}

/** Replace the store atomically, so a concurrent GET never reads a partial file. */
async function saveDaos(daos: DaoRecord[]): Promise<void> {
  const temporary = `${STORE_PATH}.tmp`;
  await writeFile(temporary, `${JSON.stringify(daos, null, 2)}\n`, "utf8");
  await rename(temporary, STORE_PATH);
}

/** A stable, URL-safe id derived from the deployment's own transaction. */
function daoId(txId: string, taken: Set<string>): string {
  for (const length of [12, 16, 20, 32, 64]) {
    const id = `dao-${txId.slice(0, length)}`;
    if (!taken.has(id)) return id;
  }
  return `dao-${txId}`;
}

// -------------------------------------------------------------- serialization

/**
 * Run deployments one at a time, in arrival order. A deployment spends the
 * funder's UTxOs, so two at once would double-spend them; the queue is the
 * whole concurrency story (and the store is written inside it).
 */
let queue: Promise<unknown> = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ---------------------------------------------------------------- the deploy

/** Fail unless the chain answers — naming the endpoint that did not, key-free. */
async function requireDevnet(): Promise<void> {
  const endpoint = `${STORE_URL}blocks/latest`;
  try {
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(5_000) });
    if (res.ok) return;
    throw new DevnetUnreachable(endpoint, `HTTP ${res.status}`);
  } catch (err) {
    if (err instanceof DevnetUnreachable) throw err;
    throw new DevnetUnreachable(endpoint, describeError(err));
  }
}

/** Deploy one DAO and record it. Runs inside the queue. */
async function createDao(config: DaoConfig): Promise<DaoRecord> {
  await requireDevnet();
  const deployed = await deployTreasury(config, {
    log: (message) => console.log(`[deploy]${message.replace(/^\s+/, " ")}`),
  });
  const daos = await loadDaos();
  const record: DaoRecord = {
    id: daoId(deployed.mintTx, new Set(daos.map((dao) => dao.id))),
    createdAt: new Date().toISOString(),
    txId: deployed.mintTx,
    network: NETWORK_NAME,
    params: config,
    addresses: deployed.addresses,
    funder: deployed.funder.address,
  };
  await saveDaos([...daos, record]);
  // The service writes this, not the client: a client can time out while the
  // deployment is still finishing (it did, on the first real preprod run), and
  // the record of what was built must not go with it.
  try {
    writeEnv(treasuryKeys(record, record.funder));
    console.log(`[deploy] recorded ${record.id} in .env`);
  } catch (err) {
    // A deployment that landed is not undone by a failed note about it.
    console.error(`[deploy] could not write .env: ${describeError(err)}`);
  }
  return record;
}

// ------------------------------------------------------------------ transport

function corsHeaders(origin: string | undefined): Record<string, string> {
  const allowed =
    origin !== undefined && ALLOWED_ORIGINS.includes(origin)
      ? origin
      : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    Vary: "Origin",
  };
}

function send(
  res: ServerResponse,
  status: number,
  payload: unknown,
  origin: string | undefined,
): void {
  const body = status === 204 ? "" : JSON.stringify(payload);
  res.writeHead(status, {
    ...corsHeaders(origin),
    ...(body === "" ? {} : { "Content-Type": "application/json" }),
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** The request body, as text, refused when it is not a plausible configuration. */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new BadRequest("the body is too large", `${size} bytes > ${MAX_BODY_BYTES}`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `POST /api/daos`: validate, deploy, record. */
async function handlePost(body: string): Promise<DaoRecord> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    throw new BadRequest("the body must be valid JSON", describeError(err));
  }
  const config = parseDaoConfig(parsed);
  if (!config.ok) throw new BadRequest(config.error, config.detail);
  return serialize(() => createDao(config.config));
}

/** The failure the chain (or the transport to it) produced, as the API reports it. */
function refusalPayload(err: unknown): {
  status: number;
  payload: { error: string; detail?: string; refusedBy?: string };
} {
  if (err instanceof DevnetUnreachable) {
    return {
      status: 502,
      payload: { error: err.message, detail: err.cause },
    };
  }
  const failure = classifyFailure(err);
  if (failure.isScriptRefusal) {
    return {
      status: 502,
      payload: {
        error: `${CHAIN} refused the deployment`,
        detail: failure.message,
        ...(failure.refusedBy === undefined ? {} : { refusedBy: failure.refusedBy }),
      },
    };
  }
  return {
    status: 502,
    payload: {
      error: `the deployment failed against ${CHAIN} (${STORE_URL_DISPLAY})`,
      detail: failure.message,
    },
  };
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const origin = req.headers.origin;
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") {
    send(res, 204, undefined, origin);
    return;
  }

  if (path === "/api/daos") {
    if (req.method === "GET") {
      send(res, 200, { daos: await loadDaos() }, origin);
      return;
    }
    if (req.method === "POST") {
      try {
        send(res, 201, await handlePost(await readBody(req)), origin);
      } catch (err) {
        if (err instanceof BadRequest) {
          send(
            res,
            400,
            { error: err.message, ...(err.detail === undefined ? {} : { detail: err.detail }) },
            origin,
          );
          return;
        }
        const refusal = refusalPayload(err);
        console.error(`[deploy] failed: ${describeError(err)}`);
        send(res, refusal.status, refusal.payload, origin);
      }
      return;
    }
    send(res, 405, { error: `${req.method} is not allowed on ${path}` }, origin);
    return;
  }

  // What this service is pointed at, for the UI to say before it deploys
  // anything: the network name and whether it is a local devnet. No URL and no
  // key — the preprod endpoint carries its key in the host.
  if (path === "/api/network" && req.method === "GET") {
    send(res, 200, { network: NETWORK_NAME, onDevnet: ON_DEVNET }, origin);
    return;
  }

  send(res, 404, { error: `no such route: ${path}` }, origin);
}

/** Start the service. */
export function startService(): Server {
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      send(res, 500, { error: "the service failed", detail: describeError(err) }, req.headers.origin);
    });
  });
  server.listen(PORT, () => {
    console.log(`DAO creation service on http://localhost:${PORT}`);
    console.log(`  network: ${NETWORK_NAME}`);
    console.log(`  store:   ${STORE_PATH}`);
    console.log(`  chain:   ${STORE_URL_DISPLAY}`);
    console.log(`  CORS:    ${ALLOWED_ORIGINS.join(", ")}`);
    void requireDevnet().then(
      () => console.log(`  ${CHAIN} answers; POST /api/daos will deploy to it`),
      (err: unknown) =>
        console.warn(
          `  the devnet does NOT answer (${describeError(err)}); POST /api/daos will answer 502`,
        ),
    );
  });
  return server;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  startService();
}
