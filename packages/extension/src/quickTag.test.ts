// The panel header's "+ Tag" search: which tags it lists, and what picking one
// writes. The writes are checked through applyMutations, so "the funnel shows
// the tag" is asserted on the same state the panel draws from.

import { describe, it, expect } from 'vitest';
import { quickTagOptions, quickTagPick, quickTagRows, quickTagToggle, quickTagCreate } from './quickTag';
import { funnelsFor, isFunnelHiddenFor } from './funnel';
import { applyMutations } from './mutations';
import { EMPTY_STORE, type Store, type Conversation, type Tag, type TagGroup } from './storage';

const tag = (id: string, name: string, order: number, groupId?: string): Tag =>
  ({ id, name, color: '#333333', createdAt: order, order, ...(groupId ? { groupId } : {}) });

const group = (id: string, name: string, order: number, extra: Partial<TagGroup> = {}): TagGroup =>
  ({ id, name, color: '#065fd4', order, createdAt: order, ...extra });

function makeStore(held: string[] = [], groupExtra: Record<string, Partial<TagGroup>> = {}, conv: Partial<Conversation> = {}): Store {
  const groups = [
    group('pipe', 'Pipeline', 1, { funnel: true, ...groupExtra.pipe }),
    group('temp', 'Temperature', 2, { singleChoice: true, ...groupExtra.temp }),
  ];
  const tags = [
    tag('lead', 'Lead', 1, 'pipe'),
    tag('call', 'Booked call', 2, 'pipe'),
    tag('won', 'Closed won', 3, 'pipe'),
    tag('hot', 'Hot', 1, 'temp'),
    tag('cold', 'Cold', 2, 'temp'),
    tag('vip', 'VIP', 1),
    tag('recall', 'Recall later', 2),
  ];
  return {
    ...EMPTY_STORE,
    tags: Object.fromEntries(tags.map((t) => [t.id, t])),
    tagGroups: Object.fromEntries(groups.map((g) => [g.id, g])),
    conversations: {
      c1: {
        id: 'c1', participantName: 'Pat', participantId: 'c1', lastMessage: '', lastMessageTime: 1,
        tags: held, archived: false, createdAt: 1, updatedAt: 1, ...conv,
      },
    },
  };
}

const options = (s: Store, q = '') => quickTagOptions(s.conversations.c1, s.tags, s.tagGroups, q);
const ids = (s: Store, q = '') => options(s, q).map((o) => o.tag.id);

function pick(s: Store, tagId: string) {
  const p = quickTagPick(s.conversations.c1, tagId, s.tags, s.tagGroups);
  const store = applyMutations(s, p.mutations, 5_000).store;
  return { ...p, store, conv: store.conversations.c1 };
}

describe('quickTagOptions', () => {
  it('lists every tag in tag-group order, ungrouped last, single-choice ones included', () => {
    expect(ids(makeStore())).toEqual(['lead', 'call', 'won', 'hot', 'cold', 'vip', 'recall']);
  });

  it('puts tags already on the contact at the bottom, marked held', () => {
    const rows = options(makeStore(['lead', 'vip']));
    expect(rows.slice(-2).map((r) => [r.tag.id, r.held])).toEqual([['lead', true], ['vip', true]]);
    expect(rows.slice(0, -2).every((r) => !r.held)).toBe(true);
  });

  it('ranks a name that starts with the query over a later word, over a mere match', () => {
    // "call": a later word of "Booked call", only inside "Recall later".
    expect(ids(makeStore(), 'CALL ')).toEqual(['call', 'recall']);
    // "c": two names start with it (kept in group order), then a later word, then a mere match.
    expect(ids(makeStore(), 'c')).toEqual(['won', 'cold', 'call', 'recall']);
  });

  it('finds a group’s tags by the group name', () => {
    expect(ids(makeStore(), 'temper')).toEqual(['hot', 'cold']);
  });

  it('returns nothing when nothing matches', () => {
    expect(ids(makeStore(), 'zzz')).toEqual([]);
  });

  it('says where a funnel stage sits and what an exclusive pick replaces', () => {
    const rows = options(makeStore(['lead', 'hot'], { pipe: { funnelExclusive: true } }));
    const hint = (id: string) => rows.find((r) => r.tag.id === id)!.hint;
    expect(hint('call')).toBe('Pipeline · stage 2 of 3 · replaces Lead');
    expect(hint('cold')).toBe('Temperature · replaces Hot');
    expect(hint('vip')).toBe('');
  });

  it('does not claim an additive funnel replaces anything', () => {
    const rows = options(makeStore(['lead']));
    expect(rows.find((r) => r.tag.id === 'call')!.hint).toBe('Pipeline · stage 2 of 3');
  });
});

