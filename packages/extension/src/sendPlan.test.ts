// The send plan: stages, shares and order (docs/CAMPAIGN_SEND_PLAN.md).

import { describe, it, expect } from 'vitest';
import {
  choosePlan, effectivePlan, derivedMode, materialize, moveCampaign, shiftCampaign, removeStage,
  sendNext, placeNew, setShare, sanitizePlan, slotOf, clampShare, MAX_SHARE,
  type PlanEntry, type SendStage, type SendPlan,
} from './sendPlan';
import {
  createCampaign, defaultQueueState, estimateCompletion, pickNext, planHold, mergeQueueStates,
  firstLiveStageIndex, EST_SEND_MS, type Campaign, type QueueState,
} from './campaigns';

const st = (id: string, mix: SendStage['mix'] = 'share', holdOnPause = true): SendStage => ({ id, name: id, mix, holdOnPause });
const e = (id: string, stageIndex: number, over: Partial<PlanEntry> = {}): PlanEntry => ({
  id, stageIndex, share: 1, startedAt: 0, runnable: true, holds: false, ...over,
});

/** Run choosePlan n times the way the sender does, draining nothing. */
function run(stages: SendStage[], entries: PlanEntry[], n: number): string {
  let credits: Record<string, number> = {};
  let last: string | undefined;
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const c = choosePlan(stages, entries, credits, last);
    if (!c || c.kind !== 'send') break;
    credits = c.credits; last = c.id; out.push(c.id);
  }
  return out.join('');
}

describe('choosePlan', () => {
  it('2× share sends two for every one, spread out', () => {
    expect(run([st('s')], [e('A', 0, { share: 2 }), e('B', 0)], 9)).toBe('ABAABAABA');
  });

  it('3:1 and 1:1:2 keep their proportions', () => {
    const s = run([st('s')], [e('A', 0, { share: 3 }), e('B', 0)], 8);
    expect(s.split('A').length - 1).toBe(6);
    const t = run([st('s')], [e('A', 0, { startedAt: 1 }), e('B', 0, { startedAt: 2 }), e('C', 0, { share: 2, startedAt: 3 })], 8);
    expect([...t].filter((x) => x === 'C').length).toBe(4);
  });

  it('equal shares are the old round-robin, continuing after the last sender', () => {
    const entries = [e('A', 0, { startedAt: 1 }), e('B', 0, { startedAt: 2 }), e('C', 0, { startedAt: 3 })];
    expect(run([st('s')], entries, 6)).toBe('ABCABC');
    const c = choosePlan([st('s')], entries, {}, 'A');
    expect(c && c.kind === 'send' && c.id).toBe('B');
  });

  it('a later stage waits until the earlier one has nothing to send', () => {
    const stages = [st('one'), st('two')];
    expect(run(stages, [e('A', 0), e('B', 0), e('C', 1)], 4)).toBe('ABAB');
    expect(run(stages, [e('A', 0, { runnable: false }), e('C', 1)], 2)).toBe('CC');
  });

  it('holds later stages while a campaign in it is paused — unless told not to', () => {
    const entries = [e('A', 0, { runnable: false, holds: true }), e('C', 1)];
    expect(choosePlan([st('one'), st('two')], entries)).toEqual({ kind: 'wait', stageIndex: 0, waitingOn: 'A' });
    expect(run([st('one', 'share', false), st('two')], entries, 1)).toBe('C');
  });

  it('a pause in the last stage holds nothing', () => {
    expect(choosePlan([st('one')], [e('A', 0, { runnable: false, holds: true })])).toBeNull();
  });

  it('a running campaign beside the paused one keeps its stage sending', () => {
    expect(run([st('one'), st('two')], [e('A', 0, { runnable: false, holds: true }), e('B', 0), e('C', 1)], 2)).toBe('BB');
  });

  it('in order: rank first, then start time', () => {
    const entries = [e('A', 0, { startedAt: 1 }), e('B', 0, { startedAt: 2, rank: 0 }), e('C', 0, { startedAt: 3, rank: 1 })];
    expect(run([st('s', 'ordered')], entries, 2)).toBe('BB');
    expect(run([st('s', 'ordered')], [entries[0], { ...entries[1], runnable: false }, entries[2]], 1)).toBe('C');
  });

  it('a campaign landing in an earlier stage preempts', () => {
    const stages = [st('top'), st('rest')];
    expect(run(stages, [e('X', 0), e('A', 1)], 2)).toBe('XX');
  });
});

