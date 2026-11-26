// Campaign stop times ("stop sending at"): the sender never starts a send for a
// campaign past its stop time, the sweep ends it, and the estimate says how
// many won't make it.

import { describe, it, expect } from 'vitest';
import {
  createCampaign, defaultQueueState, estimateCompletion, expireCampaign, notSentCount,
  pastStopAt, pickNext, runnableCampaigns, stampCampaigns, EST_SEND_MS,
  type Campaign, type QueueState,
} from './campaigns';

const NOW = 1_000_000;
const GAP = 60_000;

function camp(id: string, n: number, startedAt: number, stopAt?: number): Campaign {
  const c = createCampaign({
    template: 'hi',
    recipients: Array.from({ length: n }, (_, i) => ({ threadId: `${id}${i}`, participantName: `P${i}` })),
    config: { minDelayMs: GAP, maxDelayMs: GAP, batchSize: 100, pauseMinMs: 0, pauseMaxMs: 0 },
    ...(stopAt ? { stopAt } : {}),
  });
  return { ...c, id, startedAt };
}

function queue(over: Partial<QueueState> = {}): QueueState {
  return { ...defaultQueueState(), currentBatchTarget: 100, nextSendAt: NOW, ...over };
}

describe('stop time', () => {
  it('is stored at creation, and only when given', () => {
    expect(camp('a', 1, 1, NOW + 5).stopAt).toBe(NOW + 5);
    expect('stopAt' in camp('b', 1, 1)).toBe(false);
  });

  it('pastStopAt is inclusive of the stop moment', () => {
    const c = camp('a', 1, 1, NOW);
    expect(pastStopAt(c, NOW - 1)).toBe(false);
    expect(pastStopAt(c, NOW)).toBe(true);
    expect(pastStopAt(camp('b', 1, 1), NOW * 10)).toBe(false);
  });

  it('a campaign past its stop time is never picked, even before it is swept', () => {
    const late = camp('a', 3, 1, NOW - 1);
    const other = camp('b', 3, 2);
    expect(runnableCampaigns([late, other], NOW).map((c) => c.id)).toEqual(['b']);
    expect(pickNext([late, other], queue({ mode: 'sequential' }), NOW)?.campaign.id).toBe('b');
    expect(pickNext([late], queue(), NOW)).toBeNull();
    // Before the stop time it is picked as usual.
    expect(pickNext([late], queue(), NOW - 10)?.campaign.id).toBe('a');
  });

  it('expireCampaign ends it, keeps pending as not sent, parks an interrupted send', () => {
    const c = camp('a', 4, 1, NOW);
    c.recipients[0].status = 'sent';
    c.recipients[1].status = 'sending';
    expect(expireCampaign(c, NOW - 1)).toBe(false);
    expect(c.status).toBe('running');

    expect(expireCampaign(c, NOW)).toBe(true);
    expect(c.status).toBe('cancelled');
    expect(c.stoppedAtDeadline).toBe(true);
    expect(c.completedAt).toBe(NOW);
    expect(c.recipients.map((r) => r.status)).toEqual(['sent', 'error', 'pending', 'pending']);
    expect(c.recipients[1].errorKind).toBe('unconfirmed');
    expect(notSentCount(c)).toBe(2);
    // Idempotent.
    expect(expireCampaign(c, NOW + 1)).toBe(false);
  });

  it('expires a paused campaign too, but never a finished one', () => {
    const p = { ...camp('a', 2, 1, NOW), status: 'paused' as const };
    expect(expireCampaign(p, NOW)).toBe(true);
    const done = { ...camp('b', 2, 1, NOW), status: 'completed' as const };
    expect(expireCampaign(done, NOW)).toBe(false);
  });

  it('a stop time change is a campaign-level change, so it wins a merge', () => {
    const before = camp('a', 1, 1);
    const [prev] = stampCampaigns([], [before], 100);
    const [next] = stampCampaigns([prev], [{ ...prev, stopAt: NOW }], 200);
    expect(next.updatedAt).toBe(200);
  });
});

describe('estimateCompletion with a stop time', () => {
  it('counts the sends that would start after the stop time as cut off', () => {
    // Sends start at NOW, NOW+S+G, NOW+2(S+G)… Stop just after the second starts.
    const stopAt = NOW + (EST_SEND_MS + GAP) + 1;
    const est = estimateCompletion([camp('a', 5, 1, stopAt)], queue(), NOW);
    expect(est.cutOff.a).toBe(3);
    expect(est.byCampaign.a).toBeUndefined(); // never drains
    expect(est.queueDoneAt).toBe(NOW + 2 * EST_SEND_MS + GAP);
  });

  it('a cut-off campaign hands its turns to the rest of the queue', () => {
    const stopAt = NOW + 1; // only a's first send starts in time
    const est = estimateCompletion([camp('a', 3, 1, stopAt), camp('b', 2, 2)], queue({ mode: 'interleave' }), NOW);
    expect(est.cutOff.a).toBe(2);
    // a b b: b's last send is the third overall.
    expect(est.byCampaign.b).toBe(NOW + 3 * EST_SEND_MS + 2 * GAP);
  });

  it('already past its stop time: everything pending is cut', () => {
    const est = estimateCompletion([camp('a', 3, 1, NOW - 1)], queue(), NOW);
    expect(est.cutOff.a).toBe(3);
    expect(est.queueDoneAt).toBeUndefined();
  });

  it('a stop time that leaves room changes nothing', () => {
    const plain = estimateCompletion([camp('a', 3, 1)], queue(), NOW);
    const roomy = estimateCompletion([camp('a', 3, 1, NOW + 10 * 3600_000)], queue(), NOW);
    expect(roomy.byCampaign.a).toBe(plain.byCampaign.a);
    expect(roomy.cutOff).toEqual({});
  });
});
