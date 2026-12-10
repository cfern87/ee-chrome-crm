// Conversation tracker (beta) — see docs/CONVERSATION_TRACKER.md.
//
// A FLOW (Tracker) is how a sales conversation should go: message steps joined
// by the responses that lead from one to the next, ending in goal or exit
// steps. A contact placed in a flow carries a ContactTrack — the step they're
// at and a short log of what was sent and how they answered — and the flow's
// statistics are computed from those logs across every contact.
//
// Where things live, and why:
//   * Flow definitions are a settings collection (like actions and templates):
//     configuration that belongs on every machine and merges per record.
//   * A contact's place in a flow is on the contact (Conversation.trackers),
//     so it merges with the contact and goes wherever the contact goes.
//   * A message step's TEXT is a saved template (templates.ts). Revisions are
//     versions of that template, not new templates, and every send records
//     which version went out so a revision can be compared with the last.
//
// Pure module: no chrome, no DOM.

import type { Store, Conversation } from './storage';
import { writeCollection, type SettingsBag, type SettingsCollection } from './settingsMerge';
import { readTemplates, writeTemplates, templateVersions, currentVersionId, TEMPLATES_KEY, TEMPLATES_DELETED_KEY, type MessageTemplate } from './templates';
import { filterByQuery, isQueryEmpty, normalizeQuery, type QueryContext, type QueryGroup } from './search';

// ---- Model ------------------------------------------------------------------

/** How a response moves the conversation: toward the goal, away, or off-script. */
export type Outcome = 'yes' | 'no' | 'exception';
export const OUTCOMES: Outcome[] = ['yes', 'no', 'exception'];

export const OUTCOME_LABEL: Record<Outcome, string> = { yes: 'Positive', no: 'Negative', exception: 'Exception' };
export const OUTCOME_SYMBOL: Record<Outcome, string> = { yes: '✓', no: '✗', exception: '⚠' };

/**
 * message — something you send (linked to a template).
 * goal    — the conversion (call booked, bought). Reaching one is "converted".
 * exit    — the conversation ended without converting (not a fit, opted out).
 */
export type NodeKind = 'message' | 'goal' | 'exit';

export interface TrackerNode {
  id: string;
  kind: NodeKind;
  title: string;
  /** Message steps: the saved template holding its text and versions. */
  templateId?: string;
  /**
   * Goal steps: the conditions (the same builder as Contacts' advanced search)
   * that say a contact has reached this goal. Never applied on its own — a
   * contact who matches is proposed for confirmation (goalsToConfirm), so a
   * stray tag can't count as a conversion. Absent / empty = confirmed by hand only.
   */
  conditions?: QueryGroup;
  /** Canvas position set by dragging. Absent = laid out automatically. */
  x?: number;
  y?: number;
}

/** One way a contact can answer a step — an arrow on the canvas. */
export interface TrackerResponse {
  id: string;
  /** The step this answers. */
  from: string;
  outcome: Outcome;
  /** What they said: "Yes", "Not interested", "Too expensive". */
  label: string;
  /** The step it leads to. Absent = recorded, but no next step chosen yet. */
  to?: string;
}

export interface Tracker {
  id: string;
  name: string;
  startNodeId: string;
  nodes: TrackerNode[];
  responses: TrackerResponse[];
  order: number;
  createdAt: number;
  updatedAt?: number;
}

// ---- Per-contact state --------------------------------------------------------

/**
 * One thing that happened to a contact in a flow. Short keys because this is
 * stored on every contact in every flow, and a contact's record is one 8 KB
 * item in Chrome Sync mode.
 *   in — placed in the flow at step n
 *   mv — moved to step n by hand
 *   tx — step n's message was sent (version v)
 *   rx — they answered step n with response r (outcome o, label l), and moved to `to`
 */
export type TrackEvent =
  | { k: 'in'; at: number; n: string }
  | { k: 'mv'; at: number; n: string }
  | { k: 'tx'; at: number; n: string; v?: string }
  | { k: 'rx'; at: number; n: string; r?: string; o: Outcome; l?: string; to?: string };

export interface ContactTrack {
  /** The step they're at now. */
  node: string;
  /** When they got there. */
  since: number;
  /** When they entered the flow. */
  started: number;
  log: TrackEvent[];
  /**
   * Goals the user said "not yet" to when this contact matched their
   * conditions (goal id → when). Not proposed again for that goal; they can
   * still be confirmed by hand. Kept off the capped log so it never falls off.
   */
  notYet?: Record<string, number>;
}

/** Oldest events fall off past this. */
export const MAX_TRACK_LOG = 60;

// ---- Collection -------------------------------------------------------------

