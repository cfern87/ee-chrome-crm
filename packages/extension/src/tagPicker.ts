// The tag picker's logic: which tags to list for a search, in what order, under
// which headings, with what hint, and what a click or an Apply does.
//
// Every place that chooses tags reads it from here — the dashboard's
// <TagPicker> (Advanced search, the contact card, the list filter, bulk edit,
// actions, follow-ups, campaigns, CSV import) and the Messenger panel's
// "+ Tag" (quickTag.ts). So a tag sits in the same place, is found by the same
// letters and is described the same way wherever it is picked.
//
// Plain module: no React, no DOM, no extension APIs. The content script imports it.

import { holdsOneTag, oneTagRemovals, tagGroupMode, type Conversation, type Tag, type TagGroup } from './storage';
import { tagDisplayOrder, UNGROUPED_KEY } from './tagGrouping';
import type { Mutation } from './mutations';

export { UNGROUPED_KEY };
/** The "Recent" scope: tags this person picked lately, most recent first. */
export const RECENT_KEY = '__recent__';
/** Synced preference names (ui/prefs.ts). */
export const TAG_PICKER_SORT_PREF = 'tagPickerSort';
export const RECENT_TAGS_PREF = 'tagPickerRecent';
export const MAX_RECENT_TAGS = 8;
/** Longest name the picker offers to create. Long enough for any real tag, short enough to fit a chip. */
export const MAX_TAG_NAME = 60;

export type TagPickerSort = 'group' | 'usage' | 'az';
export type TagPickerMode = 'multi' | 'single' | 'bulk';
export type BulkState = 'all' | 'some' | 'none';
export type BulkChange = 'add' | 'remove';

// ---- matching ------------------------------------------------------------

/**
 * How well `query` matches a tag: 0 = the name starts with it, 1 = a later word
 * does, 2 = the name contains it, 3 = only the group's name does; null = no
 * match. An empty query matches everything at 0.
 */
export function tagMatchRank(name: string, groupName: string, query: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const n = name.toLowerCase();
  if (n.startsWith(q)) return 0;
  if (n.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(q))) return 1;
  if (n.includes(q)) return 2;
  return groupName.toLowerCase().includes(q) ? 3 : null;
}

// ---- rows ----------------------------------------------------------------

export interface TagRowsInput {
  tags: Record<string, Tag>;
  groups: Record<string, TagGroup>;
  query?: string;
  /** A group id, UNGROUPED_KEY, RECENT_KEY, or null/undefined for every tag. */
  scope?: string | null;
  /** Recently picked tag ids, most recent first (for RECENT_KEY). */
  recent?: readonly string[];
  sort?: TagPickerSort;
  usage?: ReadonlyMap<string, number>;
  exclude?: (tag: Tag) => boolean;
  /** The contact being tagged: marks held tags and says what a pick replaces. */
  conv?: Conversation;
  /** Sink tags the contact already holds, so the first row is always one to add. */
  heldLast?: boolean;
}

export interface TagRow {
  tag: Tag;
  /** The tag's group id, or UNGROUPED_KEY (also for a group that was deleted). */
  groupKey: string;
  groupLabel: string;
  groupColor?: string;
  /** Funnel position, what a pick replaces, preview-hidden. Joined with " · ". */
  hint: string;
  count: number;
  held: boolean;
  rank: number;
}

const byName = (a: Tag, b: Tag) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });

function orderedGroups(groups: Record<string, TagGroup>): TagGroup[] {
  return Object.values(groups).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
}

/** Every tag in group order: groups by their order, tags by display order, ungrouped last. */
function groupOrdered(tags: Tag[], groups: Record<string, TagGroup>): Tag[] {
  const pos = new Map(orderedGroups(groups).map((g, i) => [g.id, i]));
  const gi = (t: Tag) => (t.groupId && pos.has(t.groupId) ? pos.get(t.groupId)! : Number.MAX_SAFE_INTEGER);
  return tags.slice().sort((a, b) => gi(a) - gi(b) || tagDisplayOrder(a, b));
}

/** "stage 2 of 3" for a funnel stage, else ''. */
function stagePart(tag: Tag, tags: Record<string, Tag>, group: TagGroup | undefined): string {
  if (!group || tagGroupMode(group) !== 'funnel') return '';
  const stages = Object.values(tags).filter((t) => t.groupId === group.id).sort(tagDisplayOrder);
  const i = stages.findIndex((s) => s.id === tag.id);
  return i < 0 ? '' : `stage ${i + 1} of ${stages.length}`;
}

/** Names of the tags adding `tag` would take off `conv` (one-tag groups). */
export function replacedNames(conv: Conversation, tag: Tag, tags: Record<string, Tag>, groups: Record<string, TagGroup>): string[] {
  if (conv.tags.includes(tag.id)) return [];
  const group = tag.groupId ? groups[tag.groupId] : undefined;
  if (!holdsOneTag(group)) return [];
  return oneTagRemovals(conv, [tag.id], tags, groups).remove.map((id) => tags[id]?.name).filter((n): n is string => !!n);
}

