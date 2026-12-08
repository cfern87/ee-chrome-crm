// Render tests for the Send plan panel: that it shows the plan the sender will
// follow, and that each control sends the plan it claims to.

import React from 'react';
import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { SendPlanPanel, campaignColors } from './SendPlanPanel';
import { ActiveCampaignCard } from './Campaigns';
import { createCampaign, defaultQueueState, estimateCompletion, type Campaign, type QueueState } from '../campaigns';
import type { SendPlan } from '../sendPlan';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let sent: Array<{ type: string; payload?: { plan?: SendPlan; campaignId?: string } }> = [];
beforeAll(() => {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      sendMessage: (m: (typeof sent)[number], cb?: (r: unknown) => void) => { sent.push(m); cb?.({ success: true }); },
      lastError: undefined, onMessage: { addListener() {}, removeListener() {} },
    },
  };
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null; root = null; sent = [];
});

const NOW = Date.now();
function camp(id: string, name: string, n: number, startedAt: number, over: Partial<Campaign> = {}): Campaign {
  const c = createCampaign({
    template: 'hi', name,
    recipients: Array.from({ length: n }, (_, i) => ({ threadId: `${id}${i}`, participantName: `P${i}` })),
    config: { minDelayMs: 60_000, maxDelayMs: 60_000, batchSize: 100, pauseMinMs: 0, pauseMaxMs: 0 },
  });
  return { ...c, id, startedAt, ...over };
}

function mount(campaigns: Campaign[], queue: QueueState) {
  const est = estimateCompletion(campaigns, queue, Date.now());
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(<SendPlanPanel campaigns={campaigns} queue={queue} estimate={est} onChanged={() => {}} />); });
  return container;
}
const q = (plan?: SendPlan): QueueState => ({ ...defaultQueueState(), currentBatchTarget: 100, nextSendAt: NOW, ...(plan ? { plan } : {}) });
const btn = (el: HTMLElement, text: string) => Array.from(el.querySelectorAll('button')).filter((b) => b.textContent === text);
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const lastPlan = () => sent.filter((m) => m.type === 'SET_SEND_PLAN').pop()?.payload?.plan;

const TWO_STAGES: SendPlan = {
  stages: [
    { id: 'one', name: 'Launch', mix: 'share', holdOnPause: true },
    { id: 'two', name: 'Follow-up', mix: 'ordered', holdOnPause: true },
  ],
  placement: { a: { stageId: 'one', share: 2, rank: 0 }, b: { stageId: 'one', share: 1, rank: 1 }, c: { stageId: 'two', share: 1, rank: 0 } },
};

