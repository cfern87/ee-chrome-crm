// QA SPEC — behaviour of the one tag picker, in each of its three modes, as a
// person uses it: opening and closing, searching, keyboard, groups, sorting,
// creating, bulk staging, and what assistive tech is told.
//
// The open panel is portalled to <body> (so a scrolling column can't clip it),
// which is why these tests look in `document`, not in the mount point.

import React, { useState } from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, Simulate } from 'react-dom/test-utils';
import { TagPicker, type TagPickerProps } from './TagPicker';
import { resetSyncedPrefs } from '../ui/prefs';
import type { Tag, TagGroup } from '../storage';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const groups: Record<string, TagGroup> = {
  stage: { id: 'stage', name: 'Stage', color: '#7F77DD', order: 1, createdAt: 1, funnel: true },
  loc: { id: 'loc', name: 'Location', color: '#BA7517', order: 2, createdAt: 2 },
};
const tags: Record<string, Tag> = {
  new: { id: 'new', name: 'New', color: '#378ADD', groupId: 'stage', order: 0, createdAt: 1 },
  hot: { id: 'hot', name: 'Hot lead', color: '#D85A30', groupId: 'stage', order: 1, createdAt: 2 },
  hou: { id: 'hou', name: 'Houston', color: '#BA7517', groupId: 'loc', order: 0, createdAt: 3 },
  aus: { id: 'aus', name: 'Austin', color: '#D4537E', groupId: 'loc', order: 1, createdAt: 4 },
  vip: { id: 'vip', name: 'VIP', color: '#639922', createdAt: 5 },
  dnm: { id: 'dnm', name: 'Do not message', color: '#A32D2D', createdAt: 6, hideInSidebar: true },
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  resetSyncedPrefs();
  window.localStorage.clear();
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { sendMessage: (_m: unknown, cb?: (r: unknown) => void) => cb?.({ success: true }), lastError: undefined },
    storage: {
      local: { get: (_k: unknown, cb: (r: unknown) => void) => cb({}), set: (_v: unknown, cb?: () => void) => cb?.() },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
});

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
});

type Over = Partial<TagPickerProps> & { initial?: string[] };
function mount(over: Over = {}) {
  const onChange = vi.fn<(ids: string[]) => void>();
  const { initial = [], ...props } = over;
  function Harness() {
    const [selected, setSelected] = useState<string[]>(initial);
    return (
      <div>
        <button type="button">outside</button>
        <TagPicker
          tags={tags}
          groups={groups}
          mode="multi"
          label="Tags"
          selected={selected}
          onChange={(next) => { onChange(next); setSelected(next); }}
          {...props}
        />
      </div>
    );
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(<Harness />); });
  return { el: container, onChange };
}

const btn = (scope: ParentNode, text: string | RegExp) => [...scope.querySelectorAll('button')]
  .find((b) => (typeof text === 'string' ? b.textContent?.trim() === text : text.test(b.textContent?.trim() || '')));
