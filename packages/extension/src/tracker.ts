// Conversation tracker (beta) — see docs/CONVERSATION_TRACKER.md.
//
// A FLOW (Tracker) is how a sales conversation should go: message steps joined
// by the responses that lead from one to the next. CONVERSION is marked on
// what causes it — a response ("Yes, book it") or a message you send ("here's
// your booking link") — plus an optional flow-wide rule ("also converted
// when…", confirmed by hand). Conversations can end at exit steps. A contact placed in a flow carries a ContactTrack — the step they're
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
import { pickVariation } from './variations';

// ---- Model ------------------------------------------------------------------

/** How a response moves the conversation: toward the goal, away, or off-script. */
export type Outcome = 'yes' | 'no' | 'exception';
export const OUTCOMES: Outcome[] = ['yes', 'no', 'exception'];

export const OUTCOME_LABEL: Record<Outcome, string> = { yes: 'Positive', no: 'Negative', exception: 'Exception' };
export const OUTCOME_SYMBOL: Record<Outcome, string> = { yes: '✓', no: '✗', exception: '⚠' };

/**
 * message — something you send (linked to a template).
 * exit    — the conversation ended without converting (not a fit, opted out).
 *
 * v1 also had 'goal' cards: destinations that meant "converted". They sat on
 * the canvas unconnected to the sequence, so v1.5.217 replaced them with
 * conversion marks (TrackerResponse.converts, TrackerNode.converts,
 * Tracker.conditions). normalizeTracker migrates old goal cards; their ids are
 * kept in Tracker.legacyGoals so contacts who reached one still count.
 */
export type NodeKind = 'message' | 'exit';

export interface TrackerNode {
  id: string;
  kind: NodeKind;
  title: string;
  /**
   * Message steps: the saved template holding its text and versions. On a
   * split-tested step this mirrors the first message still being sent, so a
   * reader that doesn't know `variants` still finds one.
   */
  templateId?: string;
  /** A split test: the different messages this step sends. See StepVariant. */
  variants?: StepVariant[];
  /** Message steps: sending this means they converted (e.g. the booking link). */
  converts?: boolean;
  /** Canvas position set by dragging. Absent = laid out automatically. */
  x?: number;
  y?: number;
}

/**
 * One message of a split-tested step. NOT wording variations — {Hey|Hi} inside
 * a message does that, untracked — but a different message altogether ("help
 * with a project" against "write a book"), each with its own template, its own
 * revisions and its own numbers.
 *
 * A step that was never split has one implicit variant, FIRST_VARIANT, so the
 * sends it made before the test started belong to message A.
 */
export interface StepVariant {
  id: string;
  /** "Message A". */
  name: string;
  templateId?: string;
  /** Not sent to anyone new; its numbers stay. */
  off?: boolean;
}

export const FIRST_VARIANT = 'a';
export const MAX_VARIANTS = 6;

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
  /** Giving this answer means they converted ("Yes, book it"). */
  converts?: boolean;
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
  /**
   * "Also converted when…": conditions (Contacts' advanced-search builder) for
   * conversions that happen outside the script — a tag, a field, a saved
   * search. Never applied by itself: a contact who matches is proposed for
   * confirmation (conversionsToConfirm), so a stray tag can't count as a sale.
   */
  conditions?: QueryGroup;
  /** Ids of v1 goal cards this flow had (see NodeKind). Reaching one = converted. */
  legacyGoals?: string[];
}

// ---- Per-contact state --------------------------------------------------------

/**
 * One thing that happened to a contact in a flow. Short keys because this is
 * stored on every contact in every flow, and a contact's record is one 8 KB
 * item in Chrome Sync mode.
 *   in — placed in the flow at step n
 *   mv — moved to step n by hand
 *   tx — step n's message was sent (version v; split-test message a, absent = FIRST_VARIANT)
 *   rx — they answered step n with response r (outcome o, label l), and moved to `to`
 */