export const TRACKERS_KEY = 'convTrackers';
export const TRACKERS_DELETED_KEY = 'convTrackersDeleted';
export const MAX_TRACKERS = 20;

/** The beta switch (a synced UI preference — uiPrefs.ts). */
export const BETA_PREF = 'betaFeatures';

export function readTrackers(store: Pick<Store, 'settings'>): Tracker[] {
  return allTrackersIn(store.settings as SettingsBag).slice(0, MAX_TRACKERS);
}

export function trackerById(store: Pick<Store, 'settings'>, id: string | undefined): Tracker | undefined {
  return id ? readTrackers(store).find((t) => t.id === id) : undefined;
}

function allTrackersIn(settings: SettingsBag | undefined): Tracker[] {
  const raw = settings?.[TRACKERS_KEY];
  if (!Array.isArray(raw)) return [];
  const out: Tracker[] = [];
  for (const item of raw) {
    const t = normalizeTracker(item);
    if (t) out.push(t);
  }
  return out.sort(compareTrackers);
}

function compareTrackers(a: Tracker, b: Tracker): number {
  return a.order - b.order || a.createdAt - b.createdAt;
}

const NODE_KINDS = new Set<NodeKind>(['message', 'goal', 'exit']);
const OUTCOME_SET = new Set<Outcome>(OUTCOMES);

export function normalizeTracker(raw: unknown): Tracker | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id) return null;
  const nodes: TrackerNode[] = [];
  for (const n of Array.isArray(o.nodes) ? o.nodes : []) {
    if (!n || typeof n !== 'object') continue;
    const r = n as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id || nodes.some((x) => x.id === r.id)) continue;
    nodes.push({
      id: r.id,
      kind: NODE_KINDS.has(r.kind as NodeKind) ? (r.kind as NodeKind) : 'message',
      title: typeof r.title === 'string' && r.title.trim() ? r.title : 'Untitled step',
      ...(typeof r.templateId === 'string' && r.templateId ? { templateId: r.templateId } : {}),
      ...(r.kind === 'goal' && r.conditions && typeof r.conditions === 'object' && !isQueryEmpty(normalizeQuery(r.conditions)) ? { conditions: normalizeQuery(r.conditions) } : {}),
      ...(Number.isFinite(r.x) ? { x: r.x as number } : {}),
      ...(Number.isFinite(r.y) ? { y: r.y as number } : {}),
    });
  }
  const ids = new Set(nodes.map((n) => n.id));
  const responses: TrackerResponse[] = [];
  for (const e of Array.isArray(o.responses) ? o.responses : []) {
    if (!e || typeof e !== 'object') continue;
    const r = e as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id || typeof r.from !== 'string' || !ids.has(r.from)) continue;
    if (responses.some((x) => x.id === r.id)) continue;
    responses.push({
      id: r.id,
      from: r.from,
      outcome: OUTCOME_SET.has(r.outcome as Outcome) ? (r.outcome as Outcome) : 'exception',
      label: typeof r.label === 'string' && r.label.trim() ? r.label : OUTCOME_LABEL[(r.outcome as Outcome)] || 'Response',
      ...(typeof r.to === 'string' && ids.has(r.to) ? { to: r.to } : {}),
    });
  }
  const start = typeof o.startNodeId === 'string' && ids.has(o.startNodeId) ? o.startNodeId : nodes[0]?.id || '';
  return {
    id: o.id,
    name: typeof o.name === 'string' && o.name.trim() ? o.name : 'Untitled flow',
    startNodeId: start,
    nodes,
    responses,
    order: typeof o.order === 'number' ? o.order : 0,
    createdAt: typeof o.createdAt === 'number' ? o.createdAt : 0,
    ...(typeof o.updatedAt === 'number' ? { updatedAt: o.updatedAt } : {}),
  };
}

export const TRACKER_COLLECTION: SettingsCollection<Tracker> = {
  key: TRACKERS_KEY,
  deletedKey: TRACKERS_DELETED_KEY,
  max: MAX_TRACKERS,
  readAll: allTrackersIn,
  id: (t) => t.id,
  compare: compareTrackers,
  revision: (t) => t.updatedAt ?? t.createdAt ?? 0,
  stamp: (t, now) => ({ ...t, updatedAt: now }),
  content: (t) => {
    const { updatedAt: _rev, ...rest } = normalizeTracker(t) as Tracker;
    return JSON.stringify(rest);
  },
  arrange: (list) => list.map((t, i) => (t.order === i ? t : { ...t, order: i })),
};

