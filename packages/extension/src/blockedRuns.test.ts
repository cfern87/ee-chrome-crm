// A condition that can't be applied is skipped by the search, which widens who
// it matches. Unattended, that has to stop the run instead: a step's "If…",
// and the saved search that chooses who gets a scheduled run or message.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootBackground, conv, storeOf, actionSettings, campaigns, type Harness } from './test/bgHarness';
import { EMPTY_STORE, type Store } from './storage';
import { newCondition, newGroup, type QueryGroup, type SavedSearch } from './search';
import {
  newAction, writeAutomations, readActionButtons, whyNotRunnable, savedSearchProblem,
  FILTER_PROBLEM, STEP_PROBLEM, type Automation,
} from './automations';
import { stepsFor } from './presets';
import { resolveAudience } from './campaignAudience';

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => { vi.unstubAllGlobals(); });

const tagIs = (id: string) => newGroup('and', [{ ...newCondition('tags', 'tags'), values: [id] }]);
const onGone = () => newGroup('and', [{ ...newCondition('custom:country'), value: 'UK' }]);
const search = (id: string, query: QueryGroup): SavedSearch => ({ id, name: `Search ${id}`, order: 0, createdAt: 1, updatedAt: 1, query });
const notIn = (id: string) => newGroup('and', [{ ...newCondition('savedSearch', 'savedSearch'), op: 'inNone', values: [id] }]);
const storeWith = (...searches: SavedSearch[]): Store => ({
  ...EMPTY_STORE, savedSearches: Object.fromEntries(searches.map((s) => [s.id, s])),
});

describe('savedSearchProblem', () => {
  const problem = (s: SavedSearch, ...others: SavedSearch[]) => savedSearchProblem(s, storeWith(s, ...others));

  it('passes a search with no conditions, which means everyone', () => {
    expect(problem(search('a', newGroup('and', [])))).toBeNull();
  });

  it('names the search when a field it uses is gone, however deep', () => {
    expect(problem(search('a', onGone()))).toContain('“Search a”');
    expect(problem(search('a', newGroup('or', [...tagIs('uk').children, onGone()])))).not.toBeNull();
  });

  it('follows references: deleted, broken inside, or back to itself', () => {
    // “is none of” a search that matches nobody would match everybody.
    expect(problem(search('a', notIn('deleted')))).not.toBeNull();
    expect(problem(search('a', notIn('b')), search('b', onGone()))).not.toBeNull();
    expect(problem(search('a', notIn('b')), search('b', notIn('a')))).not.toBeNull();
    expect(problem(search('a', notIn('b')), search('b', tagIs('uk')))).toBeNull();
  });
});

describe('what refuses to run', () => {
  const action = (over: Partial<Automation>): Automation => ({
    ...newAction(0, 1), id: 'a1', name: 'Purge', steps: [{ kind: 'deleteContact' }], ...over,
  });

  it('a step whose “If…” can’t be applied, button press included', () => {
    const a = action({ button: { label: 'Purge' }, steps: [{ kind: 'deleteContact', when: onGone() }] });
    const store: Store = { ...EMPTY_STORE, settings: writeAutomations({}, [a], 1), conversations: { x: conv('x') } };
    expect(whyNotRunnable(a, store)).toBe(STEP_PROBLEM);
    const [button] = readActionButtons(store);
    expect(button.blocked).toBe(STEP_PROBLEM);
    expect(stepsFor(button, store.conversations.x, store)).toEqual([]);
  });

  it('an “Only run if…” that excludes a search since deleted', () => {
    expect(whyNotRunnable(action({ when: notIn('gone') }), EMPTY_STORE)).toBe(FILTER_PROBLEM);
  });

  it('a schedule on a broken saved search, but not that action’s button', () => {
    const store = storeWith(search('a', onGone()));
    const a = action({ kind: 'search', savedSearchId: 'a', everyMinutes: 60, button: { label: 'Purge' } });
    expect(whyNotRunnable(a, store)).toContain('“Search a”');
    // A press acts on the contact it was pressed for, not on the search.
    const [button] = readActionButtons({ ...store, settings: writeAutomations({}, [a], 1) });
    expect(button.blocked).toBeUndefined();
  });

  it('a one-off scheduled audience: nobody is picked', () => {
    const store = { ...storeWith(search('a', onGone())), conversations: { x: conv('x') } };
    const res = resolveAudience({ kind: 'savedSearch', savedSearchId: 'a' }, store);
    expect(res.recipients).toEqual([]);
    expect(res.blocked).toContain('“Search a”');
  });
});

const broken = search('s1', onGone());
const tagged = (h: Harness) => h.personal().conversations.x.tags.includes('done');

async function boot(action: Record<string, unknown> = {}) {
  const base = { id: 'auto1', name: 'Mark done', kind: 'search', savedSearchId: 's1', steps: [{ kind: 'addTag', tagId: 'done' }], ...action };
  return bootBackground({
    personal: storeOf([conv('x')], {
      tags: { done: { id: 'done', name: 'Done', color: '#333', createdAt: 1, updatedAt: 1 } },
      savedSearches: { s1: broken },
      settings: await actionSettings({}, [base]) as any,
    }),
  });
}

describe('in the background', () => {
  it('“Run now” on a broken saved search changes nobody and records why', async () => {
    const h = await boot();
    await h.send({ type: 'RUN_AUTOMATION', payload: { automationId: 'auto1' } });
    let run: any;
    for (let i = 0; i < 80 && !run?.finishedAt; i++) {
      await h.settle(50);
      run = h.get('facebook_crm_automation_runs')?.auto1;
    }
    expect(run.error).toContain('“Search s1”');
    expect(tagged(h)).toBe(false);
  });

  it('refuses explicit contacts when a step’s “If…” can’t be applied', async () => {
    const h = await boot({ steps: [{ kind: 'addTag', tagId: 'done', when: onGone() }] });
    const res = await h.send<any>({ type: 'RUN_AUTOMATION', payload: { automationId: 'auto1', ids: ['x'] } });
    expect(res).toMatchObject({ success: false, error: STEP_PROBLEM });
    expect(tagged(h)).toBe(false);
  });

  it('holds a one-off scheduled campaign, and starts it once the search is fixed', async () => {
    const h = await boot();
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const startAt = Date.now() + 60_000;
    const started = await h.send<any>({
      type: 'START_CAMPAIGN',
      payload: {
        name: 'Holidays', template: 'Hi', recipients: [], startAt, audience: { kind: 'savedSearch', savedSearchId: 's1' },
        minDelayMs: 1000, maxDelayMs: 2000, batchSize: 10, batchJitter: 0, pauseMinMs: 0, pauseMaxMs: 0,
      },
    });
    expect(started.success).toBe(true);

    const due = async () => {
      const all = campaigns(h);
      await h.bg.startDueScheduled(all, startAt + 1);
      return all[0];
    };
    expect(await due()).toMatchObject({ status: 'scheduled', recipients: [] });

    await h.storage.saveStore({ ...(await h.storage.loadStore()), savedSearches: { s1: search('s1', newGroup('and', [])) } });
    const c = await due();
    expect(c.recipients.map((r: any) => r.threadId)).toEqual(['x']);
  });
});