describe('plan model', () => {
  it('no plan = one stage from the old mode', () => {
    expect(effectivePlan(undefined, 'sequential').stages[0].mix).toBe('ordered');
    expect(effectivePlan(undefined, 'interleave').stages[0].mix).toBe('share');
    expect(derivedMode({ stages: [st('a', 'ordered'), st('b')], placement: {} })).toBe('sequential');
  });

  it('an unplaced campaign, or one whose stage is gone, sits in the last stage', () => {
    const plan: SendPlan = { stages: [st('a'), st('b')], placement: { x: { stageId: 'gone', share: 3 } } };
    expect(slotOf(plan, 'x')).toMatchObject({ stageIndex: 1, share: 3, placed: false });
    expect(slotOf(plan, 'y')).toMatchObject({ stageIndex: 1, share: 1 });
  });

  it('materialize ranks live campaigns in their running order and drops unknown ones', () => {
    const plan = materialize({ stages: [st('a')], placement: { old: { stageId: 'a', share: 1 } } }, 'interleave', [
      { id: 'p', startedAt: 2, live: true }, { id: 'q', startedAt: 1, live: true }, { id: 'done', startedAt: 0, live: false },
    ]);
    expect(plan.placement.q.rank).toBe(0);
    expect(plan.placement.p.rank).toBe(1);
    expect(plan.placement.old).toBeUndefined();
    expect(plan.placement.done).toBeUndefined();
  });

  it('move, shift, remove and Send next', () => {
    let plan = materialize({ stages: [st('a'), st('b')], placement: { x: { stageId: 'a', share: 2 } } }, 'interleave', [
      { id: 'x', startedAt: 1, live: true }, { id: 'y', startedAt: 2, live: true }, { id: 'z', startedAt: 3, live: true },
    ]);
    // y and z were unplaced → last stage.
    expect(plan.placement.y).toMatchObject({ stageId: 'b', rank: 0 });
    plan = moveCampaign(plan, 'z', 'a', 'x');
    expect(plan.placement.z).toMatchObject({ stageId: 'a', rank: 0 });
    expect(plan.placement.x).toMatchObject({ rank: 1, share: 2 });
    plan = shiftCampaign(plan, 'x', -1);
    expect(plan.placement.x.rank).toBe(0);
    plan = sendNext(plan, 'y', st('hot'), 0);
    expect(plan.stages.map((s) => s.id)).toEqual(['hot', 'a', 'b']);
    expect(plan.placement.y.stageId).toBe('hot');
    plan = removeStage(plan, 'hot');
    expect(plan.placement.y.stageId).toBe('a');
    expect(removeStage({ stages: [st('only')], placement: {} }, 'only').stages).toHaveLength(1);
  });

  it('placeNew: after everything, a chosen stage, or Send next above live stages', () => {
    const base: SendPlan = { stages: [st('done'), st('a'), st('b')], placement: {} };
    expect(placeNew(base, 'n', { where: 'after', share: 3 }, 1).placement.n).toMatchObject({ stageId: 'b', share: 3 });
    expect(placeNew(base, 'n', { where: 'stage', stageId: 'a' }, 1).placement.n.stageId).toBe('a');
    const next = placeNew(base, 'n', { where: 'next' }, 1);
    expect(next.stages[0].id).toBe('done');
    expect(next.placement.n.stageId).toBe(next.stages[1].id);
  });

  it('shares stay within 1…10', () => {
    expect(clampShare(0)).toBe(1);
    expect(clampShare(99)).toBe(MAX_SHARE);
    expect(clampShare('x')).toBe(1);
    const plan: SendPlan = { stages: [st('a')], placement: { x: { stageId: 'a', share: 1 } } };
    expect(setShare(plan, 'x', 12).placement.x.share).toBe(10);
  });

  it('sanitizePlan keeps only what it understands', () => {
    const p = sanitizePlan({
      stages: [{ id: 'a', name: '  Launch ', mix: 'weird' }, { id: 'a' }, { id: 'b', mix: 'ordered', holdOnPause: false }, 7],
      placement: { x: { stageId: 'a', share: 50, rank: 2 }, y: { stageId: 'nope', share: 1 }, z: 'bad' },
    })!;
    expect(p.stages).toEqual([
      { id: 'a', name: 'Launch', mix: 'share', holdOnPause: true },
      { id: 'b', name: 'Stage 2', mix: 'ordered', holdOnPause: false },
    ]);
    expect(p.placement).toEqual({ x: { stageId: 'a', share: 10, rank: 2 } });
    expect(sanitizePlan(null)).toBeNull();
    expect(sanitizePlan({ stages: 'x' })).toBeNull();
  });
});

// ---- through the real queue code ----

const NOW = 1_000_000;
const GAP = 60_000;
function camp(id: string, n: number, startedAt: number): Campaign {
  const c = createCampaign({
    template: 'hi',
    recipients: Array.from({ length: n }, (_, i) => ({ threadId: `${id}${i}`, participantName: `P${i}` })),
    config: { minDelayMs: GAP, maxDelayMs: GAP, batchSize: 100, pauseMinMs: 0, pauseMaxMs: 0 },
  });
  return { ...c, id, startedAt };
}
const queue = (over: Partial<QueueState> = {}): QueueState => ({ ...defaultQueueState(), currentBatchTarget: 100, nextSendAt: NOW, ...over });

