// Preset actions: a named bundle of edits applied to one contact by one click.
//
// The in-page panel already had a chip for every tag, which is fine for "add
// one tag" and useless for the thing people actually do repeatedly — qualify
// someone, which in practice means adding two or three tags, taking one off,
// and marking the name. That's four clicks in three different parts of the
// panel, every time, and the parts that vary between people are exactly none
// of them.
//
// So a preset is an ORDERED LIST of steps, not a single action: several tags
// in one press is the whole point (it's what makes "tag in multiple ways"
// one gesture), and order matters because a preset can legitimately remove a
// tag it also re-adds under a different group, or rename after tagging.
//
// Presets live in `store.settings` — they are the user's configuration, they
// belong on every machine, and they are small (a handful of ids and labels).
// The panel renders them as a row of small buttons; Settings → Behavior is
// where they're built.
//
// Living in `settings` is not by itself enough to make them SYNC, though: the
// store's merge resolves settings per key, and a key holding a list needs to be
// reconciled per preset or the machine doing the merge silently keeps its own
// copy of the whole list. PRESET_COLLECTION below is what teaches settingsMerge
// how to do that, and writePresetActions is how they must be saved for it to
// work.
//
// Pure module: no chrome, no DOM. The panel turns `stepsFor` into store
// mutations and the background applies them, exactly like every other edit.

import { holdsOneTag, type Conversation, type Store } from './storage';
import type { Mutation } from './mutations';
// Value import into settingsMerge.ts, which imports the collection below back
// out of here. Safe because nothing crosses at module-evaluation time: this
// module only calls in from function bodies, and that one only reads the
// collection from inside a function. Same arrangement as storage.ts ↔ drive.ts.
import { writeCollection, type SettingsBag, type SettingsCollection } from './settingsMerge';
import { newTask, dueFromOffset, type TaskPriority } from './tasks';
import { matchesQuery, normalizeQuery, isQueryEmpty, describeQuery, type QueryGroup, type QueryContext } from './search';
import { isExclusiveFunnel, isFunnelHiddenFor } from './funnel';
import { tagDisplayOrder } from './tagGrouping';
import { resolveMessage, templateName, readTemplates, currentVersionId } from './templates';
import { trackerById, responsesFrom, trackStatus, stepMessageFor, stepVariants, variantName, nodeById, OUTCOME_LABEL, FIRST_VARIANT, type Outcome, type StepMessage } from './tracker';
import type { SendAsMode } from './campaigns';

/**
 * One edit inside a preset, optionally gated by a condition.
 *
 * `when` is an advanced-search query (search.ts) — the same builder, the same
 * matcher — so "only if they're tagged Lead and haven't been contacted in a
 * week" means exactly what it would mean in the contact list. It is checked
 * against the contact as it was when the button was PRESSED, not after the
 * steps above it ran: every step's gate reads the same snapshot, so reordering
 * steps never changes which of them fire. Absent = always runs.
 */
export type PresetStep = PresetStepBody & { when?: QueryGroup };

