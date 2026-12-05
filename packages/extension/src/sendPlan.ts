// The send plan: how the shared queue divides its attention between campaigns.
// Design and the review that settled it: docs/CAMPAIGN_SEND_PLAN.md.
//
// The queue is a list of STAGES, run top to bottom. Only the earliest stage
// that has something to send is sending; later stages wait. Inside a stage the
// campaigns either
//   'share'   — take turns in proportion to their share (2× sends two for every
//               one a 1× campaign sends), spread out by smooth weighted
//               round-robin, or
//   'ordered' — drain one at a time, in the order the user set.
//
// Shares and stages decide WHO the next message is for, never how fast the
// queue goes: pacing stays global (see QueueState in campaigns.ts).
//
// Pure and free of campaign types on purpose. campaigns.ts turns campaigns into
// PlanEntry rows and calls choosePlan; the sender and the finish estimate both
// go through that one call, so the estimate can't disagree with the sender.
//
// STORAGE. The plan is CONTROL on the queue (user intent, last-write-wins on
// controlUpdatedAt), and that includes where each campaign sits. It is not kept
// on the campaigns: the sender re-stamps a campaign on every send, so a reorder
// made on another machine would lose to the sender's next cursor move. A
// campaign the plan doesn't know (made on another machine, or its stage
// deleted) goes to the LAST stage, so nothing can drop out of the queue.

export type StageMix = 'share' | 'ordered';

export interface SendStage {
  id: string;
  name: string;
  mix: StageMix;
  /**
   * While a campaign in this stage is paused with messages left, later stages
   * wait rather than starting early — a pause to fix a typo must not let the
   * follow-up overtake the announcement. On for every stage the user makes.
   */
  holdOnPause: boolean;
}

export interface StagePlacement {
  stageId: string;
  /** 1…MAX_SHARE. Only matters in a 'share' stage. */
  share: number;
  /** Order within the stage, low first. Absent = after the ranked ones, by start time. */
  rank?: number;
}

export interface SendPlan {
  stages: SendStage[];
  /** campaignId → where it sits. */
  placement: Record<string, StagePlacement>;
}

export const MAX_SHARE = 10;
export const MAX_STAGES = 30;
/** The one stage every queue has before the user adds another. */
export const IMPLICIT_STAGE_ID = 'queue';

export type LegacyMode = 'interleave' | 'sequential';

/** The plan in force: the stored one, or the single stage `mode` describes. */
export function effectivePlan(plan: SendPlan | undefined, mode: LegacyMode): SendPlan {
  if (plan && plan.stages.length > 0) return plan;
  return {
    stages: [{ id: IMPLICIT_STAGE_ID, name: 'Queue', mix: mode === 'sequential' ? 'ordered' : 'share', holdOnPause: true }],
    placement: plan?.placement || {},
  };
}

/** The `mode` older builds read: the first stage's mix. */
export function derivedMode(plan: SendPlan): LegacyMode {
  return plan.stages[0]?.mix === 'ordered' ? 'sequential' : 'interleave';
}

export const clampShare = (n: unknown): number => {
  const v = Math.round(Number(n));
  return Number.isFinite(v) ? Math.min(MAX_SHARE, Math.max(1, v)) : 1;
};

/** Where a campaign sits: its stage index, share and rank. */
export function slotOf(plan: SendPlan, campaignId: string): { stageIndex: number; share: number; rank?: number; placed: boolean } {
  const p = plan.placement[campaignId];
  const at = p ? plan.stages.findIndex((s) => s.id === p.stageId) : -1;
  if (p && at !== -1) return { stageIndex: at, share: clampShare(p.share), rank: p.rank, placed: true };
  return { stageIndex: plan.stages.length - 1, share: clampShare(p?.share ?? 1), placed: false };
}

// ---- choosing ----

export interface PlanEntry {
  id: string;
  stageIndex: number;
  share: number;
  rank?: number;
  /** Start order, the tiebreak after rank. */
  startedAt: number;
  /** Has a recipient to send now. */
  runnable: boolean;
  /** Paused with recipients left (holds later stages if its stage says so). */
  holds: boolean;
}

export type PlanChoice =
  | { kind: 'send'; id: string; stageIndex: number; credits: Record<string, number> }
  | { kind: 'wait'; stageIndex: number; waitingOn: string }
  | null;

