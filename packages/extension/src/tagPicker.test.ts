// ENGINEER'S SPEC — unit tests for the shared tag-picker logic (tagPicker.ts).
//
// Every surface that lets someone choose tags (Advanced search, the contact
// card, the contact-list filter, bulk edit, actions, follow-ups, campaigns,
// CSV import and the Messenger panel) reads its rows, order, hints, scopes,
// selection rules and bulk staging from this one pure module. These tests pin
// each function on its own, with no React and no DOM.

import { describe, it, expect } from 'vitest';
import {
  tagMatchRank, tagPickerRows, tagPickerSections, tagPickerScopes,
  toggleTag, toggleAll, bulkCounts, bulkState, nextBulkChange, effectiveBulkState,
  bulkEdits, bulkTagMutations, creatableName, pushRecent, moveActive, tagLabel,
  UNGROUPED_KEY, RECENT_KEY, MAX_RECENT_TAGS, MAX_TAG_NAME,
} from './tagPicker';
import { applyMutations } from './mutations';
import { EMPTY_STORE, type Conversation, type Store, type Tag, type TagGroup } from './storage';

const tag = (id: string, name: string, at: number, extra: Partial<Tag> = {}): Tag =>
  ({ id, name, color: '#336699', createdAt: at, ...extra });
const group = (id: string, name: string, order: number, extra: Partial<TagGroup> = {}): TagGroup =>
  ({ id, name, color: '#065fd4', order, createdAt: order, ...extra });

const groups: Record<string, TagGroup> = {
  stage: group('stage', 'Stage', 1, { funnel: true, funnelExclusive: true }),
  loc: group('loc', 'Location', 2),
  temp: group('temp', 'Temperature', 3, { singleChoice: true }),
  empty: group('empty', 'Empty', 4),
};
const tags: Record<string, Tag> = Object.fromEntries([
  tag('new', 'New', 1, { groupId: 'stage', order: 0 }),
  tag('talk', 'Talking', 2, { groupId: 'stage', order: 1 }),
  tag('cust', 'Customer', 3, { groupId: 'stage', order: 2 }),
  tag('hou', 'Houston', 4, { groupId: 'loc', order: 0 }),
  tag('aus', 'Austin', 5, { groupId: 'loc', order: 1 }),
  tag('warm', 'Warm', 6, { groupId: 'temp', order: 0 }),
  tag('cold', 'Cold', 7, { groupId: 'temp', order: 1 }),
  tag('vip', 'VIP', 10),
  tag('dnm', 'Do not message', 11, { hideInSidebar: true }),
  tag('orphan', 'Orphan', 12, { groupId: 'gone' }),
].map((t) => [t.id, t]));

const conv = (held: string[]): Conversation => ({
  id: 'c1', participantName: 'Pat', participantId: 'c1', lastMessage: '', lastMessageTime: 1,
  tags: held, archived: false, createdAt: 1, updatedAt: 1,
});

const ids = (rows: { tag: Tag }[]) => rows.map((r) => r.tag.id);
const GROUP_ORDER = ['new', 'talk', 'cust', 'hou', 'aus', 'warm', 'cold', 'vip', 'dnm', 'orphan'];

describe('tagMatchRank', () => {
  it('ranks start of name, start of a later word, anywhere, then group name only', () => {
    expect(tagMatchRank('Customer', 'Stage', 'cus')).toBe(0);
    expect(tagMatchRank('Do not message', '', 'mess')).toBe(1);
    expect(tagMatchRank('Customer', 'Stage', 'tom')).toBe(2);
    expect(tagMatchRank('Houston', 'Location', 'locat')).toBe(3);
    expect(tagMatchRank('Houston', 'Location', 'zzz')).toBeNull();
  });

  it('ignores case and surrounding spaces, and treats an empty query as a match', () => {
    expect(tagMatchRank('VIP', '', '  vi ')).toBe(0);
    expect(tagMatchRank('VIP', '', '')).toBe(0);
    expect(tagMatchRank('VIP', '', '   ')).toBe(0);
  });
});