/** The only supported way to save flows. See writeCollection. */
export function writeTrackers(settings: SettingsBag | undefined, next: Tracker[], now = Date.now()): SettingsBag {
  return writeCollection(TRACKER_COLLECTION, settings, next, now);
}

/** `settings` with one flow replaced (or added). */
export function putTracker(settings: SettingsBag | undefined, tracker: Tracker, now = Date.now()): SettingsBag {
  const all = allTrackersIn(settings);
  const i = all.findIndex((t) => t.id === tracker.id);
  const next = i >= 0 ? all.map((t, k) => (k === i ? tracker : t)) : [...all, { ...tracker, order: all.length }];
  return writeTrackers(settings, next, now);
}

// ---- Ids and builders ---------------------------------------------------------

const rid = (prefix: string, now: number) => `${prefix}_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
export const newNodeId = (now = Date.now()) => rid('tn', now);
export const newResponseId = (now = Date.now()) => rid('tr', now);

export function newTracker(name: string, order: number, now = Date.now()): Tracker {
  const start: TrackerNode = { id: newNodeId(now), kind: 'message', title: 'Opener' };
  return {
    id: rid('flow', now),
    name: name.trim() || 'Untitled flow',
    startNodeId: start.id,
    nodes: [start],
    responses: [],
    order,
    createdAt: now,
    updatedAt: now,
  };
}

/** A message step's template, created alongside it. */
export function newStepTemplate(trackerId: string, title: string, body: string, order: number, now = Date.now()): MessageTemplate {
  return {
    id: `mt_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: title.trim() || 'Untitled step',
    body,
    order,
    createdAt: now,
    updatedAt: now,
    trackerId,
  };
}

/**
 * The "Sales starter": opener → qualify → pitch → booked call, with a no at
 * each step and the two objections everyone gets. Returns the flow and the
 * templates its message steps link to (to be saved together).
 */
export function salesStarter(name: string, order: number, templateOrder: number, now = Date.now()): { tracker: Tracker; templates: MessageTemplate[] } {
  const t = newTracker(name || 'Sales conversation', order, now);
  const n = (kind: NodeKind, title: string): TrackerNode => ({ id: newNodeId(now), kind, title });
  const opener = { ...t.nodes[0], title: 'Opener' };
  const qualify = n('message', 'Qualify');
  const pitch = n('message', 'Pitch');
  const price = n('message', 'Price reframe');
  const ai = n('message', 'How we are different');
  const booked = n('goal', 'Booked call');
  const notNow = n('exit', 'Not now');
  const bodies: Record<string, string> = {
    [opener.id]: 'Hey {{firstName}}! Quick question — are you still looking for help with growing your business?',
    [qualify.id]: 'Love that. What does a typical week look like for you right now when it comes to getting new clients?',
    [pitch.id]: 'Got it. We help people in exactly that spot — would you be open to a quick 15-minute call this week to see if it fits?',
    [price.id]: 'Totally fair. Most people say that until they see the numbers — the call is free and you can decide after. Worth 15 minutes?',
    [ai.id]: 'Great question. The difference is that it works inside the conversations you already have — want me to show you on a quick call?',
  };
  const templates: MessageTemplate[] = [];
  const messageNodes = [opener, qualify, pitch, price, ai];
  messageNodes.forEach((node, i) => {
    const tpl = newStepTemplate(t.id, `${t.name} · ${node.title}`, bodies[node.id], templateOrder + i, now + i);
    node.templateId = tpl.id;
    templates.push(tpl);
  });
  const r = (from: TrackerNode, outcome: Outcome, label: string, to?: TrackerNode): TrackerResponse =>
    ({ id: newResponseId(now), from: from.id, outcome, label, ...(to ? { to: to.id } : {}) });
  const tracker: Tracker = {
    ...t,
    nodes: [opener, qualify, pitch, price, ai, booked, notNow],
    responses: [
      r(opener, 'yes', 'Yes', qualify),
      r(opener, 'no', 'No', notNow),
      r(qualify, 'yes', 'Shared details', pitch),
      r(qualify, 'no', 'Not a fit', notNow),
      r(pitch, 'yes', 'Yes, book it', booked),
      r(pitch, 'no', 'No thanks', notNow),
      r(pitch, 'exception', 'Too expensive', price),
      r(pitch, 'exception', 'How is AI any different?', ai),
      r(price, 'yes', 'Ok, book it', booked),
      r(price, 'no', 'Still no', notNow),
      r(ai, 'yes', 'Ok, book it', booked),
      r(ai, 'no', 'Still no', notNow),
    ],
  };
  return { tracker, templates };
}

