// @vitest-environment jsdom
// “Further narrow these results”: an action's own conditions on top of a saved
// search, in the Actions editor, and what a half-built filter does at run time.

import React from 'react';
import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { AutomationsPanel } from './AutomationsPanel';
import { EMPTY_STORE, type Conversation, type Store } from '../storage';
import { newCondition, newGroup, newSavedSearch, type SavedSearch } from '../search';
import {
  newAction, writeAutomations, readActions, matchSavedSearch, whyNotRunnable, describeRun, type Automation,
} from '../automations';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { sendMessage: (_m: unknown, cb?: (r: unknown) => void) => cb?.(undefined), lastError: undefined, onMessage: { addListener() {}, removeListener() {} } },
    storage: {
      local: { get: (_k: unknown, cb: (r: unknown) => void) => cb({}), set: (_v: unknown, cb?: () => void) => cb?.() },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
});

const contact = (id: string, tags: string[]): Conversation => ({
  id, participantName: id, participantId: id, lastMessage: '', lastMessageTime: 0, tags, archived: false, createdAt: 1, updatedAt: 1,
});
const tag = (id: string, name: string) => ({ id, name, color: '#f00', createdAt: 1, updatedAt: 1 });
const everyone: SavedSearch = {
  ...newSavedSearch('Active people', newGroup('and', [{ ...newCondition('name'), op: 'contains', value: 'p' }]), 0), id: 'active',
};
const greeting: Automation = {
  ...newAction(0, 1), id: 'g1', name: 'Greetings', button: undefined, savedSearchId: 'active', everyMinutes: 1440,
  steps: [{ kind: 'addTag', tagId: 'hot' }],
};
const ukOnly = newGroup('and', [{ ...newCondition('tags', 'tags'), values: ['uk'] }]);

const storeOf = (a: Automation): Store => ({
  ...EMPTY_STORE,
  settings: writeAutomations({}, [a], 1),
  tags: { hot: tag('hot', 'Hot'), uk: tag('uk', 'UK') },
  conversations: { p1: contact('p1', ['uk']), p2: contact('p2', []), p3: contact('p3', []) },
  savedSearches: { active: everyone },
});

let saved: Store[] = [];
let opened: SavedSearch[] = [];
async function render(store: Store) {
  saved = [];
  opened = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <AutomationsPanel
        store={store}
        updateStore={async (next) => { saved.push(next); return { ok: true, pending: 0, itemLimitReached: false }; }}
        onOpenTags={() => {}}
        onOpenSearch={(s) => { opened.push(s); }}
      />,
    );
  });
}

const buttons = (label: string) => [...container!.querySelectorAll('button')].filter((b) => b.textContent?.trim() === label);
const press = async (el: HTMLElement) => { await act(async () => { el.click(); }); };
const text = () => container!.textContent!;
const toggle = () => [...container!.querySelectorAll('label')]
  .find((l) => l.textContent === 'Further narrow these results')!.querySelector('input')!;

describe('Further narrow these results', () => {
  it('adds a filter under the saved search, counts who passes, and saves it on the action', async () => {
    const store = storeOf(greeting);
    await render(store);
    await press(buttons('Edit')[0]);
    expect(text()).toContain('Matches 3 contacts right now');
    expect(container!.querySelector('[aria-label="Further narrow these results"]')).toBeNull();

    await press(toggle());
    expect(text()).toContain('Finish every condition in the filter');
    expect(buttons('Save changes')[0].disabled).toBe(true);

    await press(buttons('+ Choose')[0]);
    // The tag picker opens over the page (portalled), so its rows are in <body>.
    await press([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.querySelector('[data-tag-name]')?.textContent === 'UK')!);
    expect(text()).toContain('Matches 1 of 3 contacts right now, after the filter');

    // The builder sits inside the action's form: its own buttons must not save it.
    await press([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === 'Done')!);
    await press(buttons('OR')[0]);
    await press(buttons('AND')[0]);
    expect(saved).toHaveLength(0);
    expect(buttons('Save changes')).toHaveLength(1);

    // "show them" opens a search of its own, so the saved one can't be overwritten from there.
    await press(buttons('show them')[0]);
    expect(opened[0].id).not.toBe('active');
    expect(matchSavedSearch(opened[0], store).map((c) => c.id)).toEqual(['p1']);

    // Saved straight after the edit, with nothing left behind in a debounce.
    await press(buttons('Save changes')[0]);
    expect(readActions(saved[0])[0].when).toMatchObject({ children: [{ field: 'tags', values: ['uk'] }] });
    expect(saved[0].savedSearches).toEqual({ active: everyone });
  });

  it('switches off to remove the filter, and back on to the same one', async () => {
    await render(storeOf({ ...greeting, when: ukOnly }));
    await press(buttons('Edit')[0]);
    expect(toggle().checked).toBe(true);
    await press(toggle());
    expect(text()).toContain('Matches 3 contacts right now');
    await press(toggle());
    expect(text()).toContain('Matches 1 of 3');
  });

  it('shows the filter on the action’s card', async () => {
    await render(storeOf({ ...greeting, when: ukOnly }));
    expect(text()).toContain('(narrowed)');
    await press(container!.querySelector('button[title="Show details"]') as HTMLButtonElement);
    expect(text()).toMatch(/Only if:.*UK/);
    expect(text()).toContain('matches 1 of 3 contacts');
  });
});

describe('a filter that can’t be applied', () => {
  // The search would skip the condition and let everyone through, so the run is refused.
  const store = storeOf(greeting);

  it.each([
    ['nothing chosen yet', newGroup('and', [newCondition('tags', 'tags')])],
    ['a custom field since deleted', newGroup('and', [{ ...newCondition('custom:gone'), value: 'UK' }])],
    ['one unfinished condition beside a good one', newGroup('and', [...ukOnly.children, newCondition('name')])],
  ])('stops the action: %s', (_why, when) => {
    expect(whyNotRunnable({ ...greeting, when }, store)).toMatch(/filter/);
  });

  it('lets a complete one run', () => {
    expect(whyNotRunnable({ ...greeting, when: ukOnly }, store)).toBeNull();
  });

  it('says in the run result how many got past it', () => {
    const run = { automationId: 'g1', running: false, trigger: 'schedule' as const, startedAt: 1, rowsSeen: 0, matched: 3, passed: 1 };
    expect(describeRun(run)).toContain('3 matched the search · 1 passed the filter');
    expect(describeRun({ ...run, passed: 3 })).not.toContain('passed the filter');
  });
});
