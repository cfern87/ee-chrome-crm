// How the user likes things shown: sort orders, grouping, collapsed sections,
// column widths, dismissed suggestions.
//
// One set per PERSON. It lives in the Personal workspace's settings, so it
// syncs to their other computers (newest choice wins) and changing it never
// changes what a teammate sees, whichever workspace is open. A choice about how
// the app looks is never kept on one computer only.
//
// Two shapes:
//   * a value — one settings key per preference, `ui:<name>`, stamped with when
//     it was chosen (settingsMerge.ts keeps the newer);
//   * the ignored duplicate suggestions — a list two computers add to
//     independently, so it merges record by record (a settings collection).
//
// uiPrefStore.ts is how pages read and write these.

import { mergeCollection, writeCollection, type SettingsBag, type SettingsCollection } from './settingsMerge';

export type UiPrefValue = string | number | boolean;

export interface UiPref {
  value: UiPrefValue;
  /** When it was chosen, for last-write-wins across computers. */
  at: number;
}

const PREFIX = 'ui:';

export const uiPrefKey = (name: string) => PREFIX + name;
export const isUiPrefKey = (key: string) => key.startsWith(PREFIX);
export const uiPrefName = (key: string) => key.slice(PREFIX.length);

/** The saved choice, or null when none was made (or it's unreadable). */
export function readUiPref(settings: SettingsBag | undefined, name: string): UiPref | null {
  const raw = settings?.[uiPrefKey(name)];
  if (!raw || typeof raw !== 'object') return null;
  const { value, at } = raw as { value?: unknown; at?: unknown };
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return null;
  return { value, at };
}

// ---- ignored duplicate suggestions ----------------------------------------

export interface IgnoredDuplicate {
  /** contacts.duplicateGroupKey of the suggestion. */
  id: string;
  at: number;
}

export const IGNORED_DUPLICATE_COLLECTION: SettingsCollection<IgnoredDuplicate> = {
  key: 'ignoredDuplicates',
  deletedKey: 'ignoredDuplicatesDeleted',
  // In Chrome Sync mode the whole settings bag shares one 8 KB item.
  max: 100,
  readAll(settings) {
    const raw = settings?.[this.key];
    if (!Array.isArray(raw)) return [];
    return (raw as unknown[])
      .filter((r): r is IgnoredDuplicate => !!r && typeof (r as IgnoredDuplicate).id === 'string' && Number.isFinite((r as IgnoredDuplicate).at))
      .sort(this.compare);
  },
  id: (r) => r.id,
  // Newest first, so it is the oldest that falls off a full list.
  compare: (x, y) => y.at - x.at || x.id.localeCompare(y.id),
  revision: (r) => r.at,
  stamp: (r, now) => ({ ...r, at: now }),
  content: (r) => r.id,
};

// ---- edits ----------------------------------------------------------------

export type UiMutation =
  | { op: 'setUiPref'; name: string; value: UiPrefValue; at: number }
  | { op: 'setDuplicateIgnored'; key: string; ignored: boolean; at: number };

/**
 * `settings` with one edit applied — the same object when it changes nothing,
 * including when something newer is already there. Used by the background
 * (mutations.ts) and by a page showing its own click before the save lands.
 */
export function applyUiMutation(settings: SettingsBag, m: UiMutation): SettingsBag {
  if (m.op === 'setUiPref') {
    const current = readUiPref(settings, m.name);
    if (current && current.at >= m.at) return settings;
    return { ...settings, [uiPrefKey(m.name)]: { value: m.value, at: m.at } };
  }
  const spec = IGNORED_DUPLICATE_COLLECTION;
  const list = spec.readAll(settings);
  const present = list.some((r) => r.id === m.key);
  if (!m.ignored) {
    return present ? writeCollection(spec, settings, list.filter((r) => r.id !== m.key), m.at) : settings;
  }
  const deletedAt = (settings[spec.deletedKey] as Record<string, number> | undefined)?.[m.key];
  if (present || (deletedAt !== undefined && deletedAt >= m.at)) return settings;
  // A full list drops its oldest to make room for a newer one, never for an older.
  if (list.length >= spec.max && list[list.length - 1].at >= m.at) return settings;
  return writeCollection(spec, settings, [{ id: m.key, at: m.at }, ...list], m.at);
}

/**
 * `next` with whatever `previous` holds that is newer — a whole-store save built
 * from a copy read before a choice was made must not undo it. No such save ever
 * means to change these: they are only edited through applyUiMutation.
 */
export function keepSavedUiState(previous: SettingsBag | undefined, next: SettingsBag): SettingsBag {
  if (!previous) return next;
  const out = { ...next };
  for (const key of Object.keys(previous).filter(isUiPrefKey)) {
    const before = readUiPref(previous, uiPrefName(key));
    if (before && before.at > (readUiPref(next, uiPrefName(key))?.at ?? -Infinity)) out[key] = previous[key];
  }
  const { key, deletedKey } = IGNORED_DUPLICATE_COLLECTION;
  if (previous[key] !== undefined || previous[deletedKey] !== undefined) {
    const merged = mergeCollection(IGNORED_DUPLICATE_COLLECTION, previous, next);
    delete out[key];
    delete out[deletedKey];
    Object.assign(out, merged);
  }
  return out;
}
