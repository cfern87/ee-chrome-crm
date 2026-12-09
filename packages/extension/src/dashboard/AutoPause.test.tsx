// The dashboard side of the failure-streak safeguard: the note on a campaign
// that paused itself, the prominent account warning inside 24h, and Resume
// asking before turning it back on in that window.

import React from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { AutoPausePanel, resumeCampaignWithWarning } from './AutoPause';
import { createCampaign, type Campaign } from '../campaigns';
import { RESUME_RISK_WINDOW_MS } from '../failureStreak';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let sent: any[] = [];
let reply: (m: any) => any = () => ({ success: true });

beforeEach(() => {
  sent = [];
  reply = () => ({ success: true });
  (globalThis as any).chrome = {
    runtime: {
      lastError: undefined,
      sendMessage: (m: any, cb: (r: any) => void) => { sent.push(m); cb(reply(m)); },
    },
  };
});

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  delete (globalThis as any).chrome;
  vi.restoreAllMocks();
});

function autoPaused(pausedAgoMs: number, extra: Partial<Campaign> = {}): Campaign {
  const c = createCampaign({ template: 'Hi', name: 'Promo', recipients: [{ threadId: 't1', participantName: 'P', chatUrl: 'https://www.facebook.com/messages/t/t1/' }] });
  return {
    ...c, status: 'paused', pausedReason: 'failure-streak',
    autoPausedAt: Date.now() - pausedAgoMs,
    autoPauseNote: 'Paused automatically on today after 5 failed sends in a row. Check the failed sends before resuming.',
    ...extra,
  };
}

function render(c: Campaign) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(<AutoPausePanel campaign={c} onChanged={() => {}} />); });
  return container;
}

describe('AutoPausePanel', () => {
  it('shows the note and the account warning within 24h of the pause', () => {
    const el = render(autoPaused(60_000));
    expect(el.textContent).toMatch(/Paused automatically/);
    expect(el.textContent).toMatch(/5 failed sends in a row/);
    expect(el.querySelector('[data-testid="auto-pause-risk"]')?.textContent).toMatch(/Facebook account suspended/);
  });

  it('drops the warning once 24h have passed, keeping the note', () => {
    const el = render(autoPaused(RESUME_RISK_WINDOW_MS + 60_000));
    expect(el.textContent).toMatch(/Paused automatically/);
    expect(el.querySelector('[data-testid="auto-pause-risk"]')).toBeNull();
  });

  it('offers auto-resume as an option, not set by default', () => {
    const el = render(autoPaused(60_000));
    expect(el.textContent).toMatch(/Stays paused until you resume it/);
    expect([...el.querySelectorAll('button')].some((b) => /Resume automatically on a date/.test(b.textContent || ''))).toBe(true);
  });

  it('shows a chosen auto-resume time', () => {
    const el = render(autoPaused(60_000, { resumeAt: Date.now() + 2 * RESUME_RISK_WINDOW_MS }));
    expect(el.querySelector('[data-testid="resume-at"]')?.textContent).toMatch(/Resumes automatically on/);
  });

  it('keeps a prominent warning up when turned back on within 24h', () => {
    const el = render(autoPaused(60_000, { status: 'running', pausedReason: undefined, autoPauseNote: undefined }));
    const warn = el.querySelector('[data-testid="auto-pause-risk"]');
    expect(warn?.getAttribute('role')).toBe('alert');
    expect(warn?.textContent).toMatch(/may risk having your Facebook account suspended/);
  });

  it('shows nothing for an ordinary campaign', () => {
    const c = createCampaign({ template: 'Hi', name: 'Promo', recipients: [] });
    c.status = 'running';
    expect(render(c).textContent).toBe('');
  });
});

describe('resumeCampaignWithWarning', () => {
  it('asks first within 24h, and does nothing if declined', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const res = await resumeCampaignWithWarning(autoPaused(60_000));
    expect(confirm).toHaveBeenCalledOnce();
    expect(String(confirm.mock.calls[0][0])).toMatch(/Facebook account suspended/);
    expect(res.success).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('resumes with the risk acknowledged once confirmed', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const res = await resumeCampaignWithWarning(autoPaused(60_000));
    expect(res.success).toBe(true);
    expect(sent).toEqual([{ type: 'RESUME_CAMPAIGN', payload: { campaignId: expect.any(String), acknowledgeRisk: true } }]);
  });

  it('does not ask after 24h', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    await resumeCampaignWithWarning(autoPaused(RESUME_RISK_WINDOW_MS + 60_000));
    expect(confirm).not.toHaveBeenCalled();
    expect(sent[0].payload.acknowledgeRisk).toBe(false);
  });

  it('asks when the background says the window applies though this copy did not know', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    reply = (m) => m.payload.acknowledgeRisk ? { success: true } : { success: false, needsRiskAck: true, error: 'risk' };
    const res = await resumeCampaignWithWarning(autoPaused(RESUME_RISK_WINDOW_MS + 60_000));
    expect(confirm).toHaveBeenCalledOnce();
    expect(res.success).toBe(true);
    expect(sent.map((m) => m.payload.acknowledgeRisk)).toEqual([false, true]);
  });
});