describe('tagPickerRows', () => {
  it('lists every tag in group order by default — groups by their order, tags by display order, ungrouped last', () => {
    expect(ids(tagPickerRows({ tags, groups }))).toEqual(GROUP_ORDER);
  });

  it('counts a tag whose group was deleted as ungrouped', () => {
    const orphan = tagPickerRows({ tags, groups }).find((r) => r.tag.id === 'orphan')!;
    expect(orphan.groupKey).toBe(UNGROUPED_KEY);
    expect(orphan.groupLabel).toBe('Ungrouped');
  });

  it('sorts A to Z by name when asked', () => {
    expect(ids(tagPickerRows({ tags, groups, sort: 'az' })))
      .toEqual(['aus', 'cold', 'cust', 'dnm', 'hou', 'new', 'orphan', 'talk', 'vip', 'warm']);
  });

  it('sorts by use, most first, ties by name', () => {
    const usage = new Map([['vip', 9], ['aus', 3], ['hou', 3], ['new', 1]]);
    const rows = tagPickerRows({ tags, groups, sort: 'usage', usage });
    expect(ids(rows).slice(0, 4)).toEqual(['vip', 'aus', 'hou', 'new']);
    expect(rows[0].count).toBe(9);
    expect(rows.at(-1)!.count).toBe(0);
  });

  it('puts the best match first for a query, then keeps the chosen order within a rank', () => {
    // "c": two names start with it, and "Location" contains it.
    expect(ids(tagPickerRows({ tags, groups, query: 'c' }))).toEqual(['cust', 'cold', 'hou', 'aus']);
    expect(ids(tagPickerRows({ tags, groups, query: 'c', sort: 'az' }))).toEqual(['cold', 'cust', 'aus', 'hou']);
  });

  it('returns nothing when nothing matches', () => {
    expect(tagPickerRows({ tags, groups, query: 'zzz' })).toEqual([]);
  });

  it('narrows to one group, to ungrouped tags, or to recent tags', () => {
    expect(ids(tagPickerRows({ tags, groups, scope: 'loc' }))).toEqual(['hou', 'aus']);
    expect(ids(tagPickerRows({ tags, groups, scope: UNGROUPED_KEY }))).toEqual(['vip', 'dnm', 'orphan']);
    // Recent keeps the order they were used in, and drops tags since deleted.
    expect(ids(tagPickerRows({ tags, groups, scope: RECENT_KEY, recent: ['aus', 'gone', 'vip'] }))).toEqual(['aus', 'vip']);
    expect(ids(tagPickerRows({ tags, groups, scope: RECENT_KEY, recent: ['aus', 'vip'], query: 'v' }))).toEqual(['vip']);
  });

  it('leaves out excluded tags', () => {
    const rows = tagPickerRows({ tags, groups, exclude: (t) => t.groupId === 'temp' });
    expect(ids(rows)).not.toContain('warm');
    expect(ids(rows)).toHaveLength(8);
  });

  it('describes funnel position and preview-hidden tags', () => {
    const hint = (id: string) => tagPickerRows({ tags, groups }).find((r) => r.tag.id === id)!.hint;
    expect(hint('talk')).toBe('stage 2 of 3');
    expect(hint('dnm')).toBe('hidden in previews');
    expect(hint('vip')).toBe('');
  });

  it('for a contact: marks held tags and says what a one-tag group pick replaces', () => {
    const rows = tagPickerRows({ tags, groups, conv: conv(['new', 'warm', 'vip']) });
    const row = (id: string) => rows.find((r) => r.tag.id === id)!;
    expect(row('talk').hint).toBe('stage 2 of 3 · replaces New');
    expect(row('cold').hint).toBe('replaces Warm');
    expect(row('vip').held).toBe(true);
    expect(row('hou').held).toBe(false);
    // A held tag replaces nothing.
    expect(row('new').hint).toBe('stage 1 of 3');
  });

  it('sinks held tags to the bottom only when asked', () => {
    const c = conv(['new']);
    expect(ids(tagPickerRows({ tags, groups, conv: c }))[0]).toBe('new');
    expect(ids(tagPickerRows({ tags, groups, conv: c, heldLast: true })).at(-1)).toBe('new');
  });
});

