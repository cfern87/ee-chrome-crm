// Reading a tag group as a funnel: ordered stages. By default picking a stage
// just adds that tag; a group marked "one tag from this group only"
// (TagGroup.funnelExclusive) holds one stage at a time.
//
// A tag group already carries everything a funnel needs — which tags belong to
// it, and what order they go in (Tag.order, drag-reorderable in the Tags
// panel). What it doesn't carry is the READING: that "Stage" is a progression
// someone moves along rather than a bag they can be in several of at once.
// TagGroup.funnel supplies that, and this module supplies the two questions
// every surface then has to answer — where is this contact, and what does it
// take to move them.
//
// Kept as a plain module (no React) for the same reason as tagGrouping.ts: the
// in-page panel (content.ts) is built as a standalone IIFE without the React
// plugin — see build.mjs — so anything it imports has to be import-clean of JSX
// or the content-script build breaks.

import type { Conversation, Tag, TagGroup } from './storage';
import type { Mutation } from './mutations';
import { tagDisplayOrder } from './tagGrouping';

/** A funnel group, its stages in order, and where one contact sits in it. */
export interface FunnelView {
  group: TagGroup;
  /** The group's tags as stages, in tagDisplayOrder. Never empty. */
  stages: Tag[];
  /** Index into `stages`, or -1 when the contact holds no stage in this group. */
  currentIndex: number;
  /** Per stage, whether the contact holds that tag. Matters in additive mode, where several can be held. */
  held?: boolean[];
  /** Per stage, when its tag was applied (conv.tagAddedAt). Undefined when not held or never recorded. */
  heldAt?: (number | undefined)[];
}

/**
 * Which stage a contact is at, given the group's ordered stages.
 *
 * A contact can legitimately hold TWO stages of one group — the store predates
 * funnel mode, so a group switched on today may have contacts carrying several
 * of its tags, and two machines can each set a different stage before they
 * sync. There is no single right answer, so this takes the FURTHEST one: a
 * funnel is a progression, and the useful reading of "reached 2 and reached 4"
 * is "reached 4". The next stage change cleans the rest up as a side effect —
 * see stageEditsFor, which clears every stage it isn't setting.
 */
export function furthestStage(conv: Conversation, stages: { id: string }[]): number {
  let found = -1;
  for (let i = 0; i < stages.length; i++) {
    if (conv.tags.includes(stages[i].id)) found = i;
  }
  return found;
}

/** A funnel group and its stages in order — the contact-independent half of a FunnelView. */
export interface FunnelStages {
  group: TagGroup;
  stages: Tag[];
}

/**
 * Every funnel group in the store, in group order, with its stages in order.
 *
 * A funnel group with no tags yet is dropped: an empty bar is a row of chrome
 * that can't be clicked and says nothing. Ticking the checkbox before adding
 * the stages is the obvious order to do it in, so this is a normal state to
 * pass through rather than a misconfiguration worth flagging.
 */
export function funnelStages(tags: Record<string, Tag>, tagGroups: Record<string, TagGroup>): FunnelStages[] {
  const groups = Object.values(tagGroups)
    .filter((g) => g.funnel)
    .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
  if (!groups.length) return [];

  const out: FunnelStages[] = [];
  for (const group of groups) {
    const stages = Object.values(tags).filter((t) => t.groupId === group.id).sort(tagDisplayOrder);
    if (stages.length) out.push({ group, stages });
  }
  return out;
}

/** Every funnel group in the store, in group order, with this contact's position in each. */
export function funnelsFor(
  conv: Conversation,
  tags: Record<string, Tag>,
  tagGroups: Record<string, TagGroup>
): FunnelView[] {
  return funnelStages(tags, tagGroups).map(({ group, stages }) => ({
    group, stages, currentIndex: furthestStage(conv, stages),
    held: stages.map((s) => conv.tags.includes(s.id)),
    heldAt: stages.map((s) => (conv.tags.includes(s.id) ? conv.tagAddedAt?.[s.id] : undefined)),
  }));
}

/**
 * Whether a funnel bar is hidden on this contact's card. A manual choice wins:
 * hidden by hand → hidden; unhidden by hand → shown. Only contacts with no
 * manual choice follow the group's "hidden by default" setting, so turning
 * that setting on or off changes them and nobody else.
 */
export function isFunnelHiddenFor(
  conv: Pick<Conversation, 'hiddenFunnels' | 'shownFunnels'>,
  group: Pick<TagGroup, 'id' | 'funnelHiddenByDefault'>
): boolean {
  if (conv.hiddenFunnels?.includes(group.id)) return true;
  if (conv.shownFunnels?.includes(group.id)) return false;
  return !!group.funnelHiddenByDefault;
}

