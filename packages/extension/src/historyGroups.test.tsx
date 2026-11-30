// @vitest-environment jsdom
// Past sends: an action's runs are one entry, as the history cap counts them.

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { HistoryPanel, historyEntries } from './dashboard/Campaigns';
import { createCampaign, type Campaign } from './campaigns';
import { writeAutomations, newAction } from './automations';
import { EMPTY_STORE, type Store } from './storage';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function done(id: string, at: number, over: Partial<Campaign> = {}): Campaign {
  const c = createCampaign({ template: 'Hi', name: `Campaign ${id}`, recipients: [{ threadId: `t${id}`, participantName: `P${id}` }] });
  return {
    ...c, id, createdAt: at, status: 'completed', completedAt: at,
    recipients: c.recipients.map((r) => ({ ...r, status: 'sent', sentAt: at })), ...over,
  };
}
const run = (id: string, at: number, action = 'a1') => done(id, at, { automationId: action, name: 'Weekly hello (automation)' });

const store: Store = { ...EMPTY_STORE, settings: writeAutomations({}, [{ ...newAction(0, 1), id: 'a1', name: 'Weekly hello' }], 1) };

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

function render(campaigns: Campaign[], focusId?: string) {
  vi.stubGlobal('chrome', { runtime: { sendMessage: (_m: unknown, cb?: (r: unknown) => void) => cb?.(null) } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <HistoryPanel
        campaigns={campaigns} store={store} onChanged={() => {}} onViewProfile={() => {}} onEditProfileUrl={async () => null}
        onCompose={() => {}} onResendFailed={() => {}} focus={focusId ? { campaignId: focusId } as any : null}
      />,
    );
  });
  return container;
}

const button = (el: HTMLElement, text: string) => [...el.querySelectorAll('button')].find((b) => b.textContent === text);

describe('Past sends: an action’s runs as one entry', () => {
  it('groups runs by action and workspace, newest entry first', () => {
    const entries = historyEntries([run('r1', 100), done('c1', 300), run('r2', 200), { ...run('r3', 400), workspace: 'acme' }]);
    expect(entries.map((e) => e.runs.map((c) => c.id))).toEqual([['r3'], ['c1'], ['r2', 'r1']]);
  });

  it('shows the action once with its totals, and its runs on request', () => {
    const el = render([run('r1', 100), run('r2', 200), run('r3', 300), done('c1', 50)]);
    expect(el.textContent).toContain('Weekly hello');
    expect(el.textContent).toContain('3 runs');
    expect(el.textContent).toContain('3 sent');
    expect(el.textContent).toContain('2 entries');
    expect(el.textContent).not.toContain('Pr1');
    act(() => { button(el, 'Show runs')!.click(); });
    expect(el.textContent).toContain('newest 10 finished runs');
  });

  it('opens the action when a notice points at one of its runs', () => {
    const el = render([run('r1', 100), run('r2', 200)], 'r1');
    expect(button(el, 'Hide runs')).toBeTruthy();
  });
});
