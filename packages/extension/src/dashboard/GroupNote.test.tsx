// @vitest-environment jsdom
// Group notes in the search builder: writing one, folding a group up behind it,
// the hover outline of what is folded away, and expanding it again.
import React, { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QueryEditor, SavedSearchPreview } from './SearchBuilder';
import { placeTip } from './GroupNote';
import { resetSyncedPrefs } from '../ui/prefs';
import {
  newCondition, newGroup, normalizeQuery, describeQuery, outlineQuery,
  type QueryContext, type QueryGroup,
} from '../search';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const tags = { vip: { id: 'vip', name: 'VIP', color: '#cc0000' }, cold: { id: 'cold', name: 'Cold', color: '#0000cc' } } as any;
const ctx = { now: 0, tags, tagGroups: {}, fieldDefs: {} } as QueryContext;

/** name contains "a" AND (tag VIP OR (name unfinished)) */
function sample(note?: string): QueryGroup {
  const inner = newGroup('or', [
    { ...newCondition('tags', 'tags'), op: 'hasAny', values: ['vip', 'cold'] },
    { ...newGroup('and', [{ ...newCondition('name'), value: 'smith' }, newCondition('email')]), negate: true, note: 'Family' },
  ]);
  return newGroup('and', [{ ...newCondition('name'), value: 'a' }, note ? { ...inner, note } : inner]);
}

let host: HTMLDivElement;
let root: Root;
let latest: QueryGroup;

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
});

function Harness({ initial }: { initial: QueryGroup }) {
  const [query, setQuery] = useState(initial);
  latest = query;
  return <QueryEditor query={query} onChange={setQuery} tags={tags} tagGroups={{}} fieldDefs={{}} />;
}
const mount = (initial: QueryGroup) => act(() => { root.render(<Harness initial={initial} />); });

