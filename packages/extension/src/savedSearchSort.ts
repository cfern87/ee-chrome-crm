// How saved searches are listed — in the user's own order or A–Z.
//
// One choice per PERSON: it lives in the Personal workspace's settings, so it
// syncs to their other computers (newest choice wins, see settingsMerge.ts
// stampedKeys) and picking it never re-sorts a teammate's lists, whichever
// workspace is open.

import type { SettingsBag } from './settingsMerge';

export const SAVED_SEARCH_SORT_KEY = 'savedSearchSort';

export type SavedSearchSort = 'manual' | 'az';

export interface SavedSearchSortPref {
  mode: SavedSearchSort;
  /** When it was chosen, for last-write-wins across machines. */
  at: number;
}

/** The saved choice, or null when none was made (or it's unreadable). */
export function readSavedSearchSort(settings: SettingsBag | undefined): SavedSearchSortPref | null {
  const raw = settings?.[SAVED_SEARCH_SORT_KEY];
  if (!raw || typeof raw !== 'object') return null;
  const { mode, at } = raw as { mode?: unknown; at?: unknown };
  if ((mode !== 'manual' && mode !== 'az') || typeof at !== 'number' || !Number.isFinite(at)) return null;
  return { mode, at };
}

export function writeSavedSearchSort(settings: SettingsBag | undefined, pref: SavedSearchSortPref): SettingsBag {
  return { ...(settings || {}), [SAVED_SEARCH_SORT_KEY]: { mode: pref.mode, at: pref.at } };
}

/**
 * `next` with the choice `previous` holds when that one is newer — a whole-store
 * save built from a copy read before the choice was made must not undo it.
 */
export function keepNewerSavedSearchSort(previous: SettingsBag | undefined, next: SettingsBag): SettingsBag {
  const before = readSavedSearchSort(previous);
  if (!before || before.at <= (readSavedSearchSort(next)?.at ?? -Infinity)) return next;
  return writeSavedSearchSort(next, before);
}
