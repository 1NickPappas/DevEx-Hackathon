/**
 * The deployment service — the UI's one *write* seam.
 *
 * Everything else this site shows is a hand-written mock (`src/mock/*`) or, on
 * `/wallet`, a read from a local devnet. This module talks to the local service
 * that actually deploys a treasury: `POST /api/daos` builds and submits the whole
 * stack (settings + smart wallet + DAO + registry) to the local Yaci devnet, and
 * `GET /api/daos` lists what it has deployed.
 *
 * The same service later runs the walkthrough's steps against one of its
 * deployments — `POST /api/daos/:id/fund`, `.../propose`, `.../delegate` — signed
 * and submitted by the service, never by the browser. Each returns the ids of the
 * transactions it submitted, which are all the pages render as success.
 *
 * The service is not part of the browser. When it is not running there is no
 * deployment and no directory, and this module says exactly that — it never
 * invents an id, a tx id or an address.
 *
 * **It is opt-in, and local-devnet-only.** `DEPLOY_CONFIGURED` is true only when
 * `VITE_DEPLOY_URL` was set explicitly at build time; the published site sets
 * nothing, so it never points at the visitor's own machine and every
 * service-backed control is hidden in favour of the wallet-driven path. The
 * fallback below exists only for a build that *did* opt in but named no URL —
 * the local dev's default.
 */

export const DEPLOY_CONFIGURED: boolean =
  (import.meta.env.VITE_DEPLOY_URL ?? "").trim().length > 0;

export const DEPLOY_URL: string = (
  import.meta.env.VITE_DEPLOY_URL ?? "http://localhost:8787"
).replace(/\/+$/, "");

/** One entry of the deployment's asset allow-list: `unit` = policy id + name hex. */
export type DeployAsset = { unit: string; cap: number };

/** The body `POST /api/daos` takes — one field per deployment parameter. */
export type DeployParams = {
  threshold: number;
  operators: string[];
  recipients: string[];
  adaCap: number;
  assets: DeployAsset[];
  feeBps: number;
  feeBeneficiary: string;
  applyDelaySecs: number;
};

/**
 * One deployment as the service reports it. `params`, `addresses` and `funder`
 * are kept as the service sent them and rendered straight from the response —
 * the pages add no number of their own.
 */
export type CreatedDao = {
  id: string;
  createdAt: string;
  txId: string;
  network: string;
  params: Record<string, unknown>;
  addresses: Record<string, unknown>;
  funder: unknown;
};

/** Why a request did not produce a deployment. */
export type DeployFailure =
  /** No HTTP answer at all: the service is not reachable at `DEPLOY_URL`. */
  | { kind: "unreachable"; message: string }
  /** The service rejected the body (HTTP 400). */
  | { kind: "rejected"; error: string; detail?: string }
  /** The chain refused the transaction (HTTP 502); `refusedBy` names the script when present. */
  | { kind: "refused"; error: string; detail?: string; refusedBy?: string }
  /** This deployment does not implement the route (HTTP 404). */
  | { kind: "not-implemented"; error: string; detail?: string };

export type DeployResult = { ok: true; dao: CreatedDao } | { ok: false; failure: DeployFailure };
export type ListResult = { ok: true; daos: CreatedDao[] } | { ok: false; failure: DeployFailure };
/** The body of `POST /api/daos/:id/fund` — the deposit, in ADA. Omitted, the service picks its demo amount. */
export type FundRequest = { amountAda?: number };
export type FundResult =
  | { ok: true; txId: string; amountAda: number }
  | { ok: false; failure: DeployFailure };
/** The body of `POST /api/daos/:id/propose` — a poll round, run to completion by the service. */
export type ProposeRequest = { kind: "venue" | "cap"; venue?: string; adaCap?: number };
export type ProposeResult =
  | { ok: true; txIds: string[]; status: string; winner?: string }
  | { ok: false; failure: DeployFailure };
