// @vitest-environment jsdom
// v1.5 changes to conversation flows and campaigns:
//   * conversion is marked on what causes it — a response or a message sent —
//     plus a flow-wide "also converted when…" rule that is only ever proposed
//     for confirmation; v1 goal cards migrate to these;
//   * message steps no longer make a template until their text is saved, and
//     the empty ones v1 left behind are swept;
//   * the full message shows on a card;
//   * Past sends links older resends to their original and can resend to
//     everyone a campaign hasn't reached across all its runs.
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeTracker, writeTrackers, readTrackers, placeIn, moveTo, recordSent, recordResponse, conversionsToConfirm, convertedAt, trackStatus,
  flowStats, salesStarter, disposableFlowTemplates, sweepFlowTemplates,
  type Tracker,
} from './tracker';
import { readTemplates, writeTemplates, type MessageTemplate } from './templates';
import { applyMutations, type Mutation } from './mutations';
import { EMPTY_STORE, type Conversation, type Store } from './storage';
import type { QueryContext, QueryGroup } from './search';
import { TrackerPanel, previewLines } from './dashboard/TrackerPanel';
import { resetSyncedPrefs } from './ui/prefs';
import { createCampaign, withInferredResends, familyUnreached, familyReached, resendRoot, type Campaign } from './campaigns';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const booked: QueryGroup = {
  type: 'group', id: 'g', combinator: 'and',
  children: [{ type: 'condition', id: 'c', field: 'tags', op: 'hasAny', values: ['tag-booked'] }],
};

const flow = (over: Partial<Tracker> = {}): Tracker => ({
  id: 'f1', name: 'Sales', startNodeId: 'opener', order: 0, createdAt: 1,
  nodes: [
    { id: 'opener', kind: 'message', title: 'Opener', templateId: 't1' },
    { id: 'link', kind: 'message', title: 'Booking link', converts: true },
    { id: 'exit', kind: 'exit', title: 'Not now' },
  ],
  responses: [
    { id: 'r1', from: 'opener', outcome: 'yes', label: 'Yes', to: 'link' },
    { id: 'r2', from: 'opener', outcome: 'yes', label: 'Already booked', converts: true },
    { id: 'r3', from: 'opener', outcome: 'no', label: 'No', to: 'exit' },
  ],
  conditions: booked,
  ...over,
});

const conv = (id: string, extra: Partial<Conversation> = {}): Conversation =>
  ({ id, participantName: `Person ${id}`, participantId: id, lastMessage: '', lastMessageTime: 0, tags: [], archived: false, createdAt: 1, updatedAt: 1, ...extra });

const tpl = (id: string, body: string, trackerId?: string): MessageTemplate =>
  ({ id, name: id, body, order: 0, createdAt: 1, ...(trackerId ? { trackerId } : {}) });

function makeStore(convs: Conversation[], tracker = flow(), templates: MessageTemplate[] = [tpl('t1', 'Hi there', 'f1')]): Store {
  let settings = writeTrackers({}, [tracker], 10);
  settings = writeTemplates(settings, templates, 10);
  return {
    ...EMPTY_STORE, settings,
    tags: { 'tag-booked': { id: 'tag-booked', name: 'Booked', color: '#0a0', createdAt: 1 } },
    conversations: Object.fromEntries(convs.map((c) => [c.id, c])),
  };
}

const ctx = (s: Store): QueryContext => ({ now: 100, tags: s.tags, tagGroups: s.tagGroups, fieldDefs: s.fieldDefs, savedSearches: s.savedSearches });

