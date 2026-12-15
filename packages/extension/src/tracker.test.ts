// @vitest-environment node
// Conversation tracker (beta): the flow model, a contact's place in it, the
// statistics, the mutations that move people, and the action steps.
import { describe, it, expect } from 'vitest';
import {
  normalizeTracker, placeIn, recordSent, recordResponse, moveTo, removeFrom, trackStatus, lastSentHere,
  flowStats, layoutColumns, salesStarter, readTrackers, writeTrackers, describeNewResponse, deleteNode,
  downstreamMessages, renderForContact, MAX_TRACK_LOG, offersNextMessage,
  type Tracker, type ContactTrack,
} from './tracker';
import {
  createRevision, useVersion, editCurrentVersion, templateVersions, currentVersionId, versionLabel,
  readTemplates, writeTemplates, type MessageTemplate,
} from './templates';
import { applyMutations } from './mutations';
import { stepsFor, campaignSendsFor, describePreset, normalizeSteps, type PresetAction } from './presets';

const normalizePresetStep = (raw: unknown) => normalizeSteps([raw])[0] ?? null;
import { mergeSettings } from './settingsMerge';
import { EMPTY_STORE, type Conversation, type Store } from './storage';

const conv = (id = 'c1', extra: Partial<Conversation> = {}): Conversation =>
  ({ id, participantName: 'Ada Lovelace', participantId: id, lastMessage: '', lastMessageTime: 0, tags: [], archived: false, createdAt: 1, updatedAt: 1, chatUrl: `https://www.facebook.com/messages/t/${id}/`, ...extra });

/** opener → (yes) pitch → (yes, converts) / (⚠ price) reframe → (yes, converts); opener → (no) lost */
function flow(): Tracker {
  return {
    id: 'f1', name: 'Sales', startNodeId: 'opener', order: 0, createdAt: 1,
    nodes: [
      { id: 'opener', kind: 'message', title: 'Opener', templateId: 't-opener' },
      { id: 'pitch', kind: 'message', title: 'Pitch', templateId: 't-pitch' },
      { id: 'reframe', kind: 'message', title: 'Price reframe', templateId: 't-reframe' },
      { id: 'lost', kind: 'exit', title: 'Not now' },
    ],
    responses: [
      { id: 'r-yes', from: 'opener', outcome: 'yes', label: 'Yes', to: 'pitch' },
      { id: 'r-no', from: 'opener', outcome: 'no', label: 'No', to: 'lost' },
      { id: 'r-book', from: 'pitch', outcome: 'yes', label: 'Book it', converts: true },
      { id: 'r-price', from: 'pitch', outcome: 'exception', label: 'Too expensive', to: 'reframe' },
      { id: 'r-ok', from: 'reframe', outcome: 'yes', label: 'Ok', converts: true },
    ],
  };
}

const tpl = (id: string, body: string): MessageTemplate => ({ id, name: id, body, order: 0, createdAt: 1, trackerId: 'f1' });

function store(convs: Conversation[] = [conv()], tracker = flow()): Store {
  let settings = writeTrackers({}, [tracker], 10);
  settings = writeTemplates(settings, [tpl('t-opener', 'Hi {{firstName}}!'), tpl('t-pitch', 'Want a call?'), tpl('t-reframe', 'It pays for itself.')], 10);
  return { ...EMPTY_STORE, conversations: Object.fromEntries(convs.map((c) => [c.id, c])), settings };
}

