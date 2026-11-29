// @vitest-environment jsdom
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyQuery, type SavedSearch } from '../search';
import { PinnedSearchChips } from './SearchBuilder';
import { SavedSearchSelect, SAVED_SEARCH_SORT_KEY, orderSavedSearches } from './SavedSearchSelect';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const search = (id: string, name: string, order: number): SavedSearch =>
  ({ id, name, query: emptyQuery(), order, pinned: true, createdAt: order, updatedAt: 0 });

const searches = {
  w: search('w', 'Warm', 0),
  c: search('c', 'cold 10', 1),
  d: search('d', 'Cold 9', 2),
  a: search('a', 'Active', 3),
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  window.localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (node: React.ReactElement) => act(() => root.render(node));
const optionsOf = (label: string) =>
  [...host.querySelectorAll(`select[aria-label="${label}"] option`)].map((o) => o.textContent);
const press = (name: string) => act(() => {
  [...host.querySelectorAll('[data-saved-search-sort] button')]
    .find((b) => b.textContent === name)!
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
});

describe('orderSavedSearches', () => {
  it('follows the manual order, or the names ignoring case and counting numbers', () => {
    expect(orderSavedSearches(searches, 'manual').map((s) => s.id)).toEqual(['w', 'c', 'd', 'a']);
    expect(orderSavedSearches(searches, 'az').map((s) => s.id)).toEqual(['a', 'd', 'c', 'w']);
  });
});

describe('SavedSearchSelect', () => {
  const two = (
    <>
      <SavedSearchSelect aria-label="First" savedSearches={searches} before={<option value="">Pick</option>} after={<option value="x">Custom</option>} />
      <SavedSearchSelect aria-label="Second" savedSearches={searches} sortToggle={false} />
      <PinnedSearchChips savedSearches={searches} activeId={null} onApply={() => {}} onClear={() => {}} ctx={{ now: 0, tags: {}, tagGroups: {}, fieldDefs: {} }} />
    </>
  );
  const chips = () => [...host.querySelectorAll('button')]
    .filter((b) => !b.closest('[data-saved-search-sort]'))
    .map((b) => b.textContent);

  it('starts in the manual order and one toggle re-sorts every list', async () => {
    await render(two);
    expect(optionsOf('First')).toEqual(['Pick', 'Warm', 'cold 10', 'Cold 9', 'Active', 'Custom']);

    await press('A–Z');
    expect(optionsOf('First')).toEqual(['Pick', 'Active', 'Cold 9', 'cold 10', 'Warm', 'Custom']);
    expect(optionsOf('Second')).toEqual(['Active', 'Cold 9', 'cold 10', 'Warm']);
    expect(chips()).toEqual(['Active', 'Cold 9', 'cold 10', 'Warm']);

    await press('Manual');
    expect(optionsOf('Second')).toEqual(['Warm', 'cold 10', 'Cold 9', 'Active']);
  });

  it('remembers the choice', async () => {
    window.localStorage.setItem(SAVED_SEARCH_SORT_KEY, '"az"');
    await render(two);
    expect(optionsOf('Second')[0]).toBe('Active');
    expect(host.querySelector('[data-saved-search-sort] button[aria-pressed="true"]')!.textContent).toBe('A–Z');
  });

  it('offers no toggle when there is nothing to sort', async () => {
    await render(<SavedSearchSelect aria-label="Only" savedSearches={{ w: searches.w }} />);
    expect(host.querySelector('[data-saved-search-sort]')).toBeNull();
  });
});
