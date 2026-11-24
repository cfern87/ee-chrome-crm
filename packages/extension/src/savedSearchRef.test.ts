// "In saved search": one saved search referring to others. Live (no stored
// membership), honors the referenced search's archive scope, and fails closed
// on deleted references and cycles so an automation can never widen to everyone.

import { describe, it, expect } from 'vitest';
import {
  filterByQuery, newGroup, describeQuery, savedSearchRefIssue,
  type Condition, type QueryContext, type QueryGroup, type SavedSearch,
} from './search';
import { matchSavedSearch } from './automations';
import { EMPTY_STORE, type Conversation, type Store, type Tag } from './storage';

function conv(id: string, tags: string[] = [], archived = false): Conversation {
  return {
    id, participantName: id, participantId: id, lastMessage: '', lastMessageTime: 1_000,
    tags, archived, createdAt: 1_000, updatedAt: 1_000,
  };
}

const tag = (id: string): Tag => ({ id, name: id.toUpperCase(), color: '#000', createdAt: 1, updatedAt: 1 });
const TAGS = { lead: tag('lead'), vip: tag('vip') };

const cond = (c: Partial<Condition>): Condition => ({ type: 'condition', id: Math.random().toString(36), field: 'name', op: 'contains', ...c } as Condition);
const q = (...children: Condition[]): QueryGroup => ({ ...newGroup('and'), children });
const hasTag = (t: string) => cond({ field: 'tags', op: 'hasAny', values: [t] });
const inSearch = (op: string, ...ids: string[]) => cond({ field: 'savedSearch', op, values: ids });

function search(id: string, query: QueryGroup, extra: Partial<SavedSearch> = {}): SavedSearch {
  return { id, name: id.toUpperCase(), query, order: 0, createdAt: 1, updatedAt: 1, ...extra };
}

const CONVS = [conv('a', ['lead']), conv('b', ['lead', 'vip']), conv('c', ['vip']), conv('d'), conv('z', ['lead'], true)];

function run(query: QueryGroup, searches: Record<string, SavedSearch>): string[] {
  const ctx: QueryContext = { now: 1, tags: TAGS, tagGroups: {}, fieldDefs: {}, savedSearches: searches };
  return filterByQuery(CONVS, query, ctx).map((c) => c.id);
}

const LEADS = search('leads', q(hasTag('lead')));
const VIPS = search('vips', q(hasTag('vip')));
const BASE = { leads: LEADS, vips: VIPS };

describe('In saved search', () => {
  it('is in any of / all of / none of', () => {
    expect(run(q(inSearch('inAny', 'leads', 'vips')), BASE)).toEqual(['a', 'b', 'c']);
    expect(run(q(inSearch('inAll', 'leads', 'vips')), BASE)).toEqual(['b']);
    expect(run(q(inSearch('inNone', 'leads')), BASE)).toEqual(['c', 'd', 'z']); // z: archived, so outside LEADS
  });

  it('combines with other conditions', () => {
    expect(run(q(inSearch('inAny', 'leads'), hasTag('vip')), BASE)).toEqual(['b']);
  });

  it("applies the referenced search's archive scope", () => {
    // LEADS has no scope (= active), so archived z is not in it…
    expect(run(q(inSearch('inAny', 'leads')), BASE)).not.toContain('z');
    // …but a search scoped to all includes it.
    const all = { ...BASE, allLeads: search('allLeads', q(hasTag('lead')), { archiveScope: 'all' }) };
    expect(run(q(inSearch('inAny', 'allLeads')), all)).toContain('z');
  });

  it('follows references transitively', () => {
    const nested = { ...BASE, vipLeads: search('vipLeads', q(inSearch('inAny', 'leads'), hasTag('vip'))) };
    expect(run(q(inSearch('inAny', 'vipLeads')), nested)).toEqual(['b']);
  });

  it('fails closed on a deleted search, for every operator', () => {
    expect(run(q(inSearch('inAny', 'gone')), BASE)).toEqual([]);
    expect(run(q(inSearch('inAll', 'gone')), BASE)).toEqual([]);
    expect(run(q(inSearch('inNone', 'gone')), BASE)).toEqual([]);
    // and without saved searches in the context at all
    const ctx: QueryContext = { now: 1, tags: TAGS, tagGroups: {}, fieldDefs: {} };
    expect(filterByQuery(CONVS, q(inSearch('inNone', 'leads')), ctx)).toEqual([]);
  });

  it('terminates on cycles, treating the loop-back as not matching', () => {
    const loop = {
      x: search('x', q(inSearch('inAny', 'y'))),
      y: search('y', q(inSearch('inAny', 'x'))),
      self: search('self', q(inSearch('inNone', 'self'))),
    };
    expect(run(q(inSearch('inAny', 'x')), loop)).toEqual([]);
    expect(run(q(inSearch('inAny', 'self')), loop)).toEqual([]);
  });

  it('an empty selection is an unfinished row and is ignored', () => {
    expect(run(q(inSearch('inAny')), BASE)).toEqual(['a', 'b', 'c', 'd', 'z']);
  });

  it('describes by search name', () => {
    const ctx: QueryContext = { now: 1, tags: TAGS, tagGroups: {}, fieldDefs: {}, savedSearches: BASE };
    expect(describeQuery(q(inSearch('inAll', 'leads', 'gone')), ctx)).toBe('In saved search is in all of [LEADS, deleted search]');
  });

  it('flags deleted references and loops back to the search being edited', () => {
    const searches = { ...BASE, vipLeads: search('vipLeads', q(inSearch('inAny', 'leads'))) };
    const ctx: QueryContext = { now: 1, tags: TAGS, tagGroups: {}, fieldDefs: {}, savedSearches: searches };
    expect(savedSearchRefIssue(inSearch('inAny', 'gone'), ctx)).toMatch(/no longer exists/);
    expect(savedSearchRefIssue(inSearch('inAny', 'vipLeads'), ctx, 'leads')).toMatch(/refers back/);
    expect(savedSearchRefIssue(inSearch('inAny', 'vipLeads'), ctx, 'vips')).toBeNull();
  });

  it('works through automations (store-built context)', () => {
    const vipLeads = search('vipLeads', q(inSearch('inAny', 'leads'), hasTag('vip')));
    const store: Store = {
      ...EMPTY_STORE, tags: TAGS,
      conversations: Object.fromEntries(CONVS.map((c) => [c.id, c])),
      savedSearches: { ...BASE, vipLeads },
    };
    expect(matchSavedSearch(vipLeads, store).map((c) => c.id)).toEqual(['b']);
  });
});