describe('flow model', () => {
  it('drops responses from or to steps that do not exist, and keeps a valid start', () => {
    const t = normalizeTracker({
      id: 'x', name: 'X', startNodeId: 'gone',
      nodes: [{ id: 'a', kind: 'message', title: 'A' }, { id: 'b', kind: 'weird', title: '' }],
      responses: [
        { id: 'r1', from: 'a', outcome: 'yes', label: 'Yes', to: 'b' },
        { id: 'r2', from: 'nope', outcome: 'no', label: 'No' },
        { id: 'r3', from: 'a', outcome: 'bogus', label: 'Hm', to: 'nowhere' },
      ],
    })!;
    expect(t.startNodeId).toBe('a');
    expect(t.nodes[1]).toMatchObject({ kind: 'message', title: 'Untitled step' });
    expect(t.responses.map((r) => r.id)).toEqual(['r1', 'r3']);
    expect(t.responses[1]).toMatchObject({ outcome: 'exception' });
    expect(t.responses[1].to).toBeUndefined();
  });

  it('lays steps out by distance from the start, unreachable ones last', () => {
    const t = { ...flow(), nodes: [...flow().nodes, { id: 'island', kind: 'message' as const, title: 'Island' }] };
    expect(layoutColumns(t).map((c) => c.map((n) => n.id))).toEqual([['opener'], ['pitch', 'lost'], ['reframe'], ['island']]);
  });

  it('lists the messages one answer away, with the answers that lead there', () => {
    const d = downstreamMessages(flow(), 'pitch');
    expect(d.map((x) => [x.node.id, x.via.map((v) => v.id)])).toEqual([['reframe', ['r-price']]]);
  });

  it('offers no message to send while they are waiting on a last step', () => {
    const t = flow();
    const at = (node: string, log: ContactTrack['log']): ContactTrack => ({ node, since: 1, log });
    // Last step (reframe has no message after it): sent → just ask how they answered.
    expect(offersNextMessage(t, at('reframe', [{ k: 'tx', n: 'reframe', at: 2 }]))).toBe(false);
    // Not sent yet → the step's own message is offered.
    expect(offersNextMessage(t, at('reframe', []))).toBe(true);
    // Sent, with a message one answer away → that one is offered.
    expect(offersNextMessage(t, at('pitch', [{ k: 'tx', n: 'pitch', at: 2 }]))).toBe(true);
  });

  it('deleting a step drops its responses and unhooks arrows into it', () => {
    const t = deleteNode(flow(), 'pitch');
    expect(t.nodes.some((n) => n.id === 'pitch')).toBe(false);
    expect(t.responses.find((r) => r.id === 'r-yes')?.to).toBeUndefined();
    expect(t.responses.some((r) => r.from === 'pitch')).toBe(false);
  });

  it('the sales starter is a connected flow whose messages are its own templates', () => {
    const { tracker, templates } = salesStarter('Sales', 0, 0, 5);
    expect(templates).toHaveLength(tracker.nodes.filter((n) => n.kind === 'message').length);
    expect(templates.every((t) => t.trackerId === tracker.id)).toBe(true);
    expect(layoutColumns(tracker).flat()).toHaveLength(tracker.nodes.length);
    expect(tracker.responses.filter((r) => r.outcome === 'exception').map((r) => r.label)).toEqual(['Too expensive', 'How is AI any different?']);
  });

  it('describes a new response in one plain sentence', () => {
    expect(describeNewResponse(flow(), { from: 'pitch', outcome: 'exception', label: 'Need to ask my wife', to: 'reframe' }))
      .toBe('Add “Need to ask my wife” as an exception to “Pitch”, answered by “Price reframe”?');
    expect(describeNewResponse(flow(), { from: 'opener', outcome: 'yes', label: 'Sure', converts: true }))
      .toContain('counting as converted');
    expect(describeNewResponse(flow(), { from: 'opener', outcome: 'no', label: 'Busy' })).toContain('with no next step yet');
  });

  it('fills in the contact’s name the way campaigns do', () => {
    expect(renderForContact('Hi {{firstName}} ({{ name }}) {{other}}', 'Ada Lovelace')).toBe('Hi Ada (Ada Lovelace) {{other}}');
  });
});

describe('a contact moving through a flow', () => {
  const t = flow();
  it('is their turn when placed, waiting once sent, and moves on an answer', () => {
    let c = placeIn(conv(), 'f1', 'opener', 100);
    expect(trackStatus(t, c.trackers!.f1)).toBe('yourTurn');
    c = recordSent(c, 'f1', 'opener', 'v1', 200);
    expect(trackStatus(t, c.trackers!.f1)).toBe('waiting');
    expect(lastSentHere(c.trackers!.f1)?.at).toBe(200);
    c = recordResponse(c, 'f1', { nodeId: 'opener', responseId: 'r-yes', outcome: 'yes', to: 'pitch' }, 300);
    expect(c.trackers!.f1).toMatchObject({ node: 'pitch', since: 300 });
    expect(trackStatus(t, c.trackers!.f1)).toBe('yourTurn');
    c = recordResponse(c, 'f1', { nodeId: 'pitch', responseId: 'r-book', outcome: 'yes' }, 400);
    expect(trackStatus(t, c.trackers!.f1)).toBe('converted');
  });

  it('an answer with no next step leaves them put, and it is their turn again', () => {
    let c = placeIn(conv(), 'f1', 'pitch', 100);
    c = recordSent(c, 'f1', 'pitch', 'v1', 110);
    c = recordResponse(c, 'f1', { nodeId: 'pitch', outcome: 'exception', label: 'Need to think' }, 120);
    expect(c.trackers!.f1.node).toBe('pitch');
    expect(trackStatus(t, c.trackers!.f1)).toBe('yourTurn');
  });

  it('placing someone already in the flow leaves them unless restarting', () => {
    const c = recordSent(placeIn(conv(), 'f1', 'opener', 100), 'f1', 'opener', 'v1', 110);
    expect(placeIn(c, 'f1', 'pitch', 200)).toBe(c);
    expect(placeIn(c, 'f1', 'pitch', 200, true).trackers!.f1).toMatchObject({ node: 'pitch', log: [{ k: 'in', n: 'pitch' }] });
  });

  it('a send at another step moves them there; moving and removing work', () => {
    let c = placeIn(conv(), 'f1', 'opener', 100);
    c = recordSent(c, 'f1', 'reframe', 'v1', 200);
    expect(c.trackers!.f1).toMatchObject({ node: 'reframe', since: 200 });
    c = moveTo(c, 'f1', 'lost', 300);
    expect(trackStatus(t, c.trackers!.f1)).toBe('lost');
    c = removeFrom(c, 'f1', 400);
    expect(c.trackers).toBeUndefined();
  });

  it('caps the log', () => {
    let c = placeIn(conv(), 'f1', 'opener', 1);
    for (let i = 0; i < MAX_TRACK_LOG + 20; i++) c = recordSent(c, 'f1', 'opener', 'v1', 2 + i);
    expect(c.trackers!.f1.log).toHaveLength(MAX_TRACK_LOG);
  });
});