// ---- Templates a flow made and nobody uses --------------------------------------
//
// Why this exists: v1 made an empty template for EVERY new message step (new
// flow, "+ Message", "＋ New message step" on a response, "add it to the flow"
// in the panel). Linking the step to an existing template, or never writing
// the message, left that empty template behind in the library forever.
//
// The fix is at the source — message steps are now created with NO template;
// one is made only when text is first saved for the step (MessageEditor) — and
// this sweep removes the empties v1 already left, plus any a step drops later.
// Only templates that are provably disposable go:
//   * made by a flow (trackerId set) — never a template the user made,
//   * no text in any version — nothing to lose,
//   * not linked from any flow's step, and its id appears nowhere else in
//     settings (actions, quick actions, schedules…), so no reference breaks.

/** Ids of flow-made templates that are empty and referenced by nothing. */
export function disposableFlowTemplates(settings: SettingsBag | undefined): string[] {
  const templates = readTemplates({ settings: settings as Store['settings'] });
  const candidates = templates.filter((t) => t.trackerId && templateVersions(t).every((v) => !v.body.trim()));
  if (!candidates.length) return [];
  const linked = new Set(allTrackersIn(settings).flatMap((t) => t.nodes.map((n) => n.templateId).filter(Boolean) as string[]));
  // Everything in settings except the template list itself and the flows
  // (checked precisely above), as text: a cheap, complete reference scan.
  const { [TEMPLATES_KEY]: _t, [TEMPLATES_DELETED_KEY]: _d, [TRACKERS_KEY]: _f, ...rest } = (settings || {}) as Record<string, unknown>;
  const elsewhere = JSON.stringify(rest);
  return candidates.filter((t) => !linked.has(t.id) && !elsewhere.includes(t.id)).map((t) => t.id);
}

/** `settings` without disposableFlowTemplates. Unchanged (same object) when there are none. */
export function sweepFlowTemplates(settings: SettingsBag | undefined, now = Date.now()): SettingsBag | undefined {
  const drop = new Set(disposableFlowTemplates(settings));
  if (!drop.size) return settings;
  const keep = readTemplates({ settings: settings as Store['settings'] }).filter((t) => !drop.has(t.id));
  return writeTemplates(settings, keep, now);
}

// ---- Reading a flow -----------------------------------------------------------

export function nodeById(tracker: Tracker, id: string | undefined): TrackerNode | undefined {
  return id ? tracker.nodes.find((n) => n.id === id) : undefined;
}

/** The responses defined for a step, positive first, then negative, then exceptions. */
export function responsesFrom(tracker: Tracker, nodeId: string): TrackerResponse[] {
  const rank: Record<Outcome, number> = { yes: 0, no: 1, exception: 2 };
  return tracker.responses
    .filter((r) => r.from === nodeId)
    .sort((a, b) => rank[a.outcome] - rank[b.outcome]);
}

/** The message steps one response away from `nodeId`, each with the responses that lead there. */
export function downstreamMessages(tracker: Tracker, nodeId: string): { node: TrackerNode; via: TrackerResponse[] }[] {
  const out = new Map<string, { node: TrackerNode; via: TrackerResponse[] }>();
  for (const r of responsesFrom(tracker, nodeId)) {
    const node = nodeById(tracker, r.to);
    if (!node || node.kind !== 'message') continue;
    const cur = out.get(node.id) || { node, via: [] };
    cur.via.push(r);
    out.set(node.id, cur);
  }
  return [...out.values()];
}

/** Every message step in the flow, in layout order. */
export function messageSteps(tracker: Tracker): TrackerNode[] {
  const order = layoutOrder(tracker);
  return order.filter((n) => n.kind === 'message');
}

/** The template behind a message step, when it still exists. */
export function stepTemplate(store: Pick<Store, 'settings'>, node: TrackerNode | undefined): MessageTemplate | undefined {
  if (!node?.templateId) return undefined;
  return readTemplates(store).find((t) => t.id === node.templateId);
}

// ---- Layout -----------------------------------------------------------------

export const CARD_W = 260;
export const COL_GAP = 120;
export const ROW_GAP = 36;

/**
 * Steps in reading order: breadth-first from the start, following responses
 * positive-first, then anything not reachable from the start.
 */
export function layoutOrder(tracker: Tracker): TrackerNode[] {
  return layoutColumns(tracker).flat();
}