/** Campaigns of one stage in their within-stage order. */
export function orderInStage<T extends Pick<PlanEntry, 'rank' | 'startedAt' | 'id'>>(entries: T[]): T[] {
  const r = (e: T) => (e.rank == null ? Number.POSITIVE_INFINITY : e.rank);
  return [...entries].sort((a, b) => r(a) - r(b) || a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Who sends next. `credits` is the smooth weighted round-robin state (one
 * number per campaign; missing = 0) and `lastId` who sent last, which breaks
 * ties so equal shares rotate exactly like the old round-robin. Pure: the
 * caller stores the returned credits when it actually claims the send.
 */
export function choosePlan(stages: SendStage[], entries: PlanEntry[], credits: Record<string, number> = {}, lastId?: string): PlanChoice {
  for (let i = 0; i < stages.length; i++) {
    const members = orderInStage(entries.filter((e) => e.stageIndex === i));
    const runnable = members.filter((e) => e.runnable);
    if (runnable.length === 0) {
      const holder = stages[i].holdOnPause ? members.find((e) => e.holds) : undefined;
      if (holder && i < stages.length - 1) return { kind: 'wait', stageIndex: i, waitingOn: holder.id };
      continue;
    }
    if (stages[i].mix === 'ordered') return { kind: 'send', id: runnable[0].id, stageIndex: i, credits: {} };

    // Smooth weighted round-robin (as in nginx): everyone earns their share,
    // the richest sends and pays the total. 2:1 gives A B A A B A — spread out.
    const total = runnable.reduce((a, e) => a + e.share, 0);
    const next: Record<string, number> = {};
    for (const e of runnable) next[e.id] = (credits[e.id] || 0) + e.share;
    // Ties go to whoever comes first AFTER the last sender, cyclically.
    const lastAt = lastId ? runnable.findIndex((e) => e.id === lastId) : -1;
    const cyc = runnable.map((_, k) => runnable[(lastAt + 1 + k) % runnable.length]);
    let best = cyc[0];
    for (const e of cyc) if (next[e.id] > next[best.id]) best = e;
    next[best.id] -= total;
    return { kind: 'send', id: best.id, stageIndex: i, credits: next };
  }
  return null;
}

// ---- editing ----
//
// Every edit goes through materialize first, so the plan written back is
// explicit: real stages, and a placement with a rank for every live campaign,
// in the order it currently runs. That way a drag only has to renumber one
// stage, and what the user saw is exactly what gets stored.

let idCounter = 0;
export function newStageId(now = Date.now()): string {
  idCounter = (idCounter + 1) % 1000;
  return `st_${now.toString(36)}${idCounter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export interface PlanCampaign { id: string; startedAt: number; live: boolean }

/**
 * The plan made explicit for these campaigns. `known` lists every campaign
 * still on this machine (placements for any other are dropped); the live ones
 * all get a placement and a rank in their current order.
 */
export function materialize(plan: SendPlan | undefined, mode: LegacyMode, campaigns: PlanCampaign[]): SendPlan {
  const eff = effectivePlan(plan, mode);
  const known = new Set(campaigns.map((c) => c.id));
  const stages = eff.stages.map((s) => ({ ...s }));
  const placement: Record<string, StagePlacement> = {};
  for (const [id, p] of Object.entries(eff.placement)) {
    // Kept (without a rank) for campaigns that have finished, so a finished
    // stage can still say what it sent; ranks below are for live ones only.
    if (known.has(id) && stages.some((s) => s.id === p.stageId)) placement[id] = { stageId: p.stageId, share: clampShare(p.share) };
  }
  const live = campaigns.filter((c) => c.live);
  stages.forEach((s, i) => {
    const members = orderInStage(live
      .map((c) => ({ id: c.id, startedAt: c.startedAt, ...slotOf(eff, c.id) }))
      .filter((e) => e.stageIndex === i));
    members.forEach((e, k) => { placement[e.id] = { stageId: s.id, share: e.share, rank: k }; });
  });
  return { stages, placement };
}

function membersOf(plan: SendPlan, stageId: string): string[] {
  return Object.entries(plan.placement)
    .filter(([, p]) => p.stageId === stageId && p.rank != null)
    .sort((a, b) => (a[1].rank as number) - (b[1].rank as number))
    .map(([id]) => id);
}

function renumber(plan: SendPlan, stageId: string, ids: string[]): void {
  ids.forEach((id, k) => {
    const p = plan.placement[id];
    plan.placement[id] = { stageId, share: p ? p.share : 1, rank: k };
  });
}

const copy = (p: SendPlan): SendPlan => ({
  stages: p.stages.map((s) => ({ ...s })),
  placement: Object.fromEntries(Object.entries(p.placement).map(([k, v]) => [k, { ...v }])),
});

/** Move a campaign into a stage, before `beforeId` or at the end. */
export function moveCampaign(plan: SendPlan, id: string, stageId: string, beforeId?: string): SendPlan {
  const next = copy(plan);
  if (!next.stages.some((s) => s.id === stageId)) return next;
  const from = next.placement[id]?.stageId;
  if (from && from !== stageId) renumber(next, from, membersOf(next, from).filter((x) => x !== id));
  const list = membersOf(next, stageId).filter((x) => x !== id);
  const at = beforeId ? list.indexOf(beforeId) : -1;
  if (at === -1) list.push(id); else list.splice(at, 0, id);
  next.placement[id] = { stageId, share: next.placement[id]?.share ?? 1, rank: 0 };
  renumber(next, stageId, list);
  return next;
}

/** Up or down one place within its stage. */
export function shiftCampaign(plan: SendPlan, id: string, dir: -1 | 1): SendPlan {
  const p = plan.placement[id];
  if (!p) return plan;
  const list = membersOf(plan, p.stageId);
  const i = list.indexOf(id), j = i + dir;
  if (i === -1 || j < 0 || j >= list.length) return plan;
  const next = copy(plan);
  [list[i], list[j]] = [list[j], list[i]];
  renumber(next, p.stageId, list);
  return next;
}

export function addStage(plan: SendPlan, stage: SendStage, index = plan.stages.length): SendPlan {
  if (plan.stages.length >= MAX_STAGES) return plan;
  const next = copy(plan);
  next.stages.splice(Math.max(0, Math.min(index, next.stages.length)), 0, stage);
  return next;
}

/**
 * "Send next": a new stage at the top for this campaign, above every stage
 * that still has work (finished stages stay where they are, above it).
 */
export function sendNext(plan: SendPlan, id: string, stage: SendStage, firstLiveIndex: number): SendPlan {
  return moveCampaign(addStage(plan, stage, firstLiveIndex), id, stage.id);
}

/** Remove a stage; its campaigns move to the next stage (or the one before). */
export function removeStage(plan: SendPlan, stageId: string): SendPlan {
  const i = plan.stages.findIndex((s) => s.id === stageId);
  if (i === -1 || plan.stages.length <= 1) return plan;
  const dest = plan.stages[i + 1] || plan.stages[i - 1];
  let next = copy(plan);
  for (const id of membersOf(next, stageId)) next = moveCampaign(next, id, dest.id);
  for (const [id, p] of Object.entries(next.placement)) if (p.stageId === stageId) delete next.placement[id];
  next.stages = next.stages.filter((s) => s.id !== stageId);
  return next;
}

export function updateStage(plan: SendPlan, stageId: string, patch: Partial<Omit<SendStage, 'id'>>): SendPlan {
  const next = copy(plan);
  next.stages = next.stages.map((s) => (s.id === stageId ? { ...s, ...patch } : s));
  return next;
}

export function setShare(plan: SendPlan, id: string, share: number): SendPlan {
  const p = plan.placement[id];
  if (!p) return plan;
  const next = copy(plan);
  next.placement[id] = { ...p, share: clampShare(share) };
  return next;
}

/** Where the composer puts a new campaign. */
export interface PlacementRequest {
  where: 'after' | 'next' | 'stage';
  stageId?: string;
  share?: number;
}

/**
 * Place a just-created campaign. `plan` must already be materialized without
 * it. 'after' joins the last stage at the end — what happened before stages
 * existed — so it only needs writing when the share isn't 1.
 */
export function placeNew(plan: SendPlan, id: string, req: PlacementRequest, firstLiveIndex: number, stageName = 'Send next'): SendPlan {
  const share = clampShare(req.share ?? 1);
  let next: SendPlan;
  if (req.where === 'next') next = sendNext(plan, id, { id: newStageId(), name: stageName, mix: 'share', holdOnPause: true }, firstLiveIndex);
  else {
    const target = req.where === 'stage' && plan.stages.some((s) => s.id === req.stageId)
      ? req.stageId as string
      : plan.stages[plan.stages.length - 1].id;
    next = moveCampaign(plan, id, target);
  }
  return setShare(next, id, share);
}

/**
 * A plan as it arrived in a message or from Drive, made safe to store: known
 * fields only, sane values, unique stage ids. Null when it isn't a plan.
 */
export function sanitizePlan(raw: unknown): SendPlan | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { stages?: unknown; placement?: unknown };
  if (!Array.isArray(r.stages)) return null;
  const stages: SendStage[] = [];
  const seen = new Set<string>();
  for (const s of r.stages.slice(0, MAX_STAGES)) {
    if (!s || typeof s !== 'object') continue;
    const o = s as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id.slice(0, 64) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    stages.push({
      id,
      name: (typeof o.name === 'string' ? o.name.trim() : '').slice(0, 60) || `Stage ${stages.length + 1}`,
      mix: o.mix === 'ordered' ? 'ordered' : 'share',
      holdOnPause: o.holdOnPause !== false,
    });
  }
  const placement: Record<string, StagePlacement> = {};
  if (r.placement && typeof r.placement === 'object') {
    for (const [id, p] of Object.entries(r.placement as Record<string, unknown>)) {
      if (!p || typeof p !== 'object') continue;
      const o = p as Record<string, unknown>;
      if (typeof o.stageId !== 'string' || !seen.has(o.stageId)) continue;
      const rank = typeof o.rank === 'number' && Number.isFinite(o.rank) ? o.rank : undefined;
      placement[id.slice(0, 128)] = { stageId: o.stageId, share: clampShare(o.share), ...(rank != null ? { rank } : {}) };
    }
  }
  return { stages, placement };
}
