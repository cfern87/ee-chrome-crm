// The one way saved searches are listed for picking: in the user's own order
// (the arrows under Contacts → Advanced search → Manage) or A–Z, chosen with
// the same toggle wherever the list appears. The choice is shared: set it in one
// place and every other list follows, on this computer and the user's others.
//
// It is synced with the Personal workspace (savedSearchSort.ts), so it is read
// from there rather than from whichever store is open.

import React, { useMemo, useSyncExternalStore } from 'react';
import { color, radius } from '../ui/primitives';
import { sortSavedSearches, type SavedSearch } from '../search';
import { STORAGE_KEY, loadStoreIn, readPersonalCache } from '../storage';
import { PERSONAL_WORKSPACE } from '../team';
import { readSavedSearchSort, type SavedSearchSort, type SavedSearchSortPref } from '../savedSearchSort';

const listeners = new Set<() => void>();
let pref: SavedSearchSortPref | null = null;
let stopWatching: (() => void) | null = null;

function show(next: SavedSearchSortPref | null): void {
  pref = next;
  listeners.forEach((l) => l());
}

/** A read of Personal. An older one never undoes a click still being saved. */
function adopt(settings: Record<string, unknown> | undefined): void {
  const loaded = readSavedSearchSort(settings);
  if (loaded && (!pref || loaded.at >= pref.at)) show(loaded);
}

/** Started by the first list shown, then kept for the life of the page. */
function watch(): () => void {
  let live = true;
  const read = (load: () => Promise<{ settings?: Record<string, unknown> } | null>) => {
    // Unreadable (signed out, extension reloading): the lists stay as they are.
    void load().then((s) => { if (live) adopt(s?.settings); }).catch(() => {});
  };
  // This computer's copy first, then a reconciled one: with a team open nothing
  // else on this page reads Personal, where another computer's choice arrives.
  read(readPersonalCache);
  read(() => loadStoreIn(PERSONAL_WORKSPACE));

  const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === 'local' && changes[STORAGE_KEY]) adopt(changes[STORAGE_KEY].newValue?.settings);
  };
  try { chrome.storage.onChanged.addListener(onChanged); } catch { /* not in an extension (tests) */ }
  return () => {
    live = false;
    try { chrome.storage.onChanged.removeListener(onChanged); } catch { /* as above */ }
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  stopWatching ||= watch();
  return () => { listeners.delete(listener); };
}

const currentSort = (): SavedSearchSort => pref?.mode ?? 'manual';

function chooseSort(mode: SavedSearchSort): void {
  // Later than the choice it replaces even if the computer that made that one
  // has a fast clock.
  const at = Math.max(Date.now(), (pref?.at ?? 0) + 1);
  show({ mode, at });
  try {
    chrome.runtime.sendMessage(
      { type: 'MUTATE_STORE', payload: { mutations: [{ op: 'setSavedSearchSort', mode, at }], workspace: PERSONAL_WORKSPACE, here: true } },
      (res?: { success?: boolean; error?: string }) => {
        if (chrome.runtime.lastError || !res?.success) console.warn('[CRM] saved search sort not saved:', chrome.runtime.lastError?.message || res?.error);
      },
    );
  } catch (e) {
    console.warn('[CRM] saved search sort not saved:', e);
  }
}

/** Forget what was read, so each test starts as a freshly opened page. */
export function resetSavedSearchSort(): void {
  stopWatching?.();
  stopWatching = null;
  pref = null;
}

export function useSavedSearchSort(): [SavedSearchSort, (next: SavedSearchSort) => void] {
  return [useSyncExternalStore(subscribe, currentSort), chooseSort];
}

export function orderSavedSearches(searches: Record<string, SavedSearch>, sort: SavedSearchSort): SavedSearch[] {
  // Starting from the manual order also settles ties between equal names.
  const manual = sortSavedSearches(searches);
  if (sort === 'manual') return manual;
  return manual.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
}

/** The saved searches in the order currently chosen. */
export function useOrderedSavedSearches(searches: Record<string, SavedSearch> | undefined): SavedSearch[] {
  const [sort] = useSavedSearchSort();
  return useMemo(() => orderSavedSearches(searches || {}, sort), [searches, sort]);
}

const SORT_OPTIONS: { value: SavedSearchSort; label: string; title: string }[] = [
  { value: 'manual', label: 'Manual', title: 'Your own order — set it with the arrows in Contacts → Advanced search → Manage' },
  { value: 'az', label: 'A–Z', title: 'Alphabetical by name' },
];

export function SavedSearchSortToggle() {
  const [sort, setSort] = useSavedSearchSort();
  return (
    <span
      role="group"
      aria-label="Sort saved searches"
      data-saved-search-sort
      style={{
        display: 'inline-flex', flexShrink: 0, overflow: 'hidden',
        border: `1px solid ${color.border.control}`, borderRadius: radius.sm,
      }}
    >
      {SORT_OPTIONS.map((o) => {
        const on = o.value === sort;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={on}
            title={o.title}
            onClick={() => setSort(o.value)}
            style={{
              border: 'none', padding: '4px 7px', fontSize: 11, fontWeight: 600, lineHeight: 1.4,
              cursor: 'pointer', whiteSpace: 'nowrap',
              background: on ? color.text.secondary : color.surface.raised,
              color: on ? color.surface.raised : color.text.muted,
            }}
          >
            {o.label}
          </button>
        );
      })}
    </span>
  );
}

export interface SavedSearchSelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'children'> {
  savedSearches: Record<string, SavedSearch> | undefined;
  /** Options above the searches (a placeholder). */
  before?: React.ReactNode;
  /** Options below them ("Custom search…"). */
  after?: React.ReactNode;
  optionLabel?: (search: SavedSearch) => React.ReactNode;
  optionTitle?: (search: SavedSearch) => string;
  /** Off for a second list right beside one that already shows the toggle. */
  sortToggle?: boolean;
  /** For the select and its toggle together; `style` is the select's own. */
  wrapperStyle?: React.CSSProperties;
}

/**
 * A dropdown of saved searches with the sort toggle beside it. Every other prop
 * goes to the <select>; pass `className="crm-select"` for the form-field look.
 */
export function SavedSearchSelect({
  savedSearches, before, after, optionLabel, optionTitle, sortToggle = true, wrapperStyle, ...select
}: SavedSearchSelectProps) {
  const searches = useOrderedSavedSearches(savedSearches);
  return (
    <span style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, minWidth: 0, ...wrapperStyle }}>
      <select {...select}>
        {before}
        {searches.map((s) => (
          <option key={s.id} value={s.id} title={optionTitle?.(s)}>
            {optionLabel ? optionLabel(s) : s.name}
          </option>
        ))}
        {after}
      </select>
      {sortToggle && searches.length > 1 && <SavedSearchSortToggle />}
    </span>
  );
}
