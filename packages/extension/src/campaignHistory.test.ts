// Searching and archiving campaign history.

import { describe, it, expect } from 'vitest';
import {
  campaignMatchesQuery, matchingRecipients, failedRecipients, collectUnseenFailures,
  failureReport, capLog, MAX_LOG_LINES, postedUnconfirmed, afterReloadCheck,
  type Campaign, type CampaignRecipient,
} from './campaigns';

function recipient(name: string, over: Partial<CampaignRecipient> = {}): CampaignRecipient {
  return {
    threadId: name.toLowerCase().replace(/\s+/g, ''),
    participantName: name,
    status: 'sent',
    renderedMessage: `Hi ${name.split(' ')[0]}, want to hear about the offer?`,
    attempts: 1,
    ...over,
  };
}

function campaign(over: Partial<Campaign> = {}): Campaign {
  return {
    id: 'camp_1',
    name: 'September offer',
    template: 'Hi {{firstName}}, want to hear about the offer?',
    dryRun: false,
    createdAt: 1_000,
    status: 'completed',
    recipients: [recipient('Dana Ellis'), recipient('Flavia Passos')],
    cursor: 2,
    config: { minDelayMs: 0, maxDelayMs: 0, batchSize: 5, batchJitter: 0, pauseMinMs: 0, pauseMaxMs: 0 },
    batches: [],
    sentSinceBatchPause: 0,
    currentBatchTarget: 5,
    ...over,
  };
}

describe('campaignMatchesQuery', () => {
  it('matches everything on an empty query', () => {
    expect(campaignMatchesQuery(campaign(), '   ')).toBe(true);
  });

  it('matches the campaign name', () => {
    expect(campaignMatchesQuery(campaign(), 'september')).toBe(true);
  });

  it('matches the template text', () => {
    expect(campaignMatchesQuery(campaign(), 'hear about')).toBe(true);
  });

  it('matches a recipient name', () => {
    expect(campaignMatchesQuery(campaign(), 'flavia')).toBe(true);
  });

  it('matches the exact message a recipient was sent', () => {
    const c = campaign({
      recipients: [recipient('Dana Ellis', { renderedMessage: 'Hi Dana, the webinar is Thursday.' })],
    });
    expect(campaignMatchesQuery(c, 'webinar')).toBe(true);
  });

  it('matches the error a send failed with', () => {
    const c = campaign({
      recipients: [recipient('Dana Ellis', { status: 'error', error: "Couldn't send — thread unavailable" })],
    });
    expect(campaignMatchesQuery(c, 'unavailable')).toBe(true);
  });

  it('does not match unrelated text', () => {
    expect(campaignMatchesQuery(campaign(), 'kangaroo')).toBe(false);
  });

  it('requires every term', () => {
    expect(campaignMatchesQuery(campaign(), 'september dana')).toBe(true);
    expect(campaignMatchesQuery(campaign(), 'september kangaroo')).toBe(false);
  });

  // Terms not satisfied by the campaign's own text must all land on the SAME
  // person, or "dana thursday" would match a campaign where Dana exists and,
  // separately, somebody else was told about Thursday.
  it('requires unmatched terms to land on one recipient', () => {
    const c = campaign({
      recipients: [
        recipient('Dana Ellis', { renderedMessage: 'Hi Dana, the webinar is Thursday.' }),
        recipient('Kai Burns', { renderedMessage: 'Hi Kai, the workshop is Monday.' }),
      ],
    });
    expect(campaignMatchesQuery(c, 'dana thursday')).toBe(true);
    expect(campaignMatchesQuery(c, 'dana monday')).toBe(false);
  });
});

describe('matchingRecipients', () => {
  it('returns everyone when the campaign itself matched', () => {
    expect(matchingRecipients(campaign(), 'september')).toHaveLength(2);
  });

  it('narrows to the rows that matched', () => {
    const rows = matchingRecipients(campaign(), 'flavia');
    expect(rows.map((r) => r.participantName)).toEqual(['Flavia Passos']);
  });

  it('returns everyone on an empty query', () => {
    expect(matchingRecipients(campaign(), '')).toHaveLength(2);
  });
});

