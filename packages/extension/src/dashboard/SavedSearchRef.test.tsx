// @vitest-environment jsdom
// "is in saved search" shows each chosen search the way a group folded behind
// its note does: name, count, hover outline, and a click to open its
// conditions read only.
import React, { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import AdvancedSearch from './SearchBuilder';
import { resetSyncedPrefs } from '../ui/prefs';
import { newCondition, newGroup, newSavedSearch, type QueryGroup, type SavedSearch } from '../search';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const tags = { vip: { id: 'vip', name: 'VIP', color: '#cc0000' } } as any;

const warm: SavedSearch = {
  ...newSavedSearch('Warm leads', newGroup('or', [
    { ...newCondition('tags', 'tags'), op: 'hasAny', values: ['vip'] },
    { ...newCondition('name'), op: 'contains', value: 'smith' },
  ]), 0),
  id: 'warm',
  description: 'Chased this spring',
};
const savedSearches = { warm } as Record<string, SavedSearch>;

const refQuery = (ids: string[]): QueryGroup =>
  newGroup('and', [{ ...newCondition('savedSearch', 'savedSearch'), op: 'inAny', values: ids }]);

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  resetSyncedPrefs();
  window.localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

function Harness({ initial }: { initial: QueryGroup }) {
  const [query, setQuery] = useState(initial);
  const noop = () => {};
  return (
    <AdvancedSearch
      query={query} onQueryChange={setQuery} tags={tags} tagGroups={{}} fieldDefs={{}}
      savedSearches={savedSearches} activePresetId={null} dirty={false} matchCount={0} totalCount={0}
      onApplyPreset={noop} onSaveNewPreset={noop} onUpdateActivePreset={noop}
    />
  );
}
const mount = (q: QueryGroup) => act(() => { root.render(<Harness initial={q} />); });
const card = () => host.querySelector<HTMLButtonElement>('[data-saved-search-ref="warm"]');
const opened = () => host.querySelector('[data-saved-search-ref-open="warm"]');
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

describe('saved search preview in "is in saved search"', () => {
  it('shows each chosen search folded, with its name, description and condition count', () => {
    mount(refQuery(['warm']));
    const c = card()!;
    expect(c).not.toBeNull();
    expect(c.textContent).toContain('Warm leads');
    expect(c.textContent).toContain('Chased this spring');
    expect(c.textContent).toContain('2 conditions hidden · hover to preview · click to show');
    expect(opened()).toBeNull();
  });

  it('outlines the conditions on focus, like a folded group', () => {
    mount(refQuery(['warm']));
    act(() => { card()!.focus(); });
    const tip = document.body.querySelector('[role="tooltip"]')!;
    expect(tip).not.toBeNull();
    expect(tip.textContent).toContain('Match if ANY of these is true:');
    expect(tip.textContent).toContain('VIP');
    expect(tip.textContent).toContain('smith');
  });

  it('click opens the conditions read only, and Collapse folds them again', () => {
    mount(refQuery(['warm']));
    click(card()!);
    const box = opened()!;
    expect(box).not.toBeNull();
    expect(box.textContent).toContain('Preview only');
    expect(box.querySelector('fieldset[disabled]')).not.toBeNull();
    expect((box.querySelector('fieldset input[value="smith"]') as HTMLInputElement).value).toBe('smith');
    // Read only: no note or save controls inside.
    expect([...box.querySelectorAll('button')].some((b) => b.textContent?.includes('+ Note'))).toBe(false);
    const collapse = [...box.querySelectorAll('button')].find((b) => b.textContent?.trim() === '▾ Collapse')!;
    click(collapse);
    expect(opened()).toBeNull();
    expect(card()).not.toBeNull();
  });

  it('shows nothing for no choice or a deleted search', () => {
    mount(refQuery(['gone']));
    expect(host.querySelector('[data-saved-search-ref]')).toBeNull();
  });
});