type PresetStepBody =
  | { kind: 'addTag'; tagId: string }
  | { kind: 'removeTag'; tagId: string }
  // Text bolted onto the contact's name. The classic use is a marker the CRM
  // has no field for — "(dnc)", "⭐" — that you want to see in Messenger's own
  // sidebar, which only ever shows the name.
  | { kind: 'appendName'; text: string }
  | { kind: 'prependName'; text: string }
  | { kind: 'setField'; fieldId: string; value: string }
  // Schedule a follow-up. The due date is RELATIVE — "in 3 days" — and is
  // resolved when the button is pressed; an absolute date would go stale the
  // day after the preset was built. No `dueInDays` = no due date. `dueTime` is
  // "HH:MM"; without one the task is due on the day rather than at a time.
  | { kind: 'addTask'; title: string; dueInDays?: number; dueTime?: string; priority?: TaskPriority; notes?: string }
  // Tick off every open follow-up — the natural companion of a "Replied" preset.
  | { kind: 'completeTasks' }
  // Move the contact to one stage of a funnel group. Follows the group's own
  // rule, like clicking that stage in the panel's bar — except it only ever
  // SETS: pressing it on a contact already at that stage leaves them there
  // rather than toggling them back out. `groupId` is kept beside the tag so a
  // stage that has since moved to another group is skipped, not misapplied.
  | { kind: 'setFunnelStage'; groupId: string; tagId: string }
  // Take the contact out of a funnel (or any tag group) entirely: every tag
  // of that group they hold comes off. A funnel that is hidden by default goes
  // back to hidden for them, even if it had been shown for this contact.
  | { kind: 'removeFromFunnel'; groupId: string }
  // Move the contact one stage further along a funnel: the stage after the
  // furthest one they hold, or the first stage if they hold none. Nothing
  // happens at the last stage. Follows the group's own rule, like
  // setFunnelStage: exclusive funnels drop the other stages.
  | { kind: 'advanceFunnel'; groupId: string }
  // Queue a message to the contact as a bulk-messaging campaign (campaigns.ts).
  // Not a store edit, so stepsFor never emits anything for it: the surface that
  // pressed the button collects the recipients with campaignSendsFor and starts
  // the campaign itself. Pressed on a selection, everyone it applies to goes
  // into ONE campaign — one send queue entry, one card in history — rather than
  // one campaign per contact. The template is a copy, typed in or taken from a
  // recent campaign when the preset was built; it never tracks that campaign.
  // sendAs: which Facebook identity the campaign may send as (Campaign.sendAs);
  // absent = the personal profile.
  // templateId: a saved message template (templates.ts) this step sends. Its
  // CURRENT text is used when pressed; `template` keeps a copy as the fallback.
  | { kind: 'addToCampaign'; template: string; templateId?: string; skipIfUnread?: boolean; dryRun?: boolean; sendAs?: SendAsMode; sendAsPageId?: string }
  // POST the contact to a URL (webhooks.ts buildPresetPayload). Also not a
  // store edit: the background delivers it — one POST per contact, so a bulk
  // press of fifty is fifty POSTs — and logs each outcome in that contact's
  // history. A failed POST never stops the rest of the preset or the batch.
  // `batch` sends ONE POST carrying every matched contact instead, so a run
  // over hundreds of contacts is one request (webhooks.ts buildBatchPresetPayload).
  | { kind: 'sendWebhook'; url: string; batch?: boolean }
  | { kind: 'archive' }
  | { kind: 'unarchive' }
  // Run another action on this contact, as if its trigger had fired. Emitted
  // as a no-op `runAction` mutation that the background queues once the write
  // lands (background.ts queueTriggeredRun), so it works the same from a
  // button, a bulk press or an automation run, under the same depth limit as
  // tag triggers. That action's own "only run if" condition still applies.
  | { kind: 'runAction'; actionId: string }
  | { kind: 'deleteContact' }
  // Open the contact's CRM panel in Messenger. Not a store edit and it sends
  // no data anywhere. Pressed on the dashboard, it opens the contact's chat in
  // a new tab with the panel already open (panelOpensFor, background
  // OPEN_CRM_PANEL). Pressed in the Messenger panel, the panel is already
  // open, so it does nothing. Automation runs skip it: nobody pressed
  // anything, so no tab is opened.
  | { kind: 'openPanel' }
  // Conversation tracker (beta, tracker.ts).
  //   trackerEnroll  — put the contact at the start of a flow AND send them its
  //                    first message, as a campaign, recorded as sent. All or
  //                    nothing: someone already in the flow, or who can't be
  //                    messaged (no chat link, opener not written), is left
  //                    alone, so running it twice never messages anyone twice.
  //                    Place + "send next" can't do this in one action: both
  //                    read the contact as they were when it was pressed.
  //   trackerPlace   — put the contact in a flow at `nodeId` (the flow's start
  //                    when absent); someone already in it is left where they are.
  //   trackerRespond — log an answer at the step they're at: `responseId` when
  //                    it is one of that step's responses, otherwise the step's
  //                    first response with `outcome` (or the bare outcome).
  //   trackerSendNext — message everyone whose turn it is (they're at a message
  //                    step that hasn't gone out yet) with that step's current
  //                    version, as a campaign — and record the send.
  //   trackerRemove  — take them out of the flow.
  | { kind: 'trackerEnroll'; trackerId: string; dryRun?: boolean }
  | { kind: 'trackerPlace'; trackerId: string; nodeId?: string }
  | { kind: 'trackerRespond'; trackerId: string; outcome: Outcome; responseId?: string }
  | { kind: 'trackerSendNext'; trackerId: string; dryRun?: boolean }
  | { kind: 'trackerRemove'; trackerId: string };

export type PresetStepKind = PresetStepBody['kind'];

export interface PresetAction {
  id: string;
  /** Button text in the panel. Kept short — these sit in a row. */
  label: string;
  /** Optional button colour, so a destructive preset can look destructive. */
  color?: string;
  /** Longer explanation, shown as the button's tooltip. */
  description?: string;
  order: number;
  steps: PresetStep[];
  createdAt: number;
  updatedAt?: number;
  /**
   * Why a press must do nothing, in words for the user. Worked out as the
   * button is read (automations.readActionButtons), never stored.
   */
  blocked?: string;
}

/** Presets that delete need a confirmation click; nothing else does. */
export function isDestructive(p: PresetAction): boolean {
  return p.steps.some((s) => s.kind === 'deleteContact');
}

/** Presets that message people. These also take a confirmation click — a sent message can't be taken back either. */
export function sendsMessages(p: PresetAction): boolean {
  return p.steps.some((s) => (s.kind === 'addToCampaign' && (!!s.template.trim() || !!s.templateId)) || isFlowSend(s));
}

/** Steps that send a conversation flow's message: they queue campaigns AND record the send on the contact. */
export function isFlowSend(s: PresetStep): s is Extract<PresetStep, { kind: 'trackerEnroll' | 'trackerSendNext' }> {
  return s.kind === 'trackerEnroll' || s.kind === 'trackerSendNext';
}

/** Does pressing this preset need the armed second click? */
export function needsConfirm(p: PresetAction): boolean {
  return isDestructive(p) || sendsMessages(p);
}

// ---------------------------------------------------------------------------
// Persistence (inside store.settings)
// ---------------------------------------------------------------------------

export const PRESET_ACTIONS_KEY = 'presetActions';

/**
 * Deletion tombstones for presets: preset id → when it was deleted (epoch ms).
 * Sits beside the list in `settings` for the same reason `Store.deleted` sits
 * beside the conversations — see settingsMerge.ts.
 */
export const PRESET_ACTIONS_DELETED_KEY = 'presetActionsDeleted';

/** Cap on how many presets the panel will show. A row of buttons, not a menu. */
export const MAX_PRESET_ACTIONS = 12;

/**
 * Defensive read of the presets out of `store.settings`. Anything unrecognized
 * is dropped rather than allowed to reach the panel: these come back from Drive
 * and could have been written by a newer build, and a malformed step would
 * otherwise become a button that throws when pressed.
 */
export function readPresetActions(store: Pick<Store, 'settings'>): PresetAction[] {
  return allPresetsIn(store.settings as SettingsBag).slice(0, MAX_PRESET_ACTIONS);
}

/**
 * Every stored preset, sorted, WITHOUT the display cap. The merge and the
 * writer both need this: capping here would let a preset past the twelfth be
 * dropped by a write that never tombstoned it, and the next merge would pull
 * it back from the other machine forever.
 */
