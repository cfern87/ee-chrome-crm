// @vitest-environment jsdom
// Compose → Start sending → "Repeating": saved as an action, not a campaign.

import React, { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MessagingPanel, emptyComposerDraft, type ComposerDraft } from './dashboard/Campaigns';
import { defaultQueueState } from './campaigns';
import { readPace } from './pace';
import { readActions, normalizeAutomation, WEEKLY_MINUTES, DAILY_MINUTES, MONTHLY_MINUTES } from './automations';
import { defaultRepeat, repeatAction, customAsSearch, withFrequency } from './composeRepeat';
import { matchSavedSearch } from './automations';
import { EMPTY_STORE, type Store } from './storage';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const hot = {
  id: 's1', name: 'Hot', order: 0, createdAt: 1, updatedAt: 1,
  query: { type: 'group', id: 'g', combinator: 'and', children: [{ type: 'condition', id: 'c', field: 'tags', op: 'hasAny', values: ['hot'] }] },
};
const conv = (id: string, tags: string[]) => ({
  id, participantName: id, participantId: id, lastMessage: '', lastMessageTime: 1, tags,
  archived: false, createdAt: 1, updatedAt: 1, chatUrl: `https://www.facebook.com/messages/t/${id}/`,
});
const base: Store = {
  ...EMPTY_STORE,
  tags: { hot: { id: 'hot', name: 'Hot', color: '#f00', createdAt: 1, updatedAt: 1 }, vip: { id: 'vip', name: 'VIP', color: '#0f0', createdAt: 1, updatedAt: 1 } } as any,
  savedSearches: { s1: hot } as any,
  conversations: { x: conv('x', ['hot']), y: conv('y', ['vip']) } as any,
};

describe('composeRepeat', () => {
  it('builds an ordinary scheduled action on the saved search', () => {
    const a = repeatAction({
      name: 'Friday hello', savedSearchId: 's1', repeat: defaultRepeat(new Date(2026, 10, 27).getTime()),
      template: 'Hi {{firstName}}', templateId: 'mt1', skipIfUnread: true, dryRun: false, sendAs: 'profile', runOn: 'me@x.y', order: 3,
    });
    expect(a).toMatchObject({
      name: 'Friday hello', kind: 'search', savedSearchId: 's1', enabled: true, order: 3, runOn: 'me@x.y',
      everyMinutes: WEEKLY_MINUTES, calendar: { every: 'week', weekday: 5 }, runAtHour: 9,
      message: { template: 'Hi {{firstName}}', templateId: 'mt1', skipIfUnread: true, oncePerContact: true, maxPerRun: 25 },
    });
    // It survives being read back, as every machine will read it.
    expect(normalizeAutomation(JSON.parse(JSON.stringify(a)))).toMatchObject({ everyMinutes: WEEKLY_MINUTES, calendar: { every: 'week', weekday: 5 }, runAtHour: 9 });
  });

  it('keeps the hour when changing frequency, and drops it for an interval', () => {
    const r = defaultRepeat();
    expect(withFrequency(r, DAILY_MINUTES)).toMatchObject({ everyMinutes: DAILY_MINUTES, runAtHour: 9 });
    expect(withFrequency(r, DAILY_MINUTES).calendar).toBeUndefined();
    expect(withFrequency(r, MONTHLY_MINUTES).calendar).toEqual({ every: 'month', on: { kind: 'day', day: 1 } });
    expect(withFrequency(r, 60).runAtHour).toBeUndefined();
  });

  it('saves a custom search as a search that matches the same people', () => {
    const query = { type: 'group', id: 'g2', combinator: 'and', children: [{ type: 'condition', id: 'c2', field: 'tags', op: 'hasAny', values: ['hot', 'vip'] }] } as any;
    const s = customAsSearch(query, base);
    expect(s.name).toContain('Hot');
    expect(matchSavedSearch(s, base).map((c) => c.id).sort()).toEqual(['x', 'y']);
    const again = customAsSearch(query, { ...base, savedSearches: { ...base.savedSearches, t: { ...s, id: 't' } } });
    expect(again.name).toBe(`${s.name} (2)`);
  });
});

// ---- the composer ----

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

function setup(initial: Partial<ComposerDraft>, workspaces: unknown = null) {
  const sent: any[] = [];
  vi.stubGlobal('chrome', {
    runtime: { sendMessage: (m: any, cb?: (r: any) => void) => { sent.push(m); const r = m.type === 'TEAM_WORKSPACES' ? workspaces : null; cb?.(r); return Promise.resolve(r); }, lastError: undefined },
    storage: { onChanged: { addListener() {}, removeListener() {} }, local: { get: (_k: unknown, cb: (r: unknown) => void) => cb({}) } },
  });
  const saved: Store[] = [];
  const opened: string[] = [];
  function Composer() {
    const [store, setStore] = useState<Store>(base);
    const [draft, setDraft] = useState<ComposerDraft | null>({ ...emptyComposerDraft(readPace(base)), ...initial });
    return (
      <MessagingPanel
        conversations={Object.values(store.conversations)} tags={Object.values(store.tags)} store={store} campaigns={[]}
        queue={defaultQueueState()} machines={null} seed={null} onConsumeSeed={() => {}}
        draft={draft} onDraftChange={setDraft} onChanged={() => {}} onViewHistory={() => {}} showQueue={false}
        updateStore={async (s) => { saved.push(s); setStore(s); return { ok: true, pending: 0, itemLimitReached: false }; }}
        onOpenAction={(id) => opened.push(id)}
      />
    );
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(<Composer />); });
  return { el: container, sent, saved, opened };
}