/**
 * What a row says beside the tag. `withGroup` adds the group's name first, for
 * lists that have no headings (the Messenger "+ Tag" search).
 */
export function tagHint(
  tag: Tag, tags: Record<string, Tag>, groups: Record<string, TagGroup>,
  opts: { conv?: Conversation; withGroup?: boolean; withHidden?: boolean } = {},
): string {
  const group = tag.groupId ? groups[tag.groupId] : undefined;
  const parts: string[] = [];
  if (group && opts.withGroup) parts.push(group.name);
  const stage = stagePart(tag, tags, group);
  if (stage) parts.push(stage);
  if (opts.conv) {
    const replaced = replacedNames(opts.conv, tag, tags, groups);
    if (replaced.length) parts.push(`replaces ${replaced.join(', ')}`);
  }
  if (opts.withHidden !== false && tag.hideInSidebar) parts.push('hidden in previews');
  return parts.join(' · ');
}

/**
 * The rows for one moment of the picker: filtered by scope, exclusion and
 * query, then ordered. With a query, the best match comes first and the chosen
 * sort settles ties; without one, the chosen sort alone decides.
 */
export function tagPickerRows(input: TagRowsInput): TagRow[] {
  const { tags, groups, query = '', scope = null, recent = [], sort = 'group', usage, exclude, conv, heldLast } = input;
  let pool = Object.values(tags).filter((t) => !exclude?.(t));

  if (scope === RECENT_KEY) {
    const at = new Map(recent.map((id, i) => [id, i]));
    pool = pool.filter((t) => at.has(t.id)).sort((a, b) => at.get(a.id)! - at.get(b.id)!);
  } else {
    if (scope === UNGROUPED_KEY) pool = pool.filter((t) => !t.groupId || !groups[t.groupId]);
    else if (scope) pool = pool.filter((t) => t.groupId === scope && !!groups[scope]);
    const count = (t: Tag) => usage?.get(t.id) || 0;
    if (sort === 'az') pool.sort(byName);
    else if (sort === 'usage') pool.sort((a, b) => count(b) - count(a) || byName(a, b));
    else pool = groupOrdered(pool, groups);
  }

  const rows: TagRow[] = [];
  for (const tag of pool) {
    const group = tag.groupId ? groups[tag.groupId] : undefined;
    const rank = tagMatchRank(tag.name, group?.name || '', query);
    if (rank === null) continue;
    rows.push({
      tag,
      groupKey: group ? group.id : UNGROUPED_KEY,
      groupLabel: group ? group.name : 'Ungrouped',
      groupColor: group?.color,
      hint: tagHint(tag, tags, groups, { conv }),
      count: usage?.get(tag.id) || 0,
      held: !!conv?.tags.includes(tag.id),
      rank,
    });
  }
  // Stable: equal ranks keep the order chosen above.
  if (query.trim()) rows.sort((a, b) => a.rank - b.rank);
  if (heldLast) rows.sort((a, b) => Number(a.held) - Number(b.held));
  return rows;
}

// ---- sections ------------------------------------------------------------

export interface TagSection {
  key: string;
  /** '' = no heading. */
  label: string;
  color?: string;
  rows: TagRow[];
  /** Index of this section's first row in the flat list (for keyboard focus). */
  start: number;
}

/**
 * Headings for the rows: one per group while listing by group with no query
 * (and only when at least one real group is present — a list of ungrouped
 * tags alone is just a list). Otherwise one section with no heading.
 */
export function tagPickerSections(rows: TagRow[], opts: { sort: TagPickerSort; query: string }): TagSection[] {
  if (!rows.length) return [];
  const headed = opts.sort === 'group' && !opts.query.trim() && rows.some((r) => r.groupKey !== UNGROUPED_KEY);
  if (!headed) return [{ key: 'all', label: '', rows, start: 0 }];
  const out: TagSection[] = [];
  rows.forEach((row, i) => {
    const last = out[out.length - 1];
    if (last && last.key === row.groupKey) { last.rows.push(row); return; }
    out.push({ key: row.groupKey, label: row.groupLabel, color: row.groupColor, rows: [row], start: i });
  });
  return out;
}

// ---- scopes (the side list) ---------------------------------------------

export interface TagScope {
  key: string | null;
  label: string;
  color?: string;
  total: number;
  selected: number;
}

export function tagPickerScopes(input: {
  tags: Record<string, Tag>;
  groups: Record<string, TagGroup>;
  selected?: readonly string[];
  recent?: readonly string[];
  exclude?: (tag: Tag) => boolean;
}): TagScope[] {
  const { tags, groups, selected = [], recent = [], exclude } = input;
  const pool = Object.values(tags).filter((t) => !exclude?.(t));
  const chosen = new Set(selected);
  const scope = (key: string | null, label: string, list: Tag[], color?: string): TagScope =>
    ({ key, label, color, total: list.length, selected: list.filter((t) => chosen.has(t.id)).length });

  const out: TagScope[] = [scope(null, 'All tags', pool)];
  const ids = new Set(pool.map((t) => t.id));
  const recentTags = recent.filter((id) => ids.has(id)).map((id) => tags[id]);
  if (recentTags.length) out.push(scope(RECENT_KEY, 'Recent', recentTags));
  for (const g of orderedGroups(groups)) {
    const list = pool.filter((t) => t.groupId === g.id);
    if (list.length) out.push(scope(g.id, g.name, list, g.color));
  }
  const ungrouped = pool.filter((t) => !t.groupId || !groups[t.groupId]);
  if (ungrouped.length) out.push(scope(UNGROUPED_KEY, 'Ungrouped', ungrouped));
  return out;
}

