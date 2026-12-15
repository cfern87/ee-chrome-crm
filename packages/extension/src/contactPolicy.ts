// Contact protection: the rules that stop campaigns talking over a reply.
//
// Several campaigns can run at once and they all feed one send queue, so the
// same person can be in two of them. Without this, someone could get campaign
// A's message, answer it, and then get campaign B's message with no reply to
// theirs — which reads as being ignored. See docs/CONTACT_PROTECTION.md for the
// design discussion and the test plan.
//
// Pure: no Chrome, no storage. The background applies these before every pick
// (applyHolds) and asks the content script to check the open thread before
// typing (wantTurnCheck); both come here, so the two can't drift apart.
//
// A held recipient stays status 'pending' and carries `hold`. Older builds see
// an ordinary pending recipient, and every count that treats pending as "not
// sent yet" stays right without a new branch.

import type { Store, Conversation } from './storage';
import type { Campaign, CampaignRecipient } from './campaigns';

export const TOUCH_POLICY_KEY = 'touchPolicy';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Re-check open-ended holds at least this often, so a reply seen elsewhere lifts them. */
export const HOLD_RECHECK_MS = 15 * 60 * 1000;

/** Settings → Sending → Contact protection. Stored per workspace. */
export interface TouchPolicy {
  /** Master switch. Off: no holds are placed and existing ones are ignored. */
  enabled: boolean;
  /** R1: don't send while their message is the last one in the thread. */
  holdTheirTurn: boolean;
  /** "Recent", for R1/R2: a reply older than this doesn't hold anything. */
  replyWindowDays: number;
  /** R2: after a reply you've answered, wait until the thread has been quiet this long. 0 = off. */
  quietDays: number;
  /** R3: at most one automated message per contact in this many hours. 0 = off. */
  capHours: number;
  /** R4: a contact waiting in an earlier send-plan stage is messaged by that campaign first. */
  usePriority: boolean;
  /** R5: an answer recorded in a conversation flow counts as their turn. */
  flowAnswers: boolean;
  /** A their-turn hold that never lifts is given up after this many days, so campaigns finish. */
  giveUpDays: number;
}

export const DEFAULT_TOUCH_POLICY: TouchPolicy = {
  enabled: true,
  holdTheirTurn: true,
  replyWindowDays: 14,
  quietDays: 3,
  capHours: 24,
  usePriority: true,
  flowAnswers: true,
  giveUpDays: 14,
};

/** Bounds for the numbers, so a typo or a value from another build can't do something absurd. */
export const POLICY_LIMITS = {
  replyWindowDays: [1, 90],
  quietDays: [0, 30],
  capHours: [0, 24 * 30],
  giveUpDays: [1, 90],
} as const;

function clampNum(v: unknown, fallback: number, [lo, hi]: readonly [number, number]): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, v));
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

/** The saved policy, falling back per field — same reasoning as readPace. */
export function normalizeTouchPolicy(raw: unknown): TouchPolicy {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof TouchPolicy, unknown>>;
  const d = DEFAULT_TOUCH_POLICY;
  return {
    enabled: bool(r.enabled, d.enabled),
    holdTheirTurn: bool(r.holdTheirTurn, d.holdTheirTurn),
    replyWindowDays: clampNum(r.replyWindowDays, d.replyWindowDays, POLICY_LIMITS.replyWindowDays),
    quietDays: clampNum(r.quietDays, d.quietDays, POLICY_LIMITS.quietDays),
    capHours: clampNum(r.capHours, d.capHours, POLICY_LIMITS.capHours),
    usePriority: bool(r.usePriority, d.usePriority),
    flowAnswers: bool(r.flowAnswers, d.flowAnswers),
    giveUpDays: clampNum(r.giveUpDays, d.giveUpDays, POLICY_LIMITS.giveUpDays),
  };
}

export function readTouchPolicy(store: Pick<Store, 'settings'> | undefined | null): TouchPolicy {
  return normalizeTouchPolicy((store?.settings as Record<string, unknown> | undefined)?.[TOUCH_POLICY_KEY]);
}