/** A row of the open tag picker (portalled to <body>). */
const tagOption = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  .find((o) => o.querySelector('[data-tag-name]')?.textContent === name)!;
const button = (el: HTMLElement, text: RegExp) => [...el.querySelectorAll('button')].find((b) => text.test(b.textContent || ''));
const radio = (el: HTMLElement, i: number) => el.querySelectorAll<HTMLInputElement>('input[name="campaign-start-mode"]')[i];

describe('Compose: Repeating', () => {
  it('saves an action instead of starting a campaign, and offers to open it', async () => {
    const { el, sent, saved, opened } = setup({ template: 'Hi {{firstName}}', name: 'Weekly hello', audienceSearchId: 's1' });
    act(() => { radio(el, 2).click(); });
    expect(el.textContent).toContain('Repeating sends use your Settings pace');
    expect(el.textContent).not.toContain('Stop sending at');
    expect(button(el, /Pick contacts/)!.disabled).toBe(true);
    await act(async () => { button(el, /^Save repeating action/)!.click(); });
    expect(sent.find((m) => m.type === 'START_CAMPAIGN')).toBeUndefined();
    const actions = readActions(saved.at(-1)!);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ name: 'Weekly hello', savedSearchId: 's1', everyMinutes: WEEKLY_MINUTES, message: { template: 'Hi {{firstName}}' } });
    expect(el.textContent).toContain('Saved as the repeating action Weekly hello');
    act(() => { button(el, /Open it in Actions/)!.click(); });
    expect(opened).toEqual([actions[0].id]);
  });

  it('in a team, runs on the computer of the person saving it, and says so', async () => {
    const { el, saved } = setup(
      { template: 'Hi', audienceSearchId: 's1', startMode: 'repeat' },
      { active: 'team_acme', myEmail: 'me@x.y', list: [] },
    );
    await act(async () => { button(el, /^Save repeating action/)!.click(); });
    expect(readActions(saved.at(-1)!)[0]?.runOn).toBe('me@x.y');
    expect(el.textContent).toContain('it runs on your computer and sends from your Facebook');
  });

  it('offers "the first Monday" for monthly repeats, as the Actions editor does', async () => {
    const { el, saved } = setup({ template: 'Hi', audienceSearchId: 's1', startMode: 'repeat', repeat: { everyMinutes: MONTHLY_MINUTES, calendar: { every: 'month', on: { kind: 'day', day: 1 } }, oncePerContact: true, maxPerRun: 25 } });
    const pick = (label: string, value: string) => act(() => {
      const s = el.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(s, value);
      s.dispatchEvent(new Event('change', { bubbles: true }));
    });
    pick('Falls on', 'weekday');
    pick('Which', '-1');
    pick('Weekday of the month', '5');
    await act(async () => { button(el, /^Save repeating action/)!.click(); });
    expect(readActions(saved.at(-1)!)[0]?.calendar).toEqual({ every: 'month', on: { kind: 'weekday', nth: -1, weekday: 5 } });
  });

  it('refuses "everyone, every run" more often than daily', async () => {
    const { el, saved } = setup({
      template: 'Hi', audienceSearchId: 's1', startMode: 'repeat',
      repeat: { everyMinutes: 60, oncePerContact: false, maxPerRun: 25 },
    });
    expect(el.textContent).toContain('run it once a day or less often');
    await act(async () => { button(el, /^Save repeating action/)!.click(); });
    expect(saved).toHaveLength(0);
  });

  it('narrows the saved search for this action only', async () => {
    const { el, saved } = setup({ template: 'Hi', audienceSearchId: 's1', startMode: 'repeat' });
    expect(button(el, /^Save repeating action/)!.textContent).toContain('1 matching now');
    const toggle = [...el.querySelectorAll('label')].find((l) => l.textContent === 'Further narrow these results')!;
    await act(async () => { toggle.querySelector('input')!.click(); });

    // Switched on but nothing chosen: it must not be saved as "everyone in Hot".
    expect(button(el, /^Save repeating action/)!.textContent).not.toContain('matching now');
    await act(async () => { button(el, /^Save repeating action/)!.click(); });
    expect(el.textContent).toContain('Finish every condition under');
    expect(saved).toHaveLength(0);

    const narrowing = el.querySelector<HTMLElement>('[aria-label="Further narrow these results"]')!;
    await act(async () => { button(narrowing, /^\+ Choose$/)!.click(); });
    await act(async () => { tagOption('VIP').click(); });
    expect(button(el, /^Save repeating action/)!.textContent).toContain('0 matching now');
    await act(async () => { button(el, /^Save repeating action/)!.click(); });
    expect(readActions(saved.at(-1)!)[0]).toMatchObject({
      savedSearchId: 's1', when: { children: [{ field: 'tags', values: ['vip'] }] },
    });
    expect(saved.at(-1)!.savedSearches).toEqual(base.savedSearches);
  });

  it('turns a custom search into a saved search it can repeat on', async () => {
    const audienceCustom = { type: 'group', id: 'g3', combinator: 'and', children: [{ type: 'condition', id: 'c3', field: 'tags', op: 'hasAny', values: ['vip'] }] } as any;
    const { el, saved } = setup({ template: 'Hi', startMode: 'repeat', audienceSearchId: '__custom__', audienceCustom });
    await act(async () => { button(el, /^Save repeating action/)!.click(); });
    expect(el.textContent).toContain('Save this custom search first');
    await act(async () => { button(el, /^Save this custom search$/)!.click(); });
    const search = Object.values(saved.at(-1)!.savedSearches).find((s) => s.id !== 's1');
    expect(search).toBeTruthy();
    await act(async () => { button(el, /^Save repeating action/)!.click(); });
    expect(readActions(saved.at(-1)!)[0]?.savedSearchId).toBe(search!.id);
  });
});