export type TrackEvent =
  | { k: 'in'; at: number; n: string }
  | { k: 'mv'; at: number; n: string }
  | { k: 'tx'; at: number; n: string; v?: string; a?: string }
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
   * When they converted: a converting response or message (recorded with it),
   * or confirmed by hand. Kept off the capped log so it never falls off; the
   * log is also read (convertedAt), so marking a response as converting later
   * counts everyone who already gave it.
   */
  converted?: number;
  /**
   * When the user said "not yet" to the flow's "also converted when" rule for
   * them. Not proposed again; they can still be marked converted by hand.
   */
  notYet?: number;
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

const NODE_KINDS = new Set<NodeKind>(['message', 'exit']);
const OUTCOME_SET = new Set<Outcome>(OUTCOMES);

export function normalizeTracker(raw: unknown): Tracker | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id) return null;
  const nodes: TrackerNode[] = [];
  // v1 goal cards: dropped as steps, remembered as legacy goals; responses
  // that led to one become converting responses, and any conditions they had
  // become the flow's "also converted when" rule (any of them).
  const legacyGoals = new Set<string>(Array.isArray(o.legacyGoals) ? o.legacyGoals.filter((x): x is string => typeof x === 'string' && !!x) : []);
  const goalRules: QueryGroup[] = [];
  for (const n of Array.isArray(o.nodes) ? o.nodes : []) {
    if (!n || typeof n !== 'object') continue;
    const r = n as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id || nodes.some((x) => x.id === r.id)) continue;
    if (r.kind === 'goal') {
      legacyGoals.add(r.id);
      if (r.conditions && typeof r.conditions === 'object') {
        const q = normalizeQuery(r.conditions);
        if (!isQueryEmpty(q)) goalRules.push(q);
      }
      continue;
    }
    const kind: NodeKind = NODE_KINDS.has(r.kind as NodeKind) ? (r.kind as NodeKind) : 'message';
    const message = normalizeMessages(r);
    nodes.push({
      id: r.id,
      kind,
      title: typeof r.title === 'string' && r.title.trim() ? r.title : 'Untitled step',
      ...message,
      ...(kind === 'message' && r.converts === true ? { converts: true } : {}),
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
    const toGoal = typeof r.to === 'string' && legacyGoals.has(r.to);
    responses.push({
      id: r.id,
      from: r.from,
      outcome: OUTCOME_SET.has(r.outcome as Outcome) ? (r.outcome as Outcome) : 'exception',
      label: typeof r.label === 'string' && r.label.trim() ? r.label : OUTCOME_LABEL[(r.outcome as Outcome)] || 'Response',
      ...(typeof r.to === 'string' && ids.has(r.to) ? { to: r.to } : {}),
      ...(r.converts === true || toGoal ? { converts: true } : {}),
    });
  }
  let conditions: QueryGroup | undefined;
  if (o.conditions && typeof o.conditions === 'object') {
    const q = normalizeQuery(o.conditions);
    if (!isQueryEmpty(q)) conditions = q;
  }
  if (goalRules.length) {
    const all = conditions ? [conditions, ...goalRules] : goalRules;
    conditions = all.length === 1 ? all[0] : { type: 'group', id: `g_${o.id}_goals`, combinator: 'or', children: all };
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
    ...(conditions ? { conditions } : {}),
    ...(legacyGoals.size ? { legacyGoals: [...legacyGoals] } : {}),
  };
}

