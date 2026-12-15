// Contact protection (contactPolicy.ts): campaigns don't talk over a reply.
// Test plan: docs/CONTACT_PROTECTION.md. Layers 1–3 here (policy, queue,
// scenarios); the UI is in contactProtection.test.tsx.

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_TOUCH_POLICY, TOUCH_POLICY_KEY, HOLD_RECHECK_MS, GIVE_UP_ERROR,
  readTouchPolicy, normalizeTouchPolicy, evaluateHold, wantTurnCheck, shouldGiveUp, activeHold, heldCount,
  contactFacts, lastAutoSends, applyHolds, nextHoldWake, chatTurnHold, holdLabel, protectionSummary,
  sendAnyway, dropHeld, waitingOnYou, replyTaskTitle, composerOverlap,
  type TouchPolicy, type ContactFacts, type HoldInput, type PolicyContext, type RecipientHold,
} from './contactPolicy';
import {
  createCampaign, pickNext, defaultQueueState, nextSendableIndex, nextRecipientIndex, cursorAfter, summarize, queueDepth,
  notSentCount, mergeCampaignLists, estimateCompletion, collectUnseenFailures, sendableCampaigns,
  type Campaign, type CampaignRecipient,
} from './campaigns';
import { consecutiveFailures } from './failureStreak';
import type { Conversation } from './storage';

const H = 60 * 60 * 1000;
const D = 24 * H;
const NOW = 1_800_000_000_000;
const P = DEFAULT_TOUCH_POLICY;

function input(facts: ContactFacts, extra: Partial<HoldInput> = {}): HoldInput {
  return { policy: P, now: NOW, facts, ...extra };
}

function conv(id: string, extra: Partial<Conversation> = {}): Conversation {
  return {
    id, participantName: `Name ${id}`, participantId: id, lastMessage: '', lastMessageTime: 0,
    tags: [], archived: false, createdAt: 0, updatedAt: 0, ...extra,
  } as Conversation;
}

function campaign(name: string, ids: string[], extra: Partial<Campaign> = {}): Campaign {
  const c = createCampaign({
    template: `Hi from ${name}`, name,
    recipients: ids.map((id) => ({ threadId: id, participantName: `Name ${id}`, chatUrl: `https://www.facebook.com/messages/t/${id}/` })),
  });
  Object.assign(c, { status: 'running', startedAt: NOW - D }, extra);
  return c;
}

function ctxOf(contacts: Conversation[], policy: TouchPolicy = P): PolicyContext {
  const by = new Map(contacts.map((c) => [c.id, c]));
  return { policy, contact: (id) => by.get(id) };
}

const sent = (r: CampaignRecipient, at: number) => Object.assign(r, { status: 'sent', sentAt: at });

// =============================================================================
// 1. Policy
// =============================================================================

describe('settings', () => {
  it('defaults when nothing is saved', () => {
    expect(readTouchPolicy({ settings: {} } as never)).toEqual(DEFAULT_TOUCH_POLICY);
    expect(readTouchPolicy(undefined)).toEqual(DEFAULT_TOUCH_POLICY);
  });
  it('falls back per field and ignores garbage', () => {
    const p = readTouchPolicy({ settings: { [TOUCH_POLICY_KEY]: { capHours: 48, quietDays: 'x', enabled: 'yes' } } } as never);
    expect(p.capHours).toBe(48);
    expect(p.quietDays).toBe(P.quietDays);
    expect(p.enabled).toBe(true);
    expect(normalizeTouchPolicy('nope')).toEqual(P);
    expect(normalizeTouchPolicy(null)).toEqual(P);
  });
  it('clamps out-of-range numbers', () => {
    const p = normalizeTouchPolicy({ capHours: -5, replyWindowDays: 9999, giveUpDays: 0, quietDays: Infinity });
    expect(p.capHours).toBe(0);
    expect(p.replyWindowDays).toBe(90);
    expect(p.giveUpDays).toBe(1);
    expect(p.quietDays).toBe(P.quietDays);
  });
});