/** Steps grouped by distance from the start (column 0 = the start). */
export function layoutColumns(tracker: Tracker): TrackerNode[][] {
  const depth = new Map<string, number>();
  const queue: string[] = [];
  if (nodeById(tracker, tracker.startNodeId)) { depth.set(tracker.startNodeId, 0); queue.push(tracker.startNodeId); }
  while (queue.length) {
    const id = queue.shift()!;
    for (const r of responsesFrom(tracker, id)) {
      if (!r.to || depth.has(r.to)) continue;
      depth.set(r.to, depth.get(id)! + 1);
      queue.push(r.to);
    }
  }
  const maxDepth = Math.max(-1, ...depth.values());
  const cols: TrackerNode[][] = [];
  // Discovery order within a column, which the BFS above produced.
  for (const id of depth.keys()) {
    const d = depth.get(id)!;
    (cols[d] ||= []).push(nodeById(tracker, id)!);
  }
  const orphans = tracker.nodes.filter((n) => !depth.has(n.id));
  if (orphans.length) cols[maxDepth + 1] = orphans;
  return cols.filter(Boolean);
}

/** Auto positions, for every step that hasn't been dragged somewhere. */
export function autoPositions(tracker: Tracker, cardHeight: (n: TrackerNode) => number): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  layoutColumns(tracker).forEach((col, ci) => {
    let y = 0;
    for (const n of col) {
      out.set(n.id, { x: ci * (CARD_W + COL_GAP), y });
      y += cardHeight(n) + ROW_GAP;
    }
  });
  return out;
}

// ---- Contact state ----------------------------------------------------------

export function tracksOf(conv: Pick<Conversation, 'trackers'>): Record<string, ContactTrack> {
  return conv.trackers || {};
}

export function trackOf(conv: Pick<Conversation, 'trackers'>, trackerId: string): ContactTrack | undefined {
  return conv.trackers?.[trackerId];
}

function withTrack(conv: Conversation, trackerId: string, track: ContactTrack | null, now: number): Conversation {
  const trackers = { ...(conv.trackers || {}) };
  if (track) trackers[trackerId] = { ...track, log: track.log.slice(-MAX_TRACK_LOG) };
  else delete trackers[trackerId];
  const next: Conversation = { ...conv, updatedAt: now };
  if (Object.keys(trackers).length) next.trackers = trackers;
  else delete next.trackers;
  return next;
}

/** Put a contact in a flow at `nodeId`. Already in it: unchanged unless `restart`. */
export function placeIn(conv: Conversation, trackerId: string, nodeId: string, now: number, restart = false): Conversation {
  const cur = trackOf(conv, trackerId);
  if (cur && !restart) return conv;
  return withTrack(conv, trackerId, { node: nodeId, since: now, started: now, log: [{ k: 'in', at: now, n: nodeId }] }, now);
}

/** Move a contact to a step by hand. Not in the flow: places them there. */
export function moveTo(conv: Conversation, trackerId: string, nodeId: string, now: number): Conversation {
  const cur = trackOf(conv, trackerId);
  if (!cur) return placeIn(conv, trackerId, nodeId, now);
  if (cur.node === nodeId) return conv;
  return withTrack(conv, trackerId, { ...cur, node: nodeId, since: now, log: [...cur.log, { k: 'mv', at: now, n: nodeId }] }, now);
}

/**
 * Step `nodeId`'s message went out (version `versionId`). Sending a step's
 * message also means that's where they are now, so a send at another step
 * moves them there.
 */
export function recordSent(conv: Conversation, trackerId: string, nodeId: string, versionId: string | undefined, now: number): Conversation {
  const cur = trackOf(conv, trackerId);
  if (!cur) return conv;
  const moved = cur.node !== nodeId;
  return withTrack(conv, trackerId, {
    ...cur,
    node: nodeId,
    since: moved ? now : cur.since,
    log: [...cur.log, { k: 'tx', at: now, n: nodeId, ...(versionId ? { v: versionId } : {}) }],
  }, now);
}

/**
 * They answered step `nodeId`. Moves them to `to` when the response leads
 * somewhere; otherwise they stay put with the answer recorded.
 */
export function recordResponse(
  conv: Conversation, trackerId: string,
  r: { nodeId: string; responseId?: string; outcome: Outcome; label?: string; to?: string },
  now: number,
): Conversation {
  const cur = trackOf(conv, trackerId);
  if (!cur) return conv;
  const event: TrackEvent = {
    k: 'rx', at: now, n: r.nodeId, o: r.outcome,
    ...(r.responseId ? { r: r.responseId } : {}),
    ...(r.label ? { l: r.label } : {}),
    ...(r.to ? { to: r.to } : {}),
  };
  const node = r.to || cur.node;
  return withTrack(conv, trackerId, {
    ...cur,
    node,
    since: node !== cur.node ? now : cur.since,
    log: [...cur.log, event],
  }, now);
}

