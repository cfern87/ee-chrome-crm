// The panel header's "+ Tag": search every tag and put one on the contact
// without opening any section of the panel.
//
// The logic half only (what to list, what a pick writes); content.ts draws it.
// Plain module with no React, for the same reason as funnel.ts.

import { tagGroupMode, type Conversation, type Tag, type TagGroup } from './storage';
import type { Mutation } from './mutations';
import { bucketTagsByGroup } from './tagGrouping';
import { funnelsFor, isExclusiveFunnel, isFunnelHiddenFor, stageEditsFor } from './funnel';

export interface QuickTagOption {
  tag: Tag;
  /** The contact already has it: listed so a search for it finds it, not pickable. */
  held: boolean;
  /** The tag's group and what picking it does there. '' for an ungrouped tag. */
  hint: string;
}

/** Names of the tags that picking `tagId` would take off the contact. */
function replacedBy(conv: Conversation, tag: Tag, tags: Record<string, Tag>, groups: Record<string, TagGroup>): string[] {
  const group = tag.groupId ? groups[tag.groupId] : undefined;
  if (!group) return [];
  const oneAtATime = tagGroupMode(group) === 'single' || (!!group.funnel && isExclusiveFunnel(group));
  if (!oneAtATime) return [];
  return conv.tags.filter((id) => id !== tag.id && tags[id]?.groupId === group.id).map((id) => tags[id].name);
}

/** 0 = name starts with the query, 1 = a later word does, 2 = contains it, 3 = only the group name matches. */
function matchRank(name: string, groupName: string, q: string): number | null {
  const n = name.toLowerCase();
  if (n.startsWith(q)) return 0;
  if (n.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(q))) return 1;
  if (n.includes(q)) return 2;
  return groupName.toLowerCase().includes(q) ? 3 : null;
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
  const q = query.trim().toLowerCase();
  const ordered = bucketTagsByGroup(Object.values(tags), groups).flatMap((b) => b.tags);
  const funnels = funnelsFor(conv, tags, groups);

  const rows: Array<QuickTagOption & { rank: number }> = [];
  for (const tag of ordered) {
    const group = tag.groupId ? groups[tag.groupId] : undefined;
    const rank = q ? matchRank(tag.name, group?.name || '', q) : 0;
    if (rank === null) continue;
    const held = conv.tags.includes(tag.id);
    const parts: string[] = [];
    if (group) {
      parts.push(group.name);
      const view = funnels.find((v) => v.group.id === group.id);
      if (view) parts.push(`stage ${view.stages.findIndex((s) => s.id === tag.id) + 1} of ${view.stages.length}`);
      const replaced = held ? [] : replacedBy(conv, tag, tags, groups);
      if (replaced.length) parts.push(`replaces ${replaced.join(', ')}`);
    }
    rows.push({ tag, held, hint: parts.join(' · '), rank });
  }
  // Stable sort: equal ranks keep the group order they came in.
  rows.sort((a, b) => Number(a.held) - Number(b.held) || a.rank - b.rank);
  return rows.map(({ tag, held, hint }) => ({ tag, held, hint }));
}

export interface QuickTagPick {
  /** Empty when there is nothing to do (unknown tag, or already held). */
  mutations: Mutation[];
  /** The funnel to put in front of the user afterwards, when the tag is a stage of one. */
  funnelGroupId: string | null;
  /** One line saying what happened. */
  notice: string;
}

/**
 * What picking `tagId` writes. A funnel stage behaves like a click on that stage
 * in the funnel bar (so a one-tag-at-a-time funnel clears the others), and a
 * funnel hidden for this contact is shown again — otherwise the pick would
 * appear to do nothing. Single-choice groups need no special case: the mutation
 * layer clears their other tag on addTags.
 */
export function quickTagPick(
  conv: Conversation,
  tagId: string,
  tags: Record<string, Tag>,
  groups: Record<string, TagGroup>,
): QuickTagPick {
  const tag = tags[tagId];
  if (!tag || conv.tags.includes(tagId)) return { mutations: [], funnelGroupId: null, notice: '' };

  const replaced = replacedBy(conv, tag, tags, groups);
  const notice = `Added ${tag.name}${replaced.length ? ` · replaced ${replaced.join(', ')}` : ''}`;
  const view = funnelsFor(conv, tags, groups).find((v) => v.group.id === tag.groupId);
  if (!view) {
    return { mutations: [{ op: 'addTags', conversationId: conv.id, tagIds: [tagId] }], funnelGroupId: null, notice };
  }

  const edits = stageEditsFor(view, conv, view.stages.findIndex((s) => s.id === tagId));
  const mutations: Mutation[] = [];
  // Remove first, so the contact is never momentarily at two exclusive stages.
  if (edits.remove.length) mutations.push({ op: 'removeTags', conversationId: conv.id, tagIds: edits.remove });
  if (edits.add.length) mutations.push({ op: 'addTags', conversationId: conv.id, tagIds: edits.add });
  if (isFunnelHiddenFor(conv, view.group)) {
    mutations.push({ op: 'setFunnelHidden', conversationId: conv.id, groupId: view.group.id, hidden: false });
  }
  return { mutations, funnelGroupId: view.group.id, notice };
}