describe('R1 their turn', () => {
  it('holds when their reply was seen recently and nothing of yours followed', () => {
    const h = evaluateHold(input({ readState: 'responded', readStateAt: NOW - H, lastContactedAt: NOW - 2 * H }));
    expect(h).toMatchObject({ reason: 'their-turn', since: NOW - H, source: 'store' });
    expect(h!.until).toBeUndefined();
  });
  it('does not hold a stale reply (outside the reply window)', () => {
    expect(evaluateHold(input({ readState: 'responded', readStateAt: NOW - 20 * D }))).toBeNull();
  });
  it('a message from you after the reply ends their turn (and R2 takes over)', () => {
    const h = evaluateHold(input({ readState: 'responded', readStateAt: NOW - 2 * H, lastContactedAt: NOW - H }));
    expect(h?.reason).toBe('conversation');
  });
  it('is off with the policy off, the rule off, or an override', () => {
    const f: ContactFacts = { readState: 'responded', readStateAt: NOW - H };
    expect(evaluateHold(input(f, { policy: { ...P, enabled: false } }))).toBeNull();
    expect(evaluateHold(input(f, { policy: { ...P, holdTheirTurn: false, quietDays: 0 } }))).toBeNull();
    expect(evaluateHold(input(f, { override: true }))).toBeNull();
  });
  it('a hold seen in the chat sticks until there is newer evidence', () => {
    const existing = chatTurnHold(NOW - 3 * H);
    // The store knows nothing yet (the observation write may not have landed).
    expect(evaluateHold(input({}, { existing }))).toEqual(existing);
    // An older observation isn't newer evidence.
    expect(evaluateHold(input({ readState: 'unread', readStateAt: NOW - 4 * H }, { existing }))).toEqual(existing);
    // You wrote to them since: lifted (R2 then decides).
    expect(evaluateHold(input({ lastContactedAt: NOW - H }, { existing }))?.reason).not.toBe('their-turn');
    // The thread was seen with your message last since: lifted.
    expect(evaluateHold(input({ readState: 'unread', readStateAt: NOW - H }, { existing }))).toBeNull();
  });
});

describe('R5 flow answers', () => {
  const tracked = conv('f', {
    trackers: { flow1: { node: 'n2', since: NOW - 2 * H, started: NOW - D, log: [{ k: 'tx', at: NOW - 5 * H, n: 'n1' }, { k: 'rx', at: NOW - 2 * H, n: 'n1', o: 'yes' }] } },
  });
  it('an answer no flow send has followed is their turn', () => {
    const facts = contactFacts(tracked, { flow1: 'Booking' });
    expect(facts).toMatchObject({ flowAnswerAt: NOW - 2 * H, flowName: 'Booking' });
    expect(evaluateHold(input(facts))).toMatchObject({ reason: 'their-turn', source: 'flow', detail: 'Booking' });
  });
  it('a flow send after the answer clears it', () => {
    const c = conv('f', { trackers: { flow1: { ...tracked.trackers!.flow1, log: [...tracked.trackers!.flow1.log, { k: 'tx', at: NOW - H, n: 'n2' }] } } });
    expect(contactFacts(c).flowAnswerAt).toBeUndefined();
  });
  it('is off with flowAnswers off', () => {
    expect(evaluateHold(input(contactFacts(tracked), { policy: { ...P, flowAnswers: false, quietDays: 0 } }))).toBeNull();
  });
});

describe('R2 conversation cool-down', () => {
  it('waits for the quiet spell after your answer', () => {
    const h = evaluateHold(input({ lastReplyAt: NOW - 2 * D, lastContactedAt: NOW - D, readState: 'unread', readStateAt: NOW - D }));
    expect(h).toEqual({ reason: 'conversation', since: NOW - 2 * D, until: NOW - D + 3 * D });
  });
  it('lifts exactly at the end of the quiet spell', () => {
    const facts: ContactFacts = { lastReplyAt: NOW - 4 * D, lastContactedAt: NOW - 3 * D };
    expect(evaluateHold(input(facts, { policy: { ...P, capHours: 0 } }))).toBeNull();
  });
  it('ignores a reply outside the window, and is off at 0 days', () => {
    expect(evaluateHold(input({ lastReplyAt: NOW - 30 * D }, { policy: { ...P, capHours: 0 } }))).toBeNull();
    expect(evaluateHold(input({ lastReplyAt: NOW - H, lastContactedAt: NOW - H / 2 }, { policy: { ...P, quietDays: 0, capHours: 0 } }))).toBeNull();
  });
});

