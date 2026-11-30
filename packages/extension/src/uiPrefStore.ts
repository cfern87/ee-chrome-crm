// A page's view of the user's UI preferences (uiPrefs.ts): read from the
// Personal workspace, kept current, written through the background.
//
// Used by the dashboard (ui/prefs.ts) and by the panel in Messenger
// (content.ts). Both differ only in where the first-paint copy is kept and in
// what they can read.

import { STORAGE_KEY } from './storage';
import { PERSONAL_WORKSPACE } from './team';
import type { SettingsBag } from './settingsMerge';
import { applyUiMutation, isUiPrefKey, readUiPref, uiPrefName, type UiMutation, type UiPrefValue } from './uiPrefs';

/** The copy a page paints from, before (and between) reads of the store. */
export interface PrefCache {
  get(name: string): UiPrefValue | undefined;
  set(name: string, value: UiPrefValue): void;
}

export function memoryCache(): PrefCache {
  const values = new Map<string, UiPrefValue>();
  return { get: (name) => values.get(name), set: (name, value) => { values.set(name, value); } };
}

/**
 * Choices this computer made before preferences synced. They are handed over
 * once Personal has been read, stamped so low that any real choice, made on any
 * computer, outranks them.
 */
export interface LegacyPrefs {
  read(settings: SettingsBag, at: number): UiMutation[] | Promise<UiMutation[]>;
  /** Everything handed over is saved. */
  saved?(): void;
}

export interface PrefStoreOptions {
  cache?: PrefCache;
  legacy?: LegacyPrefs;
  /**
   * Reconcile this computer's copy of Personal with the synced one, for a page
   * able to. The copy is read again afterwards.
   */
  refresh?: () => Promise<unknown>;
}

export interface PrefStore {
  /** The value to show now, or undefined when none is known. */
  current(name: string): UiPrefValue | undefined;
  /** Personal's settings as far as this page knows them, own edits included. */
  settings(): SettingsBag;
  set(name: string, value: UiPrefValue): void;
  /** Apply edits here at once and save them. False when the save failed. */
  mutate(mutations: UiMutation[]): Promise<boolean>;
  /** Reading starts with the first subscriber (or ready) and lasts until stop. */
  subscribe(listener: () => void): () => void;
  /** Resolves once this computer's copy of Personal has been read. */
  ready(): Promise<void>;
  /** Forget everything, as if the page had just opened. */
  stop(): void;
}

function readLocalSettings(): Promise<SettingsBag | null> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(STORAGE_KEY, (res) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        const store = res?.[STORAGE_KEY] as { settings?: SettingsBag } | undefined;
        resolve(store ? store.settings || {} : null);
      });
    } catch {
      resolve(null); // not in an extension, or it was reloaded
    }
  });
}

function save(mutations: UiMutation[]): Promise<boolean> {
  return new Promise((resolve) => {
    const failed = (why: unknown) => { console.warn('[CRM] preference not saved:', why); resolve(false); };
    try {
      chrome.runtime.sendMessage(
        { type: 'MUTATE_STORE', payload: { mutations, workspace: PERSONAL_WORKSPACE, here: true } },
        (res?: { success?: boolean; error?: string }) => {
          if (chrome.runtime.lastError || !res?.success) failed(chrome.runtime.lastError?.message || res?.error);
          else resolve(true);
        },
      );
    } catch (e) {
      failed(e);
    }
  });
}

export function createPrefStore(options: PrefStoreOptions = {}): PrefStore {
  const listeners = new Set<() => void>();
  let cache = options.cache || memoryCache();
  let visible: SettingsBag = {};
  /** Own edits a read of Personal hasn't shown yet. */
  let pending: UiMutation[] = [];
  let started: Promise<void> | null = null;
  let stopWatching: (() => void) | null = null;
  /** Bumped by stop, so a read still in flight lands nowhere. */
  let generation = 0;

  function publish(): void {
    for (const key of Object.keys(visible).filter(isUiPrefKey)) {
      const pref = readUiPref(visible, uiPrefName(key));
      if (pref) cache.set(uiPrefName(key), pref.value);
    }
    listeners.forEach((l) => l());
  }

  /** A read of Personal, with own edits it doesn't have yet laid back over it. */
  function adopt(settings: SettingsBag): void {
    visible = settings;
    pending = pending.filter((m) => {
      const next = applyUiMutation(visible, m);
      if (next === visible) return false;
      visible = next;
      return true;
    });
    publish();
  }

  function mutate(mutations: UiMutation[]): Promise<boolean> {
    const changing = mutations.filter((m) => {
      const next = applyUiMutation(visible, m);
      if (next === visible) return false;
      visible = next;
      return true;
    });
    if (!changing.length) return Promise.resolve(true);
    pending.push(...changing);
    publish();
    return save(changing);
  }

  async function start(): Promise<void> {
    const mine = generation;
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[STORAGE_KEY]) adopt(changes[STORAGE_KEY].newValue?.settings || {});
    };
    try {
      chrome.storage.onChanged.addListener(onChanged);
      stopWatching = () => { try { chrome.storage.onChanged.removeListener(onChanged); } catch { /* reloaded */ } };
    } catch { /* not in an extension (tests) */ }

    const local = await readLocalSettings();
    if (mine !== generation) return;
    if (local) adopt(local);

    // Not awaited by ready(): it can take a network round trip.
    void (async () => {
      let known = !!local;
      if (options.refresh) {
        try { await options.refresh(); } catch { /* signed out or offline: the local copy stands */ }
        // Read back rather than trust what refresh returned, which can be a
        // moment older than the copy.
        const after = await readLocalSettings();
        if (mine !== generation) return;
        if (after) { adopt(after); known = true; }
      }
      // Only against a real read: handing over onto nothing would look like a
      // first-ever choice for every preference.
      if (!known || !options.legacy) return;
      const old = await options.legacy.read(visible, Date.now() / 1e6);
      if (mine !== generation) return;
      if (await mutate(old)) options.legacy.saved?.();
    })().catch((e) => console.warn('[CRM] could not read preferences:', e));
  }

  const ready = () => (started ||= start());

  return {
    current: (name) => cache.get(name),
    settings: () => visible,
    set(name, value) {
      if (cache.get(name) === value) return;
      // Later than the choice it replaces, even if the computer that made that
      // one has a fast clock.
      const at = Math.max(Date.now(), (readUiPref(visible, name)?.at ?? 0) + 1);
      cache.set(name, value);
      void mutate([{ op: 'setUiPref', name, value, at }]);
    },
    mutate,
    subscribe(listener) {
      listeners.add(listener);
      void ready();
      return () => { listeners.delete(listener); };
    },
    ready,
    stop() {
      generation++;
      stopWatching?.();
      stopWatching = null;
      started = null;
      visible = {};
      pending = [];
      if (!options.cache) cache = memoryCache();
    },
  };
}
