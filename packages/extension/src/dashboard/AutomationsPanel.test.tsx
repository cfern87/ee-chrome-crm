// The Actions list: each action is one collapsed summary row; the details and
// the less-used controls (reorder, delete, run the schedule) appear on ▸.
// “Run on…” is one button in the header, which asks for the action and the list.

import React from 'react';
import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { AutomationsPanel } from './AutomationsPanel';
import { EMPTY_STORE, type Conversation, type Store } from '../storage';
import { newCondition, newGroup, newSavedSearch } from '../search';
import { newAction, writeAutomations, type Automation } from '../automations';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // Just enough of the extension APIs for the panel to mount: every background
  // message answers with nothing, and local storage is empty.
  const chromeStub = {
    runtime: { sendMessage: (m: (typeof sent)[number], cb?: (r: unknown) => void) => { sent.push(m); cb?.(m.type === 'RUN_AUTOMATION' ? { success: true } : undefined); }, lastError: undefined, onMessage: { addListener() {}, removeListener() {} } },
    storage: {
      local: { get: (_k: unknown, cb: (r: unknown) => void) => cb({}), set: (_v: unknown, cb?: () => void) => cb?.() },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
  (globalThis as unknown as { chrome: unknown }).chrome = chromeStub;
});

/** Everything the panel sent to the background. */
let sent: Array<{ type: string; payload?: { automationId: string; ids?: string[] } }> = [];

let container: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  sent = [];
});

function storeWith(actions: Automation[]): Store {
  return {
    ...EMPTY_STORE,
    tags: { hot: { id: 'hot', name: 'Hot', color: '#f00', createdAt: 1, updatedAt: 1 } },
    settings: writeAutomations({}, actions, 1),
  };
}

async function render(store: Store) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<AutomationsPanel store={store} updateStore={async () => ({ ok: true, pending: 0, itemLimitReached: false })} onOpenTags={() => {}} onOpenSearch={() => {}} />);
  });
}

const buttons = (label: string) => [...container!.querySelectorAll('button')].filter((b) => b.textContent?.trim() === label);

describe('Actions list', () => {
  const a: Automation = {
    ...newAction(0, 1), id: 'a1', name: 'Qualified', button: { label: 'Qualify' },
    steps: [{ kind: 'addTag', tagId: 'hot' }], tagTriggers: [{ tagId: 'hot', on: 'added' }],
  };

  it('shows each action as a summary row with Edit, one Run on… in the header, details hidden', async () => {
    await render(storeWith([a, { ...a, id: 'a2', name: 'Second' }]));
    expect(buttons('Run on…')).toHaveLength(1);
    expect(buttons('Edit')).toHaveLength(2);
    expect(buttons('Delete')).toHaveLength(0);
    expect(container!.textContent).not.toContain('Starts:');
    expect(container!.textContent).toContain('+Hot');
    expect(container!.textContent).toContain('“Hot” added');
  });

  it('expands one action to show its details, reorder and delete', async () => {
    await render(storeWith([a, { ...a, id: 'a2', name: 'Second' }]));
    const toggle = container!.querySelector('button[title="Show details"]') as HTMLButtonElement;
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(container!.textContent).toContain('Starts:');
    expect(buttons('Delete')).toHaveLength(1);
    expect(buttons('↑')).toHaveLength(1);
  });
});

describe('Run on…', () => {
  const tagger = (id: string, name: string, extra: Partial<Automation> = {}): Automation => ({
    ...newAction(0, 1), id, name, button: { label: name }, steps: [{ kind: 'addTag', tagId: 'hot' }], ...extra,
  });
  const contact = (id: string, participantName: string): Conversation => ({
    id, participantName, participantId: id, lastMessage: '', lastMessageTime: 0, tags: [], archived: false, createdAt: 1, updatedAt: 1,
  });
  const named = (name: string) => newGroup('and', [{ ...newCondition('name'), value: name }]);

  function store(actions: Automation[]): Store {
    return {
      ...storeWith(actions),
      conversations: { c1: contact('c1', 'Ann'), c2: contact('c2', 'Bob'), c3: contact('c3', 'Anna') },
      savedSearches: {
        anns: { ...newSavedSearch('Anns', named('Ann'), 0), id: 'anns' },
        bobs: { ...newSavedSearch('Bobs', named('Bob'), 1), id: 'bobs' },
      },
    };
  }

  const click = async (label: string) => { await act(async () => { buttons(label)[0].click(); }); };
  const selects = () => [...container!.querySelectorAll<HTMLSelectElement>('[aria-label="Run an action now"] select')];
  async function choose(el: HTMLSelectElement | HTMLInputElement, value: string) {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
  }
  const runs = () => sent.filter((m) => m.type === 'RUN_AUTOMATION').map((m) => m.payload);

  it('asks for the action, follows its saved search, and runs on the chosen list', async () => {
    await render(store([tagger('a1', 'First'), tagger('a2', 'Second', { savedSearchId: 'bobs' })]));
    await click('Run on…');
    const [action, list] = selects();
    expect(action.value).toBe('');
    expect(list.value).toBe('');
    expect(buttons('Run')[0].disabled).toBe(true);

    await choose(action, 'a2');
    expect(list.value).toBe('bobs');
    await choose(list, 'anns');
    await choose(action, 'a1');
    expect(list.value).toBe('anns'); // a list picked by hand stays picked
    await click('Run on 2 contacts');

    expect(runs()).toEqual([{ automationId: 'a1', ids: ['c1', 'c3'], selection: expect.objectContaining({ title: expect.stringContaining('Saved search') }) }]);
    expect(selects()).toHaveLength(0);
  });

  it('runs on a custom search, and not while it is unfinished', async () => {
    await render(store([tagger('a1', 'Only')]));
    await click('Run on…');
    const [action, list] = selects();
    expect(action.value).toBe('a1');
    await choose(list, '__custom__');
    expect(buttons('Run')[0].disabled).toBe(true);
    expect(container!.textContent).toContain('Finish every condition');

    await choose(container!.querySelector<HTMLInputElement>('input[placeholder="value"]')!, 'Bob');
    await click('Run on 1 contact');
    expect(runs()).toEqual([{
      automationId: 'a1', ids: ['c2'],
      selection: {
        title: 'One-off custom search', criteria: ['Search: Name contains "Bob"', 'Showing: Active contacts only'],
        view: expect.objectContaining({ archiveScope: 'active' }),
      },
    }]);
  });

  it('goes straight to a custom search when none are saved', async () => {
    await render({ ...store([tagger('a1', 'Only')]), savedSearches: {} });
    await click('Run on…');
    expect(selects()[1].value).toBe('__custom__');
  });

  it('asks a second time before deleting, again if the list changes', async () => {
    await render(store([tagger('a1', 'Purge', { steps: [{ kind: 'deleteContact' }], savedSearchId: 'anns' })]));
    await click('Run on…');
    await click('Run on 2 contacts');
    expect(buttons('Yes, run on 2 contacts')).toHaveLength(1);
    await choose(selects()[1], 'bobs');
    await click('Run on 1 contact');
    expect(runs()).toEqual([]);
    await click('Yes, run on 1 contact');
    expect(runs()).toEqual([{ automationId: 'a1', ids: ['c2'], selection: expect.objectContaining({ title: 'Saved search “Bobs”' }) }]);
  });
});