describe('flow statistics', () => {
  const t = flow();
  // A: opener(v1) → yes → pitch → ⚠ price → reframe → yes (converts)
  let a = placeIn(conv('a'), 'f1', 'opener', 1);
  a = recordSent(a, 'f1', 'opener', 'v1', 2);
  a = recordResponse(a, 'f1', { nodeId: 'opener', responseId: 'r-yes', outcome: 'yes', to: 'pitch' }, 3);
  a = recordSent(a, 'f1', 'pitch', 'v1', 4);
  a = recordResponse(a, 'f1', { nodeId: 'pitch', responseId: 'r-price', outcome: 'exception', label: 'Too expensive', to: 'reframe' }, 5);
  a = recordSent(a, 'f1', 'reframe', 'v1', 6);
  a = recordResponse(a, 'f1', { nodeId: 'reframe', responseId: 'r-ok', outcome: 'yes' }, 7);
  // B: opener(v2) → no → lost
  let b = placeIn(conv('b'), 'f1', 'opener', 1);
  b = recordSent(b, 'f1', 'opener', 'v2', 2);
  b = recordResponse(b, 'f1', { nodeId: 'opener', responseId: 'r-no', outcome: 'no', to: 'lost' }, 3);
  // C: opener(v2), no answer yet
  const c = recordSent(placeIn(conv('c'), 'f1', 'opener', 1), 'f1', 'opener', 'v2', 2);
  // D: in another flow only
  const d = placeIn(conv('d'), 'other', 'x', 1);
  const s = flowStats(t, [a, b, c, d]);

  it('counts people by status', () => {
    expect(s).toMatchObject({ entered: 3, converted: 1, lost: 1, waiting: 1, yourTurn: 0, active: 1 });
  });

  it('counts each step once per person: sent, replied and outcome split', () => {
    expect(s.steps.get('opener')).toMatchObject({ reached: 3, sent: 3, replied: 2, yes: 1, no: 1, exception: 0, now: 1, convertedAfter: 1 });
    expect(s.steps.get('pitch')).toMatchObject({ reached: 1, sent: 1, replied: 1, exception: 1, convertedAfter: 1 });
    expect(s.steps.get('reframe')).toMatchObject({ now: 1, reached: 1, convertedAfter: 1 });
  });

  it('credits each answer to the version last sent', () => {
    const v = s.steps.get('opener')!.versions;
    expect(v.find((x) => x.versionId === 'v1')).toMatchObject({ sent: 1, replied: 1, yes: 1 });
    expect(v.find((x) => x.versionId === 'v2')).toMatchObject({ sent: 2, replied: 1, no: 1, yes: 0 });
  });

  it('ranks objections and says whether people still converted', () => {
    expect(s.objections).toHaveLength(1);
    expect(s.objections[0]).toMatchObject({ label: 'Too expensive', count: 1, convertedAfter: 1, nodeId: 'pitch' });
  });

  it('counts a response not in the flow by its label', () => {
    let e = placeIn(conv('e'), 'f1', 'pitch', 1);
    e = recordResponse(e, 'f1', { nodeId: 'pitch', outcome: 'exception', label: 'How is AI different?' }, 2);
    const s2 = flowStats(t, [e]);
    expect(s2.objections[0]).toMatchObject({ label: 'How is AI different?', response: null, count: 1, convertedAfter: 0 });
  });
});

