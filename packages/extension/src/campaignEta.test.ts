// Finish-time estimates for the shared send queue.

import { describe, it, expect } from 'vitest';
import {
  estimateCompletion, createCampaign, defaultQueueState, EST_SEND_MS,
  type Campaign, type QueueState,
} from './campaigns';

const NOW = 1_000_000;
const GAP = 60_000;

function camp(id: string, n: number, startedAt: number, over: Partial<Campaign['config']> = {}): Campaign {
  const c = createCampaign({
    template: 'hi',
    recipients: Array.from({ length: n }, (_, i) => ({ threadId: `${id}${i}`, participantName: `P${i}` })),
    config: { minDelayMs: GAP, maxDelayMs: GAP, batchSize: 100, pauseMinMs: 0, pauseMaxMs: 0, ...over },
  });
  return { ...c, id, startedAt };
}

function queue(over: Partial<QueueState> = {}): QueueState {
  return { ...defaultQueueState(), currentBatchTarget: 100, nextSendAt: NOW, ...over };
}

describe('estimateCompletion', () => {
  it('one at a time: the second campaign waits for the first to drain', () => {
    const est = estimateCompletion([camp('a', 3, 1), camp('b', 3, 2)], queue({ mode: 'sequential' }), NOW);
    expect(est.byCampaign.a).toBe(NOW + 3 * EST_SEND_MS + 2 * GAP);
    expect(est.byCampaign.b).toBe(NOW + 6 * EST_SEND_MS + 5 * GAP);
    expect(est.queueDoneAt).toBe(est.byCampaign.b);
  });

  it('interleave: campaigns share the clock round-robin', () => {
    const est = estimateCompletion([camp('a', 3, 1), camp('b', 3, 2)], queue({ mode: 'interleave' }), NOW);
    // a b a b a b — a's last send is the fifth overall.
    expect(est.byCampaign.a).toBe(NOW + 5 * EST_SEND_MS + 4 * GAP);
    expect(est.byCampaign.b).toBe(NOW + 6 * EST_SEND_MS + 5 * GAP);
  });

  it('interleave picks up after the round-robin cursor', () => {
    const est = estimateCompletion([camp('a', 1, 1), camp('b', 1, 2)], queue({ mode: 'interleave', lastCampaignId: 'a' }), NOW);
    expect(est.byCampaign.b).toBe(NOW + EST_SEND_MS);
    expect(est.byCampaign.a).toBe(NOW + 2 * EST_SEND_MS + GAP);
  });

  it('counts the batch pause against the shared counter', () => {
    const c = camp('a', 3, 1, { batchSize: 2, pauseMinMs: 600_000, pauseMaxMs: 600_000 });
    const est = estimateCompletion([c], queue({ currentBatchTarget: 2 }), NOW);
    expect(est.byCampaign.a).toBe(NOW + 3 * EST_SEND_MS + GAP + 600_000);
  });

  it('waits out a scheduled send or batch pause before starting', () => {
    const est = estimateCompletion([camp('a', 1, 1)], queue({ nextSendAt: NOW + 120_000 }), NOW);
    expect(est.byCampaign.a).toBe(NOW + 120_000 + EST_SEND_MS);
  });

  it('skips paused campaigns and flags a paused queue as "once resumed"', () => {
    const paused = { ...camp('p', 5, 0), status: 'paused' as const };
    const est = estimateCompletion([paused, camp('a', 1, 1)], queue({ paused: true }), NOW);
    expect(est.byCampaign.p).toBeUndefined();
    expect(est.byCampaign.a).toBe(NOW + EST_SEND_MS);
    expect(est.assumesResume).toBe(true);
  });

  it('includes a not-yet-created campaign behind the live ones', () => {
    const draft = camp('draft', 2, NOW);
    const est = estimateCompletion([camp('a', 2, 1)], queue({ mode: 'sequential' }), NOW, { extra: draft });
    expect(est.byCampaign.draft).toBe(NOW + 4 * EST_SEND_MS + 3 * GAP);
  });

  it('uses the given pace instead of each campaign stored config', () => {
    const settings = { minDelayMs: 5 * GAP, maxDelayMs: 5 * GAP, batchSize: 100, batchJitter: 0, pauseMinMs: 0, pauseMaxMs: 0 };
    const est = estimateCompletion([camp('a', 3, 1)], queue(), NOW, { paceFor: () => settings });
    expect(est.byCampaign.a).toBe(NOW + 3 * EST_SEND_MS + 2 * 5 * GAP);
  });

  it('only counts recipients still waiting', () => {
    const c = camp('a', 3, 1);
    c.recipients[0].status = 'sent';
    c.recipients[1].status = 'error';
    c.cursor = 2;
    const est = estimateCompletion([c], queue(), NOW);
    expect(est.byCampaign.a).toBe(NOW + EST_SEND_MS);
  });
});

describe('effectivePace', () => {
  it('follows Settings unless the campaign overrode its pace', async () => {
    const { effectivePace } = await import('./pace');
    const settings = { minDelayMs: 1, maxDelayMs: 2, batchSize: 3, batchJitter: 0, pauseMinMs: 4, pauseMaxMs: 5 };
    const c = camp('a', 1, 1);
    expect(effectivePace(c, settings)).toBe(settings);
    expect(effectivePace({ ...c, paceOverride: true }, settings)).toBe(c.config);
    expect(effectivePace(c, undefined)).toBe(c.config);
  });

  it('createCampaign records an override only when asked', () => {
    expect(createCampaign({ template: 'x', recipients: [] }).paceOverride).toBeUndefined();
    expect(createCampaign({ template: 'x', recipients: [], paceOverride: true }).paceOverride).toBe(true);
  });
});
