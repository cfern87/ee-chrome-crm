// The failure-streak safeguard: after FAILURE_STREAK_LIMIT failed sends in a
// row a campaign pauses itself with a note; resuming within 24h carries a
// warning; an auto-resume date is the user's to set, never set by the pause.

import { describe, it, expect } from 'vitest';
import { createCampaign, mergeCampaignLists, type Campaign, type CampaignRecipient } from './campaigns';
import {
  DEFAULT_FAILURE_STREAK_LIMIT, FAILURE_STREAK_LIMIT_KEY, readFailureStreakLimit, clampFailureStreakLimit, RESUME_RISK_WINDOW_MS, consecutiveFailures, shouldAutoPause, applyAutoPause,
  clearAutoPause, resumeIsRisky, runningInRiskWindow, dueToResume,
} from './failureStreak';

type Outcome = 'sent' | 'error' | 'unread' | 'wrong-sender' | 'pending';

/** A running campaign whose recipients had these outcomes, one minute apart, in order. */
function campaign(outcomes: Outcome[], t0 = 1_000_000): Campaign {
  const c = createCampaign({
    template: 'Hi', name: 'Promo',
    recipients: outcomes.map((_, i) => ({ threadId: `t${i}`, participantName: `P${i}`, chatUrl: `https://www.facebook.com/messages/t/t${i}/` })),
  });
  c.status = 'running';
  c.recipients = c.recipients.map((r, i): CampaignRecipient => {
    const o = outcomes[i];
    const at = t0 + i * 60_000;
    if (o === 'pending') return r;
    if (o === 'sent') return { ...r, status: 'sent', sentAt: at };
    return {
      ...r, status: 'error', failedAt: at, error: 'boom',
      errorKind: o === 'unread' ? 'unread' : o === 'wrong-sender' ? 'wrong-sender' : 'no-composer',
    };
  });
  return c;
}

describe('consecutiveFailures', () => {
  it('counts failures since the last successful send', () => {
    expect(consecutiveFailures(campaign(['error', 'sent', 'error', 'error', 'pending']))).toBe(2);
    expect(consecutiveFailures(campaign(['sent', 'sent']))).toBe(0);
    expect(consecutiveFailures(campaign(['error', 'error', 'error']))).toBe(3);
  });

  it('goes by when each outcome happened, not list order', () => {
    const c = campaign(['error', 'error', 'error']);
    // The first recipient was requeued and then sent, after the other two failed.
    c.recipients[0] = { ...c.recipients[0], status: 'sent', sentAt: 9_999_999, failedAt: undefined };
    expect(consecutiveFailures(c)).toBe(0);
  });

  it("ignores skips for 'unread' and the sender guard — neither says sending is broken", () => {
    expect(consecutiveFailures(campaign(['error', 'unread', 'error', 'wrong-sender', 'error']))).toBe(3);
    expect(consecutiveFailures(campaign(['unread', 'unread', 'unread', 'unread', 'unread', 'unread']))).toBe(0);
  });

  it('only counts outcomes after failureStreakFrom', () => {
    const c = campaign(['error', 'error', 'error', 'error', 'error', 'error']);
    c.failureStreakFrom = 1_000_000 + 3 * 60_000;
    expect(consecutiveFailures(c)).toBe(2);
  });
});

