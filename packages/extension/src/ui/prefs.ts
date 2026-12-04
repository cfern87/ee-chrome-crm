// UI preferences in the dashboard: sidebar collapsed, contact-list column width,
// how lists are sorted and grouped.
//
// They sync with the user's Personal workspace (see ../uiPrefs.ts), so every
// computer looks the same. localStorage holds a copy only so the first paint
// doesn't flash the defaults; it is never the record.

import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { loadStoreIn } from '../storage';
import { PERSONAL_WORKSPACE } from '../team';
import { createPrefStore, type PrefCache } from '../uiPrefStore';
import { IGNORED_DUPLICATE_COLLECTION, readUiPref, type UiMutation, type UiPrefValue } from '../uiPrefs';

const PREFIX = 'crm.ui.';

/** Every dashboard preference, for handing over the ones made before they synced. */
const NAMES = [
  'contactListWidth', 'contactsPageSize', 'dashboard.reportPromptDismissed', 'railCollapsed', 'savedSearchSort',
  'searchTagsGrouped', 'settingsView', 'tagFilterCollapsed', 'tagFilterMode', 'tagFilterShowHidden', 'tagPickerRecent',
  'tagPickerSort', 'tagsGrouped',
];
const OLD_IGNORED_KEY = PREFIX + 'ignoredDuplicates';

/** Used only when localStorage refuses, so a click still shows. */
const unstored = new Map<string, UiPrefValue>();

const cache: PrefCache = {
  get(name) {
    if (unstored.has(name)) return unstored.get(name);
    try {
      const raw = window.localStorage.getItem(PREFIX + name);
      return raw === null ? undefined : (JSON.parse(raw) as UiPrefValue);
    } catch {
      return undefined; // storage disabled, or a value written by an older build
    }
  },
  set(name, value) {
    try {
      window.localStorage.setItem(PREFIX + name, JSON.stringify(value));
      unstored.delete(name);
    } catch {
      unstored.set(name, value);
    }
  },
};

function oldIgnored(): string[] {
  try {
    const list = JSON.parse(window.localStorage.getItem(OLD_IGNORED_KEY) || '[]');
    return Array.isArray(list) ? list.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

const store = createPrefStore({
  cache,
  // With a team open nothing else on this page reads Personal, where another
  // computer's choices arrive.
  refresh: () => loadStoreIn(PERSONAL_WORKSPACE),
  legacy: {
    read(settings, at) {
      const out: UiMutation[] = [];
      // The saved-search order was synced under its own key for a few hours.
      const sort = (settings.savedSearchSort as { mode?: unknown } | undefined)?.mode;
      if (typeof sort === 'string') out.push({ op: 'setUiPref', name: 'savedSearchSort', value: sort, at });
      for (const name of NAMES) {
        const value = cache.get(name);
        if (value !== undefined && !readUiPref(settings, name)) out.push({ op: 'setUiPref', name, value, at });
      }
      for (const key of oldIgnored()) out.push({ op: 'setDuplicateIgnored', key, ignored: true, at });
      return out;
    },
    // Removed once saved: a suggestion restored later must stay restored.
    saved() {
      try { window.localStorage.removeItem(OLD_IGNORED_KEY); } catch { /* none to remove */ }
    },
  },
});

/** Forget what was read, so each test starts as a freshly opened page. */
export function resetSyncedPrefs(): void {
  unstored.clear();
  store.stop();
}

/**
 * `useState`, but the user's saved choice, shared by every component that asks
 * for the same name.
 *
 * Every change is a store write: callers that change the value continuously (a
 * drag) should hold the live value in their own state and call this once at the
 * end.
 *
 * `follow: false` is for where the user is (which tab is open): the saved value
 * is where the component starts, and a change made elsewhere doesn't move them.
 */
export function useSyncedPref<T extends UiPrefValue>(
  name: string, fallback: T, { follow = true }: { follow?: boolean } = {},
): [T, (next: T | ((prev: T) => T)) => void] {
  const saved = useSyncExternalStore(store.subscribe, () => store.current(name));
  const synced = (typeof saved === typeof fallback ? saved : fallback) as T;
  const [own, setOwn] = useState(synced);
  const value = follow ? synced : own;

  const latest = useRef(value);
  latest.current = value;
  const set = useCallback((next: T | ((prev: T) => T)) => {
    const resolved = typeof next === 'function' ? next(latest.current) : next;
    if (resolved === latest.current) return;
    latest.current = resolved;
    setOwn(resolved);
    store.set(name, resolved);
  }, [name]);

  return [value, set];
}

/** The duplicate suggestions the user has rejected, and how to change that. */
export function useIgnoredDuplicates(): { ignored: Set<string>; setIgnored: (key: string, ignored: boolean) => void } {
  const settings = useSyncExternalStore(store.subscribe, store.settings);
  const ignored = useMemo(() => new Set(IGNORED_DUPLICATE_COLLECTION.readAll(settings).map((r) => r.id)), [settings]);
  const setIgnored = useCallback((key: string, on: boolean) => {
    // Later than what it replaces, even if another computer's clock is fast.
    const settings = store.settings();
    const record = IGNORED_DUPLICATE_COLLECTION.readAll(settings).find((r) => r.id === key);
    const deletedAt = (settings[IGNORED_DUPLICATE_COLLECTION.deletedKey] as Record<string, number> | undefined)?.[key];
    const at = Math.max(Date.now(), (record?.at ?? 0) + 1, (deletedAt ?? 0) + 1);
    void store.mutate([{ op: 'setDuplicateIgnored', key, ignored: on, at }]);
  }, []);
  return { ignored, setIgnored };
}
