// Tests for reading a tag group as a funnel.
//
// Two things can go wrong here and both are invisible until someone's pipeline
// is wrong: reporting the WRONG position for a contact who holds more than one
// stage, and producing edits that leave them at two stages at once. Exclusivity
// is the entire difference between a funnel and the group it is drawn from, so
// that is what most of these pin down.

import { describe, it, expect } from 'vitest';
import { funnelsFor, stageEditsFor, isNoOpStageEdit, describeStage, stagePosition, stageTitle, neighbourStages, stepEditsFor } from './funnel';
import type { Conversation, Tag, TagGroup } from './storage';

function tag(id: string, groupId?: string, order?: number): Tag {
  return { id, name: id, color: '#000', groupId, order, createdAt: 1_000 };
}

function group(id: string, extra: Partial<TagGroup> = {}): TagGroup {
  return { id, name: id, order: 0, createdAt: 1_000, ...extra };
}

function conv(tags: string[]): Conversation {
  return {
    id: 'c1',
    participantName: 'c1',
    participantId: 'c1',
    lastMessage: '',
    lastMessageTime: 1_000,
    tags,
    archived: false,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

const NOV_3 = new Date(2026, 10, 3, 12).getTime();
const DEC_1 = new Date(2026, 11, 1, 12).getTime();
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const dated = (stamps: Record<string, number>): Conversation => ({ ...conv(Object.keys(stamps)), tagAddedAt: stamps });

// A four-stage "Stage" funnel, deliberately declared out of order so the tests
// exercise tagDisplayOrder rather than object key order.
const STAGES = {
  won: tag('won', 'stage', 3),
  New: tag('New', 'stage', 0),
  qualified: tag('qualified', 'stage', 2),
  contacted: tag('contacted', 'stage', 1),
};
const TAGS: Record<string, Tag> = { ...STAGES, source: tag('source', 'origin') };
const GROUPS: Record<string, TagGroup> = {
  stage: group('stage', { funnel: true, funnelExclusive: true }),
  origin: group('origin'),
};

// Most tests below pin down the exclusive mode ("One tag from this group
// only"); the additive default has its own block at the end.
const funnel = (c: Conversation) => funnelsFor(c, TAGS, GROUPS)[0];
const additive = (c: Conversation) => funnelsFor(c, TAGS, { ...GROUPS, stage: group('stage', { funnel: true }) })[0];

describe('funnelsFor', () => {
  it('returns only funnel groups, with stages in display order', () => {
    const views = funnelsFor(conv([]), TAGS, GROUPS);
    expect(views).toHaveLength(1);
    expect(views[0].group.id).toBe('stage');
    expect(views[0].stages.map((s) => s.id)).toEqual(['New', 'contacted', 'qualified', 'won']);
  });

  it('reports -1 for a contact who has not entered the funnel', () => {
    expect(funnel(conv([])).currentIndex).toBe(-1);
    expect(funnel(conv(['source'])).currentIndex).toBe(-1);
  });

  it('reports the stage a contact holds', () => {
    expect(funnel(conv(['qualified'])).currentIndex).toBe(2);
  });

  it('takes the furthest stage when a contact somehow holds two', () => {
    // Possible from a group switched to funnel mode after the fact, or from two
    // machines each setting a stage before they synced.
    expect(funnel(conv(['contacted', 'won'])).currentIndex).toBe(3);
  });

  it('drops a funnel group that has no tags yet', () => {
    expect(funnelsFor(conv([]), { source: tag('source', 'origin') }, { stage: group('stage', { funnel: true }) }))
      .toEqual([]);
  });

  it('ignores a group that is not in funnel mode', () => {
    expect(funnelsFor(conv([]), TAGS, { origin: GROUPS.origin })).toEqual([]);
  });
});

describe('stageEditsFor', () => {
  it('adds the target stage for a contact who has none', () => {
    const c = conv([]);
    expect(stageEditsFor(funnel(c), c, 1)).toEqual({ add: ['contacted'], remove: [] });
  });

  it('clears the previous stage when moving — stages are exclusive', () => {
    const c = conv(['contacted']);
    expect(stageEditsFor(funnel(c), c, 3)).toEqual({ add: ['won'], remove: ['contacted'] });
  });

  it('moves backwards the same way', () => {
    const c = conv(['won']);
    expect(stageEditsFor(funnel(c), c, 0)).toEqual({ add: ['New'], remove: ['won'] });
  });

  it('tidies up a contact holding several stages in one move', () => {
    const c = conv(['New', 'contacted', 'won']);
    const edits = stageEditsFor(funnel(c), c, 2);
    expect(edits.add).toEqual(['qualified']);
    expect(edits.remove.sort()).toEqual(['New', 'contacted', 'won']);
  });

  it('clicking the stage already held clears the funnel', () => {
    const c = conv(['qualified']);
    expect(stageEditsFor(funnel(c), c, 2)).toEqual({ add: [], remove: ['qualified'] });
  });

  it('never touches tags outside the group', () => {
    const c = conv(['source', 'contacted']);
    const edits = stageEditsFor(funnel(c), c, 3);
    expect(edits.remove).not.toContain('source');
    expect(edits.add).not.toContain('source');
  });

  it('reports a no-op for clearing a funnel nobody is in', () => {
    const c = conv([]);
    expect(isNoOpStageEdit(stageEditsFor(funnel(c), c, -1))).toBe(true);
  });
});

describe('describeStage', () => {
  it('names the stage and the position', () => {
    expect(describeStage(funnel(conv(['qualified'])))).toBe('stage: qualified (3 of 4), set date not recorded');
  });

  it('says so when the contact has not entered', () => {
    expect(describeStage(funnel(conv([])))).toBe('stage: not started');
  });
});

describe('stagePosition and stageTitle', () => {
  it('puts the current stage name in the readout, not just a count', () => {
    expect(stagePosition(funnel(conv(['qualified'])))).toBe('qualified · 3 of 4');
    expect(stagePosition(funnel(conv([])))).toBe('Not started');
  });

  it('names the stage a segment moves to, and the one the contact is at', () => {
    const view = funnel(conv(['qualified']));
    expect(stageTitle(view, 0)).toMatch(/^Move to stage 1 of 4: \S+/);
    expect(stageTitle(view, 2)).toBe('Currently at stage 3 of 4: qualified (set date not recorded) — click to clear stage');
  });
});

describe('additive funnels (the default)', () => {
  it('adds only the picked stage and removes nothing', () => {
    const c = conv(['contacted']);
    expect(stageEditsFor(additive(c), c, 3)).toEqual({ add: ['won'], remove: [] });
    expect(stageEditsFor(additive(c), c, 0)).toEqual({ add: ['New'], remove: [] });
  });

  it('picking a held stage removes just that one', () => {
    const c = conv(['contacted', 'won']);
    expect(stageEditsFor(additive(c), c, 3)).toEqual({ add: [], remove: ['won'] });
    expect(stageEditsFor(additive(c), c, 1)).toEqual({ add: [], remove: ['contacted'] });
  });

  it('an index outside the stages does nothing', () => {
    const c = conv(['won']);
    expect(isNoOpStageEdit(stageEditsFor(additive(c), c, -1))).toBe(true);
  });

  it('titles say add / remove rather than move / clear', () => {
    const view = additive(conv(['contacted', 'won']));
    expect(stageTitle(view, 0)).toContain('Click to add stage 1 of 4: New');
    expect(stageTitle(view, 1)).toContain('Click to remove contacted');
  });

  it('a single held stage says when it was set', () => {
    const view = additive(dated({ contacted: NOV_3 }));
    expect(stageTitle(view, 1)).toBe(`Has stage 2 of 4: contacted (set ${day(NOV_3)}) — click to remove this tag`);
    expect(describeStage(view)).toBe(`stage: contacted (2 of 4), set ${day(NOV_3)}`);
  });

  it('several held stages are each listed with their own date, from any segment', () => {
    const view = additive(dated({ contacted: NOV_3, won: DEC_1 }));
    const list = `• 2. contacted — set ${day(NOV_3)}
• 4. won — set ${day(DEC_1)}`;
    expect(stageTitle(view, 0)).toBe(`2 of 4 stages set:
${list}
Click to add stage 1 of 4: New`);
    expect(stageTitle(view, 3)).toBe(`2 of 4 stages set:
${list}
Click to remove won`);
    expect(describeStage(view)).toBe(`stage: 2 of 4 stages set
${list}`);
  });

  it('an exclusive funnel dates only the stage it is at', () => {
    const view = funnel(dated({ contacted: NOV_3, won: DEC_1 }));
    expect(stageTitle(view, 3)).toBe(`Currently at stage 4 of 4: won (set ${day(DEC_1)}) — click to clear stage`);
    expect(describeStage(view)).toBe(`stage: won (4 of 4), set ${day(DEC_1)}`);
  });
});

describe('the one-tag funnel stepper', () => {
  const tags = Object.fromEntries(['a', 'b', 'c'].map((id, order) =>
    [id, { id, name: id, color: '#000', groupId: 'g', order, createdAt: order }]));
  const at = (held: string[], funnelExclusive = true) => {
    const conv = { id: 'x', tags: held } as any;
    const view = funnelsFor(conv, tags, { g: { id: 'g', name: 'g', order: 0, createdAt: 0, funnel: true, funnelExclusive } })[0];
    return { conv, view };
  };
  const near = (held: string[]) => {
    const { back, forward } = neighbourStages(at(held).view);
    return [back?.id ?? null, forward?.id ?? null];
  };
  const step = (held: string[], from: string, to: string, exclusive = true) => {
    const { conv, view } = at(held, exclusive);
    return stepEditsFor(view, conv, from, to);
  };
  const nothing = { add: [], remove: [] };

  it('offers the stage either side, and only forward before the funnel starts', () => {
    expect(near([])).toEqual([null, 'a']);
    expect(near(['a'])).toEqual([null, 'b']);
    expect(near(['b'])).toEqual(['a', 'c']);
    expect(near(['c'])).toEqual(['b', null]);
  });

  it('swaps the tag in either direction', () => {
    expect(step(['b'], 'b', 'c')).toEqual({ add: ['c'], remove: ['b'] });
    expect(step(['b'], 'b', 'a')).toEqual({ add: ['a'], remove: ['b'] });
    expect(step([], '', 'a')).toEqual({ add: ['a'], remove: [] });
  });

  it('does nothing when the contact has moved since the button was drawn', () => {
    // A second press on the same button must not clear the funnel.
    expect(step(['c'], 'b', 'c')).toEqual(nothing);
    expect(step(['a'], 'b', 'c')).toEqual(nothing);
    expect(step(['b'], '', 'a')).toEqual(nothing);
  });

  it('does nothing for a missing stage or a group that now allows several tags', () => {
    expect(step(['b'], 'b', 'gone')).toEqual(nothing);
    expect(step(['b'], 'b', 'c', false)).toEqual(nothing);
  });
});