/** "Not yet": stop proposing `goalId` for this contact. */
export function dismissGoal(conv: Conversation, trackerId: string, goalId: string, now: number): Conversation {
  const cur = trackOf(conv, trackerId);
  if (!cur || cur.notYet?.[goalId]) return conv;
  return withTrack(conv, trackerId, { ...cur, notYet: { ...(cur.notYet || {}), [goalId]: now } }, now);
}

export function removeFrom(conv: Conversation, trackerId: string, now: number): Conversation {
  if (!trackOf(conv, trackerId)) return conv;
  return withTrack(conv, trackerId, null, now);
}

/**
 * Where a contact stands:
 *   converted — at a goal step
 *   lost      — at an exit step
 *   yourTurn  — at a message step whose message hasn't gone out since they got there
 *   waiting   — the message went out; waiting on their answer
 *   unknown   — their step was deleted from the flow
 */
export type TrackStatus = 'converted' | 'lost' | 'yourTurn' | 'waiting' | 'unknown';

export function trackStatus(tracker: Tracker, track: ContactTrack): TrackStatus {
  const node = nodeById(tracker, track.node);
  if (!node) return 'unknown';
  if (node.kind === 'goal') return 'converted';
  if (node.kind === 'exit') return 'lost';
  return lastSentHere(track) ? 'waiting' : 'yourTurn';
}

export const STATUS_LABEL: Record<TrackStatus, string> = {
  converted: 'Converted',
  lost: 'Closed',
  yourTurn: 'Your turn',
  waiting: 'Waiting on them',
  unknown: 'Step deleted',
};

/**
 * The send at their current step that is still unanswered, if any: a send
 * since they arrived, with no answer logged after it. An answer that didn't
 * move them (no next step defined) makes it their turn again.
 */
export function lastSentHere(track: ContactTrack): Extract<TrackEvent, { k: 'tx' }> | undefined {
  for (let i = track.log.length - 1; i >= 0; i--) {
    const e = track.log[i];
    if (e.at < track.since) break;
    if (e.k === 'rx' && e.n === track.node) return undefined;
    if (e.k === 'tx' && e.n === track.node) return e;
  }
  return undefined;
}

/** The most recent answer they gave anywhere in the flow. */
export function lastResponse(track: ContactTrack): Extract<TrackEvent, { k: 'rx' }> | undefined {
  for (let i = track.log.length - 1; i >= 0; i--) {
    const e = track.log[i];
    if (e.k === 'rx') return e;
  }
  return undefined;
}

/** The version a send of this step would use by default: the template's current one. */
export function defaultVersion(tpl: MessageTemplate | undefined): string | undefined {
  return tpl ? currentVersionId(tpl) : undefined;
}

/** Contacts in a flow. */
export function contactsIn(trackerId: string, convs: Conversation[]): { conv: Conversation; track: ContactTrack }[] {
  const out: { conv: Conversation; track: ContactTrack }[] = [];
  for (const conv of convs) {
    const track = conv.trackers?.[trackerId];
    if (track) out.push({ conv, track });
  }
  return out;
}

// ---- Goals met by conditions ----------------------------------------------------

/** Goal steps that have conditions to check. */
export function conditionGoals(tracker: Tracker): TrackerNode[] {
  return tracker.nodes.filter((n) => n.kind === 'goal' && n.conditions && !isQueryEmpty(n.conditions));
}

export interface GoalToConfirm {
  tracker: Tracker;
  goal: TrackerNode;
  conv: Conversation;
  track: ContactTrack;
}

/**
 * Contacts who match a goal's conditions but haven't been moved there: the
 * "did they reach it?" prompts. Left out: anyone already at a goal or an exit
 * (the conversation is settled), and anyone the user said "not yet" to for
 * that goal. Nothing here moves anyone — confirming is a trackerMove.
 */
export function goalsToConfirm(trackers: Tracker[], convs: Conversation[], ctx: QueryContext): GoalToConfirm[] {
  const out: GoalToConfirm[] = [];
  for (const tracker of trackers) {
    const goals = conditionGoals(tracker);
    if (!goals.length) continue;
    const open = contactsIn(tracker.id, convs).filter(({ track }) => {
      const s = trackStatus(tracker, track);
      return s === 'yourTurn' || s === 'waiting' || s === 'unknown';
    });
    if (!open.length) continue;
    for (const goal of goals) {
      const candidates = open.filter(({ track }) => !track.notYet?.[goal.id]);
      const matched = new Set(filterByQuery(candidates.map((p) => p.conv), goal.conditions, ctx).map((c) => c.id));
      for (const p of candidates) if (matched.has(p.conv.id)) out.push({ tracker, goal, ...p });
    }
  }
  return out;
}

