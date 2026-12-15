// Campaigns: composing a bulk message, the shared send queue, and what
// happened to everything already sent.
//
// These were two separate dashboard tabs — Messaging and History — that each
// linked to the other to get their work done. They are one job, so they are
// one module and one destination with three sub-views.
//
// The notification pieces live here too: a failed send and a held queue are
// both campaign state, and both surface in the shell's drawer.

import { safeHref } from '../escape';
import { isInScope } from '../archiveScope';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Store, Tag, Conversation, SaveResult } from '../storage';
import {
  Campaign, CampaignRecipient, RecipientStatus, summarize, recentSends, renderTemplate, DEFAULTS,
  FailedSend, failureKey,
  QueueState, QueueMode, activeCampaigns, queueDepth,
  pendingRecipientIndex, runnableCampaigns, estimateCompletion, createCampaign,
  campaignMatchesQuery, matchingRecipients, failedRecipients, failureReport,
  notSentCount, campaignWorkspace, historyItemKey, MAX_RUNS_PER_ACTION, resendableFailures, familyOutcome, withInferredResends, familyUnreached, familyReached, type CampaignAudience,
  pickNext, planHold, queuePlan, isPlanLive, firstLiveStageIndex, } from '../campaigns';
import { materialize, placeNew, slotOf, updateStage, clampShare, MAX_SHARE, type PlacementRequest } from '../sendPlan';
import { SendPlanPanel, campaignColors } from './SendPlanPanel';
import { AutoPausePanel, resumeCampaignWithWarning } from './AutoPause';
import {
  addToOrigins, sourceFromOrigins, sourceText, partCounts, audiencePart, readCampaignSource, composerView,
  type SelectionOrigin,
} from '../campaignSource';
import { resolveAudience, describeAudience } from '../campaignAudience';
import { audienceSupport, type AudienceSupport } from '../audienceSupport';
import type { CampaignSourceView } from '../campaigns';
import { pickVariation, countVariations, variationIssue, VARIATION_COUNT_CAP } from '../variations';
import { isOnline as isDeviceOnline, LEASE_TTL_MS, type DeviceInfo } from '../devices';
import { isDisconnected } from '../syncHealth';
import { IS_UNPACKED } from '../devMode';
import { WORKER_NOT_LOADED } from '../product';
import {
  Banner, Button, Card, EmptyState, Input, Stack, Text,
  color, fontSize, fontWeight, radius, space,
} from '../ui/primitives';
import {
  MachineView, describeHold, sendBg, previewTags, formatRelativeTime, formatDateTime, parseLocalDateTime, toLocalDateTime,
  minutes, describePace, readPace, paceToConfig, ProfileUrlEditor, CopyButton, type SendingPace,
} from './shared';
import { QueryEditor } from './SearchBuilder';
import { TagPicker } from './TagPicker';
import { SavedSearchSelect } from './SavedSearchSelect';
import { SendAsPicker, sendAsInvalid, type SendAsValue } from './SendAsPicker';
import type { SendAsMode } from '../campaigns';
import { TemplateInsertPicker, SaveAsTemplate, LinkedTemplateSelect } from './MessageTemplates';
import { readTemplates, resolveMessage } from '../templates';
import { effectivePace } from '../pace';
import { readActions, writeActions, filterIsComplete, savedSearchProblem, MAX_AUTOMATIONS } from '../automations';
import { NarrowFilter, startingFilter } from './NarrowFilter';
import { isQueryEmpty, type QueryGroup } from '../search';
import { repeatTooOften } from '../actionMessages';
import { defaultRepeat, repeatAction, customAsSearch, type RepeatDraft } from '../composeRepeat';
import { RepeatControls } from './RepeatControls';
import { WaitingOnYouPanel, HoldNote } from './ContactProtection';
import { composerOverlap, heldCount, readTouchPolicy } from '../contactPolicy';
import { isTeamWorkspace } from '../team';
import type { WorkspacesView } from '../teamService';

// Inline code sample in the composer's help text.
const codeStyle: React.CSSProperties = { background: color.surface.sunken, padding: '1px 5px', borderRadius: 4 };

/**
 * A specific recipient line in Past sends, asked for from somewhere else.
 *
 * `nonce` exists because the same failure clicked twice is the same
 * campaign/thread pair: without something that changes, the second click sets
 * identical state, React re-renders nothing, and the row never scrolls back
 * into view.
 */
export interface HistoryFocus {
  campaignId: string;
  threadId: string;
  nonce: number;
}

/**
 * The background service worker didn't answer at all.
 *
 * Two audiences, one condition. A developer's copy is almost always mid-edit:
 * the loaded build predates a permission the composer now needs, and the fix is
 * the unpacked reload button. A customer's copy came from the store with its
 * permissions intact, so the same words send them hunting for a Developer mode
 * toggle that won't help — for them this is a worker that didn't wake, and the
 * ladder is refresh → toggle the extension → restart the browser.
 */
const NO_BACKGROUND_ERROR = IS_UNPACKED
  ? 'No response from the extension background. Fully reload the extension at chrome://extensions (Developer mode → ⟳ on this extension), then refresh this page — the messaging feature needs the new "alarms" permission.'
  : `${WORKER_NOT_LOADED} Nothing was sent. Refresh this page and try again. If it keeps happening, switch the extension off and back on at chrome://extensions, or restart your browser.`;

export function statusColor(s: RecipientStatus): string {
  switch (s) {
    case 'sent': return color.success.base;
    case 'error': return color.danger.base;
    case 'sending': return color.warning.base;
    default: return color.text.muted;
  }
}

export function statusLabel(s: RecipientStatus): string {
  switch (s) {
    case 'sent': return 'Sent';
    case 'error': return 'Error';
    case 'sending': return 'Sending…';
    default: return 'Pending';
  }
}

export function StatusBadge({ status, stoppedAtDeadline = false }: { status: Campaign['status']; stoppedAtDeadline?: boolean }) {
  const map: Record<Campaign['status'], { bg: string; fg: string; label: string }> = {
    scheduled: { bg: '#eef4ff', fg: color.accent.hover, label: '◷ Scheduled' },
    running: { bg: '#e8f5ee', fg: color.success.base, label: '● Running' },
    paused: { bg: color.warning.subtle, fg: color.warning.base, label: '❚❚ Paused' },
    completed: { bg: '#eef2f7', fg: color.text.secondary, label: '✓ Completed' },
    cancelled: { bg: '#fdecec', fg: color.danger.base, label: '✕ Cancelled' },
  };
  const s = status === 'cancelled' && stoppedAtDeadline
    ? { bg: color.warning.subtle, fg: color.warning.base, label: '⏹ Stopped at stop time' }
    : map[status];
  return (
    <span style={{ background: s.bg, color: s.fg, padding: '3px 10px', borderRadius: 12, fontSize: 11, fontWeight: 700 }}>
      {s.label}
    </span>
  );
}

/** Marks a campaign that holds back anyone who hasn't read the last message. */
/** Shown on campaigns that send as a Page; the personal profile is the norm and gets no chip. */
export function SendAsChip({ campaign }: { campaign: Pick<Campaign, 'sendAs' | 'sendAsPageId'> }) {
  if (campaign.sendAs !== 'page') return null;
  return (
    <span
      title={campaign.sendAsPageId ? `Only sends while Facebook is acting as Page ${campaign.sendAsPageId}` : 'Only sends while Facebook is acting as a Page'}
      style={{ background: color.surface.sunken, color: color.text.secondary, padding: '3px 9px', borderRadius: 12, fontSize: 11, fontWeight: 700, border: `1px solid ${color.border.control}` }}
    >
      As a Page{campaign.sendAsPageId ? ` · ${campaign.sendAsPageId}` : ''}
    </span>
  );
}

/**
 * Which workspace a campaign belongs to, shown only when that isn't the open
 * one (F13): the Campaigns list holds every workspace's campaigns, and a team
 * campaign sends — and files its history — in the team, whatever is open.
 */
export function WorkspaceChip({ campaign, openWorkspace }: { campaign: Pick<Campaign, 'workspace' | 'workspaceName'>; openWorkspace?: string }) {
  const ws = campaignWorkspace(campaign);
  if (openWorkspace === undefined || ws === (openWorkspace || 'personal')) return null;
  const label = ws === 'personal' ? 'Personal' : campaign.workspaceName || 'Another team workspace';
  return (
    <span title={`Belongs to the ${label} workspace: its contacts, history and webhooks are there, not in the one open now`}
      style={{ background: color.surface.sunken, color: color.text.secondary, padding: '3px 9px', borderRadius: 12, fontSize: 11, fontWeight: 700 }}>
      {label}
    </span>
  );
}

/** Whether a campaign's contacts are the ones in `store` (same workspace). */
function sameWorkspace(campaign: Pick<Campaign, 'workspace'>, store?: Pick<Store, 'workspace'>): boolean {
  return !!store && campaignWorkspace(campaign) === (store.workspace || 'personal');
}

export function UnreadGateChip() {
  return (
    <span
      title="Skips any recipient whose last message isn't marked Read by Facebook"
      style={{ background: color.surface.sunken, color: color.text.secondary, padding: '3px 9px', borderRadius: 12, fontSize: 11, fontWeight: 700, border: `1px solid ${color.border.control}` }}
    >
      👁 Read-only follow-up
    </span>
  );
}

export function DryRunChip() {
  return (
    <span style={{ background: color.warning.subtle, color: color.warning.base, padding: '3px 9px', borderRadius: 12, fontSize: 11, fontWeight: 700, border: `1px solid ${color.warning.base}` }}>
      🧪 Dry run
    </span>
  );
}

/**
 * A composer opened with something already in it, from elsewhere in the
 * dashboard: the Contacts tab's "Message" button, or "Resend to failed" on a
 * past campaign.
 *
 * Richer than the list of ids it replaced because resending needs the composer
 * to be a CONFIRMATION as much as a starting point — the same message, the
 * people it failed for, and the chance to strike some of them off before it
 * goes out again.
 */
export interface ComposeSeed {
  /** Contacts to select. */
  threadIds: string[];
  /** Message to put in the box. Absent leaves whatever is there. */
  template?: string;
  /**
   * Show ONLY these contacts in the picker. A resend of nine failed sends
   * lands as nine ticked rows to review, not as nine ticks lost somewhere in
   * eight hundred contacts. The user can drop the filter with one click.
   */
  restrict?: boolean;
  /** One line saying where this came from, shown above the picker. */
  note?: string;
  /** How these contacts were chosen, for the campaign's record. */
  origin?: Omit<SelectionOrigin, 'ids'>;
  /** A resend: the original campaign it becomes another run of (Campaign.resendOf). */
  resendOf?: { id: string; name: string };
}

/**
 * Everything the user has typed into the composer.
 *
 * Owned by the dashboard rather than by MessagingPanel, because the panel
 * unmounts the moment you switch to Active or Past sends — so a message being
 * written was thrown away by a glance at the queue, which is a bug people hit
 * about ten seconds after discovering the other two sub-views.
 *
 * Scoped to the tab: kept across navigation inside the dashboard, cleared when
 * a campaign actually starts, and gone when the tab closes. Deliberately NOT
 * persisted to storage — a draft that outlives the window would need its own
 * "discard" affordance, and a stale one silently pre-filling the composer weeks
 * later is worse than retyping.
 */
export interface ComposerDraft {
  template: string;
  /** Campaign title for History. Blank = the message's first line, as before. */
  name?: string;
  /** Selected contact ids. An array rather than a Set so the draft stays a plain value. */
  selected: string[];
  /** How the selected contacts were picked (Campaign.source). Unticked ids may
   *  linger here, so ticking someone again keeps how they were first chosen. */
  origins?: SelectionOrigin[];
  dryRun: boolean;
  skipIfUnread: boolean;
  /** Which identity this campaign may send as. Absent on drafts saved before
   *  this existed, which read as the personal profile. */
  sendAs?: SendAsMode;
  sendAsPageId?: string;
  /** Pace for THIS campaign, seeded from the saved one in Settings. */
  pace: SendingPace;
  /** Stop time as a datetime-local value ('' or absent = no stop time). */
  stopAt?: string;
  /** 'later' = hold it as a scheduled campaign until `startAt`. 'repeat' = save
   *  a repeating action instead (composeRepeat.ts). Absent = now. */
  startMode?: 'now' | 'later' | 'repeat';
  /** 'repeat' only: how often and who gets it each run. */
  repeat?: RepeatDraft;
  /** Start time as a datetime-local value. */
  startAt?: string;
  /** Scheduled only: send this saved template as it reads at the start time
   *  (Campaign.templateId). `template` keeps what was typed. */
  templateId?: string;
  /** Who it's for: ticked people, or a search worked out when it goes. */
  audienceKind?: 'savedSearch' | 'contacts';
  /** A saved search's id, or CUSTOM_SEARCH. */
  audienceSearchId?: string;
  /** The conditions typed under “Custom search…”. */
  audienceCustom?: QueryGroup;
  /** Extra conditions on top of the saved search, for this send or action only. */
  audienceNarrow?: QueryGroup;
  /** Picker narrowed to these ids (see ComposeSeed.restrict), or null for everyone. */
  restrictTo: string[] | null;
  /** Where a narrowed picker came from, shown above it. */
  note: string | null;
  /** Sending this adds a run to that campaign rather than starting a new one (ComposeSeed.resendOf). */
  resendOf?: { id: string; name: string };
}

/** The “Custom search…” entry in the composer's saved search list. */
export const CUSTOM_SEARCH = '__custom__';

export function emptyComposerDraft(pace: SendingPace): ComposerDraft {
  return { template: '', selected: [], dryRun: false, skipIfUnread: false, sendAs: 'profile', pace, restrictTo: null, note: null };
}

export interface MessagingPanelProps {
  conversations: Conversation[];
  tags: Tag[];
  store: Store;
  campaigns: Campaign[];
  queue: QueueState;
  machines: MachineView | null;
  seed: ComposeSeed | null;
  onConsumeSeed: () => void;
  /** The draft so far, or null before anything has been typed. */
  draft: ComposerDraft | null;
  /** Report an edit. Null resets the composer to empty (used after a send). */
  onDraftChange: (draft: ComposerDraft | null) => void;
  onChanged: () => void;
  onViewHistory: () => void;
  /** Draw the queue and in-flight campaign cards above the composer. False
   *  now that Campaigns has an Active sub-view that owns them. */
  showQueue?: boolean;
  /** Saves the store — enables "Save as template" and repeating messages. */
  updateStore?: (s: Store) => Promise<SaveResult>;
  /** Open an action's editor in Actions (after saving a repeating message). */
  onOpenAction?: (id: string) => void;
}