describe('tagPickerSections', () => {
  it('heads each group, in group order, when sorted by group with no query', () => {
    const rows = tagPickerRows({ tags, groups });
    const sections = tagPickerSections(rows, { sort: 'group', query: '' });
    expect(sections.map((s) => s.label)).toEqual(['Stage', 'Location', 'Temperature', 'Ungrouped']);
    expect(sections.map((s) => s.start)).toEqual([0, 3, 5, 7]);
    expect(sections.flatMap((s) => ids(s.rows))).toEqual(GROUP_ORDER);
    expect(sections[0].color).toBe('#065fd4');
  });

  it('draws no heading when every tag is ungrouped', () => {
    const plain = { vip: tags.vip, dnm: tags.dnm };
    const sections = tagPickerSections(tagPickerRows({ tags: plain, groups }), { sort: 'group', query: '' });
    expect(sections).toHaveLength(1);
    expect(sections[0].label).toBe('');
  });

  it('is one flat section while searching or in another sort', () => {
    const rows = tagPickerRows({ tags, groups, query: 'c' });
    expect(tagPickerSections(rows, { sort: 'group', query: 'c' })).toEqual([{ key: 'all', label: '', rows, start: 0 }]);
    const az = tagPickerRows({ tags, groups, sort: 'az' });
    expect(tagPickerSections(az, { sort: 'az', query: '' })).toHaveLength(1);
  });

  it('returns no sections for no rows', () => {
    expect(tagPickerSections([], { sort: 'group', query: '' })).toEqual([]);
  });
});

describe('tagPickerScopes', () => {
  it('lists All tags, Recent, each non-empty group in order, then Ungrouped, with totals and selections', () => {
    const scopes = tagPickerScopes({ tags, groups, selected: ['hou', 'vip', 'aus'], recent: ['aus', 'gone'] });
    expect(scopes.map((s) => [s.key, s.label, s.total, s.selected])).toEqual([
      [null, 'All tags', 10, 3],
      [RECENT_KEY, 'Recent', 1, 1],
      ['stage', 'Stage', 3, 0],
      ['loc', 'Location', 2, 2],
      ['temp', 'Temperature', 2, 0],
      [UNGROUPED_KEY, 'Ungrouped', 3, 1],
    ]);
  });

  it('has no Recent entry until something was used, and honours exclude', () => {
    const scopes = tagPickerScopes({ tags, groups, exclude: (t) => t.groupId === 'temp' });
    expect(scopes.map((s) => s.key)).toEqual([null, 'stage', 'loc', UNGROUPED_KEY]);
    expect(scopes[0].total).toBe(8);
  });
});

describe('selection', () => {
  it('toggles a tag in a multi-select, keeping the order things were picked in', () => {
    expect(toggleTag(['a'], 'b', 'multi')).toEqual(['a', 'b']);
    expect(toggleTag(['a', 'b'], 'a', 'multi')).toEqual(['b']);
  });

  it('replaces the choice in a single select', () => {
    expect(toggleTag(['a'], 'b', 'single')).toEqual(['b']);
    expect(toggleTag(['a'], 'a', 'single')).toEqual(['a']);
    expect(toggleTag([], 'a', 'single')).toEqual(['a']);
  });

  it('selects a whole group, or clears it when all of it is already selected', () => {
    expect(toggleAll(['x', 'hou'], ['hou', 'aus'])).toEqual(['x', 'hou', 'aus']);
    expect(toggleAll(['x', 'hou', 'aus'], ['hou', 'aus'])).toEqual(['x']);
    expect(toggleAll(['x'], [])).toEqual(['x']);
  });
});