describe('quickTagPick', () => {
  it('adds a plain tag and nothing else', () => {
    const r = pick(makeStore(['lead']), 'vip');
    expect(r.conv.tags).toEqual(['lead', 'vip']);
    expect(r.funnelGroupId).toBeNull();
    expect(r.notice).toBe('Added VIP');
  });

  it('moves the funnel to the picked stage, keeping earlier stages in an additive funnel', () => {
    const r = pick(makeStore(['lead']), 'call');
    expect(r.conv.tags).toEqual(['lead', 'call']);
    expect(r.funnelGroupId).toBe('pipe');
    expect(funnelsFor(r.conv, r.store.tags, r.store.tagGroups)[0].currentIndex).toBe(1);
  });

  it('keeps one stage only in a one-tag-at-a-time funnel, like clicking the stage', () => {
    const r = pick(makeStore(['won'], { pipe: { funnelExclusive: true } }), 'call');
    expect(r.conv.tags).toEqual(['call']);
    expect(r.notice).toBe('Added Booked call · replaced Closed won');
  });

  it('replaces the other tag of a single-choice group', () => {
    const r = pick(makeStore(['hot', 'vip']), 'cold');
    expect(r.conv.tags).toEqual(['vip', 'cold']);
    expect(r.notice).toBe('Added Cold · replaced Hot');
  });

  it('shows a funnel the user had hidden for this contact', () => {
    const r = pick(makeStore([], {}, { hiddenFunnels: ['pipe'] }), 'call');
    expect(isFunnelHiddenFor(r.conv, r.store.tagGroups.pipe)).toBe(false);
  });

  it('shows a funnel that is hidden by default', () => {
    const r = pick(makeStore([], { pipe: { funnelHiddenByDefault: true } }), 'call');
    expect(isFunnelHiddenFor(r.conv, r.store.tagGroups.pipe)).toBe(false);
  });

  it('leaves funnel visibility alone when the funnel is already showing', () => {
    const r = pick(makeStore(), 'call');
    expect(r.mutations.map((m) => m.op)).toEqual(['addTags']);
  });

  it('writes nothing for a tag already held, or one that no longer exists', () => {
    expect(pick(makeStore(['vip']), 'vip').mutations).toEqual([]);
    expect(pick(makeStore(), 'gone').mutations).toEqual([]);
  });
});

// ENGINEER'S SPEC — the Messenger panel's "+ Tag" as a multi-select: grouped
// rows with headings, a held tag that can be taken off again, and a tag made
// from the search when nothing matches. The panel stays open between picks.

describe('quickTagRows', () => {
  const kinds = (s: Store, q = '') => quickTagRows(s.conversations.c1, s.tags, s.tagGroups, q)
    .map((r) => (r.kind === 'heading' ? `# ${r.label}` : r.kind === 'create' ? `+ ${r.name}` : r.option.tag.id));

  it('heads each group, in group order, with no query — held tags stay in their group', () => {
    expect(kinds(makeStore(['vip']))).toEqual([
      '# Pipeline', 'lead', 'call', 'won', '# Temperature', 'hot', 'cold', '# Ungrouped', 'vip', 'recall',
    ]);
  });

  it('is a ranked list without headings while searching, held last, ending in a create row', () => {
    expect(kinds(makeStore(['call']), 'call')).toEqual(['recall', 'call', '+ call']);
    expect(kinds(makeStore(), 'Brand new')).toEqual(['+ Brand new']);
  });

  it('offers no create row for a name that already exists', () => {
    expect(kinds(makeStore(), 'vip')).toEqual(['vip']);
  });
});

describe('quickTagToggle', () => {
  const toggle = (s: Store, id: string) => {
    const p = quickTagToggle(s.conversations.c1, id, s.tags, s.tagGroups);
    return { ...p, conv: applyMutations(s, p.mutations, 5_000).store.conversations.c1 };
  };

  it('adds a tag the contact lacks, exactly as a pick does', () => {
    const s = makeStore(['hot']);
    const r = toggle(s, 'cold');
    expect(r.conv.tags).toEqual(['cold']);
    expect(r.notice).toBe('Added Cold · replaced Hot');
  });

  it('takes a held tag off again', () => {
    const r = toggle(makeStore(['vip', 'lead']), 'vip');
    expect(r.conv.tags).toEqual(['lead']);
    expect(r.notice).toBe('Removed VIP');
    expect(r.funnelGroupId).toBeNull();
  });

  it('does nothing for a tag that no longer exists', () => {
    expect(toggle(makeStore(), 'gone').mutations).toEqual([]);
  });
});

describe('quickTagCreate', () => {
  it('makes the tag and puts it on the contact in one write', () => {
    const s = makeStore();
    const r = quickTagCreate(s.conversations.c1, '  Brand  new ', '#123456', 'new1', 42);
    const out = applyMutations(s, r.mutations, 5_000).store;
    expect(out.tags.new1).toMatchObject({ name: 'Brand new', color: '#123456', createdAt: 42 });
    expect(out.conversations.c1.tags).toEqual(['new1']);
    expect(r.notice).toBe('Created and added Brand new');
  });

  it('refuses an empty name', () => {
    expect(quickTagCreate(makeStore().conversations.c1, '  ', '#123456', 'x', 1).mutations).toEqual([]);
  });
});
