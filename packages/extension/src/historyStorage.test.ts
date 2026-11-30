// History has to fit in the extension's storage, and a write Chrome refuses
// must stop the sender instead of being lost (which let a send repeat).

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  CAMPAIGNS_KEY, HISTORY_BYTES_BUDGET, createCampaign, loadCampaigns, saveCampaigns, slimFinished, lastHistoryWriteError,
  type Campaign,
} from './campaigns';
import { bootBackground, conv, storeOf, startCampaign, campaigns as stored } from './test/bgHarness';

vi.setConfig({ testTimeout: 30_000 });

const LOG = Array.from({ length: 20 }, (_, i) => `[2026-11-30T14:00:${String(i).padStart(2, '0')}.000Z] step ${i} of a send to https://www.facebook.com/messages/t/1000000000/`);

function finished(id: string, at: number, recipients = 40): Campaign {
  const c = createCampaign({ template: 'Hi there', recipients: Array.from({ length: recipients }, (_, i) => ({ threadId: `${id}-${i}`, participantName: `P${i}` })) });
  return {
    ...c, id, createdAt: at, status: 'completed', completedAt: at,
    recipients: c.recipients.map((r, i) => (i === 0
      ? { ...r, status: 'error', error: 'boom', log: LOG }
      : { ...r, status: 'sent', sentAt: at, log: LOG })),
  };
}

let local: Record<string, unknown>;
let refuseOver = Infinity;

beforeEach(() => {
  local = {};
  refuseOver = Infinity;
  const runtime: { lastError?: { message: string } } = {};
  vi.stubGlobal('chrome', {
    runtime,
    storage: {
      local: {
        get: (key: string, cb: (res: Record<string, unknown>) => void) => cb({ [key]: local[key] }),
        set: (items: Record<string, unknown>, cb: () => void) => {
          if (CAMPAIGNS_KEY in items && JSON.stringify(items[CAMPAIGNS_KEY]).length > refuseOver) {
            runtime.lastError = { message: 'QUOTA_BYTES quota exceeded' };
            cb();
            runtime.lastError = undefined;
            return;
          }
          Object.assign(local, structuredClone(items));
          cb();
        },
      },
    },
  });
});

describe('history size', () => {
  it('drops the logs of clean sends once a campaign has finished, keeping failures’', () => {
    const c = slimFinished(finished('a', 1));
    expect(c.recipients[0].log).toHaveLength(20);
    expect(c.recipients.slice(1).every((r) => !r.log)).toBe(true);
    const live = { ...finished('b', 1), status: 'running' as const };
    expect(slimFinished(live)).toBe(live);
  });

  it('keeps clean-send logs for a few days after a campaign finishes', () => {
    const recent = finished('r', Date.now() - 3_600_000);
    expect(slimFinished(recent)).toBe(recent);
  });

  it('keeps history within its size budget, oldest finished first, never a live campaign', async () => {
    const big = Array.from({ length: 40 }, (_, i) => finished(`f${i}`, 1000 + i, 1500));
    const live = { ...finished('live', 1, 40), status: 'running' as const };
    await saveCampaigns([live, ...big]);
    const kept = await loadCampaigns();
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(HISTORY_BYTES_BUDGET + JSON.stringify(live).length);
    expect(kept.some((c) => c.id === 'live')).toBe(true);
    expect(kept.some((c) => c.id === 'f39')).toBe(true);
    expect(kept.some((c) => c.id === 'f0')).toBe(false);
  });

  it('a refused write retries with less history, and says nothing went wrong when that fits', async () => {
    const list = Array.from({ length: 10 }, (_, i) => finished(`f${i}`, 1000 + i));
    refuseOver = JSON.stringify(list.map(slimFinished)).length - 1;
    await saveCampaigns(list);
    expect((local[CAMPAIGNS_KEY] as Campaign[]).length).toBeGreaterThan(0);
    expect(lastHistoryWriteError()).toBeNull();
  });

  it('a write refused even then throws, and is reported until one succeeds', async () => {
    refuseOver = 10;
    await expect(saveCampaigns([finished('a', 1)])).rejects.toThrow(/storage is probably full/);
    expect(lastHistoryWriteError()).toMatch(/Nothing more is sent/);
    refuseOver = Infinity;
    await saveCampaigns([finished('a', 1)]);
    expect(lastHistoryWriteError()).toBeNull();
  });
});

describe('the sender, when storage is full', () => {
  it('does not send to someone it could not record as being sent to, and says why', async () => {
    vi.unstubAllGlobals();
    const h = await bootBackground({ personal: storeOf([conv('x', { chatUrl: 'https://www.facebook.com/messages/t/x/' })]), active: 'personal' });
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const res = await startCampaign(h, { recipients: [{ threadId: 'x', participantName: 'X', chatUrl: 'https://www.facebook.com/messages/t/x/' }] });
    expect(res.success).toBe(true);
    h.refuse.add(CAMPAIGNS_KEY);
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: false, nextSendAt: Date.now() - 1 });
    await h.bg.processTick();
    await h.settle(200);
    expect(h.content.sends).toHaveLength(0);
    expect(stored(h)[0].recipients[0].status).toBe('pending');
    const view = await h.send<{ saveError?: string }>({ type: 'GET_CAMPAIGNS' });
    expect(view.saveError).toMatch(/Nothing more is sent/);
  });
});
