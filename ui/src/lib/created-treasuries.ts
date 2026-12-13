/**
 * The treasuries *this browser session* created, by address.
 *
 * A treasury is identified by its address, and the flows rebuild everything else
 * from the chain — except the DAO settings instance's one-shot seed, which is a
 * script parameter and lives only in the deploying account's own history. So the
 * flows can drive a treasury only for the wallet that deployed it, and the panel
 * needs to tell "your treasury" from "somebody else's" before it offers a click
 * that cannot work.
 *
 * This store is that memory, and only that: the flows' own `RecoveryError`
 * remains the authority, and a page that finds a treasury here still gets the
 * chain's answer, not this file's.
 *
 * `sessionStorage`, because it is a session fact rather than a setting: it
 * survives a reload of this tab and is gone when the tab is. Storage can be
 * unavailable (a blocked origin, a private mode) and that only makes the store
 * empty — never an error, and never a treasury invented.
 */
const KEY = "devex-hackathon.created-treasuries";

export type CreatedTreasury = {
  /** The treasury's own base address — the key a page looks it up by. */
  address: string;
  /** The CIP-30 key that deployed it: only that wallet can drive it. */
  walletKey: string;
  /** The transaction ids the deployment confirmed, for the record. */
  txIds: string[];
};

function isCreatedTreasury(value: unknown): value is CreatedTreasury {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry["address"] === "string" &&
    typeof entry["walletKey"] === "string" &&
    Array.isArray(entry["txIds"]) &&
    entry["txIds"].every((tx) => typeof tx === "string")
  );
}

function read(): CreatedTreasury[] {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isCreatedTreasury) : [];
  } catch {
    return [];
  }
}

function write(all: CreatedTreasury[]): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // A session that cannot remember is still a session: the panel falls back to
    // showing the note, and the flows still answer for the deployer.
  }
}

/** Record a treasury this session created, replacing any entry for the address. */
export function rememberTreasury(created: CreatedTreasury): void {
  write([created, ...read().filter((entry) => entry.address !== created.address)]);
}

/**
 * Whether `walletKey` deployed `address` in this session. False is the honest
 * answer for "somebody else's treasury" *and* for "not this tab" — the note the
 * panel shows says which, and names what to do about it.
 */
export function deployedHere(address: string, walletKey: string): boolean {
  return read().some((entry) => entry.address === address && entry.walletKey === walletKey);
}