const buttons = (label: string) => [...host.querySelectorAll('button')].filter((b) => b.textContent?.trim() === label);
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const notes = () => [...host.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="Group note"]')];
const card = () => host.querySelector<HTMLButtonElement>('[data-collapsed-group]');
const tip = () => document.querySelector<HTMLElement>('[role="tooltip"]');
const type = (el: HTMLTextAreaElement, text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const blur = (el: Element) => act(() => { el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });

describe('group notes', () => {
  it('survive a round trip through storage, and blank ones are dropped', () => {
    const q = normalizeQuery(JSON.parse(JSON.stringify(sample('Warm leads'))));
    expect((q.children[1] as QueryGroup).note).toBe('Warm leads');
    expect(normalizeQuery({ ...newGroup(), note: '   ' })).not.toHaveProperty('note');
  });

  it('do not change the one-line summary', () => {
    const plain = sample();
    const noted = { ...plain, note: 'Anything' };
    expect(describeQuery(noted, ctx)).toBe(describeQuery(plain, ctx));
  });

  it('outline every line, including unfinished ones and nested notes', () => {
    const outline = outlineQuery(sample('Warm leads'), ctx) as any;
    const inner = outline.children[1];
    expect(inner.note).toBe('Warm leads');
    expect(inner.children[0].parts.values.map((v: any) => v.text)).toEqual(['VIP', 'Cold']);
    expect(inner.children[1]).toMatchObject({ negate: true, note: 'Family' });
    expect(inner.children[1].children[1].unfinished).toBe(true);
  });

  it('can be added to a group, and removing the text removes the note', () => {
    mount(newGroup('and', [newCondition()]));
    expect(notes()).toHaveLength(0);
    expect(buttons('▾ Collapse')).toHaveLength(0);
    click(buttons('+ Note')[0]);
    type(notes()[0], 'Why these people');
    expect(latest.note).toBe('Why these people');
    expect(buttons('▾ Collapse')).toHaveLength(1);
    type(notes()[0], '');
    blur(notes()[0]);
    expect(latest).not.toHaveProperty('note');
    expect(notes()).toHaveLength(0);
    expect(buttons('+ Note')).toHaveLength(1);
  });

  it('collapse a group to its note without changing the search, and click expands it', () => {
    const initial = sample('Warm leads');
    mount(initial);
    const selects = () => host.querySelectorAll('select').length;
    const before = selects();
    // The noted groups: "Warm leads" and, inside it, "Family".
    click(buttons('▾ Collapse')[0]);
    expect(card()!.textContent).toContain('Warm leads');
    expect(card()!.textContent).toContain('3 conditions hidden');
    expect(card()!.textContent).toContain('1 unfinished');
    expect(card()!.textContent).not.toContain('VIP');
    expect(selects()).toBeLessThan(before);
    expect(latest).toBe(initial);
    click(card()!);
    expect(card()).toBeNull();
    expect(selects()).toBe(before);
    expect(document.activeElement?.textContent).toBe('▾ Collapse');
  });

  it('stay collapsed the next time the search is shown', () => {
    const initial = sample('Warm leads');
    mount(initial);
    click(buttons('▾ Collapse')[0]);
    act(() => root.unmount());
    root = createRoot(host);
    mount(initial);
    expect(card()!.textContent).toContain('Warm leads');
  });

  it('outline the hidden conditions one per line on focus; Escape closes only that', () => {
    mount(sample('Warm leads'));
    click(buttons('▾ Collapse')[0]);
    expect(tip()).toBeNull();
    act(() => { card()!.focus(); });
    const lines = [...tip()!.querySelectorAll('[data-outline-line]')];
    expect(lines).toHaveLength(4); // tags, nested group, and its two conditions
    expect(tip()!.textContent).toContain('Match if ANY of these is true:');
    expect(tip()!.textContent).toContain('NOT a match if ALL of these are true:');
    expect(tip()!.textContent).toContain('Family');
    expect(tip()!.textContent).toContain('Unfinished: ignored until completed');
    expect(card()!.getAttribute('aria-describedby')).toBe(tip()!.id);

    let reachedPanel = false;
    const panel = () => { reachedPanel = true; };
    document.addEventListener('keydown', panel);
    act(() => { card()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    document.removeEventListener('keydown', panel);
    expect(tip()).toBeNull();
    expect(reachedPanel).toBe(false);
  });

  it('expand when the outline itself is clicked', () => {
    mount(sample('Warm leads'));
    click(buttons('▾ Collapse')[0]);
    act(() => { card()!.focus(); });
    click(tip()!);
    expect(card()).toBeNull();
    expect(tip()).toBeNull();
  });

  it('are shown in full, read only, in a saved-search preview', () => {
    const initial = sample('Warm leads');
    mount(initial);
    click(buttons('▾ Collapse')[0]);
    const search = { id: 's', name: 'S', query: initial, order: 0, createdAt: 0, updatedAt: 0 };
    act(() => { root.render(<SavedSearchPreview search={search} ctx={ctx} />); });
    expect(card()).toBeNull();
    expect(notes()).toHaveLength(0);
    expect(buttons('+ Note')).toHaveLength(0);
    expect(host.textContent).toContain('Warm leads');
    expect(host.textContent).toContain('Family');
  });

  it('words negation the same in the builder, and leaves the note as written', () => {
    mount({ ...sample(), negate: true, note: 'Never message these' });
    expect(host.textContent).toContain('NOT a match if ALL of these are true:');
    click(buttons('▾ Collapse')[0]);
    expect(card()!.textContent).toMatch(/^▸Never message theseNOT group · /);
  });

  it('keeps the outline on screen', () => {
    const view = { width: 500, height: 600 };
    expect(placeTip({ top: 100, bottom: 130, left: 300 }, 200, view)).toMatchObject({ top: 136, left: 52, width: 440 });
    expect(placeTip({ top: 500, bottom: 530, left: 10 }, 200, view).top).toBe(294);
    const tall = placeTip({ top: 200, bottom: 230, left: 10 }, 900, view);
    expect(tall.maxHeight).toBe(356);
    expect(tall.top).toBe(236);
  });
});
