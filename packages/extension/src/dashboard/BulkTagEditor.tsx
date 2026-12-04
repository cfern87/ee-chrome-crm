// Tags for a selection of contacts: the tag picker in bulk mode.
//
// Shows how many of the selected contacts already hold each tag (all, some or
// none), stages every click, and writes nothing until Apply — then one remove
// and one add per contact, in a single batch. The old pane wrote on every
// click and couldn't show who already had a tag.

import React, { useMemo } from 'react';
import { TagPicker } from './TagPicker';
import { bulkCounts, bulkTagMutations } from '../tagPicker';
import type { Conversation, Tag, TagGroup } from '../storage';
import type { Mutation } from '../mutations';

export function BulkTagEditor({ tags, groups, contacts, onApply, disabled }: {
  tags: Record<string, Tag>;
  groups: Record<string, TagGroup>;
  /** The selected contacts. */
  contacts: Conversation[];
  onApply: (mutations: Mutation[]) => void | Promise<void>;
  disabled?: boolean;
}) {
  const counts = useMemo(() => bulkCounts(contacts), [contacts]);
  const n = contacts.length;
  return (
    <TagPicker
      mode="bulk"
      label={`Edit tags for ${n} contact${n === 1 ? '' : 's'}`}
      triggerLabel={`Edit tags for ${n}…`}
      tags={tags}
      groups={groups}
      disabled={disabled || n === 0}
      bulk={{
        counts,
        total: n,
        onApply: (edits) => onApply(bulkTagMutations(contacts.map((c) => c.id), edits)),
      }}
    />
  );
}
