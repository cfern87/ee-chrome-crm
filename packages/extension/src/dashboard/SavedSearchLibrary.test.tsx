// @vitest-environment jsdom
// The Saved searches library: aligned rows, moving by menu and keyboard,
// sections, the delete warning, and the offer to drop number prefixes.
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyQuery, type QueryContext, type SavedSearch } from '../search';
import type { SearchSection } from '../searchSections';
import type { SearchUsage } from '../searchUsage';
import { SavedSearchLibrary, type SavedSearchLibraryProps } from './SavedSearchLibrary';
import { SavedSearchPicker } from './SearchBuilder';
import { SearchSectionsContext } from './SavedSearchSelect';
import { resetSyncedPrefs } from '../ui/prefs';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const search = (id: string, name: string, order: number, extra: Partial<SavedSearch> = {}): SavedSearch =>
  ({ id, name, query: emptyQuery(), order, createdAt: order, updatedAt: 0, ...extra });
const ctx: QueryContext = { now: 0, tags: {}, tagGroups: {}, fieldDefs: {} };
const sections: SearchSection[] = [
  { id: 'daily', name: 'Daily', order: 0, createdAt: 0 },
  { id: 'admin', name: 'Admin', order: 1, createdAt: 0 },
];

let root: Root;
let host: HTMLDivElement;
let calls: Array<[string, ...unknown[]]>;

