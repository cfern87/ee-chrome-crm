// Secrets kept where content scripts can't read them.
//
// chrome.storage.local is readable by our content script, which runs on
// facebook.com and parses attacker-influenced page DOM. The content script
// genuinely needs that area (panel prefs, pending resolves, the sign-in
// marker), so the area can't be locked to trusted contexts. Instead the
// secrets themselves — the account refresh/access tokens — live in the
// extension origin's IndexedDB, which a content script can't open: its own
// indexedDB is the PAGE's. Security review A6.
//
// Where IndexedDB is missing (unit tests under node), a separate
// chrome.storage.local key stands in, so behaviour is the same.

const DB_NAME = 'crm-secure';
const STORE = 'kv';
const FALLBACK_PREFIX = 'crm_secure_';

/**
 * True in our own pages and the service worker (chrome-extension:// origin),
 * and under node tests. False in a content script, where IndexedDB belongs to
 * the page — secrets must never be written there.
 */
export function isTrustedContext(): boolean {
  try {
    const loc = (globalThis as { location?: { protocol?: string } }).location;
    if (!loc || !loc.protocol) return true; // node / service worker without location
    return loc.protocol === 'chrome-extension:';
  } catch {
    return false;
  }
}

function hasIdb(): boolean {
  return typeof indexedDB !== 'undefined' && !!indexedDB;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
  }
  return dbPromise;
}

function idbRun<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
  }));
}

function chromeLocal(): chrome.storage.LocalStorageArea | null {
  try { return typeof chrome !== 'undefined' && chrome.storage?.local ? chrome.storage.local : null; } catch { return null; }
}

export async function secureGet<T>(key: string): Promise<T | null> {
  if (!isTrustedContext()) return null;
  try {
    if (hasIdb()) return ((await idbRun<T | undefined>('readonly', (s) => s.get(key))) ?? null);
    const area = chromeLocal();
    if (!area) return null;
    const k = FALLBACK_PREFIX + key;
    const res = await new Promise<Record<string, unknown>>((r) => area.get(k, (o) => r(o || {})));
    return (res[k] as T) ?? null;
  } catch {
    return null;
  }
}

export async function secureSet(key: string, value: unknown): Promise<void> {
  if (!isTrustedContext()) return; // never write secrets into a page's storage
  try {
    if (hasIdb()) {
      await idbRun('readwrite', (s) => (value === null ? s.delete(key) : s.put(value, key)));
      return;
    }
    const area = chromeLocal();
    if (!area) return;
    const k = FALLBACK_PREFIX + key;
    await new Promise<void>((r) => (value === null ? area.remove(k, () => r()) : area.set({ [k]: value }, () => r())));
  } catch { /* best effort */ }
}