// ---- Holds -----------------------------------------------------------------

/**
 * Why a recipient is waiting:
 *   their-turn   — they wrote last and you haven't answered (R1, R5)
 *   conversation — you're mid-conversation; waiting for it to go quiet (R2)
 *   priority     — an earlier-stage campaign messages them first (R4)
 *   cap          — they had an automated message too recently (R3)
 */
export type HoldReason = 'their-turn' | 'conversation' | 'priority' | 'cap';

export interface RecipientHold {
  reason: HoldReason;
  /** When this hold (with this reason) was first placed. */
  since: number;
  /** When it lifts by itself. Absent = only when something changes (or give-up). */
  until?: number;
  /** Where the evidence came from: 'chat' = seen in the open thread at send time. */
  source?: 'chat' | 'store' | 'flow';
  /** A name to show: the other campaign (priority) or the flow (flow answer). */
  detail?: string;
}

/** Is this recipient held right now? Reads only the stored hold, so the UI can use it too. */
export function activeHold(r: Pick<CampaignRecipient, 'status' | 'hold' | 'policyOverride'>, now: number): RecipientHold | null {
  if (r.status !== 'pending' || !r.hold || r.policyOverride) return null;
  if (r.hold.until !== undefined && r.hold.until <= now) return null;
  return r.hold;
}

/** Held recipients in a campaign right now. */
export function heldCount(c: Pick<Campaign, 'recipients'>, now: number): number {
  let n = 0;
  for (const r of c.recipients) if (activeHold(r, now)) n++;
  return n;
}

// ---- What we know about a contact ------------------------------------------

export interface ContactFacts {
  readState?: 'read' | 'unread' | 'responded';
  readStateAt?: number;
  /** Last time they were observed to have replied (sticky; see Conversation.lastReplyAt). */
  lastReplyAt?: number;
  /** Last message from you to them, any route (panel, campaign, webhook). */
  lastContactedAt?: number;
  lastMessageTime?: number;
  /** Their newest flow answer that no flow send has followed, and its flow's name. */
  flowAnswerAt?: number;
  flowName?: string;
}

/** The facts the policy needs, read off a contact. `flowNames` maps flow id → name. */
export function contactFacts(conv: Conversation | undefined, flowNames: Record<string, string> = {}): ContactFacts {
  if (!conv) return {};
  const out: ContactFacts = {
    readState: conv.readState,
    readStateAt: conv.readStateAt,
    lastReplyAt: conv.lastReplyAt,
    lastContactedAt: conv.lastContactedAt,
    lastMessageTime: conv.lastMessageTime,
  };
  for (const [flowId, track] of Object.entries(conv.trackers || {})) {
    let lastTx = 0;
    let lastRx = 0;
    for (const e of track.log || []) {
      if (e.k === 'tx') lastTx = Math.max(lastTx, e.at);
      else if (e.k === 'rx') lastRx = Math.max(lastRx, e.at);
    }
    if (lastRx > lastTx && lastRx > (out.flowAnswerAt || 0)) {
      out.flowAnswerAt = lastRx;
      out.flowName = flowNames[flowId];
    }
  }
  return out;
}

// ---- The rules -------------------------------------------------------------

export interface HoldInput {
  policy: TouchPolicy;
  now: number;
  facts: ContactFacts;
  /** Newest automated (non-dry-run) send to this person from any campaign. */
  lastAutoSend?: number;
  /** Name of an earlier-stage campaign still waiting to message them (R4). */
  earlierCampaign?: string;
  /** "Send anyway" was chosen for this recipient. */
  override?: boolean;
  /** The hold already on the recipient, so `since` survives and a chat-seen hold sticks. */
  existing?: RecipientHold;
}

/** Newest touch: an automated send or any message from you. */
export function lastTouch(facts: ContactFacts, lastAutoSend?: number): number {
  return Math.max(lastAutoSend || 0, facts.lastContactedAt || 0);
}