// ---- Statistics ---------------------------------------------------------------

export interface ResponseStat {
  response: TrackerResponse | null;
  /** For responses not in the flow (logged by label only). */
  label: string;
  outcome: Outcome;
  /** Contacts who gave it. */
  count: number;
  /** Of those, how many reached a goal afterwards. */
  convertedAfter: number;
}

export interface VersionStat {
  versionId: string;
  sent: number;
  replied: number;
  yes: number;
  no: number;
  exception: number;
}

export interface StepStat {
  nodeId: string;
  /** In the flow at this step right now. */
  now: number;
  /** Ever reached it. */
  reached: number;
  /** Contacts the message was sent to. */
  sent: number;
  /** Contacts who answered it. */
  replied: number;
  yes: number;
  no: number;
  exception: number;
  /** Of those who reached it, how many reached a goal afterwards. */
  convertedAfter: number;
  responses: ResponseStat[];
  versions: VersionStat[];
}

export interface FlowStats {
  entered: number;
  active: number;
  converted: number;
  lost: number;
  yourTurn: number;
  waiting: number;
  steps: Map<string, StepStat>;
  /** Exception responses across the whole flow, most common first. */
  objections: (ResponseStat & { nodeId: string })[];
}

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 100) : 0);
export { pct as percent };

export function flowStats(tracker: Tracker, convs: Conversation[]): FlowStats {
  const steps = new Map<string, StepStat>();
  const step = (id: string): StepStat => {
    let s = steps.get(id);
    if (!s) {
      s = { nodeId: id, now: 0, reached: 0, sent: 0, replied: 0, yes: 0, no: 0, exception: 0, convertedAfter: 0, responses: [], versions: [] };
      steps.set(id, s);
    }
    return s;
  };
  for (const n of tracker.nodes) step(n.id);
  const goals = new Set(tracker.nodes.filter((n) => n.kind === 'goal').map((n) => n.id));
  const byResponse = new Map<string, ResponseStat & { nodeId: string }>();

  let entered = 0, converted = 0, lost = 0, yourTurn = 0, waiting = 0;

  for (const { track } of contactsIn(tracker.id, convs)) {
    entered++;
    const status = trackStatus(tracker, track);
    if (status === 'converted') converted++;
    else if (status === 'lost') lost++;
    else if (status === 'yourTurn') yourTurn++;
    else if (status === 'waiting') waiting++;
    step(track.node).now++;

    // When (if ever) this contact first reached a goal.
    let goalAt = Infinity;
    for (const e of track.log) {
      const n = e.k === 'rx' ? e.to : e.n;
      if (n && goals.has(n)) { goalAt = Math.min(goalAt, e.at); }
    }
    if (goals.has(track.node)) goalAt = Math.min(goalAt, track.since);

    // Per contact, per step: counted once each, however many times it happened.
    const reached = new Map<string, number>(); // node → first time reached
    const sent = new Set<string>();
    const replied = new Map<string, Outcome>(); // node → their first answer's outcome
    const versionSent = new Map<string, string>(); // `${node}|${version}` seen
    const versionReplied = new Set<string>();
    const gave = new Set<string>(); // response keys counted for this contact
    const lastVersion = new Map<string, string>(); // node → version last sent

    const reach = (n: string | undefined, at: number) => { if (n && !reached.has(n)) reached.set(n, at); };
    for (const e of track.log) {
      if (e.k === 'in' || e.k === 'mv') reach(e.n, e.at);
      else if (e.k === 'tx') {
        reach(e.n, e.at);
        sent.add(e.n);
        const v = e.v || 'v1';
        lastVersion.set(e.n, v);
        versionSent.set(`${e.n}|${v}`, v);
      } else if (e.k === 'rx') {
        reach(e.n, e.at);
        reach(e.to, e.at);
        if (!replied.has(e.n)) {
          replied.set(e.n, e.o);
          const v = lastVersion.get(e.n);
          if (v) versionReplied.add(`${e.n}|${v}|${e.o}`);
        }
        const key = e.r && tracker.responses.some((r) => r.id === e.r) ? e.r : `${e.n}|${e.o}|${(e.l || '').toLowerCase()}`;
        if (!gave.has(key)) {
          gave.add(key);
          let rs = byResponse.get(key);
          if (!rs) {
            const def = tracker.responses.find((r) => r.id === e.r) || null;
            rs = { response: def, label: def?.label || e.l || OUTCOME_LABEL[e.o], outcome: def?.outcome || e.o, count: 0, convertedAfter: 0, nodeId: e.n };
            byResponse.set(key, rs);
          }
          rs.count++;
          if (goalAt >= e.at && goalAt !== Infinity) rs.convertedAfter++;
        }
      }
    }
    reach(track.node, track.since);

    for (const [n, at] of reached) {
      const s = step(n);
      s.reached++;
      if (goalAt !== Infinity && goalAt >= at) s.convertedAfter++;
    }
    for (const n of sent) step(n).sent++;
    for (const [n, o] of replied) {
      const s = step(n);
      s.replied++;
      s[o]++;
    }
    for (const [key, v] of versionSent) {
      const n = key.slice(0, key.lastIndexOf('|'));
      const s = step(n);
      let vs = s.versions.find((x) => x.versionId === v);
      if (!vs) { vs = { versionId: v, sent: 0, replied: 0, yes: 0, no: 0, exception: 0 }; s.versions.push(vs); }
      vs.sent++;
      for (const o of OUTCOMES) {
        if (versionReplied.has(`${n}|${v}|${o}`)) { vs.replied++; vs[o]++; }
      }
    }
  }

  for (const rs of byResponse.values()) step(rs.nodeId).responses.push(rs);
  for (const s of steps.values()) s.responses.sort((a, b) => b.count - a.count);

  const objections = [...byResponse.values()].filter((r) => r.outcome === 'exception').sort((a, b) => b.count - a.count);
  return { entered, active: yourTurn + waiting, converted, lost, yourTurn, waiting, steps, objections };
}