describe('automatic pause', () => {
  it(`pauses after ${DEFAULT_FAILURE_STREAK_LIMIT} failures in a row by default, not before`, () => {
    expect(DEFAULT_FAILURE_STREAK_LIMIT).toBe(5);
    expect(shouldAutoPause(campaign(['sent', 'error', 'error', 'error', 'error']))).toBe(false);
    expect(shouldAutoPause(campaign(['sent', 'error', 'error', 'error', 'error', 'error']))).toBe(true);
    // Broken by a success: 4 + 1, never 5 in a row.
    expect(shouldAutoPause(campaign(['error', 'error', 'error', 'error', 'sent', 'error']))).toBe(false);
  });

  it('uses the limit from Settings', () => {
    const three = campaign(['sent', 'error', 'error', 'error']);
    expect(shouldAutoPause(three, 3)).toBe(true);
    expect(shouldAutoPause(three, 4)).toBe(false);
    const c = campaign(['error', 'error', 'error', 'pending']);
    expect(applyAutoPause(c, 2_000_000, 3)).toBe(true);
    expect(c.autoPauseNote).toMatch(/3 failed sends in a row/);
  });

  it('pauses with a note, and never sets an auto-resume date', () => {
    const c = campaign(['error', 'error', 'error', 'error', 'error', 'pending']);
    c.resumeAt = 123;
    const at = 2_000_000;
    expect(applyAutoPause(c, at)).toBe(true);
    expect(c.status).toBe('paused');
    expect(c.pausedReason).toBe('failure-streak');
    expect(c.autoPausedAt).toBe(at);
    expect(c.autoPauseNote).toMatch(/5 failed sends in a row/);
    expect(c.resumeAt).toBeUndefined();
  });

  it('leaves a campaign that is not running alone', () => {
    const c = campaign(['error', 'error', 'error', 'error', 'error']);
    c.status = 'paused';
    expect(applyAutoPause(c)).toBe(false);
    expect(c.pausedReason).toBeUndefined();
  });

  it('resuming restarts the count, so the same failures do not pause it again', () => {
    const c = campaign(['error', 'error', 'error', 'error', 'error', 'pending', 'pending']);
    applyAutoPause(c, 2_000_000);
    clearAutoPause(c, 3_000_000);
    c.status = 'running';
    expect(c.pausedReason).toBeUndefined();
    expect(c.autoPauseNote).toBeUndefined();
    expect(consecutiveFailures(c)).toBe(0);
    expect(shouldAutoPause(c)).toBe(false);
    // autoPausedAt stays, for the 24h warning.
    expect(c.autoPausedAt).toBe(2_000_000);
  });

  it('survives a cross-machine merge', () => {
    const a = campaign(['error', 'error', 'error', 'error', 'error']);
    const stale = structuredClone(a);
    stale.updatedAt = 1;
    applyAutoPause(a, 2_000_000);
    a.updatedAt = 2;
    const [m] = mergeCampaignLists([stale], [a]);
    expect(m.status).toBe('paused');
    expect(m.pausedReason).toBe('failure-streak');
    expect(m.autoPausedAt).toBe(2_000_000);
  });
});

describe('24h warning window', () => {
  const pausedAt = 10_000_000;
  const c = { autoPausedAt: pausedAt, status: 'running' as const };

  it('is risky to turn it back on within 24 hours of the automatic pause', () => {
    expect(resumeIsRisky(c, pausedAt + 60_000)).toBe(true);
    expect(resumeIsRisky(c, pausedAt + RESUME_RISK_WINDOW_MS - 1)).toBe(true);
    expect(resumeIsRisky(c, pausedAt + RESUME_RISK_WINDOW_MS)).toBe(false);
    expect(resumeIsRisky({}, pausedAt)).toBe(false);
  });

  it('keeps the warning up while it runs inside the window', () => {
    expect(runningInRiskWindow(c, pausedAt + 3_600_000)).toBe(true);
    expect(runningInRiskWindow({ ...c, status: 'paused' }, pausedAt + 3_600_000)).toBe(false);
    expect(runningInRiskWindow(c, pausedAt + RESUME_RISK_WINDOW_MS + 1)).toBe(false);
  });
});

describe('auto-resume date', () => {
  it('is due once its time comes, for a paused campaign only', () => {
    expect(dueToResume({ status: 'paused', resumeAt: 100 }, 99)).toBe(false);
    expect(dueToResume({ status: 'paused', resumeAt: 100 }, 100)).toBe(true);
    expect(dueToResume({ status: 'running', resumeAt: 100 }, 200)).toBe(false);
    expect(dueToResume({ status: 'paused' }, 200)).toBe(false);
  });
});

describe('failure limit setting', () => {
  it('reads the saved value, defaulting to 5', () => {
    expect(readFailureStreakLimit({ settings: {} } as any)).toBe(5);
    expect(readFailureStreakLimit(null)).toBe(5);
    expect(readFailureStreakLimit({ settings: { [FAILURE_STREAK_LIMIT_KEY]: 8 } } as any)).toBe(8);
  });

  it('keeps it a whole number from 1 to 100', () => {
    expect(clampFailureStreakLimit(0)).toBe(1);
    expect(clampFailureStreakLimit(-3)).toBe(1);
    expect(clampFailureStreakLimit(500)).toBe(100);
    expect(clampFailureStreakLimit(3.6)).toBe(4);
    expect(clampFailureStreakLimit('7')).toBe(5);
    expect(clampFailureStreakLimit(NaN)).toBe(5);
  });
});