describe('R3 touch cap', () => {
  it('holds until the window after the last automated send', () => {
    expect(evaluateHold(input({}, { lastAutoSend: NOW - 2 * H }))).toEqual({ reason: 'cap', since: NOW - 2 * H, until: NOW + 22 * H });
  });
  it('a message from you counts as a touch', () => {
    expect(evaluateHold(input({ lastContactedAt: NOW - H }))?.reason).toBe('cap');
  });
  it('lifts exactly at the window, and is off at 0 hours', () => {
    expect(evaluateHold(input({}, { lastAutoSend: NOW - 24 * H }))).toBeNull();
    expect(evaluateHold(input({}, { lastAutoSend: NOW - H, policy: { ...P, capHours: 0 } }))).toBeNull();
  });
  it('dry-run sends are not touches', () => {
    const dry = campaign('Dry', ['a'], { dryRun: true });
    sent(dry.recipients[0], NOW - H);
    const real = campaign('Real', ['b']);
    sent(real.recipients[0], NOW - 2 * H);
    const m = lastAutoSends([dry, real]);
    expect(m.has('a')).toBe(false);
    expect(m.get('b')).toBe(NOW - 2 * H);
  });
});

describe('R4 priority', () => {
  it('holds while an earlier-stage campaign still has them', () => {
    expect(evaluateHold(input({}, { earlierCampaign: 'Booking push' }))).toMatchObject({ reason: 'priority', detail: 'Booking push' });
  });
  it('is off with usePriority off', () => {
    expect(evaluateHold(input({}, { earlierCampaign: 'X', policy: { ...P, usePriority: false } }))).toBeNull();
  });
});

describe('precedence', () => {
  it('their turn beats conversation, priority and cap', () => {
    const h = evaluateHold(input({ readState: 'responded', readStateAt: NOW - H, lastReplyAt: NOW - H }, { lastAutoSend: NOW - 2 * H, earlierCampaign: 'X' }));
    expect(h?.reason).toBe('their-turn');
  });
  it('priority beats cap; override beats everything', () => {
    expect(evaluateHold(input({}, { lastAutoSend: NOW - H, earlierCampaign: 'X' }))?.reason).toBe('priority');
    expect(evaluateHold(input({ readState: 'responded', readStateAt: NOW - H }, { lastAutoSend: NOW - H, earlierCampaign: 'X', override: true }))).toBeNull();
  });
  it('keeps `since` while the reason is unchanged (no churn)', () => {
    const existing: RecipientHold = { reason: 'priority', since: NOW - 5 * H, detail: 'X' };
    expect(evaluateHold(input({}, { earlierCampaign: 'X', existing }))).toEqual(existing);
  });
});

describe('send-time turn check', () => {
  it('runs when the conversation has been live within the window', () => {
    expect(wantTurnCheck(P, {}, NOW - 2 * H, NOW)).toBe(true);
    expect(wantTurnCheck(P, { lastContactedAt: NOW - D }, undefined, NOW)).toBe(true);
    expect(wantTurnCheck(P, { lastMessageTime: NOW - D }, undefined, NOW)).toBe(true);
    expect(wantTurnCheck(P, { lastReplyAt: NOW - D }, undefined, NOW)).toBe(true);
  });
  it('skips a cold thread (an old "thanks!" must not stall a re-engagement campaign)', () => {
    expect(wantTurnCheck(P, { lastMessageTime: NOW - 200 * D, lastContactedAt: NOW - 100 * D }, NOW - 60 * D, NOW)).toBe(false);
    expect(wantTurnCheck(P, {}, undefined, NOW)).toBe(false);
  });
  it('is off with the policy or the rule off, or on Send anyway', () => {
    expect(wantTurnCheck({ ...P, enabled: false }, {}, NOW - H, NOW)).toBe(false);
    expect(wantTurnCheck({ ...P, holdTheirTurn: false }, {}, NOW - H, NOW)).toBe(false);
    expect(wantTurnCheck(P, {}, NOW - H, NOW, true)).toBe(false);
  });
});