describe('conversion', () => {
  it('migrates v1 goal cards: responses into them convert, their conditions become the flow rule', () => {
    const t = normalizeTracker({
      id: 'old', name: 'Old', startNodeId: 'a',
      nodes: [
        { id: 'a', kind: 'message', title: 'Pitch' },
        { id: 'g', kind: 'goal', title: 'Booked', conditions: booked },
        { id: 'g2', kind: 'goal', title: 'Bought' },
      ],
      responses: [{ id: 'r', from: 'a', outcome: 'yes', label: 'Yes', to: 'g' }, { id: 'r9', from: 'g', outcome: 'yes', label: 'x' }],
    })!;
    expect(t.nodes.map((n) => n.id)).toEqual(['a']);
    expect(t.responses).toEqual([{ id: 'r', from: 'a', outcome: 'yes', label: 'Yes', converts: true }]);
    expect(t.conditions?.children).toHaveLength(1);
    expect(t.legacyGoals).toEqual(['g', 'g2']);
    // Someone who reached a goal card under v1 still counts as converted.
    const old = { node: 'g', since: 5, started: 1, log: [{ k: 'in' as const, at: 1, n: 'a' }, { k: 'rx' as const, at: 5, n: 'a', r: 'r', o: 'yes' as const, to: 'g' }] };
    expect(convertedAt(t, old)).toBe(5);
    expect(trackStatus(t, old)).toBe('converted');
    // Saved again, the migration sticks.
    expect(normalizeTracker(JSON.parse(JSON.stringify(t)))).toEqual(t);
  });

  it('a converting answer or a converting send converts them, where they are', () => {
    const t = flow();
    const byAnswer = recordResponse(placeIn(conv('a'), 'f1', 'opener', 1), 'f1', { nodeId: 'opener', responseId: 'r2', outcome: 'yes', converts: true }, 3);
    expect(byAnswer.trackers!.f1).toMatchObject({ node: 'opener', converted: 3 });
    expect(trackStatus(t, byAnswer.trackers!.f1)).toBe('converted');

    const s = makeStore([placeIn(conv('b'), 'f1', 'link', 1)]);
    const sent = applyMutations(s, [{ op: 'trackerSent', conversationId: 'b', trackerId: 'f1', nodeId: 'link' }], 9).store;
    expect(sent.conversations.b.trackers!.f1.converted).toBe(9);
  });

  it('marking a response as converting later counts everyone who already gave it', () => {
    const before = flow({ responses: [{ id: 'r1', from: 'opener', outcome: 'yes', label: 'Yes', to: 'link' }] });
    const c = recordResponse(placeIn(conv('a'), 'f1', 'opener', 1), 'f1', { nodeId: 'opener', responseId: 'r1', outcome: 'yes', to: 'link' }, 4);
    const plain = { ...flow(), nodes: flow().nodes.map((n) => ({ ...n, converts: undefined })) };
    expect(flowStats({ ...plain, responses: before.responses }, [c]).converted).toBe(0);
    const marked = { ...plain, responses: [{ ...before.responses[0], converts: true }] };
    expect(flowStats(marked, [c]).converted).toBe(1);
  });

  it('the flow rule proposes matching contacts and never converts anyone by itself', () => {
    const a = placeIn(conv('a', { tags: ['tag-booked'] }), 'f1', 'opener', 1);
    const b = placeIn(conv('b'), 'f1', 'opener', 1); // doesn't match
    const c = recordResponse(placeIn(conv('c', { tags: ['tag-booked'] }), 'f1', 'opener', 1), 'f1', { nodeId: 'opener', responseId: 'r2', outcome: 'yes', converts: true }, 2); // converted
    const d = conv('d', { tags: ['tag-booked'] }); // not in the flow
    const e = moveTo(placeIn(conv('e', { tags: ['tag-booked'] }), 'f1', 'opener', 1), 'f1', 'exit', 2); // closed
    const s = makeStore([a, b, c, d, e]);
    expect(conversionsToConfirm(readTrackers(s), Object.values(s.conversations), ctx(s)).map((g) => g.conv.id)).toEqual(['a']);
    expect(s.conversations.a.trackers!.f1.converted).toBeUndefined();

    const notYet = applyMutations(s, [{ op: 'trackerNotYet', conversationId: 'a', trackerId: 'f1' }], 5).store;
    expect(conversionsToConfirm(readTrackers(notYet), Object.values(notYet.conversations), ctx(notYet))).toEqual([]);

    const confirmed = applyMutations(s, [{ op: 'trackerConvert', conversationId: 'a', trackerId: 'f1' }], 6).store;
    expect(confirmed.conversations.a.trackers!.f1).toMatchObject({ node: 'opener', converted: 6 });
    const undone = applyMutations(confirmed, [{ op: 'trackerUnconvert', conversationId: 'a', trackerId: 'f1' }], 7).store;
    expect(undone.conversations.a.trackers!.f1.converted).toBeUndefined();
  });

  it('the sales starter has no goal cards: "book it" answers convert', () => {
    const { tracker } = salesStarter('Sales', 0, 0, 1);
    expect(tracker.nodes.every((n) => n.kind === 'message' || n.kind === 'exit')).toBe(true);
    expect(tracker.responses.filter((r) => r.converts).map((r) => r.label)).toEqual(['Yes, book it', 'Ok, book it', 'Ok, book it']);
  });
});