describe('failedRecipients', () => {
  it('picks out the failed sends', () => {
    const c = campaign({
      recipients: [
        recipient('Dana Ellis'),
        recipient('Kai Burns', { status: 'error', error: 'no composer' }),
        recipient('Jay Vics', { status: 'error', errorKind: 'unread', error: 'Skipped — unread' }),
      ],
    });
    expect(failedRecipients(c).map((r) => r.participantName)).toEqual(['Kai Burns', 'Jay Vics']);
  });
});

describe('collectUnseenFailures with archiving', () => {
  const failing = campaign({
    recipients: [recipient('Kai Burns', { status: 'error', error: 'no composer', failedAt: 9_000 })],
  });

  it('reports a failure from a live campaign', () => {
    expect(collectUnseenFailures([failing], 0)).toHaveLength(1);
  });

  // Filing a campaign away has to silence its banner too, or archiving it
  // would leave the notice on screen with no way to make it stop.
  it('stays quiet about an archived campaign', () => {
    expect(collectUnseenFailures([{ ...failing, archived: true }], 0)).toHaveLength(0);
  });
});

describe('collectUnseenFailures once the message gets through later', () => {
  const failing = campaign({
    recipients: [
      recipient('Kai Burns', { status: 'error', error: 'no composer', failedAt: 9_000 }),
      recipient('Jay Vics', { status: 'error', error: 'no composer', failedAt: 9_000 }),
    ],
  });

  it('drops a failure a resend sent, keeping the ones still failing', () => {
    const resend = campaign({
      id: 'camp_2', resendOf: 'camp_1', createdAt: 10_000,
      recipients: [recipient('Kai Burns', { sentAt: 11_000 }), recipient('Jay Vics', { status: 'error', failedAt: 11_000 })],
    });
    const left = collectUnseenFailures([failing, resend], 0);
    expect(left.map((f) => [f.campaignId, f.participantName])).toEqual([['camp_2', 'Jay Vics'], ['camp_1', 'Jay Vics']]);
  });

  it("drops a failure the action's next run sent", () => {
    const run1 = { ...failing, automationId: 'auto_1' };
    const run2 = campaign({ id: 'camp_3', automationId: 'auto_1', createdAt: 10_000, recipients: [recipient('Kai Burns', { sentAt: 11_000 })] });
    expect(collectUnseenFailures([run1, run2], 0).map((f) => f.participantName)).toEqual(['Jay Vics']);
  });

  it('still counts a send from an archived resend', () => {
    const resend = campaign({ id: 'camp_2', resendOf: 'camp_1', archived: true, recipients: [recipient('Kai Burns', { sentAt: 11_000 })] });
    expect(collectUnseenFailures([failing, resend], 0).map((f) => f.participantName)).toEqual(['Jay Vics']);
  });

  it('keeps the failure when a different campaign reached the same person', () => {
    const other = campaign({ id: 'camp_9', recipients: [recipient('Kai Burns', { sentAt: 11_000 })] });
    expect(collectUnseenFailures([failing, other], 0)).toHaveLength(2);
  });

  it('keeps a failure that came after the last send', () => {
    const resend = campaign({ id: 'camp_2', resendOf: 'camp_1', recipients: [recipient('Kai Burns', { sentAt: 8_000 })] });
    expect(collectUnseenFailures([failing, resend], 0)).toHaveLength(2);
  });
});

describe('collectUnseenFailures per workspace', () => {
  const failing = campaign({
    recipients: [recipient('Kai Burns', { status: 'error', error: 'no composer', failedAt: 9_000 })],
  });

  it('shows a workspace only the failures of campaigns started in it', () => {
    const team = { ...failing, id: 'c-team', workspace: 'team-1' };
    expect(collectUnseenFailures([team], 0, new Set(), 'team-1')).toHaveLength(1);
    expect(collectUnseenFailures([team], 0, new Set(), 'team-2')).toHaveLength(0);
    expect(collectUnseenFailures([team], 0, new Set(), 'personal')).toHaveLength(0);
  });

  it('counts campaigns from before workspaces were recorded as Personal', () => {
    expect(collectUnseenFailures([failing], 0, new Set(), 'personal')).toHaveLength(1);
    expect(collectUnseenFailures([failing], 0, new Set(), 'team-1')).toHaveLength(0);
  });
});