function allPresetsIn(settings: SettingsBag | undefined): PresetAction[] {
  const raw = settings?.[PRESET_ACTIONS_KEY];
  if (!Array.isArray(raw)) return [];
  const out: PresetAction[] = [];
  for (const item of raw) {
    const p = normalizePreset(item);
    if (p) out.push(p);
  }
  return out.sort(comparePresets);
}

/** Display order: explicit position, then creation for anything that ties. */
function comparePresets(a: PresetAction, b: PresetAction): number {
  return a.order - b.order || a.createdAt - b.createdAt;
}

function normalizePreset(raw: unknown): PresetAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || typeof o.label !== 'string') return null;
  const steps = Array.isArray(o.steps)
    ? o.steps.map(normalizeStep).filter((s): s is PresetStep => s !== null)
    : [];
  return {
    id: o.id,
    label: o.label,
    ...(typeof o.color === 'string' ? { color: o.color } : {}),
    ...(typeof o.description === 'string' ? { description: o.description } : {}),
    order: typeof o.order === 'number' ? o.order : 0,
    steps,
    createdAt: typeof o.createdAt === 'number' ? o.createdAt : 0,
    ...(typeof o.updatedAt === 'number' ? { updatedAt: o.updatedAt } : {}),
  };
}

/** Defensive read of a stored step list — shared with automations, which run the same steps. */
export function normalizeSteps(raw: unknown): PresetStep[] {
  return Array.isArray(raw) ? raw.map(normalizeStep).filter((s): s is PresetStep => s !== null) : [];
}

function normalizeStep(raw: unknown): PresetStep | null {
  const body = normalizeStepBody(raw);
  if (!body) return null;
  const when = (raw as Record<string, unknown>).when;
  if (!when || typeof when !== 'object') return body;
  const q = normalizeQuery(when);
  // An empty condition matches everyone, so it is the same as none.
  return isQueryEmpty(q) ? body : { ...body, when: q };
}