function keep(existing: RecipientHold | undefined, next: RecipientHold): RecipientHold {
  // Same reason: keep when it was first placed, so "held for 3 days" stays true
  // and the record doesn't change every tick (which would re-sync every tick).
  if (existing && existing.reason === next.reason) {
    const merged: RecipientHold = { ...next, since: existing.since };
    if (!next.source && existing.source) merged.source = existing.source;
    return merged;
  }
  return next;
}

/**
 * Is it their turn, by what the store knows? A 'responded' observation that's
 * recent and that no message of yours has followed — or, for a hold seen in the
 * chat itself, no newer evidence that it's changed.
 */
function theirTurn(i: HoldInput): RecipientHold | null {
  const { policy, now, facts, existing } = i;
  if (!policy.holdTheirTurn) return null;
  const windowStart = now - policy.replyWindowDays * DAY_MS;
  const answeredAt = facts.lastContactedAt || 0;

  // Seen in the thread at send time. That's the best evidence there is, so it
  // stands until something newer says otherwise: a message from you, or an
  // observation of the thread after it that isn't 'responded'.
  if (existing?.reason === 'their-turn' && existing.source === 'chat') {
    const movedOn = answeredAt > existing.since
      || (facts.readState !== undefined && facts.readState !== 'responded' && (facts.readStateAt || 0) > existing.since);
    if (!movedOn) return existing;
  }

  if (facts.readState === 'responded') {
    const seenAt = facts.readStateAt || 0;
    if (seenAt >= windowStart && answeredAt <= seenAt) {
      return { reason: 'their-turn', since: seenAt, source: 'store' };
    }
  }

  if (policy.flowAnswers && facts.flowAnswerAt && facts.flowAnswerAt >= windowStart && answeredAt <= facts.flowAnswerAt) {
    return { reason: 'their-turn', since: facts.flowAnswerAt, source: 'flow', ...(facts.flowName ? { detail: facts.flowName } : {}) };
  }
  return null;
}

/** R2: they replied recently and you've answered — wait for a quiet spell. */
function conversation(i: HoldInput): RecipientHold | null {
  const { policy, now, facts } = i;
  if (policy.quietDays <= 0) return null;
  const replyAt = Math.max(facts.lastReplyAt || 0, policy.flowAnswers ? facts.flowAnswerAt || 0 : 0,
    facts.readState === 'responded' ? facts.readStateAt || 0 : 0);
  if (!replyAt || replyAt < now - policy.replyWindowDays * DAY_MS) return null;
  const until = Math.max(replyAt, facts.lastContactedAt || 0) + policy.quietDays * DAY_MS;
  return until > now ? { reason: 'conversation', since: replyAt, until } : null;
}

/** R3: too soon after the last message to them. */
function cap(i: HoldInput): RecipientHold | null {
  const { policy, now, facts } = i;
  if (policy.capHours <= 0) return null;
  const last = lastTouch(facts, i.lastAutoSend);
  if (!last) return null;
  const until = last + policy.capHours * HOUR_MS;
  return until > now ? { reason: 'cap', since: last, until } : null;
}

/**
 * The hold this recipient should carry right now, or null to send.
 * Precedence: override → their turn → conversation → priority → cap. Open-ended
 * holds come first because they need the user; timed ones lift by themselves.
 */
export function evaluateHold(i: HoldInput): RecipientHold | null {
  if (!i.policy.enabled || i.override) return null;
  const turn = theirTurn(i);
  if (turn) return keep(i.existing, turn);
  const conv = conversation(i);
  if (conv) return keep(i.existing, conv);
  if (i.policy.usePriority && i.earlierCampaign) {
    return keep(i.existing, { reason: 'priority', since: i.now, detail: i.earlierCampaign });
  }
  const c = cap(i);
  if (c) return keep(i.existing, c);
  return null;
}

