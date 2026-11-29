// Safe repeating: who an action's next run messages, and whether it runs at
// all after sending moves to another computer.

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { fairOrder, messageHistory, lastRunAnywhere, repeatTooOften, type ActionMessagePreview } from './actionMessages';
import { createCampaign, type Campaign } from './campaigns';
import { planMessage, normalizeAutomation, writeAutomations, newAction, type Automation, type AutomationMessage } from './automations';
import { EMPTY_STORE, type Store } from './storage';
import { AutomationsPanel } from './dashboard/AutomationsPanel';
import { bootBackground, conv, storeOf, actionSettings, campaigns as storedCampaigns } from './test/bgHarness';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });

const msg = (over: Partial<AutomationMessage> = {}): AutomationMessage =>
  ({ template: 'Hi', skipIfUnread: false, dryRun: false, oncePerContact: false, maxPerRun: 25, sendAs: 'profile', ...over });

function sentCampaign(automationId: string, ids: string[], at: number, workspace = 'personal'): Campaign {
  const c = createCampaign({ template: 'Hi', automationId, workspace, recipients: ids.map((id) => ({ threadId: id, participantName: id, chatUrl: 'u' })) });
  return { ...c, createdAt: at, recipients: c.recipients.map((r) => ({ ...r, status: 'sent', sentAt: at })) };
}

describe('fair order under the per-run limit', () => {
  it('with "every run", four runs of 25 reach all 100 matches', () => {
    const ids = Array.from({ length: 100 }, (_, i) => `c${i}`);
    const store = { conversations: Object.fromEntries(ids.map((id) => [id, { id, participantName: id, chatUrl: 'u', tags: [] }])) } as unknown as Store;
    const history: Campaign[] = [];
    const reached = new Set<string>();
    for (let run = 0; run < 4; run++) {
      const { before, lastMessaged } = messageHistory('a1', history);
      const plan = planMessage(msg(), fairOrder(msg(), ids, lastMessaged), store, before, new Set());
      expect(plan.recipients).toHaveLength(25);
      for (const r of plan.recipients) reached.add(r.threadId);
      history.push(sentCampaign('a1', plan.recipients.map((r) => r.threadId), 1000 + run));
    }
    expect(reached.size).toBe(100);
  });

  it('leaves the order alone for "only people it hasn’t messaged yet"', () => {
    expect(fairOrder(msg({ oncePerContact: true }), ['b', 'a'], new Map([['b', 5]]))).toEqual(['b', 'a']);
  });

  it('counts a failed send as not messaged', () => {
    const c = sentCampaign('a1', ['x'], 10);
    c.recipients[0] = { ...c.recipients[0], status: 'error' };
    const h = messageHistory('a1', [c]);
    expect(h.before.has('x')).toBe(false);
    expect(h.lastMessaged.has('x')).toBe(false);
  });
});

describe('last run on any computer', () => {
  it('takes the later of this machine’s record and the newest campaign in that workspace', () => {
    const cs = [sentCampaign('a1', ['x'], 500), sentCampaign('a1', ['x'], 900, 'acme')];
    expect(lastRunAnywhere(undefined, cs, 'personal', 'a1')).toBe(500);
    expect(lastRunAnywhere(700, cs, 'personal', 'a1')).toBe(700);
    expect(lastRunAnywhere(100, cs, 'personal', 'a1')).toBe(500);
    expect(lastRunAnywhere(undefined, cs, 'personal', 'other')).toBeUndefined();
  });
});

describe('daily minimum for "every run"', () => {
  const a = (everyMinutes: number, oncePerContact: boolean) => ({ everyMinutes, message: msg({ oncePerContact }) });
  it('refuses hourly, allows daily and "only new"', () => {
    expect(repeatTooOften(a(60, false))).toMatch(/once a day/);
    expect(repeatTooOften(a(1440, false))).toBeNull();
    expect(repeatTooOften(a(43200, false))).toBeNull();
    expect(repeatTooOften(a(60, true))).toBeNull();
    expect(repeatTooOften(a(0, false))).toBeNull();
  });
});

// ---- background ----

const hot = {
  id: 's1', name: 'Hot', order: 0, createdAt: 1, updatedAt: 1,
  query: { type: 'group', id: 'g', combinator: 'and', children: [{ type: 'condition', id: 'c', field: 'tags', op: 'hasAny', values: ['hot'] }] },
};

