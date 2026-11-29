// @vitest-environment jsdom
// "Show in Contacts": a past campaign's criteria applied to the Contacts list.

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import {
  contactsOrigin, savedSearchPart, composerView, actionSource, viewChanged, readCampaignSource, audiencePart,
  type ContactsView,
} from './campaignSource';
import { createCampaign, type CampaignSourceView } from './campaigns';
import { filterByQuery, normalizeQuery, newGroup, newSavedSearch, emptyQuery, type Condition } from './search';
import { type Store } from './storage';
import { bootBackground, conv, storeOf, tag } from './test/bgHarness';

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

const cond = (field: string, op: string, over: Partial<Condition> = {}): Condition =>
  ({ type: 'condition', id: `c-${field}-${op}`, field, op, ...over });

const person = (id: string, name: string, tags: string[] = []) =>
  conv(id, { participantName: name, tags, chatUrl: `https://www.facebook.com/messages/t/${id}/` });

const vip = newGroup('and', [cond('tags', 'hasAny', { values: ['vip'] })]);
const leads = { ...newSavedSearch('Warm leads', vip, 0), id: 'sq1' };
const fixture = (): Store => ({
  ...storeOf([person('a', 'Ann Zed', ['vip']), person('b', 'Bob Zed', ['vip', 'hou']), person('c', 'Cat Moss', ['hou'])]),
  tags: { vip: { ...tag('vip'), name: 'VIP' }, hou: { ...tag('hou'), name: 'Houston' } } as Store['tags'],
  savedSearches: { sq1: leads },
});

/** Who a view finds, the way the Contacts list narrows by it. */
function found(view: CampaignSourceView, store: Store): string[] {
  const text = (view.search || '').toLowerCase();
  const list = Object.values(store.conversations)
    .filter((c) => (view.archiveScope === 'all' ? true : view.archiveScope === 'archived' ? c.archived : !c.archived))
    .filter((c) => !text || c.participantName.toLowerCase().includes(text))
    .filter((c) => !view.filterTags?.length || (view.filterTagMode === 'any'
      ? view.filterTags.some((t) => c.tags.includes(t))
      : view.filterTags.every((t) => c.tags.includes(t))));
  return filterByQuery(list, normalizeQuery(view.query), { ...store, now: Date.now() }).map((c) => c.id).sort();
}

describe('the filters kept with a campaign', () => {
  const store = fixture();

  it('finds the same people for each kind of route', () => {
    const contacts: ContactsView = {
      search: 'zed', filterTags: ['hou'], filterTagMode: 'all', archiveScope: 'active', dateFilter: 'all',
      query: emptyQuery(), sortBy: 'name', sortDir: 'asc',
    };
    expect(found(contactsOrigin(contacts, store, ['b'], 1).view!, store)).toEqual(['b']);
    expect(found(savedSearchPart(leads, store).view!, store)).toEqual(['a', 'b']);
    expect(found(composerView('zed', 'vip', store), store)).toEqual(['a', 'b']);
    expect(found(audiencePart({ kind: 'tags', tagIds: ['hou', 'gone'], match: 'all' }, store).view!, store)).toEqual(['b', 'c']);
  });

  it('adds an action’s “only if” to the search it ran on', () => {
    const when = newGroup('and', [cond('tags', 'hasAny', { values: ['hou'] })]);
    const source = actionSource('Nudge', savedSearchPart(leads, store), { when, recipients: [1] }, store);
    expect(found(source.parts[0].view!, store)).toEqual(['b']);
    // One contact pressed by hand has no search to reopen, condition or not.
    expect(actionSource('Nudge', { title: 'One', criteria: [] }, { when, recipients: [1] }, store).parts[0].view).toBeUndefined();
  });

  it('notices a rename or a deletion, and survives storage', () => {
    const view = savedSearchPart(leads, store).view!;
    const kept = readCampaignSource(JSON.parse(JSON.stringify({ parts: [{ title: 'T', criteria: [], view }] })))!.parts[0].view!;
    expect(viewChanged(kept, store)).toBe(false);
    expect(viewChanged(kept, { ...store, tags: { ...store.tags, vip: { ...store.tags.vip, name: 'Gold' } } })).toBe(true);
    const tagged = composerView('', 'vip', store);
    expect(viewChanged(tagged, { ...store, tags: {} })).toBe(true);
    expect(readCampaignSource({ parts: [{ title: 'T', criteria: [], view: { archiveScope: 'nope' } }] })!.parts[0].view).toBeUndefined();
  });
});

describe('Show in Contacts', () => {
  const all = () => [...container!.querySelectorAll('button')];
  const find = (text: RegExp) => all().find((b) => text.test((b.textContent || '').trim()));
  const listed = () => ['Ann Zed', 'Bob Zed', 'Cat Moss']
    .filter((n) => [...container!.querySelectorAll('[role="option"]')].some((o) => o.textContent?.includes(n)));
  const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); };

  it('applies the criteria from Past sends to the Contacts list', async () => {
    const campaign = {
      ...createCampaign({
        name: 'Offer', template: 'Hi', workspace: 'personal', recipients: [{ threadId: 'a', participantName: 'Ann Zed' }],
        source: { parts: [savedSearchPart(leads, fixture())] },
      }),
      status: 'completed' as const,
    };
    const h = await bootBackground({ personal: fixture(), campaigns: [campaign] });
    (globalThis as any).chrome.runtime.sendMessage = (m: unknown, cb?: (r: unknown) => void) => { void h.send(m as any).then((r) => cb?.(r)); };
    const { default: DashboardApp } = await import('./dashboard/DashboardApp');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root!.render(<DashboardApp />); await h.settle(150); });
    expect(listed()).toEqual(['Ann Zed', 'Bob Zed', 'Cat Moss']);

    await click(find(/Campaigns/)!);
    await click(find(/Past sends/)!);
    await click([...container.querySelectorAll('span')].find((s) => s.textContent === '▸')!);
    await click(find(/^Show in Contacts/)!);

    expect(listed()).toEqual(['Ann Zed', 'Bob Zed']);
    expect(container.textContent).toContain('Showing the criteria from “Offer”: 2 contacts match now');
    expect(container.textContent).not.toContain('since been renamed');

    await click(find(/^Dismiss$/)!);
    expect(container.textContent).not.toContain('Showing the criteria from');
    expect(listed()).toEqual(['Ann Zed', 'Bob Zed']);
  }, 20_000);
});
