// Campaigns → Upcoming: the tab itself, and the background query behind its
// repeating-action rows.

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { UpcomingPanel, upcomingCount } from './dashboard/UpcomingPanel';
import { createCampaign } from './campaigns';
import { readActions, normalizeAutomation, writeActions } from './automations';
import type { UpcomingAction, UpcomingView } from './upcoming';
import type { Store } from './storage';
import { bootBackground, conv, storeOf, actionSettings } from './test/bgHarness';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });

let container: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  vi.unstubAllGlobals();
});

const row = (over: Partial<UpcomingAction> = {}): UpcomingAction => ({
  workspace: 'personal', id: 'a1', name: 'Weekly nudge', paused: false, schedule: 'Once a day',
  nextAt: Date.now() + 7_200_000, due: false, estimated: false, runner: 'this computer',
  audience: 'Saved search “Warm”', matching: 3, repeat: 'Everyone who matches, every run · up to 25 per run', ...over,
});

const store = {
  conversations: {}, tags: {}, tagGroups: {}, fieldDefs: {}, savedSearches: {}, history: {},
  settings: writeActions({}, [normalizeAutomation({ id: 'a1', name: 'Weekly nudge', kind: 'search', enabled: true, everyMinutes: 1440, steps: [], tagTriggers: [], message: { template: 'Hi' } })!]),
} as unknown as Store;

function render(view: UpcomingView, extra: Partial<React.ComponentProps<typeof UpcomingPanel>> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <UpcomingPanel
        campaigns={[]} store={store} view={view} failed={false} updateStore={async () => {}}
        onChanged={() => {}} onRefresh={() => {}} onOpenActions={() => {}} onCompose={() => {}} {...extra}
      />,
    );
  });
  return container;
}

const button = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent === text);

const scheduled = (startAt: number) => createCampaign({
  template: 'Holiday hello', name: 'Holiday', recipients: [], startAt, audience: { kind: 'tags', tagIds: ['t'], match: 'any' },
});

describe('UpcomingPanel', () => {
  it('lists campaigns and actions together, soonest first, blocked ones last', () => {
    const el = render(
      { actions: [row({ id: 'b', name: 'Broken', nextAt: undefined, blocker: 'Its saved search was deleted.' }), row()], eventSenders: 2 },
      { campaigns: [scheduled(Date.now() + 3_600_000)] },
    );
    const text = el.textContent!;
    expect(text.indexOf('Holiday')).toBeLessThan(text.indexOf('Weekly nudge'));
    expect(text.indexOf('Weekly nudge')).toBeLessThan(text.indexOf('Broken'));
    expect(text).toContain('Its saved search was deleted.');
    expect(text).toContain('2 actions also send');
  });

  it('Pause turns the action off', async () => {
    const saved: Store[] = [];
    const el = render({ actions: [row()], eventSenders: 0 }, { updateStore: async (s) => { saved.push(s); } });
    await act(async () => { button(el, 'Pause all automatic runs')!.click(); });
    expect(readActions(saved[0])[0].enabled).toBe(false);
  });

  it('offers no changes to another workspace’s action', () => {
    const el = render({ actions: [row({ workspace: 'acme', workspaceName: 'Acme' })], eventSenders: 0 });
    expect(button(el, 'Pause all automatic runs')).toBeUndefined();
    expect(el.textContent).toContain('Switch to Acme to change it.');
  });

  it('says so when there is nothing', () => {
    expect(render({ actions: [], eventSenders: 0 }).textContent).toContain('Nothing set to send later');
  });

  it('counts waiting campaigns and actions that will run', () => {
    const view = { actions: [row(), row({ paused: true }), row({ blocker: 'x' })], eventSenders: 0 };
    expect(upcomingCount([scheduled(Date.now() + 1000)], view)).toBe(2);
  });
});

describe('GET_UPCOMING', () => {
  it('covers Personal and the teams this computer runs schedules for', async () => {
    const make = async () => storeOf([conv('x', { tags: ['hot'] })], {
      settings: await actionSettings({}, [{ id: 'auto1', name: 'Nudge', kind: 'tagUnread', everyMinutes: 60, message: { template: 'Hi' } }]) as any,
    });
    const h = await bootBackground({ personal: await make(), teams: { acme: await make() }, active: 'personal' });
    const res = await h.send<UpcomingView>({ type: 'GET_UPCOMING' });
    expect(res.actions.map((a) => a.workspace).sort()).toEqual(['acme', 'personal']);
    expect(res.actions.find((a) => a.workspace === 'acme')?.workspaceName).toBe('acme');
  });
});
