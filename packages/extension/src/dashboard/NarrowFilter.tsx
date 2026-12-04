// "Further narrow these results": extra advanced-search conditions an action
// puts on top of a saved search, without touching the search itself. Stored as
// the action's own filter (Automation.when), so it holds however the action is
// started and on every computer that runs it. Off, it takes one line.

import React, { useRef } from 'react';
import { emptyQuery, newCondition, type QueryGroup } from '../search';
import type { Store } from '../storage';
import { QueryEditor } from './SearchBuilder';
import { Stack, Text, Toggle, color, space } from '../ui/primitives';

/** Starts on a tag condition, the commonest way to narrow a list. */
export function startingFilter(): QueryGroup {
  return { ...emptyQuery(), children: [newCondition('tags', 'tags')] };
}

export function NarrowFilter({ when, store, onChange, hint }: {
  when: QueryGroup | undefined;
  store: Store;
  /** Called on every edit, so Save never takes a stale filter. */
  onChange: (next: QueryGroup | undefined) => void;
  hint?: React.ReactNode;
}) {
  // Kept when switched off, so switching it back on doesn't mean rebuilding it.
  const removed = useRef<QueryGroup | null>(null);
  return (
    <Stack gap="xs">
      <Toggle
        labelFirst={false}
        label="Further narrow these results"
        checked={!!when}
        onChange={(e) => {
          if (e.target.checked) { onChange(removed.current || startingFilter()); return; }
          removed.current = when || null;
          onChange(undefined);
        }}
      />
      {when && (
        <div
          role="group"
          aria-label="Further narrow these results"
          style={{ display: 'flex', flexDirection: 'column', gap: space.xs, paddingLeft: space.md, borderLeft: `2px solid ${color.border.subtle}` }}
        >
          <Text size="small" tone="muted">
            Only people in the saved search who <strong>also</strong> match this. The saved search itself isn’t changed.
            {hint && <> {hint}</>}
          </Text>
          <QueryEditor
            query={when}
            onChange={onChange}
            tags={store.tags}
            tagGroups={store.tagGroups}
            fieldDefs={store.fieldDefs}
            savedSearches={store.savedSearches}
          />
        </div>
      )}
    </Stack>
  );
}