/** A step's `templateId` and `variants`, kept in step with each other. */
function normalizeMessages(r: Record<string, unknown>): Pick<TrackerNode, 'templateId' | 'variants'> {
  const own = typeof r.templateId === 'string' && r.templateId ? { templateId: r.templateId } : {};
  if (!Array.isArray(r.variants)) return own;
  const variants: StepVariant[] = [];
  for (const raw of r.variants) {
    if (!raw || typeof raw !== 'object') continue;
    const v = raw as Record<string, unknown>;
    if (typeof v.id !== 'string' || !v.id || variants.some((x) => x.id === v.id)) continue;
    variants.push({
      id: v.id,
      name: typeof v.name === 'string' && v.name.trim() ? v.name : `Message ${String.fromCharCode(65 + variants.length)}`,
      ...(typeof v.templateId === 'string' && v.templateId ? { templateId: v.templateId } : {}),
      ...(v.off === true ? { off: true } : {}),
    });
  }
  if (!variants.length) return own;
  // Something has to be sent.
  if (variants.every((v) => v.off)) delete variants[0].off;
  const templateId = variants.find((v) => !v.off)!.templateId;
  const mirror = templateId ? { templateId } : {};
  // Back to just the original message: an ordinary step again.
  if (variants.length === 1 && variants[0].id === FIRST_VARIANT) return mirror;
  return { ...mirror, variants };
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
 * The "Sales starter": opener → qualify → pitch → "yes, book it" (converted), with a no at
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
  const r = (from: TrackerNode, outcome: Outcome, label: string, to?: TrackerNode | 'converts'): TrackerResponse =>
    ({ id: newResponseId(now), from: from.id, outcome, label, ...(to === 'converts' ? { converts: true } : to ? { to: to.id } : {}) });
  const tracker: Tracker = {
    ...t,
    nodes: [opener, qualify, pitch, price, ai, notNow],
    responses: [
      r(opener, 'yes', 'Yes', qualify),
      r(opener, 'no', 'No', notNow),
      r(qualify, 'yes', 'Shared details', pitch),
      r(qualify, 'no', 'Not a fit', notNow),
      r(pitch, 'yes', 'Yes, book it', 'converts'),
      r(pitch, 'no', 'No thanks', notNow),
      r(pitch, 'exception', 'Too expensive', price),
      r(pitch, 'exception', 'How is AI any different?', ai),
      r(price, 'yes', 'Ok, book it', 'converts'),
      r(price, 'no', 'Still no', notNow),
      r(ai, 'yes', 'Ok, book it', 'converts'),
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
  const linked = new Set(allTrackersIn(settings).flatMap((t) => t.nodes.flatMap((n) => [n.templateId, ...stepVariants(n).map((v) => v.templateId)]).filter(Boolean) as string[]));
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

/**
 * The template behind a message step, when it still exists: the one for
 * `variantId` on a split-tested step, otherwise the first still being sent.
 */
export function stepTemplate(store: Pick<Store, 'settings'>, node: TrackerNode | undefined, variantId?: string): MessageTemplate | undefined {
  const id = variantId && node ? stepVariants(node).find((v) => v.id === variantId)?.templateId : node?.templateId;
  return id ? readTemplates(store).find((t) => t.id === id) : undefined;
}

// ---- Split tests --------------------------------------------------------------

/** The messages a step sends: its split test's, or the one implicit variant. */
export function stepVariants(node: TrackerNode): StepVariant[] {
  if (node.variants?.length) return node.variants;
  return [{ id: FIRST_VARIANT, name: 'Message A', ...(node.templateId ? { templateId: node.templateId } : {}) }];
}

export function isSplit(node: TrackerNode): boolean {
  return stepVariants(node).length > 1;
}

/** A variant's name, for people. Undefined on a step with one message — there is nothing to tell apart. */
export function variantName(node: TrackerNode | undefined, variantId: string | undefined): string | undefined {
  if (!node || !isSplit(node)) return undefined;
  return stepVariants(node).find((v) => v.id === (variantId || FIRST_VARIANT))?.name ?? 'Removed message';
}

/** `node` with one variant changed. Goes through normalizeTracker on save, which keeps templateId in step. */
export function patchVariant(node: TrackerNode, variantId: string, patch: Partial<StepVariant>): TrackerNode {
  if (!node.variants?.length) return 'templateId' in patch ? { ...node, templateId: patch.templateId } : node;
  return { ...node, variants: node.variants.map((v) => (v.id === variantId ? { ...v, ...patch } : v)) };
}

/** `node` with one more message to test, empty until its text is saved. */
export function addVariant(node: TrackerNode, now = Date.now()): { node: TrackerNode; id: string } {
  const all = stepVariants(node);
  const used = new Set(all.map((v) => v.name));
  let name = '';
  for (let i = 0; !name; i++) { const n = `Message ${String.fromCharCode(65 + i)}`; if (!used.has(n)) name = n; }
  const id = rid('sv', now);
  return { node: { ...node, variants: [...all, { id, name }] }, id };
}

export function removeVariant(node: TrackerNode, variantId: string): TrackerNode {
  const left = stepVariants(node).filter((v) => v.id !== variantId);
  return left.length ? { ...node, variants: left } : node;
}

/** FNV-1a with a final mix, so ids that differ in one character land far apart. */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * Which of a step's messages this contact gets. Worked out from their id, not
 * rolled, because it is asked several times for one send — the campaign that
 * sends it, the record of it, the panel's preview, on any computer — and every
 * answer has to be the same one. Over many contacts it is an even split.
 *
 * Each message gets a score per contact and the highest wins, so adding or
 * turning off a message only moves the contacts that message wins or loses.
 * Someone already sent one of them at this step keeps it. Messages with no
 * text yet are passed over.
 */
export function chooseVariant(store: Pick<Store, 'settings'>, node: TrackerNode, conv: Pick<Conversation, 'id' | 'trackers'>, trackerId: string): StepVariant {
  const on = stepVariants(node).filter((v) => !v.off);
  if (on.length < 2) return on[0] || stepVariants(node)[0];
  const templates = new Map(readTemplates(store).map((t) => [t.id, t]));
  const ready = on.filter((v) => v.templateId && templates.get(v.templateId)?.body.trim());
  if (ready.length < 2) return ready[0] || on[0];
  const log = conv.trackers?.[trackerId]?.log || [];
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (e.k !== 'tx' || e.n !== node.id) continue;
    const had = ready.find((v) => v.id === (e.a || FIRST_VARIANT));
    if (had) return had;
    break;
  }
  const score = (v: StepVariant) => hash32(`${conv.id}|${node.id}|${v.id}`);
  return ready.reduce((best, v) => (score(v) > score(best) ? v : best));
}

/** One step's message for one contact: which of its messages, which version, and the text. */
export interface StepMessage {
  nodeId: string;
  /** Absent for a step's original message (FIRST_VARIANT), which is also how it's logged. */
  variantId?: string;
  versionId: string;
  /** Still with its {{tokens}} and {a|b}. */
  body: string;
}

export function stepMessageFor(store: Pick<Store, 'settings'>, tracker: Tracker, nodeId: string, conv: Pick<Conversation, 'id' | 'trackers'>): StepMessage | null {
  const node = nodeById(tracker, nodeId);
  if (!node || node.kind !== 'message') return null;
  const variant = chooseVariant(store, node, conv, tracker.id);
  const tpl = stepTemplate(store, node, variant.id);
  if (!tpl || !tpl.body.trim()) return null;
  return { nodeId, ...(variant.id !== FIRST_VARIANT ? { variantId: variant.id } : {}), versionId: currentVersionId(tpl), body: tpl.body };
}

/** Sends each message needs before a split test is worth reading. */
export const MIN_SPLIT_SENDS = 30;

export interface SplitVerdict {
  /** early — a message has fewer than MIN_SPLIT_SENDS sends; close — no real difference yet; ahead — `leader` is. */
  state: 'early' | 'close' | 'ahead';
  leader?: StepVariant;
}

/**
 * How a step's split test stands, by positive answers per person sent. "Ahead"
 * takes a difference chance would produce less than about 1 time in 20
 * (two-proportion z-test of the best two), so three replies against two is
 * never called a winner. Null when fewer than two messages are being sent.
 */
export function splitVerdict(node: TrackerNode, stat: StepStat | undefined): SplitVerdict | null {
  const on = stepVariants(node).filter((v) => !v.off);
  if (on.length < 2) return null;
  const rows = on.map((v) => {
    const s = stat?.variants.find((x) => x.variantId === v.id);
    return { v, sent: s?.sent || 0, yes: s?.yes || 0 };
  });
  if (rows.some((r) => r.sent < MIN_SPLIT_SENDS)) return { state: 'early' };
  rows.sort((a, b) => b.yes / b.sent - a.yes / a.sent);
  const [a, b] = rows;
  const pooled = (a.yes + b.yes) / (a.sent + b.sent);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.sent + 1 / b.sent));
  const z = se > 0 ? (a.yes / a.sent - b.yes / b.sent) / se : 0;
  return z >= 1.96 ? { state: 'ahead', leader: a.v } : { state: 'close' };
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
 * Step `nodeId`'s message went out (version `versionId`, and `variantId` on a
 * split-tested step). Sending a step's
 * message also means that's where they are now, so a send at another step
 * moves them there.
 */