describe('give up', () => {
  it('gives up an open-ended their-turn hold after giveUpDays', () => {
    expect(shouldGiveUp({ reason: 'their-turn', since: NOW - 14 * D }, P, NOW)).toBe(true);
    expect(shouldGiveUp({ reason: 'their-turn', since: NOW - 13 * D }, P, NOW)).toBe(false);
  });
  it('never gives up a timed hold or a priority hold', () => {
    expect(shouldGiveUp({ reason: 'cap', since: NOW - 30 * D, until: NOW + H }, P, NOW)).toBe(false);
    expect(shouldGiveUp({ reason: 'priority', since: NOW - 30 * D }, P, NOW)).toBe(false);
  });
});

describe('activeHold', () => {
  it('is the stored hold on a pending recipient, until it lifts', () => {
    const r = { status: 'pending' as const, hold: { reason: 'cap' as const, since: 0, until: NOW + 1 } };
    expect(activeHold(r, NOW)).toBe(r.hold);
    expect(activeHold(r, NOW + 1)).toBeNull();
    expect(activeHold({ ...r, policyOverride: true }, NOW)).toBeNull();
    expect(activeHold({ ...r, status: 'sent' }, NOW)).toBeNull();
  });
});

// =============================================================================
// 2. Queue behaviour
// =============================================================================