function normalizeStepBody(raw: unknown): PresetStepBody | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  switch (o.kind) {
    case 'addTag':
    case 'removeTag':
      return typeof o.tagId === 'string' && o.tagId ? { kind: o.kind, tagId: o.tagId } : null;
    case 'appendName':
    case 'prependName':
      return typeof o.text === 'string' ? { kind: o.kind, text: o.text } : null;
    case 'setField':
      return typeof o.fieldId === 'string' && o.fieldId
        ? { kind: 'setField', fieldId: o.fieldId, value: typeof o.value === 'string' ? o.value : '' }
        : null;
    case 'addTask': {
      if (typeof o.title !== 'string') return null;
      const days = typeof o.dueInDays === 'number' && Number.isFinite(o.dueInDays) && o.dueInDays >= 0
        ? Math.round(o.dueInDays)
        : undefined;
      return {
        kind: 'addTask',
        title: o.title,
        ...(days !== undefined ? { dueInDays: days } : {}),
        ...(days !== undefined && typeof o.dueTime === 'string' && o.dueTime ? { dueTime: o.dueTime } : {}),
        ...(o.priority === 'high' || o.priority === 'low' ? { priority: o.priority } : {}),
        ...(typeof o.notes === 'string' && o.notes ? { notes: o.notes } : {}),
      };
    }
    case 'completeTasks':
      return { kind: 'completeTasks' };
    case 'setFunnelStage':
      return typeof o.groupId === 'string' && o.groupId && typeof o.tagId === 'string' && o.tagId
        ? { kind: 'setFunnelStage', groupId: o.groupId, tagId: o.tagId }
        : null;
    case 'removeFromFunnel':
    case 'advanceFunnel':
      return typeof o.groupId === 'string' && o.groupId ? { kind: o.kind, groupId: o.groupId } : null;
    case 'addToCampaign':
      return typeof o.template === 'string'
        ? {
          kind: 'addToCampaign',
          template: o.template,
          ...(typeof o.templateId === 'string' && o.templateId ? { templateId: o.templateId } : {}),
          ...(o.skipIfUnread === true ? { skipIfUnread: true } : {}),
          ...(o.dryRun === true ? { dryRun: true } : {}),
          ...(o.sendAs === 'page' ? { sendAs: 'page' as const } : {}),
          ...(o.sendAs === 'page' && typeof o.sendAsPageId === 'string' && /^\d+$/.test(o.sendAsPageId.trim())
            ? { sendAsPageId: o.sendAsPageId.trim() } : {}),
        }
        : null;
    case 'sendWebhook':
      return typeof o.url === 'string'
        ? { kind: 'sendWebhook', url: o.url, ...(o.batch === true ? { batch: true } : {}) }
        : null;
    case 'archive':
    case 'unarchive':
    case 'deleteContact':
    case 'openPanel':
      return { kind: o.kind };
    case 'runAction':
      return typeof o.actionId === 'string' && o.actionId ? { kind: 'runAction', actionId: o.actionId } : null;
    case 'trackerPlace':
      return typeof o.trackerId === 'string' && o.trackerId
        ? { kind: 'trackerPlace', trackerId: o.trackerId, ...(typeof o.nodeId === 'string' && o.nodeId ? { nodeId: o.nodeId } : {}) }
        : null;
    case 'trackerRespond':
      return typeof o.trackerId === 'string' && o.trackerId
        ? {
          kind: 'trackerRespond',
          trackerId: o.trackerId,
          outcome: o.outcome === 'no' || o.outcome === 'exception' ? o.outcome : 'yes',
          ...(typeof o.responseId === 'string' && o.responseId ? { responseId: o.responseId } : {}),
        }
        : null;
    case 'trackerEnroll':
    case 'trackerSendNext':
      return typeof o.trackerId === 'string' && o.trackerId
        ? { kind: o.kind, trackerId: o.trackerId, ...(o.dryRun === true ? { dryRun: true } : {}) }
        : null;
    case 'trackerRemove':
      return typeof o.trackerId === 'string' && o.trackerId ? { kind: 'trackerRemove', trackerId: o.trackerId } : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Cross-machine merge
// ---------------------------------------------------------------------------
//
// `settings` used to reconcile as one shallow spread — `{...remote, ...local}` —
// which meant the local machine's ENTIRE presetActions array won every merge.
// Two machines that had each ever saved a preset could then never see the
// other's: each one's reconcile put its own list back and uploaded it, and the
// next reconcile on the other machine did exactly the same in reverse. That is
// what "preset actions don't sync" was.
//
// So presets merge like every other record in the store: per id, newest
// revision wins, with tombstones to carry deletes. The mechanism is generic and
// lives in settingsMerge.ts; what belongs here is only what is specific to a
// preset — how to read one, what counts as an edit to one, and that `order` is
// bookkeeping the writer owns rather than something a user types.

/** How a preset reconciles across machines. See SettingsCollection. */
export const PRESET_COLLECTION: SettingsCollection<PresetAction> = {
  key: PRESET_ACTIONS_KEY,
  deletedKey: PRESET_ACTIONS_DELETED_KEY,
  max: MAX_PRESET_ACTIONS,
  readAll: allPresetsIn,
  id: (p) => p.id,
  compare: comparePresets,
  revision: (p) => p.updatedAt ?? p.createdAt ?? 0,
  stamp: (p, now) => ({ ...p, updatedAt: now }),
  // Through normalizePreset so the comparison is against a fixed key order —
  // an equal preset assembled by a different code path (`{...p, ...patch}`)
  // must not read as an edit purely because its keys landed in another order.
  content: (p) => {
    const { updatedAt: _rev, ...rest } = normalizePreset(p) as PresetAction;
    return JSON.stringify(rest);
  },
  // Position IS content for a preset: the panel draws them in this order, so
  // moving one is an edit that has to reach the other machines. Renumbering
  // before the content comparison is what makes it count as one.
  arrange: (list) => list.map((p, i) => (p.order === i ? p : { ...p, order: i })),
};

/**
 * Put `next` into a settings bag — the only supported way to save presets.
 * Renumbers, stamps what actually changed, and tombstones what disappeared;
 * see writeCollection.
 */
export function writePresetActions(
  settings: SettingsBag | undefined,
  next: PresetAction[],
  now = Date.now(),
): SettingsBag {
  return writeCollection(PRESET_COLLECTION, settings, next, now);
}

export function newPresetAction(label: string, order: number): PresetAction {
  const now = Date.now();
  return {
    id: `pa_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    label,
    order,
    steps: [],
    createdAt: now,
    updatedAt: now,
  };
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

/**
 * The mutations one press of `preset` produces for `conv`.
 *
 * Consecutive tag steps are COALESCED — three `addTag` steps become one
 * `addTags` mutation — so a preset costs one write per run of same-kind steps
 * rather than one per tag. That matters: every mutation the panel sends is a
 * store save and (with Drive on) a sync, and a five-tag preset firing five of
 * them turns a click into five round trips.
 *
 * Name edits are computed here rather than expressed as an intent, because the
 * mutation layer's `renameContact` takes a finished string. That means the name
 * a preset appends to is the one the panel was showing — the same rule every
 * other edit in the panel follows.
 *
 * A step that can't apply is skipped, never guessed at: a tag deleted on
 * another machine, or a custom field that no longer exists, produces nothing
 * rather than an error the user can't act on. `deleteContact` is emitted last
 * whatever position it holds, since anything after it would address a record
 * that is gone.
 */
export function stepsFor(preset: PresetAction, conv: Conversation, store: Store, now = Date.now()): Mutation[] {
  if (preset.blocked) return [];
  const out: Mutation[] = [];
  const id = conv.id;

  let pendingAdds: string[] = [];
  let pendingRemoves: string[] = [];
  let name = conv.participantName || '';
  let nameChanged = false;
  let deletes = false;

  // The tags the contact holds as the steps run, so a funnel step sees a stage
  // an earlier step in this same preset added.
  const held = new Set(conv.tags);
  /** Flows an earlier step enrolled them in, so two such steps don't send twice. */
  const enrolled = new Set<string>();

  const flushTags = () => {
    if (pendingAdds.length) { out.push({ op: 'addTags', conversationId: id, tagIds: pendingAdds }); pendingAdds = []; }
    if (pendingRemoves.length) { out.push({ op: 'removeTags', conversationId: id, tagIds: pendingRemoves }); pendingRemoves = []; }
  };

  // Conditions all read the contact as it was when pressed — see PresetStep.
  const ctx: QueryContext = { now, tags: store.tags, tagGroups: store.tagGroups, fieldDefs: store.fieldDefs, history: store.history, savedSearches: store.savedSearches };

  for (const step of preset.steps) {
    if (step.when && !matchesQuery(conv, step.when, ctx)) continue;
    switch (step.kind) {
      case 'addTag': {
        const tag = store.tags[step.tagId];
        if (!tag) break;
        // Already held: nothing to write — unless it's in a one-tag group,
        // where adding it again is also what clears the group's others.
        const one = !!tag.groupId && holdsOneTag(store.tagGroups[tag.groupId]);
        if (held.has(step.tagId) && !one) break;
        if (pendingRemoves.length) flushTags();
        pendingAdds.push(step.tagId);
        // The write takes the group's others off, so later steps must not see them.
        if (one) held.forEach((t) => { if (store.tags[t]?.groupId === tag.groupId) held.delete(t); });
        held.add(step.tagId);
        break;
      }

      case 'removeTag':
        if (!store.tags[step.tagId] || !held.has(step.tagId)) break;
        if (pendingAdds.length) flushTags();
        pendingRemoves.push(step.tagId);
        held.delete(step.tagId);
        break;

      case 'setFunnelStage': {
        const group = store.tagGroups[step.groupId];
        const target = store.tags[step.tagId];
        if (!group || !target || target.groupId !== group.id) break;
        // Exclusive funnels hold one stage, so the others come off. Additive
        // ones keep every stage reached, so setting one only adds it.
        const remove = isExclusiveFunnel(group)
          ? Object.values(store.tags)
            .filter((t) => t.groupId === group.id && t.id !== target.id && held.has(t.id))
            .map((t) => t.id)
          : [];
        flushTags();
        if (remove.length) {
          out.push({ op: 'removeTags', conversationId: id, tagIds: remove });
          remove.forEach((t) => held.delete(t));
        }
        if (!held.has(target.id)) {
          out.push({ op: 'addTags', conversationId: id, tagIds: [target.id] });
          held.add(target.id);
        }
        break;
      }

      case 'removeFromFunnel': {
        const group = store.tagGroups[step.groupId];
        if (!group) break;
        // `held`, not conv.tags, so a stage an earlier step added goes too.
        const remove = Object.values(store.tags)
          .filter((t) => t.groupId === step.groupId && held.has(t.id))
          .map((t) => t.id);
        // Shown by hand for this contact (usually to pick a stage in it), but
        // hidden by default: out of the funnel, it goes back to hidden.
        const rehide = !!group.funnelHiddenByDefault && !!conv.shownFunnels?.includes(group.id);
        if (!remove.length && !rehide) break;
        flushTags();
        if (remove.length) {
          out.push({ op: 'removeTags', conversationId: id, tagIds: remove });
          remove.forEach((t) => held.delete(t));
        }
        if (rehide) out.push({ op: 'resetFunnelVisibility', conversationId: id, groupId: group.id });
        break;
      }

      case 'advanceFunnel': {
        const group = store.tagGroups[step.groupId];
        if (!group) break;
        const stages = Object.values(store.tags).filter((t) => t.groupId === group.id).sort(tagDisplayOrder);
        let at = -1;
        stages.forEach((s, i) => { if (held.has(s.id)) at = i; });
        const target = stages[at + 1];
        if (!target) break; // last stage already, or an empty group
        const remove = isExclusiveFunnel(group)
          ? stages.filter((s) => s.id !== target.id && held.has(s.id)).map((s) => s.id)
          : [];
        flushTags();
        if (remove.length) {
          out.push({ op: 'removeTags', conversationId: id, tagIds: remove });
          remove.forEach((t) => held.delete(t));
        }
        out.push({ op: 'addTags', conversationId: id, tagIds: [target.id] });
        held.add(target.id);
        break;
      }

      case 'appendName':
        if (!step.text) break;
        name = `${name} ${step.text}`.trim();
        nameChanged = true;
        break;

      case 'prependName':
        if (!step.text) break;
        name = `${step.text} ${name}`.trim();
        nameChanged = true;
        break;

      case 'setField':
        if (!store.fieldDefs[step.fieldId]) break;
        flushTags();
        out.push({ op: 'setCustomField', conversationId: id, fieldId: step.fieldId, value: step.value });
        break;

      case 'addTask': {
        const due = step.dueInDays !== undefined ? dueFromOffset(step.dueInDays, step.dueTime, now) : undefined;
        // Each step gets its own id even when two steps share a timestamp, so
        // a preset that schedules two follow-ups creates two tasks.
        const task = newTask(
          { title: step.title, notes: step.notes, priority: step.priority, dueAt: due?.dueAt, allDay: due?.allDay },
          now,
        );
        if (!task) break; // blank title — nothing to schedule
        flushTags();
        out.push({ op: 'addTask', conversationId: id, task });
        break;
      }

      case 'completeTasks':
        flushTags();
        out.push({ op: 'completeOpenTasks', conversationId: id });
        break;

      case 'archive':
      case 'unarchive':
        flushTags();
        out.push({ op: 'setArchived', conversationId: id, archived: step.kind === 'archive' });
        break;

      case 'deleteContact':
        deletes = true;
        break;

      case 'runAction':
        // An action that runs itself would only loop until the depth limit.
        if (step.actionId === preset.id) break;
        flushTags();
        out.push({ op: 'runAction', conversationId: id, automationId: step.actionId });
        break;

      case 'addToCampaign': {
        // Not a store edit (see campaignSendsFor) — except that a flow's
        // message going out is a step in that flow, recorded as sent.
        if (step.dryRun || !step.templateId || !conv.chatUrl) break;
        for (const hit of trackerStepsUsing(store, conv, step.templateId)) {
          flushTags();
          out.push({ op: 'trackerSent', conversationId: id, trackerId: hit.trackerId, nodeId: hit.nodeId, versionId: hit.versionId, ...(hit.variantId ? { variantId: hit.variantId } : {}) });
        }
        break;
      }

      case 'sendWebhook':
        // Not a store edit — see webhookSendsFor.
        break;

      case 'openPanel':
        // Not a store edit — see panelOpensFor.
        break;

      case 'trackerPlace':
        flushTags();
        out.push({ op: 'trackerPlace', conversationId: id, trackerId: step.trackerId, ...(step.nodeId ? { nodeId: step.nodeId } : {}) });
        break;

      case 'trackerRespond': {
        const tracker = trackerById(store, step.trackerId);
        const track = conv.trackers?.[step.trackerId];
        if (!tracker || !track) break;
        const options = responsesFrom(tracker, track.node);
        const def = options.find((r) => r.id === step.responseId) || options.find((r) => r.outcome === step.outcome);
        flushTags();
        out.push({
          op: 'trackerRespond', conversationId: id, trackerId: step.trackerId, nodeId: track.node,
          outcome: def?.outcome ?? step.outcome, ...(def ? { responseId: def.id } : {}),
        });
        break;
      }

      case 'trackerEnroll':
      case 'trackerSendNext': {
        if (step.dryRun) break;
        const next = flowSendFor(step, store, conv);
        if (!next) break;
        flushTags();
        if (step.kind === 'trackerEnroll') {
          if (enrolled.has(step.trackerId)) break;
          enrolled.add(step.trackerId);
          out.push({ op: 'trackerPlace', conversationId: id, trackerId: step.trackerId, nodeId: next.nodeId });
        }
        out.push({
          op: 'trackerSent', conversationId: id, trackerId: step.trackerId, nodeId: next.nodeId, versionId: next.versionId,
          ...(next.variantId ? { variantId: next.variantId } : {}),
        });
        break;
      }

      case 'trackerRemove':
        flushTags();
        out.push({ op: 'trackerRemove', conversationId: id, trackerId: step.trackerId });
        break;
    }
  }

  flushTags();
  // A stage just added in a funnel that's hidden for this contact: show the
  // funnel, so the panel shows where they now are. (The mirror of "Remove from
  // funnel" re-hiding one that's hidden by default.)
  const shown = new Set<string>();
  for (const tagId of held) {
    if (conv.tags.includes(tagId)) continue;
    const group = store.tags[tagId]?.groupId ? store.tagGroups[store.tags[tagId].groupId!] : undefined;
    if (!group?.funnel || shown.has(group.id) || !isFunnelHiddenFor(conv, group)) continue;
    shown.add(group.id);
    out.push({ op: 'setFunnelHidden', conversationId: id, groupId: group.id, hidden: false });
  }
  // After the tag steps, so a preset that both renames and tags reads in the
  // panel the way it was written.
  if (nameChanged && name && name !== conv.participantName) {
    out.push({ op: 'renameContact', conversationId: id, name });
  }
  if (deletes) out.push({ op: 'deleteContact', conversationId: id });
  return out;
}

/** One campaign a press of a preset should start: an addToCampaign step and who it goes to. */
export interface PresetCampaignSend {
  template: string;
  skipIfUnread: boolean;
  dryRun: boolean;
  sendAs: SendAsMode;
  sendAsPageId?: string;
  recipients: Array<{ threadId: string; participantName: string; chatUrl: string }>;
  /** Matched the step but have no saved chat link, so can't be messaged. */
  noChatLink: number;
  /** The step's "only if" condition, for the campaign's record of who it went to. */
  when?: QueryGroup;
  /** A flow's message: "Sales · Opener (Message B)", so a split test's campaigns can be told apart. */
  flowMessage?: string;
}

/**
 * The campaigns one press of `preset` on `convs` should start — one per
 * addToCampaign step, holding EVERY contact that step applies to, so a bulk
 * press is one campaign rather than one per contact. Conditions are checked
 * per contact against the same snapshot stepsFor uses (the contacts as they
 * were when pressed). Steps with no recipients are left out.
 */
export function campaignSendsFor(
  preset: PresetAction,
  convs: Conversation[],
  store: Store,
  now = Date.now(),
): PresetCampaignSend[] {
  const ctx: QueryContext = { now, tags: store.tags, tagGroups: store.tagGroups, fieldDefs: store.fieldDefs, history: store.history, savedSearches: store.savedSearches };
  const out: PresetCampaignSend[] = [];
  if (preset.blocked) return out;
  const enrolled = new Set<string>();
  for (const step of preset.steps) {
    if (isFlowSend(step)) {
      out.push(...trackerCampaignSends(step, convs, store, ctx, enrolled));
      continue;
    }
    if (step.kind !== 'addToCampaign') continue;
    const template = resolveMessage(store, step.templateId, step.template);
    if (!template.trim()) continue;
    const send: PresetCampaignSend = {
      template,
      skipIfUnread: !!step.skipIfUnread,
      dryRun: !!step.dryRun,
      sendAs: step.sendAs === 'page' ? 'page' : 'profile',
      ...(step.sendAs === 'page' && step.sendAsPageId ? { sendAsPageId: step.sendAsPageId } : {}),
      recipients: [],
      noChatLink: 0,
      ...(step.when ? { when: step.when } : {}),
    };
    const seen = new Set<string>();
    for (const conv of convs) {
      if (seen.has(conv.id)) continue;
      seen.add(conv.id);
      if (step.when && !matchesQuery(conv, step.when, ctx)) continue;
      if (!conv.chatUrl) { send.noChatLink++; continue; }
      send.recipients.push({ threadId: conv.id, participantName: conv.participantName, chatUrl: conv.chatUrl });
    }
    if (send.recipients.length || send.noChatLink) out.push(send);
  }
  return out;
}

/**
 * "Enroll" and "Send their next flow message": one campaign per message, so a
 * split-tested step starts one for each of its messages.
 */
function trackerCampaignSends(
  step: Extract<PresetStep, { kind: 'trackerEnroll' | 'trackerSendNext' }>, convs: Conversation[], store: Store, ctx: QueryContext,
  /** `flow|contact` pairs an earlier enroll step of this press took, as in stepsFor. */
  enrolled: Set<string>,
): PresetCampaignSend[] {
  const byMessage = new Map<string, PresetCampaignSend>();
  const tracker = trackerById(store, step.trackerId);
  const seen = new Set<string>();
  for (const conv of convs) {
    if (seen.has(conv.id)) continue;
    seen.add(conv.id);
    if (step.when && !matchesQuery(conv, step.when, ctx)) continue;
    const next = flowSendFor(step, store, conv, true);
    if (!next) continue;
    if (step.kind === 'trackerEnroll' && !step.dryRun) {
      const key = `${step.trackerId}|${conv.id}`;
      if (enrolled.has(key)) continue;
      enrolled.add(key);
    }
    const key = `${next.nodeId}|${next.variantId || FIRST_VARIANT}`;
    let send = byMessage.get(key);
    if (!send) {
      const node = tracker && nodeById(tracker, next.nodeId);
      const which = variantName(node || undefined, next.variantId);
      send = {
        template: next.body, skipIfUnread: false, dryRun: !!step.dryRun, sendAs: 'profile',
        recipients: [], noChatLink: 0, ...(step.when ? { when: step.when } : {}),
        flowMessage: `${tracker?.name} · ${node?.title}${which ? ` (${which})` : ''}`,
      };
      byMessage.set(key, send);
    }
    if (!conv.chatUrl) { send.noChatLink++; continue; }
    send.recipients.push({ threadId: conv.id, participantName: conv.participantName, chatUrl: conv.chatUrl });
  }
  return [...byMessage.values()].filter((s) => s.recipients.length || s.noChatLink);
}

/** What a flow-sending step sends this contact, if anything. */
function flowSendFor(
  step: Extract<PresetStep, { kind: 'trackerEnroll' | 'trackerSendNext' }>, store: Store, conv: Conversation, ignoreChatLink = false,
): StepMessage | null {
  return step.kind === 'trackerEnroll'
    ? trackerEnrollSend(store, conv, step.trackerId, ignoreChatLink)
    : trackerNextSend(store, conv, step.trackerId, ignoreChatLink);
}

/** The first message of a flow this contact isn't in yet. Null when they are, or it has no text. */
export function trackerEnrollSend(store: Store, conv: Conversation, trackerId: string, ignoreChatLink = false): StepMessage | null {
  const tracker = trackerById(store, trackerId);
  if (!tracker || conv.trackers?.[trackerId] || (!conv.chatUrl && !ignoreChatLink)) return null;
  return stepMessageFor(store, tracker, tracker.startNodeId, conv);
}

/**
 * The message a contact is owed next in a flow: they're at a message step
 * whose message hasn't gone out since they got there, and its template has
 * text. `ignoreChatLink` counts contacts with no chat link too (so a press can
 * report them as skipped).
 */
export function trackerNextSend(
  store: Store, conv: Conversation, trackerId: string, ignoreChatLink = false,
): StepMessage | null {
  const tracker = trackerById(store, trackerId);
  const track = conv.trackers?.[trackerId];
  if (!tracker || !track || (!conv.chatUrl && !ignoreChatLink)) return null;
  if (trackStatus(tracker, track) !== 'yourTurn') return null;
  return stepMessageFor(store, tracker, track.node, conv);
}

/** The flow steps (in flows this contact is in) whose message is template `templateId`. */
function trackerStepsUsing(store: Store, conv: Conversation, templateId: string): { trackerId: string; nodeId: string; versionId: string; variantId?: string }[] {
  if (!conv.trackers) return [];
  const tpl = readTemplates(store).find((t) => t.id === templateId);
  if (!tpl) return [];
  const out: { trackerId: string; nodeId: string; versionId: string; variantId?: string }[] = [];
  for (const trackerId of Object.keys(conv.trackers)) {
    const tracker = trackerById(store, trackerId);
    const node = tracker?.nodes.find((n) => stepVariants(n).some((v) => v.templateId === templateId));
    if (!node) continue;
    const variantId = stepVariants(node).find((v) => v.templateId === templateId)!.id;
    out.push({ trackerId, nodeId: node.id, versionId: currentVersionId(tpl), ...(variantId !== FIRST_VARIANT ? { variantId } : {}) });
  }
  return out;
}

/** One webhook a press of a preset should POST to, and the contacts to POST. */
export interface PresetWebhookSend {
  url: string;
  conversationIds: string[];
  /** One POST with every contact, instead of one POST per contact. */
  batch?: boolean;
}

/**
 * The webhook POSTs one press of `preset` on `convs` calls for — one entry per
 * sendWebhook step, with every contact whose condition matched, read from the
 * same pre-press snapshot as stepsFor. Steps with no URL, or nobody matching,
 * are left out.
 */
export function webhookSendsFor(
  preset: PresetAction,
  convs: Conversation[],
  store: Store,
  now = Date.now(),
): PresetWebhookSend[] {
  const ctx: QueryContext = { now, tags: store.tags, tagGroups: store.tagGroups, fieldDefs: store.fieldDefs, history: store.history, savedSearches: store.savedSearches };
  const out: PresetWebhookSend[] = [];
  if (preset.blocked) return out;
  for (const step of preset.steps) {
    if (step.kind !== 'sendWebhook' || !step.url.trim()) continue;
    const ids = new Set<string>();
    for (const conv of convs) {
      if (step.when && !matchesQuery(conv, step.when, ctx)) continue;
      ids.add(conv.id);
    }
    if (ids.size) out.push({ url: step.url.trim(), conversationIds: [...ids], ...(step.batch ? { batch: true } : {}) });
  }
  return out;
}

/** Most Messenger tabs one dashboard press may open for "Open the CRM panel". */
export const MAX_PANEL_OPENS = 8;

/**
 * The contacts whose CRM panel one press of `preset` should open: those an
 * "Open the CRM panel" step's condition matches (read from the same pre-press
 * snapshot as stepsFor) and that have a chat to open. Each contact appears
 * once, however many such steps the preset has.
 */
export function panelOpensFor(
  preset: PresetAction,
  convs: Conversation[],
  store: Store,
  now = Date.now(),
): Conversation[] {
  if (preset.blocked) return [];
  const ctx: QueryContext = { now, tags: store.tags, tagGroups: store.tagGroups, fieldDefs: store.fieldDefs, history: store.history, savedSearches: store.savedSearches };
  const out = new Map<string, Conversation>();
  for (const step of preset.steps) {
    if (step.kind !== 'openPanel') continue;
    for (const conv of convs) {
      if (!conv.chatUrl || out.has(conv.id)) continue;
      if (step.when && !matchesQuery(conv, step.when, ctx)) continue;
      out.set(conv.id, conv);
    }
  }
  return [...out.values()];
}

/** One-line plain-English rendering of a preset, for the settings list and the button tooltip. */
export function describePreset(preset: PresetAction, store: Store): string {
  if (preset.steps.length === 0) return 'Does nothing yet — add some actions.';
  const tagName = (id: string) => store.tags[id]?.name || 'deleted tag';
  const fieldName = (id: string) => store.fieldDefs[id]?.name || 'deleted field';
  const ctx: QueryContext = { now: Date.now(), tags: store.tags, tagGroups: store.tagGroups, fieldDefs: store.fieldDefs, savedSearches: store.savedSearches };
  return preset.steps
    .map((s) => {
      const text = describeStepBody(s);
      return s.when ? `${text} (if ${describeQuery(s.when, ctx)})` : text;
    })
    .join(' · ');

  function describeStepBody(s: PresetStep): string {
    switch (s.kind) {
      case 'addTag': return `+${tagName(s.tagId)}`;
      case 'removeTag': return `−${tagName(s.tagId)}`;
      case 'appendName': return `name + "${s.text}"`;
      case 'prependName': return `"${s.text}" + name`;
      case 'setField': return `${fieldName(s.fieldId)} = ${s.value || '(clear)'}`;
      case 'addTask': return `task "${s.title || '(untitled)'}"${describeOffset(s.dueInDays, s.dueTime)}`;
      case 'completeTasks': return 'complete open tasks';
      case 'setFunnelStage': return `${store.tagGroups[s.groupId]?.name || 'deleted funnel'} → ${tagName(s.tagId)}`;
      case 'removeFromFunnel': return `remove from ${store.tagGroups[s.groupId]?.name || 'deleted funnel'}`;
      case 'advanceFunnel': return `advance in ${store.tagGroups[s.groupId]?.name || 'deleted funnel'}`;
      case 'archive': return 'archive';
      case 'unarchive': return 'unarchive';
      case 'deleteContact': return 'DELETE contact';
      case 'openPanel': return 'open the CRM panel';
      case 'runAction': return `run “${actionName(store, s.actionId)}”`;
      case 'addToCampaign': {
        const linked = templateName(store, s.templateId);
        if (linked) return `add to campaign (template "${linked}")${s.dryRun ? ' (dry run)' : ''}`;
        const first = (s.template.split('\n')[0] || '').trim();
        if (!first) return 'add to campaign (no message yet)';
        return `add to campaign "${first.length > 40 ? `${first.slice(0, 40)}…` : first}"${s.dryRun ? ' (dry run)' : ''}`;
      }
      case 'trackerEnroll':
        return `enroll in flow “${trackerById(store, s.trackerId)?.name || 'deleted flow'}” and send its first message${s.dryRun ? ' (dry run)' : ''}`;
      case 'trackerPlace': {
        const t = trackerById(store, s.trackerId);
        const at = t && s.nodeId ? nodeById(t, s.nodeId)?.title : undefined;
        return `place in flow “${t?.name || 'deleted flow'}”${at ? ` at “${at}”` : ''}`;
      }
      case 'trackerRespond': {
        const t = trackerById(store, s.trackerId);
        const r = t?.responses.find((x) => x.id === s.responseId);
        return `log ${r ? `“${r.label}”` : OUTCOME_LABEL[s.outcome].toLowerCase()} in “${t?.name || 'deleted flow'}”`;
      }
      case 'trackerSendNext':
        return `send next message in “${trackerById(store, s.trackerId)?.name || 'deleted flow'}”${s.dryRun ? ' (dry run)' : ''}`;
      case 'trackerRemove':
        return `remove from flow “${trackerById(store, s.trackerId)?.name || 'deleted flow'}”`;
      case 'sendWebhook': {
        if (!s.url.trim()) return 'send to webhook (no URL yet)';
        const how = s.batch ? ' (one request for all)' : '';
        try { return `send to webhook ${new URL(s.url).host}${how}`; } catch { return 'send to webhook (bad URL)'; }
      }
    }
  }
}

/**
 * An action's name for display, read straight from settings — presets.ts sits
 * below automations.ts in the import graph, so it can't call readActions.
 */
export function actionName(store: Pick<Store, 'settings'>, id: string): string {
  const bag = (store.settings || {}) as Record<string, unknown>;
  for (const key of ['automations', 'presetActions']) {
    const list = bag[key];
    if (!Array.isArray(list)) continue;
    const hit = list.find((a) => a && typeof a === 'object' && (a as { id?: unknown }).id === id) as
      { name?: unknown; label?: unknown; button?: { label?: unknown } } | undefined;
    if (hit) {
      const n = [hit.name, hit.button?.label, hit.label].find((x) => typeof x === 'string' && x.trim());
      return (n as string | undefined)?.trim() || 'Untitled action';
    }
  }
  return 'deleted action';
}

/** " due in 3 days at 14:00", " due today", or "" for an undated task. */
export function describeOffset(days: number | undefined, time: string | undefined): string {
  if (days === undefined) return '';
  const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
  return ` due ${when}${time ? ` at ${time}` : ''}`;
}