describe('template revisions', () => {
  const base = tpl('t', 'First text');
  it('a revision keeps the original as v1 and makes the new text current', () => {
    const r = createRevision(base, 'Second text', 'shorter', 50);
    expect(r.id).toBe('t');
    expect(r.body).toBe('Second text');
    expect(templateVersions(r).map((v) => v.body)).toEqual(['First text', 'Second text']);
    expect(templateVersions(r)[0].id).toBe('v1');
    expect(versionLabel(r, currentVersionId(r))).toBe('v2');
  });
  it('can switch back to an earlier version, and a plain edit fixes the current one in place', () => {
    const r = createRevision(base, 'Second text', '', 50);
    const back = useVersion(r, 'v1', 60);
    expect(back.body).toBe('First text');
    expect(currentVersionId(back)).toBe('v1');
    const fixed = editCurrentVersion(back, 'First text, fixed', 70);
    expect(templateVersions(fixed).map((v) => v.body)).toEqual(['First text, fixed', 'Second text']);
  });
  it('versions survive a save and load', () => {
    const r = createRevision(base, 'Second text', 'note', 50);
    const loaded = readTemplates({ settings: writeTemplates({}, [r], 60) })[0];
    expect(loaded.versions).toHaveLength(2);
    expect(loaded.currentVersion).toBe(r.currentVersion);
    expect(loaded.trackerId).toBe('f1');
  });
});

describe('tracker mutations', () => {
  it('places at the start by default and resolves where a response leads from the flow', () => {
    const s0 = store();
    const { store: s1 } = applyMutations(s0, [
      { op: 'trackerPlace', conversationId: 'c1', trackerId: 'f1' },
      { op: 'trackerSent', conversationId: 'c1', trackerId: 'f1', nodeId: 'opener', versionId: 'v1' },
      { op: 'trackerRespond', conversationId: 'c1', trackerId: 'f1', nodeId: 'opener', responseId: 'r-yes', outcome: 'no' },
    ], 100);
    const track = s1.conversations.c1.trackers!.f1;
    expect(track.node).toBe('pitch');
    // The flow's own outcome wins over what the caller guessed.
    expect(track.log[2]).toMatchObject({ k: 'rx', o: 'yes', l: 'Yes', to: 'pitch' });
  });

  it('ignores a flow that no longer exists, but can still remove from it', () => {
    const c = placeIn(conv(), 'gone', 'x', 1);
    const s0 = store([c]);
    expect(applyMutations(s0, [{ op: 'trackerPlace', conversationId: 'c1', trackerId: 'gone2' }]).changed).toBe(false);
    expect(applyMutations(s0, [{ op: 'trackerRemove', conversationId: 'c1', trackerId: 'gone' }]).store.conversations.c1.trackers).toBeUndefined();
  });

  it('adds a response with a new step and its template, so a respond in the same batch follows it', () => {
    const s0 = store([placeIn(conv(), 'f1', 'pitch', 1)]);
    const node = { id: 'n-wife', kind: 'message' as const, title: 'Bring them in', templateId: 't-wife' };
    const response = { id: 'r-wife', from: 'pitch', outcome: 'exception' as const, label: 'Ask my wife', to: 'n-wife' };
    const { store: s1 } = applyMutations(s0, [
      { op: 'trackerAddResponse', trackerId: 'f1', response, node, template: tpl('t-wife', '') },
      { op: 'trackerRespond', conversationId: 'c1', trackerId: 'f1', nodeId: 'pitch', responseId: 'r-wife', outcome: 'exception' },
    ], 100);
    const t = readTrackers(s1)[0];
    expect(t.nodes.some((n) => n.id === 'n-wife')).toBe(true);
    expect(t.responses.some((r) => r.id === 'r-wife')).toBe(true);
    expect(readTemplates(s1).some((x) => x.id === 't-wife')).toBe(true);
    expect(s1.conversations.c1.trackers!.f1.node).toBe('n-wife');
  });

  it('deleting a flow keeps its templates, ungrouped', () => {
    const { store: s1 } = applyMutations(store(), [{ op: 'trackerDelete', trackerId: 'f1' }], 100);
    expect(readTrackers(s1)).toHaveLength(0);
    expect(readTemplates(s1).length).toBe(3);
    expect(readTemplates(s1).every((t) => !t.trackerId)).toBe(true);
  });

  it('flows merge record by record across machines', () => {
    const a = writeTrackers({}, [flow()], 10);
    const other = { ...flow(), id: 'f2', name: 'Other', createdAt: 2 };
    const b = writeTrackers(a, [flow(), other], 20);
    const renamed = writeTrackers(a, [{ ...flow(), name: 'Renamed' }], 30);
    const merged = mergeSettings(b, renamed);
    expect(readTrackers({ settings: merged }).map((t) => t.name).sort()).toEqual(['Other', 'Renamed']);
  });
});

