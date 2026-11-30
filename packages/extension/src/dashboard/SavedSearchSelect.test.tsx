// @vitest-environment jsdom
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyQuery, type SavedSearch } from '../search';
import { PinnedSearchChips } from './SearchBuilder';
import { SavedSearchSelect, orderSavedSearches } from './SavedSearchSelect';
import { EMPTY_STORE, STORAGE_KEY } from '../storage';
import { resetSyncedPrefs } from '../ui/prefs';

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

/** This computer's storage, and what the page asked the background to save. */
let local: Record<string, any>;
let sent: any[];
let changeListeners: Array<(changes: any, area: string) => void>;

const personalWith = (sort?: { mode: string; at: number }) =>
  ({ ...EMPTY_STORE, savedSearches: searches, settings: sort ? { 'ui:savedSearchSort': { value: sort.mode, at: sort.at } } : {} });
/** Personal rewritten on this computer, as a sync from another one does. */
const arrive = (sort: { mode: string; at: number }) => act(() => {
  local[STORAGE_KEY] = personalWith(sort);
  changeListeners.forEach((l) => l({ [STORAGE_KEY]: { newValue: local[STORAGE_KEY] } }, 'local'));
});

beforeEach(() => {
  resetSyncedPrefs();
  window.localStorage.clear();
  local = {};
  sent = [];
  changeListeners = [];
  (globalThis as any).chrome = {
    runtime: { id: 'test', lastError: undefined, sendMessage: (m: any, cb: (r: unknown) => void) => { sent.push(m); cb({ success: true }); } },
    storage: {
      local: {
        get: (k: string, cb: (r: unknown) => void) => cb(k in local ? { [k]: local[k] } : {}),
        set: (v: object, cb?: () => void) => { Object.assign(local, v); cb?.(); },
      },
      sync: { get: (_k: unknown, cb: (r: unknown) => void) => cb({}), set: (_v: unknown, cb?: () => void) => cb?.() },
      onChanged: {
        addListener: (l: (changes: any, area: string) => void) => changeListeners.push(l),
        removeListener: (l: unknown) => { changeListeners = changeListeners.filter((x) => x !== l); },
      },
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

  it('saves the choice to Personal, so it syncs', async () => {
    await render(two);
    await press('A–Z');
    expect(sent).toEqual([{
      type: 'MUTATE_STORE',
      payload: { mutations: [{ op: 'setUiPref', name: 'savedSearchSort', value: 'az', at: expect.any(Number) }], workspace: 'personal', here: true },
    }]);
  });

  it('starts with the saved choice, and follows one made on another computer', async () => {
    local[STORAGE_KEY] = personalWith({ mode: 'az', at: 100 });
    await render(two);
    expect(optionsOf('Second')[0]).toBe('Active');
    expect(host.querySelector('[data-saved-search-sort] button[aria-pressed="true"]')!.textContent).toBe('A–Z');

    await arrive({ mode: 'manual', at: 200 });
    expect(optionsOf('Second')[0]).toBe('Warm');
  });

  it('keeps a new click over an older copy arriving, even after a fast clock', async () => {
    const ahead = Date.now() + 3_600_000;
    local[STORAGE_KEY] = personalWith({ mode: 'az', at: ahead });
    await render(two);
    await press('Manual');
    expect(sent[0].payload.mutations[0].at).toBeGreaterThan(ahead);

    await arrive({ mode: 'az', at: ahead });
    expect(optionsOf('Second')[0]).toBe('Warm');
  });

  it('offers no toggle when there is nothing to sort', async () => {
    await render(<SavedSearchSelect aria-label="Only" savedSearches={{ w: searches.w }} />);
    expect(host.querySelector('[data-saved-search-sort]')).toBeNull();
  });
});