/** A response's share of a step's answers, for the canvas. */
export function responseShare(stats: StepStat | undefined, responseId: string): { count: number; pct: number } {
  const rs = stats?.responses.find((r) => r.response?.id === responseId);
  const count = rs?.count || 0;
  return { count, pct: pct(count, stats?.replied || 0) };
}

/** Label for a version, given its template (v1, v2…). */
export function versionIndexLabel(tpl: MessageTemplate | undefined, versionId: string): string {
  if (!tpl) return versionId === 'v1' ? 'v1' : 'v?';
  const i = templateVersions(tpl).findIndex((v) => v.id === versionId);
  return i >= 0 ? `v${i + 1}` : 'old';
}

// ---- Editing a flow -----------------------------------------------------------

/** Add a response to a step. Returns the flow unchanged if `from` isn't a step in it. */
export function addResponse(tracker: Tracker, response: TrackerResponse): Tracker {
  if (!nodeById(tracker, response.from)) return tracker;
  if (response.to && !nodeById(tracker, response.to)) response = { ...response, to: undefined };
  return { ...tracker, responses: [...tracker.responses.filter((r) => r.id !== response.id), response] };
}

/** Delete a step and every response into or out of it. Never the last step. */
export function deleteNode(tracker: Tracker, nodeId: string): Tracker {
  if (tracker.nodes.length <= 1 || !nodeById(tracker, nodeId)) return tracker;
  const nodes = tracker.nodes.filter((n) => n.id !== nodeId);
  const responses = tracker.responses
    .filter((r) => r.from !== nodeId)
    .map((r) => (r.to === nodeId ? { ...r, to: undefined } : r));
  const startNodeId = tracker.startNodeId === nodeId ? nodes[0].id : tracker.startNodeId;
  return { ...tracker, nodes, responses, startNodeId };
}

/** One sentence describing a response, for confirmations: 'Add "Too expensive" as an exception to "Pitch", answered by "Price reframe"?' */
export function describeNewResponse(tracker: Tracker, r: Pick<TrackerResponse, 'from' | 'outcome' | 'label' | 'to'>): string {
  const from = nodeById(tracker, r.from)?.title || 'this step';
  const kind = r.outcome === 'yes' ? 'a positive response' : r.outcome === 'no' ? 'a negative response' : 'an exception';
  const to = nodeById(tracker, r.to);
  const then = !to ? ', with no next step yet'
    : to.kind === 'goal' ? `, counting as converted (“${to.title}”)`
    : to.kind === 'exit' ? `, closing the conversation (“${to.title}”)`
    : `, answered by “${to.title}”`;
  return `Add “${r.label}” as ${kind} to “${from}”${then}?`;
}

/**
 * A message as this contact will read it: {{firstName}} / {{name}} filled in,
 * the same way campaigns render them (campaigns.renderTemplate — repeated here
 * so the content script doesn't pull in the campaign engine). Unknown tokens
 * are left as they are, so a mistake is visible before it's sent.
 */
export function renderForContact(template: string, name: string): string {
  const first = (name || '').trim().split(/\s+/)[0] || '';
  return template
    .replace(/\{\{\s*firstName\s*\}\}/gi, first)
    .replace(/\{\{\s*name\s*\}\}/gi, (name || '').trim());
}