export function recordSent(conv: Conversation, trackerId: string, nodeId: string, versionId: string | undefined, now: number, converts = false, variantId?: string): Conversation {
  const cur = trackOf(conv, trackerId);
  if (!cur) return conv;
  const moved = cur.node !== nodeId;
  return withTrack(conv, trackerId, {
    ...cur,
    ...(converts && !cur.converted ? { converted: now } : {}),
    node: nodeId,
    since: moved ? now : cur.since,
    log: [...cur.log, { k: 'tx', at: now, n: nodeId, ...(versionId ? { v: versionId } : {}), ...(variantId && variantId !== FIRST_VARIANT ? { a: variantId } : {}) }],
  }, now);
}

/**
 * They answered step `nodeId`. Moves them to `to` when the response leads
 * somewhere; otherwise they stay put with the answer recorded.
 */
export function recordResponse(
  conv: Conversation, trackerId: string,
  r: { nodeId: string; responseId?: string; outcome: Outcome; label?: string; to?: string; converts?: boolean },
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
    ...(r.converts && !cur.converted ? { converted: now } : {}),
    node,
    since: node !== cur.node ? now : cur.since,
    log: [...cur.log, event],
  }, now);
}

/** Mark them converted by hand, or by confirming the flow's rule. */
export function markConverted(conv: Conversation, trackerId: string, now: number): Conversation {
  const cur = trackOf(conv, trackerId);
  if (!cur || cur.converted) return conv;
  return withTrack(conv, trackerId, { ...cur, converted: now }, now);
}

