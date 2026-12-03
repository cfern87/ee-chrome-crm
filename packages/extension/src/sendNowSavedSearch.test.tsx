// @vitest-environment jsdom
// Composer, Start sending “Now”, to a saved search: matched at the press of
// Start, from the contacts as they are then.

import React, { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MessagingPanel, emptyComposerDraft, type ComposerDraft, type ComposeSeed } from './dashboard/Campaigns';
import { defaultQueueState } from './campaigns';
import { newGroup, newSavedSearch, type Condition } from './search';
import { readPace } from './pace';
import { EMPTY_STORE, type Store } from './storage';
import { conv, tag } from './test/bgHarness';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

const person = (id: string, name: string, tags: string[] = []) =>
  conv(id, { participantName: name, tags, chatUrl: `https://www.facebook.com/messages/t/${id}/` });

const vip: Condition = { type: 'condition', id: 'c1', field: 'tags', op: 'hasAny', values: ['vip'] };
const leads = { ...newSavedSearch('Warm leads', newGroup('and', [vip]), 0), id: 'sq1' };
const storeWith = (...people: ReturnType<typeof person>[]): Store => ({
  ...EMPTY_STORE,
  tags: { vip: { ...tag('vip'), name: 'VIP' } } as Store['tags'],
  conversations: Object.fromEntries(people.map((p) => [p.id, p])),
  savedSearches: { sq1: leads },
});

const sent: any[] = [];
let setStore: (s: Store) => void;

function Composer({ initial, start, seed: initialSeed }: { initial: Store; start: Partial<ComposerDraft>; seed?: ComposeSeed }) {
  const [store, set] = useState(initial);
  setStore = set;
  const [draft, setDraft] = useState<ComposerDraft | null>({ ...emptyComposerDraft(readPace(initial)), template: 'Hi', ...start });
  const [seed, setSeed] = useState<ComposeSeed | null>(initialSeed ?? null);
  return (
    <MessagingPanel
      conversations={Object.values(store.conversations)} tags={Object.values(store.tags)} store={store} campaigns={[]}
      queue={defaultQueueState()} machines={null} seed={seed} onConsumeSeed={() => setSeed(null)}
      draft={draft} onDraftChange={setDraft} onChanged={() => {}} onViewHistory={() => {}} showQueue={false}
    />
  );
}

function render(el: React.ReactElement) {
  sent.length = 0;
  vi.stubGlobal('chrome', { runtime: { sendMessage: (m: any, cb?: (r: unknown) => void) => { sent.push(m); cb?.({ success: true }); } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
  return container;
}

const button = (el: HTMLElement, text: RegExp) => [...el.querySelectorAll('button')].find((b) => text.test(b.textContent || ''))!;
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); };

describe('send now to a saved search', () => {
  it('offers Saved search and Pick contacts, not By tag', () => {
    const el = render(<Composer initial={storeWith()} start={{}} />);
    const options = [...el.querySelectorAll('[aria-label="Who it goes to"] button')].map((b) => b.textContent);
    expect(options).toEqual(['Saved search', 'Pick contacts']);
  });

  it('sends to whoever matches when Start is pressed, ignoring ticked contacts', async () => {
    const el = render(<Composer
      initial={storeWith(person('a', 'Ann', ['vip']), person('c', 'Cat'))}
      start={{ audienceKind: 'savedSearch', audienceSearchId: 'sq1', selected: ['c'] }}
    />);
    expect(button(el, /^Start campaign/).textContent).toContain('1 recipient');
    // Bob starts matching after the search was picked.
    act(() => { setStore(storeWith(person('a', 'Ann', ['vip']), person('b', 'Bob', ['vip']), person('c', 'Cat'))); });
    await click(button(el, /^Start campaign/));
    const { payload } = sent[0];
    expect(payload.recipients.map((r: any) => r.threadId).sort()).toEqual(['a', 'b']);
    expect(payload.startAt).toBeUndefined();
    expect(payload.audience).toBeUndefined();
    expect(payload.source.parts).toMatchObject([{ title: 'Saved search “Warm leads”', count: 2, matched: 2 }]);
  });

  it('refuses when no search is picked, or nobody matches', async () => {
    const el = render(<Composer initial={storeWith(person('c', 'Cat'))} start={{ audienceKind: 'savedSearch', selected: ['c'] }} />);
    await click(button(el, /^Start campaign/));
    expect(el.textContent).toContain('Pick a saved search.');
    act(() => { root!.unmount(); });
    el.remove();
    const el2 = render(<Composer initial={storeWith(person('c', 'Cat'))} start={{ audienceKind: 'savedSearch', audienceSearchId: 'sq1' }} />);
    await click(button(el2, /^Start campaign/));
    expect(el2.textContent).toContain('Nobody with a saved chat URL matches');
    expect(sent).toEqual([]);
  });

  it('shows a selection handed over from Contacts rather than the saved search', async () => {
    const el = render(<Composer
      initial={storeWith(person('c', 'Cat'))}
      start={{ audienceKind: 'savedSearch', audienceSearchId: 'sq1' }}
      seed={{ threadIds: ['c'] }}
    />);
    await click(button(el, /^Start campaign/));
    expect(sent[0].payload.recipients.map((r: any) => r.threadId)).toEqual(['c']);
  });
});
