import { describe, it, expect } from 'vitest';
import { matchSavedSearch } from './automations';
import { newSavedSearch, emptyQuery, describeSort } from './search';
import { EMPTY_STORE, type Store } from './storage';

const conv = (id: string, participantName: string, createdAt: number) =>
  ({ id, participantName, createdAt, tags: [], archived: false });
const store = {
  ...EMPTY_STORE,
  conversations: { a: conv('a', 'Bea', 2), b: conv('b', 'Cal', 3), c: conv('c', 'Abe', 1) },
} as unknown as Store;
const search = newSavedSearch('All', emptyQuery(), 0);
const ids = (over: object) => matchSavedSearch({ ...search, ...over }, store).map((c) => c.id);

describe('a saved search keeps its sort', () => {
  it('runs in the saved field and direction', () => {
    expect(ids({ sortBy: 'name', sortDir: 'asc' })).toEqual(['c', 'a', 'b']);
    expect(ids({ sortBy: 'name', sortDir: 'desc' })).toEqual(['b', 'a', 'c']);
    expect(ids({ sortBy: 'dateAdded', sortDir: 'asc' })).toEqual(['c', 'a', 'b']);
  });

  it('leaves a search saved without a sort in stored order', () => {
    expect(ids({ sortBy: undefined, sortDir: undefined })).toEqual(['a', 'b', 'c']);
  });

  it('says what the sort is', () => {
    expect(describeSort('name', 'asc')).toBe('Name, A→Z');
    expect(describeSort('dateAdded')).toBe('Date added, descending ↓');
  });
});