async function bootWith(action: Record<string, unknown>, seededCampaigns: Campaign[] = []) {
  const personal = storeOf(
    ['a', 'b', 'c'].map((id) => conv(id, { tags: ['hot'] })),
    { savedSearches: { s1: hot } as any, settings: await actionSettings({}, [{ id: 'auto1', name: 'Nudge', kind: 'search', savedSearchId: 's1', ...action }]) as any },
  );
  return bootBackground({ personal, active: 'personal', campaigns: seededCampaigns });
}

describe('background', () => {
  it('a sender handover does not re-run an action another computer ran within its interval', async () => {
    const h = await bootWith({ everyMinutes: 1440, message: msg() }, [sentCampaign('auto1', ['a'], Date.now() - 3_600_000)]);
    await h.bg.runDueAutomations();
    await h.settle(300);
    expect(h.get('facebook_crm_automation_runs')?.auto1).toBeFalsy();
    expect(storedCampaigns(h).filter((c) => c.automationId === 'auto1')).toHaveLength(1);
  });

  it('control: with no recent campaign, the same action runs', async () => {
    const h = await bootWith({ everyMinutes: 1440, message: msg() }, [sentCampaign('auto1', ['a'], Date.now() - 2 * 86_400_000)]);
    await h.bg.runDueAutomations();
    for (let i = 0; i < 60 && !h.get('facebook_crm_automation_runs')?.auto1?.finishedAt; i++) await h.settle(50);
    expect(h.get('facebook_crm_automation_runs')?.auto1?.finishedAt).toBeTruthy();
  });

  it('previews a run of the unsaved action the way the run would plan it', async () => {
    const h = await bootWith({ message: msg({ oncePerContact: true, maxPerRun: 1 }) }, [sentCampaign('auto1', ['a'], Date.now() - 1000)]);
    const automation = normalizeAutomation({ id: 'auto1', name: 'Nudge', kind: 'search', savedSearchId: 's1', enabled: true, tagTriggers: [], steps: [], everyMinutes: 0, message: msg({ oncePerContact: true, maxPerRun: 1 }) });
    const p = await h.send<ActionMessagePreview>({ type: 'PREVIEW_ACTION_MESSAGE', payload: { automation, workspace: 'personal' } });
    expect(p).toEqual({ matching: 3, messaged: 1, alreadyMessaged: 1, alreadyQueued: 0, noChatLink: 0, overCap: 1 });
  });
});

// ---- editor ----

let container: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  vi.unstubAllGlobals();
});

async function renderPanel(actions: Automation[], openId?: string) {
  vi.stubGlobal('chrome', { runtime: { sendMessage: (_m: unknown, cb: (r: unknown) => void) => cb(null), lastError: undefined }, storage: { onChanged: { addListener() {}, removeListener() {} } } });
  const store: Store = { ...EMPTY_STORE, savedSearches: { s1: hot } as any, settings: writeAutomations({}, actions, 1) };
  const opened = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<AutomationsPanel store={store} updateStore={async () => ({ ok: true, pending: 0, itemLimitReached: false })} onOpenTags={() => {}} onOpenSearch={() => {}} openId={openId} onOpened={opened} />);
  });
  return { el: container, opened };
}

const action = (over: Partial<Automation> = {}): Automation => ({
  ...newAction(0, 1), id: 'a1', name: 'Nudge', kind: 'search', savedSearchId: 's1', everyMinutes: 60, enabled: true, message: msg({ oncePerContact: true }), ...over,
});

describe('Actions editor', () => {
  it('opens the action Upcoming asked for', async () => {
    const { el, opened } = await renderPanel([action(), action({ id: 'a2', name: 'Other' })], 'a2');
    expect(opened).toHaveBeenCalled();
    expect((el.querySelector('input[value="Other"]') as HTMLInputElement | null)).not.toBeNull();
    expect(el.querySelector('input[value="Nudge"]')).toBeNull();
  });

  it('offers the two-way choice and refuses "every run" hourly', async () => {
    const { el } = await renderPanel([action()], 'a1');
    const select = [...el.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'every'))!;
    expect(select.value).toBe('new');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(select, 'every');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(el.textContent).toContain('run it once a day or less often.');
    const save = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Save changes') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
  });
});