describe('bulk edit', () => {
  const contacts = [conv(['vip', 'hou']), conv(['vip']), conv([])];

  it('counts how many selected contacts hold each tag', () => {
    const counts = bulkCounts(contacts);
    expect(counts.get('vip')).toBe(2);
    expect(counts.get('hou')).toBe(1);
    expect(counts.get('aus')).toBeUndefined();
  });

  it('reads all / some / none from a count', () => {
    expect(bulkState(3, 3)).toBe('all');
    expect(bulkState(1, 3)).toBe('some');
    expect(bulkState(0, 3)).toBe('none');
    expect(bulkState(0, 0)).toBe('none');
  });

  it('cycles a click like a mail client: none ↔ add, all ↔ remove, some → add → remove → unchanged', () => {
    expect(nextBulkChange('none', undefined)).toBe('add');
    expect(nextBulkChange('none', 'add')).toBeUndefined();
    expect(nextBulkChange('all', undefined)).toBe('remove');
    expect(nextBulkChange('all', 'remove')).toBeUndefined();
    expect(nextBulkChange('some', undefined)).toBe('add');
    expect(nextBulkChange('some', 'add')).toBe('remove');
    expect(nextBulkChange('some', 'remove')).toBeUndefined();
  });

  it('shows what a staged change will leave', () => {
    expect(effectiveBulkState('some', 'add')).toBe('all');
    expect(effectiveBulkState('some', 'remove')).toBe('none');
    expect(effectiveBulkState('some', undefined)).toBe('some');
  });

  it('splits staged changes into adds and removes', () => {
    expect(bulkEdits({ vip: 'remove', hou: 'add', aus: 'add' })).toEqual({ add: ['hou', 'aus'], remove: ['vip'] });
    expect(bulkEdits({})).toEqual({ add: [], remove: [] });
  });

  it('writes one remove then one add per contact, and nothing for no edits', () => {
    expect(bulkTagMutations(['c1', 'c2'], { add: ['hou'], remove: ['vip'] })).toEqual([
      { op: 'removeTags', conversationId: 'c1', tagIds: ['vip'] },
      { op: 'addTags', conversationId: 'c1', tagIds: ['hou'] },
      { op: 'removeTags', conversationId: 'c2', tagIds: ['vip'] },
      { op: 'addTags', conversationId: 'c2', tagIds: ['hou'] },
    ]);
    expect(bulkTagMutations(['c1'], { add: [], remove: [] })).toEqual([]);
  });

  it('keeps one-tag groups to one tag when applied', () => {
    const store: Store = {
      ...EMPTY_STORE, tags, tagGroups: groups,
      conversations: { c1: { ...conv(['new', 'warm']), id: 'c1' }, c2: { ...conv([]), id: 'c2' } },
    };
    const out = applyMutations(store, bulkTagMutations(['c1', 'c2'], { add: ['talk', 'cold'], remove: [] }), 5).store;
    expect(out.conversations.c1.tags.sort()).toEqual(['cold', 'talk']);
    expect(out.conversations.c2.tags.sort()).toEqual(['cold', 'talk']);
  });
});

describe('creating a tag from the search', () => {
  it('offers the tidied query as a new name', () => {
    expect(creatableName('  New   lead ', tags)).toBe('New lead');
  });

  it('offers nothing for an empty query, an existing name in any case, or an over-long name', () => {
    expect(creatableName('   ', tags)).toBeNull();
    expect(creatableName('vip', tags)).toBeNull();
    expect(creatableName('x'.repeat(MAX_TAG_NAME + 1), tags)).toBeNull();
    expect(creatableName('x'.repeat(MAX_TAG_NAME), tags)).toBe('x'.repeat(MAX_TAG_NAME));
  });
});

describe('recent tags', () => {
  it('moves picked tags to the front without duplicates', () => {
    expect(pushRecent(['a', 'b', 'c'], ['c'])).toEqual(['c', 'a', 'b']);
    expect(pushRecent(['a'], ['x', 'y'])).toEqual(['x', 'y', 'a']);
  });

  it('keeps only the most recent few', () => {
    const many = Array.from({ length: 20 }, (_, i) => `t${i}`);
    expect(pushRecent(many, ['new'])).toHaveLength(MAX_RECENT_TAGS);
    expect(pushRecent(many, ['new'])[0]).toBe('new');
  });

  it('tolerates a stored value that is not a list of strings', () => {
    expect(pushRecent(undefined as unknown as string[], ['a'])).toEqual(['a']);
    expect(pushRecent(['a', 3 as unknown as string], ['b'])).toEqual(['b', 'a']);
  });
});

describe('keyboard', () => {
  it('moves the highlighted row, wrapping at both ends', () => {
    expect(moveActive(0, 1, 3)).toBe(1);
    expect(moveActive(2, 1, 3)).toBe(0);
    expect(moveActive(0, -1, 3)).toBe(2);
    expect(moveActive(-1, 1, 3)).toBe(0);
  });

  it('has nothing to highlight in an empty list', () => {
    expect(moveActive(0, 1, 0)).toBe(-1);
  });
});

describe('tagLabel', () => {
  it('names a tag, or says it was deleted', () => {
    expect(tagLabel('vip', tags)).toBe('VIP');
    expect(tagLabel('gone', tags)).toBe('deleted tag');
  });
});
