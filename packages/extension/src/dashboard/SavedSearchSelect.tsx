// The one way saved searches are listed for picking: in the user's own order
// (the arrows under Contacts → Advanced search → Manage) or A–Z, chosen with
// the same toggle wherever the list appears. The choice is shared: set it in one
// place and every other list follows, on this computer and the user's others.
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