describe('applyHolds', () => {
  it('places, keeps and clears holds — and only reports a change when there is one', () => {
    const a = campaign('A', ['jane', 'bob']);
    const store = [conv('jane', { readState: 'responded', readStateAt: NOW - H }), conv('bob')];
    const first = applyHolds([a], () => ctxOf(store), () => 0, NOW);
    expect(first.changed).toBe(true);
    expect(first.newTheirTurn.map((h) => h.threadId)).toEqual(['jane']);
    expect(a.recipients[0].hold?.reason).toBe('their-turn');
    expect(a.recipients[1].hold).toBeUndefined();

    const again = applyHolds([a], () => ctxOf(store), () => 0, NOW + 60_000);
    expect(again).toEqual({ changed: false, newTheirTurn: [], gaveUp: [] });

    // You answered Jane: R1 lifts, R2 cool-down replaces it (not a "new their turn").
    store[0] = conv('jane', { readState: 'unread', readStateAt: NOW + 2 * H, lastReplyAt: NOW - H, lastContactedAt: NOW + 2 * H });
    const answered = applyHolds([a], () => ctxOf(store), () => 0, NOW + 2 * H);
    expect(answered.newTheirTurn).toEqual([]);
    expect(a.recipients[0].hold?.reason).toBe('conversation');
  });

  it('leaves holds alone in a workspace it cannot read', () => {
    const a = campaign('A', ['jane']);
    const h: RecipientHold = { reason: 'their-turn', since: NOW - H };
    a.recipients[0].hold = h;
    expect(applyHolds([a], () => null, () => 0, NOW).changed).toBe(false);
    expect(a.recipients[0].hold).toBe(h);
  });

  it('clears every hold when the policy is off, and for a bypassing campaign context', () => {
    const a = campaign('A', ['jane']);
    a.recipients[0].hold = { reason: 'their-turn', since: NOW - H };
    applyHolds([a], () => ctxOf([conv('jane', { readState: 'responded', readStateAt: NOW - H })], { ...P, enabled: false }), () => 0, NOW);
    expect(a.recipients[0].hold).toBeUndefined();
  });

  it('only touches running campaigns', () => {
    const paused = campaign('P', ['jane'], { status: 'paused' });
    applyHolds([paused], () => ctxOf([conv('jane', { readState: 'responded', readStateAt: NOW - H })]), () => 0, NOW);
    expect(paused.recipients[0].hold).toBeUndefined();
  });

  it('R4 across campaigns: the later stage waits, the earlier does not; same stage neither', () => {
    const early = campaign('Booking', ['jane']);
    const late = campaign('Nurture', ['jane']);
    const stages: Record<string, number> = { [early.id]: 0, [late.id]: 1 };
    applyHolds([early, late], () => ctxOf([conv('jane')]), (id) => stages[id], NOW);
    expect(early.recipients[0].hold).toBeUndefined();
    expect(late.recipients[0].hold).toMatchObject({ reason: 'priority', detail: 'Booking' });

    const x = campaign('X', ['jane']);
    const y = campaign('Y', ['jane']);
    applyHolds([x, y], () => ctxOf([conv('jane')]), () => 0, NOW);
    expect(x.recipients[0].hold).toBeUndefined();
    expect(y.recipients[0].hold).toBeUndefined();
  });

  it('R4 then R3: once the earlier campaign has sent, the later one waits out the cap', () => {
    const early = campaign('Booking', ['jane']);
    const late = campaign('Nurture', ['jane']);
    sent(early.recipients[0], NOW - H);
    applyHolds([early, late], () => ctxOf([conv('jane')]), (id) => (id === early.id ? 0 : 1), NOW);
    expect(late.recipients[0].hold).toMatchObject({ reason: 'cap', until: NOW + 23 * H });
  });

  it('gives up on a their-turn hold as a terminal, non-failure skip', () => {
    const a = campaign('A', ['jane', 'bob']);
    a.recipients[0].hold = chatTurnHold(NOW - 15 * D);
    const res = applyHolds([a], () => ctxOf([conv('jane'), conv('bob')]), () => 0, NOW);
    expect(res.gaveUp.map((g) => g.threadId)).toEqual(['jane']);
    expect(a.recipients[0]).toMatchObject({ status: 'error', errorKind: 'held', error: GIVE_UP_ERROR, failedAt: NOW });
    expect(a.recipients[0].hold).toBeUndefined();
    // Not a failure: no failure alert, no failure streak.
    expect(collectUnseenFailures([a], 0)).toEqual([]);
    expect(consecutiveFailures(a)).toBe(0);
  });

  it('respects Send anyway', () => {
    const a = campaign('A', ['jane']);
    a.recipients[0].policyOverride = true;
    applyHolds([a], () => ctxOf([conv('jane', { readState: 'responded', readStateAt: NOW - H })]), () => 0, NOW);
    expect(a.recipients[0].hold).toBeUndefined();
  });
});

describe('the picker', () => {
  it('skips held recipients but sends a later one', () => {
    const a = campaign('A', ['jane', 'bob', 'ann']);
    a.recipients[0].hold = { reason: 'their-turn', since: NOW - H };
    expect(nextSendableIndex(a, NOW)).toBe(1);
    expect(pickNext([a], defaultQueueState(), NOW)?.index).toBe(1);
  });
  it('returns null when everyone left is held — but the campaign still has work', () => {
    const a = campaign('A', ['jane']);
    a.recipients[0].hold = { reason: 'cap', since: NOW - H, until: NOW + H };
    expect(pickNext([a], defaultQueueState(), NOW)).toBeNull();
    expect(nextRecipientIndex(a)).toBe(0);
    expect(sendableCampaigns([a], NOW)).toEqual([]);
    // When the cap lifts, they're picked.
    expect(pickNext([a], defaultQueueState(), NOW + H)?.index).toBe(0);
  });
  it('a held-only campaign does not block another one', () => {
    const a = campaign('A', ['jane']);
    a.recipients[0].hold = { reason: 'their-turn', since: NOW };
    const b = campaign('B', ['bob'], { startedAt: NOW });
    expect(pickNext([a, b], defaultQueueState(), NOW)?.campaign.id).toBe(b.id);
  });
  it('an interrupted send is resolved first, held or not', () => {
    const a = campaign('A', ['jane', 'bob']);
    a.recipients[1].status = 'sending';
    expect(nextSendableIndex(a, NOW)).toBe(1);
  });
  it('without holds it picks exactly as before', () => {
    const a = campaign('A', ['jane', 'bob']);
    sent(a.recipients[0], NOW - H);
    a.cursor = 1;
    expect(nextSendableIndex(a, NOW)).toBe(nextRecipientIndex(a));
  });
});