// ---- selection -----------------------------------------------------------

/** A click on a tag: toggles it in a multi-select, makes it THE choice in a single one. */
export function toggleTag(selected: readonly string[], id: string, mode: 'multi' | 'single'): string[] {
  if (mode === 'single') return [id];
  return selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
}

/** "Select all" for a group: adds what is missing, or clears them when all are already chosen. */
export function toggleAll(selected: readonly string[], ids: readonly string[]): string[] {
  if (!ids.length) return selected.slice();
  if (ids.every((id) => selected.includes(id))) return selected.filter((id) => !ids.includes(id));
  return [...selected, ...ids.filter((id) => !selected.includes(id))];
}

export function tagLabel(id: string, tags: Record<string, Tag>): string {
  return tags[id]?.name ?? 'deleted tag';
}

// ---- bulk ----------------------------------------------------------------

export function bulkCounts(contacts: ReadonlyArray<{ tags: readonly string[] }>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of contacts) for (const id of new Set(c.tags)) counts.set(id, (counts.get(id) || 0) + 1);
  return counts;
}

export function bulkState(count: number, total: number): BulkState {
  if (total <= 0 || count <= 0) return 'none';
  return count >= total ? 'all' : 'some';
}

/**
 * The next staged change for a click, the way mail clients cycle labels on a
 * selection: a tag nobody has toggles to "add"; one everybody has toggles to
 * "remove"; one some have goes add → remove → back to unchanged.
 */
export function nextBulkChange(initial: BulkState, staged: BulkChange | undefined): BulkChange | undefined {
  if (initial === 'none') return staged ? undefined : 'add';
  if (initial === 'all') return staged ? undefined : 'remove';
  if (!staged) return 'add';
  return staged === 'add' ? 'remove' : undefined;
}

export function effectiveBulkState(initial: BulkState, staged: BulkChange | undefined): BulkState {
  if (staged === 'add') return 'all';
  if (staged === 'remove') return 'none';
  return initial;
}

export function bulkEdits(staged: Readonly<Record<string, BulkChange>>): { add: string[]; remove: string[] } {
  const add: string[] = [];
  const remove: string[] = [];
  for (const [id, change] of Object.entries(staged)) (change === 'add' ? add : remove).push(id);
  return { add, remove };
}

/**
 * The writes for an Apply. Removes go before adds, so taking one stage off and
 * putting another on in the same Apply lands on the new one.
 */
export function bulkTagMutations(contactIds: readonly string[], edits: { add: string[]; remove: string[] }): Mutation[] {
  const out: Mutation[] = [];
  for (const id of contactIds) {
    if (edits.remove.length) out.push({ op: 'removeTags', conversationId: id, tagIds: edits.remove.slice() });
    if (edits.add.length) out.push({ op: 'addTags', conversationId: id, tagIds: edits.add.slice() });
  }
  return out;
}

// ---- create --------------------------------------------------------------

/** The name a "Create" row would make from the search, or null when it shouldn't be offered. */
export function creatableName(query: string, tags: Record<string, Tag>): string | null {
  const name = query.trim().replace(/\s+/g, ' ');
  if (!name || name.length > MAX_TAG_NAME) return null;
  const lower = name.toLowerCase();
  return Object.values(tags).some((t) => t.name.trim().toLowerCase() === lower) ? null : name;
}

// ---- recent --------------------------------------------------------------

export function pushRecent(list: readonly unknown[] | undefined, picked: readonly string[]): string[] {
  const prev = Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  const front = [...new Set(picked)];
  return [...front, ...prev.filter((id) => !front.includes(id))].slice(0, MAX_RECENT_TAGS);
}

// ---- keyboard ------------------------------------------------------------

/** The highlighted row after moving by `delta`, wrapping; -1 when there is nothing to highlight. */
export function moveActive(index: number, delta: number, count: number): number {
  if (count <= 0) return -1;
  if (index < 0) return delta < 0 ? count - 1 : 0;
  return (((index + delta) % count) + count) % count;
}

/** Colours offered for a tag created from the search, one picked at random. */
export const NEW_TAG_COLORS = ['#378ADD', '#1D9E75', '#D85A30', '#7F77DD', '#BA7517', '#D4537E', '#639922', '#185FA5'];
export function newTagColor(rand: () => number = Math.random): string {
  return NEW_TAG_COLORS[Math.floor(rand() * NEW_TAG_COLORS.length) % NEW_TAG_COLORS.length];
}