describe('templates a flow makes', () => {
  it('only empty, flow-made templates that nothing references are disposable', () => {
    const tracker = flow();
    let settings = writeTrackers({}, [tracker], 10);
    settings = writeTemplates(settings, [
      tpl('t1', '', 'f1'), // empty but linked from a step — kept
      tpl('orphan', '', 'f1'), // empty, unlinked — goes
      tpl('written', 'Some text', 'f1'), // unlinked but has text — kept
      tpl('mine', ''), // user's own template — kept
      tpl('in-action', '', 'f1'), // referenced elsewhere in settings — kept
    ], 10);
    settings = { ...settings, presetActions: [{ id: 'p', steps: [{ templateId: 'in-action' }] }] };
    expect(disposableFlowTemplates(settings)).toEqual(['orphan']);
    const swept = sweepFlowTemplates(settings, 20)!;
    expect(readTemplates({ settings: swept }).map((t) => t.id).sort()).toEqual(['in-action', 'mine', 't1', 'written']);
    expect(sweepFlowTemplates(swept, 30)).toBe(swept); // nothing left to do: untouched
  });

  it('a save that relinks a step drops the empty template it had', () => {
    const s = makeStore([], flow(), [tpl('t1', '', 'f1'), tpl('lib', 'Library text')]);
    const relinked = flow({ nodes: flow().nodes.map((n) => (n.id === 'opener' ? { ...n, templateId: 'lib' } : n)) });
    const out = applyMutations(s, [{ op: 'trackerSave', tracker: relinked }], 20).store;
    expect(readTemplates(out).map((t) => t.id)).toEqual(['lib']);
  });

  it('deleting a flow drops its empty step templates and keeps the written ones', () => {
    const s = makeStore([], flow(), [tpl('t1', '', 'f1'), tpl('t2', 'Kept', 'f1')]);
    const out = applyMutations(s, [{ op: 'trackerDelete', trackerId: 'f1' }], 20).store;
    expect(readTemplates(out).map((t) => [t.id, t.trackerId])).toEqual([['t2', undefined]]);
  });
});

describe('flow page', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    resetSyncedPrefs();
    window.localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });
  const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  const click = (el: Element | undefined | null) => act(() => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

  it('a blank flow and a new message step make no template', () => {
    const mutate = vi.fn(async (_m: Mutation[]) => EMPTY_STORE);
    act(() => { root.render(<TrackerPanel store={EMPTY_STORE} mutate={mutate} onOpenContact={() => {}} />); });
    click(button('Blank flow'));
    const created = mutate.mock.calls[0][0][0] as Extract<Mutation, { op: 'trackerSave' }>;
    expect(created.templates).toBeUndefined();
    expect(created.tracker.nodes[0].templateId).toBeUndefined();

    const s = makeStore([]);
    act(() => { root.render(<TrackerPanel store={s} mutate={mutate} onOpenContact={() => {}} />); });
    click(button('+ Message'));
    const added = mutate.mock.calls.at(-1)![0][0] as Extract<Mutation, { op: 'trackerSave' }>;
    expect(added.templates).toBeUndefined();
    expect(added.tracker.nodes.at(-1)).toMatchObject({ kind: 'message' });
    expect(added.tracker.nodes.at(-1)!.templateId).toBeUndefined();
  });

  it('shows the whole message on a card, and no "+ Add a response" link', () => {
    const long = 'Hey! '.repeat(40).trim();
    const s = makeStore([], flow(), [tpl('t1', long, 'f1')]);
    act(() => { root.render(<TrackerPanel store={s} mutate={vi.fn()} onOpenContact={() => {}} />); });
    const preview = host.querySelector('[aria-label="Message step Opener"] [data-testid="step-preview"]') as HTMLElement;
    expect(preview.textContent).toBe(long);
    expect(preview.style.whiteSpace).toBe('pre-wrap');
    expect(host.textContent).not.toContain('Add a response');
  });

  it('has no "+ Goal"; marks converting answers and sends on their cards', () => {
    const s = makeStore([]);
    act(() => { root.render(<TrackerPanel store={s} mutate={vi.fn()} onOpenContact={() => {}} />); });
    expect(button('+ Goal')).toBeUndefined();
    expect(host.querySelector('[aria-label="Message step Booking link"]')!.textContent).toContain('Converts');
    expect(host.querySelector('[aria-label="Message step Opener"] [aria-label="Counts as converted"]')).not.toBeNull();
  });

  it('the Conversion panel lists what converts and confirms the rule’s matches', () => {
    const a = placeIn(conv('a', { tags: ['tag-booked'] }), 'f1', 'opener', 1);
    const s = makeStore([a]);
    const mutate = vi.fn(async (_m: Mutation[]) => s);
    act(() => { root.render(<TrackerPanel store={s} mutate={mutate} onOpenContact={() => {}} />); });
    // On the canvas its own Conversion button says it; on the other views the title bar does, and leads here.
    expect(button('🏁 Conversion · 1 to confirm')).toBeDefined();
    click(button('People'));
    click(button('🏁 1 to confirm'));
    expect(host.textContent).toContain('They give a converting answer');
    expect(host.textContent).toContain('Already booked');
    expect(host.textContent).toContain('💬 Booking link');
    expect(host.textContent).toContain('To confirm (1)');
    click(button('Confirm'));
    expect(mutate).toHaveBeenLastCalledWith([{ op: 'trackerConvert', conversationId: 'a', trackerId: 'f1' }]);
    click(button('Not yet'));
    expect(mutate).toHaveBeenLastCalledWith([{ op: 'trackerNotYet', conversationId: 'a', trackerId: 'f1' }]);
  });
});

