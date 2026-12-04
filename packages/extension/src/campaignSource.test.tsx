// @vitest-environment jsdom
// Campaign.source: how a campaign's recipients were chosen, from the filters
// that picked them through to what Past sends shows.

import React, { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import {
  contactsOrigin, addToOrigins, sourceFromOrigins, savedSearchPart, readCampaignSource, sourceText, resendRoute,
  type ContactsView,
} from './campaignSource';
import { createCampaign, mergeCampaignLists, defaultQueueState, type Campaign } from './campaigns';
import { MessagingPanel, CampaignHistoryCard, emptyComposerDraft, type ComposerDraft, type ComposeSeed } from './dashboard/Campaigns';
import { newGroup, newSavedSearch, emptyQuery, type Condition } from './search';
import { readPace } from './pace';
import { EMPTY_STORE, type Store } from './storage';
import { bootBackground, conv, storeOf, tag, campaigns } from './test/bgHarness';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(el: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
  return container;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

const cond = (field: string, op: string, over: Partial<Condition> = {}): Condition =>
  ({ type: 'condition', id: `c-${field}-${op}`, field, op, ...over });

const person = (id: string, name: string, tags: string[] = []) =>
  conv(id, { participantName: name, tags, chatUrl: `https://www.facebook.com/messages/t/${id}/` });

const leads = { ...newSavedSearch('Warm leads', newGroup('and', [cond('tags', 'hasAny', { values: ['vip'] })]), 0), id: 'sq1' };
const store: Store = {
  ...EMPTY_STORE,
  tags: { vip: { ...tag('vip'), name: 'VIP' }, hou: { ...tag('hou'), name: 'Houston' } } as Store['tags'],
  conversations: { a: person('a', 'Ann', ['vip']), b: person('b', 'Bob', ['vip', 'hou']), c: person('c', 'Cat') },
  savedSearches: { sq1: leads },
};

const view = (over: Partial<ContactsView> = {}): ContactsView => ({
  search: '', filterTags: [], filterTagMode: 'all', archiveScope: 'active', dateFilter: 'all', query: emptyQuery(),
  sortBy: 'recent', sortDir: 'desc', ...over,
});

describe('writing down a selection', () => {
  it('names every filter that was narrowing Contacts', () => {
    const o = contactsOrigin(view({
      search: ' an ', filterTags: ['vip', 'hou'], filterTagMode: 'any', dateFilter: 'week',
      query: newGroup('and', [cond('savedSearch', 'inAny', { values: ['sq1'] })]),
      preset: { name: 'Follow up', edited: true },
    }), store, ['a'], 1);
    expect(o.title).toBe('Contacts, saved search “Follow up” (edited, not saved)');
    expect(o.criteria[0]).toBe('Search box: “an” (name or last message)');
    expect(o.criteria[1]).toBe('Tags (has any of): VIP, Houston');
    expect(o.criteria[2]).toContain('Advanced search: ');
    expect(o.criteria[2]).toContain('Warm leads');
    // What the referenced search said, not only its name.
    expect(o.criteria[3]).toMatch(/^Saved search “Warm leads” was: .*VIP/);
    expect(o.criteria.slice(4)).toEqual(['Time range: Last 7 days', 'Showing: Active contacts only']);
  });

  it('records the sort order only when not everyone matching was picked', () => {
    expect(contactsOrigin(view(), store, ['a', 'b', 'c'], 3).criteria)
      .toEqual(['No search or tag filters', 'Showing: Active contacts only']);
    expect(contactsOrigin(view({ sortBy: 'name', sortDir: 'asc' }), store, ['a'], 3).criteria.at(-1))
      .toBe('Not everyone matching was selected. List sorted by Name, ascending');
  });

  it('credits each recipient to one route and counts only those sent to', () => {
    let origins = addToOrigins([], { title: 'A', criteria: [], matched: 3 }, ['a', 'b', 'c']);
    origins = addToOrigins(origins, { title: 'B', criteria: [] }, ['c']);
    expect(sourceFromOrigins(origins, ['a', 'c', 'z'])).toEqual({
      parts: [
        { title: 'A', criteria: [], count: 1, matched: 3 },
        { title: 'B', criteria: [], count: 1 },
        { title: 'Ticked by hand', criteria: [], count: 1 },
      ],
    });
  });

  it('keeps the words after the saved search is gone, and carries them into a resend', () => {
    const part = savedSearchPart(leads, store);
    const route = resendRoute({ name: 'Offer', sentOn: 'Monday', source: { parts: [part] } });
    expect(route.title).toBe('Failed sends from “Offer”');
    expect(route.criteria[1]).toBe('Originally: Saved search “Warm leads”');
    expect(route.criteria[2]).toMatch(/^↳ Search: .*VIP/);
    expect(sourceText({ parts: [{ ...part, count: 2, matched: 5 }] })).toContain('(2 contacts of 5 matching)');
  });

  it('drops a malformed record, and a merge does not lose a good one', () => {
    expect(readCampaignSource({ parts: [null, { criteria: ['x'] }] })).toBeUndefined();
    expect(readCampaignSource({ parts: [{ title: 'T', criteria: ['x', 3], count: -1 }] }))
      .toEqual({ parts: [{ title: 'T', criteria: ['x'] }] });
    const c = createCampaign({ template: 'Hi', recipients: [], source: { parts: [{ title: 'T', criteria: [] }] } });
    const { source: _gone, ...older } = c;
    expect(mergeCampaignLists([c], [{ ...older, updatedAt: Date.now() + 1000 }])[0].source).toEqual(c.source);
  });
});

const sent: any[] = [];
function stubRuntime() {
  sent.length = 0;
  vi.stubGlobal('chrome', { runtime: { sendMessage: (m: any, cb?: (r: unknown) => void) => { sent.push(m); cb?.({ success: true }); } } });
}

function Composer({ seed: initial }: { seed: ComposeSeed | null }) {
  const [draft, setDraft] = useState<ComposerDraft | null>({ ...emptyComposerDraft(readPace(store)), template: 'Hi' });
  const [seed, setSeed] = useState(initial);
  return (
    <MessagingPanel
      conversations={Object.values(store.conversations)} tags={Object.values(store.tags)} store={store} campaigns={[]}
      queue={defaultQueueState()} machines={null} seed={seed} onConsumeSeed={() => setSeed(null)}
      draft={draft} onDraftChange={setDraft} onChanged={() => {}} onViewHistory={() => {}} showQueue={false}
    />
  );
}

/** A row of the open tag picker (portalled to <body>). */
const tagOption = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  .find((o) => o.querySelector('[data-tag-name]')?.textContent === name)!;
const button = (el: HTMLElement, text: RegExp) => [...el.querySelectorAll('button')].find((b) => text.test(b.textContent || ''))!;
const row = (el: HTMLElement, name: string) => [...el.querySelectorAll('label')].find((l) => l.textContent?.includes(name))!.querySelector('input')!;
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); };