describe('SendPlanPanel', () => {
  it('each campaign detail card carries the same colour as its chip in the plan', () => {
    const cs = [camp('a', 'Alpha', 3, 1), camp('b', 'Beta', 3, 2)];
    const el = mount(cs, q());
    const chipColor = (name: string) => (el.querySelector(`[title*=" · ${name} · "]`) as HTMLElement).style.background;
    const colors = campaignColors(cs);
    expect(colors.get('a')).not.toBe(colors.get('b'));
    const card = document.createElement('div');
    document.body.appendChild(card);
    const r = createRoot(card);
    act(() => { r.render(<ActiveCampaignCard campaign={cs[1]} queue={q()} isNext={false} onChanged={() => {}} accent={colors.get('b')} />); });
    const box = card.firstElementChild as HTMLElement;
    expect(box.dataset.accent).toBe(colors.get('b'));
    // jsdom normalises colours to rgb(); compare through the same normaliser.
    expect(box.style.borderLeft).toContain(chipColor('Beta'));
    act(() => { r.unmount(); });
    card.remove();
  });

  it('one stage, plain campaigns: the familiar queue plus the doors in', () => {
    const el = mount([camp('a', 'Alpha', 3, 1), camp('b', 'Beta', 3, 2)], q());
    expect(el.textContent).toContain('Next up');
    expect(el.textContent).not.toContain('Launch');
    expect(btn(el, '+ Add a stage')).toHaveLength(1);
    expect(btn(el, 'Adjust shares')).toHaveLength(1);
    expect(el.textContent).not.toContain('1×');
  });

  it('two stages: numbered, the sending one marked, shares as ratio and %', () => {
    const el = mount([camp('a', 'VIP', 4, 1), camp('b', 'General', 4, 2), camp('c', 'Nudge', 2, 3)], q(TWO_STAGES));
    const names = Array.from(el.querySelectorAll('input[aria-label="Stage name"]')).map((i) => (i as HTMLInputElement).value);
    expect(names).toEqual(['Launch', 'Follow-up']);
    expect(el.textContent).toContain('Sending now');
    expect(el.textContent).toContain('2×');
    expect(el.textContent).toContain('67%');
    // Next-up strip: VIP, General, VIP, VIP, General, VIP… then the nudge.
    const chips = Array.from(el.querySelectorAll('[title^="#"]')).map((c) => c.getAttribute('title')!.split(' · ')[1]);
    expect(chips.slice(0, 6)).toEqual(['VIP', 'General', 'VIP', 'VIP', 'General', 'VIP']);
    expect(chips.slice(8)).toEqual(['Nudge', 'Nudge']);
  });

  it('+ on a share sends the plan with the new share', async () => {
    const el = mount([camp('a', 'VIP', 4, 1), camp('b', 'General', 4, 2), camp('c', 'Nudge', 2, 3)], q(TWO_STAGES));
    const more = el.querySelector('button[aria-label="More share for General"]') as HTMLButtonElement;
    act(() => { more.click(); });
    await flush();
    expect(lastPlan()!.placement.b.share).toBe(2);
  });

  it('Send next on a running campaign puts it in a new top stage', async () => {
    const el = mount([camp('a', 'VIP', 4, 1), camp('b', 'General', 4, 2), camp('c', 'Nudge', 2, 3)], q(TWO_STAGES));
    const nudgeRow = Array.from(el.querySelectorAll('[draggable="true"]')).find((r) => r.textContent!.includes('Nudge'))!;
    act(() => { btn(nudgeRow as HTMLElement, 'Send next')[0].click(); });
    await flush();
    const plan = lastPlan()!;
    expect(plan.stages).toHaveLength(3);
    expect(plan.placement.c.stageId).toBe(plan.stages[0].id);
    expect(plan.stages[0].name).toBe('Send next');
  });

  it('a paused campaign holding later stages says so, and "Let later stages go" turns the hold off', async () => {
    const el = mount([camp('a', 'VIP', 4, 1, { status: 'paused' }), camp('c', 'Nudge', 2, 3)], q({
      ...TWO_STAGES, placement: { a: TWO_STAGES.placement.a, c: TWO_STAGES.placement.c },
    }));
    expect(el.textContent).toContain('Later stages are waiting');
    act(() => { btn(el, 'Let later stages go')[0].click(); });
    await flush();
    expect(lastPlan()!.stages[0].holdOnPause).toBe(false);
  });

  it('in order: arrows reorder within the stage', async () => {
    const plan: SendPlan = { stages: [{ id: 's', name: 'Queue', mix: 'ordered', holdOnPause: true }], placement: {} };
    const el = mount([camp('a', 'First', 2, 1), camp('b', 'Second', 2, 2)], q(plan));
    act(() => { (el.querySelector('button[aria-label="Move Second earlier"]') as HTMLButtonElement).click(); });
    await flush();
    const p = lastPlan()!;
    expect(p.placement.b.rank).toBe(0);
    expect(p.placement.a.rank).toBe(1);
  });

  it('a finished stage is one line; one finished over a week ago hides behind a link', () => {
    const old = NOW - 10 * 86_400_000;
    const plan: SendPlan = {
      stages: [{ id: 'gone', name: 'November', mix: 'share', holdOnPause: true }, { id: 'eb', name: 'Early bird', mix: 'share', holdOnPause: true }, { id: 'now', name: 'Launch', mix: 'share', holdOnPause: true }],
      placement: { x: { stageId: 'gone', share: 1 }, y: { stageId: 'eb', share: 1 }, a: { stageId: 'now', share: 1, rank: 0 } },
    };
    const doneOld = { ...camp('x', 'Nov', 2, old), status: 'completed' as const, completedAt: old, recipients: [] };
    const doneNew = { ...camp('y', 'EB', 2, NOW - 3600_000), status: 'completed' as const, completedAt: NOW - 1800_000 };
    doneNew.recipients = doneNew.recipients.map((r) => ({ ...r, status: 'sent' as const }));
    const el = mount([doneOld, doneNew, camp('a', 'A', 2, NOW), camp('b', 'B', 2, NOW + 1)], q(plan));
    expect(el.textContent).toContain('Early bird');
    expect(el.textContent).toContain('2 sent');
    expect(el.textContent).not.toContain('November');
    act(() => { btn(el, 'Show finished stages (1)')[0].click(); });
    expect(el.textContent).toContain('November');
  });
});