describe('card preview size', () => {
  it('grows a line per wrapped line and per paragraph', () => {
    expect(previewLines('')).toBe(1);
    expect(previewLines('Short')).toBe(1);
    expect(previewLines('a\nb\nc')).toBe(3);
    expect(previewLines('word '.repeat(30))).toBeGreaterThanOrEqual(4);
    expect(previewLines('x'.repeat(100))).toBeGreaterThanOrEqual(3); // one long word still wraps
  });
});

describe('campaign families', () => {
  const run = (id: string, at: number, name: string, statuses: Record<string, 'sent' | 'error'>, over: Partial<Campaign> = {}): Campaign => {
    const c = createCampaign({ template: 'Hi', name, recipients: Object.keys(statuses).map((t) => ({ threadId: t, participantName: t })) });
    return { ...c, id, createdAt: at, status: 'completed', recipients: c.recipients.map((r) => ({ ...r, status: statuses[r.threadId] })), ...over };
  };
  const legacy = (name: string) => ({ source: { parts: [{ title: `Failed sends from “${name}”`, criteria: [] }] } });

  it('links resends made before resendOf existed, through a chain of resends', () => {
    const a = run('A', 1, 'Promo', { p1: 'sent', p2: 'error', p3: 'error', p4: 'error' });
    const b = run('B', 2, 'Promo template', { p2: 'sent', p3: 'error' }, legacy('Promo'));
    const c = run('C', 3, 'Promo template 2', { p3: 'error' }, legacy('Promo template'));
    const unrelated = run('D', 4, 'Other', { p9: 'error' }, legacy('Promo')); // shares no failed contact
    const linked = withInferredResends([a, b, c, unrelated]);
    expect(linked.map((x) => resendRoot(x))).toEqual(['A', 'A', 'A', 'D']);
    expect(a.resendOf).toBeUndefined(); // nothing written back
  });

  it('who the whole campaign has reached, and who it still hasn’t', () => {
    const a = run('A', 1, 'Promo', { p1: 'sent', p2: 'error', p3: 'error', p4: 'error' });
    const b = run('B', 2, 'Promo (resend)', { p2: 'sent', p3: 'error' }, { resendOf: 'A' });
    expect(familyReached([b, a]).sort()).toEqual(['p1', 'p2']);
    // p3 failed twice, p4 was never resent: both are still to reach.
    expect(familyUnreached([b, a]).map((r) => r.threadId).sort()).toEqual(['p3', 'p4']);
  });
});
