// "Only show the furthest tag in this group" (TagGroup.funnelFurthestOnly):
// preview chips collapse a funnel to the contact's furthest stage, and a
// hidden furthest stage hides the group outright rather than promoting an
// earlier visible one.
import { describe, it, expect } from 'vitest';
import type { Tag, TagGroup } from './storage';
import { collapseToFurthestStage } from './tagGrouping';
import { previewTags } from './dashboard/shared';

const tag = (id: string, groupId: string | undefined, order: number, extra: Partial<Tag> = {}): Tag =>
  ({ id, name: id, color: '#888', groupId, order, createdAt: order, ...extra } as Tag);
const group = (id: string, extra: Partial<TagGroup> = {}): TagGroup =>
  ({ id, name: id, order: 0, createdAt: 0, ...extra });

const tags: Record<string, Tag> = {
  lead: tag('lead', 'pipe', 0),
  call: tag('call', 'pipe', 1),
  won: tag('won', 'pipe', 2),
  vip: tag('vip', undefined, 0),
  a: tag('a', 'other', 0),
  b: tag('b', 'other', 1),
};
const groups = (pipe: Partial<TagGroup>): Record<string, TagGroup> => ({
  pipe: group('pipe', { funnel: true, ...pipe }),
  other: group('other', { funnel: true }),
});

describe('collapseToFurthestStage', () => {
  it('keeps only the furthest stage of a furthest-only funnel, whatever order the tags are held in', () => {
    expect(collapseToFurthestStage(['won', 'vip', 'lead', 'call'], tags, groups({ funnelFurthestOnly: true })))
      .toEqual(['won', 'vip']);
  });

  it('follows the stage order, not the order tags were added', () => {
    const reordered = { ...tags, lead: { ...tags.lead, order: 5 } };
    expect(collapseToFurthestStage(['won', 'lead'], reordered, groups({ funnelFurthestOnly: true }))).toEqual(['lead']);
  });

  it('works alongside "one tag from this group only"', () => {
    expect(collapseToFurthestStage(['lead', 'call'], tags, groups({ funnelFurthestOnly: true, funnelExclusive: true })))
      .toEqual(['call']);
  });

  it('leaves groups without the option alone', () => {
    expect(collapseToFurthestStage(['lead', 'call', 'a', 'b'], tags, groups({}))).toEqual(['lead', 'call', 'a', 'b']);
  });

  it('ignores the flag on a group that is no longer a funnel', () => {
    const g = { pipe: group('pipe', { funnelFurthestOnly: true }) };
    expect(collapseToFurthestStage(['lead', 'call'], tags, g)).toEqual(['lead', 'call']);
  });
});

describe('previewTags with a furthest-only funnel', () => {
  it('shows just the furthest stage', () => {
    expect(previewTags(['lead', 'call', 'vip'], tags, groups({ funnelFurthestOnly: true })).map((t) => t.id))
      .toEqual(['call', 'vip']);
  });

  it('hides the group when the furthest stage is hidden from previews — no fallback to an earlier stage', () => {
    const hidden = { ...tags, call: { ...tags.call, hideInSidebar: true } };
    expect(previewTags(['lead', 'call', 'vip'], hidden, groups({ funnelFurthestOnly: true })).map((t) => t.id))
      .toEqual(['vip']);
  });

  it('a hidden EARLIER stage does not matter', () => {
    const hidden = { ...tags, lead: { ...tags.lead, hideInSidebar: true } };
    expect(previewTags(['lead', 'call'], hidden, groups({ funnelFurthestOnly: true })).map((t) => t.id))
      .toEqual(['call']);
  });
});