export function MessagingPanel({ conversations, tags, store, campaigns, queue, machines, seed, onConsumeSeed, draft: draftProp, onDraftChange, onChanged, onViewHistory, showQueue = true, updateStore, onOpenAction }: MessagingPanelProps) {
  // Everything typed into the composer lives in `draft`, which the DASHBOARD
  // owns — see ComposerDraft. Held there because this panel unmounts the moment
  // you switch to Active or Past sends, and a half-written message should
  // survive a glance at the queue.
  //
  // Absent means "nothing typed yet", so the defaults are computed fresh on
  // each render until the first edit. That is deliberately better than reading
  // the pace once on mount: the store loads asynchronously, and an early mount
  // used to pin the shipped defaults instead of the pace the user had saved.
  const pace = useMemo(() => readPace(store), [store]);
  const draft = draftProp ?? emptyComposerDraft(pace);
  const patch = (p: Partial<ComposerDraft>) => onDraftChange({ ...draft, ...p });

  const { template, dryRun, skipIfUnread } = draft;
  // A scheduled campaign can link a saved template instead of carrying its own
  // text. `message` is what would be sent if the template stayed as it is now.
  const templateId = draft.startMode === 'later' || draft.startMode === 'repeat' ? draft.templateId : undefined;
  const linkedTemplate = templateId ? readTemplates(store).find((t) => t.id === templateId) : undefined;
  const message = linkedTemplate ? linkedTemplate.body : template;
  const sendAsValue: SendAsValue = { sendAs: draft.sendAs === 'page' ? 'page' : 'profile', sendAsPageId: draft.sendAsPageId };
  const { minDelay, maxDelay, batchSize, pauseMin, pauseMax } = draft.pace;
  const setPace = (p: Partial<SendingPace>) => patch({ pace: { ...draft.pace, ...p } });
  // Stored as arrays (a draft has to be a plain object), used as sets.
  const selected = useMemo(() => new Set(draft.selected), [draft.selected]);
  const restrictTo = useMemo(() => (draft.restrictTo ? new Set(draft.restrictTo) : null), [draft.restrictTo]);
  const seedNote = draft.note;
  const setSelected = (next: Set<string>) => patch({ selected: Array.from(next) });

  // Transient, and deliberately NOT part of the draft: which tag the picker is
  // filtered by, or whether the pace section is open, is about looking rather
  // than about the message, and none of it is a loss to re-do.
  const [search, setSearch] = useState('');
  const [filterTag, setFilterTag] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [starting, setStarting] = useState(false);
  // Where in the send plan this campaign goes (sendPlan.ts). After everything
  // at 1× is where any campaign went before there was a plan.
  const [placeWhere, setPlaceWhere] = useState<PlacementRequest['where']>('after');
  const [placeStage, setPlaceStage] = useState('');
  const [placeShare, setPlaceShare] = useState(1);
  const [error, setError] = useState<string | null>(null);
  // Bumped to re-roll the {a|b} preview. The preview is one sample of many
  // possible messages, so it needs to be re-rollable to be worth anything.
  const [previewRoll, setPreviewRoll] = useState(0);

  // The recipient list's tag filter: the app's tag picker, one tag at a time.
  const tagsById = useMemo(() => Object.fromEntries(tags.map((t) => [t.id, t])), [tags]);

  // Adopt whatever opened this composer — a selection from Contacts, or a
  // resend of a past campaign's failures. Consumed immediately so a later
  // re-render can't re-apply it over edits the user has since made.
  useEffect(() => {
    if (!seed) return;
    onDraftChange({
      ...draft,
      selected: seed.threadIds,
      // The seed is a list of people, so show it rather than a saved search.
      audienceKind: 'contacts',
      origins: seed.origin ? [{ ...seed.origin, ids: seed.threadIds }] : [],
      // A seeded message is the one to send, so it replaces a linked template.
      ...(seed.template !== undefined ? { template: seed.template, templateId: undefined } : {}),
      restrictTo: seed.restrict ? seed.threadIds : null,
      note: seed.note || null,
      resendOf: seed.resendOf,
    });
    onConsumeSeed();
    // `draft` is read, not depended on: re-running this when the draft changes
    // would re-apply a consumed seed over the user's own edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed, onConsumeSeed]);

  // Everything currently in the queue — several campaigns can be live at once.
  const active = activeCampaigns(campaigns);
  const nextUp = pickNext(campaigns, queue)?.campaign || null;
  // Same colours as the send plan's key, so each detail card matches its chip.
  const accentOf = campaignColors(campaigns);

  // Contacts already waiting on a message from another live campaign. Queuing
  // overlapping groups is legitimate (a follow-up to a subset, say) but it's
  // also the easy way to message somebody twice by accident, so say so.
  const alreadyQueued = useMemo(() => pendingRecipientIndex(campaigns), [campaigns]);

  const sendable = conversations.filter((c) => isInScope(c) && (!restrictTo || restrictTo.has(c.id)));
  const filtered = sendable.filter((c) => {
    const matchesSearch = !search || (c.participantName || '').toLowerCase().includes(search.toLowerCase());
    const matchesTag = !filterTag || c.tags.includes(filterTag);
    return matchesSearch && matchesTag;
  });

  const selectedConvs = conversations.filter((c) => selected.has(c.id));
  const selectedWithUrl = selectedConvs.filter((c) => c.chatUrl);

  // Scheduling. A scheduled campaign is made with a RULE for who gets it
  // (CampaignAudience), and the sender resolves it at the start time — so a
  // tag added or removed in between is respected. "Pick contacts" still works:
  // those people are re-read then (archived since = dropped).
  const isLater = draft.startMode === 'later';
  // Repeating is saved as an action, which runs on a saved search: picked
  // contacts aren't offered, and a custom search has to be saved first.
  const isRepeat = draft.startMode === 'repeat';
  // The plan's stages that still have work, for "Join stage".
  const planNow = queuePlan(queue);
  const liveStages = Array.from(new Set(campaigns.filter(isPlanLive).map((c) => slotOf(planNow, c.id).stageIndex)))
    .sort((a, b) => a - b).map((i) => planNow.stages[i]).filter(Boolean);
  const placeTarget = placeWhere === 'stage'
    ? liveStages.find((x) => x.id === placeStage) || liveStages[liveStages.length - 1]
    : placeWhere === 'after' ? planNow.stages[planNow.stages.length - 1] : undefined;
  const placement: PlacementRequest | undefined = placeWhere === 'after' && placeShare === 1 ? undefined : {
    where: placeWhere,
    ...(placeWhere === 'stage' && placeTarget ? { stageId: placeTarget.id } : {}),
    share: clampShare(placeShare),
  };
  /** The queue as it would be with the draft placed — for its finish estimate. */
  const withDraftPlaced = (draftId: string): QueueState => {
    if (!placement) return queue;
    const base = materialize(queue.plan, queue.mode, campaigns.map((c) => ({ id: c.id, startedAt: c.startedAt || c.createdAt, live: isPlanLive(c) })));
    return { ...queue, plan: placeNew(base, draftId, placement, firstLiveStageIndex(base, campaigns)) };
  };
  const repeat = draft.repeat ?? defaultRepeat();
  const [savedRepeat, setSavedRepeat] = useState<{ id: string; name: string; team: boolean } | null>(null);
  const scheduledStart = isLater ? parseLocalDateTime(draft.startAt) : undefined;
  const audienceKind: 'savedSearch' | 'contacts' = isRepeat ? 'savedSearch' : draft.audienceKind || 'contacts';
  const isNow = !isLater && !isRepeat;
  // With no saved searches yet, the custom one is the only thing to offer.
  const hasSearches = Object.keys(store.savedSearches || {}).length > 0;
  const pickedSearch = draft.audienceSearchId;
  const searchId = pickedSearch === CUSTOM_SEARCH || (pickedSearch && store.savedSearches[pickedSearch])
    ? pickedSearch : hasSearches ? '' : CUSTOM_SEARCH;
  const isCustom = searchId === CUSTOM_SEARCH;
  const [blankCustom] = useState(startingFilter);
  const custom = draft.audienceCustom ?? blankCustom;
  const narrow = !isCustom && searchId ? draft.audienceNarrow : undefined;
  const customReady = !isQueryEmpty(custom) && filterIsComplete(custom, store);
  const narrowReady = filterIsComplete(narrow, store);
  const draftAudience = useMemo<CampaignAudience | null>(() => {
    if (audienceKind === 'contacts') return selectedWithUrl.length ? { kind: 'contacts', ids: selectedWithUrl.map((c) => c.id) } : null;
    if (isCustom) return customReady ? { kind: 'filtered', filter: custom } : null;
    if (!searchId || !narrowReady) return null;
    return narrow ? { kind: 'filtered', savedSearchId: searchId, filter: narrow } : { kind: 'savedSearch', savedSearchId: searchId };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audienceKind, searchId, custom, customReady, narrow, narrowReady, selectedWithUrl.map((c) => c.id).join(',')]);
  // "Right now that's N people" for a search audience.
  const audiencePreview = useMemo(
    () => (audienceKind === 'contacts' || !draftAudience ? null : resolveAudience(draftAudience, store)),
    [audienceKind, draftAudience, store],
  );
  // Why a search audience isn't ready to use yet.
  const searchUnready = !searchId ? 'Pick a saved search.'
    : isCustom ? 'Finish every condition in the custom search.'
      : 'Finish every condition under “Further narrow these results”, or switch it off.';
  const readyCount = audienceKind === 'contacts' ? selectedWithUrl.length : audiencePreview?.recipients.length ?? 0;

  // "If you start this now": the new campaign dropped into the live queue, so
  // the estimate reflects what's already ahead of it and the queue's mode.
  // Scheduled: worked out from the start time as if nothing else were queued
  // then — what will be is unknowable, and the stop-time warning is the part
  // that matters.
  const composerEta = useMemo(() => {
    if (readyCount === 0 || isRepeat) return null;
    if (isLater && !scheduledStart) return null;
    // Campaigns already queued are estimated at the Settings pace; the one
    // being drafted at the pace shown in this composer (which IS the Settings
    // pace unless it has been overridden for this campaign).
    const draftCfg = paceToConfig({ minDelay, maxDelay, batchSize, pauseMin, pauseMax });
    const settingsCfg = paceToConfig(pace);
    const draftStop = parseLocalDateTime(draft.stopAt);
    const from = scheduledStart ?? Date.now();
    const draftCampaign = {
      ...createCampaign({
        template: '',
        recipients: Array.from({ length: readyCount }, (_, i) => ({ threadId: `__p${i}`, participantName: '' })),
        config: draftCfg,
        ...(draftStop ? { stopAt: draftStop } : {}),
      }),
      id: '__composer_preview__',
      startedAt: from,
    };
    const est = scheduledStart
      ? estimateCompletion([], { ...queue, paused: false, nextSendAt: scheduledStart, inFlight: undefined, pausedForBatchUntil: undefined }, scheduledStart, {
        extra: draftCampaign, paceFor: () => draftCfg,
      })
      : estimateCompletion(campaigns, withDraftPlaced(draftCampaign.id), Date.now(), {
        extra: draftCampaign,
        paceFor: (c) => (c.id === draftCampaign.id ? draftCfg : effectivePace(c, settingsCfg)),
      });
    return {
      text: etaText(est.byCampaign[draftCampaign.id], est.assumesResume),
      cut: est.cutOff[draftCampaign.id] || 0,
      total: readyCount,
    };
  }, [readyCount, isRepeat, scheduledStart, minDelay, maxDelay, batchSize, pauseMin, pauseMax, pace, campaigns, queue, draft.stopAt, placeWhere, placeStage, placeShare]); // eslint-disable-line react-hooks/exhaustive-deps
  // The same Settings-pace estimate for the inline queue above the composer.
  const liveEstimate = useMemo(() => {
    const cfg = paceToConfig(pace);
    return estimateCompletion(campaigns, queue, Date.now(), { paceFor: (c) => effectivePace(c, cfg) });
  }, [pace, campaigns, queue]);
  const selectedWithoutUrl = selectedConvs.filter((c) => !c.chatUrl);
  // Who an immediate or picked send would reach that is already waiting on
  // another campaign: the ticked people, or whoever a search sent now matches.
  const queuedAlready = (audienceKind === 'contacts'
    ? selectedWithUrl.map((c) => ({ threadId: c.id, participantName: c.participantName }))
    : isNow ? audiencePreview?.recipients ?? [] : []
  ).filter((r) => alreadyQueued.has(r.threadId));
  // The same people, against contact protection: messaged too recently, or
  // waiting on your reply — this campaign would hold them (contactPolicy.ts).
  const touchPolicy = readTouchPolicy(store);
  const overlap = composerOverlap(
    audienceKind === 'contacts'
      ? selectedWithUrl.map((c) => ({ threadId: c.id, participantName: c.participantName }))
      : isNow ? audiencePreview?.recipients ?? [] : [],
    alreadyQueued, campaigns, (id) => store.conversations[id], touchPolicy, Date.now(),
  );
  const leaveOut = (ids: string[]) => {
    const next = new Set(selected);
    ids.forEach((id) => next.delete(id));
    setSelected(next);
  };

  const filterTagName = filterTag ? store.tags[filterTag]?.name || '(deleted tag)' : null;

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) { next.delete(id); setSelected(next); return; }
    next.add(id);
    const origins = draft.origins || [];
    // Ticked again after unticking: how they were first chosen still holds.
    if (origins.some((o) => o.ids.includes(id))) { setSelected(next); return; }
    patch({
      selected: Array.from(next),
      origins: addToOrigins(origins, {
        title: 'Ticked by hand in the composer',
        criteria: filterTagName ? [`While filtered by tag: ${filterTagName}`] : [],
      }, [id]),
    });
  };

  const selectAllFiltered = () => {
    const ids = filtered.filter((c) => c.chatUrl).map((c) => c.id);
    const allSelected = ids.every((id) => selected.has(id));
    const next = new Set(selected);
    if (allSelected) { ids.forEach((id) => next.delete(id)); setSelected(next); return; }
    const added = ids.filter((id) => !next.has(id));
    added.forEach((id) => next.add(id));
    const criteria = [
      ...(search.trim() ? [`Name search: “${search.trim()}”`] : []),
      ...(filterTagName ? [`Tag: ${filterTagName}`] : []),
      ...(restrictTo ? [`Within a narrowed list: ${seedNote || 'a chosen group'}`] : []),
    ];
    if (!criteria.length) criteria.push('No search or tag filters');
    patch({
      selected: Array.from(next),
      origins: addToOrigins(draft.origins || [], {
        title: 'Composer, “Toggle all shown”',
        criteria: [...criteria, 'Showing: Active contacts only'],
        matched: ids.length,
        // A narrowed list is a fixed group of people, which no filter finds again.
        ...(restrictTo ? {} : { view: composerView(search, filterTag, store) }),
      }, added),
    });
  };

  const previewName = (audienceKind === 'contacts' ? selectedConvs[0] : audiencePreview?.recipients[0])?.participantName || 'Jane Doe';
  // The preview goes through the same two steps a real send does — roll the
  // {a|b} groups, then substitute {{name}} — so what's on screen is a message
  // that could actually go out, not an approximation of one.
  const preview = useMemo(
    () => (message ? renderTemplate(pickVariation(message), previewName) : ''),
    // previewRoll is the re-roll button; it belongs in the deps precisely
    // because it doesn't appear in the body.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [message, previewName, previewRoll]
  );
  const variationCount = useMemo(() => (message ? countVariations(message) : 1), [message]);
  const variationWarning = useMemo(() => (message ? variationIssue(message) : null), [message]);

  // Repeating: saved as an action, then listed in Upcoming like any other.
  const saveRepeat = async () => {
    if (!updateStore) { setError('Repeating messages can’t be saved from here.'); return; }
    if (isCustom) { setError('Save this custom search first, under Recipients: a repeating message runs on a saved search.'); return; }
    if (!searchId || !store.savedSearches[searchId]) { setError('Pick a saved search.'); return; }
    const searchProblem = savedSearchProblem(store.savedSearches[searchId], store);
    if (searchProblem) { setError(searchProblem); return; }
    if (!narrowReady) { setError('Finish every condition under “Further narrow these results”, or switch it off.'); return; }
    const tooOften = repeatTooOften({ everyMinutes: repeat.everyMinutes, message: { template: message, skipIfUnread, dryRun, oncePerContact: repeat.oncePerContact, maxPerRun: repeat.maxPerRun } });
    if (tooOften) { setError(tooOften); return; }
    if (sendAsInvalid(sendAsValue)) { setError('The Page id must be digits only, or left blank for any Page.'); return; }
    // Asked only now: the composer has no other use for the workspace list.
    const ws = await sendBg<WorkspacesView>({ type: 'TEAM_WORKSPACES', payload: { refresh: false } });
    const team = ws && isTeamWorkspace(ws.active) ? { myEmail: ws.myEmail || '' } : null;
    const actions = readActions(store);
    if (actions.length >= MAX_AUTOMATIONS) { setError(`You already have ${MAX_AUTOMATIONS} actions, the most there can be. Delete one in Actions first.`); return; }
    const name = draft.name?.trim() || linkedTemplate?.name || message.trim().split('\n')[0].slice(0, 60);
    const action = repeatAction({
      name,
      savedSearchId: searchId,
      ...(narrow ? { when: narrow } : {}),
      repeat,
      template: message,
      ...(linkedTemplate ? { templateId: linkedTemplate.id } : {}),
      skipIfUnread,
      dryRun,
      sendAs: sendAsValue.sendAs,
      ...(sendAsValue.sendAsPageId?.trim() ? { sendAsPageId: sendAsValue.sendAsPageId.trim() } : {}),
      // In a team, the person saving runs it, and it sends from their Facebook.
      ...(team?.myEmail ? { runOn: team.myEmail } : {}),
      order: actions.length,
    });
    setStarting(true);
    try {
      await updateStore({ ...store, settings: writeActions(store.settings, [...actions, action]) });
      setSavedRepeat({ id: action.id, name, team: !!team });
      onDraftChange(null);
    } catch (e) {
      setError(`Could not save it: ${String((e as Error)?.message || e)}`);
    } finally {
      setStarting(false);
    }
  };

  const start = async () => {
    setError(null);
    setSavedRepeat(null);
    if (templateId && !linkedTemplate) { setError('The linked template was deleted — pick another, or choose “Type the message here”.'); return; }
    if (!message.trim()) { setError(linkedTemplate ? 'The linked template is empty.' : 'Please type a message template.'); return; }
    if (isRepeat) { await saveRepeat(); return; }
    if (isLater) {
      if (!scheduledStart) { setError('Pick when to start sending.'); return; }
      if (scheduledStart <= Date.now()) { setError('The start time has already passed — pick a later one, or send now.'); return; }
      if (!draftAudience) {
        setError(audienceKind === 'savedSearch' ? searchUnready : 'Select at least one recipient with a saved chat URL.');
        return;
      }
      if (audiencePreview?.blocked) { setError(audiencePreview.blocked); return; }
    } else if (audienceKind === 'contacts' && selectedWithUrl.length === 0) { setError('Select at least one recipient with a saved chat URL.'); return; }
    else if (audienceKind !== 'contacts' && !draftAudience) { setError(searchUnready); return; }
    if (minDelay > maxDelay) { setError('Min delay cannot be greater than max delay.'); return; }
    if (pauseMin > pauseMax) { setError('Min pause cannot be greater than max pause.'); return; }
    if (sendAsInvalid(sendAsValue)) { setError('The Page id must be digits only, or left blank for any Page.'); return; }
    const stopAt = parseLocalDateTime(draft.stopAt);
    if (draft.stopAt && !stopAt) { setError('The stop time is not a valid date and time.'); return; }
    if (stopAt && stopAt <= Date.now()) { setError('The stop time has already passed — pick a later one, or clear it.'); return; }
    if (stopAt && scheduledStart && stopAt <= scheduledStart) { setError('The stop time has to be after the start time.'); return; }

    // Sending a saved search now: worked out at this press, not taken from the
    // preview, so date conditions are measured from now.
    const searched = isNow && audienceKind !== 'contacts' && draftAudience
      ? { audience: draftAudience, ...resolveAudience(draftAudience, store) }
      : null;
    if (searched) {
      const problem = searched.blocked || searched.missing
        || (searched.recipients.length === 0 ? 'Nobody with a saved chat URL matches that search right now.' : null);
      if (problem) { setError(problem); return; }
    }

    setStarting(true);
    // A resend is a run of its original only when it goes now, to people picked here.
    const resend = draft.resendOf && audienceKind === 'contacts' && isNow ? draft.resendOf : undefined;
    // A scheduled search audience is recorded by the background when it starts.
    const source = searched
      ? { parts: [{ ...audiencePart(searched.audience, store), count: searched.recipients.length, matched: searched.matched }] }
      : audienceKind === 'contacts'
        ? sourceFromOrigins(draft.origins || [], selectedWithUrl.map((c) => c.id))
        : undefined;
    // Scheduled: nobody yet — the background resolves the audience at the start time.
    const recipients = isLater ? []
      : searched ? searched.recipients
      : selectedWithUrl.map((c) => ({ threadId: c.id, participantName: c.participantName, chatUrl: c.chatUrl }));
    const res = await sendBg<{ success: boolean; error?: string }>({
      type: 'START_CAMPAIGN',
      payload: {
        // The workspace this was composed in, so a switch elsewhere before the
        // background gets the message can't re-home it (F14).
        workspace: store.workspace || 'personal',
        template: message,
        ...(linkedTemplate ? { templateId: linkedTemplate.id } : {}),
        // A linked campaign is named for its template: the first line of the
        // message may be different by the time it goes.
        ...(draft.name?.trim() ? { name: draft.name.trim() } : linkedTemplate ? { name: linkedTemplate.name } : resend ? { name: `${resend.name} (resend)` } : {}),
        recipients,
        ...(resend ? { resendOf: resend.id } : {}),
        ...(source ? { source } : {}),
        dryRun,
        skipIfUnread,
        sendAs: sendAsValue.sendAs,
        ...(sendAsValue.sendAs === 'page' && sendAsValue.sendAsPageId?.trim() ? { sendAsPageId: sendAsValue.sendAsPageId.trim() } : {}),
        // Changed here for this campaign only: keep it. Otherwise the sender
        // follows the Settings pace live, including later changes to it.
        ...(describePace(draft.pace) !== describePace(pace) ? { paceOverride: true } : {}),
        ...(stopAt ? { stopAt } : {}),
        ...(placement && !isRepeat ? { placement } : {}),
        ...(isLater && scheduledStart && draftAudience ? { startAt: scheduledStart, audience: draftAudience } : {}),
        config: {
          minDelayMs: Math.round(minDelay * 60000),
          maxDelayMs: Math.round(maxDelay * 60000),
          batchSize: Math.round(batchSize),
          pauseMinMs: Math.round(pauseMin * 60000),
          pauseMaxMs: Math.round(pauseMax * 60000),
        },
      },
    });
    setStarting(false);
    if (res?.success) {
      // Sent, so the draft is spent — back to an empty composer, ready for the
      // next group. This is the only thing that clears it besides closing the
      // tab; navigating between sub-views deliberately does not.
      onDraftChange(null);
      setPlaceWhere('after'); setPlaceShare(1);
      onChanged();
      // Deliberately stay on the composer rather than jumping to History: the
      // whole point of the queue is that you can line up the next group
      // straight away, and the queue card above shows what's in flight.
    } else if (res === null) {
      setError(NO_BACKGROUND_ERROR);
    } else {
      setError(res.error || 'Failed to start campaign.');
    }
  };

  const inputStyle: React.CSSProperties = { width: '100%', padding: '9px 12px', border: `1px solid ${color.border.subtle}`, borderRadius: 7, fontSize: 13, boxSizing: 'border-box', outline: 'none' };
  const numStyle: React.CSSProperties = { width: 64, padding: '6px 8px', border: `1px solid ${color.border.control}`, borderRadius: 6, fontSize: 13 };

  return (
    <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      {/* Left: composer + config */}
      <div style={{ flex: '1 1 420px', minWidth: 360 }}>
        {/* The queue used to live above the composer on this same screen. It
            now has its own sub-view, so Compose is only about composing —
            except that a running queue is still worth a one-line mention here,
            since it changes what the Start button does. */}
        {showQueue && active.length > 0 && (
          <div style={{ marginBottom: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <QueueCard campaigns={campaigns} queue={queue} machines={machines} onChanged={onChanged} onViewHistory={onViewHistory} pace={pace} />
            {active.map((c) => (
              <ActiveCampaignCard
                key={c.id}
                campaign={c}
                queue={queue}
                isNext={nextUp?.id === c.id}
                onChanged={onChanged}
                doneAt={liveEstimate.byCampaign[c.id]}
                assumesResume={liveEstimate.assumesResume}
                cut={liveEstimate.cutOff[c.id]}
                accent={accentOf.get(c.id)}
              />
            ))}
          </div>
        )}

        <div style={{ background: color.surface.raised, borderRadius: 10, padding: 18, boxShadow: '0 1px 3px rgba(0,0,0,0.08)', marginBottom: 14 }}>
          <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: color.text.secondary, marginBottom: 4 }} htmlFor="campaign-name">
            Campaign name <span style={{ fontWeight: 400, color: color.text.muted }}>(optional — shown in Upcoming, Sending and Past sends)</span>
          </label>
          <input
            id="campaign-name"
            value={draft.name || ''}
            onChange={(e) => patch({ name: e.target.value })}
            placeholder={linkedTemplate ? 'Defaults to the template’s name' : 'Defaults to the first line of the message'}
            maxLength={80}
            style={{ ...inputStyle, marginBottom: 14 }}
          />
          <h3 style={{ margin: '0 0 6px', fontSize: 15, fontWeight: 700 }}>Compose template</h3>
          <p style={{ margin: '0 0 12px', fontSize: 12, color: color.text.muted, lineHeight: 1.6 }}>
            Use <code style={codeStyle}>{'{{name}}'}</code> or{' '}
            <code style={codeStyle}>{'{{firstName}}'}</code> to personalize each message.
            <br />
            Use <code style={codeStyle}>{'{Hey|Hi}'}</code> to vary the wording — each person gets one of
            the options at random, and they nest:{' '}
            <code style={codeStyle}>{'{Hope you\'re {well|good}|How are you}'}</code>.
          </p>
          {(isLater || isRepeat) && (
            <div style={{ marginBottom: 8 }}>
              <LinkedTemplateSelect
                store={store}
                templateId={templateId}
                onChange={(t) => patch({ templateId: t?.id })}
                missingText="The linked template was deleted. Pick another, or type the message."
                linkedHint={isRepeat
                  ? 'Read at each run, so edits to it reach the next one. Edit it in Campaigns → Templates.'
                  : 'Read when the campaign starts, so edits made before then are included. Edit it in Campaigns → Templates.'}
              />
            </div>
          )}
          {!linkedTemplate && (
            <>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
                <TemplateInsertPicker
                  store={store}
                  onPick={(body) => patch({ template: template.trim() ? `${template.replace(/\s+$/, '')}\n\n${body}` : body })}
                />
                {updateStore && <SaveAsTemplate store={store} updateStore={updateStore} body={template} />}
              </div>
              <textarea
                value={template}
                onChange={(e) => patch({ template: e.target.value })}
                placeholder="Hi {{firstName}}, just wanted to reach out…"
                rows={6}
                style={{ ...inputStyle, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }}
              />
            </>
          )}
          {variationWarning && (
            <div style={{ marginTop: 10 }}>
              {/* A warning, not a block. "}" is a character people legitimately
                  type, and refusing to send over one would be worse than
                  saying so — the preview below shows exactly what goes out. */}
              <Banner tone="warning">{variationWarning}</Banner>
            </div>
          )}
          {preview && (
            <div style={{ marginTop: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: color.text.muted, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                  Preview ({previewName})
                </div>
                {variationCount > 1 && (
                  <>
                    <span style={{ fontSize: 11, color: color.text.muted }}>
                      · 1 of {variationCount >= VARIATION_COUNT_CAP ? `${VARIATION_COUNT_CAP.toLocaleString()}+` : variationCount.toLocaleString()} possible message{variationCount !== 1 ? 's' : ''}
                    </span>
                    <button
                      onClick={() => setPreviewRoll((n) => n + 1)}
                      title="Show another of the messages this template can produce"
                      style={{ marginLeft: 'auto', background: 'none', border: 'none', color: color.accent.base, fontSize: 11, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}
                    >
                      Shuffle
                    </button>
                  </>
                )}
              </div>
              <div style={{ background: color.surface.sunken, borderRadius: 8, padding: '10px 14px', fontSize: 13, color: color.text.secondary, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>
                {preview}
              </div>
            </div>
          )}
        </div>

        {/* Pacing config. A repeating message follows the Settings pace. */}
        {!isRepeat && (
        <div style={{ background: color.surface.raised, borderRadius: 10, padding: 18, boxShadow: '0 1px 3px rgba(0,0,0,0.08)', marginBottom: 14 }}>
          <button
            onClick={() => setShowAdvanced(!showAdvanced)}
            style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 14, fontWeight: 700, color: color.text.primary, padding: 0, display: 'flex', alignItems: 'center', gap: 6 }}
          >
            {showAdvanced ? '▾' : '▸'} Sending pace
          </button>
          <div style={{ fontSize: 12, color: color.text.muted, marginTop: 6 }}>
            {describePace({ minDelay, maxDelay, batchSize, pauseMin, pauseMax })}
          </div>
          {!showAdvanced && describePace({ minDelay, maxDelay, batchSize, pauseMin, pauseMax }) !== describePace(pace) && (
            <Text as="div" size="micro" tone="warning" style={{ marginTop: space.xs }}>
              Overridden for this campaign — your saved pace is unchanged.
            </Text>
          )}
          {showAdvanced && (
            <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, flexWrap: 'wrap' }}>
                <span style={{ width: 150, color: color.text.secondary }}>Delay between (min):</span>
                <input type="number" min={0} step={0.5} value={minDelay} onChange={(e) => setPace({ minDelay: Number(e.target.value) })} style={numStyle} />
                <span>to</span>
                <input type="number" min={0} step={0.5} value={maxDelay} onChange={(e) => setPace({ maxDelay: Number(e.target.value) })} style={numStyle} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, flexWrap: 'wrap' }}>
                <span style={{ width: 150, color: color.text.secondary }}>Pause every (msgs):</span>
                <input type="number" min={1} step={1} value={batchSize} onChange={(e) => setPace({ batchSize: Number(e.target.value) })} style={numStyle} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, flexWrap: 'wrap' }}>
                <span style={{ width: 150, color: color.text.secondary }}>Pause length (min):</span>
                <input type="number" min={0} step={1} value={pauseMin} onChange={(e) => setPace({ pauseMin: Number(e.target.value) })} style={numStyle} />
                <span>to</span>
                <input type="number" min={0} step={1} value={pauseMax} onChange={(e) => setPace({ pauseMax: Number(e.target.value) })} style={numStyle} />
              </div>
            </div>
          )}
        </div>
        )}

        {/* Start */}
        <div style={{ background: color.surface.raised, borderRadius: 10, padding: 18, boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}>
          <div style={{ fontSize: 13, color: color.text.secondary, marginBottom: 10 }}>
            {audiencePreview ? (
              <>
                <strong>{audiencePreview.recipients.length}</strong> contact{audiencePreview.recipients.length !== 1 ? 's' : ''} match right now
                {audiencePreview.noChatUrl > 0 && (
                  <span style={{ color: color.warning.base }}> · {audiencePreview.noChatUrl} more without a chat URL</span>
                )}
                <span style={{ color: color.text.muted }}>{isRepeat ? ' — worked out again at each run' : isLater ? ' — worked out again when it starts' : ' — worked out again when you start'}</span>
              </>
            ) : audienceKind !== 'contacts' ? (
              <span style={{ color: color.text.muted }}>{!searchId ? 'No saved search picked yet' : 'Search conditions not finished yet'}</span>
            ) : (
              <>
                <strong>{selectedWithUrl.length}</strong> recipient{selectedWithUrl.length !== 1 ? 's' : ''} ready
                {selectedWithoutUrl.length > 0 && (
                  <span style={{ color: color.warning.base }}> · {selectedWithoutUrl.length} skipped (no chat URL)</span>
                )}
              </>
            )}
          </div>
          {error && (
            <div style={{ background: '#fdecec', color: color.danger.base, borderRadius: 6, padding: '8px 12px', fontSize: 12, marginBottom: 10 }}>
              {error}
            </div>
          )}
          {queuedAlready.length > 0 && (
            <div style={{ background: color.warning.subtle, color: color.warning.base, borderRadius: 6, padding: '8px 12px', fontSize: 12, marginBottom: 10, lineHeight: 1.5 }}>
              <strong>{queuedAlready.length}</strong> {audienceKind === 'contacts' ? 'selected' : 'matching'} contact{queuedAlready.length !== 1 ? 's are' : ' is'} already
              waiting on a message from another campaign
              {' '}({queuedAlready.slice(0, 3).map((c) => c.participantName).join(', ')}
              {queuedAlready.length > 3 ? `, +${queuedAlready.length - 3} more` : ''}).
              {touchPolicy.enabled
                ? ' Contact protection spaces the two messages out, and an earlier send-plan stage goes first.'
                : " They'll receive both."}
            </div>
          )}
          {(overlap.theirTurn.length > 0 || overlap.recent.length > 0) && (
            <div data-testid="composer-protection" style={{ background: color.warning.subtle, color: color.warning.base, borderRadius: 6, padding: '8px 12px', fontSize: 12, marginBottom: 10, lineHeight: 1.5 }}>
              {overlap.theirTurn.length > 0 && (
                <div>
                  <strong>{overlap.theirTurn.length}</strong> waiting on your reply ({overlap.theirTurn.slice(0, 3).map((c) => c.participantName).join(', ')}
                  {overlap.theirTurn.length > 3 ? `, +${overlap.theirTurn.length - 3} more` : ''}) — held until you've answered.
                </div>
              )}
              {overlap.recent.length > 0 && (
                <div>
                  <strong>{overlap.recent.length}</strong> messaged in the last {touchPolicy.capHours} h ({overlap.recent.slice(0, 3).map((c) => c.participantName).join(', ')}
                  {overlap.recent.length > 3 ? `, +${overlap.recent.length - 3} more` : ''}) — they'll wait until that's passed.
                </div>
              )}
              {audienceKind === 'contacts' && (
                <button type="button" onClick={() => leaveOut([...overlap.theirTurn, ...overlap.recent].map((c) => c.threadId))}
                  style={{ marginTop: 6, background: 'none', border: `1px solid ${color.warning.base}`, color: color.warning.base, borderRadius: 6, padding: '3px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
                  Leave them out
                </button>
              )}
            </div>
          )}
          {!isLater && !isRepeat && active.length > 0 && (
            <div style={{ background: '#eef4ff', color: color.accent.hover, borderRadius: 6, padding: '8px 12px', fontSize: 12, marginBottom: 10, lineHeight: 1.5 }}>
              This joins the existing queue ({active.length} campaign{active.length !== 1 ? 's' : ''} in flight).
              Messages still go out one at a time on the shared pace — nothing sends faster, it just takes turns.
            </div>
          )}
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '10px 12px', background: dryRun ? color.warning.subtle : color.surface.sunken, borderRadius: 7, marginBottom: 10, cursor: 'pointer', border: dryRun ? `1px solid ${color.warning.base}` : '1px solid transparent' }}>
            <input type="checkbox" checked={dryRun} onChange={(e) => patch({ dryRun: e.target.checked })} style={{ marginTop: 2, cursor: 'pointer' }} />
            <span style={{ fontSize: 12, color: color.text.secondary, lineHeight: 1.4 }}>
              <strong>Dry run</strong> — type the message into each chat but <strong>don't send it</strong>. Great for testing on one contact first. Marked "sent" once the text is confirmed in the composer.
            </span>
          </label>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '10px 12px', background: color.surface.sunken, borderRadius: 7, marginBottom: 10, cursor: 'pointer', border: '1px solid transparent' }}>
            <input type="checkbox" checked={skipIfUnread} onChange={(e) => patch({ skipIfUnread: e.target.checked })} style={{ marginTop: 2, cursor: 'pointer' }} />
            <span style={{ fontSize: 12, color: color.text.secondary, lineHeight: 1.4 }}>
              <strong>Only if they've read the last message</strong> — skip anyone who hasn't opened the last
              message in the thread. That's the little photo of them Facebook tucks under the message once
              they've seen it. For follow-ups: piling a second nudge onto
              someone who never opened the first is what makes a campaign look automated.
              {' '}Skipped people are listed in Past sends and can be requeued.
              {skipIfUnread && (
                <span style={{ display: 'block', marginTop: 4, color: color.warning.base }}>
                  If Facebook shows no read status at all for a thread, that contact is skipped too —
                  “can't tell” is treated as “not read”.
                </span>
              )}
            </span>
          </label>
          <div style={{ marginBottom: 10 }}>
            <SendAsPicker value={sendAsValue} onChange={(v) => patch({ sendAs: v.sendAs, sendAsPageId: v.sendAsPageId })} />
          </div>
          <div style={{ padding: '10px 12px', background: isLater || isRepeat ? '#eef4ff' : color.surface.sunken, borderRadius: 7, marginBottom: 10, border: isLater || isRepeat ? `1px solid ${color.accent.base}` : '1px solid transparent' }}>
            <div style={{ fontSize: 12, color: color.text.secondary, lineHeight: 1.4 }}>
              <strong>Start sending</strong>
            </div>
            <div style={{ display: 'flex', gap: 14, alignItems: 'center', marginTop: 6, flexWrap: 'wrap', fontSize: 12, color: color.text.secondary }}>
              <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="campaign-start-mode"
                  checked={!isLater && !isRepeat}
                  // Sending now has no linked template: if nothing was typed,
                  // its text moves into the box rather than vanishing.
                  onChange={() => patch({ startMode: 'now', ...(linkedTemplate && !template.trim() ? { template: linkedTemplate.body } : {}) })}
                />
                Now
              </label>
              <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="campaign-start-mode"
                  checked={isLater}
                  onChange={() => patch({ startMode: 'later', ...(draft.startAt ? {} : { startAt: toLocalDateTime(Date.now() + 3600_000) }) })}
                />
                Later, at
              </label>
              <input
                aria-label="Start sending at"
                type="datetime-local"
                value={draft.startAt || ''}
                min={toLocalDateTime(Date.now())}
                disabled={!isLater}
                onChange={(e) => patch({ startMode: 'later', startAt: e.target.value })}
                style={{ padding: '6px 8px', border: `1px solid ${color.border.control}`, borderRadius: 6, fontSize: 13, opacity: isLater ? 1 : 0.5 }}
              />
              <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="campaign-start-mode"
                  checked={isRepeat}
                  onChange={() => patch({ startMode: 'repeat', repeat, audienceKind: 'savedSearch' })}
                />
                Repeating
              </label>
            </div>
            {isRepeat && <RepeatControls value={repeat} onChange={(r) => patch({ repeat: r })} hasMessage={!!message.trim()} />}
            {isLater && (
              <div style={{ marginTop: 6, fontSize: 12, color: color.accent.hover, lineHeight: 1.4 }}>
                Held until then. Who it goes to is worked out <strong>when it starts</strong>, not now — choose the
                audience under Recipients (a saved or custom search), and anyone who starts or stops matching in the
                meantime is in or out accordingly. It starts on whichever machine is sending at the time. The message is kept as
                written now, unless you link a saved template under Compose template.
              </div>
            )}
          </div>
          {!isRepeat && (
          <div style={{ padding: '10px 12px', background: color.surface.sunken, borderRadius: 7, marginBottom: 10 }}>
            <label htmlFor="campaign-stop-at" style={{ display: 'block', fontSize: 12, color: color.text.secondary, lineHeight: 1.4 }}>
              <strong>Stop sending at</strong> <span style={{ color: color.text.muted }}>(optional)</span> — for time-limited messages
              like holiday greetings. Anyone not messaged by then is skipped and listed as not sent.
            </label>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
              <input
                id="campaign-stop-at"
                type="datetime-local"
                value={draft.stopAt || ''}
                min={toLocalDateTime(scheduledStart ?? Date.now())}
                onChange={(e) => patch({ stopAt: e.target.value })}
                style={{ padding: '6px 8px', border: `1px solid ${color.border.control}`, borderRadius: 6, fontSize: 13 }}
              />
              {draft.stopAt && (
                <button onClick={() => patch({ stopAt: '' })} style={{ background: 'none', border: 'none', color: color.accent.base, fontSize: 12, cursor: 'pointer', textDecoration: 'underline' }}>
                  Clear
                </button>
              )}
            </div>
          </div>
          )}
          {!isRepeat && active.length > 0 && (
            <fieldset style={{ border: `1px solid ${color.border.subtle}`, borderRadius: 8, padding: '8px 12px', margin: '0 0 12px' }}>
              <legend style={{ fontSize: 12, fontWeight: 600, color: color.text.secondary, padding: '0 4px' }}>Where in the queue</legend>
              <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, padding: '2px 0', cursor: 'pointer' }}>
                <input type="radio" name="place-where" checked={placeWhere === 'after'} onChange={() => setPlaceWhere('after')} />
                After everything
                <span style={{ fontSize: 12, color: color.text.muted }}>{liveStages.length > 1 && placeTarget ? `— joins “${placeTarget.name}”, the last stage` : '— joins the queue'}</span>
              </label>
              {liveStages.length > 1 && (
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, padding: '2px 0', cursor: 'pointer' }}>
                  <input type="radio" name="place-where" checked={placeWhere === 'stage'} onChange={() => setPlaceWhere('stage')} />
                  Join stage
                  <select
                    aria-label="Stage to join"
                    value={placeTarget && placeWhere === 'stage' ? placeTarget.id : placeStage || liveStages[0].id}
                    onChange={(e) => { setPlaceStage(e.target.value); setPlaceWhere('stage'); }}
                    style={{ fontSize: 12, border: `1px solid ${color.border.control}`, borderRadius: 4, padding: '2px 4px' }}
                  >
                    {liveStages.map((x, i) => <option key={x.id} value={x.id}>{i + 1}: {x.name}</option>)}
                  </select>
                </label>
              )}
              <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, padding: '2px 0', cursor: 'pointer' }}>
                <input type="radio" name="place-where" checked={placeWhere === 'next'} onChange={() => setPlaceWhere('next')} />
                Send next
                <span style={{ fontSize: 12, color: color.text.muted }}>— a new stage at the top; everything else waits until it’s done</span>
              </label>
              {(placeWhere === 'next' || placeTarget?.mix === 'share') && (
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, color: color.text.secondary, marginTop: 4 }}>
                  Share
                  <button type="button" aria-label="Less share" disabled={placeShare <= 1} onClick={() => setPlaceShare(placeShare - 1)} style={{ border: `1px solid ${color.border.control}`, background: color.surface.raised, borderRadius: 4, padding: '0 7px', cursor: 'pointer' }}>−</button>
                  <b style={{ minWidth: 24, textAlign: 'center' }}>{placeShare}×</b>
                  <button type="button" aria-label="More share" disabled={placeShare >= MAX_SHARE} onClick={() => setPlaceShare(placeShare + 1)} style={{ border: `1px solid ${color.border.control}`, background: color.surface.raised, borderRadius: 4, padding: '0 7px', cursor: 'pointer' }}>+</button>
                  <span style={{ color: color.text.muted }}>messages for each one a 1× campaign sends</span>
                </div>
              )}
            </fieldset>
          )}
          <button
            onClick={start}
            disabled={starting}
            style={{
              width: '100%', background: starting ? '#9ec7b3' : dryRun ? color.warning.base : color.success.base, color: color.surface.raised, border: 'none',
              padding: '12px 16px', borderRadius: 8, fontWeight: 700, fontSize: 14,
              cursor: starting ? 'not-allowed' : 'pointer',
            }}
          >
            {starting
              ? (isRepeat ? 'Saving…' : 'Queuing…')
              : isRepeat
                ? `${dryRun ? 'Save repeating dry run' : 'Save repeating action'}${audiencePreview ? ` → ${readyCount} matching now` : ''}`
              : isLater
                ? `${dryRun ? 'Schedule dry run' : 'Schedule'}${scheduledStart ? ` for ${formatDateTime(scheduledStart)}` : ''} → ${audiencePreview ? `${readyCount} matching now` : `${readyCount} recipient${readyCount !== 1 ? 's' : ''}`}`
                : `${dryRun ? 'Queue dry run' : active.length > 0 ? 'Add to queue' : 'Start campaign'} → ${readyCount} recipient${readyCount !== 1 ? 's' : ''}`}
          </button>
          {savedRepeat && (
            <div role="status" style={{ marginTop: 10, background: color.success.subtle, color: color.success.base, borderRadius: 6, padding: '8px 12px', fontSize: 12, lineHeight: 1.5 }}>
              Saved as the repeating action <strong>{savedRepeat.name}</strong>. It’s listed in Upcoming.
              {savedRepeat.team && ' Your team can see it in Actions; it runs on your computer and sends from your Facebook.'}
              {onOpenAction && (
                <>
                  {' '}
                  <button
                    onClick={() => onOpenAction(savedRepeat.id)}
                    style={{ background: 'none', border: 'none', padding: 0, color: color.accent.base, fontSize: 12, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}
                  >
                    Open it in Actions
                  </button>
                </>
              )}
            </div>
          )}
          {composerEta && composerEta.cut > 0 && (
            <div style={{ marginTop: 6, fontSize: 12, color: color.warning.base, textAlign: 'center' }} title={ETA_HINT}>
              {composerEta.cut >= composerEta.total
                ? `At this pace none of the ${composerEta.total} would go out before the stop time.`
                : `At this pace about ${composerEta.cut} of ${composerEta.total} won't go out before the stop time${composerEta.text ? ` — the rest by ${composerEta.text}` : ''}.`}
            </div>
          )}
          {composerEta && composerEta.cut === 0 && composerEta.text && (
            <div style={{ marginTop: 6, fontSize: 12, color: color.text.muted, textAlign: 'center' }} title={ETA_HINT}>
              Would finish {composerEta.text}
              {isLater
                ? ' · if nothing else is queued by then'
                : active.length > 0 && (placeWhere === 'next'
                  ? ' · sent before everything already queued'
                  : ` · ${placeTarget?.mix === 'ordered' ? 'after the campaigns already queued' : 'sharing the queue with the campaigns already queued'}`)}
            </div>
          )}
        </div>
      </div>

      {/* Right: recipient picker */}
      <div style={{ flex: '1 1 320px', minWidth: 300 }}>
        <div style={{ background: color.surface.raised, borderRadius: 10, padding: 16, boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>Recipients</h3>
            {audienceKind === 'contacts' && (
              <button onClick={selectAllFiltered} style={{ background: 'none', border: 'none', color: color.accent.base, fontSize: 12, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}>
                Toggle all shown
              </button>
            )}
          </div>
          <div role="radiogroup" aria-label="Who it goes to" style={{ display: 'flex', gap: 6, marginBottom: 10, flexWrap: 'wrap' }}>
            {([
              ['savedSearch', 'Saved search'],
              ['contacts', 'Pick contacts'],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                role="radio"
                aria-checked={audienceKind === k}
                disabled={isRepeat && k === 'contacts'}
                title={isRepeat && k === 'contacts' ? 'A repeating message runs on a saved search, so it picks up people as they start matching.' : undefined}
                onClick={() => patch({ audienceKind: k })}
                style={{ padding: '4px 10px', borderRadius: 12, border: `1px solid ${color.border.control}`, background: audienceKind === k ? color.accent.base : color.surface.raised, color: audienceKind === k ? color.surface.raised : color.text.secondary, fontSize: 12, cursor: 'pointer', fontWeight: 600 }}
              >
                {label}
              </button>
            ))}
          </div>
          {audienceKind !== 'contacts' && (
            <AudienceRuleEditor
              store={store}
              searchId={searchId}
              custom={custom}
              narrow={draft.audienceNarrow}
              preview={audiencePreview}
              sendingNow={isNow}
              onChange={patch}
            />
          )}
          {isRepeat && isCustom && customReady && updateStore && (
            <div style={{ marginTop: 8, fontSize: 12, color: color.text.muted, lineHeight: 1.4 }}>
              A repeating message runs on a saved search.{' '}
              <button
                onClick={async () => {
                  const s = customAsSearch(custom, store);
                  await updateStore({ ...store, savedSearches: { ...store.savedSearches, [s.id]: s } });
                  patch({ audienceKind: 'savedSearch', audienceSearchId: s.id });
                }}
                style={{ background: 'none', border: 'none', padding: 0, color: color.accent.base, fontSize: 12, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}
              >
                Save this custom search
              </button>
            </div>
          )}
          {audienceKind === 'contacts' && (<>
          {isLater && (
            <div style={{ fontSize: 12, color: color.text.muted, marginBottom: 10, lineHeight: 1.4 }}>
              Exactly these people. They're re-checked when it starts — anyone archived or deleted by then is left out.
            </div>
          )}
          {/* A seeded, narrowed picker. Says where the list came from and how
              to get out of it — a filtered picker with no way back would look
              like the rest of the contacts had gone missing. */}
          {restrictTo && (
            <div style={{ background: '#eef4ff', borderRadius: 7, padding: '8px 12px', marginBottom: 10, fontSize: 12, color: color.accent.hover, lineHeight: 1.5 }}>
              <div style={{ fontWeight: 600 }}>{seedNote || 'Showing a chosen group'}</div>
              {draft.resendOf && (
                <div style={{ marginTop: 2 }}>Sent now, this shows in Past sends as another run of “{draft.resendOf.name}”.</div>
              )}
              <div style={{ marginTop: 2 }}>
                Untick anyone you'd rather not message, then start.{' '}
                <button
                  onClick={() => patch({ restrictTo: null, note: null })}
                  style={{ background: 'none', border: 'none', padding: 0, color: color.accent.base, fontSize: 12, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}
                >
                  Show all contacts
                </button>
              </div>
            </div>
          )}
          <input
            type="text"
            placeholder="Search contacts…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ ...inputStyle, marginBottom: 10 }}
          />
          {tags.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
              <span style={{ fontSize: 12, color: color.text.muted }}>Tag</span>
              <TagPicker
                mode="single"
                label="Filter recipients by tag"
                tags={tagsById}
                groups={store.tagGroups}
                selected={filterTag ? [filterTag] : []}
                onChange={(ids) => setFilterTag(ids[0] ?? null)}
                placeholder="All tags"
                clearLabel="All tags"
                style={{ width: 220 }}
              />
            </div>
          )}
          <div style={{ maxHeight: 460, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
            {filtered.length === 0 && (
              <div style={{ textAlign: 'center', padding: '24px 12px', color: color.text.muted, fontSize: 12 }}>No contacts match.</div>
            )}
            {filtered.map((c) => {
              const noUrl = !c.chatUrl;
              const queuedIn = alreadyQueued.get(c.id);
              return (
                <label
                  key={c.id}
                  title={noUrl
                    ? 'No saved chat URL — open this chat once in Messenger to capture it'
                    : queuedIn ? `Already queued in: ${queuedIn.join(', ')}` : ''}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 9px', borderRadius: 6, background: selected.has(c.id) ? '#e8f5ee' : color.surface.sunken, cursor: noUrl ? 'not-allowed' : 'pointer', opacity: noUrl ? 0.55 : 1 }}
                >
                  <input type="checkbox" disabled={noUrl} checked={selected.has(c.id)} onChange={() => toggle(c.id)} style={{ cursor: noUrl ? 'not-allowed' : 'pointer' }} />
                  <span style={{ flex: 1, fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {c.participantName || 'Unknown'}
                  </span>
                  {noUrl && <span style={{ fontSize: 10, color: color.warning.base }}>no URL</span>}
                  {queuedIn && !noUrl && <span style={{ fontSize: 9, color: color.accent.hover, background: '#eef4ff', padding: '1px 5px', borderRadius: 7, fontWeight: 600 }}>queued</span>}
                  {/* Also a preview, and only two chips fit — so a tag marked
                      "hide in previews" must not be one of them. Filtered
                      before the slice, or it would crowd out a useful tag. */}
                  {previewTags(c.tags, store.tags, store.tagGroups).slice(0, 2).map((tag) => (
                    <span key={tag.id} style={{ background: tag.color, color: color.surface.raised, fontSize: 9, padding: '1px 5px', borderRadius: 7 }}>{tag.name}</span>
                  ))}
                </label>
              );
            })}
          </div>
          </>)}
        </div>
      </div>
    </div>
  );
}

/**
 * The search an audience is worked out from — a saved one, optionally narrowed,
 * or conditions typed here — and who it matches right now, as a preview.
 */
function AudienceRuleEditor({
  store, searchId, custom, narrow, preview, sendingNow, onChange,
}: {
  store: Store;
  /** A saved search's id, CUSTOM_SEARCH, or '' before one is picked. */
  searchId: string;
  custom: QueryGroup;
  narrow?: QueryGroup;
  preview: ReturnType<typeof resolveAudience> | null;
  /** Worked out when Start is pressed rather than at a later start time. */
  sendingNow: boolean;
  onChange: (p: Partial<ComposerDraft>) => void;
}) {
  const names = preview ? preview.recipients.map((r) => r.participantName || 'Unknown') : [];
  const isCustom = searchId === CUSTOM_SEARCH;
  const unfinished = isCustom ? isQueryEmpty(custom) || !filterIsComplete(custom, store) : !!searchId && !filterIsComplete(narrow, store);

  return (
    <div>
      <SavedSearchSelect
        savedSearches={store.savedSearches}
        aria-label="Saved search"
        value={searchId}
        onChange={(e) => onChange({ audienceSearchId: e.target.value || undefined })}
        style={{ width: '100%', padding: '7px 9px', border: `1px solid ${color.border.control}`, borderRadius: 6, fontSize: 13 }}
        before={<option value="">Choose a saved search…</option>}
        after={<option value={CUSTOM_SEARCH}>Custom search…</option>}
      />
      {isCustom && (
        <div role="group" aria-label="Custom search" style={{ marginTop: 10 }}>
          <QueryEditor
            query={custom}
            onChange={(audienceCustom) => onChange({ audienceCustom })}
            tags={store.tags}
            tagGroups={store.tagGroups}
            fieldDefs={store.fieldDefs}
            savedSearches={store.savedSearches}
          />
          <div style={{ marginTop: 6, fontSize: 12, color: color.text.muted, lineHeight: 1.4 }}>
            For this message only. Archived contacts are left out.
          </div>
        </div>
      )}
      {!isCustom && searchId && (
        <div style={{ marginTop: 10 }}>
          <NarrowFilter when={narrow} store={store} onChange={(audienceNarrow) => onChange({ audienceNarrow })} />
        </div>
      )}
      {unfinished && (
        <div role="status" style={{ marginTop: 6, fontSize: 12, color: color.warning.base }}>
          Finish every condition to see who it matches.
        </div>
      )}
      {preview?.blocked && (
        <div role="alert" style={{ marginTop: 10, fontSize: 12, color: color.warning.base, lineHeight: 1.4 }}>
          {preview.blocked}
        </div>
      )}
      <div style={{ marginTop: 12, fontSize: 12, color: color.text.muted, lineHeight: 1.4 }}>
        {sendingNow ? 'Worked out again when you press Start.' : 'Worked out again at the start time, so this list can change before then.'}
      </div>
      {preview && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: color.text.muted, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>
            Matching right now ({preview.recipients.length})
          </div>
          <div style={{ maxHeight: 360, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 3 }}>
            {names.length === 0 && <div style={{ fontSize: 12, color: color.text.muted, padding: '8px 0' }}>Nobody, at the moment.</div>}
            {names.slice(0, 200).map((n, i) => (
              <div key={i} style={{ fontSize: 13, padding: '5px 9px', borderRadius: 6, background: color.surface.sunken }}>{n}</div>
            ))}
            {names.length > 200 && <div style={{ fontSize: 12, color: color.text.muted }}>+{names.length - 200} more</div>}
          </div>
        </div>
      )}
    </div>
  );
}

// Moved to shared.tsx so other dashboard pieces can use them; re-exported
// here for the callers that already import them from Campaigns.
export { parseLocalDateTime, toLocalDateTime };

/**
 * A campaign's stop time: shown, and set / moved / cleared in place. On a
 * campaign the stop time already ended, moving it brings the campaign back as
 * paused (see setCampaignStopAt in background.ts), which the button says.
 */
function StopAtControl({ campaign, onChanged, cut = 0 }: { campaign: Campaign; onChanged: () => void; cut?: number }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ended = campaign.status === 'cancelled' && !!campaign.stoppedAtDeadline;

  const save = async (stopAt: number | null) => {
    setErr(null);
    setBusy(true);
    const res = await sendBg<{ success: boolean; error?: string }>({ type: 'SET_CAMPAIGN_STOP_AT', payload: { campaignId: campaign.id, stopAt } });
    setBusy(false);
    if (res === null) { setErr(NO_BACKGROUND_ERROR); return; }
    if (!res.success) { setErr(res.error || 'Could not change the stop time.'); return; }
    setEditing(false);
    onChanged();
  };
  const open = () => {
    setValue(toLocalDateTime(campaign.stopAt && campaign.stopAt > Date.now() ? campaign.stopAt : Date.now() + 24 * 3600_000));
    setErr(null);
    setEditing(true);
  };
  const link: React.CSSProperties = { background: 'none', border: 'none', color: color.accent.base, fontSize: 12, cursor: 'pointer', textDecoration: 'underline', padding: 0 };

  return (
    <div style={{ marginTop: 6, fontSize: 12, color: color.text.muted }}>
      {!editing && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline' }}>
          {ended ? (
            <span style={{ color: color.warning.base }}>
              ⏹ Stopped at its stop time ({formatDateTime(campaign.stopAt)}) · {notSentCount(campaign)} not sent
            </span>
          ) : campaign.stopAt ? (
            <span style={cut > 0 ? { color: color.warning.base } : undefined}>
              ⏹ Stops at {formatDateTime(campaign.stopAt)}
              {cut > 0 && ` · about ${cut} won't go out by then at this pace`}
            </span>
          ) : null}
          <button style={link} onClick={open}>
            {ended ? 'Move stop time to finish the rest…' : campaign.stopAt ? 'Change' : 'Set a stop time'}
          </button>
          {campaign.stopAt && !ended && <button style={link} disabled={busy} onClick={() => save(null)}>Clear</button>}
        </div>
      )}
      {editing && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span>Stop sending at</span>
          <input
            type="datetime-local"
            value={value}
            min={toLocalDateTime(Date.now())}
            onChange={(e) => setValue(e.target.value)}
            style={{ padding: '4px 6px', border: `1px solid ${color.border.control}`, borderRadius: 6, fontSize: 12 }}
          />
          <Button size="sm" disabled={busy || !parseLocalDateTime(value)} onClick={() => save(parseLocalDateTime(value) ?? null)}>
            {ended ? 'Save (comes back paused)' : 'Save'}
          </Button>
          {ended && <Button size="sm" variant="secondary" disabled={busy} onClick={() => save(null)}>No stop time (comes back paused)</Button>}
          <button style={link} onClick={() => setEditing(false)}>Cancel</button>
        </div>
      )}
      {err && <div style={{ marginTop: 4, color: color.danger.base }}>{err}</div>}
    </div>
  );
}

export function Countdown({ to }: { to?: number }) {
  const [, force] = useState(0);
  useEffect(() => {
    const i = setInterval(() => force((n) => n + 1), 1000);
    return () => clearInterval(i);
  }, []);
  if (!to) return null;
  const ms = to - Date.now();
  if (ms <= 0) return <span>any moment…</span>;
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return <span>{m > 0 ? `${m}m ` : ''}{s}s</span>;
}

/** "3h 10m" / "45m" / "2d 4h" — a coarse length of time, for estimates. */
export function formatSpan(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24 ? ` ${h % 24}h` : ''}`;
}

/** "≈ 4:35 PM (in 3h 10m)", with the weekday/date when it isn't today. */
export function formatEta(at: number, now = Date.now()): string {
  const d = new Date(at);
  const today = new Date(now);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const sameDay = d.toDateString() === today.toDateString();
  const tomorrow = new Date(now + 86_400_000).toDateString() === d.toDateString();
  const day = sameDay ? '' : tomorrow ? 'tomorrow ' : d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) + ' ';
  return `≈ ${day}${time} (in ${formatSpan(at - now)})`;
}

/** One estimate line: wall-clock when sending, a duration when the queue is paused. */
function etaText(at: number | undefined, assumesResume: boolean, now = Date.now()): string | null {
  if (!at) return null;
  return assumesResume ? `≈ ${formatSpan(at - now)} of sending once resumed` : formatEta(at, now);
}

export function OnlineDot({ online }: { online: boolean }) {
  return (
    <span
      title={online ? 'Online' : 'Not running'}
      style={{
        display: 'inline-block', width: 8, height: 8, borderRadius: 4, flexShrink: 0,
        background: online ? color.success.base : '#c4c8cc',
      }}
    />
  );
}

export function machineLabel(d: DeviceInfo, selfId: string): string {
  return d.id === selfId ? `${d.name} (this machine)` : d.name;
}

export function SendingFrom({ machines, onChanged }: { machines: MachineView | null; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // With Drive sync off there is exactly one machine and nothing to coordinate,
  // so the whole concept would be noise. Say nothing.
  if (!machines?.syncEnabled) return null;
  // Likewise before the first heartbeat has landed.
  if (machines.devices.length === 0) return null;

  const sender = machines.devices.find((d) => d.id === machines.senderId) || null;
  const isSelf = !!sender && sender.id === machines.selfId;
  const stalled = !!sender && !machines.senderOnline;
  // This machine holds the queue but can't reach Drive to say so. It keeps
  // sending for a few more minutes and then stands down, so another machine can
  // take over without the two of them overlapping — worth saying out loud,
  // because from here it just looks like sending stopped for no reason.
  const unreachable = isSelf && machines.publishedAgeMs > LEASE_TTL_MS / 2;

  const switchTo = async (deviceId: string) => {
    setBusy(deviceId);
    setError(null);
    const res = await sendBg<{ success: boolean; error?: string }>({ type: 'SET_SENDING_DEVICE', payload: { deviceId } }, 30_000);
    setBusy(null);
    if (!res?.success) { setError(res?.error || 'Could not hand the queue over — check your connection.'); return; }
    setOpen(false);
    onChanged();
  };

  return (
    <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid #eef1f5', fontSize: 12, color: color.text.secondary }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span>Sending from</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, color: color.text.primary }}>
          <OnlineDot online={machines.senderOnline} />
          {sender ? machineLabel(sender, machines.selfId) : 'no machine yet'}
        </span>
        {machines.pinnedDeviceId === machines.senderId && sender && (
          <span title="You chose this machine — it takes the queue back whenever it's running." style={{ fontSize: 11 }}>📌</span>
        )}
        <button
          onClick={() => setOpen((v) => !v)}
          style={{ background: 'none', border: 'none', color: color.accent.base, fontSize: 12, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline', padding: 0 }}
        >
          {open ? 'Close' : 'Switch'}
        </button>
      </div>

      {!isSelf && sender && !stalled && (
        <div style={{ marginTop: 4, fontSize: 11 }}>
          This machine is showing the queue; <strong>{sender.name}</strong> is the one sending.
        </div>
      )}
      {stalled && (
        <div style={{ marginTop: 4, fontSize: 11, color: color.warning.base }}>
          ⚠ {sender?.name} hasn&apos;t checked in since {formatRelativeTime(sender!.lastSeenAt)}. Another running machine
          takes over automatically within a few minutes — or switch now.
        </div>
      )}
      {unreachable && (
        <div style={{ marginTop: 4, fontSize: 11, color: color.warning.base }}>
          ⚠ Can&apos;t reach Google Drive from this machine, so the other machines can&apos;t see that it&apos;s still here.
          Sending continues for a few more minutes, then hands over rather than risk two machines sending at once.
        </div>
      )}
      {machines.senderReason === 'takeover' && machines.previousSenderName && !stalled && (
        <div style={{ marginTop: 4, fontSize: 11 }}>
          Took over automatically because <strong>{machines.previousSenderName}</strong> stopped running.
        </div>
      )}
      {error && <div style={{ marginTop: 4, fontSize: 11, color: color.danger.base }}>{error}</div>}

      {open && (
        <div style={{ marginTop: 8, border: '1px solid #e3e8ef', borderRadius: 8, overflow: 'hidden' }}>
          {machines.devices.map((d) => {
            const online = isDeviceOnline(d);
            const current = d.id === machines.senderId;
            return (
              <div
                key={d.id}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px',
                  borderTop: '1px solid #f0f3f7', background: current ? '#f5f9ff' : color.surface.raised,
                }}
              >
                <OnlineDot online={online} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, color: color.text.primary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {machineLabel(d, machines.selfId)}
                  </div>
                  <div style={{ fontSize: 11 }}>
                    {online ? 'Running now' : `Last seen ${formatRelativeTime(d.lastSeenAt)}`}
                    {d.platform ? ` · ${d.platform}` : ''}
                  </div>
                </div>
                {current
                  ? <span style={{ fontSize: 11, fontWeight: 700, color: color.success.base }}>Sending</span>
                  : (
                    <button
                      disabled={busy === d.id}
                      title={online ? undefined : 'This machine isn’t running — the queue will wait for it, then move on automatically.'}
                      onClick={() => switchTo(d.id)}
                      style={{
                        background: color.surface.raised, color: online ? color.accent.base : color.warning.base,
                        border: '1px solid ' + (online ? color.accent.subtle : color.warning.base),
                        padding: '4px 10px', borderRadius: 6, fontSize: 11, fontWeight: 600,
                        cursor: busy === d.id ? 'default' : 'pointer', opacity: busy === d.id ? 0.6 : 1,
                      }}
                    >
                      {busy === d.id ? 'Switching…' : 'Send from here'}
                    </button>
                  )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * The Active sub-view of Campaigns: the shared queue, and every campaign
 * currently in flight. These used to sit above the composer, which meant the
 * screen you went to in order to *write* a message was mostly taken up by the
 * status of messages already going out.
 */
const ETA_HINT = 'Estimate at your Sending pace in Settings (or a campaign’s own pace, if you changed it when starting that campaign): assumes every send succeeds and uses the middle of each pacing range, in the queue’s current order (Interleave or One at a time). Real sends are randomized, so expect some drift.';

export function ActiveCampaignsView({
  campaigns, queue, machines, onChanged, onViewHistory, onCompose, pace, store, onOpenFailure, onShowSent,
}: {
  campaigns: Campaign[];
  queue: QueueState;
  /** Settings → Sending pace; the finish estimates are worked out at it. */
  pace?: SendingPace;
  /** For a scheduled campaign's "matches N right now". */
  store?: Store;
  machines: MachineView | null;
  onChanged: () => void;
  onViewHistory: () => void;
  onCompose: () => void;
  /** Open Past sends on a failed recipient's line and its send log. */
  onOpenFailure?: (f: { campaignId: string; threadId: string }) => void;
  /** "N sent": open those people in Contacts, all selected. */
  onShowSent?: ShowSent;
}) {
  const active = activeCampaigns(campaigns);
  const nextUp = pickNext(campaigns, queue)?.campaign || null;
  const accentOf = campaignColors(campaigns);
  const paceCfg = pace ? paceToConfig(pace) : undefined;
  const estimate = estimateCompletion(campaigns, queue, Date.now(), { paceFor: (c) => effectivePace(c, paceCfg) });

  if (active.length === 0) {
    return (
      <Card>
        <EmptyState
          title="Nothing in the queue"
          hint="Campaigns you start appear here while they send, with pacing, per-campaign controls and which machine is doing the sending."
          action={<Button variant="primary" onClick={onCompose}>Compose a message</Button>}
        />
      </Card>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: space.md, maxWidth: 720 }}>
      <WaitingOnYouPanel campaigns={campaigns} onChanged={onChanged} />
      <QueueCard campaigns={campaigns} queue={queue} machines={machines} onChanged={onChanged} onViewHistory={onViewHistory} pace={pace} />
      {active.map((c) => (
        <ActiveCampaignCard key={c.id} campaign={c} queue={queue} isNext={nextUp?.id === c.id} onChanged={onChanged} doneAt={estimate.byCampaign[c.id]} assumesResume={estimate.assumesResume} cut={estimate.cutOff[c.id]} openWorkspace={store ? store.workspace || 'personal' : undefined} onOpenFailure={onOpenFailure} onShowSent={onShowSent} accent={accentOf.get(c.id)} />
      ))}
    </div>
  );
}

/**
 * A campaign waiting for its start time. Nobody is in it yet: its audience is
 * resolved by the sending machine when the time comes, so this card can only
 * say who it WOULD go to right now.
 */
export function ScheduledCampaignCard({ campaign, store, machines, onChanged }: {
  campaign: Campaign; store?: Store; machines?: MachineView | null; onChanged: () => void;
}) {
  const support = audienceSupport(campaign.audience, machines);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Only previewed from the campaign's own workspace: another workspace's
  // contacts say nothing about who it will reach (F13).
  const now = sameWorkspace(campaign, store) ? resolveAudienceSafe(campaign, store) : null;
  // A linked template shows as it reads now — likewise only from its own workspace.
  const own = store && sameWorkspace(campaign, store) ? store : undefined;
  const linked = own && campaign.templateId ? readTemplates(own).find((t) => t.id === campaign.templateId) : undefined;
  const message = own ? resolveMessage(own, campaign.templateId, campaign.template) : campaign.template;

  const call = async (msg: { type: string; payload: Record<string, unknown> }, fallback: string) => {
    setErr(null);
    setBusy(true);
    const res = await sendBg<{ success: boolean; error?: string }>(msg);
    setBusy(false);
    if (res === null) { setErr(NO_BACKGROUND_ERROR); return false; }
    if (!res.success) { setErr(res.error || fallback); return false; }
    onChanged();
    return true;
  };
  const reschedule = async (startAt: number | null) => {
    if (await call({ type: 'RESCHEDULE_CAMPAIGN', payload: { campaignId: campaign.id, startAt } }, 'Could not change the start time.')) setEditing(false);
  };
  const cancel = async () => {
    if (!window.confirm(`Cancel “${campaign.name}”? Nothing has been sent; it won't start.`)) return;
    await call({ type: 'CANCEL_CAMPAIGN', payload: { campaignId: campaign.id } }, 'Could not cancel it.');
  };
  const link: React.CSSProperties = { background: 'none', border: 'none', color: color.accent.base, fontSize: 12, cursor: 'pointer', textDecoration: 'underline', padding: 0 };
  const overdue = !!campaign.startAt && campaign.startAt <= Date.now();

  return (
    <Card style={support ? { border: `2px solid ${support.sender ? color.danger.base : color.warning.base}` } : undefined}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{campaign.name}</div>
          <MessagePreview campaign={{ ...campaign, template: message }} />
        </div>
        <StatusBadge status={campaign.status} />
      </div>
      {support && <OutdatedComputers support={support} />}
      {campaign.templateId && (
        <div style={{ marginTop: 6, fontSize: 12, color: color.text.muted }}>
          {linked?.body.trim()
            ? <>Sends the template <strong>{linked.name}</strong> as it reads when it starts.</>
            : own
              ? <span style={{ color: color.warning.base }}>Its template was {linked ? 'emptied' : 'deleted'} — the message saved when you scheduled it will be sent.</span>
              : 'Sends its saved template as it reads when it starts.'}
        </div>
      )}
      <div style={{ marginTop: 8, fontSize: 13, color: color.text.secondary }}>
        {now?.blocked
          ? <span style={{ color: color.warning.base }}>{overdue ? 'Held, not sent.' : 'Won’t start as things are.'} {now.blocked} It starts once that’s fixed, or cancel it.</span>
          : overdue
          ? <>Due to start — waiting for the sending machine{campaign.dryRun ? ' (dry run)' : ''}.</>
          : <>Starts {formatDateTime(campaign.startAt)}{campaign.dryRun ? ' (dry run)' : ''} · in <Countdown to={campaign.startAt} /></>}
      </div>
      <div style={{ marginTop: 4, fontSize: 12, color: color.text.muted }}>
        {campaign.audience && store ? describeAudience(campaign.audience, store) : 'Audience'}
        {now && (
          <>
            {' '}· <strong>{now.recipients.length}</strong> match right now
            {now.noChatUrl > 0 && `, ${now.noChatUrl} more without a chat URL`}
            {now.missing && <span style={{ color: color.warning.base }}> · {now.missing}</span>}
          </>
        )}
        {' '}— worked out again when it starts.
      </div>
      {!editing ? (
        <div style={{ display: 'flex', gap: 12, marginTop: 10, flexWrap: 'wrap', alignItems: 'baseline' }}>
          <Button size="sm" disabled={busy || !!now?.blocked} onClick={() => reschedule(null)}>Start now</Button>
          <button style={link} disabled={busy} onClick={() => { setValue(toLocalDateTime(campaign.startAt && campaign.startAt > Date.now() ? campaign.startAt : Date.now() + 3600_000)); setErr(null); setEditing(true); }}>
            Change start time
          </button>
          <button style={{ ...link, color: color.danger.base }} disabled={busy} onClick={cancel}>Cancel</button>
        </div>
      ) : (
        <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
          <span>Start sending at</span>
          <input
            type="datetime-local"
            value={value}
            min={toLocalDateTime(Date.now())}
            onChange={(e) => setValue(e.target.value)}
            style={{ padding: '4px 6px', border: `1px solid ${color.border.control}`, borderRadius: 6, fontSize: 12 }}
          />
          <Button size="sm" disabled={busy || !parseLocalDateTime(value)} onClick={() => reschedule(parseLocalDateTime(value) ?? null)}>Save</Button>
          <button style={link} onClick={() => setEditing(false)}>Cancel</button>
        </div>
      )}
      {err && <div style={{ marginTop: 6, fontSize: 12, color: color.danger.base }}>{err}</div>}
      <StopAtControl campaign={campaign} onChanged={onChanged} />
    </Card>
  );
}

/** Said on a scheduled campaign that one of the other computers is too old to send. */
function OutdatedComputers({ support }: { support: AudienceSupport }) {
  const { needs, outdated, sender } = support;
  const named = (d: AudienceSupport['outdated'][number]) => `${d.name} (${d.version ? `v${d.version}` : 'unknown version'})`;
  const many = outdated.length > 1;
  return (
    <div
      role="alert"
      style={{
        marginTop: 8, padding: '8px 12px', borderRadius: 6, fontSize: 12, lineHeight: 1.5,
        background: sender ? '#fdecec' : color.warning.subtle, color: sender ? color.danger.base : color.warning.base,
      }}
    >
      {sender ? (
        <>
          <strong>⚠ This won’t send as things are.</strong> {named(sender)} is the sending computer and is too old to
          read this search. Once this is due there, it sends nothing at all, your other campaigns included. Update it
          to v{needs} or later.
        </>
      ) : (
        <>
          <strong>⚠ Update before this is due.</strong> {outdated.map(named).join(', ')} {many ? 'are' : 'is'} too old to
          read this search. If {many ? 'one of them' : 'it'} takes over sending, it sends nothing at all until updated
          to v{needs} or later. A computer you no longer use can be removed under Settings → Machines.
        </>
      )}
    </div>
  );
}

function resolveAudienceSafe(c: Campaign, store?: Store) {
  if (!c.audience || !store) return null;
  try { return resolveAudience(c.audience, store); } catch { return null; }
}

/**
 * Everything in the notifications drawer.
 *
 * The failed-send notice used to be injected into the content flow of every
 * destination, pushing the actual work down the page, and the sync hold was
 * buried inside the queue card where you only saw it if you were already
 * looking at the queue. Both are "something needs your attention" — so both
 * live behind the bell, and the bell carries the count.
 */
export function NotificationsDrawer({
  failures, machines, queue, campaigns, onDismissFailures, onClearFailure, onReview, onOpenFailure, onViewQueue,
}: {
  failures: FailedSend[];
  machines: MachineView | null;
  queue: QueueState;
  campaigns: Campaign[];
  onDismissFailures: () => void;
  onClearFailure: (f: FailedSend) => void;
  onReview: () => void;
  onOpenFailure: (f: FailedSend) => void;
  onViewQueue: () => void;
}) {
  const { pending } = queueDepth(campaigns);
  const held = holdOf(machines);
  const nothing = failures.length === 0 && !held && pending === 0;

  if (nothing) {
    return (
      <EmptyState
        title="Nothing needs your attention"
        hint="Failed sends, a paused queue, and problems reaching Google Drive all show up here."
      />
    );
  }

  return (
    <Stack gap="md">
      {held && <SyncHoldBanner machines={machines} />}

      {failures.length > 0 && (
        <FailedSendsNotice
          failures={failures}
          onDismiss={onDismissFailures}
          onClear={onClearFailure}
          onReview={onReview}
          onOpen={onOpenFailure}
        />
      )}

      {pending > 0 && (
        <Card padding="lg">
          <Stack gap="sm">
            <Text weight="semibold">
              {pending} message{pending !== 1 ? 's' : ''} waiting to send
            </Text>
            <Text size="small" tone="muted" leading="relaxed">
              {queue.paused
                ? 'Sending is paused. Nothing goes out until you resume it.'
                : awaitingSchedule(queue, campaigns)
                  ? 'Not scheduled yet — this should clear on its own shortly.'
                  : 'Going out on the shared pace, one at a time.'}
            </Text>
            <Button size="sm" variant="secondary" onClick={onViewQueue} style={{ alignSelf: 'flex-start' }}>
              View the queue
            </Button>
          </Stack>
        </Card>
      )}
    </Stack>
  );
}

/**
 * There is a message waiting to go out, sending isn't paused (globally or for
 * a batch), nothing is currently in flight — and yet the queue has no
 * `nextSendAt`. That combination should be momentary: the background's own
 * watchdog notices exactly this state and kicks the queue within one pass (see
 * `watchdog()` in background.ts). If it's still true when the dashboard reads
 * it, that's worth saying out loud rather than quietly showing "Idle." next to
 * a pile of messages that clearly are not idle — the silent version of this is
 * what makes a stalled queue look like a slow one.
 *
 * Deliberately blind to WHY: on a synced setup this machine may simply not be
 * the sender, and the real answer lives in `machines` (see SendingFrom) —
 * callers that have that context should read it themselves rather than this
 * function guessing at it.
 */
/** Waiting for the Sending schedule's next window (Settings → Behavior). */
export function outsideHours(queue: QueueState): boolean {
  return !queue.paused && !queue.inFlight && !!queue.scheduleWaitUntil && queue.scheduleWaitUntil > Date.now();
}

/** "Outside sending hours · resumes in 3h 2m" — the wording every status line uses. */
function OutsideHoursText({ queue }: { queue: QueueState }) {
  return <span title="Settings → Behavior → Sending schedule">Outside sending hours · resumes in <Countdown to={queue.scheduleWaitUntil} /></span>;
}

export function awaitingSchedule(queue: QueueState, campaigns: Campaign[]): boolean {
  if (queue.paused) return false;
  if (queue.pausedForBatchUntil && queue.pausedForBatchUntil > Date.now()) return false;
  if (queue.inFlight) return false;
  if (queue.nextSendAt) return false;
  // Outside the Sending schedule: waiting on purpose (sendSchedule.ts).
  if (queue.scheduleWaitUntil) return false;
  // Nothing can send (all paused, or a stage holding for a paused one): idle
  // on purpose, not stalled.
  if (!pickNext(campaigns, queue)) return false;
  return queueDepth(campaigns).pending > 0;
}

/**
 * Whether sending is currently held, or heading that way. Shared by the bell
 * count and the drawer so the badge can never disagree with the contents.
 */
export function holdOf(machines: MachineView | null): boolean {
  if (!machines?.syncEnabled) return false;
  if (machines.sync?.hold) return true;
  const health = machines.sync?.health;
  return !!health && isDisconnected(health);
}

export function SyncHoldBanner({ machines }: { machines: MachineView | null }) {
  // With sync off there is one machine, nothing to lose contact with, and any
  // hold left over from when it was on is meaningless.
  if (!machines?.syncEnabled) return null;

  const hold = machines.sync?.hold;
  const health = machines.sync?.health;
  if (!hold) {
    // Not held yet, but the connection is already gone: say so now rather than
    // waiting for the hold, because at a 2-4 minute gap the hold may be several
    // minutes away and the queue looks fine in the meantime.
    if (!health || !isDisconnected(health)) return null;
    return (
      <div style={{ marginTop: 10, background: color.warning.subtle, border: `1px solid ${color.warning.base}`, borderRadius: 8, padding: '10px 12px', fontSize: 12, color: color.warning.base }}>
        <strong>Google Drive is unreachable.</strong> Sending will pause automatically rather than risk
        messaging anybody twice. Retrying every minute.
      </div>
    );
  }

  const heldMinutes = Math.max(1, Math.round((Date.now() - hold.since) / 60_000));
  const authProblem = health?.kind === 'auth';

  return (
    <div style={{ marginTop: 10, background: color.danger.subtle, border: '1px solid #f2c4c4', borderRadius: 8, padding: '10px 12px', fontSize: 12, color: '#8a2b2b' }}>
      <div style={{ fontWeight: 700 }}>❚❚ {describeHold(hold.reason)}</div>
      <div style={{ marginTop: 4 }}>
        Held for {heldMinutes} min. Nothing is lost — the queue picks up where it left off as soon as
        sync is working, and it re-checks every minute.
      </div>
      {authProblem && (
        <div style={{ marginTop: 6, fontWeight: 600 }}>
          This one needs you: reconnect Google Drive in Settings → Google Drive sync.
        </div>
      )}
      {!!hold.detail && (
        <div style={{ marginTop: 6, color: color.text.secondary, fontFamily: 'monospace', fontSize: 11, wordBreak: 'break-word' }}>
          {hold.detail}
        </div>
      )}
    </div>
  );
}

/**
 * Compact queue status, shown in the rail directly under the Campaigns nav
 * item — see AppShell's `navExtra`. It renders whenever a campaign is running
 * or paused, regardless of which destination is currently open, so a
 * background send stays visible from Contacts or Tags without having to
 * detour through Campaigns to check on it.
 *
 * Deliberately much smaller than QueueCard: this is "is something happening,
 * and should I go look", not the controls themselves. Clicking it is the
 * answer to "go look".
 */
export function QueuePreview({ campaigns, queue, onOpen }: { campaigns: Campaign[]; queue: QueueState; onOpen: () => void }) {
  if (activeCampaigns(campaigns).length === 0) return null;

  const depth = queueDepth(campaigns);
  const pausing = !!(queue.pausedForBatchUntil && queue.pausedForBatchUntil > Date.now());
  const inFlight = queue.inFlight
    ? campaigns.find((c) => c.id === queue.inFlight!.campaignId)
        ?.recipients.find((r) => r.threadId === queue.inFlight!.threadId)
    : undefined;
  const stalled = awaitingSchedule(queue, campaigns);

  const status: React.ReactNode = queue.paused
    ? 'Paused'
    : inFlight
      ? <>→ {inFlight.participantName}</>
      : pausing
        ? <>Resumes in <Countdown to={queue.pausedForBatchUntil} /></>
        : outsideHours(queue)
          ? <>Off hours · <Countdown to={queue.scheduleWaitUntil} /></>
        : queue.nextSendAt
          ? <>Next in <Countdown to={queue.nextSendAt} /></>
          : stalled
            ? 'Not scheduled'
            : 'Idle';

  const warn = queue.paused || stalled;

  return (
    <button
      type="button"
      onClick={onOpen}
      title="Open the send queue"
      style={{
        display: 'block', width: '100%', textAlign: 'left',
        background: color.surface.sunken, border: 'none', borderRadius: radius.sm,
        margin: `1px ${space.xs}px ${space.xxs}px`, padding: `${space.xs}px ${space.sm}px`,
        cursor: 'pointer', font: 'inherit',
      }}
    >
      <div style={{ fontSize: fontSize.micro, fontWeight: fontWeight.bold, color: color.text.secondary }}>
        {depth.pending} waiting
      </div>
      <div
        style={{
          fontSize: fontSize.micro, marginTop: 2, color: warn ? color.warning.base : color.text.muted,
          fontWeight: warn ? fontWeight.bold : fontWeight.regular,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}
      >
        {status}
      </div>
    </button>
  );
}

// The queue header: one processor, one clock, however many campaigns are
// feeding it. This is where the global controls live, because pausing "the
// sending" and pausing "this campaign" are genuinely different actions and
// conflating them is how you accidentally stop the wrong thing.
export function QueueCard({ campaigns, queue, machines, onChanged, onViewHistory, pace }: { campaigns: Campaign[]; queue: QueueState; machines: MachineView | null; onChanged: () => void; onViewHistory: () => void; pace?: SendingPace }) {
  const depth = queueDepth(campaigns);
  const pausing = !!(queue.pausedForBatchUntil && queue.pausedForBatchUntil > Date.now());
  const inFlight = queue.inFlight
    ? campaigns.find((c) => c.id === queue.inFlight!.campaignId)
        ?.recipients.find((r) => r.threadId === queue.inFlight!.threadId)
    : undefined;
  const stalled = awaitingSchedule(queue, campaigns);
  const held = queue.inFlight || queue.nextSendAt ? null : planHold(campaigns, queue);
  const paceCfg = pace ? paceToConfig(pace) : undefined;
  const est = estimateCompletion(campaigns, queue, Date.now(), { paceFor: (c) => effectivePace(c, paceCfg) });
  const queueEta = etaText(est.queueDoneAt, est.assumesResume);

  const control = async (type: string, payload?: unknown) => {
    await sendBg({ type, payload });
    onChanged();
  };

  // The two classic buttons are the mix of the one stage still sending; with
  // several stages each stage has its own (see SendPlanPanel).
  const plan = queuePlan(queue);
  const liveStageIdx = Array.from(new Set(campaigns.filter(isPlanLive).map((c) => slotOf(plan, c.id).stageIndex)));
  const multiStage = liveStageIdx.length > 1;
  const soleStage = plan.stages[liveStageIdx[0] ?? plan.stages.length - 1];
  const currentMode: QueueMode = soleStage?.mix === 'ordered' ? 'sequential' : 'interleave';
  const setMode = async (mode: QueueMode) => {
    if (!queue.plan) return control('SET_QUEUE_MODE', { mode });
    const base = materialize(queue.plan, queue.mode, campaigns.map((c) => ({ id: c.id, startedAt: c.startedAt || c.createdAt, live: isPlanLive(c) })));
    return control('SET_SEND_PLAN', { plan: updateStage(base, soleStage.id, { mix: mode === 'sequential' ? 'ordered' : 'share' }) });
  };
  const modeBtn = (mode: QueueMode, label: string, hint: string): React.ReactElement => (
    <button
      key={mode}
      title={hint}
      onClick={() => setMode(mode)}
      style={{
        padding: '4px 10px', borderRadius: 6, fontSize: 11, fontWeight: 700, cursor: 'pointer',
        border: '1px solid ' + (currentMode === mode ? color.accent.hover : '#dfe3e8'),
        background: currentMode === mode ? color.accent.hover : color.surface.raised,
        color: currentMode === mode ? color.surface.raised : color.text.secondary,
      }}
    >
      {label}
    </button>
  );

  return (
    <div style={{ background: color.surface.raised, borderRadius: 10, padding: 16, boxShadow: '0 1px 3px rgba(0,0,0,0.08)', border: `1px solid ${color.accent.subtle}` }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14 }}>Send queue</div>
          <div style={{ marginTop: 4, fontSize: 12, color: color.text.secondary }}>
            {depth.pending} message{depth.pending !== 1 ? 's' : ''} waiting across {depth.campaigns} campaign{depth.campaigns !== 1 ? 's' : ''}
          </div>
          {queueEta && (
            <div style={{ marginTop: 2, fontSize: 12, color: color.text.muted }} title={ETA_HINT}>
              All done {queueEta}
            </div>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {!multiStage && modeBtn('interleave', 'Interleave', 'Every campaign makes progress, taking turns (in proportion to its share, if you set one).')}
          {!multiStage && modeBtn('sequential', 'One at a time', 'Finish one campaign, then the next — in the order set below.')}
          {queue.paused
            ? <button onClick={() => control('RESUME_QUEUE')} style={{ background: color.success.base, color: color.surface.raised, border: 'none', padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Resume sending</button>
            : <button onClick={() => control('PAUSE_QUEUE')} style={{ background: color.surface.raised, color: color.warning.base, border: `1px solid ${color.warning.base}`, padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Pause all</button>}
        </div>
      </div>

      <SyncHoldBanner machines={machines} />

      <SendPlanPanel campaigns={campaigns} queue={queue} estimate={est} onChanged={onChanged} />

      <div style={{ marginTop: 10, fontSize: 12, color: color.text.secondary, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <span>
          {queue.paused
            ? <span style={{ color: color.warning.base, fontWeight: 600 }}>❚❚ Sending paused — no campaign will send until you resume.</span>
            : inFlight
              ? <>Sending now → <strong>{inFlight.participantName}</strong></>
              : pausing
                ? <>Batch pause · sending resumes in <Countdown to={queue.pausedForBatchUntil} /></>
                : outsideHours(queue)
                  ? <OutsideHoursText queue={queue} />
                : queue.nextSendAt
                  ? <>Next message in <Countdown to={queue.nextSendAt} /></>
                  : stalled
                    ? <span style={{ color: color.warning.base, fontWeight: 600 }}>⚠ Not scheduled yet</span>
                    : held
                      ? <span style={{ color: color.warning.base, fontWeight: 600 }}>❚❚ Waiting — “{campaigns.find((c) => c.id === held.campaignId)?.name}” is paused, and later stages wait for it.</span>
                      : 'Idle.'}
        </span>
        <button onClick={onViewHistory} style={{ marginLeft: 'auto', background: 'none', border: 'none', color: color.accent.base, fontSize: 12, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline', padding: 0 }}>
          History &amp; logs →
        </button>
      </div>

      {/* `stalled` should be momentary — see awaitingSchedule — so this only
          shows up when the background hasn't self-corrected as fast as the
          dashboard's own refresh. Worth a full sentence rather than folding
          into the status line above: it's the one queue state that looks
          exactly like "nothing to do" while actually meaning "something is
          wrong", and the two need different reactions from the user. */}
      {stalled && (
        <div style={{ marginTop: 8, fontSize: 12, padding: '8px 10px', borderRadius: 6, background: color.warning.subtle, color: color.warning.base, lineHeight: 1.5 }}>
          {depth.pending} message{depth.pending !== 1 ? 's' : ''} waiting, but nothing is scheduled to send.
          This usually clears within a minute on its own —
          {machines?.syncEnabled
            ? ' if it doesn’t, check which machine is sending below.'
            : ' if it doesn’t, reload the extension at chrome://extensions.'}
        </div>
      )}

      <SendingFrom machines={machines} onChanged={onChanged} />
    </div>
  );
}

export function ActiveCampaignCard({ campaign, queue, isNext, onChanged, doneAt, assumesResume = false, cut = 0, openWorkspace, onOpenFailure, onShowSent, accent }: { campaign: Campaign; queue: QueueState; isNext: boolean; onChanged: () => void; doneAt?: number; assumesResume?: boolean; cut?: number; openWorkspace?: string; onOpenFailure?: (f: { campaignId: string; threadId: string }) => void; onShowSent?: ShowSent; /** The campaign's colour in the send plan above, so the two read as one. */ accent?: string }) {
  const sum = summarize(campaign);
  const held = heldCount(campaign, Date.now());
  // The send log lives on each recipient line in Past sends. Landing on the
  // first failure opens the campaign's card there with every failed line (and
  // "Copy errors + logs") in reach; without this the only way was to switch
  // tabs and hunt for the campaign by hand.
  const firstFailed = failedRecipients(campaign)[0];
  const pausing = !!(queue.pausedForBatchUntil && queue.pausedForBatchUntil > Date.now());

  const control = async (type: string) => {
    await sendBg({ type, payload: { campaignId: campaign.id } });
    onChanged();
  };
  const [resumeError, setResumeError] = useState<string | null>(null);
  const resume = async () => {
    setResumeError(null);
    const res = await resumeCampaignWithWarning(campaign);
    if (res.error) setResumeError(res.error);
    onChanged();
  };

  // The countdown belongs to the queue, so only the campaign that's actually
  // next says "next send" — the others are waiting their turn behind it.
  const timing = (): React.ReactNode => {
    if (campaign.status !== 'running') return null;
    if (queue.paused) return 'Sending paused';
    if (pausing) return <>Batch pause · resumes in <Countdown to={queue.pausedForBatchUntil} /></>;
    if (queue.inFlight?.campaignId === campaign.id) return 'Sending now…';
    if (outsideHours(queue)) return <OutsideHoursText queue={queue} />;
    // `isNext` is worked out from campaign data alone (see runnableCampaigns) —
    // it doesn't know whether the queue has actually scheduled a time yet. Without
    // this branch, a queue with no `nextSendAt` rendered "Next send in" followed
    // by nothing, which read as broken rather than as the momentary gap it is.
    if (isNext) return queue.nextSendAt
      ? <>Next send in <Countdown to={queue.nextSendAt} /></>
      : <span style={{ color: color.warning.base }}>Not scheduled yet</span>;
    return 'Waiting its turn';
  };

  return (
    <div data-accent={accent} style={{ background: color.surface.raised, borderRadius: 10, padding: 16, boxShadow: '0 1px 3px rgba(0,0,0,0.08)', border: '1px solid #d7eadf', ...(accent ? { borderLeft: `5px solid ${accent}`, paddingLeft: 13 } : {}) }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {accent && <span aria-hidden style={{ flex: 'none', width: 10, height: 10, borderRadius: 3, background: accent }} />}
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{campaign.name}</span>
          </div>
          <MessagePreview campaign={campaign} />
          <div style={{ marginTop: 4, display: 'flex', gap: 6 }}><StatusBadge status={campaign.status} />{campaign.dryRun && <DryRunChip />}{campaign.skipIfUnread && <UnreadGateChip />}<SendAsChip campaign={campaign} /><WorkspaceChip campaign={campaign} openWorkspace={openWorkspace} /></div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          {campaign.status === 'running' && (
            <button onClick={() => control('PAUSE_CAMPAIGN')} style={{ background: color.surface.raised, color: color.warning.base, border: `1px solid ${color.warning.base}`, padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Pause</button>
          )}
          {campaign.status === 'paused' && (
            <button onClick={resume} style={{ background: color.success.base, color: color.surface.raised, border: 'none', padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Resume</button>
          )}
          <button onClick={() => control('CANCEL_CAMPAIGN')} style={{ background: color.danger.subtle, color: color.danger.base, border: `1px solid ${color.danger.base}`, padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Cancel</button>
        </div>
      </div>

      {/* Progress bar */}
      <div style={{ marginTop: 12, height: 8, background: color.border.subtle, borderRadius: 5, overflow: 'hidden', display: 'flex' }}>
        <div style={{ width: `${(sum.sent / sum.total) * 100}%`, background: color.success.base }} />
        <div style={{ width: `${(sum.errors / sum.total) * 100}%`, background: color.danger.base }} />
      </div>
      <div style={{ marginTop: 8, fontSize: 12, color: color.text.secondary, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
        <SentLink ids={sentIds(campaign)} what={`sent by “${campaign.name}”`} onShowSent={onShowSent}>✅ {sum.sent} sent</SentLink>
        {firstFailed && onOpenFailure ? (
          <button
            onClick={() => onOpenFailure({ campaignId: campaign.id, threadId: firstFailed.threadId })}
            title="Open this campaign in Past sends at its first failed send, with the error and full send log"
            style={{ background: 'none', border: 'none', padding: 0, fontSize: 12, color: color.danger.base, textDecoration: 'underline', cursor: 'pointer' }}
          >
            ❌ {sum.errors} error{sum.errors !== 1 ? 's' : ''} — view log →
          </button>
        ) : (
          <span>❌ {sum.errors} errors</span>
        )}
        <span>⏳ {sum.pending} pending</span>
        {held > 0 && <span data-testid="held-count" title="Held by contact protection: waiting on your reply, mid-conversation, or messaged too recently. See Waiting on you.">✋ {held} held</span>}
        <span style={{ marginLeft: 'auto' }}>{timing()}</span>
      </div>
      {sum.pending > 0 && (
        <div style={{ marginTop: 4, fontSize: 12, color: color.text.muted }} title={ETA_HINT}>
          {campaign.status === 'paused'
            ? 'No finish estimate while this campaign is paused.'
            : doneAt
              ? <>{cut > 0 ? 'Last send' : 'Finishes'} {etaText(doneAt, assumesResume)}{queueNote(campaign, queue, isNext)}</>
              : null}
        </div>
      )}
      <RecentSends campaign={campaign} />
      <AutoPausePanel campaign={campaign} onChanged={onChanged} />
      {resumeError && <div style={{ marginTop: 6, fontSize: 12, color: color.danger.base }}>{resumeError}</div>}
      <StopAtControl campaign={campaign} onChanged={onChanged} cut={campaign.status === 'paused' ? 0 : cut} />
    </div>
  );
}

/**
 * The last few sends of a campaign, newest first, each with its outcome and
 * when it happened — a glance at how the campaign is going without opening
 * Past sends and expanding its card. Hidden until something has been sent.
 */
export function RecentSends({ campaign, limit = 5, divider = true }: { campaign: Campaign; limit?: number; /** A rule above it, for when it follows other card content. */ divider?: boolean }) {
  const items = recentSends(campaign, limit);
  if (items.length === 0) return null;
  return (
    <div data-testid="recent-sends" style={divider ? { marginTop: 10, borderTop: `1px solid ${color.border.subtle}`, paddingTop: 8 } : undefined}>
      <div style={{ fontSize: 11, fontWeight: 700, color: color.text.muted, textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 4 }}>Recent sends</div>
      {items.map(({ recipient: r, at }) => (
        <div key={r.threadId} data-testid="recent-send" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '2px 0', minWidth: 0 }}>
          <span style={{ flex: 'none', fontWeight: 600, color: statusColor(r.status), width: 44 }}>{r.status === 'sent' ? 'Sent' : 'Failed'}</span>
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: color.text.primary }} title={r.status === 'error' && r.error ? r.error : undefined}>
            {r.participantName}
            {r.status === 'error' && r.error && <span style={{ color: color.text.muted }}> · {r.error}</span>}
          </span>
          <span style={{ flex: 'none', color: color.text.muted }} title={formatDateTime(at)}>{sendTime(at)} · {formatRelativeTime(at)}</span>
        </div>
      ))}
    </div>
  );
}

/** Clock time for a send today, date and time for an older one. */
function sendTime(at: number, now = Date.now()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString()
    ? time
    : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

/** Where a campaign stands in the send plan, for its finish line. */
function queueNote(campaign: Campaign, queue: QueueState, isNext: boolean): string {
  const plan = queuePlan(queue);
  const slot = slotOf(plan, campaign.id);
  const stage = plan.stages[slot.stageIndex];
  if (!stage) return '';
  const where = plan.stages.length > 1 ? ` · stage “${stage.name}”` : '';
  if (stage.mix === 'ordered') return `${where}${isNext ? '' : ' · after the campaigns ahead of it'}`;
  return `${where} · sharing the queue${slot.share > 1 ? ` (${slot.share}× share)` : ''}`;
}

/**
 * The campaign's message, under a title that ISN'T the message — a name typed
 * in the composer, or an automation's "(automation)" title. Without it those
 * cards said what the send was called but never what it said. Hidden when the
 * title is just the message's first line, which would repeat itself.
 */
function MessagePreview({ campaign }: { campaign: Campaign }) {
  const firstLine = (campaign.template.split('\n')[0] || '').trim();
  const name = campaign.name.replace(/…$/, '');
  if (!campaign.template.trim() || (name && firstLine.startsWith(name))) return null;
  return (
    <div
      title={campaign.template}
      style={{
        marginTop: 3, fontSize: 12, color: color.text.secondary, lineHeight: 1.45,
        display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
        whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
      }}
    >
      {campaign.template}
    </div>
  );
}

// Campaigns per page in history. History is the heaviest screen in the
// dashboard — every card subscribes to the same 3s campaign poll — and ten is
// about a screen's worth, so nothing is rendered that nobody is looking at.
const HISTORY_PAGE_SIZE = 10;

export function HistoryPanel({ campaigns, onChanged, store, onViewProfile, onEditProfileUrl, onCompose, onResendFailed, onShowInContacts, onShowSent, focus }: { campaigns: Campaign[]; onChanged: () => void; store: Store; onViewProfile: (threadId: string) => void; onEditProfileUrl: (threadId: string, raw: string) => Promise<string | null>; onCompose: () => void; /** `only`: a whole campaign's "not reached yet" rather than one run's failures. */ onResendFailed: (c: Campaign, only?: CampaignRecipient[]) => void; onShowInContacts?: ShowInContacts; onShowSent?: ShowSent; focus?: HistoryFocus | null }) {
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [page, setPage] = useState(0);

  // Scheduled campaigns haven't sent anything yet; they wait on the Upcoming tab.
  // Resends made before resendOf existed are linked to their original here,
  // so they group, total and resend the same way newer ones do.
  const campaignsAll = useMemo(() => withInferredResends(campaigns), [campaigns]);
  campaigns = useMemo(() => campaignsAll.filter((c) => c.status !== 'scheduled'), [campaignsAll]);
  const archivedCount = campaigns.filter((c) => c.archived).length;

  const visible = useMemo(() => campaigns
    .filter((c) => (showArchived ? true : !c.archived))
    .filter((c) => campaignMatchesQuery(c, query))
    .sort((a, b) => b.createdAt - a.createdAt),
  [campaigns, showArchived, query]);

  // One entry per campaign of its own, and one per action holding its runs —
  // the same entries the history cap counts (campaigns.trimCampaigns).
  const entries = useMemo(() => historyEntries(visible), [visible]);
  const pageCount = Math.max(1, Math.ceil(entries.length / HISTORY_PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const shown = entries.slice(currentPage * HISTORY_PAGE_SIZE, currentPage * HISTORY_PAGE_SIZE + HISTORY_PAGE_SIZE);

  useEffect(() => { setPage(0); }, [query, showArchived]);

  // Arriving from a failure notification has to land on the campaign it names,
  // which may be on any page — and may be archived, or filtered out by a search
  // left in the box. Clear what's hiding it, then page to it.
  useEffect(() => {
    if (!focus) return;
    const target = campaigns.find((c) => c.id === focus.campaignId);
    if (!target) return;
    if (target.archived && !showArchived) setShowArchived(true);
    const list = historyEntries(campaigns
      .filter((c) => (target.archived ? true : !c.archived))
      .sort((a, b) => b.createdAt - a.createdAt));
    const i = list.findIndex((e) => e.runs.some((c) => c.id === focus.campaignId));
    if (i >= 0) { setQuery(''); setPage(Math.floor(i / HISTORY_PAGE_SIZE)); }
    // Only when the focus itself moves — re-running this on every campaign poll
    // would drag the user back to this page every three seconds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  if (campaigns.length === 0) {
    return (
      <Card>
        <EmptyState
          title="No bulk messages yet"
          hint="Every campaign you send lands here — who received it, who failed, and the message that went out."
          action={<Button variant="primary" onClick={onCompose}>Compose a message</Button>}
        />
      </Card>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ background: color.surface.raised, borderRadius: 10, padding: 12, boxShadow: '0 1px 3px rgba(0,0,0,0.08)', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search past sends — a name, a campaign, or words from the message…"
          style={{ flex: '1 1 260px', minWidth: 200, padding: '9px 12px', border: `1px solid ${color.border.subtle}`, borderRadius: 7, fontSize: 13, boxSizing: 'border-box', outline: 'none' }}
        />
        {archivedCount > 0 && (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: color.text.secondary, cursor: 'pointer', whiteSpace: 'nowrap' }}>
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} style={{ cursor: 'pointer' }} />
            Show archived ({archivedCount})
          </label>
        )}
        <Text size="micro" tone="muted" style={{ whiteSpace: 'nowrap' }}>
          {visible.length === 0
            ? 'no matches'
            : pageCount > 1
              ? `${currentPage * HISTORY_PAGE_SIZE + 1}–${currentPage * HISTORY_PAGE_SIZE + shown.length} of ${entries.length}`
              : `${entries.length} entr${entries.length !== 1 ? 'ies' : 'y'}`}
        </Text>
      </div>

      {visible.length === 0 && (
        <Card>
          <EmptyState
            title="Nothing matches that"
            hint={
              query
                ? `No past send mentions “${query}”. Searches cover the campaign name, the message template, and each recipient's name, message and error.`
                : 'Every campaign here is archived. Tick "Show archived" to see them.'
            }
            action={query ? <Button variant="secondary" onClick={() => setQuery('')}>Clear search</Button> : undefined}
          />
        </Card>
      )}

      {shown.map((entry) => {
        const card = (c: Campaign) => (
          <CampaignHistoryCard
            key={c.id}
            campaign={c}
            onChanged={onChanged}
            store={store}
            onViewProfile={onViewProfile}
            onEditProfileUrl={onEditProfileUrl}
            onResendFailed={() => onResendFailed(c)}
            resendable={resendableFailures(c, campaignsAll).length}
            onShowInContacts={onShowInContacts}
            onShowSent={onShowSent}
            query={query}
            focus={focus?.campaignId === c.id ? focus : null}
          />
        );
        return entry.runs.length === 1
          ? card(entry.runs[0])
          : entry.runs[0].automationId
            ? <ActionRunsCard key={entry.key} runs={entry.runs} store={store} open={!!query || entry.runs.some((c) => c.id === focus?.campaignId)} renderRun={card} />
            : <ResendRunsCard key={entry.key} runs={entry.runs} open={!!query || entry.runs.some((c) => c.id === focus?.campaignId)} renderRun={card} onShowSent={onShowSent} onResendUnreached={(only) => onResendFailed(entry.runs[0], only)} />;
      })}

      {pageCount > 1 && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'center', padding: '4px 0' }}>
          <Button size="sm" variant="secondary" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>← Newer</Button>
          <Text size="micro" tone="muted">Page {currentPage + 1} of {pageCount}</Text>
          <Button size="sm" variant="secondary" disabled={currentPage >= pageCount - 1} onClick={() => setPage(currentPage + 1)}>Older →</Button>
        </div>
      )}
    </div>
  );
}

/** Past sends entries, newest first: an action's runs together, or one campaign. */
export function historyEntries(campaigns: Campaign[]): Array<{ key: string; runs: Campaign[] }> {
  const byKey = new Map<string, Campaign[]>();
  for (const c of campaigns) {
    const key = historyItemKey(c);
    const runs = byKey.get(key);
    if (runs) runs.push(c);
    else byKey.set(key, [c]);
  }
  return [...byKey]
    .map(([key, runs]) => ({ key, runs: runs.sort((a, b) => b.createdAt - a.createdAt) }))
    .sort((a, b) => b.runs[0].createdAt - a.runs[0].createdAt);
}

/** An action's runs as one Past sends entry: totals, then each run on request. */
function ActionRunsCard({ runs, store, open: openFor, renderRun }: { runs: Campaign[]; store: Store; open: boolean; renderRun: (c: Campaign) => React.ReactNode }) {
  const [open, setOpen] = useState(openFor);
  useEffect(() => { if (openFor) setOpen(true); }, [openFor]);
  const latest = runs[0];
  const action = readActions(store).find((a) => a.id === latest.automationId);
  const name = action?.name || latest.name.replace(/ \(automation\)$/, '');
  let sent = 0, errors = 0, pending = 0;
  for (const c of runs) {
    const s = summarize(c);
    sent += s.sent; errors += s.errors; pending += s.pending;
  }
  return (
    <Card>
      <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14 }}>{name}</div>
          <div style={{ marginTop: 4, fontSize: 12, color: color.text.muted }}>
            ↻ Action · {runs.length} run{runs.length !== 1 ? 's' : ''} · last ran {formatDateTime(latest.createdAt)}
          </div>
          <div style={{ marginTop: 4, fontSize: 13, color: color.text.secondary }}>
            {sent} sent{errors > 0 && <span style={{ color: color.danger.base }}> · {errors} failed or skipped</span>}
            {pending > 0 && ` · ${pending} waiting`}
          </div>
        </div>
        <Button size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide runs' : 'Show runs'}
        </Button>
      </div>
      {open && (
        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
          {runs.map(renderRun)}
          <Text size="micro" tone="muted">History keeps an action’s newest {MAX_RUNS_PER_ACTION} finished runs.</Text>
        </div>
      )}
    </Card>
  );
}

/**
 * A campaign and its resends as one Past sends entry. Totals are per contact,
 * by their latest run — someone who failed and was then reached by a resend
 * counts as reached, not as one of each — so a campaign that keeps failing
 * shows how many people it has actually got to.
 */
function ResendRunsCard({ runs, open: openFor, renderRun, onShowSent, onResendUnreached }: { runs: Campaign[]; open: boolean; renderRun: (c: Campaign) => React.ReactNode; onShowSent?: ShowSent; onResendUnreached?: (only: CampaignRecipient[]) => void }) {
  const [open, setOpen] = useState(openFor);
  useEffect(() => { if (openFor) setOpen(true); }, [openFor]);
  const latest = runs[0];
  const root = runs.find((c) => !c.resendOf);
  const name = root?.name || latest.name.replace(/ \(resend\)$/, '');
  const out = familyOutcome(runs);
  const unreached = familyUnreached(runs);
  const attempts = runs.reduce((n, c) => n + c.recipients.length, 0);
  return (
    <Card>
      <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14 }}>{name}</div>
          <div style={{ marginTop: 4, fontSize: 12, color: color.text.muted }}>
            Campaign · {runs.length} run{runs.length !== 1 ? 's' : ''} ({runs.length - (root ? 1 : 0)} resend{runs.length - (root ? 1 : 0) !== 1 ? 's' : ''}) · last ran {formatDateTime(latest.startedAt || latest.createdAt)}
          </div>
          <div style={{ marginTop: 4, fontSize: 13, color: color.text.secondary }}>
            <SentLink ids={familyReached(runs)} what={`reached by “${name}” (all runs)`} onShowSent={onShowSent}>{out.sent} of {out.contacts} reached</SentLink>
            {out.failing > 0 && <span style={{ color: color.danger.base }}> · {out.failing} still failing</span>}
            {out.pending > 0 && ` · ${out.pending} not sent yet`}
            <span style={{ color: color.text.muted }}> · {attempts} attempts in all</span>
          </div>
        </div>
        {unreached.length > 0 && onResendUnreached && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => onResendUnreached(unreached)}
            title="Everyone no run of this campaign has reached, whose latest attempt failed — opened in the composer to check before sending"
          >
            Resend to {unreached.length} not reached →
          </Button>
        )}
        <Button size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide runs' : 'Show runs'}
        </Button>
      </div>
      {open && (
        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
          {runs.map(renderRun)}
        </div>
      )}
    </Card>
  );
}

// Banner for messages that failed while nobody was watching. Blocked/
// unavailable recipients are called out separately: those never succeed on a
// retry, so requeueing them is wasted effort.
export function FailedSendsNotice({ failures, onDismiss, onClear, onReview, onOpen }: { failures: FailedSend[]; onDismiss: () => void; onClear: (f: FailedSend) => void; onReview: () => void; onOpen?: (f: FailedSend) => void }) {
  const [expanded, setExpanded] = useState(false);
  const unavailable = failures.filter((f) => f.errorKind === 'unavailable');
  // Not failures in any real sense — the campaign asked for them to be held
  // back. Counted separately so a run that skipped 30 unread contacts doesn't
  // read as 30 things having gone wrong.
  const unread = failures.filter((f) => f.errorKind === 'unread');
  const shown = expanded ? failures : failures.slice(0, 5);

  return (
    <div style={{ background: '#fff6f6', border: `1px solid ${color.danger.base}`, borderRadius: 10, padding: '14px 18px', marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span style={{ fontSize: 16 }}>⚠️</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, color: color.danger.base }}>
            {failures.length - unread.length > 0 && (
              <>{failures.length - unread.length} message{failures.length - unread.length !== 1 ? 's' : ''} failed to send</>
            )}
            {failures.length - unread.length > 0 && unread.length > 0 && ' · '}
            {unread.length > 0 && <>{unread.length} skipped as unread</>}
          </div>
          {unavailable.length > 0 && (
            <div style={{ fontSize: 12, color: '#8a3a2f', marginTop: 2 }}>
              {unavailable.length} because the recipient isn't available on Messenger (blocked, deactivated, or restricted) — retrying won't help.
            </div>
          )}
          {unread.length > 0 && (
            <div style={{ fontSize: 12, color: '#8a3a2f', marginTop: 2 }}>
              {unread.length} held back because the last message hadn't been read. Requeue them from Past sends once it has.
            </div>
          )}
        </div>
        <Button size="sm" variant="secondary" onClick={onReview}>Review in past sends</Button>
        {/* "Clear all" read as though it deleted the failures. It only stops
            them being reported again — the sends stay in the campaign. */}
        <Button
          size="sm"
          variant="ghost"
          onClick={onDismiss}
          title="Stop reporting these. The failed sends stay on the campaign."
        >
          Dismiss
        </Button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginTop: 10 }}>
        {shown.map((f) => (
          <div key={failureKey(f)} style={{ fontSize: 12, color: '#7a3b33', display: 'flex', gap: 8, alignItems: 'center' }}>
            {/* The name goes straight to that person's line in Past sends.
                Without it the only route is "Review in past sends" and then
                scrolling every campaign looking for the one that failed — which
                is the whole reason this notice existed. */}
            {onOpen ? (
              <button
                onClick={() => onOpen(f)}
                title={`Show this send in ${f.campaignName}`}
                style={{
                  flexShrink: 0, background: 'none', border: 'none', padding: 0,
                  font: 'inherit', fontWeight: 600, color: '#7a3b33',
                  textDecoration: 'underline', cursor: 'pointer',
                }}
              >
                {f.participantName || f.threadId}
              </button>
            ) : (
              <span style={{ fontWeight: 600, flexShrink: 0 }}>{f.participantName || f.threadId}</span>
            )}
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.error || 'Unknown error'}</span>
            <span style={{ color: color.text.secondary, flexShrink: 0 }}>{formatRelativeTime(f.failedAt)}</span>
            <button
              onClick={() => onClear(f)}
              title={`Clear ${f.participantName || 'this failure'} from this notice`}
              style={{ background: 'none', border: 'none', color: color.text.secondary, fontSize: 14, cursor: 'pointer', padding: '0 2px', lineHeight: 1, flexShrink: 0 }}
            >
              ✕
            </button>
          </div>
        ))}
        {failures.length > shown.length && (
          <button
            onClick={() => setExpanded(true)}
            style={{ alignSelf: 'flex-start', background: 'none', border: 'none', color: color.danger.base, fontSize: 12, fontWeight: 600, cursor: 'pointer', padding: '2px 0' }}
          >
            Show {failures.length - shown.length} more
          </button>
        )}
      </div>
    </div>
  );
}

export function CampaignHistoryCard({ campaign, onChanged, store, onViewProfile, onEditProfileUrl, onResendFailed, resendable, onShowInContacts, onShowSent, query = '', focus }: { campaign: Campaign; onChanged: () => void; store: Store; onViewProfile: (threadId: string) => void; onEditProfileUrl: (threadId: string, raw: string) => Promise<string | null>; onResendFailed?: () => void; /** Failed sends not already resent in a later run; defaults to all of them. */ resendable?: number; onShowInContacts?: ShowInContacts; onShowSent?: ShowSent; query?: string; focus?: HistoryFocus | null }) {
  const own = sameWorkspace(campaign, store);
  const [expanded, setExpanded] = useState(false);
  // A card arrived at from a notification opens itself — the recipient rows
  // don't exist until it does, so the row below can't scroll to anything while
  // this is collapsed. Left open afterwards rather than snapping shut, because
  // the point of arriving here is to work on that send.
  useEffect(() => {
    if (focus) setExpanded(true);
  }, [focus]);

  // A search that matched people rather than the campaign itself opens the card
  // on them: the answer to "who did I send this to" is a list of names, and
  // leaving it collapsed would hide the only thing the user asked for.
  const rows = useMemo(() => matchingRecipients(campaign, query), [campaign, query]);
  const narrowed = query.trim().length > 0 && rows.length < campaign.recipients.length;
  useEffect(() => {
    if (narrowed) setExpanded(true);
  }, [narrowed]);
  // A refused queue change is shown on the campaign it belongs to, rather than
  // in a browser alert that gives no clue which card it came from.
  const [actionError, setActionError] = useState<string | null>(null);
  const sum = summarize(campaign);

  const control = async (type: string) => {
    await sendBg({ type, payload: { campaignId: campaign.id } });
    onChanged();
  };

  const removeRecipient = async (threadId: string) => {
    setActionError(null);
    const res = await sendBg<{ success: boolean; error?: string }>({
      type: 'REMOVE_CAMPAIGN_RECIPIENT',
      payload: { campaignId: campaign.id, threadId },
    });
    if (res && !res.success && res.error) setActionError(res.error);
    onChanged();
  };

  const requeueRecipient = async (threadId: string) => {
    setActionError(null);
    const res = await sendBg<{ success: boolean; error?: string }>({
      type: 'REQUEUE_CAMPAIGN_RECIPIENT',
      payload: { campaignId: campaign.id, threadId },
    });
    if (res && !res.success && res.error) setActionError(res.error);
    onChanged();
  };

  const setArchived = async (archived: boolean) => {
    setActionError(null);
    const res = await sendBg<{ success: boolean; error?: string }>({
      type: 'SET_CAMPAIGN_ARCHIVED',
      payload: { campaignId: campaign.id, archived },
    });
    if (res && !res.success && res.error) setActionError(res.error);
    onChanged();
  };

  const canRemove = campaign.status === 'running' || campaign.status === 'paused';
  const isLive = canRemove;
  const failed = failedRecipients(campaign);
  const toResend = resendable ?? failed.length;
  const alreadyResent = failed.length - toResend;

  return (
    <div style={{ background: color.surface.raised, borderRadius: 10, boxShadow: '0 1px 3px rgba(0,0,0,0.08)', overflow: 'hidden' }}>
      <div
        onClick={() => setExpanded(!expanded)}
        style={{ padding: '14px 18px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 12 }}
      >
        <span style={{ color: color.text.muted, fontSize: 13 }}>{expanded ? '▾' : '▸'}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{campaign.name}</div>
          <MessagePreview campaign={campaign} />
          <div style={{ fontSize: 12, color: color.text.muted, marginTop: 2 }}>
            Started {formatDateTime(campaign.startedAt || campaign.createdAt)}
            {campaign.completedAt ? ` · ${campaign.stoppedAtDeadline ? 'stopped' : 'finished'} ${formatDateTime(campaign.completedAt)}` : ''}
            {campaign.stoppedAtDeadline && <span style={{ color: color.warning.base }}> · reached its stop time, {notSentCount(campaign)} not sent</span>}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 12, color: color.text.secondary }}>
          <SentLink ids={sentIds(campaign)} what={`sent by “${campaign.name}”`} onShowSent={onShowSent} style={{ color: color.success.base, fontWeight: 600 }}>{sum.sent}✓</SentLink>
          <span style={{ color: color.danger.base, fontWeight: 600 }}>{sum.errors}✕</span>
          <span style={{ color: color.text.muted }}>{sum.pending}⏳</span>
          <span>/ {sum.total}</span>
          {campaign.dryRun && <DryRunChip />}
          {campaign.skipIfUnread && <UnreadGateChip />}
          <SendAsChip campaign={campaign} />
          <WorkspaceChip campaign={campaign} openWorkspace={store.workspace || 'personal'} />
          {campaign.archived && (
            <span title="Filed away — hidden from Past sends by default, and its failures are no longer reported" style={{ background: color.surface.sunken, color: color.text.muted, padding: '3px 9px', borderRadius: 12, fontSize: 11, fontWeight: 700 }}>
              Archived
            </span>
          )}
          <StatusBadge status={campaign.status} stoppedAtDeadline={!!campaign.stoppedAtDeadline} />
        </div>
      </div>

      {expanded && (
        <div style={{ borderTop: `1px solid ${color.border.subtle}`, padding: '14px 18px' }}>
          {actionError && (
            <div style={{ marginBottom: space.md }}>
              <Banner tone="danger" live>{actionError}</Banner>
            </div>
          )}
          {recentSends(campaign, 1).length > 0 && (
            <div style={{ marginBottom: 14 }}>
              <RecentSends campaign={campaign} divider={false} />
            </div>
          )}
          {/* Controls for an in-flight campaign */}
          {isLive && (
            <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
              {campaign.status === 'running' && <button onClick={() => control('PAUSE_CAMPAIGN')} style={{ background: color.surface.raised, color: color.warning.base, border: `1px solid ${color.warning.base}`, padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Pause</button>}
              {campaign.status === 'paused' && <button onClick={async () => { setActionError(null); const res = await resumeCampaignWithWarning(campaign); if (res.error) setActionError(res.error); onChanged(); }} style={{ background: color.success.base, color: color.surface.raised, border: 'none', padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Resume</button>}
              <button onClick={() => control('CANCEL_CAMPAIGN')} style={{ background: color.danger.subtle, color: color.danger.base, border: `1px solid ${color.danger.base}`, padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Cancel</button>
            </div>
          )}

          {isLive && (
            <div style={{ marginTop: -6, marginBottom: 14 }}>
              <AutoPausePanel campaign={campaign} onChanged={onChanged} />
            </div>
          )}

          {(isLive || campaign.stoppedAtDeadline) && (
            <div style={{ marginTop: -6, marginBottom: 14 }}>
              <StopAtControl campaign={campaign} onChanged={onChanged} />
            </div>
          )}

          {/* Controls for a finished one */}
          <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
            {toResend > 0 && onResendFailed && (
              <Button
                size="sm"
                variant="secondary"
                onClick={onResendFailed}
                title="Open the composer with this message and the people it failed for, so you can check the list before sending again"
              >
                Resend to {toResend} failed →
              </Button>
            )}
            {alreadyResent > 0 && (
              <Text size="micro" tone="muted" style={{ alignSelf: 'center' }}>
                {toResend > 0 ? `${alreadyResent} other failed send${alreadyResent !== 1 ? 's' : ''} already resent` : `All ${alreadyResent} failed send${alreadyResent !== 1 ? 's' : ''} already resent`} — see the later run
              </Text>
            )}
            {failed.length > 0 && (
              <CopyButton
                text={() => failureReport(campaign, (id) => (own ? store.conversations[id]?.profileUrl : undefined))}
                label={`Copy ${failed.length} error${failed.length !== 1 ? 's' : ''} + logs`}
                title="Copy every failed recipient's error and full send log as plain text, for pasting into a bug report"
              />
            )}
            {!isLive && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setArchived(!campaign.archived)}
                title={campaign.archived
                  ? 'Put this back in Past sends'
                  : 'Hide this from Past sends and stop reporting its failures. Nothing is deleted.'}
              >
                {campaign.archived ? 'Unarchive' : 'Archive'}
              </Button>
            )}
          </div>

          <CampaignSourceBlock campaign={campaign} store={own ? store : undefined} onShowInContacts={onShowInContacts} />

          {/* Template */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: color.text.muted, textTransform: 'uppercase', letterSpacing: 0.5 }}>Template</div>
            <CopyButton text={campaign.template} />
          </div>
          <div style={{ background: color.surface.sunken, borderRadius: 8, padding: '10px 14px', fontSize: 13, color: color.text.secondary, whiteSpace: 'pre-wrap', marginBottom: 14, lineHeight: 1.5 }}>{campaign.template}</div>

          {/* Config summary */}
          <div style={{ fontSize: 12, color: color.text.muted, marginBottom: 14 }}>
            {(() => {
              // A live campaign that isn't overridden sends at today's Settings
              // pace, not the one it was created with.
              const live = !campaign.paceOverride && (campaign.status === 'running' || campaign.status === 'paused');
              const p = live ? paceToConfig(readPace(store)) : campaign.config;
              return <>
                Pace: {minutes(p.minDelayMs)}–{minutes(p.maxDelayMs)} between messages · pause ~{p.batchSize} for {minutes(p.pauseMinMs)}–{minutes(p.pauseMaxMs)}
                {campaign.paceOverride ? ' · set for this campaign' : live ? ' · following Settings' : ''}
              </>;
            })()}
          </div>

          {/* Batches */}
          {campaign.batches.length > 0 && (
            <>
              <div style={{ fontSize: 11, fontWeight: 600, color: color.text.muted, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>Batches</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 14 }}>
                {campaign.batches.map((b) => (
                  <div key={b.index} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: color.text.secondary, background: color.surface.sunken, padding: '6px 10px', borderRadius: 6 }}>
                    <span>Batch {b.index + 1} · {b.count} message{b.count !== 1 ? 's' : ''}</span>
                    <span>{formatDateTime(b.startedAt)}{b.endedAt ? ` → ${new Date(b.endedAt).toLocaleTimeString()}` : ' → …'}</span>
                  </div>
                ))}
              </div>
            </>
          )}

          {/* Recipients */}
          <div style={{ fontSize: 11, fontWeight: 600, color: color.text.muted, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>
            Recipients
            {narrowed && (
              <span style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 500 }}>
                {' '}— {rows.length} of {campaign.recipients.length} matching “{query}”
              </span>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {rows.map((r, i) => (
              <RecipientRow
                key={r.threadId + i}
                r={r}
                // Another workspace's copy of this person is not this
                // recipient: shown or edited only from the campaign's own (F13).
                conv={own ? store.conversations[r.threadId] : undefined}
                onViewProfile={() => onViewProfile(r.threadId)}
                onEditProfileUrl={own && store.conversations[r.threadId] ? (raw) => onEditProfileUrl(r.threadId, raw) : undefined}
                onRemove={canRemove && r.status !== 'sending' ? () => removeRecipient(r.threadId) : undefined}
                onRequeue={r.status === 'error' ? () => requeueRecipient(r.threadId) : undefined}
                focus={focus?.threadId === r.threadId ? focus : null}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

type ShowInContacts = (view: CampaignSourceView, campaignName: string) => void;
/** Open exactly these contacts in Contacts, all selected (bulk actions ready). */
export type ShowSent = (ids: string[], what: string) => void;

/** The people a campaign has sent to. */
function sentIds(c: Campaign): string[] {
  return c.recipients.filter((r) => r.status === 'sent').map((r) => r.threadId);
}

/**
 * A sent count that opens those people in Contacts, selected. Plain text when
 * there's nobody to show or no handler.
 */
function SentLink({ ids, what, onShowSent, style, children }: { ids: string[]; what: string; onShowSent?: ShowSent; style?: React.CSSProperties; children: React.ReactNode }) {
  if (!onShowSent || ids.length === 0) return <span style={style}>{children}</span>;
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onShowSent(ids, what); }}
      title={`Open these ${ids.length} in Contacts, all selected — tag, message or move them in one go`}
      style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 2, ...style }}
    >
      {children}
    </button>
  );
}

/**
 * How this campaign's recipients were chosen. The record is words taken at the
 * time; a scheduled campaign without one (older, or never started) still has
 * its rule, shown as it reads now.
 */
function CampaignSourceBlock({ campaign, store, onShowInContacts }: { campaign: Campaign; store?: Store; onShowInContacts?: ShowInContacts }) {
  const recorded = readCampaignSource(campaign.source);
  const rule = !recorded && store && campaign.audience && campaign.audience.kind !== 'contacts' ? campaign.audience : null;
  const source = recorded || (rule && store ? { parts: [audiencePart(rule, store)] } : undefined);
  return (
    <section aria-label="Selection criteria" style={{ marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: color.text.muted, textTransform: 'uppercase', letterSpacing: 0.5 }}>Selection criteria</div>
        {source && <CopyButton text={sourceText(source)} />}
      </div>
      {source ? (
        <div style={{ background: color.surface.sunken, borderRadius: 8, padding: '10px 14px', fontSize: 13, color: color.text.secondary, display: 'flex', flexDirection: 'column', gap: 8, lineHeight: 1.5, overflowWrap: 'anywhere' }}>
          {source.parts.map((p, i) => (
            <div key={i}>
              <span style={{ fontWeight: 600 }}>{p.title}</span>
              {partCounts(p) && <span style={{ color: color.text.muted }}> · {partCounts(p)}</span>}
              {p.criteria.length > 0 && (
                <ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>
                  {p.criteria.map((c, j) => <li key={j}>{c}</li>)}
                </ul>
              )}
              {/* Only in the campaign's own workspace: its filters name that one's tags and fields. */}
              {p.view && store && onShowInContacts && (
                <div style={{ marginTop: 6 }}>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onShowInContacts(p.view!, campaign.name)}
                    title="Open Contacts with these filters applied, to see who matches now"
                  >
                    Show in Contacts →
                  </Button>
                </div>
              )}
            </div>
          ))}
          {rule && <div style={{ fontSize: 12, color: color.text.muted }}>Not recorded when it was sent — this is the rule as it reads now.</div>}
        </div>
      ) : (
        <div style={{ fontSize: 12, color: color.text.muted }}>Not recorded for this campaign.</div>
      )}
    </section>
  );
}

export function RecipientRow({ r, conv, onViewProfile, onEditProfileUrl, onRemove, onRequeue, focus }: { r: CampaignRecipient; conv?: Conversation; onViewProfile: () => void; onEditProfileUrl?: (raw: string) => Promise<string | null>; onRemove?: () => void; onRequeue?: () => void; focus?: HistoryFocus | null }) {
  const [open, setOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // Reveal the profile-URL editor by default for a failed send — a wrong or
  // changed URL is the thing you most often need to fix before requeuing.
  const [editingUrl, setEditingUrl] = useState(r.status === 'error');
  const hasLog = !!(r.log && r.log.length);
  // Prefer the contact's current chat URL; the recipient snapshot can be stale.
  const chatUrl = conv?.chatUrl || r.chatUrl;

  // Arriving from a notification: scroll here and say so. The highlight fades
  // rather than sticking, because after a couple of seconds the row is just a
  // row again and a permanent marker would read as a status.
  const rowRef = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState(false);
  useEffect(() => {
    if (!focus) return;
    // One frame's grace so the parent card's expansion has laid the row out —
    // scrolling to a zero-height element lands in the wrong place.
    const raf = requestAnimationFrame(() => {
      rowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    setHighlight(true);
    const fade = window.setTimeout(() => setHighlight(false), 2500);
    return () => { cancelAnimationFrame(raf); window.clearTimeout(fade); };
  }, [focus]);

  return (
    <div
      ref={rowRef}
      style={{
        background: highlight ? color.warning.subtle : color.surface.sunken,
        borderRadius: 6,
        padding: '8px 10px',
        boxShadow: highlight ? `0 0 0 2px ${color.warning.base}` : 'none',
        transition: 'background 400ms ease, box-shadow 400ms ease',
        scrollMarginTop: 12,
      }}
    >
      <div
        onClick={() => hasLog && setOpen(!open)}
        style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: hasLog ? 'pointer' : 'default' }}
      >
        <span style={{ width: 8, height: 8, borderRadius: '50%', background: statusColor(r.status), flexShrink: 0 }} />
        <span style={{ flex: 1, fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.participantName || r.threadId}</span>
        <span style={{ fontSize: 11, color: statusColor(r.status), fontWeight: 600 }}>{statusLabel(r.status)}</span>
        <HoldNote recipient={r} />
        {r.sentAt && <span style={{ fontSize: 11, color: color.text.muted }}>{new Date(r.sentAt).toLocaleTimeString()}</span>}
        {hasLog && <span style={{ fontSize: 11, color: color.accent.base }}>{open ? 'hide log' : 'log'}</span>}

        <button
          onClick={(e) => { e.stopPropagation(); onViewProfile(); }}
          title="View contact profile"
          style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 13, padding: 2, lineHeight: 1 }}
        >
          👤
        </button>
        {onEditProfileUrl && (
          <button
            onClick={(e) => { e.stopPropagation(); setEditingUrl((v) => !v); }}
            title="Edit profile URL used for sending"
            style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 13, padding: 2, lineHeight: 1, color: editingUrl ? color.accent.base : undefined }}
          >
            🔗
          </button>
        )}
        {chatUrl && (
          <a
            href={safeHref(chatUrl)}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => e.stopPropagation()}
            title="Open Messenger chat"
            style={{ fontSize: 13, textDecoration: 'none', lineHeight: 1 }}
          >
            💬
          </a>
        )}
        {onRequeue && (
          <button
            onClick={(e) => { e.stopPropagation(); onRequeue(); }}
            title="Requeue — try sending this again"
            style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 13, color: color.accent.base, padding: 2, lineHeight: 1 }}
          >
            ↻
          </button>
        )}
        {onRemove && (
          confirmRemove ? (
            <span onClick={(e) => e.stopPropagation()} style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <span style={{ fontSize: 11, color: color.danger.base }}>Remove?</span>
              <button
                onClick={onRemove}
                style={{ background: color.danger.base, color: color.surface.raised, border: 'none', padding: '2px 8px', borderRadius: 4, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}
              >
                Yes
              </button>
              <button
                onClick={() => setConfirmRemove(false)}
                style={{ background: color.surface.sunken, color: color.text.secondary, border: `1px solid ${color.border.subtle}`, padding: '2px 8px', borderRadius: 4, fontSize: 11, cursor: 'pointer' }}
              >
                No
              </button>
            </span>
          ) : (
            <button
              onClick={(e) => { e.stopPropagation(); setConfirmRemove(true); }}
              title="Remove from queue"
              style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 13, color: color.danger.base, padding: 2, lineHeight: 1 }}
            >
              ✕
            </button>
          )
        )}
      </div>
      {r.error && (
        <div style={{ marginTop: 6, marginLeft: 18, fontSize: 12, color: color.danger.base }}>⚠️ {r.error}</div>
      )}
      {onEditProfileUrl && editingUrl && (
        <div style={{ marginTop: 8, marginLeft: 18, display: 'flex', alignItems: 'flex-start', gap: 6 }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: color.text.muted, flexShrink: 0, paddingTop: 5 }}>Profile URL</span>
          <ProfileUrlEditor value={conv?.profileUrl} onSave={onEditProfileUrl} compact />
        </div>
      )}
      {open && hasLog && (
        <pre style={{ marginTop: 8, marginLeft: 18, background: '#1e1e1e', color: color.text.muted, padding: '10px 12px', borderRadius: 6, fontSize: 11, lineHeight: 1.5, overflowX: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {r.log!.join('\n')}
        </pre>
      )}
    </div>
  );
}