/**
 * Should the content script look at whose turn it is before typing? Only when
 * the policy says so and the thread has been live recently — many old threads
 * end with their "thanks!" from months ago, and holding those would stall a
 * re-engagement campaign for nothing.
 */
export function wantTurnCheck(policy: TouchPolicy, facts: ContactFacts, lastAutoSend: number | undefined, now: number, override = false): boolean {
  if (!policy.enabled || !policy.holdTheirTurn || override) return false;
  const windowStart = now - policy.replyWindowDays * DAY_MS;
  return lastTouch(facts, lastAutoSend) >= windowStart
    || (facts.lastReplyAt || 0) >= windowStart
    || (facts.readStateAt || 0) >= windowStart && facts.readState === 'responded'
    || (facts.lastMessageTime || 0) >= windowStart;
}

/** Has this their-turn hold been waiting long enough to give up on? */
export function shouldGiveUp(hold: RecipientHold, policy: TouchPolicy, now: number): boolean {
  return hold.reason === 'their-turn' && hold.until === undefined && now - hold.since >= policy.giveUpDays * DAY_MS;
}

export const GIVE_UP_ERROR = 'Not sent — still waiting on your reply';

// ---- Across the whole queue --------------------------------------------------

/** Newest automated (non-dry-run) send per thread id, across every campaign. */
export function lastAutoSends(all: Campaign[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of all) {
    if (c.dryRun) continue;
    for (const r of c.recipients) {
      if (r.status !== 'sent' || !r.sentAt) continue;
      if ((out.get(r.threadId) || 0) < r.sentAt) out.set(r.threadId, r.sentAt);
    }
  }
  return out;
}

export interface PolicyContext {
  policy: TouchPolicy;
  /** The contact for a recipient thread id, in the campaign's workspace. */
  contact: (threadId: string) => Conversation | undefined;
  flowNames?: Record<string, string>;
}

export interface HoldChange {
  campaignId: string;
  threadId: string;
  name: string;
  hold?: RecipientHold;
}

export interface ApplyResult {
  changed: boolean;
  /** Their-turn holds placed this pass (not ones already there): a "reply to" nudge each. */
  newTheirTurn: HoldChange[];
  /** Given up on this pass: now a terminal 'held' skip. */
  gaveUp: HoldChange[];
}

