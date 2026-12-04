import { describe, it, expect } from 'vitest';
import { emptyQuery, newCondition, newGroup, type SavedSearch } from './search';
import { searchUsage, usageLine, usageSummary } from './searchUsage';
import type { Automation } from './automations';
import type { Campaign } from './campaigns';
import type { RatioTile } from './ratioTiles';

const search = (id: string, query = emptyQuery()): SavedSearch =>
  ({ id, name: `Search ${id}`, query, order: 0, createdAt: 0, updatedAt: 0 });
const inSearch = (id: string) => newGroup('and', [{ ...newCondition('savedSearch', 'savedSearch'), op: 'inAny', values: [id] }]);

describe('searchUsage', () => {
  const src = {
    savedSearches: { a: search('a'), b: search('b', inSearch('a')), c: search('c') },
    automations: [
      { id: 'x', name: 'Tag hot', kind: 'search', savedSearchId: 'a' },
      { id: 'y', name: 'Other', kind: 'search', savedSearchId: 'c' },
    ] as unknown as Automation[],
    ratioTiles: [{ id: 't', name: 'Reply rate', formula: 'A / B', terms: { A: 'a', B: 'c' }, format: 'percent', order: 0, createdAt: 0 }] as RatioTile[],
    campaigns: [
      { id: 'k1', name: 'Monday nudge', status: 'scheduled', audience: { kind: 'savedSearch', savedSearchId: 'a' } },
      { id: 'k2', name: 'Done one', status: 'completed', audience: { kind: 'savedSearch', savedSearchId: 'a' } },
      { id: 'k3', name: 'Narrowed', status: 'paused', audience: { kind: 'filtered', filter: inSearch('a') } },
    ] as unknown as Campaign[],
  };

  it('finds every action, tile, pending send and search that uses it', () => {
    expect(searchUsage('a', src)).toEqual([
      { kind: 'automation', name: 'Tag hot' },
      { kind: 'ratioTile', name: 'Reply rate' },
      { kind: 'campaign', name: 'Monday nudge' },
      { kind: 'campaign', name: 'Narrowed' },
      { kind: 'search', name: 'Search b' },
    ]);
    expect(searchUsage('b', src)).toEqual([]);
  });

  it('summarises and words it', () => {
    const usage = searchUsage('a', src);
    expect(usageSummary(usage)).toEqual(['1 action', '1 ratio tile', '2 scheduled sends', '1 search']);
    expect(usageLine(usage[0])).toBe('Action “Tag hot”');
  });
});