/** The body of `POST /api/daos/:id/delegate` — a pool to delegate to. Omitted, the service picks one. */
export type DelegateRequest = { poolId?: string };
export type DelegateResult =
  | { ok: true; txIds: string[]; stakeAddress: string; poolId: string }
  | { ok: false; failure: DeployFailure };

/** The most informative message an error carries. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** Any value the service sent, as text: a plain string stays itself, an object stays itself. */
export function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** A value the service sent, when it is a list. */
export function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A value the service sent, when it reads as a finite number (a numeric string counts). */
export function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** The error body of a failed response — the service's own words, verbatim. */
async function readFailureBody(
  res: Response,
): Promise<{ message: string; detail?: string; refusedBy?: string }> {
  const text = await res.text().catch(() => "");
  let parsed: unknown;
  try {
    parsed = text.trim().length > 0 ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  const rec = isRecord(parsed) ? parsed : {};
  const message =
    asString(rec.error) ??
    (text.trim().length > 0 ? text.trim() : `the service answered HTTP ${res.status}`);
  return { message, detail: asString(rec.detail), refusedBy: asString(rec.refusedBy) };
}

function refusalFrom(
  status: number,
  body: { message: string; detail?: string; refusedBy?: string },
): DeployFailure {
  const { message, detail, refusedBy } = body;
  // A 404 is not a rejection of the body: it is this deployment not running the
  // route at all, and the pages say exactly that rather than "bad request".
  if (status === 404) return { kind: "not-implemented", error: message, detail };
  if (status === 502 || status >= 500) return { kind: "refused", error: message, detail, refusedBy };
  return { kind: "rejected", error: message, detail };
}

/** One clause for any failure, whatever its kind — used where only a summary fits. */
export function failureMessage(failure: DeployFailure): string {
  if (failure.kind === "unreachable") return failure.message;
  return failure.detail === undefined ? failure.error : `${failure.error} — ${failure.detail}`;
}

/** A response that came back 2xx but without the field the pages need. */
function unreadable(what: string): DeployFailure {
  return { kind: "rejected", error: `the service answered without ${what}` };
}

/** A list of non-empty strings out of a response, with anything else dropped. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

/** One deployment as returned, kept only when it carries the id and tx id the pages rely on. */
function normalizeDao(raw: unknown): CreatedDao | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  const txId = asString(raw.txId);
  if (id === undefined || txId === undefined) return null;
  return {
    id,
    // Rendered, not interpreted: whatever the service sent, as text (a missing one shows as empty).
    createdAt: asText(raw.createdAt),
    txId,
    network: asText(raw.network),
    params: isRecord(raw.params) ? raw.params : {},
    addresses: isRecord(raw.addresses) ? raw.addresses : {},
    funder: raw.funder,
  };
}

