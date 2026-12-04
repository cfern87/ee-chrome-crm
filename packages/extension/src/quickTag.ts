// The panel header's "+ Tag": search every tag and put several on the contact
// — or take them off — without opening any section of the panel.
//
// The logic half only (what to list, what a click writes); content.ts draws it.
// Rows, order, ranking and hints come from tagPicker.ts, the same as the
// dashboard's picker, so a tag is found in the same place in both.
// Plain module with no React, for the same reason as funnel.ts.

import type { Conversation, Tag, TagGroup } from './storage';
import type { Mutation } from './mutations';
import { funnelsFor, isFunnelHiddenFor } from './funnel';
import { creatableName, replacedNames, tagHint, tagPickerRows, tagPickerSections } from './tagPicker';

export interface QuickTagOption {
  tag: Tag;
  /** The contact already has it: a click takes it off. */
  held: boolean;
  /** The tag's group and what picking it does there. '' for an ungrouped tag. */
  hint: string;
}

/** One line of the "+ Tag" list. */
export type QuickTagRow =
  | { kind: 'heading'; label: string; color?: string }
  | { kind: 'tag'; option: QuickTagOption }
  | { kind: 'create'; name: string };

function toOption(conv: Conversation, tag: Tag, held: boolean, tags: Record<string, Tag>, groups: Record<string, TagGroup>): QuickTagOption {
  return { tag, held, hint: tagHint(tag, tags, groups, { conv, withGroup: true, withHidden: false }) };
}

/**
 * The rows for a search. With no query: every tag, in tag-group order. With one:
 * the matches, best first (a group's name matches all its tags, ranked last).
 * Either way tags the contact already holds sink to the bottom, so the first row
 * — the one Enter picks — is always one that can be added.
 */
export function quickTagOptions(
  conv: Conversation,
  tags: Record<string, Tag>,
  groups: Record<string, TagGroup>,
  query: string,
): QuickTagOption[] {
  return tagPickerRows({ tags, groups, query, conv, heldLast: true })
    .map((r) => toOption(conv, r.tag, r.held, tags, groups));
}

/**
 * What the panel draws. Without a query the tags sit under their group
 * headings, held ones in place (ticked), so the list reads like the contact's
 * own tag sections. While searching it is the ranked list of quickTagOptions,
 * ending in "Create" when no tag has that name yet.
 */
export function quickTagRows(
  conv: Conversation,
  tags: Record<string, Tag>,
  groups: Record<string, TagGroup>,
  query: string,
): QuickTagRow[] {
  if (!query.trim()) {
    const rows = tagPickerRows({ tags, groups, conv });
    return tagPickerSections(rows, { sort: 'group', query: '' }).flatMap((s): QuickTagRow[] => [
      ...(s.label ? [{ kind: 'heading' as const, label: s.label, color: s.color }] : []),
      ...s.rows.map((r) => ({ kind: 'tag' as const, option: toOption(conv, r.tag, r.held, tags, groups) })),
    ]);
  }
  const out: QuickTagRow[] = quickTagOptions(conv, tags, groups, query).map((option) => ({ kind: 'tag', option }));
  const name = creatableName(query, tags);
  if (name) out.push({ kind: 'create', name });
  return out;
}

export interface QuickTagPick {
  /** Empty when there is nothing to do (unknown tag, or already held). */
  mutations: Mutation[];
  /** The funnel to put in front of the user afterwards, when the tag is a stage of one. */
  funnelGroupId: string | null;
  /** One line saying what happened. */
  notice: string;
}

const NOTHING: QuickTagPick = { mutations: [], funnelGroupId: null, notice: '' };

/**
 * What picking `tagId` writes. A funnel hidden for this contact is shown again —
 * otherwise the pick would appear to do nothing. One-tag groups (single choice,
 * exclusive funnels) need no special case: the mutation layer clears their other
 * tag on addTags.
 */
export function quickTagPick(
  conv: Conversation,
  tagId: string,
  tags: Record<string, Tag>,
  groups: Record<string, TagGroup>,
): QuickTagPick {
  const tag = tags[tagId];
  if (!tag || conv.tags.includes(tagId)) return NOTHING;

  const replaced = replacedNames(conv, tag, tags, groups);
  const notice = `Added ${tag.name}${replaced.length ? ` · replaced ${replaced.join(', ')}` : ''}`;
  const mutations: Mutation[] = [{ op: 'addTags', conversationId: conv.id, tagIds: [tagId] }];
  const view = funnelsFor(conv, tags, groups).find((v) => v.group.id === tag.groupId);
  if (!view) return { mutations, funnelGroupId: null, notice };

  if (isFunnelHiddenFor(conv, view.group)) {
    mutations.push({ op: 'setFunnelHidden', conversationId: conv.id, groupId: view.group.id, hidden: false });
  }
  return { mutations, funnelGroupId: view.group.id, notice };
}

/** A click on a row: adds a tag the contact lacks (as quickTagPick), takes off one it holds. */
export function quickTagToggle(
  conv: Conversation,
  tagId: string,
  tags: Record<string, Tag>,
  groups: Record<string, TagGroup>,
): QuickTagPick {
  const tag = tags[tagId];
  if (!tag) return NOTHING;
  if (!conv.tags.includes(tagId)) return quickTagPick(conv, tagId, tags, groups);
  return {
    mutations: [{ op: 'removeTags', conversationId: conv.id, tagIds: [tagId] }],
    funnelGroupId: null,
    notice: `Removed ${tag.name}`,
  };
}

/** The "Create" row: one write that makes the tag and puts it on the contact. */
export function quickTagCreate(conv: Conversation, rawName: string, color: string, id: string, ts: number): QuickTagPick {
  const name = rawName.trim().replace(/\s+/g, ' ');
  if (!name) return NOTHING;
  return {
    mutations: [{ op: 'createTag', tag: { id, name, color, createdAt: ts, updatedAt: ts }, attachTo: conv.id }],
    funnelGroupId: null,
    notice: `Created and added ${name}`,
  };
}