describe('the cursor', () => {
  it('never moves past someone still held', () => {
    const a = campaign('A', ['jane', 'bob', 'ann']);
    a.recipients[0].hold = { reason: 'their-turn', since: NOW };
    sent(a.recipients[1], NOW);
    a.cursor = cursorAfter(a, 1);
    expect(a.cursor).toBe(0);
    sent(a.recipients[2], NOW);
    a.cursor = cursorAfter(a, 2);
    expect(a.cursor).toBe(0);
    expect(nextRecipientIndex(a)).toBe(0); // still has work: not finished
    // The hold lifts → Jane is sent, and the campaign is done.
    a.recipients[0].hold = undefined;
    expect(pickNext([a], defaultQueueState(), NOW)?.index).toBe(0);
    sent(a.recipients[0], NOW);
    a.cursor = cursorAfter(a, 0);
    expect(nextRecipientIndex(a)).toBe(-1);
  });
  it('is idx + 1 when nobody earlier is waiting', () => {
    const a = campaign('A', ['jane', 'bob']);
    sent(a.recipients[0], NOW);
    expect(cursorAfter(a, 0)).toBe(1);
  });
});

describe('counts and merge', () => {
  it('held recipients still count as not sent', () => {
    const a = campaign('A', ['jane', 'bob']);
    a.recipients[0].hold = { reason: 'their-turn', since: NOW };
    expect(summarize(a).pending).toBe(2);
    expect(queueDepth([a]).pending).toBe(2);
    expect(notSentCount(a)).toBe(2);
    expect(heldCount(a, NOW)).toBe(1);
  });
  it('the estimate leaves held people out', () => {
    const a = campaign('A', ['jane', 'bob']);
    const withHeld = estimateCompletion([a], defaultQueueState(), NOW);
    a.recipients[0].hold = { reason: 'their-turn', since: NOW };
    const held = estimateCompletion([a], defaultQueueState(), NOW);
    expect(held.byCampaign[a.id]).toBeLessThan(withHeld.byCampaign[a.id]);
  });
  it('a hold travels in the cross-machine merge, and sent still wins a tie', () => {
    const a = campaign('A', ['jane']);
    const here = structuredClone(a);
    const there = structuredClone(a);
    here.recipients[0].hold = { reason: 'their-turn', since: NOW };
    here.recipients[0].updatedAt = NOW + 10;
    there.recipients[0].updatedAt = NOW;
    expect(mergeCampaignLists([here], [there])[0].recipients[0].hold?.reason).toBe('their-turn');

    const sentThere = structuredClone(a);
    sent(sentThere.recipients[0], NOW);
    sentThere.recipients[0].updatedAt = NOW + 10;
    expect(mergeCampaignLists([here], [sentThere])[0].recipients[0].status).toBe('sent');
  });
});

describe('waking up', () => {
  it('wakes at the first timed hold, never later than the re-check interval', () => {
    const a = campaign('A', ['jane', 'bob']);
    a.recipients[0].hold = { reason: 'cap', since: NOW, until: NOW + 5 * 60_000 };
    a.recipients[1].hold = { reason: 'their-turn', since: NOW };
    expect(nextHoldWake([a], NOW)).toBe(NOW + 5 * 60_000);
    a.recipients[0].hold = { reason: 'cap', since: NOW, until: NOW + 10 * H };
    expect(nextHoldWake([a], NOW)).toBe(NOW + HOLD_RECHECK_MS);
    expect(nextHoldWake([campaign('B', ['x'])], NOW)).toBeUndefined();
  });
});