function sameHold(a: RecipientHold | undefined, b: RecipientHold | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Work out every pending recipient's hold in running campaigns, in place.
 * `ctxFor` returns null when a campaign's workspace can't be read: its holds
 * are left exactly as they are rather than guessed at. `stageOf` is the
 * campaign's send-plan stage (lower goes first), for R4.
 */
export function applyHolds(
  all: Campaign[],
  ctxFor: (c: Campaign) => PolicyContext | null,
  stageOf: (campaignId: string) => number,
  now: number,
): ApplyResult {
  const out: ApplyResult = { changed: false, newTheirTurn: [], gaveUp: [] };
  const sends = lastAutoSends(all);

  // Who is still to be messaged where, for R4: thread → [stage, campaign name].
  const waiting = new Map<string, Array<{ stage: number; id: string; name: string }>>();
  for (const c of all) {
    if (c.status !== 'running' && c.status !== 'paused') continue;
    const stage = stageOf(c.id);
    for (const r of c.recipients) {
      if (r.status !== 'pending' && r.status !== 'sending') continue;
      const list = waiting.get(r.threadId) || [];
      list.push({ stage, id: c.id, name: c.name });
      waiting.set(r.threadId, list);
    }
  }

  for (const c of all) {
    if (c.status !== 'running') continue;
    const ctx = ctxFor(c);
    if (!ctx) continue;
    const stage = stageOf(c.id);
    for (const r of c.recipients) {
      if (r.status !== 'pending') continue;
      if (!ctx.policy.enabled || r.policyOverride) {
        if (r.hold) { r.hold = undefined; out.changed = true; }
        continue;
      }
      const earlier = (waiting.get(r.threadId) || []).find((w) => w.id !== c.id && w.stage < stage);
      const next = evaluateHold({
        policy: ctx.policy, now,
        facts: contactFacts(ctx.contact(r.threadId), ctx.flowNames),
        lastAutoSend: sends.get(r.threadId),
        earlierCampaign: earlier?.name,
        existing: r.hold,
      });
      if (next && shouldGiveUp(next, ctx.policy, now)) {
        r.status = 'error';
        r.errorKind = 'held';
        r.error = GIVE_UP_ERROR;
        r.failedAt = now;
        r.hold = undefined;
        out.gaveUp.push({ campaignId: c.id, threadId: r.threadId, name: r.participantName });
        out.changed = true;
        continue;
      }
      if (sameHold(r.hold, next ?? undefined)) continue;
      if (next?.reason === 'their-turn' && r.hold?.reason !== 'their-turn') {
        out.newTheirTurn.push({ campaignId: c.id, threadId: r.threadId, name: r.participantName, hold: next });
      }
      r.hold = next ?? undefined;
      out.changed = true;
    }
  }
  return out;
}

/** The hold placed when the open thread showed their message last. */
export function chatTurnHold(now: number): RecipientHold {
  return { reason: 'their-turn', since: now, source: 'chat' };
}

/**
 * When the queue should look again while people are held: the earliest timed
 * hold lifting, but never later than HOLD_RECHECK_MS (open-ended holds lift on
 * evidence the store may pick up at any time). Undefined when nobody is held.
 */
export function nextHoldWake(all: Campaign[], now: number): number | undefined {
  let wake: number | undefined;
  for (const c of all) {
    if (c.status !== 'running') continue;
    for (const r of c.recipients) {
      const h = activeHold(r, now);
      if (!h) continue;
      const at = Math.min(h.until ?? Infinity, now + HOLD_RECHECK_MS);
      wake = wake === undefined ? at : Math.min(wake, at);
    }
  }
  return wake;
}

// ---- Words -----------------------------------------------------------------

function inWords(ms: number): string {
  if (ms < HOUR_MS) return `${Math.max(1, Math.round(ms / 60000))} min`;
  if (ms < 2 * DAY_MS) return `${Math.round(ms / HOUR_MS)} h`;
  return `${Math.round(ms / DAY_MS)} days`;
}

/** One line for a held recipient: why, and when it lifts. */
export function holdLabel(h: RecipientHold, now: number): string {
  switch (h.reason) {
    case 'their-turn':
      return h.source === 'flow' && h.detail ? `Waiting on your reply (answered in “${h.detail}”)` : 'Waiting on your reply';
    case 'conversation':
      return `Mid-conversation — sends after ${inWords(Math.max(0, (h.until || now) - now))} of quiet`;
    case 'priority':
      return h.detail ? `“${h.detail}” messages them first` : 'Another campaign messages them first';
    case 'cap':
      return `Messaged recently — next allowed in ${inWords(Math.max(0, (h.until || now) - now))}`;
  }
}

// ---- Reporting ---------------------------------------------------------------

export interface ProtectionSummary {
  /** Everyone held or given up on in the period. */
  held: number;
  theirTurn: number;
  conversation: number;
  priority: number;
  cap: number;
  gaveUp: number;
}

/** Holds placed (and give-ups) between `from` and `to`, for the daily report. */
export function protectionSummary(all: Campaign[], from: number, to: number): ProtectionSummary {
  const s: ProtectionSummary = { held: 0, theirTurn: 0, conversation: 0, priority: 0, cap: 0, gaveUp: 0 };
  for (const c of all) {
    for (const r of c.recipients) {
      if (r.status === 'error' && r.errorKind === 'held' && r.failedAt && r.failedAt >= from && r.failedAt < to) {
        s.gaveUp++; s.held++;
        continue;
      }
      // A hold's `since` for timed reasons is the touch that caused it, which
      // may be before the period; count holds that are live within it.
      const h = r.status === 'pending' ? r.hold : undefined;
      if (!h) continue;
      const live = h.since < to && (h.until === undefined || h.until > from);
      if (!live) continue;
      s.held++;
      if (h.reason === 'their-turn') s.theirTurn++;
      else if (h.reason === 'conversation') s.conversation++;
      else if (h.reason === 'priority') s.priority++;
      else s.cap++;
    }
  }
  return s;
}

// ---- The user's two answers to a hold ------------------------------------------

/** "Send anyway": this one recipient skips contact protection. False when there's nobody pending to send. */
export function sendAnyway(c: Campaign, threadId: string): boolean {
  const r = c.recipients.find((x) => x.threadId === threadId);
  if (!r || r.status !== 'pending') return false;
  r.policyOverride = true;
  r.hold = undefined;
  return true;
}

/** "Drop": not messaged by this campaign — a deliberate skip, never a failure. */
export function dropHeld(c: Campaign, threadId: string, now: number): boolean {
  const r = c.recipients.find((x) => x.threadId === threadId);
  if (!r || r.status !== 'pending') return false;
  r.status = 'error';
  r.errorKind = 'held';
  r.error = 'Not sent — dropped while waiting on your reply';
  r.failedAt = now;
  r.hold = undefined;
  return true;
}

/** Every their-turn hold across running campaigns, newest first — the "Waiting on you" list. */
export interface WaitingOnYou {
  campaignId: string;
  campaignName: string;
  threadId: string;
  name: string;
  chatUrl?: string;
  hold: RecipientHold;
}

export function waitingOnYou(all: Campaign[], now: number, workspace?: string, wsOf?: (c: Campaign) => string): WaitingOnYou[] {
  const out: WaitingOnYou[] = [];
  for (const c of all) {
    if (c.status !== 'running' && c.status !== 'paused') continue;
    if (workspace !== undefined && wsOf && wsOf(c) !== workspace) continue;
    for (const r of c.recipients) {
      const h = activeHold(r, now);
      if (!h || h.reason !== 'their-turn') continue;
      out.push({ campaignId: c.id, campaignName: c.name, threadId: r.threadId, name: r.participantName, ...(r.chatUrl ? { chatUrl: r.chatUrl } : {}), hold: h });
    }
  }
  return out.sort((a, b) => b.hold.since - a.hold.since);
}

/** The follow-up task a new their-turn hold leaves on the contact. */
export function replyTaskTitle(name: string): string {
  return `Reply to ${name || 'them'} — they answered; campaigns are holding`;
}

// ---- The composer's overlap warning -------------------------------------------

export interface OverlapPerson { threadId: string; participantName: string }

export interface ComposerOverlap {
  /** Still waiting on a message from another live campaign. */
  queued: OverlapPerson[];
  /** Messaged inside the touch window — this campaign would wait for it. */
  recent: OverlapPerson[];
  /** They wrote last and you haven't answered — this campaign would hold them. */
  theirTurn: OverlapPerson[];
}

/**
 * Who a new campaign shares with what's already going on, split the way the
 * composer explains it. `queuedIn` is pendingRecipientIndex's map.
 */
export function composerOverlap(
  people: OverlapPerson[],
  queuedIn: Map<string, string[]>,
  all: Campaign[],
  contactOf: (threadId: string) => Conversation | undefined,
  policy: TouchPolicy,
  now: number,
): ComposerOverlap {
  const out: ComposerOverlap = { queued: [], recent: [], theirTurn: [] };
  const sends = lastAutoSends(all);
  for (const p of people) {
    if (queuedIn.has(p.threadId)) out.queued.push(p);
    if (!policy.enabled) continue;
    const facts = contactFacts(contactOf(p.threadId));
    const turn = evaluateHold({ policy: { ...policy, quietDays: 0, capHours: 0, usePriority: false }, now, facts });
    if (turn?.reason === 'their-turn') { out.theirTurn.push(p); continue; }
    if (policy.capHours > 0 && now - lastTouch(facts, sends.get(p.threadId)) < policy.capHours * HOUR_MS) out.recent.push(p);
  }
  return out;
}
