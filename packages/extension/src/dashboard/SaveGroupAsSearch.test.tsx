// @vitest-environment jsdom
// Saving one group of a search as a saved search of its own, so other searches
// can reuse it through "is in saved search".
import React, { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import AdvancedSearch from './SearchBuilder';
import { resetSyncedPrefs } from '../ui/prefs';
import {
  newCondition, newGroup, newSavedSearch, groupAsSavedSearch, groupSearchName, filterByQuery,
  type QueryContext, type QueryGroup, type SavedSearch,
} from '../search';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const tags = { vip: { id: 'vip', name: 'VIP', color: '#cc0000' } } as any;

function sample(): QueryGroup {
  const warm = {
    ...newGroup('or', [
      { ...newCondition('tags', 'tags'), op: 'hasAny', values: ['vip'] },
      { ...newCondition('name'), op: 'contains', value: 'smith' },
    ]),
    note: 'Warm leads\nfrom the spring list',
  };
  const cold = { ...newGroup('and', [{ ...newCondition('name'), op: 'contains', value: 'zed' }]), negate: true, note: 'Not Zed' };
  return newGroup('and', [warm, cold]);
}

describe('groupAsSavedSearch', () => {
  it('makes the group the whole query, with fresh ids and its note as the description', () => {
    const q = sample();
    const group = q.children[0] as QueryGroup;
    const s = groupAsSavedSearch(group, 'Warm', {}, 'active');
    expect(s.name).toBe('Warm');
    expect(s.description).toBe('Warm leads\nfrom the spring list');
    expect(s.archiveScope).toBe('active');
    expect(s.query.combinator).toBe('or');
    expect(s.query).not.toHaveProperty('note');
    expect(s.query.children).toHaveLength(2);
    expect(s.query.id).not.toBe(group.id);
    s.query.children.forEach((c, i) => expect(c.id).not.toBe(group.children[i].id));
    // A copy: changing the original group later leaves the search as saved.
    group.children.pop();
    expect(s.query.children).toHaveLength(2);
  });

  it('keeps NOT, gets a unique name, and goes last in the list', () => {
    const existing = { a: { ...newSavedSearch('Not Zed', newGroup(), 4), id: 'a' } } as Record<string, SavedSearch>;
    const s = groupAsSavedSearch(sample().children[1] as QueryGroup, 'Not Zed', existing);
    expect(s.name).toBe('Not Zed (2)');
    expect(s.query.negate).toBe(true);
    expect(s.order).toBe(5);
    expect(s).not.toHaveProperty('archiveScope');
  });

  it('matches the same contacts through "is in saved search" as the group did', () => {
    const group = sample().children[0] as QueryGroup;
    const s = groupAsSavedSearch(group, 'Warm', {});
    const convs = [
      { id: '1', participantName: 'Ann Smith', tags: [] },
      { id: '2', participantName: 'Bob', tags: ['vip'] },
      { id: '3', participantName: 'Cy', tags: [] },
    ] as any[];
    const ctx = { now: 0, tags, tagGroups: {}, fieldDefs: {}, savedSearches: { [s.id]: s } } as QueryContext;
    const viaRef = newGroup('and', [{ ...newCondition('savedSearch', 'savedSearch'), op: 'inAny', values: [s.id] }]);
    const direct = filterByQuery(convs, newGroup('and', [group]), ctx).map((c) => c.id);
    expect(direct).toEqual(['1', '2']);
    expect(filterByQuery(convs, viaRef, ctx).map((c) => c.id)).toEqual(direct);
  });

  it('names from the first line of the note', () => {
    expect(groupSearchName(sample().children[0] as QueryGroup)).toBe('Warm leads');
    expect(groupSearchName(newGroup())).toBe('');
  });
});

// ---- the control ---------------------------------------------------------

let host: HTMLDivElement;
let root: Root;
let saves: { group: QueryGroup; name: string }[];

beforeEach(() => {
  resetSyncedPrefs();
  window.localStorage.clear();
  saves = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function Harness({ initial, canSave = true }: { initial: QueryGroup; canSave?: boolean }) {
  const [query, setQuery] = useState(initial);
  const noop = () => {};
  return (
    <AdvancedSearch
      query={query} onQueryChange={setQuery} tags={tags} tagGroups={{}} fieldDefs={{}}
      savedSearches={{}} activePresetId={null} dirty={false} matchCount={0} totalCount={0}
      onApplyPreset={noop} onSaveNewPreset={noop} onUpdateActivePreset={noop}
      onSaveGroupAsSearch={canSave ? (group, name) => { saves.push({ group, name }); return `${name} (2)`; } : undefined}
    />
  );
}
const mount = (initial: QueryGroup, canSave = true) => act(() => { root.render(<Harness initial={initial} canSave={canSave} />); });
const links = () => [...host.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'save as search…');
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const nameField = () => host.querySelector<HTMLInputElement>('input[aria-label="Name for the new saved search"]');
const type = (el: HTMLInputElement, text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

describe('save as search control', () => {
  it('shows on each nested group, not on the whole query', () => {
    mount(sample());
    expect(links()).toHaveLength(2);
  });

  it('is not shown where no one can save', () => {
    mount(sample(), false);
    expect(links()).toHaveLength(0);
  });

  it('takes two steps: the first click only opens a name field, prefilled from the note', async () => {
    const q = sample();
    mount(q);
    click(links()[0]);
    expect(saves).toHaveLength(0);
    expect(nameField()!.value).toBe('Warm leads');
    type(nameField()!, 'Warm leads (spring)');
    await act(async () => { button('Save as search').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(saves).toHaveLength(1);
    expect(saves[0].name).toBe('Warm leads (spring)');
    expect(saves[0].group.id).toBe(q.children[0].id);
    expect(nameField()).toBeNull();
    expect(host.querySelector('[role="status"]')!.textContent).toContain('Warm leads (spring) (2)');
  });

  it('cancel saves nothing', () => {
    mount(sample());
    click(links()[1]);
    click(button('cancel'));
    expect(saves).toHaveLength(0);
    expect(nameField()).toBeNull();
  });

  it('is offered on a collapsed group too', () => {
    const q = sample();
    mount(q);
    click(button('▾ Collapse'));
    expect(host.querySelector(`[data-collapsed-group="${q.children[0].id}"]`)).not.toBeNull();
    expect(host.querySelector(`[data-save-group="${q.children[0].id}"]`)).not.toBeNull();
    expect(links()).toHaveLength(2);
  });

  it("sits inside the collapsed group's box, not beside it", () => {
    const q = sample();
    mount(q);
    click(button('▾ Collapse'));
    const id = q.children[0].id;
    const box = host.querySelector(`[data-collapsed-box="${id}"]`)!;
    expect(box).not.toBeNull();
    expect(box.contains(host.querySelector(`[data-collapsed-group="${id}"]`))).toBe(true);
    expect(box.contains(host.querySelector(`[data-save-group="${id}"]`))).toBe(true);
  });
});