describe('tracker steps in actions', () => {
  const action = (steps: PresetAction['steps']): PresetAction => ({ id: 'a1', label: 'A', order: 0, createdAt: 0, steps });

  it('normalizes the four step kinds', () => {
    expect(normalizePresetStep({ kind: 'trackerPlace', trackerId: 'f1', nodeId: 'pitch' })).toEqual({ kind: 'trackerPlace', trackerId: 'f1', nodeId: 'pitch' });
    expect(normalizePresetStep({ kind: 'trackerRespond', trackerId: 'f1', outcome: 'nonsense' })).toEqual({ kind: 'trackerRespond', trackerId: 'f1', outcome: 'yes' });
    expect(normalizePresetStep({ kind: 'trackerSendNext', trackerId: 'f1', dryRun: true })).toEqual({ kind: 'trackerSendNext', trackerId: 'f1', dryRun: true });
    expect(normalizePresetStep({ kind: 'trackerRemove' })).toBeNull();
  });

  it('place and respond become tracker mutations; respond uses their step’s response of that outcome', () => {
    const s = store([placeIn(conv(), 'f1', 'pitch', 1)]);
    const m = stepsFor(action([{ kind: 'trackerRespond', trackerId: 'f1', outcome: 'exception' }]), s.conversations.c1, s, 5);
    expect(m).toEqual([{ op: 'trackerRespond', conversationId: 'c1', trackerId: 'f1', nodeId: 'pitch', outcome: 'exception', responseId: 'r-price' }]);
    const p = stepsFor(action([{ kind: 'trackerPlace', trackerId: 'f1' }]), conv('c2'), s, 5);
    expect(p).toEqual([{ op: 'trackerPlace', conversationId: 'c2', trackerId: 'f1' }]);
  });

  it('"send their next flow message" queues one campaign per step for whoever’s turn it is, and records the send', () => {
    const turnAtOpener = placeIn(conv('x'), 'f1', 'opener', 1);
    const turnAtOpener2 = placeIn(conv('y'), 'f1', 'opener', 1);
    const waiting = recordSent(placeIn(conv('z'), 'f1', 'opener', 1), 'f1', 'opener', 'v1', 2);
    const atPitch = placeIn(conv('w'), 'f1', 'pitch', 1);
    const noLink = placeIn(conv('n', { chatUrl: undefined }), 'f1', 'pitch', 1);
    const s = store([turnAtOpener, turnAtOpener2, waiting, atPitch, noLink]);
    const a = action([{ kind: 'trackerSendNext', trackerId: 'f1' }]);
    const sends = campaignSendsFor(a, Object.values(s.conversations), s);
    expect(sends.map((x) => [x.template, x.recipients.map((r) => r.threadId), x.noChatLink])).toEqual([
      ['Hi {{firstName}}!', ['x', 'y'], 0],
      ['Want a call?', ['w'], 1],
    ]);
    expect(stepsFor(a, s.conversations.x, s, 5)).toEqual([{ op: 'trackerSent', conversationId: 'x', trackerId: 'f1', nodeId: 'opener', versionId: 'v1' }]);
    expect(stepsFor(a, s.conversations.z, s, 5)).toEqual([]);
    expect(stepsFor(a, s.conversations.n, s, 5)).toEqual([]);
  });

  it('"add to campaign" with a flow’s template records that step as sent', () => {
    const s = store([placeIn(conv(), 'f1', 'opener', 1)]);
    const m = stepsFor(action([{ kind: 'addToCampaign', template: 'Want a call?', templateId: 't-pitch' }]), s.conversations.c1, s, 5);
    expect(m).toEqual([{ op: 'trackerSent', conversationId: 'c1', trackerId: 'f1', nodeId: 'pitch', versionId: 'v1' }]);
  });

  it('describes the steps', () => {
    const s = store();
    expect(describePreset(action([
      { kind: 'trackerPlace', trackerId: 'f1', nodeId: 'pitch' },
      { kind: 'trackerRespond', trackerId: 'f1', outcome: 'no' },
      { kind: 'trackerSendNext', trackerId: 'f1' },
      { kind: 'trackerRemove', trackerId: 'gone' },
    ]), s)).toBe('place in flow “Sales” at “Pitch” · log negative in “Sales” · send next message in “Sales” · remove from flow “deleted flow”');
  });
});