beforeEach(() => {
  resetSyncedPrefs();
  calls = [];
  (globalThis as any).chrome = {
    runtime: { id: 'test', lastError: undefined, sendMessage: (_m: unknown, cb: (r: unknown) => void) => cb({ success: true }) },
    storage: {
      local: { get: (_k: string, cb: (r: unknown) => void) => cb({}), set: (_v: object, cb?: () => void) => cb?.() },
      sync: { get: (_k: unknown, cb: (r: unknown) => void) => cb({}), set: (_v: unknown, cb?: () => void) => cb?.() },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function mount(searches: Record<string, SavedSearch>, opts: { sections?: SearchSection[]; usage?: Record<string, SearchUsage[]> } = {}) {
  const log = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
  const props: SavedSearchLibraryProps = {
    savedSearches: searches,
    sections: opts.sections ?? [],
    ctx,
    activeId: null,
    countFor: (s) => s.name.length,
    usageFor: (id) => opts.usage?.[id] ?? [],
    onOpen: log('open'),
    onEditConditions: log('edit'),
    onRename: log('rename'),
    onTogglePin: log('pin'),
    onToggleDashboard: log('dashboard'),
    onCopy: log('copy'),
    onDelete: log('delete'),
    onMove: log('move'),
    onAddSection: (name) => { calls.push(['addSection', name]); return 'new'; },
    onRenameSection: log('renameSection'),
    onMoveSection: log('moveSection'),
    onDeleteSection: log('deleteSection'),
    onRenameMany: log('renameMany'),
    onNewSearch: log('new'),
    onClose: log('close'),
  };
  act(() => root.render(<SavedSearchLibrary {...props} />));
}

const row = (id: string) => host.querySelector<HTMLElement>(`[data-search-row="${id}"]`)!;
const buttonIn = (el: Element, name: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent === name || b.getAttribute('aria-label') === name)!;
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const rowIds = () => [...host.querySelectorAll('[data-search-row]')].map((r) => r.getAttribute('data-search-row'));

describe('SavedSearchLibrary', () => {
  it('lists every search on the same grid, with ★ and ▦ in their own columns', () => {
    mount({ a: search('a', 'Alpha', 0, { pinned: true }), b: search('b', 'Bravo long name', 1, { onDashboard: true }) });
    expect(rowIds()).toEqual(['a', 'b']);
    const templates = rowIds().map((id) => row(id!).style.gridTemplateColumns);
    expect(new Set(templates).size).toBe(1);
    expect(row('a').querySelector('[data-count]')!.textContent).toBe('5');
    expect(buttonIn(row('a'), 'Remove Alpha from the quick bar').getAttribute('aria-pressed')).toBe('true');
    expect(buttonIn(row('b'), 'Add Bravo long name to the quick bar').getAttribute('aria-pressed')).toBe('false');
    click(buttonIn(row('b'), "Remove Bravo long name's count tile from the Dashboard"));
    expect(calls).toEqual([['dashboard', 'b']]);
  });

  it('shows no section headers until there are sections', () => {
    mount({ a: search('a', 'Alpha', 0) });
    expect(host.querySelector('[data-section-header]')).toBeNull();
  });

  it('groups by section, keeping empty sections to drop into, loose ones last', () => {
    mount({ a: search('a', 'Alpha', 0, { section: 'admin' }), b: search('b', 'Bravo', 1) }, { sections });
    const headers = [...host.querySelectorAll('[data-section-header]')].map((h) => h.textContent);
    expect(headers[0]).toContain('Daily');
    expect(headers[1]).toContain('Admin');
    expect(headers[2]).toContain('Not in a section');
    expect(host.textContent).toContain('Empty. Drag searches here');
  });

  it('moves with Alt+arrows, crossing into the next section at the edge', () => {
    mount({
      a: search('a', 'Alpha', 0, { section: 'daily' }),
      b: search('b', 'Bravo', 1, { section: 'daily' }),
      c: search('c', 'Charlie', 2, { section: 'admin' }),
    }, { sections });
    const key = (id: string, k: string) => act(() => {
      row(id).dispatchEvent(new KeyboardEvent('keydown', { key: k, altKey: true, bubbles: true }));
    });
    key('b', 'ArrowUp');
    key('a', 'ArrowDown');
    key('b', 'ArrowDown');
    key('c', 'ArrowUp');
    expect(calls).toEqual([
      ['move', 'b', 'a', 'daily'],
      ['move', 'a', null, 'daily'],
      ['move', 'b', 'c', 'admin'],
      ['move', 'c', null, 'daily'],
    ]);
  });

  it('moves to another section, or to the top, from the ⋯ menu', () => {
    mount({ a: search('a', 'Alpha', 0, { section: 'daily' }), b: search('b', 'Bravo', 1, { section: 'daily' }) }, { sections });
    click(buttonIn(row('b'), 'More actions for Bravo'));
    click(buttonIn(row('b'), 'Move to Admin'));
    click(buttonIn(row('b'), 'More actions for Bravo'));
    click(buttonIn(row('b'), 'Move to top'));
    expect(calls).toEqual([['move', 'b', null, 'admin'], ['move', 'b', 'a', 'daily']]);
  });

  it('opens details on click, and renames from there', () => {
    mount({ a: search('a', 'Alpha', 0, { description: 'first' }) });
    click(row('a'));
    const pane = host.querySelector('[data-search-detail]')!;
    const name = pane.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Alpha 2');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(buttonIn(pane, 'Save name'));
    expect(calls).toEqual([['rename', 'a', 'Alpha 2', 'first']]);
  });

  it('warns before a delete, naming everything that uses the search', () => {
    mount({ a: search('a', 'Alpha', 0), b: search('b', 'Bravo', 1) }, {
      usage: { a: [{ kind: 'ratioTile', name: 'Reply rate' }, { kind: 'automation', name: 'Tag hot' }] },
    });
    expect(row('a').textContent).toContain('1 ratio tile');
    expect(row('a').textContent).toContain('1 action');
    click(buttonIn(row('a'), 'More actions for Alpha'));
    click(buttonIn(row('a'), 'Delete…'));
    const warning = host.querySelector('[data-delete-warning]')!;
    expect(warning.textContent).toContain('Ratio tile “Reply rate”');
    expect(warning.textContent).toContain('Action “Tag hot”');
    // A warning, not a block.
    click(buttonIn(host.querySelector('[data-delete-confirm]')!, 'Delete'));
    expect(calls).toEqual([['delete', 'a']]);
  });

  it('says nothing extra for a search nothing uses', () => {
    mount({ b: search('b', 'Bravo', 1) });
    click(row('b'));
    click(buttonIn(host.querySelector('[data-search-detail]')!, 'Delete…'));
    expect(host.querySelector('[data-delete-warning]')).toBeNull();
  });

  it('filters by name or condition, hiding empty sections', () => {
    mount({ a: search('a', 'Alpha', 0, { section: 'daily' }), b: search('b', 'Bravo', 1, { section: 'admin' }) }, { sections });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Filter saved searches"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'brav');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(rowIds()).toEqual(['b']);
    expect([...host.querySelectorAll('[data-section-header]')].map((h) => h.getAttribute('data-section-header'))).toEqual(['admin']);
  });

  it('adds a section and opens its name for editing', () => {
    mount({ a: search('a', 'Alpha', 0) }, { sections });
    click(buttonIn(host, '+ Section'));
    expect(calls).toEqual([['addSection', 'New section']]);
  });

  it('offers to drop number prefixes once there are sections', () => {
    mount({ a: search('a', '2. Rest', 0), b: search('b', 'Bravo', 1) }, { sections });
    expect(host.querySelector('[data-prefix-offer]')!.textContent).toContain('“2. Rest”');
    click(buttonIn(host, 'Remove numbers'));
    expect(calls).toEqual([['renameMany', { a: 'Rest' }]]);
  });

  it('does not offer it without sections', () => {
    mount({ a: search('a', '2. Rest', 0) });
    expect(host.querySelector('[data-prefix-offer]')).toBeNull();
  });
});

describe('saved-search picker', () => {
  const searches = {
    a: search('a', 'Alpha', 0, { section: 'admin' }),
    b: search('b', 'Bravo', 1),
    c: search('c', 'Charlie', 2, { section: 'daily' }),
  };

  it('groups by section and ends in "Manage saved searches…"', () => {
    let managed = 0;
    const picked: string[] = [];
    act(() => root.render(
      <SearchSectionsContext.Provider value={sections}>
        <SavedSearchPicker savedSearches={searches} activeId="b" onApply={(p) => picked.push(p.id)} onManage={() => { managed++; }} ctx={ctx} />
      </SearchSectionsContext.Provider>,
    ));
    const select = host.querySelector('select')!;
    const groups = [...select.querySelectorAll('optgroup')].map((g) => [g.label, [...g.querySelectorAll('option')].map((o) => o.textContent)]);
    expect(groups.slice(0, 3)).toEqual([['Daily', ['Charlie']], ['Admin', ['Alpha']], ['Not in a section', ['Bravo']]]);

    act(() => { select.value = 'crm-manage-searches'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(managed).toBe(1);
    expect(picked).toEqual([]);
    expect(select.value).toBe('b');
  });
});
