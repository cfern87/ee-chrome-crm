/**
 * Outbox for "last contacted" stamps.
 *
 * A message the user sends by hand in Messenger is noticed by the content
 * script (Enter / Send click) and recorded through the background worker. When
 * many Messenger tabs load at once the browser stalls, the worker stops
 * answering in time, and that record used to be dropped on the floor — the
 * contact then stayed in "not contacted since…" saved searches although they
 * had been messaged.
 *
 * So the send is written HERE first, synchronously, into the page's own
 * localStorage, and only removed once the background has applied it. Page
 * localStorage is used on purpose rather than chrome.storage:
 *   - it never needs the extension to answer (it is a plain synchronous write),
 *   - it survives the content script being orphaned by an extension reload or
 *     update ("Extension context invalidated"), and any freshly loaded tab on
 *     the same origin drains it.
 * Each entry carries the time of the send, so a late replay stamps the real
 * send time, and the markContacted mutation ignores a stamp it already has —
 * two tabs draining the same entry is harmless.
 */

export interface PendingContact {
  /** Thread id as resolved at send time. */
  threadId: string;
  /** When the message was sent (ms). */
  at: number;
  /** A real key press / click by the user (fires "message sent" triggers). */
  manual: boolean;
  /** Tries so far. */
  attempts: number;
  /** Don't retry automatically before this (ms). */
  nextAt: number;
  /** Tries that found no saved contact for the thread. */
  misses?: number;
}

export interface OutboxStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const OUTBOX_KEY = 'fbcrm:pendingContacts';
/** Give up on a send this old: no worker for days means something else is wrong. */
export const OUTBOX_TTL_MS = 3 * 24 * 60 * 60 * 1000;
export const OUTBOX_MAX = 200;
/** Tries that find no saved contact before the entry is dropped (it was a DM to someone not in the CRM). */
export const OUTBOX_MAX_MISSES = 2;
const BACKOFF_BASE_MS = 10_000;
const BACKOFF_MAX_MS = 5 * 60_000;

export function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

function valid(e: unknown): e is PendingContact {
  const p = e as PendingContact;
  return !!p && typeof p.threadId === 'string' && !!p.threadId && typeof p.at === 'number' && Number.isFinite(p.at);
}

export function readOutbox(storage: OutboxStorage, now = Date.now()): PendingContact[] {
  let raw: unknown;
  try { raw = JSON.parse(storage.getItem(OUTBOX_KEY) || '[]'); } catch { raw = []; }
  if (!Array.isArray(raw)) return [];
  return raw.filter(valid).filter((e) => now - e.at < OUTBOX_TTL_MS).map((e) => ({
    threadId: e.threadId, at: e.at, manual: !!e.manual,
    attempts: Number(e.attempts) || 0, nextAt: Number(e.nextAt) || 0,
    ...(e.misses ? { misses: Number(e.misses) || 0 } : {}),
  }));
}

function write(storage: OutboxStorage, list: PendingContact[]): void {
  try {
    if (list.length) storage.setItem(OUTBOX_KEY, JSON.stringify(list.slice(-OUTBOX_MAX)));
    else storage.removeItem(OUTBOX_KEY);
  } catch { /* storage full or blocked — the direct attempt still runs */ }
}

const same = (a: { threadId: string; at: number }, b: { threadId: string; at: number }) =>
  a.threadId.toLowerCase() === b.threadId.toLowerCase() && a.at === b.at;

/** Remember a send before trying to record it. */
export function enqueueContact(storage: OutboxStorage, threadId: string, at: number, manual: boolean): PendingContact {
  const entry: PendingContact = { threadId, at, manual, attempts: 0, nextAt: 0 };
  const list = readOutbox(storage, at).filter((e) => !same(e, entry));
  list.push(entry);
  write(storage, list);
  return entry;
}

/** The send is recorded (or never will be): forget it. */
export function settleContact(storage: OutboxStorage, entry: { threadId: string; at: number }): void {
  write(storage, readOutbox(storage).filter((e) => !same(e, entry)));
}

/** A try that didn't land: count it and push the next automatic try back. */
export function deferContact(storage: OutboxStorage, entry: PendingContact, now = Date.now(), missed = false): PendingContact | null {
  const attempts = entry.attempts + 1;
  const misses = (entry.misses || 0) + (missed ? 1 : 0);
  const list = readOutbox(storage, now);
  const i = list.findIndex((e) => same(e, entry));
  if (missed && misses >= OUTBOX_MAX_MISSES) {
    if (i >= 0) { list.splice(i, 1); write(storage, list); }
    return null;
  }
  const next: PendingContact = { ...entry, attempts, nextAt: now + backoffMs(attempts), ...(misses ? { misses } : {}) };
  if (i >= 0) list[i] = next; else list.push(next);
  write(storage, list);
  return next;
}

/** Entries due for an automatic try (all of them when `force`), oldest first. */
export function dueContacts(storage: OutboxStorage, now = Date.now(), force = false): PendingContact[] {
  return readOutbox(storage, now).filter((e) => force || e.nextAt <= now).sort((a, b) => a.at - b.at);
}