/** POST a JSON body and read its answer — the shape every write endpoint shares. */
async function postJson(
  path: string,
  body: unknown,
): Promise<{ ok: true; body: unknown } | { ok: false; failure: DeployFailure }> {
  let res: Response;
  try {
    res = await fetch(`${DEPLOY_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return { ok: false, failure: { kind: "unreachable", message: messageOf(err) } };
  }

  if (!res.ok) {
    return { ok: false, failure: refusalFrom(res.status, await readFailureBody(res)) };
  }

  try {
    return { ok: true, body: await res.json() };
  } catch (err) {
    return {
      ok: false,
      failure: {
        kind: "rejected",
        error: `the service answered ${res.status} without a readable body`,
        detail: messageOf(err),
      },
    };
  }
}

/**
 * Deploy one treasury. The request is long-running by design: a real deployment
 * builds and submits transactions. The body is deliberately a partial: an empty
 * `{}` is valid, and every field left out is one the service fills with its own
 * working demo default.
 */
export async function deployDao(params: Partial<DeployParams> = {}): Promise<DeployResult> {
  const answer = await postJson("/api/daos", params);
  if (!answer.ok) return { ok: false, failure: answer.failure };
  const dao = normalizeDao(answer.body);
  if (dao === null) return { ok: false, failure: unreadable("an id and tx id") };
  return { ok: true, dao };
}

/** Deposit into a treasury, with the datum its own validator requires. */
export async function fundDao(id: string, request: FundRequest = {}): Promise<FundResult> {
  const answer = await postJson(`/api/daos/${encodeURIComponent(id)}/fund`, request);
  if (!answer.ok) return { ok: false, failure: answer.failure };
  if (!isRecord(answer.body)) return { ok: false, failure: unreadable("its tx id") };
  const txId = asString(answer.body.txId);
  const amountAda = asNumber(answer.body.amountAda);
  if (txId === undefined || amountAda === undefined) {
    return { ok: false, failure: unreadable("its tx id and the amount it deposited") };
  }
  return { ok: true, txId, amountAda };
}

/** Propose something and run the whole poll round to completion. */
export async function proposeDao(id: string, request: ProposeRequest): Promise<ProposeResult> {
  const answer = await postJson(`/api/daos/${encodeURIComponent(id)}/propose`, request);
  if (!answer.ok) return { ok: false, failure: answer.failure };
  if (!isRecord(answer.body)) return { ok: false, failure: unreadable("the round's outcome") };
  const txIds = stringList(answer.body.txIds);
  const status = asString(answer.body.status);
  if (txIds.length === 0 || status === undefined) {
    return { ok: false, failure: unreadable("the round's transactions and status") };
  }
  return { ok: true, txIds, status, winner: asString(answer.body.winner) };
}

/** Register the treasury's stake credential and delegate it, through its own rules. */
export async function delegateDao(id: string, request: DelegateRequest = {}): Promise<DelegateResult> {
  const answer = await postJson(`/api/daos/${encodeURIComponent(id)}/delegate`, request);
  if (!answer.ok) return { ok: false, failure: answer.failure };
  if (!isRecord(answer.body)) return { ok: false, failure: unreadable("the delegation") };
  const txIds = stringList(answer.body.txIds);
  const stakeAddress = asString(answer.body.stakeAddress);
  const poolId = asString(answer.body.poolId);
  if (txIds.length === 0 || stakeAddress === undefined || poolId === undefined) {
    return { ok: false, failure: unreadable("the delegation's transactions and addresses") };
  }
  return { ok: true, txIds, stakeAddress, poolId };
}

/**
 * What the service is pointed at, for copy that must not assume a chain: the
 * network name and whether it is the local devnet. `undefined` means the
 * service did not answer, and the caller says so rather than guessing.
 */
export async function describeService(): Promise<{ network: string; onDevnet: boolean } | undefined> {
  let res: Response;
  try {
    res = await fetch(`${DEPLOY_URL}/api/network`);
  } catch {
    return undefined;
  }
  if (!res.ok) return undefined;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return undefined;
  }
  if (!isRecord(body)) return undefined;
  const network = asString(body.network);
  if (network === undefined) return undefined;
  return { network, onDevnet: body.onDevnet === true };
}

/** List every deployment the service knows about. */
export async function listDaos(): Promise<ListResult> {
  let res: Response;
  try {
    res = await fetch(`${DEPLOY_URL}/api/daos`);
  } catch (err) {
    return { ok: false, failure: { kind: "unreachable", message: messageOf(err) } };
  }

  if (!res.ok) {
    return { ok: false, failure: refusalFrom(res.status, await readFailureBody(res)) };
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    return {
      ok: false,
      failure: {
        kind: "unreachable",
        message: `the service answered ${res.status} without a readable body: ${messageOf(err)}`,
      },
    };
  }
  if (!isRecord(body) || !Array.isArray(body.daos)) {
    return {
      ok: false,
      failure: {
        kind: "unreachable",
        message: `the service answered ${res.status} without a daos list`,
      },
    };
  }
  const daos = body.daos
    .map(normalizeDao)
    .filter((dao): dao is CreatedDao => dao !== null);
  return { ok: true, daos };
}