describe('queue with a send plan', () => {
  it('pickNext follows shares and hands back credits to claim', () => {
    const plan: SendPlan = { stages: [st('s')], placement: { a: { stageId: 's', share: 2 }, b: { stageId: 's', share: 1 } } };
    const all = [camp('a', 9, 1), camp('b', 9, 2)];
    let q = queue({ plan });
    const seq: string[] = [];
    for (let i = 0; i < 6; i++) {
      const p = pickNext(all, q, NOW)!;
      seq.push(p.campaign.id);
      q = { ...q, credits: p.credits, lastCampaignId: p.campaign.id };
    }
    expect(seq.join('')).toBe('abaaba');
  });

  it('estimate replays the same order, and the Next-up list matches the sender', () => {
    const plan: SendPlan = { stages: [st('s')], placement: { a: { stageId: 's', share: 2 }, b: { stageId: 's', share: 1 } } };
    const est = estimateCompletion([camp('a', 4, 1), camp('b', 2, 2)], queue({ plan }), NOW);
    expect(est.upcoming.map((u) => u.campaignId).join('')).toBe('abaaba');
    expect(est.firstAt.b).toBe(NOW + EST_SEND_MS + GAP);
    expect(est.byCampaign.b).toBe(NOW + 5 * EST_SEND_MS + 4 * GAP); // its last is the 5th of abaaba
  });

  it('stage 2 starts when stage 1 is done', () => {
    const plan: SendPlan = { stages: [st('one'), st('two')], placement: { a: { stageId: 'one', share: 1 }, b: { stageId: 'one', share: 1 }, c: { stageId: 'two', share: 1 } } };
    const est = estimateCompletion([camp('a', 2, 1), camp('b', 2, 2), camp('c', 2, 0)], queue({ plan }), NOW);
    expect(est.upcoming.map((u) => u.campaignId).join('')).toBe('ababcc');
    expect(est.firstAt.c).toBe(NOW + 4 * (EST_SEND_MS + GAP));
  });

  it('a paused campaign holds the next stage in the sender and the estimate', () => {
    const plan: SendPlan = { stages: [st('one'), st('two')], placement: { a: { stageId: 'one', share: 1 }, c: { stageId: 'two', share: 1 } } };
    const all = [{ ...camp('a', 2, 1), status: 'paused' as const }, camp('c', 2, 2)];
    expect(pickNext(all, queue({ plan }), NOW)).toBeNull();
    expect(planHold(all, queue({ plan }), NOW)).toEqual({ stageId: 'one', campaignId: 'a' });
    const est = estimateCompletion(all, queue({ plan }), NOW);
    expect(est.held).toEqual({ stageId: 'one', campaignId: 'a' });
    expect(est.byCampaign.c).toBeUndefined();
    const let_go = { ...plan, stages: [st('one', 'share', false), st('two')] };
    expect(pickNext(all, queue({ plan: let_go }), NOW)?.campaign.id).toBe('c');
  });

  it('a campaign past its stop time does not hold anything', () => {
    const plan: SendPlan = { stages: [st('one'), st('two')], placement: { a: { stageId: 'one', share: 1 }, c: { stageId: 'two', share: 1 } } };
    const all = [{ ...camp('a', 2, 1), status: 'paused' as const, stopAt: NOW - 1 }, camp('c', 2, 2)];
    expect(pickNext(all, queue({ plan }), NOW)?.campaign.id).toBe('c');
  });

  it('firstLiveStageIndex skips finished stages', () => {
    const plan: SendPlan = { stages: [st('done'), st('live')], placement: { old: { stageId: 'done', share: 1 }, a: { stageId: 'live', share: 1 } } };
    const finished = { ...camp('old', 1, 0), status: 'completed' as const };
    expect(firstLiveStageIndex(plan, [finished, camp('a', 1, 1)])).toBe(1);
  });

  it('merge: the plan travels with control, credits with pacing', () => {
    const plan: SendPlan = { stages: [st('x')], placement: {} };
    const user: QueueState = { ...queue(), plan, controlUpdatedAt: 20, pacingUpdatedAt: 1, credits: { a: 9 }, ownerDeviceId: 'laptop' };
    const sender: QueueState = { ...queue(), controlUpdatedAt: 10, pacingUpdatedAt: 30, credits: { a: -1 }, ownerDeviceId: 'desk' };
    const m = mergeQueueStates(user, sender, 'desk');
    expect(m.plan).toEqual(plan);
    expect(m.credits).toEqual({ a: -1 });
    expect(mergeQueueStates(sender, user, 'desk')).toEqual(m);
  });
});
