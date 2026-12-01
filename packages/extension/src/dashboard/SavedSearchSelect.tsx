// The one way saved searches are listed for picking: in the user's own order
// (the arrows under Contacts → Advanced search → Manage) or A–Z, chosen at the
// foot of the dropdown itself — it only matters while the list is open. The
// choice is shared: set it in one place and every other list follows, on this
// computer and the user's others.
//
// It is a synced preference (ui/prefs.ts).

import React, { useMemo } from 'react';
import { color, radius } from '../ui/primitives';
import { useSyncedPref } from '../ui/prefs';
import { sortSavedSearches, type SavedSearch } from '../search';

export type SavedSearchSort = 'manual' | 'az';

export function useSavedSearchSort(): [SavedSearchSort, (next: SavedSearchSort) => void] {
  const [sort, setSort] = useSyncedPref<string>('savedSearchSort', 'manual');
  return [sort === 'az' ? 'az' : 'manual', setSort];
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

/** The same choice as buttons, for a picker that isn't a dropdown. */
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

/** Marks the options that sort the list rather than pick from it. */
const SORT_VALUE = 'crm-sort:';

export interface SavedSearchSelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'children' | 'value'> {
  savedSearches: Record<string, SavedSearch> | undefined;
  value: string;
  /** Options above the searches (a placeholder). */
  before?: React.ReactNode;
  /** Options below them ("Custom search…"). */
  after?: React.ReactNode;
  optionLabel?: (search: SavedSearch) => string;
  optionTitle?: (search: SavedSearch) => string;
}

/**
 * A dropdown of saved searches, ending in the sort choice. `onChange` only
 * hears about real picks. Every other prop goes to the <select>; pass
 * `className="crm-select"` for the form-field look.
 */
export function SavedSearchSelect({
  savedSearches, before, after, optionLabel, optionTitle, onChange, ...select
}: SavedSearchSelectProps) {
  const [sort, setSort] = useSavedSearchSort();
  const searches = useOrderedSavedSearches(savedSearches);
  return (
    <select
      {...select}
      onChange={(e) => {
        const el = e.currentTarget as HTMLSelectElement & { showPicker?: () => void };
        const chosen = SORT_OPTIONS.find((o) => SORT_VALUE + o.value === el.value);
        if (!chosen) { onChange?.(e); return; }
        el.value = select.value; // sorting isn't picking
        setSort(chosen.value);
        // Back open, to pick from the re-sorted list. Where the browser won't,
        // the next click shows it.
        requestAnimationFrame(() => { try { el.showPicker?.(); } catch { /* not allowed */ } });
      }}
    >
      {before}
      {searches.map((s) => (
        <option key={s.id} value={s.id} title={optionTitle?.(s)}>
          {optionLabel ? optionLabel(s) : s.name}
        </option>
      ))}
      {after}
      {searches.length > 1 && (
        <optgroup label="Sort this list">
          {SORT_OPTIONS.map((o) => (
            <option key={o.value} value={SORT_VALUE + o.value} title={o.title}>
              {o.value === sort ? '✓ ' : '\u2003 '}{o.label}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}
