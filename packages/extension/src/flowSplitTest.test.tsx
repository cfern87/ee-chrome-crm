// @vitest-environment jsdom
// Conversation flows: split-tested messages (each tracked on its own), {a|b}
// wording in flow messages, and the "Enroll in conversation flow" action step.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, vi } from 'vitest';
import {
  normalizeTracker, placeIn, recordSent, recordResponse, flowStats, writeTrackers, readTrackers, chooseVariant, stepVariants,
  addVariant, removeVariant, patchVariant, isSplit, stepTemplate, splitVerdict, renderForContact, sweepFlowTemplates,
  type Tracker, type TrackerNode, type StepStat,
} from './tracker';
import { writeTemplates, readTemplates, type MessageTemplate } from './templates';
import { applyMutations } from './mutations';
import { stepsFor, campaignSendsFor, describePreset, normalizeSteps, needsConfirm, type PresetAction } from './presets';
import { EMPTY_STORE, type Conversation, type Store } from './storage';
import { TrackerPanel } from './dashboard/TrackerPanel';
import { ContactTracker } from './dashboard/ContactTracker';
import type { Mutation } from './mutations';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const conv = (id: string, extra: Partial<Conversation> = {}): Conversation =>
  ({ id, participantName: 'Ada Lovelace', participantId: id, lastMessage: '', lastMessageTime: 0, tags: [], archived: false, createdAt: 1, updatedAt: 1, chatUrl: `https://www.facebook.com/messages/t/${id}/`, ...extra });
const tpl = (id: string, body: string): MessageTemplate => ({ id, name: id, body, order: 0, createdAt: 1, trackerId: 'f1' });

const splitOpener: TrackerNode = {
  id: 'opener', kind: 'message', title: 'Opener', templateId: 't-project',
  variants: [{ id: 'a', name: 'Message A', templateId: 't-project' }, { id: 'b', name: 'Message B', templateId: 't-book' }],
};
const flow = (opener: TrackerNode = splitOpener): Tracker => ({
  id: 'f1', name: 'Sales', startNodeId: 'opener', order: 0, createdAt: 1,
  nodes: [opener, { id: 'pitch', kind: 'message', title: 'Pitch', templateId: 't-pitch' }],
  responses: [
    { id: 'r-yes', from: 'opener', outcome: 'yes', label: 'Yes', to: 'pitch' },
    { id: 'r-no', from: 'opener', outcome: 'no', label: 'No' },
    { id: 'r-book', from: 'pitch', outcome: 'yes', label: 'Book it', converts: true },
  ],
});
const BODIES: Record<string, string> = { 't-project': 'Work on a project?', 't-book': 'Write a book?', 't-pitch': '{Call|Chat} soon, {{firstName}}?' };
function store(convs: Conversation[], t = flow(), bodies = BODIES): Store {
  let settings = writeTrackers({}, [t], 10);
  settings = writeTemplates(settings, Object.entries(bodies).map(([id, b]) => tpl(id, b)), 10);
  return { ...EMPTY_STORE, conversations: Object.fromEntries(convs.map((c) => [c.id, c])), settings };
}
const action = (steps: PresetAction['steps']): PresetAction => ({ id: 'a1', label: 'A', order: 0, createdAt: 0, steps });
const enroll = action([{ kind: 'trackerEnroll', trackerId: 'f1' }]);
const people = (n: number) => Array.from({ length: n }, (_, i) => conv(`1000${i}`));