// =============================================================================
// 3. Scenarios
// =============================================================================

describe('the story that started this', () => {
  // A messages Jane; Jane replies; B's turn comes.
  function setup() {
    const a = campaign('Spring promo', ['jane']);
    const b = campaign('Webinar invite', ['jane', 'bob'], { startedAt: NOW - D + 1 });
    sent(a.recipients[0], NOW - 3 * H);
    const jane = conv('jane', { readState: 'responded', readStateAt: NOW - 2 * H, lastReplyAt: NOW - 2 * H, lastContactedAt: NOW - 3 * H });
    const store = [jane, conv('bob')];
    return { a, b, store };
  }

  it('B holds Jane, nudges you to reply, and moves on to Bob', () => {
    const { a, b, store } = setup();
    const pass = applyHolds([a, b], () => ctxOf(store), () => 0, NOW);
    expect(pass.newTheirTurn).toEqual([expect.objectContaining({ campaignId: b.id, threadId: 'jane' })]);
    expect(pickNext([a, b], defaultQueueState(), NOW)?.campaign.recipients[pickNext([a, b], defaultQueueState(), NOW)!.index].threadId).toBe('bob');
    expect(waitingOnYou([a, b], NOW).map((w) => [w.campaignName, w.threadId])).toEqual([['Webinar invite', 'jane']]);
  });

  it('you answer Jane from the panel → B waits for the quiet spell, then sends', () => {
    const { a, b, store } = setup();
    applyHolds([a, b], () => ctxOf(store), () => 0, NOW);
    store[0] = { ...store[0], lastContactedAt: NOW + H, readState: 'unread', readStateAt: NOW + H };
    applyHolds([a, b], () => ctxOf(store), () => 0, NOW + H);
    expect(b.recipients[0].hold).toMatchObject({ reason: 'conversation', until: NOW + H + 3 * D });
    applyHolds([a, b], () => ctxOf(store), () => 0, NOW + H + 3 * D);
    expect(b.recipients[0].hold).toBeUndefined();
    expect(nextSendableIndex(b, NOW + H + 3 * D)).toBe(0);
  });

  it('Send anyway → sent at once, once', () => {
    const { a, b, store } = setup();
    applyHolds([a, b], () => ctxOf(store), () => 0, NOW);
    expect(sendAnyway(b, 'jane')).toBe(true);
    applyHolds([a, b], () => ctxOf(store), () => 0, NOW);
    expect(nextSendableIndex(b, NOW)).toBe(0);
    expect(sendAnyway(b, 'nobody')).toBe(false);
  });

  it('Drop → a deliberate skip, not a failure', () => {
    const { a, b, store } = setup();
    applyHolds([a, b], () => ctxOf(store), () => 0, NOW);
    expect(dropHeld(b, 'jane', NOW)).toBe(true);
    expect(b.recipients[0]).toMatchObject({ status: 'error', errorKind: 'held' });
    expect(collectUnseenFailures([b], 0)).toEqual([]);
    expect(consecutiveFailures(b)).toBe(0);
    expect(dropHeld(b, 'jane', NOW)).toBe(false);
  });

  it('a campaign made by an automation or a resend is held the same way', () => {
    const { a, store } = setup();
    const auto = campaign('Auto', ['jane'], { automationId: 'auto1' });
    const resend = campaign('Resend', ['jane'], { resendOf: a.id });
    applyHolds([a, auto, resend], () => ctxOf(store), () => 0, NOW);
    expect(auto.recipients[0].hold?.reason).toBe('their-turn');
    expect(resend.recipients[0].hold?.reason).toBe('their-turn');
  });

  it('a webhook message bypasses holds but counts toward the cap', () => {
    const hook = campaign('Webhook → Jane', ['jane'], { bypassContactPolicy: true });
    const bypass: PolicyContext = { policy: { ...P, enabled: false }, contact: () => undefined };
    applyHolds([hook], (c) => (c.bypassContactPolicy ? bypass : ctxOf([conv('jane')])), () => 0, NOW);
    expect(hook.recipients[0].hold).toBeUndefined();
    sent(hook.recipients[0], NOW - H);
    const next = campaign('Promo', ['jane']);
    applyHolds([hook, next], (c) => (c.bypassContactPolicy ? bypass : ctxOf([conv('jane')])), () => 0, NOW);
    expect(next.recipients[0].hold?.reason).toBe('cap');
  });

  it('dry runs are held like real ones (so they show what would be held)', () => {
    const { a, store } = setup();
    const dry = campaign('Dry', ['jane'], { dryRun: true });
    applyHolds([a, dry], () => ctxOf(store), () => 0, NOW);
    expect(dry.recipients[0].hold?.reason).toBe('their-turn');
  });
});