/** Undo a conversion marked by hand (a mis-click). Converting answers or sends in the log still count. */
export function unmarkConverted(conv: Conversation, trackerId: string, now: number): Conversation {
  const cur = trackOf(conv, trackerId);
  if (!cur || !cur.converted) return conv;
  const { converted: _c, ...rest } = cur;
  return withTrack(conv, trackerId, rest, now);
}

/** "Not yet": stop proposing the flow's "also converted when" rule for them. */
export function dismissRule(conv: Conversation, trackerId: string, now: number): Conversation {
  const cur = trackOf(conv, trackerId);
  if (!cur || cur.notYet) return conv;
  return withTrack(conv, trackerId, { ...cur, notYet: now }, now);
}

export function removeFrom(conv: Conversation, trackerId: string, now: number): Conversation {
  if (!trackOf(conv, trackerId)) return conv;
  return withTrack(conv, trackerId, null, now);
}

/**
 * When they converted, if they have: the recorded time, or the first converting
 * answer / converting send / v1 goal reached in their log — so a response
 * marked as converting later counts everyone who already gave it.
 */
export function convertedAt(tracker: Tracker, track: ContactTrack): number | undefined {
  let at = track.converted ?? Infinity;
  const responses = new Map(tracker.responses.map((r) => [r.id, r]));
  const sends = new Set(tracker.nodes.filter((n) => n.converts).map((n) => n.id));
  const legacy = new Set(tracker.legacyGoals || []);
  for (const e of track.log) {
    if (e.at >= at) continue;
    if (e.k === 'rx' && ((e.r && responses.get(e.r)?.converts) || (e.to && legacy.has(e.to)))) at = e.at;
    else if (e.k === 'tx' && sends.has(e.n)) at = e.at;
    else if ((e.k === 'in' || e.k === 'mv') && legacy.has(e.n)) at = e.at;
  }
  if (legacy.has(track.node)) at = Math.min(at, track.since);
  return at === Infinity ? undefined : at;
}

/**
 * Where a contact stands:
 *   converted — they converted (convertedAt), wherever they are in the flow
 *   lost      — at an exit step
 *   yourTurn  — at a message step whose message hasn't gone out since they got there
 *   waiting   — the message went out; waiting on their answer
 *   unknown   — their step was deleted from the flow
 */
export type TrackStatus = 'converted' | 'lost' | 'yourTurn' | 'waiting' | 'unknown';

