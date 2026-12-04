// @vitest-environment jsdom
// Custom and further narrowed search audiences: what they match, what the
// composer sends, and the sender working them out at the start time.

import React, { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MessagingPanel, emptyComposerDraft, toLocalDateTime, type ComposerDraft } from './dashboard/Campaigns';
import { defaultQueueState, type CampaignAudience } from './campaigns';
import { resolveAudience, describeAudience } from './campaignAudience';
import { audiencePart } from './campaignSource';
import { newGroup, newSavedSearch, emptyQuery, type Condition } from './search';
import { readPace } from './pace';
import { EMPTY_STORE, type Store } from './storage';
import { bootBackground, conv, storeOf, tag, campaigns } from './test/bgHarness';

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

const person = (id: string, tags: string[] = [], archived = false) =>
  conv(id, { participantName: id, tags, archived, chatUrl: `https://www.facebook.com/messages/t/${id}/` });
const has = (t: string) => newGroup('and', [{ type: 'condition', id: `c-${t}`, field: 'tags', op: 'hasAny', values: [t] } as Condition]);

const leads = { ...newSavedSearch('Leads', has('lead'), 0), id: 'sq1' };
const tags = { lead: tag('lead'), vip: tag('vip') } as Store['tags'];
const people = [person('a', ['lead', 'vip']), person('b', ['lead']), person('c', ['vip']), person('d', ['vip'], true)];
const store: Store = {
  ...EMPTY_STORE, tags, savedSearches: { sq1: leads },
  conversations: Object.fromEntries(people.map((p) => [p.id, p])),
};
const ids = (a: CampaignAudience, s = store) => resolveAudience(a, s).recipients.map((r) => r.threadId).sort();
const custom: CampaignAudience = { kind: 'filtered', filter: has('vip') };
const narrowed: CampaignAudience = { kind: 'filtered', savedSearchId: 'sq1', filter: has('vip') };

describe('filtered audiences', () => {
  it('a custom search matches active contacts; a narrowed one needs both', () => {
    expect(ids(custom)).toEqual(['a', 'c']);
    expect(ids(narrowed)).toEqual(['a']);
  });

  it('picks nobody, and says why, when it cannot be applied', () => {
    expect(resolveAudience({ kind: 'filtered', filter: emptyQuery() }, store)).toMatchObject({ recipients: [], blocked: expect.any(String) });
    expect(resolveAudience({ kind: 'filtered', filter: newGroup('and', [{ type: 'condition', id: 'c', field: 'tags', op: 'hasAny', values: [] } as Condition]) }, store).blocked).toBeTruthy();
    expect(resolveAudience(narrowed, { ...store, savedSearches: {} })).toMatchObject({ recipients: [], missing: expect.any(String) });
  });

  it('holds a kind this build does not know instead of guessing', () => {
    expect(resolveAudience({ kind: 'someday' } as any, store)).toMatchObject({ recipients: [], blocked: expect.stringContaining('newer version') });
  });

  it('is described and recorded in words', () => {
    expect(describeAudience(custom, store)).toMatch(/^Custom search: .*vip/i);
    expect(describeAudience(narrowed, store)).toMatch(/^Saved search “Leads”, only if /);
    expect(audiencePart(custom, store).title).toBe('Custom search');
    expect(audiencePart(narrowed, store).title).toBe('Saved search “Leads”, further narrowed');
    expect(audiencePart(narrowed, store).criteria.join(' ')).toContain('Only if');
  });
});

const sent: any[] = [];
function compose(start: Partial<ComposerDraft>) {
  function Composer() {
    const [draft, setDraft] = useState<ComposerDraft | null>({ ...emptyComposerDraft(readPace(store)), template: 'Hi', ...start });
    return (
      <MessagingPanel
        conversations={people} tags={Object.values(tags)} store={store} campaigns={[]} queue={defaultQueueState()}
        machines={null} seed={null} onConsumeSeed={() => {}} draft={draft} onDraftChange={setDraft}
        onChanged={() => {}} onViewHistory={() => {}} showQueue={false}
      />
    );
  }
  sent.length = 0;
  vi.stubGlobal('chrome', { runtime: { sendMessage: (m: any, cb?: (r: unknown) => void) => { sent.push(m); cb?.({ success: true }); } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(<Composer />); });
  return container;
}
const press = async (el: HTMLElement, text: RegExp) => {
  const b = [...el.querySelectorAll('button')].find((x) => text.test(x.textContent || ''))!;
  await act(async () => { b.click(); });
};

describe('composer', () => {
  it('sends a custom search now', async () => {
    const el = compose({ audienceKind: 'savedSearch', audienceSearchId: '__custom__', audienceCustom: has('vip') });
    await press(el, /^Start campaign/);
    expect(sent[0].payload.recipients.map((r: any) => r.threadId).sort()).toEqual(['a', 'c']);
    expect(sent[0].payload.source.parts[0]).toMatchObject({ title: 'Custom search', count: 2 });
  });

  it('applies “Further narrow” to a send now', async () => {
    const el = compose({ audienceKind: 'savedSearch', audienceSearchId: 'sq1', audienceNarrow: has('vip') });
    await press(el, /^Start campaign/);
    expect(sent[0].payload.recipients.map((r: any) => r.threadId)).toEqual(['a']);
  });

  it('stores the extra filter on a scheduled send, never as a plain saved search', async () => {
    const filter = has('vip');
    const el = compose({
      startMode: 'later', startAt: toLocalDateTime(Date.now() + 3600_000),
      audienceKind: 'savedSearch', audienceSearchId: 'sq1', audienceNarrow: filter,
    });
    await press(el, /^Schedule/);
    expect(sent[0].payload.recipients).toEqual([]);
    expect(sent[0].payload.audience).toEqual({ kind: 'filtered', savedSearchId: 'sq1', filter });
  });

  it('will not start an unfinished custom search', async () => {
    const el = compose({ audienceKind: 'savedSearch', audienceSearchId: '__custom__', selected: ['a'] });
    await press(el, /^Start campaign/);
    expect(el.textContent).toContain('Finish every condition in the custom search.');
    expect(sent).toEqual([]);
  });
});

describe('background', () => {
  it('works a narrowed search out at the start time', async () => {
    const h = await bootBackground({ personal: storeOf(people, { tags, savedSearches: { sq1: leads } }) });
    await h.send<any>({ type: 'START_CAMPAIGN', payload: { template: 'Hi', recipients: [], startAt: Date.now() + 60_000, audience: narrowed } });
    expect(campaigns(h)[0].audience).toEqual(narrowed);
    await h.send<any>({ type: 'RESCHEDULE_CAMPAIGN', payload: { campaignId: campaigns(h)[0].id, startAt: null } });
    await h.settle();
    expect(campaigns(h)[0].recipients.map((r) => r.threadId)).toEqual(['a']);
    expect(campaigns(h)[0].source!.parts[0].title).toContain('further narrowed');
  });
});