// =============================================================================
// Words and reporting
// =============================================================================

describe('labels', () => {
  it('says why, and when it lifts', () => {
    expect(holdLabel({ reason: 'their-turn', since: 0 }, NOW)).toBe('Waiting on your reply');
    expect(holdLabel({ reason: 'their-turn', since: 0, source: 'flow', detail: 'Booking' }, NOW)).toContain('Booking');
    expect(holdLabel({ reason: 'cap', since: 0, until: NOW + 18 * H }, NOW)).toBe('Messaged recently — next allowed in 18 h');
    expect(holdLabel({ reason: 'conversation', since: 0, until: NOW + 3 * D }, NOW)).toContain('3 days');
    expect(holdLabel({ reason: 'priority', since: 0, detail: 'Booking' }, NOW)).toBe('“Booking” messages them first');
    expect(replyTaskTitle('Jane')).toContain('Reply to Jane');
  });
});

describe('protectionSummary', () => {
  it('counts holds live in the period and give-ups in it', () => {
    const a = campaign('A', ['j', 'b', 'c', 'd', 'e']);
    a.recipients[0].hold = { reason: 'their-turn', since: NOW - H };
    a.recipients[1].hold = { reason: 'cap', since: NOW - 40 * H, until: NOW - 25 * H }; // lifted before the period
    a.recipients[2].hold = { reason: 'priority', since: NOW - 2 * H };
    Object.assign(a.recipients[3], { status: 'error', errorKind: 'held', failedAt: NOW - H });
    Object.assign(a.recipients[4], { status: 'error', errorKind: 'held', failedAt: NOW - 3 * D });
    expect(protectionSummary([a], NOW - D, NOW)).toEqual({ held: 3, theirTurn: 1, conversation: 0, priority: 1, cap: 0, gaveUp: 1 });
  });
});

describe('composerOverlap', () => {
  it('splits shared contacts into queued, recently messaged and waiting on you', () => {
    const a = campaign('A', ['q', 'r']);
    sent(a.recipients[1], NOW - H);
    const contacts = new Map([['t', conv('t', { readState: 'responded', readStateAt: NOW - H })], ['m', conv('m', { lastContactedAt: NOW - 2 * H })]]);
    const people = ['q', 'r', 't', 'm', 'z'].map((id) => ({ threadId: id, participantName: id }));
    const o = composerOverlap(people, new Map([['q', ['A']]]), [a], (id) => contacts.get(id), P, NOW);
    expect(o.queued.map((p) => p.threadId)).toEqual(['q']);
    expect(o.recent.map((p) => p.threadId)).toEqual(['r', 'm']);
    expect(o.theirTurn.map((p) => p.threadId)).toEqual(['t']);
  });
  it('only reports the queue with protection off', () => {
    const o = composerOverlap([{ threadId: 't', participantName: 't' }], new Map(), [], () => conv('t', { readState: 'responded', readStateAt: NOW - H }), { ...P, enabled: false }, NOW);
    expect(o).toEqual({ queued: [], recent: [], theirTurn: [] });
  });
});