describe('composer', () => {
  it('sends the Contacts selection it was opened with, unticked people aside', async () => {
    stubRuntime();
    const origin = { title: 'Selected in Contacts', criteria: ['Tag: VIP'], matched: 2 };
    const el = render(<Composer seed={{ threadIds: ['a', 'b'], origin }} />);
    await click(row(el, 'Bob'));
    await click(row(el, 'Cat'));
    await click(button(el, /^Start campaign/));
    expect(sent[0].payload.source).toEqual({
      parts: [
        { ...origin, count: 1 },
        { title: 'Ticked by hand in the composer', criteria: [], count: 1 },
      ],
    });
  });

  it('records the tag the picker was filtered to for “Toggle all shown”', async () => {
    stubRuntime();
    const el = render(<Composer seed={null} />);
    await click(el.querySelector<HTMLElement>('button[aria-label^="Filter recipients by tag"]')!);
    await click(tagOption('Houston'));
    await click(button(el, /Toggle all shown/));
    await click(button(el, /^Start campaign/));
    // Picking in the tag picker also saves it as a recent tag (a preference write), so find the campaign itself.
    const started = sent.find((m) => m.payload?.source);
    expect(started.payload.source.parts).toEqual([{
      title: 'Composer, “Toggle all shown”', criteria: ['Tag: Houston', 'Showing: Active contacts only'], count: 1, matched: 1,
      view: { archiveScope: 'active', filterTags: ['hou'], words: ['Tag: Houston'] },
    }]);
  });
});

describe('Past sends', () => {
  const card = (campaign: Campaign) => {
    const el = render(
      <CampaignHistoryCard campaign={campaign} onChanged={() => {}} store={store} onViewProfile={() => {}} onEditProfileUrl={async () => null} />,
    );
    act(() => { (el.firstElementChild!.firstElementChild as HTMLElement).click(); });
    return el.querySelector('[aria-label="Selection criteria"]')!.textContent;
  };
  const base = () => createCampaign({ template: 'Hi', recipients: [{ threadId: 'a', participantName: 'Ann' }] });

  it('shows the recorded criteria', () => {
    const text = card({ ...base(), source: { parts: [{ title: 'Selected in Contacts', criteria: ['Tag: VIP'], count: 1, matched: 4 }] } });
    expect(text).toContain('Selected in Contacts · 1 contact of 4 matching');
    expect(text).toContain('Tag: VIP');
  });

  it('says so when there is none, and reads an older scheduled rule as it is now', () => {
    expect(card(base())).toContain('Not recorded for this campaign.');
    act(() => { root!.unmount(); });
    container!.remove();
    const text = card({ ...base(), audience: { kind: 'savedSearch', savedSearchId: 'sq1' } });
    expect(text).toContain('Saved search “Warm leads”');
    expect(text).toContain('as it reads now');
  });
});

describe('background', () => {
  const seed = () => ({ personal: storeOf([...Object.values(store.conversations)], { tags: store.tags, savedSearches: store.savedSearches }) });

  it('keeps the source of an immediate send', async () => {
    const h = await bootBackground(seed());
    const source = { parts: [{ title: 'Selected in Contacts', criteria: ['Tag: VIP'], count: 1 }] };
    await h.send<any>({ type: 'START_CAMPAIGN', payload: { template: 'Hi', recipients: [{ threadId: 'a', participantName: 'Ann' }], source } });
    expect(campaigns(h)[0].source).toEqual(source);
  });

  it('records a scheduled saved search as it read when it started', async () => {
    const h = await bootBackground(seed());
    await h.send<any>({
      type: 'START_CAMPAIGN',
      payload: { template: 'Hi', recipients: [], startAt: Date.now() + 60_000, audience: { kind: 'savedSearch', savedSearchId: 'sq1' } },
    });
    expect(campaigns(h)[0].source).toBeUndefined();
    await h.send<any>({ type: 'RESCHEDULE_CAMPAIGN', payload: { campaignId: campaigns(h)[0].id, startAt: null } });
    await h.settle();
    const [part] = campaigns(h)[0].source!.parts;
    expect(part).toMatchObject({ title: 'Saved search “Warm leads”', count: 2, matched: 2 });
    expect(part.criteria[0]).toMatch(/VIP/);
  });
});