const click = (el: Element | undefined | null) => {
  if (!el) throw new Error('nothing to click');
  act(() => { (el as HTMLElement).click(); });
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Tags"]');
const search = () => dialog()!.querySelector<HTMLInputElement>('input[aria-label="Search tags"]')!;
const options = () => [...dialog()!.querySelectorAll<HTMLElement>('[role="option"]')];
const optionNames = () => options().map((o) => o.querySelector('[data-tag-name]')?.textContent || o.textContent?.trim());
const option = (name: string) => options().find((o) => o.querySelector('[data-tag-name]')?.textContent === name);
const type = (value: string) => act(() => { const s = search(); s.value = value; Simulate.change(s); });
const key = (k: string) => act(() => { Simulate.keyDown(search(), { key: k }); });
const open = (el: HTMLElement, label = '+ Choose') => click(btn(el, label));

describe('multi-select', () => {
  it('shows the chosen tags beside a "+ Choose" trigger, and removes one from its chip', () => {
    const { el, onChange } = mount({ initial: ['hou', 'gone'] });
    expect(el.textContent).toContain('Houston');
    expect(el.textContent).toContain('deleted tag');
    const trigger = btn(el, '+ Choose')!;
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    click(el.querySelector('[aria-label="Remove Houston"]'));
    expect(onChange).toHaveBeenLastCalledWith(['gone']);
  });

  it('says nothing is chosen with the caller’s words', () => {
    expect(mount({ emptyText: 'no tags chosen' }).el.textContent).toContain('no tags chosen');
  });

  it('opens a dialog with the search focused and every tag, grouped, in group order', () => {
    const { el } = mount();
    open(el);
    expect(dialog()).not.toBeNull();
    expect(btn(el, '+ Choose')!.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(search());
    expect(optionNames()).toEqual(['New', 'Hot lead', 'Houston', 'Austin', 'VIP', 'Do not message']);
    const headings = [...dialog()!.querySelectorAll('[data-section-label]')].map((h) => h.textContent);
    expect(headings).toEqual(['Stage', 'Location', 'Ungrouped']);
  });

  it('toggles a tag on click and stays open for the next one', () => {
    const { el, onChange } = mount();
    open(el);
    click(option('VIP'));
    expect(onChange).toHaveBeenLastCalledWith(['vip']);
    expect(dialog()).not.toBeNull();
    expect(option('VIP')!.getAttribute('aria-selected')).toBe('true');
    click(option('Austin'));
    expect(onChange).toHaveBeenLastCalledWith(['vip', 'aus']);
    click(option('VIP'));
    expect(onChange).toHaveBeenLastCalledWith(['aus']);
  });

  it('filters as you type, best match first, and says when nothing matches', () => {
    const { el } = mount();
    open(el);
    type('hou');
    expect(optionNames()).toEqual(['Houston']);
    type('locat');
    expect(optionNames()).toEqual(['Houston', 'Austin']);
    type('zzz');
    expect(options()).toHaveLength(0);
    expect(dialog()!.textContent).toContain('No tags match');
  });

  it('moves with the arrow keys, Home and End, and Enter toggles the highlighted row', () => {
    const { el, onChange } = mount();
    open(el);
    const s = search();
    expect(s.getAttribute('aria-activedescendant')).toBe(options()[0].id);
    key('ArrowDown');
    expect(s.getAttribute('aria-activedescendant')).toBe(options()[1].id);
    key('End');
    expect(s.getAttribute('aria-activedescendant')).toBe(options()[5].id);
    key('ArrowDown');
    expect(s.getAttribute('aria-activedescendant')).toBe(options()[0].id);
    key('ArrowUp');
    key('Home');
    key('ArrowDown');
    key('Enter');
    expect(onChange).toHaveBeenLastCalledWith(['hot']);
  });

  it('Escape clears the search first, then closes and gives focus back to the trigger', () => {
    const { el } = mount();
    open(el);
    type('hou');
    key('Escape');
    expect(search().value).toBe('');
    expect(dialog()).not.toBeNull();
    key('Escape');
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(btn(el, '+ Choose'));
  });

  it('closes on a click outside, and on Done', () => {
    const { el } = mount();
    open(el);
    act(() => { btn(el, 'outside')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(dialog()).toBeNull();
    open(el);
    click(btn(dialog()!, 'Done'));
    expect(dialog()).toBeNull();
  });

  it('narrows to a group from the side list, and selects or clears the whole group', () => {
    const { el, onChange } = mount({ initial: ['vip'] });
    open(el);
    const rail = dialog()!.querySelector('[aria-label="Tag groups"]')!;
    expect([...rail.querySelectorAll('button')].map((b) => b.getAttribute('data-scope-label'))).toEqual(['All tags', 'Stage', 'Location', 'Ungrouped']);
    click(btn(rail, /^Location/));
    expect(optionNames()).toEqual(['Houston', 'Austin']);
    click(btn(dialog()!, 'Select all 2'));
    expect(onChange).toHaveBeenLastCalledWith(['vip', 'hou', 'aus']);
    click(btn(dialog()!, 'Clear these'));
    expect(onChange).toHaveBeenLastCalledWith(['vip']);
  });

  it('shows how many are selected, and clears them all', () => {
    const { el, onChange } = mount({ initial: ['vip', 'hou'] });
    open(el);
    expect(dialog()!.textContent).toContain('2 selected');
    click(btn(dialog()!, 'Clear'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('sorts A to Z, and by use when counts are known', () => {
    const { el } = mount({ usage: new Map([['vip', 12], ['aus', 3]]) });
    open(el);
    const sort = dialog()!.querySelector<HTMLSelectElement>('select[aria-label="Sort tags"]')!;
    expect([...sort.options].map((o) => o.value)).toEqual(['group', 'usage', 'az']);
    act(() => { sort.value = 'az'; Simulate.change(sort); });
    expect(optionNames()).toEqual(['Austin', 'Do not message', 'Hot lead', 'Houston', 'New', 'VIP']);
    act(() => { sort.value = 'usage'; Simulate.change(sort); });
    expect(optionNames().slice(0, 2)).toEqual(['VIP', 'Austin']);
    expect(option('VIP')!.textContent).toContain('12');
  });

  it('offers no "most used" sort without counts', () => {
    const { el } = mount();
    open(el);
    const sort = dialog()!.querySelector<HTMLSelectElement>('select[aria-label="Sort tags"]')!;
    expect([...sort.options].map((o) => o.value)).toEqual(['group', 'az']);
  });

  it('marks preview-hidden tags and funnel stages', () => {
    const { el } = mount();
    open(el);
    expect(option('Do not message')!.textContent).toContain('hidden in previews');
    expect(option('Hot lead')!.textContent).toContain('stage 2 of 2');
  });

  it('remembers recently picked tags under "Recent"', () => {
    const { el } = mount();
    open(el);
    click(option('Austin'));
    click(btn(dialog()!, 'Done'));
    open(el);
    const rail = dialog()!.querySelector('[aria-label="Tag groups"]')!;
    click(btn(rail, /^Recent/));
    expect(optionNames()).toEqual(['Austin']);
  });

  it('tells assistive tech what it is', () => {
    const { el } = mount();
    open(el);
    const s = search();
    const list = dialog()!.querySelector('[role="listbox"]')!;
    expect(s.getAttribute('role')).toBe('combobox');
    expect(s.getAttribute('aria-expanded')).toBe('true');
    expect(s.getAttribute('aria-controls')).toBe(list.id);
    expect(list.getAttribute('aria-multiselectable')).toBe('true');
  });
});

describe('create from the search', () => {
  it('offers to create a tag no one has yet, and creates it on Enter', () => {
    const onCreate = vi.fn();
    const { el } = mount({ onCreate });
    open(el);
    type('  Zed  lead ');
    expect(options().at(-1)!.textContent).toContain('Create “Zed lead”');
    key('Enter');
    expect(onCreate).toHaveBeenCalledWith('Zed lead', expect.stringMatching(/^#[0-9a-f]{6}$/i));
  });

  it('lets the colour be chosen first', () => {
    const onCreate = vi.fn();
    const { el } = mount({ onCreate });
    open(el);
    type('Zed');
    const colour = dialog()!.querySelector<HTMLInputElement>('input[type="color"][aria-label="New tag colour"]')!;
    act(() => { colour.value = '#112233'; Simulate.change(colour); });
    click(options().at(-1));
    expect(onCreate).toHaveBeenCalledWith('Zed', '#112233');
  });

  it('offers nothing to create for an existing name, or without onCreate', () => {
    const { el } = mount({ onCreate: vi.fn() });
    open(el);
    type('vip');
    expect(dialog()!.textContent).not.toContain('Create');
    act(() => { root!.unmount(); });
    container!.remove();
    const second = mount();
    open(second.el);
    type('Zed');
    expect(dialog()!.textContent).not.toContain('Create');
  });
});

describe('single choice', () => {
  it('shows the placeholder, then the chosen tag, and closes on a pick', () => {
    const { el, onChange } = mount({ mode: 'single', placeholder: 'Choose a tag…', label: 'Tags' });
    const trigger = el.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    expect(trigger.textContent).toContain('Choose a tag…');
    click(trigger);
    expect(dialog()!.querySelector('[role="listbox"]')!.getAttribute('aria-multiselectable')).toBe('false');
    click(option('Houston'));
    expect(onChange).toHaveBeenLastCalledWith(['hou']);
    expect(dialog()).toBeNull();
    expect(trigger.textContent).toContain('Houston');
  });

  it('marks the current choice and offers a clear row', () => {
    const { el, onChange } = mount({ mode: 'single', initial: ['vip'], clearLabel: 'Any tag' });
    click(el.querySelector('button[aria-haspopup="dialog"]'));
    expect(option('VIP')!.getAttribute('aria-selected')).toBe('true');
    click(options().find((o) => o.textContent?.trim() === 'Any tag'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('names a chosen tag that has since been deleted', () => {
    const { el } = mount({ mode: 'single', initial: ['gone'] });
    expect(el.querySelector('button[aria-haspopup="dialog"]')!.textContent).toContain('deleted tag');
  });
});

describe('bulk edit', () => {
  const counts = new Map([['vip', 3], ['hou', 1]]);
  const bulk = (onApply = vi.fn()) => ({ mode: 'bulk' as const, triggerLabel: 'Edit tags…', bulk: { counts, total: 3, onApply } });

  it('shows who already has each tag', () => {
    const { el } = mount(bulk());
    open(el, 'Edit tags…');
    expect(option('VIP')!.getAttribute('data-state')).toBe('all');
    expect(option('Houston')!.getAttribute('data-state')).toBe('some');
    expect(option('Austin')!.getAttribute('data-state')).toBe('none');
    expect(option('Houston')!.textContent).toContain('1 of 3');
  });

  it('stages clicks and changes nothing until Apply', () => {
    const onApply = vi.fn();
    const { el, onChange } = mount(bulk(onApply));
    open(el, 'Edit tags…');
    const apply = btn(dialog()!, /^Apply/)! as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    click(option('Austin'));
    click(option('VIP'));
    click(option('Houston'));
    click(option('Houston'));
    expect(option('Austin')!.getAttribute('data-state')).toBe('all');
    expect(option('VIP')!.getAttribute('data-state')).toBe('none');
    expect(option('Houston')!.getAttribute('data-state')).toBe('none');
    expect(option('Austin')!.textContent).toContain('will add to all 3');
    expect(dialog()!.textContent).toContain('3 changes');
    expect(onApply).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    click(btn(dialog()!, /^Apply/));
    expect(onApply).toHaveBeenCalledWith({ add: ['aus'], remove: ['vip', 'hou'] });
    expect(dialog()).toBeNull();
  });

  it('a third click on a partly-held tag leaves it unchanged', () => {
    const { el } = mount(bulk());
    open(el, 'Edit tags…');
    click(option('Houston'));
    click(option('Houston'));
    click(option('Houston'));
    expect(option('Houston')!.getAttribute('data-state')).toBe('some');
    expect(dialog()!.textContent).toContain('0 changes');
  });

  it('Cancel throws the staged changes away', () => {
    const onApply = vi.fn();
    const { el } = mount(bulk(onApply));
    open(el, 'Edit tags…');
    click(option('Austin'));
    click(btn(dialog()!, 'Cancel'));
    expect(dialog()).toBeNull();
    open(el, 'Edit tags…');
    expect(option('Austin')!.getAttribute('data-state')).toBe('none');
    expect(onApply).not.toHaveBeenCalled();
  });
});
