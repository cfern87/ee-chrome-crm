// What a CSV import does to a contact's tags, and in particular to groups that
// allow only one tag per contact (single choice, one-tag-only funnels).

import { describe, it, expect } from 'vitest';
import { applyContacts, parseContactsCsv, type ParseOptions } from './csv';
import { EMPTY_STORE, type Conversation, type Store, type Tag, type TagGroup } from './storage';

const tag = (id: string, name: string, groupId?: string): Tag =>
  ({ id, name, color: '#000', ...(groupId ? { groupId } : {}), createdAt: 1, updatedAt: 1 });

const group = (id: string, extra: Partial<TagGroup> = {}): TagGroup =>
  ({ id, name: id, order: 0, createdAt: 1, ...extra });

/** A store whose one contact, Pat (fbid 100000000000001), holds `held`. */
function storeWith(held: string[] | null): Store {
  const pat: Conversation = {
    id: '100000000000001', participantName: 'Pat', participantId: '100000000000001', fbUserId: '100000000000001',
    lastMessage: '', lastMessageTime: 0, tags: held || [], archived: false, createdAt: 1, updatedAt: 1,
    ...(held?.length ? { tagAddedAt: Object.fromEntries(held.map((t) => [t, 5])) } : {}),
  };
  const tags = [
    tag('lead', 'Lead', 'pipe'), tag('won', 'Won', 'pipe'),
    tag('invited', 'Invited', 'onboard'), tag('joined', 'Joined', 'onboard'),
    tag('hot', 'Hot', 'temp'), tag('cold', 'Cold', 'temp'),
    tag('vip', 'VIP'),
  ];
  return {
    ...EMPTY_STORE,
    conversations: held ? { [pat.id]: pat } : {},
    tags: Object.fromEntries(tags.map((t) => [t.id, t])),
    tagGroups: {
      pipe: group('pipe', { funnel: true, funnelExclusive: true }),
      onboard: group('onboard', { funnel: true }),
      temp: group('temp', { singleChoice: true }),
    },
  };
}

/** Import one row per entry of `cells` for Pat and return the contact afterwards. */
function importRows(held: string[] | null, cells: string[], opts: ParseOptions = {}): Conversation {
  const csv = ['Full Name,FB User ID,Tags', ...cells.map((c) => `Pat,100000000000001,"${c}"`)].join('\n');
  const parsed = parseContactsCsv(csv, opts);
  const out = applyContacts(storeWith(held), parsed.contacts).store;
  return Object.values(out.conversations)[0];
}

const tagsOf = (c: Conversation) => [...c.tags].sort();

describe('CSV import into one-tag groups', () => {
  it('replaces the held stage of a one-tag-only funnel with the imported one', () => {
    const c = importRows(['lead', 'vip'], ['Won']);
    expect(tagsOf(c)).toEqual(['vip', 'won']);
    expect(Object.keys(c.tagAddedAt || {}).sort()).toEqual(['vip', 'won']);
    expect(c.tagAddedAt?.vip).toBe(5);
  });

  it('replaces the held tag of a single-choice group', () => {
    expect(tagsOf(importRows(['hot'], ['Cold']))).toEqual(['cold']);
  });

  it('keeps the last of several named in one cell, for a new contact too', () => {
    expect(tagsOf(importRows(null, ['Lead; Won; VIP']))).toEqual(['vip', 'won']);
    expect(tagsOf(importRows([], ['Won; Lead']))).toEqual(['lead']);
  });

  it('lets a later row for the same person win', () => {
    expect(tagsOf(importRows([], ['Won', 'Lead']))).toEqual(['lead']);
  });

  it('lets a tag applied to every contact win over the file, even when the row names it too', () => {
    expect(tagsOf(importRows([], ['Won'], { applyTags: ['Lead'] }))).toEqual(['lead']);
    expect(tagsOf(importRows([], ['lead; Won'], { applyTags: ['Lead'] }))).toEqual(['lead']);
  });

  it('leaves the held stage alone when the row names none of that group', () => {
    expect(tagsOf(importRows(['lead'], ['VIP']))).toEqual(['lead', 'vip']);
  });

  it('keeps every stage of a funnel without the setting', () => {
    expect(tagsOf(importRows(['invited'], ['Joined']))).toEqual(['invited', 'joined']);
  });

  it('adds a tag the file introduces, with its date', () => {
    const c = importRows(['lead'], ['Newsletter']);
    expect(c.tags).toHaveLength(2);
    expect(c.tagAddedAt?.lead).toBe(5);
    expect(c.tagAddedAt?.[c.tags[1]]).toBeGreaterThan(5);
  });
});
