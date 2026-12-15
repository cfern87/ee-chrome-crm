/**
 * Durable outbox for page edits (tags, names, fields, tasks, last contacted…).
 *
 * A content script used to hand an edit to the background worker and, if the
 * worker didn't answer in two tries, give up with "That change wasn't saved".
 * When 10–15 Messenger tabs load at once the worker can be unreachable for a
 * minute or more, and closing the tab then lost the edit for good.
 *
 * Now the page first writes the edit to chrome.storage.local under its own key
 * (`pw:<time>-<rand>`; one key per edit, so tabs writing at once can't
 * overwrite each other). chrome.storage is served by the browser, not the
 * worker, so this works while the worker is stuck. The worker removes the key
 * once the edit is applied, and on its one-minute watchdog alarm it applies any
 * it finds — the tab that made the edit need not be open any more.
 *
 * Rules that keep a late replay correct:
 *  - Exactly once: applied ids are remembered (APPLIED_KEY) for the TTL, so the
 *    page's own retry and the worker's replay can't both apply one edit.
 *  - In order: entries are applied oldest first, and a live edit first applies
 *    every older pending one, so "remove tag" then "add it back" stays that way.
 *  - Never over a newer change from elsewhere: see dropSupersededTagOps.
 */
import type { Mutation } from './mutations';
import type { Store } from './storage';
import { parseHistory } from './history';

export const WRITE_PREFIX = 'pw:';
export const APPLIED_KEY = 'pwApplied';
/** Edits older than this are dropped unapplied: days later they'd surprise more than help. */
export const WRITE_TTL_MS = 3 * 24 * 60 * 60 * 1000;
/** A replay that keeps throwing is given up after this many tries. */
export const WRITE_MAX_ATTEMPTS = 30;

export interface WriteEntry {
  id: string;
  /** When the user made the edit (ms). */
  at: number;
  mutations: Mutation[];
  /** The workspace the page was showing (N10). */
  workspace?: string;
  here?: boolean;
  target?: string;
  attempts?: number;
}

export function newWriteId(at: number, rand = Math.random()): string {
  return WRITE_PREFIX + Math.max(0, Math.floor(at)).toString(36).padStart(9, '0') + '-' + rand.toString(36).slice(2, 8);
}

export function isWriteKey(key: string): boolean {
  return key.startsWith(WRITE_PREFIX);
}

/** The edit time encoded in an id (0 when it isn't one of ours). */
export function writeIdAt(id: string): number {
  if (!isWriteKey(id)) return 0;
  const n = parseInt(id.slice(WRITE_PREFIX.length).split('-')[0], 36);
  return Number.isFinite(n) ? n : 0;
}

/** Ids sort by edit time because the time part is fixed-width base 36. */
export function sortWriteIds(ids: string[]): string[] {
  return ids.filter(isWriteKey).sort();
}

export function validWriteEntry(e: unknown): e is WriteEntry {
  const w = e as WriteEntry;
  return !!w && typeof w.id === 'string' && isWriteKey(w.id) && typeof w.at === 'number' && Array.isArray(w.mutations);
}

/** Drop applied-id records older than the TTL (no entry that old is replayed). */
export function pruneApplied(applied: Record<string, number> | undefined, now = Date.now()): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, at] of Object.entries(applied || {})) if (now - at < WRITE_TTL_MS) out[id] = at;
  return out;
}

/**
 * Tag edits that a newer change has overtaken. A late "remove tag X" is
 * dropped when X was (re)added after the edit was made, and a late "add tag X"
 * when X was removed after it — the newer change, made on another device or by
 * an automation while this edit waited, wins. Other edits pass through.
 */
export function dropSupersededTagOps(store: Store, mutations: Mutation[], at: number): Mutation[] {
  const out: Mutation[] = [];
  for (const m of mutations) {
    if (m.op !== 'addTags' && m.op !== 'removeTags') { out.push(m); continue; }
    const conv = store.conversations[m.conversationId];
    if (!conv) { out.push(m); continue; }
    // History is stored in whole seconds: only a change in a later second
    // counts as newer.
    const sec = Math.floor(at / 1000);
    const later = (t: number | undefined) => !!t && Math.floor(t / 1000) > sec;
    let keep: string[];
    if (m.op === 'removeTags') {
      keep = m.tagIds.filter((id) => !later(conv.tagAddedAt?.[id]));
    } else {
      const removedAfter = new Set(
        parseHistory(store.history?.[m.conversationId])
          .filter((e) => e.op === '-' && e.arg && later(e.at))
          .map((e) => e.arg as string)
      );
      keep = m.tagIds.filter((id) => !removedAfter.has(id));
    }
    if (keep.length) out.push({ ...m, tagIds: keep });
  }
  return out;
}

// ---- applying the outbox (the worker side), with the storage and the write injected ----

export interface OutboxArea {
  keys(): Promise<string[]>;
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface ApplyResult { signedOut?: boolean }

/**
 * The worker's side of the outbox: apply each edit once, oldest first.
 * `apply` runs one edit (the MUTATE_STORE work) and says whether the worker
 * was signed out, in which case nothing is forgotten.
 */
export function createOutboxApplier<R extends ApplyResult>(area: OutboxArea, apply: (e: WriteEntry) => Promise<R>, now: () => number = Date.now) {
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  async function loadApplied(): Promise<Record<string, number>> {
    const got = await area.get([APPLIED_KEY]);
    return pruneApplied(got[APPLIED_KEY] as Record<string, number> | undefined, now());
  }

  /** Null: this edit had already been applied (or is too old) and was skipped. */
  async function applyOne(entry: WriteEntry, applied: Record<string, number>): Promise<R | null> {
    if (applied[entry.id] || now() - entry.at > WRITE_TTL_MS || (entry.attempts || 0) >= WRITE_MAX_ATTEMPTS) {
      await area.remove(entry.id);
      return null;
    }
    let res: R;
    try {
      res = await apply(entry);
    } catch (e) {
      await area.set({ [entry.id]: { ...entry, attempts: (entry.attempts || 0) + 1 } });
      throw e;
    }
    if (res.signedOut) return res;
    applied[entry.id] = now();
    await area.set({ [APPLIED_KEY]: applied });
    await area.remove(entry.id);
    return res;
  }

  /** Pending edits made before `before`, oldest first; stops at one that doesn't land. */
  async function drain(applied: Record<string, number>, before = Infinity): Promise<number> {
    const ids = sortWriteIds(await area.keys()).filter((id) => writeIdAt(id) < before);
    if (!ids.length) return 0;
    const got = await area.get(ids);
    let done = 0;
    for (const id of ids) {
      const e = got[id];
      if (!validWriteEntry(e)) { await area.remove(id); continue; }
      const res = await applyOne(e, applied); // a throw stops the drain: order is kept
      if (res?.signedOut) break;
      if (res) done++;
    }
    return done;
  }

  return {
    /** A live edit from a page: older pending edits first, then this one, once. Null = already applied. */
    applyLive(entry: WriteEntry): Promise<R | null> {
      return serial(async () => {
        const applied = await loadApplied();
        await drain(applied, entry.at);
        return applyOne(entry, applied);
      });
    },
    /** Every pending edit (the minute replay). Returns how many were applied. */
    replay(): Promise<number> {
      return serial(async () => drain(await loadApplied()));
    },
  };
}
