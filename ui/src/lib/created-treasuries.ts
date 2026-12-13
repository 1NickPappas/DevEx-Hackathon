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
 * chain's answer, not this file's. It is also what the DAO list marks a row from,
 * and what the loud "create" affordance stops pulsing on — one record, read three
 * ways.
 *
 * `sessionStorage`, because it is a session fact rather than a setting: it
 * survives a reload of this tab and is gone when the tab is. Storage can be
 * unavailable (a blocked origin, a private mode) and that only makes the store
 * empty — never an error, and never a treasury invented.
 */
import { useMemo, useSyncExternalStore } from "react";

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

/**
 * The store's raw text. A stable value — the same string until the store is
 * written — which is what `useSyncExternalStore` needs from a snapshot.
 */
function createdTreasuriesSnapshot(): string {
  try {
    return window.sessionStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

/** Every entry a snapshot carries that is well-formed; anything else is dropped. */
function parseCreatedTreasuries(raw: string): CreatedTreasury[] {
  if (raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isCreatedTreasury) : [];
  } catch {
    return [];
  }
}

/** Every treasury this session created, newest first. */
function createdTreasuries(): CreatedTreasury[] {
  return parseCreatedTreasuries(createdTreasuriesSnapshot());
}

/** Listeners told whenever the store is written, so a page can re-read it. */
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Subscribe to store changes; returns the unsubscribe. */
function subscribeCreatedTreasuries(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function write(all: CreatedTreasury[]): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // A session that cannot remember is still a session: the panel falls back to
    // showing the note, and the flows still answer for the deployer.
    return;
  }
  notify();
}

/** Record a treasury this session created, replacing any entry for the address. */
export function rememberTreasury(created: CreatedTreasury): void {
  write([created, ...createdTreasuries().filter((entry) => entry.address !== created.address)]);
}

/**
 * Whether `walletKey` deployed `address` in this session. False is the honest
 * answer for "somebody else's treasury" *and* for "not this tab" — the note the
 * panel shows says which, and names what to do about it.
 */
export function deployedHere(address: string, walletKey: string): boolean {
  return createdTreasuries().some(
    (entry) => entry.address === address && entry.walletKey === walletKey,
  );
}

/**
 * The session's created treasuries, re-read whenever the store is written. The
 * hook lives here so the store stays the one record of the fact — a page that
 * marks a row, and the nav that stops pulsing, both read this.
 */
export function useCreatedTreasuries(): CreatedTreasury[] {
  const raw = useSyncExternalStore(
    subscribeCreatedTreasuries,
    createdTreasuriesSnapshot,
    () => "",
  );
  return useMemo(() => parseCreatedTreasuries(raw), [raw]);
}