describe('split-test model', () => {
  it('a step never split has one message, and removing the added one makes it ordinary again', () => {
    const plain: TrackerNode = { id: 'n', kind: 'message', title: 'N', templateId: 't1' };
    expect(isSplit(plain)).toBe(false);
    const { node, id } = addVariant(plain);
    expect(stepVariants(node).map((v) => [v.name, v.templateId])).toEqual([['Message A', 't1'], ['Message B', undefined]]);
    const back = normalizeTracker({ ...flow(), nodes: [removeVariant(node, id)] })!.nodes[0];
    expect(back.variants).toBeUndefined();
    expect(back.templateId).toBe('t1');
  });

  it('templateId follows the first message still being sent, and one is always sent', () => {
    const off = normalizeTracker(flow(patchVariant(splitOpener, 'a', { off: true })))!.nodes[0];
    expect(off.templateId).toBe('t-book');
    const none = normalizeTracker(flow({ ...splitOpener, variants: splitOpener.variants!.map((v) => ({ ...v, off: true })) }))!.nodes[0];
    expect(none.variants!.filter((v) => !v.off)).toHaveLength(1);
  });

  it('splits people about evenly, gives the same answer every time, and keeps an earlier one', () => {
    const all = people(1000);
    const s = store([]);
    const node = readTrackers(s)[0].nodes[0];
    const pick = (c: Conversation) => chooseVariant(s, node, c, 'f1').id;
    const a = all.filter((c) => pick(c) === 'a').length;
    expect(a).toBeGreaterThan(430);
    expect(a).toBeLessThan(570);
    for (const c of all.slice(0, 20)) {
      const other = pick(c) === 'a' ? 'b' : 'a';
      expect(pick(c)).toBe(pick(c));
      expect(pick(recordSent(placeIn(c, 'f1', 'opener', 1), 'f1', 'opener', 'v1', 2, false, other))).toBe(other);
    }
  });

  it('a third message only takes people; nobody swaps between the first two', () => {
    const s = store([], flow(), { ...BODIES, 't-3': 'Third?' });
    const node = readTrackers(s)[0].nodes[0];
    const three = { ...node, variants: [...node.variants!, { id: 'c', name: 'Message C', templateId: 't-3' }] };
    for (const c of people(200)) {
      const now = chooseVariant(s, three, c, 'f1').id;
      if (now !== 'c') expect(now).toBe(chooseVariant(s, node, c, 'f1').id);
    }
  });

  it('never picks a message that is off or has no text', () => {
    const s = store([], flow(), { ...BODIES, 't-book': '  ' });
    expect(people(50).every((c) => chooseVariant(s, readTrackers(s)[0].nodes[0], c, 'f1').id === 'a')).toBe(true);
    const s2 = store([], flow(patchVariant(splitOpener, 'a', { off: true })));
    expect(people(50).every((c) => chooseVariant(s2, readTrackers(s2)[0].nodes[0], c, 'f1').id === 'b')).toBe(true);
  });

  it('the template clean-up leaves a split test’s templates alone', () => {
    const s = store([], flow(), { ...BODIES, 't-book': '' });
    expect(readTemplates({ settings: sweepFlowTemplates(s.settings, 20) as Store['settings'] }).map((t) => t.id)).toContain('t-book');
  });
});

describe('split-test numbers', () => {
  it('tracks each message on its own, though both are version "v1", and counts sends from before the split as A', () => {
    const at = (id: string) => placeIn(conv(id), 'f1', 'opener', 1);
    let a1 = recordSent(at('a1'), 'f1', 'opener', 'v1', 2); // before the split
    a1 = recordResponse(a1, 'f1', { nodeId: 'opener', outcome: 'no' }, 3);
    let b1 = recordSent(at('b1'), 'f1', 'opener', 'v1', 2, false, 'b');
    b1 = recordResponse(b1, 'f1', { nodeId: 'opener', responseId: 'r-yes', outcome: 'yes', to: 'pitch' }, 3);
    b1 = recordResponse(b1, 'f1', { nodeId: 'pitch', responseId: 'r-book', outcome: 'yes', converts: true }, 4);
    const b2 = recordSent(at('b2'), 'f1', 'opener', 'v1', 2, false, 'b');
    const st = flowStats(flow(), [a1, b1, b2]).steps.get('opener')!;
    expect(st.sent).toBe(3);
    expect(st.variants.find((v) => v.variantId === 'a')).toMatchObject({ sent: 1, replied: 1, yes: 0, no: 1, convertedAfter: 0 });
    expect(st.variants.find((v) => v.variantId === 'b')).toMatchObject({ sent: 2, replied: 1, yes: 1, no: 0, convertedAfter: 1 });
    expect(st.versions.map((v) => [v.variantId, v.versionId, v.sent])).toEqual([['a', 'v1', 1], ['b', 'v1', 2]]);
  });

  it('someone sent both: the answer and the conversion go to the one they had last', () => {
    let c = recordSent(placeIn(conv('x'), 'f1', 'opener', 1), 'f1', 'opener', 'v1', 2);
    c = recordSent(c, 'f1', 'opener', 'v1', 3, false, 'b');
    c = recordResponse(c, 'f1', { nodeId: 'opener', outcome: 'yes', converts: true }, 4);
    const v = flowStats(flow(), [c]).steps.get('opener')!.variants;
    expect(v.map((x) => [x.variantId, x.sent, x.yes, x.convertedAfter])).toEqual([['a', 1, 0, 0], ['b', 1, 1, 1]]);
  });

  it('only calls a winner when there is enough to go on', () => {
    const stat = (a: [number, number], b: [number, number]) => ({
      variants: [{ variantId: 'a', sent: a[0], yes: a[1] }, { variantId: 'b', sent: b[0], yes: b[1] }],
    }) as unknown as StepStat;
    expect(splitVerdict(splitOpener, undefined)).toEqual({ state: 'early' });
    expect(splitVerdict(splitOpener, stat([5, 0], [5, 5]))).toEqual({ state: 'early' });
    expect(splitVerdict(splitOpener, stat([100, 20], [100, 23]))).toEqual({ state: 'close' });
    expect(splitVerdict(splitOpener, stat([100, 10], [100, 30]))).toMatchObject({ state: 'ahead', leader: { id: 'b' } });
    expect(splitVerdict(patchVariant(splitOpener, 'a', { off: true }), stat([100, 10], [100, 30]))).toBeNull();
  });
});