export function trackStatus(tracker: Tracker, track: ContactTrack): TrackStatus {
  if (convertedAt(tracker, track) !== undefined) return 'converted';
  const node = nodeById(tracker, track.node);
  if (!node) return 'unknown';
  if (node.kind === 'exit') return 'lost';
  return lastSentHere(track) ? 'waiting' : 'yourTurn';
}

/**
 * Whether a flow card should offer a message to send. Not while they're
 * waiting on a step with no message one answer away: the only thing left to
 * offer would be the message they just got, so the card asks only how they
 * answered (moving them is still in the card's footer).
 */
export function offersNextMessage(tracker: Tracker, track: ContactTrack): boolean {
  const status = trackStatus(tracker, track);
  if (status === 'waiting') return downstreamMessages(tracker, track.node).length > 0;
  return true;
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

// ---- "Also converted when…" ---------------------------------------------------

export interface ConversionToConfirm {
  tracker: Tracker;
  conv: Conversation;
  track: ContactTrack;
}

/**
 * Contacts who match a flow's "also converted when" rule but aren't marked
 * converted: the "did they convert?" prompts. Left out: anyone converted or
 * at an exit, and anyone the user said "not yet" to. Nothing here changes
 * anyone — confirming is a trackerConvert.
 */
export function conversionsToConfirm(trackers: Tracker[], convs: Conversation[], ctx: QueryContext): ConversionToConfirm[] {
  const out: ConversionToConfirm[] = [];
  for (const tracker of trackers) {
    if (!tracker.conditions || isQueryEmpty(tracker.conditions)) continue;
    const open = contactsIn(tracker.id, convs).filter(({ track }) => {
      if (track.notYet) return false;
      const s = trackStatus(tracker, track);
      return s === 'yourTurn' || s === 'waiting' || s === 'unknown';
    });
    if (!open.length) continue;
    const matched = new Set(filterByQuery(open.map((p) => p.conv), tracker.conditions, ctx).map((c) => c.id));
    for (const p of open) if (matched.has(p.conv.id)) out.push({ tracker, ...p });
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
  /** The split-test message this is a version of. Version ids are only unique within one. */
  variantId: string;
  sent: number;
  replied: number;
  yes: number;
  no: number;
  exception: number;
}

/** One message of a split-tested step. Every step has at least FIRST_VARIANT once something was sent. */
export interface VariantStat {
  variantId: string;
  sent: number;
  replied: number;
  yes: number;
  no: number;
  exception: number;
  /** People who converted after it, where it was the last message of this step they'd had. */
  convertedAfter: number;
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
  variants: VariantStat[];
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
      s = { nodeId: id, now: 0, reached: 0, sent: 0, replied: 0, yes: 0, no: 0, exception: 0, convertedAfter: 0, responses: [], versions: [], variants: [] };
      steps.set(id, s);
    }
    return s;
  };
  for (const n of tracker.nodes) step(n.id);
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

    // When (if ever) this contact converted.
    const goalAt = convertedAt(tracker, track) ?? Infinity;

    // Per contact, per step: counted once each, however many times it happened.
    const reached = new Map<string, number>(); // node → first time reached
    const sent = new Set<string>();
    const replied = new Map<string, Outcome>(); // node → their first answer's outcome
    // Sends seen, by node + split-test message + version; and by node + message.
    const versionSent = new Map<string, { n: string; a: string; v: string; replied?: Outcome }>();
    const variantSent = new Map<string, { n: string; a: string; replied?: Outcome }>();
    const gave = new Set<string>(); // response keys counted for this contact
    const lastKeys = new Map<string, { version: string; variant: string }>(); // node → what was last sent
    const convertedOn = new Map<string, string>(); // node → the message last sent before they converted

    const reach = (n: string | undefined, at: number) => { if (n && !reached.has(n)) reached.set(n, at); };
    for (const e of track.log) {
      if (e.k === 'in' || e.k === 'mv') reach(e.n, e.at);
      else if (e.k === 'tx') {
        reach(e.n, e.at);
        sent.add(e.n);
        const v = e.v || 'v1';
        const a = e.a || FIRST_VARIANT;
        const keys = { version: `${e.n}|${a}|${v}`, variant: `${e.n}|${a}` };
        lastKeys.set(e.n, keys);
        if (!versionSent.has(keys.version)) versionSent.set(keys.version, { n: e.n, a, v });
        if (!variantSent.has(keys.variant)) variantSent.set(keys.variant, { n: e.n, a });
        if (goalAt !== Infinity && e.at <= goalAt) convertedOn.set(e.n, keys.variant);
      } else if (e.k === 'rx') {
        reach(e.n, e.at);
        reach(e.to, e.at);
        if (!replied.has(e.n)) {
          replied.set(e.n, e.o);
          const keys = lastKeys.get(e.n);
          if (keys) {
            versionSent.get(keys.version)!.replied = e.o;
            variantSent.get(keys.variant)!.replied = e.o;
          }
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
          if (goalAt !== Infinity && goalAt >= e.at) rs.convertedAfter++;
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
    for (const { n, a, v, replied: o } of versionSent.values()) {
      const s = step(n);
      let vs = s.versions.find((x) => x.versionId === v && x.variantId === a);
      if (!vs) { vs = { versionId: v, variantId: a, sent: 0, replied: 0, yes: 0, no: 0, exception: 0 }; s.versions.push(vs); }
      vs.sent++;
      if (o) { vs.replied++; vs[o]++; }
    }
    for (const [key, { n, a, replied: o }] of variantSent) {
      const s = step(n);
      let vs = s.variants.find((x) => x.variantId === a);
      if (!vs) { vs = { variantId: a, sent: 0, replied: 0, yes: 0, no: 0, exception: 0, convertedAfter: 0 }; s.variants.push(vs); }
      vs.sent++;
      if (o) { vs.replied++; vs[o]++; }
      if (convertedOn.get(n) === key) vs.convertedAfter++;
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

/**
 * Point a response at a step, or at nothing (`to` undefined = unlink). Returns
 * the flow unchanged when there is nothing to do, or the link makes no sense:
 * a step that doesn't exist, or a message leading to itself.
 */
export function linkResponse(tracker: Tracker, responseId: string, to: string | undefined): Tracker {
  const r = tracker.responses.find((x) => x.id === responseId);
  if (!r || r.to === to || (to !== undefined && (to === r.from || !nodeById(tracker, to)))) return tracker;
  return { ...tracker, responses: tracker.responses.map((x) => (x.id === responseId ? { ...x, to } : x)) };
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
export function describeNewResponse(tracker: Tracker, r: Pick<TrackerResponse, 'from' | 'outcome' | 'label' | 'to' | 'converts'>): string {
  const from = nodeById(tracker, r.from)?.title || 'this step';
  const kind = r.outcome === 'yes' ? 'a positive response' : r.outcome === 'no' ? 'a negative response' : 'an exception';
  const to = nodeById(tracker, r.to);
  const then = !to ? (r.converts ? '' : ', with no next step yet')
    : to.kind === 'exit' ? `, closing the conversation (“${to.title}”)`
    : `, answered by “${to.title}”`;
  return `Add “${r.label}” as ${kind} to “${from}”${r.converts ? ', counting as converted' : ''}${then}?`;
}

/**
 * A message as this contact will read it: one of each {a|b} picked, then
 * {{firstName}} / {{name}} filled in, the same way campaigns render them (campaigns.renderTemplate — repeated here
 * so the content script doesn't pull in the campaign engine). Unknown tokens
 * are left as they are, so a mistake is visible before it's sent.
 *
 * `seed` (contact + step + version) fixes which {a|b} options are picked: the
 * panel redraws constantly, and what is put in the message box has to be the
 * text that was on screen. Different contacts still get different wording.
 */
export function renderForContact(template: string, name: string, seed = name): string {
  const first = (name || '').trim().split(/\s+/)[0] || '';
  let i = 0;
  return pickVariation(template, () => hash32(`${seed}|${i++}`) / 2 ** 32)
    .replace(/\{\{\s*firstName\s*\}\}/gi, first)
    .replace(/\{\{\s*name\s*\}\}/gi, (name || '').trim());
}