/** Ids of the funnel groups hidden on this contact's card — see isFunnelHiddenFor. */
export function hiddenFunnelIds(conv: Conversation, tagGroups: Record<string, TagGroup>): string[] {
  return Object.values(tagGroups)
    .filter((g) => g.funnel && isFunnelHiddenFor(conv, g))
    .map((g) => g.id);
}

/**
 * Take a contact out of a funnel: every tag of that group they hold comes off.
 * One that is hidden by default but shown for this contact goes back to hidden
 * (same rule as the "Remove from funnel" action).
 */
export function removeFromFunnelEdits(
  conv: Conversation,
  groupId: string,
  tags: Record<string, Tag>,
  tagGroups: Record<string, TagGroup>
): Mutation[] {
  const remove = conv.tags.filter((t) => tags[t]?.groupId === groupId);
  const out: Mutation[] = remove.length ? [{ op: 'removeTags', conversationId: conv.id, tagIds: remove }] : [];
  if (tagGroups[groupId]?.funnelHiddenByDefault && conv.shownFunnels?.includes(groupId)) {
    out.push({ op: 'resetFunnelVisibility', conversationId: conv.id, groupId });
  }
  return out;
}

/** The tag ids to add and to remove to move a contact to a given stage. */
export interface StageEdits {
  add: string[];
  remove: string[];
}

/** Whether picking a stage clears the group's other stages — TagGroup.funnelExclusive. */
export function isExclusiveFunnel(group: TagGroup): boolean {
  return !!group.funnelExclusive;
}

/**
 * What picking stage `index` does to this contact.
 *
 * ADDITIVE (the default): only the picked stage's tag changes. Not held → it
 * is added and nothing is removed, so a contact keeps every stage they have
 * reached. Already held → just that tag is removed (the bar then shows the
 * furthest stage still held). An index outside the stage list does nothing.
 *
 * EXCLUSIVE ("One tag from this group only"): see exclusiveEdits.
 */
export function stageEditsFor(view: FunnelView, conv: Conversation, index: number): StageEdits {
  if (isExclusiveFunnel(view.group)) return exclusiveEdits(view, conv, index);
  const target = view.stages[index];
  if (!target) return { add: [], remove: [] };
  return conv.tags.includes(target.id) ? { add: [], remove: [target.id] } : { add: [target.id], remove: [] };
}

/**
 * Exclusive mode: the target is added and every other stage of the same
 * group is removed, so a contact occupies exactly one position. Doing it in
 * one edit — rather than "add, then tidy up later" — is what keeps
 * a contact from briefly existing at two stages at once, which is a state the
 * counts on the dashboard would happily double-count.
 *
 * Clicking the stage already held CLEARS the funnel (nothing added, everything
 * removed). It is the only way back out of a funnel once entered, and it is
 * what clicking where you already are obviously means. Pass an index outside
 * the stage list for the same effect.
 *
 * Only tags the contact actually holds are listed for removal, so a no-op move
 * produces empty arrays and the caller can skip the write entirely.
 */
function exclusiveEdits(view: FunnelView, conv: Conversation, index: number): StageEdits {
  const target = index === view.currentIndex ? null : view.stages[index];
  const held = new Set(conv.tags);

  const remove = view.stages
    .filter((t) => t.id !== target?.id && held.has(t.id))
    .map((t) => t.id);
  const add = target && !held.has(target.id) ? [target.id] : [];

  return { add, remove };
}

/**
 * The stages one step back and one step forward from where the contact is, for
 * the panel's stepper on a one-tag funnel. Not started: forward is the first
 * stage and there is no back. Back never leaves the funnel — that is what
 * "Remove from funnel" is for.
 */
export function neighbourStages(view: FunnelView): { back: Tag | null; forward: Tag | null } {
  return {
    back: view.stages[view.currentIndex - 1] ?? null,
    forward: view.stages[view.currentIndex + 1] ?? null,
  };
}

/**
 * What a stepper press does: move a one-tag funnel to `toTagId`, provided the
 * contact is still at `fromTagId` ('' = not started), which is what the button
 * was drawn from. Empty edits if they have moved since (another tab or machine,
 * or a second press on the same button), if the stage is gone, or if the group
 * now allows several tags — in each case the panel only needs redrawing. Never
 * clears the funnel, unlike stageEditsFor on the stage already held.
 */
export function stepEditsFor(view: FunnelView, conv: Conversation, fromTagId: string, toTagId: string): StageEdits {
  const to = view.stages.findIndex((s) => s.id === toTagId);
  const from = view.stages[view.currentIndex]?.id ?? '';
  if (!isExclusiveFunnel(view.group) || from !== fromTagId || to < 0 || to === view.currentIndex) {
    return { add: [], remove: [] };
  }
  return exclusiveEdits(view, conv, to);
}