describe('failureReport', () => {
  const failing = (name: string, first: string | null, error: string) => recipient(name, {
    status: 'error',
    error,
    errorKind: 'unconfirmed',
    log: [
      '[t] navigating to https://www.facebook.com/messages/t/1/',
      ...(first ? [`[t] first attempt did not confirm as sent: ${first}`] : []),
      '[t] recovery: opening profile https://facebook.com/x',
    ],
  });

  it('tallies final and first-attempt errors and includes every log line', () => {
    const c = campaign({
      recipients: [
        recipient('Dana Ellis', { sentAt: 5 }),
        failing('Flavia Passos', 'Could not confirm message was delivered', 'Drawer X'),
        failing('Gus Hale', 'Could not confirm message was delivered', 'Drawer X'),
        failing('Ivy Moss', null, 'Message composer not found'),
      ],
    });
    const text = failureReport(c, (id) => (id === 'gushale' ? 'https://facebook.com/gus' : undefined));
    expect(text).toContain('Totals: 1 sent · 3 failed');
    expect(text).toContain('2 × [unconfirmed] Drawer X');
    expect(text).toContain('2 × Could not confirm message was delivered');
    expect(text).toContain('1 × (no recovery — first attempt was final)');
    expect(text).toContain('profileUrl: https://facebook.com/gus');
    expect(text.match(/recovery: opening profile/g)).toHaveLength(3);
  });
});

describe('capLog', () => {
  it('keeps the head (first attempt) and the tail (outcome) of a long log', () => {
    const log = Array.from({ length: 250 }, (_, i) => `line ${i}`);
    const capped = capLog(log);
    expect(capped).toHaveLength(MAX_LOG_LINES);
    expect(capped[0]).toBe('line 0');
    expect(capped[capped.length - 1]).toBe('line 249');
    expect(capped.some((l) => l.includes('omitted'))).toBe(true);
  });

  it('leaves a short log alone', () => {
    expect(capLog(['a', 'b'])).toEqual(['a', 'b']);
  });
});

describe('postedUnconfirmed', () => {
  it('stops retries once a bubble posted without a readable verdict', () => {
    expect(postedUnconfirmed({ ok: false, deliveryStatus: 'unknown' })).toBe(true);
    expect(postedUnconfirmed({ ok: false, deliveryStatus: 'pending' })).toBe(true);
  });

  it('still allows recovery when nothing posted or Facebook said it failed', () => {
    expect(postedUnconfirmed({ ok: false })).toBe(false);
    expect(postedUnconfirmed({ ok: false, deliveryStatus: 'failed' })).toBe(false);
    expect(postedUnconfirmed({ ok: true, deliveryStatus: 'sent' })).toBe(false);
  });
});

describe('afterReloadCheck', () => {
  const posted = { ok: false, error: 'Message was not confirmed as sent (status: unknown)', failureKind: 'unconfirmed' as const, deliveryStatus: 'unknown' };

  it('turns a posted message into a success when the reloaded chat shows Sent', () => {
    expect(afterReloadCheck(posted, 'sent')).toEqual({ ok: true, deliveryStatus: 'sent' });
  });

  it("treats Couldn't send after reload like any other Couldn't send, so recovery can run", () => {
    const r = afterReloadCheck(posted, 'failed');
    expect(r).toMatchObject({ ok: false, failureKind: 'not-delivered', deliveryStatus: 'failed' });
    expect(postedUnconfirmed(r)).toBe(false);
  });

  it('leaves the attempt alone when the reload still shows nothing, so nothing is resent', () => {
    const r = afterReloadCheck(posted, 'unknown');
    expect(r).toBe(posted);
    expect(postedUnconfirmed(r)).toBe(true);
  });
});