describe('{a|b} in flow messages', () => {
  it('picks one wording per contact, the same one on every redraw, and fills in the name', () => {
    const seen = new Set<string>();
    for (const c of people(40)) {
      const text = renderForContact(BODIES['t-pitch'], c.participantName, c.id);
      expect(text).toBe(renderForContact(BODIES['t-pitch'], c.participantName, c.id));
      seen.add(text);
    }
    expect([...seen].sort()).toEqual(['Call soon, Ada?', 'Chat soon, Ada?']);
  });
});

describe('"Enroll in conversation flow"', () => {
  it('survives a save, asks before sending, and says what it does', () => {
    expect(normalizeSteps([{ kind: 'trackerEnroll', trackerId: 'f1', dryRun: true, junk: 1 }, { kind: 'trackerEnroll' }])).toEqual([{ kind: 'trackerEnroll', trackerId: 'f1', dryRun: true }]);
    expect(needsConfirm(enroll)).toBe(true);
    expect(describePreset(enroll, store([]))).toBe('enroll in flow “Sales” and send its first message');
  });

  it('sends each person one of the split-test messages and records that same one', () => {
    const all = people(30);
    const s = store(all);
    const sends = campaignSendsFor(enroll, all, s);
    expect(sends.map((x) => x.template).sort()).toEqual(['Work on a project?', 'Write a book?']);
    expect(sends.map((x) => x.flowMessage).sort()).toEqual(['Sales · Opener (Message A)', 'Sales · Opener (Message B)']);
    expect(sends.flatMap((x) => x.recipients)).toHaveLength(30);
    const after = applyMutations(s, all.flatMap((c) => stepsFor(enroll, c, s, 5))).store;
    for (const send of sends) {
      for (const r of send.recipients) {
        const track = after.conversations[r.threadId].trackers!.f1;
        expect(track.node).toBe('opener');
        const tx = track.log.find((e) => e.k === 'tx') as { a?: string };
        expect(stepTemplate(after, readTrackers(after)[0].nodes[0], tx.a || 'a')!.body).toBe(send.template);
      }
    }
    // Run again: they're in the flow now, so nobody is messaged twice.
    const again = Object.values(after.conversations);
    expect(campaignSendsFor(enroll, again, after)).toEqual([]);
    expect(again.flatMap((c) => stepsFor(enroll, c, after, 6))).toEqual([]);
  });

  it('enrolls nobody it can’t message', () => {
    const noLink = conv('n', { chatUrl: undefined });
    const s = store([noLink]);
    expect(stepsFor(enroll, noLink, s)).toEqual([]);
    expect(campaignSendsFor(enroll, [noLink], s)[0]).toMatchObject({ recipients: [], noChatLink: 1 });
    const unwritten = store([conv('c')], flow(), { 't-pitch': 'x' });
    expect(stepsFor(enroll, unwritten.conversations.c, unwritten)).toEqual([]);
    expect(campaignSendsFor(enroll, [unwritten.conversations.c], unwritten)).toEqual([]);
  });

  it('a dry run changes nothing, and the same enroll step twice sends once', () => {
    const c = conv('c');
    const s = store([c]);
    expect(stepsFor(action([{ kind: 'trackerEnroll', trackerId: 'f1', dryRun: true }]), c, s)).toEqual([]);
    const twice = action([...enroll.steps, ...enroll.steps]);
    expect(campaignSendsFor(twice, [c], s)).toHaveLength(1);
    expect(stepsFor(twice, c, s).map((m) => m.op)).toEqual(['trackerPlace', 'trackerSent']);
  });

  it('"add to campaign" with a split test’s second template records that message', () => {
    const c = placeIn(conv('c'), 'f1', 'opener', 1);
    expect(stepsFor(action([{ kind: 'addToCampaign', template: 'x', templateId: 't-book' }]), c, store([c]))).toEqual([
      { op: 'trackerSent', conversationId: 'c', trackerId: 'f1', nodeId: 'opener', versionId: 'v1', variantId: 'b' },
    ]);
  });
});