/**
 * The stage after `tagId` in its funnel, or null when the tag isn't a funnel
 * stage or is the last one. Drives the popup's "advance" icon on a tag chip.
 */
export function nextStageAfter(
  tagId: string,
  tags: Record<string, Tag>,
  tagGroups: Record<string, TagGroup>
): { group: TagGroup; stages: Tag[]; index: number } | null {
  for (const { group, stages } of funnelStages(tags, tagGroups)) {
    const i = stages.findIndex((s) => s.id === tagId);
    if (i < 0) continue;
    return i + 1 < stages.length ? { group, stages, index: i + 1 } : null;
  }
  return null;
}

/**
 * Advance a contact one stage past `tagId`, the way that funnel works.
 *
 * Additive: the next stage's tag is added; nothing is removed.
 * Exclusive ("one tag from this group only"): the next stage's tag is added
 * and every other stage of the group the contact holds is removed — the tag
 * clicked included.
 *
 * Unlike stageEditsFor this never toggles anything off by landing on a stage
 * already held: advancing only ever moves forward. Empty edits when there is
 * nothing to do (not a funnel tag, last stage, or already there).
 */
export function advanceEditsFor(
  conv: Conversation,
  tagId: string,
  tags: Record<string, Tag>,
  tagGroups: Record<string, TagGroup>
): StageEdits {
  const next = nextStageAfter(tagId, tags, tagGroups);
  if (!next) return { add: [], remove: [] };
  const target = next.stages[next.index];
  const held = new Set(conv.tags);
  const add = held.has(target.id) ? [] : [target.id];
  const remove = isExclusiveFunnel(next.group)
    ? next.stages.filter((s) => s.id !== target.id && held.has(s.id)).map((s) => s.id)
    : [];
  return { add, remove };
}

/** Nothing to write — the contact is already exactly where this move wants them. */
export function isNoOpStageEdit(edits: StageEdits): boolean {
  return edits.add.length === 0 && edits.remove.length === 0;
}

/**
 * The short position readout beside a funnel's title: the stage NAME first,
 * then where it sits — "Qualified · 2 of 5". A bare "2 of 5" made the reader
 * count segments to find out which stage that was.
 */
export function stagePosition(view: FunnelView): string {
  if (view.currentIndex < 0) return 'Not started';
  return `${view.stages[view.currentIndex].name} · ${view.currentIndex + 1} of ${view.stages.length}`;
}

/** When a held stage was set. Tags applied before dates were recorded have none. */
function setOn(view: FunnelView, index: number): string {
  const at = view.heldAt?.[index];
  if (!at) return 'set date not recorded';
  return `set ${new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`;
}

/** Indexes of the stages the contact holds, when an additive funnel holds more than one; otherwise null. */
function severalHeld(view: FunnelView): number[] | null {
  if (isExclusiveFunnel(view.group)) return null;
  const held = view.stages.map((_, i) => i).filter((i) => view.held?.[i]);
  return held.length > 1 ? held : null;
}

/** One line per held stage with its date, for a funnel holding several. */
function heldLines(view: FunnelView, held: number[]): string {
  return held.map((i) => `• ${i + 1}. ${view.stages[i].name} — ${setOn(view, i)}`).join('\n');
}

/** Tooltip for one stage segment. Numbered, so a stage is identifiable even where its label is cut short. */
export function stageTitle(view: FunnelView, index: number): string {
  const stage = view.stages[index];
  const label = `stage ${index + 1} of ${view.stages.length}: ${stage.name}`;
  if (!isExclusiveFunnel(view.group)) {
    const held = view.held ? view.held[index] : index === view.currentIndex;
    const several = severalHeld(view);
    if (several) {
      const action = held ? `Click to remove ${stage.name}` : `Click to add ${label}`;
      return `${several.length} of ${view.stages.length} stages set:
${heldLines(view, several)}
${action}`;
    }
    return held ? `Has ${label} (${setOn(view, index)}) — click to remove this tag` : `Add ${label}`;
  }
  return index === view.currentIndex
    ? `Currently at ${label} (${setOn(view, index)}) — click to clear ${view.group.name}`
    : `Move to ${label}`;
}

/**
 * Description of a contact's position, for a tooltip or a title attribute.
 * Spelled out rather than left to "3/5" alone, because the number alone doesn't
 * say which stage that is. An additive funnel holding several lists them all.
 */
export function describeStage(view: FunnelView): string {
  if (view.currentIndex < 0) return `${view.group.name}: not started`;
  const several = severalHeld(view);
  if (several) {
    return `${view.group.name}: ${several.length} of ${view.stages.length} stages set
${heldLines(view, several)}`;
  }
  const stage = view.stages[view.currentIndex];
  return `${view.group.name}: ${stage.name} (${view.currentIndex + 1} of ${view.stages.length}), ${setOn(view, view.currentIndex)}`;
}
