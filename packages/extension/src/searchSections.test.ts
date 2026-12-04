import { describe, it, expect } from 'vitest';
import { emptyQuery, type SavedSearch } from './search';
import {
  addSearchSection, deleteSearchSection, groupBySection, moveSearchSection, numberedSearches, orderBySections,
  readSearchSections, renameSearchSection, sectionOf, stripNumberPrefix, SEARCH_SECTIONS_KEY,
} from './searchSections';
import { mergeSettings } from './settingsMerge';

const search = (id: string, order: number, section?: string, name = id): SavedSearch =>
  ({ id, name, query: emptyQuery(), order, createdAt: order, updatedAt: order, ...(section ? { section } : {}) });
const bag = (...list: SavedSearch[]) => Object.fromEntries(list.map((s) => [s.id, s]));

describe('sections', () => {
  it('adds, renames, moves and deletes', () => {
    let { settings, id: daily } = addSearchSection({}, 'Daily', 1_000);
    const second = addSearchSection(settings, 'Admin', 2_000);
    settings = second.settings;
    expect(readSearchSections(settings).map((s) => s.name)).toEqual(['Daily', 'Admin']);

    settings = renameSearchSection(settings, daily, '  Daily workflow ', 3_000);
    settings = moveSearchSection(settings, second.id, -1, 4_000);
    expect(readSearchSections(settings).map((s) => s.name)).toEqual(['Admin', 'Daily workflow']);

    settings = deleteSearchSection(settings, second.id, 5_000);
    expect(readSearchSections(settings).map((s) => s.name)).toEqual(['Daily workflow']);
  });

  it('ignores a blank rename', () => {
    const { settings, id } = addSearchSection({}, 'Daily', 1_000);
    expect(readSearchSections(renameSearchSection(settings, id, '   ', 2_000))[0].name).toBe('Daily');
  });

  // A section added on each machine must survive the merge, and a delete must
  // stick rather than be restored by the machine that still has it.
  it('merges per section across machines, deletes included', () => {
    const base = addSearchSection({}, 'Shared', 1_000);
    const laptop = addSearchSection(base.settings, 'Laptop', 2_000).settings;
    const desktop = deleteSearchSection(addSearchSection(base.settings, 'Desktop', 2_500).settings, base.id, 3_000);
    const merged = mergeSettings(laptop, desktop, 4_000);
    expect(readSearchSections(merged).map((s) => s.name).sort()).toEqual(['Desktop', 'Laptop']);
  });

  it('reads junk defensively', () => {
    expect(readSearchSections({ [SEARCH_SECTIONS_KEY]: [null, { id: '' }, { id: 'x', name: 5 }] }))
      .toEqual([{ id: 'x', name: 'Untitled section', order: 0, createdAt: 0 }]);
  });
});

describe('grouping searches', () => {
  const sections = [
    { id: 's1', name: 'One', order: 0, createdAt: 0 },
    { id: 's2', name: 'Two', order: 1, createdAt: 0 },
  ];

  it('groups in section order, loose ones last, empty sections kept', () => {
    const searches = bag(search('a', 0, 's2'), search('b', 1), search('c', 2, 's2'), search('d', 3, 'gone'));
    const groups = groupBySection(searches, sections);
    expect(groups.map((g) => [g.section?.id ?? null, g.searches.map((s) => s.id)])).toEqual([
      ['s1', []], ['s2', ['a', 'c']], [null, ['b', 'd']],
    ]);
    expect(orderBySections(searches, sections).map((s) => s.id)).toEqual(['a', 'c', 'b', 'd']);
  });

  it('is one flat group with no sections', () => {
    const groups = groupBySection(bag(search('a', 1), search('b', 0)), []);
    expect(groups).toHaveLength(1);
    expect(groups[0].searches.map((s) => s.id)).toEqual(['b', 'a']);
  });

  it('treats a search whose section was deleted as in none', () => {
    expect(sectionOf(search('a', 0, 'gone'), sections)).toBeNull();
    expect(sectionOf(search('a', 0, 's1'), sections)).toBe('s1');
  });
});

describe('stripNumberPrefix', () => {
  it.each([
    ['2. rest of active convos', 'rest of active convos'],
    ['8.5 I dropped these', 'I dropped these'],
    ['9.5. Rest of Responded', 'Rest of Responded'],
    ['10. - Recovery Conversations', 'Recovery Conversations'],
    ['10.5. First contact - no response', 'First contact - no response'],
    ['3) follow-up check', 'follow-up check'],
    ['4 responded last 24', 'responded last 24'],
  ])('%s → %s', (name, want) => expect(stripNumberPrefix(name)).toBe(want));

  it.each(['Responded 30d', '30 day check-in', '42', 'ADMIN - Send and Unreplied', "Today's Follow-Ups"])(
    'leaves %s alone', (name) => expect(stripNumberPrefix(name)).toBe(name));

  it('lists the numbered searches', () => {
    const searches = bag(search('a', 0, undefined, '2. Rest'), search('b', 1, undefined, 'Responded 30d'));
    expect(numberedSearches(searches).map((s) => s.id)).toEqual(['a']);
  });
});