describe('on screen', () => {
  async function show(el: React.ReactElement, run: (host: HTMLElement) => void | Promise<void>) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => { root.render(el); });
    try { await run(host); } finally { act(() => root.unmount()); host.remove(); }
  }
  const press = (host: HTMLElement, text: string) => act(() => {
    [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

  it('a step’s message can be split, and says {a|b} works', async () => {
    const s = store([], flow({ id: 'opener', kind: 'message', title: 'Opener', templateId: 't-project' }));
    const mutate = vi.fn(async (_m: Mutation[]) => s);
    await show(<TrackerPanel store={s} mutate={mutate} onOpenContact={() => {}} />, (host) => {
      expect(host.textContent).toContain('{Hey|Hi} picks one at random');
      press(host, 'Split test another message');
      const saved = (mutate.mock.calls[0][0][0] as Extract<Mutation, { op: 'trackerSave' }>).tracker.nodes[0];
      expect(saved.variants!.map((v) => [v.name, v.templateId])).toEqual([['Message A', 't-project'], ['Message B', undefined]]);
    });
  });

  it('a split step shows both messages on its card and its numbers in the panel', async () => {
    const s = store([recordSent(placeIn(conv('x'), 'f1', 'opener', 1), 'f1', 'opener', 'v1', 2, false, 'b')]);
    const mutate = vi.fn(async (_m: Mutation[]) => s);
    await show(<TrackerPanel store={s} mutate={mutate} onOpenContact={() => {}} />, (host) => {
      const card = host.querySelector('[aria-label="Message step Opener"]')!;
      expect(card.textContent).toContain('Message A: Work on a project?');
      expect(card.textContent).toContain('Message B: Write a book?');
      expect(host.textContent).toContain('Too early to compare');
      expect(host.textContent).toContain('1 sent · 0% replied');
      press(host, 'Send only this one');
      const saved = (mutate.mock.calls[0][0][0] as Extract<Mutation, { op: 'trackerSave' }>).tracker.nodes[0];
      expect(saved.variants!.map((v) => !!v.off)).toEqual([false, true]);
    });
  });

  it('the contact card shows their message and records which one was sent', async () => {
    const c = people(20).find((x) => chooseVariant(store([]), flow().nodes[0], x, 'f1').id === 'b')!;
    const s = store([placeIn(c, 'f1', 'opener', 1)]);
    const mutate = vi.fn(async (_m: Mutation[]) => s);
    await show(<ContactTracker conv={s.conversations[c.id]} store={s} mutate={mutate} />, (host) => {
      expect(host.textContent).toContain('Write a book?');
      press(host, 'Mark as sent');
      expect(mutate.mock.calls[0][0]).toEqual([{ op: 'trackerSent', conversationId: c.id, trackerId: 'f1', nodeId: 'opener', versionId: 'v1', variantId: 'b' }]);
    });
  });
});
