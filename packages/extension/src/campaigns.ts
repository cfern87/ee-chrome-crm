// Bulk-messaging campaigns: types, persistence, and small pure helpers.
//
// A "campaign" is one bulk send: a template message dispatched to a set of
// recipients, throttled with human-like delays. Any number of campaigns can be
// in flight at once — they all feed ONE central send queue (see QueueState
// further down), which owns the pacing and decides whose turn it is.
//
// STORAGE: chrome.storage.local under a single key, which has a much larger
// quota (~5 MB) than chrome.storage.sync and comfortably holds message history
// plus per-recipient error logs.
//
// That local copy is the fast path, not the whole story. When Google Drive sync
// is on, the queue and the history are ALSO mirrored to Drive so they follow the
// user between machines — see queueSync.ts for the mirroring and devices.ts for
// how the machines agree on which one is actually doing the sending. The types
// below carry the timestamps that merge depends on:
//
//   * Campaign.updatedAt          — last change to the campaign's own fields
//   * CampaignRecipient.updatedAt — last change to that one recipient
//   * Campaign.removedRecipients  — tombstones, so a recipient removed on one
//                                   machine doesn't come back from another
//   * QueueState control/pacing stamps — see QueueState
//
// Nothing stamps these by hand: saveCampaigns/saveQueue diff against what is
// already persisted and stamp whatever actually changed (see stampCampaigns).

import { getDeviceId } from './devices';
import { pickVariation } from './variations';
import { choosePlan, effectivePlan, slotOf, sanitizePlan, type PlanEntry, type SendPlan, type PlacementRequest } from './sendPlan';
import type { Store } from './storage';
import { activeHold, type RecipientHold } from './contactPolicy';
import type { ArchiveScope, QueryGroup } from './search';
// Value import into settingsMerge.ts, which imports CLEARED_FAILURES_COLLECTION
// back out of here. Safe for the same reason presets.ts gives: nothing crosses
// at module-evaluation time — this module only calls in from function bodies,
// and that one only reads the collection from inside a function.
import { writeCollection, type SettingsBag, type SettingsCollection } from './settingsMerge';

export const CAMPAIGNS_KEY = 'facebook_crm_campaigns';

// Keep storage bounded: cap retained campaigns and log lines per recipient.
// The line cap has to clear a full failed send PLUS the profile-recovery pass
// that follows it (see background.ts) — trimming to the last few lines would
// leave the outcome without the diagnosis that led to it.
export const MAX_CAMPAIGNS = 50;
export const MAX_LOG_LINES = 100;
const LOG_HEAD_LINES = 35;

// Keep both ends of an over-long log. The tail is the final outcome, but the
// head is the FIRST attempt — the one that explains why recovery ran at all —
// and a plain tail-slice dropped exactly that on long recovery trails.
export function capLog(log: string[]): string[] {
  if (log.length <= MAX_LOG_LINES) return log;
  const tail = MAX_LOG_LINES - LOG_HEAD_LINES - 1;
  return [
    ...log.slice(0, LOG_HEAD_LINES),
    `… ${log.length - LOG_HEAD_LINES - tail} log lines omitted …`,
    ...log.slice(-tail),
  ];
}

// Default human-like pacing. All durations in milliseconds.
export const DEFAULTS = {
  minDelayMs: 2 * 60_000,   // 2 minutes between messages
  maxDelayMs: 4 * 60_000,   // 4 minutes between messages
  batchSize: 20,            // pause after ~this many messages
  batchJitter: 2,           // ± this many messages, so it's not exactly 20
  pauseMinMs: 30 * 60_000,  // 30 minute pause between batches
  pauseMaxMs: 45 * 60_000,  // 45 minute pause between batches
};

export type RecipientStatus = 'pending' | 'sending' | 'sent' | 'error';
// 'scheduled': made with a start time in the future (Campaign.startAt). It has
// no recipients yet — only an `audience` — and sends nothing until the sender
// resolves that audience at the start time and turns it 'running'.
export type CampaignStatus = 'scheduled' | 'running' | 'paused' | 'completed' | 'cancelled';

// Why a send failed, when the content script could actually diagnose it.
// 'unavailable' means Facebook told us the recipient can't be messaged at all
// (they blocked us, deactivated, or restricted who can reach them) — retrying
// is pointless, which is worth saying differently in the UI from a generic
// glitch. 'no-composer' is the undiagnosed case: the thread never rendered a
// composer and we found no explanation on the page.
//
// The last two are about a message that WAS typed and submitted:
// 'not-delivered' means Facebook itself marked the bubble "Couldn't send"
// (a stale/re-keyed conversation link is the usual cause), and 'unconfirmed'
// means it never reported the message as sent either way. Both are only
// recorded after the profile-resolution recovery has been tried and also
// failed — see background.ts.
// 'unread' is the one kind here that is not a failure at all in the ordinary
// sense: the campaign asked to skip anyone who hasn't read the last message
// (see Campaign.skipIfUnread), and this recipient hadn't. Recorded as an error
// so the person is visible and requeueable rather than silently dropped, but
// never retried and never recovered — the profile can't change whether someone
// has read their messages.
//
// 'wrong-sender': "Only send as a Page" is on and the tab wasn't verifiably
// acting as that Page. Nothing was typed. Never recovered (the profile page
// can't change who you are), and the queue pauses, since every later send
// would hit the same wall until the user switches profile.
// 'their-turn': contact protection (contactPolicy.ts) found their message last
// in the open thread, so nothing was typed. Never stored as an outcome — the
// background turns it into a hold on a still-pending recipient.
// 'held': a their-turn hold that never lifted, given up on so the campaign can
// finish. A deliberate skip like 'unread', never a failure of sending.
export type SendFailureKind = 'unavailable' | 'no-composer' | 'not-delivered' | 'unconfirmed' | 'unread' | 'wrong-sender' | 'their-turn' | 'held';

// Which Facebook profile a send went out as (or was refused as). See
// senderIdentity.ts.
export interface SentAs { kind: 'personal' | 'page' | 'unknown'; actorId: string | null; name: string | null }

export interface CampaignRecipient {
  threadId: string;
  participantName: string;
  chatUrl?: string;
  status: RecipientStatus;
  renderedMessage: string;      // template after variable substitution
  attempts: number;
  sentAt?: number;              // when it was confirmed sent
  batchIndex?: number;          // which batch this send belonged to
  error?: string;               // short human-readable failure reason
  errorKind?: SendFailureKind;  // machine-readable classification of `error`
  failedAt?: number;            // when it was marked failed (drives the dashboard notice)
  log?: string[];               // detailed diagnostics (esp. for failures)
  sentAs?: SentAs;              // the profile the last attempt ran as
  // Contact protection (contactPolicy.ts): why this still-pending recipient is
  // waiting. Status stays 'pending' so older builds and every count read it as
  // "not sent yet". Placed and cleared by the background before each pick.
  hold?: RecipientHold;
  // "Send anyway": skip contact protection for this one recipient.
  policyOverride?: boolean;
  // Last change to THIS recipient, for cross-machine merge. Stamped by
  // saveCampaigns, never by hand.
  updatedAt?: number;
}

export interface CampaignBatch {
  index: number;
  startedAt: number;
  endedAt?: number;
  count: number;                // messages sent in this batch
}

export interface CampaignConfig {
  minDelayMs: number;
  maxDelayMs: number;
  batchSize: number;
  batchJitter: number;
  pauseMinMs: number;
  pauseMaxMs: number;
}

export interface Campaign {
  id: string;
  name: string;                 // user-facing label (e.g. first line of template)
  template: string;
  dryRun: boolean;              // type the message but never actually send
  // Don't message anyone whose last message in the thread hasn't been read.
  // Follow-ups are the reason this exists: sending a second nudge to someone
  // who hasn't opened the first one is the fastest way to read as a bot, and
  // Facebook already tells us — once the recipient opens a message, the
  // "Sent"/"Delivered" label under it is replaced by a tiny avatar of them.
  // Off by default; when it's on and no receipt can be found, the send is
  // REFUSED rather than assumed (see readStateOfLastOutgoing in
  // messageStatus.ts for why "can't tell" is not "yes").
  skipIfUnread?: boolean;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  status: CampaignStatus;
  recipients: CampaignRecipient[];
  cursor: number;               // index of the next recipient to process
  config: CampaignConfig;
  // Batch bookkeeping. `batches` is a per-campaign reporting device — "these
  // went out together" — and is still maintained. The two counters below are
  // LEGACY: pacing moved to the shared queue, which is what actually decides
  // when a pause happens. They're kept only so an upgrade mid-campaign can
  // seed the queue from them (see background.ts).
  batches: CampaignBatch[];
  sentSinceBatchPause: number;  // count toward the next pause
  currentBatchTarget: number;   // randomized threshold for the next pause
  // Scheduling visibility for the UI. Pacing is owned by the shared send queue
  // (see QueueState below), so these are MIRRORS of the queue's clock, written
  // onto every running campaign — not per-campaign timers. Several campaigns
  // waiting on the same `nextSendAt` is expected; only one of them is next.
  nextSendAt?: number;          // timestamp the next attempt is scheduled for
  pausedForBatchUntil?: number; // set while in a long inter-batch pause
  // ---- cross-machine sync bookkeeping (see the module header) ----
  // Last change to the campaign's own fields — status, name, template, config,
  // cursor. Recipients carry their own stamps.
  updatedAt?: number;
  // Recipients removed by hand, threadId → when. A union merge can't express a
  // removal, so without this a recipient dropped on the laptop reappears from
  // the desktop's copy on the next sync.
  removedRecipients?: Record<string, number>;
  // Filed away out of Past sends. Not a delete and not a status: a finished
  // campaign is still finished, this only says the user is done looking at it.
  //
  // History is the heaviest screen in the dashboard — every campaign is a card,
  // and the list re-renders on the 3s poll — so the point of archiving is that
  // an archived campaign isn't rendered at all unless asked for. Its failures
  // also stop being reported, which is the other half of "I'm done with this
  // one" (see collectUnseenFailures).
  //
  // Part of campaignScalars, so archiving on one machine archives everywhere.
  archived?: boolean;
  // The automation that queued this campaign (automations.ts), if any. Set at
  // creation and never changed, so it survives any merge as-is. It is how an
  // automation's "message each contact once" knows, on every machine, who it
  // has already messaged.
  automationId?: string;
  // The workspace (team.ts: 'personal' or a team id) that was open when the
  // campaign was started. Campaigns themselves are per person, but the
  // dismissals of their failure alerts live in each workspace's settings, so a
  // workspace only reports failures from its own campaigns. Absent on older
  // campaigns, which count as Personal.
  workspace?: string;
  // The workspace's name when the campaign was made, for labels and notices
  // once the team itself is gone from this computer's list.
  workspaceName?: string;
  // Paused because this person can no longer write to `workspace` (left,
  // removed, team deleted, owner's plan lapsed) — see the queue's pause check.
  // 'failure-streak': paused by itself after FAILURE_STREAK_LIMIT failed sends
  // in a row (failureStreak.ts).
  pausedReason?: 'workspace-lost' | 'failure-streak';
  // When it was last paused for a failure streak. Kept after resuming: turning
  // it back on within 24h of this carries an account-suspension warning.
  autoPausedAt?: number;
  // What the user is told about that pause.
  autoPauseNote?: string;
  // Failures at or before this time don't count toward the streak — set on
  // resume, so the failures that paused it don't pause it again at once.
  failureStreakFrom?: number;
  // A paused campaign turns itself back on at this time. Only ever set by the
  // user, never automatically.
  resumeAt?: number;
  // The user resumed it anyway: the rest send, without saving their history.
  workspaceLossAccepted?: boolean;
  // Which Facebook identity this campaign may send as. Chosen when the
  // campaign is made and never changed. Every send checks it before typing
  // (see senderIdentity.ts); a mismatch pauses all running campaigns. Absent
  // on campaigns made before this existed, which read as 'profile' — the only
  // identity anything was sent as until then.
  sendAs?: SendAsMode;
  // sendAs 'page' only: when set, only this Page (its numeric profile id).
  sendAsPageId?: string;
  // The composer's pace was changed for this campaign alone. Without it the
  // sender follows the LIVE Sending pace from Settings (pace.ts), so a change
  // there reaches campaigns already queued; with it, `config` is kept as-is.
  // Set at creation and never changed.
  paceOverride?: boolean;
  // Hard stop: no send from this campaign STARTS at or after this time, however
  // many are left. For time-bound messages (a holiday greeting, an offer that
  // ends) where a long list at the shared pace would otherwise still be going
  // out days late. When it passes, the campaign is ended (status 'cancelled',
  // stoppedAtDeadline) and whoever was still waiting stays 'pending' — visible
  // as not sent, never messaged. Editable while the campaign is live; part of
  // campaignScalars so a change on one machine reaches the sender.
  stopAt?: number;
  // Set when the campaign was ended by `stopAt` rather than by hand, so History
  // can say why it stopped short.
  stoppedAtDeadline?: boolean;
  // Scheduled start: the campaign is held as 'scheduled' until this time, then
  // `audience` is resolved against the contacts AS THEY ARE THEN and becomes
  // the recipient list. Resolving late (not when it was made) is the point: a
  // contact tagged or untagged in between is in or out accordingly. Kept after
  // it starts, as a record of when it was meant to go.
  startAt?: number;
  // Who a scheduled campaign goes to, worked out at `startAt`. See
  // CampaignAudience. Set at creation and never changed.
  audience?: CampaignAudience;
  // Scheduled campaigns only: a saved message template (templates.ts) whose
  // text AT THE START TIME is what gets sent. Until then `template` holds the
  // copy taken when it was scheduled, which is what goes out if the template
  // has been deleted (or by an older build, which doesn't know this field).
  // On starting, `template` is overwritten with the text actually used.
  templateId?: string;
  // When the audience was resolved, and how many contacts it matched (before
  // dropping those with no chat link). Lets History say "matched 40 at 9:00".
  audienceResolvedAt?: number;
  audienceMatched?: number;
  // How the recipients were chosen, in words, as it was when they were picked
  // (campaignSource.ts) — so a one-off send can be built again. Written when the
  // campaign is made, or for a scheduled tag / saved-search audience when it
  // starts. Absent on campaigns made before this existed.
  source?: CampaignSource;
  // A resend of another campaign's failed sends: the id of the ORIGINAL (the
  // first campaign of the family, never a resend itself). Past sends shows it
  // as another run of that campaign rather than a campaign of its own, and a
  // contact a run has been resent to can't be resent again from that run (see
  // resendableFailures). Set at creation and never changed.
  resendOf?: string;
  // Contact protection doesn't hold this campaign's recipients (a webhook's
  // single deliberate message). Its sends still count as touches for the cap.
  // Set at creation and never changed.
  bypassContactPolicy?: boolean;
}

/** One route recipients were chosen by. */
export interface CampaignSourcePart {
  /** "Selected in Contacts", "Saved search “Warm leads”". */
  title: string;
  /** One line per criterion. */
  criteria: string[];
  /** Recipients that came this way. */
  count?: number;
  /** Contacts that matched the criteria at the time, picked or not. */
  matched?: number;
  /** The same criteria as Contacts filters, for "Show in Contacts". Absent when
   *  they can't be searched for again (people ticked by hand, a trigger). */
  view?: CampaignSourceView;
}

export interface CampaignSourceView {
  /** The Contacts search box. */
  search?: string;
  filterTags?: string[];
  filterTagMode?: 'all' | 'any';
  archiveScope: ArchiveScope;
  dateFilter?: 'today' | 'week' | 'month';
  query?: QueryGroup;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  /** What the tags and query read as when recorded (campaignSource.viewWords).
   *  Reading differently now means something they search on has changed. */
  words: string[];
}

export interface CampaignSource {
  parts: CampaignSourcePart[];
}

/**
 * Who a scheduled campaign is for, as a RULE rather than a list:
 * - 'tags': contacts carrying any (or all) of these tags at the start time;
 * - 'savedSearch': whoever that saved search matches at the start time;
 * - 'filtered': likewise, for a custom or further narrowed search;
 * - 'contacts': the people picked by hand. Their membership can't change, but
 *   they are still re-read then — someone archived or deleted since is dropped,
 *   and names and chat links are the current ones.
 */
export type CampaignAudience =
  | { kind: 'tags'; tagIds: string[]; match: 'any' | 'all' }
  | { kind: 'savedSearch'; savedSearchId: string }
  // Conditions written in the composer: a one-off custom search, or (with
  // savedSearchId) a saved search narrowed further. Its own kind so a build
  // that doesn't know it can't read it as the whole saved search.
  | { kind: 'filtered'; savedSearchId?: string; filter: QueryGroup }
  | { kind: 'contacts'; ids: string[] };

/** A scheduled campaign whose start time has come. */
export function dueToStart(c: Pick<Campaign, 'status' | 'startAt'>, now = Date.now()): boolean {
  return c.status === 'scheduled' && (typeof c.startAt !== 'number' || now >= c.startAt);
}

export function scheduledCampaigns(all: Campaign[]): Campaign[] {
  return all.filter((c) => c.status === 'scheduled').sort((a, b) => (a.startAt || 0) - (b.startAt || 0));
}

function newRecipient(r: { threadId: string; participantName: string; chatUrl?: string }, template: string): CampaignRecipient {
  return {
    threadId: r.threadId,
    participantName: r.participantName,
    chatUrl: r.chatUrl,
    status: 'pending' as RecipientStatus,
    // Rolled per recipient, not once for the campaign: {a|b} exists so that
    // fifty people don't all get the identical message, which only works if
    // the dice are thrown for each of them. The result is FROZEN onto the
    // recipient here — a requeue re-sends the same wording rather than
    // rolling again, so what the history shows is what actually went out.
    renderedMessage: renderTemplate(pickVariation(template), r.participantName),
    attempts: 0,
  };
}

/**
 * Turn a due scheduled campaign into a running one with these recipients (the
 * audience as resolved right now). Pure; returns whether it changed. It joins
 * the queue behind whatever is already in it (startedAt = now). If nobody
 * matched it is finished on the spot, so it lands in History rather than
 * sitting in the queue with nothing to do. `template` replaces the campaign's
 * text first — the linked saved template as it reads now.
 */
export function activateScheduled(
  c: Campaign,
  recipients: Array<{ threadId: string; participantName: string; chatUrl?: string }>,
  matched: number,
  now = Date.now(),
  template?: string,
): boolean {
  if (!dueToStart(c, now)) return false;
  if (template) c.template = template;
  const removed = c.removedRecipients || {};
  const seen = new Set<string>();
  c.recipients = recipients
    .filter((r) => !removed[r.threadId] && !seen.has(r.threadId) && seen.add(r.threadId))
    .map((r) => newRecipient(r, c.template));
  c.cursor = 0;
  c.startedAt = now;
  c.audienceResolvedAt = now;
  c.audienceMatched = matched;
  if (c.recipients.length === 0) {
    c.status = 'completed';
    c.completedAt = now;
  } else {
    c.status = 'running';
  }
  return true;
}

/** Has this campaign's stop time passed? No new send may start once it has. */
export function pastStopAt(c: Pick<Campaign, 'stopAt'>, now = Date.now()): boolean {
  return typeof c.stopAt === 'number' && c.stopAt > 0 && now >= c.stopAt;
}

/**
 * End a live campaign at its stop time. Pure; returns whether it changed.
 *
 * Pending recipients are left pending — not sent, and not a failure. A
 * recipient still marked 'sending' is one whose attempt died mid-send (a live
 * send can't be in progress here: the sender holds `processing` for the whole
 * send, and the sweep only runs outside it). It may have been delivered, so it
 * is parked as unconfirmed, the same verdict processTick gives an interrupted
 * send, rather than silently dropped into "not sent".
 */
export function expireCampaign(c: Campaign, now = Date.now()): boolean {
  if (c.status !== 'running' && c.status !== 'paused') return false;
  if (!pastStopAt(c, now)) return false;
  for (const r of c.recipients) {
    if (r.status !== 'sending') continue;
    r.status = 'error';
    r.errorKind = 'unconfirmed';
    r.error = 'Interrupted mid-send, then the campaign reached its stop time — check the chat before requeueing';
    r.failedAt = now;
  }
  c.status = 'cancelled';
  c.stoppedAtDeadline = true;
  c.completedAt = now;
  c.nextSendAt = undefined;
  c.pausedForBatchUntil = undefined;
  const b = c.batches[c.batches.length - 1];
  if (b && !b.endedAt) b.endedAt = now;
  return true;
}

/** Recipients a deadline-stopped campaign never got to. */
export function notSentCount(c: Campaign): number {
  return c.recipients.filter((r) => r.status === 'pending' || r.status === 'sending').length;
}

export type SendAsMode = 'profile' | 'page';

/** A campaign's sender identity, defaulting older campaigns to the personal profile. */
export function campaignSendAs(c: Pick<Campaign, 'sendAs' | 'sendAsPageId'>): { mode: SendAsMode; pageId?: string } {
  const mode: SendAsMode = c.sendAs === 'page' ? 'page' : 'profile';
  const id = (c.sendAsPageId || '').trim();
  return { mode, pageId: mode === 'page' && /^\d+$/.test(id) ? id : undefined };
}

// ---- Pure helpers ----

export function randInt(min: number, max: number): number {
  return Math.floor(min + Math.random() * (max - min + 1));
}

export function randMs(min: number, max: number): number {
  return Math.floor(min + Math.random() * (max - min));
}

// Render a template for a specific recipient. Supports {{name}} and
// {{firstName}}. Unknown tokens are left intact so mistakes are visible.
export function renderTemplate(template: string, name: string): string {
  const first = (name || '').trim().split(/\s+/)[0] || '';
  return template
    .replace(/\{\{\s*firstName\s*\}\}/gi, first)
    .replace(/\{\{\s*name\s*\}\}/gi, (name || '').trim());
}

export function defaultConfig(overrides?: Partial<CampaignConfig>): CampaignConfig {
  return {
    minDelayMs: DEFAULTS.minDelayMs,
    maxDelayMs: DEFAULTS.maxDelayMs,
    batchSize: DEFAULTS.batchSize,
    batchJitter: DEFAULTS.batchJitter,
    pauseMinMs: DEFAULTS.pauseMinMs,
    pauseMaxMs: DEFAULTS.pauseMaxMs,
    ...(overrides || {}),
  };
}

// Compute a randomized "every N or so" threshold for the next batch pause.
export function nextBatchTarget(cfg: CampaignConfig): number {
  const j = cfg.batchJitter || 0;
  return Math.max(1, cfg.batchSize + randInt(-j, j));
}

function shortName(template: string): string {
  const firstLine = (template || '').split('\n')[0].trim();
  if (!firstLine) return 'Untitled message';
  return firstLine.length > 60 ? firstLine.slice(0, 57) + '…' : firstLine;
}

export interface NewCampaignInput {
  template: string;
  recipients: Array<{ threadId: string; participantName: string; chatUrl?: string }>;
  config?: Partial<CampaignConfig>;
  name?: string;
  dryRun?: boolean;
  skipIfUnread?: boolean;
  automationId?: string;
  /** Workspace open when it was started (Campaign.workspace). */
  workspace?: string;
  /** Its name, for labels (Campaign.workspaceName). */
  workspaceName?: string;
  // Sender identity; omitted means the personal profile. See Campaign.sendAs.
  sendAs?: SendAsMode;
  sendAsPageId?: string;
  /** Keep `config` instead of following the live Settings pace (Campaign.paceOverride). */
  paceOverride?: boolean;
  /** No send starts at or after this time (Campaign.stopAt). */
  stopAt?: number;
  /** Hold until this time, then resolve `audience` (Campaign.startAt). Both or neither. */
  startAt?: number;
  audience?: CampaignAudience;
  /** Scheduled only: read this saved template's text at the start (Campaign.templateId). */
  templateId?: string;
  /** How the recipients were chosen (Campaign.source). */
  source?: CampaignSource;
  /** The original campaign this resends failures of (Campaign.resendOf). */
  resendOf?: string;
  /** Campaign.bypassContactPolicy. */
  bypassContactPolicy?: boolean;
  // Drop anyone already waiting in a live campaign with this SAME template.
  // Not stored on the campaign — it only shapes who is in it. Quick actions set
  // it, so pressing "Add to campaign" twice doesn't message someone twice.
  skipAlreadyQueued?: boolean;
  /** Where in the send plan it goes (sendPlan.ts). Not stored on the campaign. */
  placement?: PlacementRequest;
}

/** The `recipients` not already pending in a live campaign with this exact template. */
export function withoutAlreadyQueued<R extends { threadId: string }>(all: Campaign[], template: string, recipients: R[]): R[] {
  const queued = new Set<string>();
  for (const c of all) {
    if (c.status !== 'running' && c.status !== 'paused') continue;
    if (c.template !== template) continue;
    for (const r of c.recipients) {
      if (r.status === 'pending' || r.status === 'sending') queued.add(r.threadId);
    }
  }
  return recipients.filter((r) => !queued.has(r.threadId));
}

export function createCampaign(input: NewCampaignInput): Campaign {
  const cfg = defaultConfig(input.config);
  const now = Date.now();
  const scheduled = typeof input.startAt === 'number' && input.startAt > now && !!input.audience;
  return {
    id: 'camp_' + now.toString(36) + Math.random().toString(36).slice(2, 7),
    name: (input.name && input.name.trim()) || shortName(input.template),
    template: input.template,
    dryRun: !!input.dryRun,
    skipIfUnread: !!input.skipIfUnread,
    ...(input.automationId ? { automationId: input.automationId } : {}),
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(input.workspaceName ? { workspaceName: input.workspaceName } : {}),
    ...campaignSendAsFields(input),
    ...(input.paceOverride ? { paceOverride: true } : {}),
    ...(typeof input.stopAt === 'number' && input.stopAt > 0 ? { stopAt: input.stopAt } : {}),
    ...(scheduled ? { startAt: input.startAt, audience: input.audience } : {}),
    ...(scheduled && input.templateId ? { templateId: input.templateId } : {}),
    ...(input.source?.parts?.length ? { source: input.source } : {}),
    ...(typeof input.resendOf === 'string' && input.resendOf ? { resendOf: input.resendOf } : {}),
    ...(input.bypassContactPolicy ? { bypassContactPolicy: true } : {}),
    createdAt: now,
    status: scheduled ? 'scheduled' : 'running',
    // Scheduled: nobody yet — the audience is resolved at the start time.
    recipients: scheduled ? [] : input.recipients.map((r) => newRecipient(r, input.template)),
    cursor: 0,
    config: cfg,
    batches: [],
    sentSinceBatchPause: 0,
    currentBatchTarget: nextBatchTarget(cfg),
  };
}

// Roll-up counts for list/summary views.
export function summarize(c: Campaign) {
  let sent = 0, errors = 0, pending = 0;
  for (const r of c.recipients) {
    if (r.status === 'sent') sent++;
    else if (r.status === 'error') errors++;
    else pending++;
  }
  return { total: c.recipients.length, sent, errors, pending };
}

/**
 * The campaign's latest finished sends, newest first: confirmed sends by
 * `sentAt`, failures by `failedAt`. For the "Recent sends" preview on a
 * campaign's card, so the last few outcomes (and when) show without opening
 * Past sends. Recipients still pending — or failed with no timestamp, from
 * before `failedAt` existed — have no time to place them by and are left out.
 */
export function recentSends(c: Campaign, limit = 5): Array<{ recipient: CampaignRecipient; at: number }> {
  const out: Array<{ recipient: CampaignRecipient; at: number }> = [];
  for (const r of c.recipients) {
    const at = r.status === 'sent' ? r.sentAt : r.status === 'error' ? r.failedAt : undefined;
    if (at) out.push({ recipient: r, at });
  }
  out.sort((a, b) => b.at - a.at);
  return out.slice(0, limit);
}

// ---- Persistence (chrome.storage.local) ----

function localGet<T>(key: string): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(key, (res) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve((res?.[key] as T) ?? null);
      });
    } catch {
      resolve(null);
    }
  });
}

function localSet(key: string, value: unknown): Promise<void> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set({ [key]: value }, () => { void chrome.runtime.lastError; resolve(); });
    } catch {
      resolve();
    }
  });
}

function localRemove(key: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.remove(key, () => { void chrome.runtime.lastError; resolve(); });
    } catch {
      resolve();
    }
  });
}

export async function loadCampaigns(): Promise<Campaign[]> {
  const list = await localGet<Campaign[]>(CAMPAIGNS_KEY);
  return Array.isArray(list) ? list : [];
}

/**
 * Set when this machine has queue changes the others haven't seen yet, cleared
 * once they reach Drive (see queueSync.ts). Marked HERE rather than at each call
 * site so no local write can forget to — and deliberately not marked by
 * replaceCampaigns/replaceQueue, which is the sync writing a merged result back
 * and has nothing new to say.
 */
export const QUEUE_DIRTY_KEY = 'crm_queue_dirty';

function markDirty(): Promise<void> {
  return localSet(QUEUE_DIRTY_KEY, true);
}

// ---- change stamping ----
//
// Cross-machine merge needs to know WHEN each campaign and each recipient last
// changed. Asking every mutation site in background.ts to remember to stamp
// would be a standing invitation to forget one — and a missing stamp doesn't
// fail loudly, it silently loses that edit on the next sync.
//
// So the stamps are derived instead: on every save we diff against what is
// already persisted and stamp exactly what moved. The comparison ignores the
// stamps themselves, so re-saving unchanged data doesn't churn them (which
// matters — a bumped stamp is a claim to win a merge).

function withoutStamp<T extends { updatedAt?: number }>(v: T): string {
  const { updatedAt: _ignored, ...rest } = v;
  return JSON.stringify(rest);
}

/** Stamp `next` against the previously persisted `prev`. Pure; returns new objects. */
export function stampCampaigns(prev: Campaign[], next: Campaign[], now = Date.now()): Campaign[] {
  const prevById = new Map(prev.map((c) => [c.id, c]));

  return next.map((c) => {
    const before = prevById.get(c.id);
    const prevRecipients = new Map((before?.recipients || []).map((r) => [r.threadId, r]));

    const recipients = c.recipients.map((r) => {
      const pr = prevRecipients.get(r.threadId);
      if (pr && withoutStamp(pr) === withoutStamp(r)) return { ...r, updatedAt: pr.updatedAt ?? r.updatedAt };
      return { ...r, updatedAt: now };
    });

    // Tombstone anything this write dropped, so the removal survives a merge
    // with a machine that still has it.
    const removedRecipients = { ...(c.removedRecipients || {}) };
    const stillHere = new Set(c.recipients.map((r) => r.threadId));
    for (const threadId of prevRecipients.keys()) {
      if (!stillHere.has(threadId)) removedRecipients[threadId] = now;
    }

    const stamped: Campaign = { ...c, recipients, removedRecipients };
    // Campaign-level fields only: recipients carry their own stamps, and a send
    // outcome shouldn't look like a change to the campaign's settings.
    const scalarsChanged = !before || campaignScalars(before) !== campaignScalars(stamped);
    stamped.updatedAt = scalarsChanged ? now : (before.updatedAt ?? now);
    return stamped;
  });
}

function campaignSendAsFields(input: Pick<NewCampaignInput, 'sendAs' | 'sendAsPageId'>): Pick<Campaign, 'sendAs' | 'sendAsPageId'> {
  const { mode, pageId } = campaignSendAs(input);
  return { sendAs: mode, ...(pageId ? { sendAsPageId: pageId } : {}) };
}

function campaignScalars(c: Campaign): string {
  return JSON.stringify({
    name: c.name, template: c.template, dryRun: c.dryRun, skipIfUnread: !!c.skipIfUnread, status: c.status,
    cursor: c.cursor, config: c.config, startedAt: c.startedAt, completedAt: c.completedAt,
    removedRecipients: c.removedRecipients || {},
    archived: !!c.archived,
    stopAt: c.stopAt ?? null, stoppedAtDeadline: !!c.stoppedAtDeadline,
    startAt: c.startAt ?? null, audienceResolvedAt: c.audienceResolvedAt ?? null, audienceMatched: c.audienceMatched ?? null,
    pausedReason: c.pausedReason ?? null, autoPausedAt: c.autoPausedAt ?? null, autoPauseNote: c.autoPauseNote ?? null,
    failureStreakFrom: c.failureStreakFrom ?? null, resumeAt: c.resumeAt ?? null,
  });
}

// Newest first. The id breaks ties so the order is the same on every machine,
// whatever order the list arrived in.
function newestFirst(a: Campaign, b: Campaign): number {
  return b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Finished runs of one action kept in history; its older runs age out. */
export const MAX_RUNS_PER_ACTION = 10;

/**
 * One entry in Past sends: an action's runs together (by workspace, since a
 * copied workspace keeps the same action ids), or a campaign of its own.
 */
export function historyItemKey(c: Pick<Campaign, 'id' | 'automationId' | 'workspace' | 'resendOf'>): string {
  return c.automationId ? `a:${campaignWorkspace(c)}:${c.automationId}` : `c:${resendRoot(c)}`;
}

/** The campaign a resend belongs to: the original's id, or its own for an original. */
export function resendRoot(c: Pick<Campaign, 'id' | 'resendOf'>): string {
  return c.resendOf || c.id;
}

/**
 * `c`'s failed sends that can still be resent: those not already in a later
 * run of the same campaign (a resend of it, or of one of its resends). Once a
 * contact has been resent to, that resend owns their outcome — resending from
 * the earlier run again would message them twice.
 */
export function resendableFailures(c: Campaign, all: Campaign[]): CampaignRecipient[] {
  if (c.automationId) return failedRecipients(c);
  const root = resendRoot(c);
  const later = new Set<string>();
  for (const o of all) {
    if (o.id === c.id || resendRoot(o) !== root || o.createdAt < c.createdAt) continue;
    if (o.createdAt === c.createdAt && o.id < c.id) continue;
    for (const r of o.recipients) later.add(r.threadId);
  }
  return failedRecipients(c).filter((r) => !later.has(r.threadId));
}

/** The source title resendRoute gave every resend, before resendOf existed. */
const LEGACY_RESEND_TITLE = /^Failed sends from “(.+)”$/;

/**
 * Campaigns with resendOf filled in, in memory, for resends made before
 * v1.4.208 recorded it. Those still carry the words the composer gave them —
 * a source part titled `Failed sends from “<run name>”` — so each is linked to
 * the latest earlier campaign of that name that it shares a failed contact
 * with. Nothing is written back; a campaign that can't be matched is left
 * alone. Returns the same array when nothing needed linking.
 */
export function withInferredResends(all: Campaign[]): Campaign[] {
  const needs = all.some((c) => !c.resendOf && !c.automationId && c.source?.parts?.some((p) => LEGACY_RESEND_TITLE.test(p.title)));
  if (!needs) return all;
  const byTime = [...all].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const linked = new Map<string, Campaign>();
  for (const c of byTime) {
    let out = c;
    const name = !c.resendOf && !c.automationId
      ? c.source?.parts?.map((p) => LEGACY_RESEND_TITLE.exec(p.title)?.[1]).find(Boolean)
      : undefined;
    if (name) {
      const mine = new Set(c.recipients.map((r) => r.threadId));
      let from: Campaign | undefined;
      for (const o of byTime) {
        if (o.createdAt >= c.createdAt) break;
        if (o.id === c.id || o.automationId || o.name !== name) continue;
        if (o.recipients.some((r) => r.status === 'error' && mine.has(r.threadId))) from = linked.get(o.id) || o;
      }
      if (from) out = { ...c, resendOf: resendRoot(from) };
    }
    linked.set(c.id, out);
  }
  return all.map((c) => linked.get(c.id) || c);
}

/**
 * The people a campaign and its resends still haven't reached: no run sent to
 * them, and their LATEST run failed (not still waiting). Each comes with that
 * latest failed record — the error worth reading before trying again.
 */
export function familyUnreached(runs: Campaign[]): CampaignRecipient[] {
  const latest = new Map<string, CampaignRecipient>();
  const reached = new Set<string>();
  const oldestFirst = [...runs].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  for (const c of oldestFirst) {
    for (const r of c.recipients) {
      latest.set(r.threadId, r);
      if (r.status === 'sent') reached.add(r.threadId);
    }
  }
  return [...latest.values()].filter((r) => !reached.has(r.threadId) && r.status === 'error');
}

/** Everyone any run of the family actually sent to. */
export function familyReached(runs: Campaign[]): string[] {
  const out = new Set<string>();
  for (const c of runs) for (const r of c.recipients) if (r.status === 'sent') out.add(r.threadId);
  return [...out];
}

/**
 * A campaign and its resends, judged per contact by their latest run: reached
 * if any run sent to them, still failing if their latest run failed, waiting
 * if it hasn't finished with them. Runs newest first.
 */
export function familyOutcome(runs: Campaign[]): { contacts: number; sent: number; failing: number; pending: number } {
  const latest = new Map<string, RecipientStatus>();
  const reached = new Set<string>();
  const oldestFirst = [...runs].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  for (const c of oldestFirst) {
    for (const r of c.recipients) {
      latest.set(r.threadId, r.status);
      if (r.status === 'sent') reached.add(r.threadId);
    }
  }
  let failing = 0, pending = 0;
  for (const [id, status] of latest) {
    if (reached.has(id)) continue;
    if (status === 'error') failing++;
    else pending++;
  }
  return { contacts: latest.size, sent: reached.size, failing, pending };
}

/**
 * The history cap, counted in Past sends entries: at most MAX_CAMPAIGNS of
 * them, where a campaign of its own is one entry and an action is one entry
 * holding its newest MAX_RUNS_PER_ACTION finished runs. Scheduled, running and
 * paused campaigns are never dropped and don't count — they still have
 * messages to send.
 *
 * Finished campaigns age out by when they finished, not when they were made. One
 * that waited a long time must outlast the save that ends it, or Drive's still
 * live copy would merge it straight back in and it would send. An entry is as
 * recent as its latest finished run.
 *
 * Then a size budget: finished campaigns go, oldest first, until the list fits
 * in `budget` bytes. Chrome gives the extension 10 MB in all, shared with the
 * contacts, and a few large actions' runs can fill it within weeks. Sizes can
 * differ a little between machines (logs), so this part can drop a campaign on
 * one machine first; the synced record of aged-out campaigns then drops it on
 * the others.
 *
 * Otherwise deterministic, so every machine drops the same campaigns and
 * ageing out of history doesn't become a source of cross-machine churn.
 */
function trimCampaigns(campaigns: Campaign[], budget = HISTORY_BYTES_BUDGET): { kept: Campaign[]; aged: TrimmedCampaigns } {
  const latestFirst = (a: Campaign, b: Campaign) => endedAt(b) - endedAt(a) || newestFirst(a, b);
  const items = new Map<string, Campaign[]>();
  for (const c of campaigns) {
    if (c.status !== 'completed' && c.status !== 'cancelled') continue;
    const key = historyItemKey(c);
    const runs = items.get(key);
    if (runs) runs.push(c);
    else items.set(key, [c]);
  }
  const dropped = new Set<Campaign>();
  const heads: Campaign[] = [];
  for (const runs of items.values()) {
    runs.sort(latestFirst);
    for (const old of runs.slice(MAX_RUNS_PER_ACTION)) dropped.add(old);
    heads.push(runs[0]);
  }
  heads.sort(latestFirst);
  for (const head of heads.slice(MAX_CAMPAIGNS)) {
    for (const c of items.get(historyItemKey(head))!) dropped.add(c);
  }
  let bytes = 0;
  for (const c of campaigns) if (!dropped.has(c)) bytes += JSON.stringify(c).length;
  if (bytes > budget) {
    const finished = [...items.values()].flat().filter((c) => !dropped.has(c)).sort(latestFirst);
    while (bytes > budget && finished.length) {
      const oldest = finished.pop()!;
      dropped.add(oldest);
      bytes -= JSON.stringify(oldest).length;
    }
  }
  return {
    kept: campaigns.filter((c) => !dropped.has(c)).sort(newestFirst),
    aged: Object.fromEntries([...dropped].map((c) => [c.id, endedAt(c)])),
  };
}

function endedAt(c: Campaign): number {
  return c.completedAt ?? c.createdAt;
}

/** How much of the extension's storage history may use, in bytes. */
export const HISTORY_BYTES_BUDGET = 3 * 1024 * 1024;
/** What a write that hit the storage limit retries with. */
const EMERGENCY_BYTES_BUDGET = 1024 * 1024;

/** How long a finished campaign keeps the logs of its clean sends, for looking into a send just after. */
export const CLEAN_LOG_KEEP_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * A campaign finished over CLEAN_LOG_KEEP_MS ago, without the diagnostic log
 * of sends that went through cleanly. That log is about three quarters of a
 * sent recipient's size; failures keep theirs. The Drive copy already leaves
 * it out (queueSync.stripForUpload).
 */
export function slimFinished(c: Campaign, now = Date.now()): Campaign {
  if (c.status !== 'completed' && c.status !== 'cancelled') return c;
  if (now - endedAt(c) < CLEAN_LOG_KEEP_MS) return c;
  if (!c.recipients.some((r) => r.status === 'sent' && r.log)) return c;
  return {
    ...c,
    recipients: c.recipients.map((r) => {
      if (r.status !== 'sent' || !r.log) return r;
      const { log: _dropped, ...rest } = r;
      return rest;
    }),
  };
}

/** For the emergency retry: no diagnostic logs on finished campaigns at all. */
function bareFinished(c: Campaign): Campaign {
  if (c.status !== 'completed' && c.status !== 'cancelled') return c;
  return { ...c, recipients: c.recipients.map(({ log: _l, ...r }) => r) };
}

// ---- writes that can fail ----
//
// chrome.storage.local refuses a write past the extension's quota, and the
// list used to be written fire-and-forget. A refused write then lost a
// recipient's 'sending' claim — the send went ahead, its 'sent' was lost too,
// and the next tick messaged them again. The list's writes now fail loudly:
// a refused write is retried once with a much smaller history, and if that is
// refused too it throws, so the sender stops before the next send.

let historyWriteError: string | null = null;

/** Why the last write of the campaign list was refused, or null once one succeeds. */
export function lastHistoryWriteError(): string | null {
  return historyWriteError;
}

function localSetChecked(key: string, value: unknown): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set({ [key]: value }, () => resolve(chrome.runtime.lastError?.message || null));
    } catch (e) {
      resolve(String((e as Error)?.message || e));
    }
  });
}

async function writeList(campaigns: Campaign[], incoming: TrimmedCampaigns = {}): Promise<void> {
  const list = await trimForWrite(campaigns, incoming);
  let error = await localSetChecked(CAMPAIGNS_KEY, list);
  if (error) {
    console.warn('[CRM] campaign list write refused — retrying with less history:', error);
    error = await localSetChecked(CAMPAIGNS_KEY, await trimForWrite(list.map(bareFinished), {}, EMERGENCY_BYTES_BUDGET));
  }
  if (error) {
    historyWriteError = `Chrome refused to save the send queue (${error}). The extension’s storage is probably full. Nothing more is sent until it saves again.`;
    throw new Error(historyWriteError);
  }
  historyWriteError = null;
}

// ---- the record of aged-out campaigns ----
//
// Trimming removes a campaign from the list, and absence says nothing to a
// merge: a machine that was offline still holds its own copy, possibly
// unfinished, and would merge it back in and send it again. So the ids are
// remembered, and synced alongside the list.

/** Campaign id -> when that campaign ended. */
export type TrimmedCampaigns = Record<string, number>;

export const CAMPAIGNS_TRIMMED_KEY = 'facebook_crm_campaigns_trimmed';

/** How many aged-out ids are remembered, most recently ended first. */
export const MAX_TRIMMED = 500;

/** Union of two records, capped. Order-independent, including key order. */
export function mergeTrimmed(a: TrimmedCampaigns, b: TrimmedCampaigns): TrimmedCampaigns {
  const all = new Map(Object.entries(a));
  for (const [id, at] of Object.entries(b)) all.set(id, Math.max(at, all.get(id) ?? at));
  return Object.fromEntries(
    [...all].sort(([ia, ta], [ib, tb]) => tb - ta || (ia < ib ? -1 : ia > ib ? 1 : 0)).slice(0, MAX_TRIMMED),
  );
}

export async function loadTrimmed(): Promise<TrimmedCampaigns> {
  return (await localGet<TrimmedCampaigns>(CAMPAIGNS_TRIMMED_KEY)) || {};
}

// What every local write of the list goes through: refuse campaigns already
// aged out (a caller may be holding a list loaded before a sync dropped them),
// trim, and remember what went. The record is written before the caller writes
// the list, so a worker killed in between can't lose it.
async function trimForWrite(campaigns: Campaign[], incoming: TrimmedCampaigns = {}, budget = HISTORY_BYTES_BUDGET): Promise<Campaign[]> {
  const stored = await loadTrimmed();
  const known = mergeTrimmed(stored, incoming);
  const { kept, aged } = trimCampaigns(campaigns.filter((c) => !(c.id in known)).map((c) => slimFinished(c)), budget);
  const next = mergeTrimmed(known, aged);
  if (JSON.stringify(next) !== JSON.stringify(stored)) await localSet(CAMPAIGNS_TRIMMED_KEY, next);
  return kept;
}

// Persist the full list, trimmed by trimCampaigns. Also bounds each recipient's
// diagnostic log so history can't grow without limit.
export async function saveCampaigns(campaigns: Campaign[]): Promise<void> {
  const previous = await loadCampaigns();
  const capped = stampCampaigns(previous, campaigns).map((c) => ({
    ...c,
    recipients: c.recipients.map((r) =>
      r.log && r.log.length > MAX_LOG_LINES ? { ...r, log: capLog(r.log) } : r
    ),
  }));
  await writeList(capped);
  await markDirty();
}

/**
 * Replace the local campaign list wholesale, WITHOUT re-stamping. Used by the
 * Drive sync when it writes back a merged result: those stamps came from the
 * merge and re-deriving them here would restamp every record that arrived from
 * another machine as if this one had just edited it.
 */
export async function replaceCampaigns(campaigns: Campaign[], trimmed?: TrimmedCampaigns): Promise<void> {
  await writeList(campaigns, trimmed);
}

export async function upsertCampaign(campaign: Campaign): Promise<void> {
  const all = await loadCampaigns();
  const idx = all.findIndex((c) => c.id === campaign.id);
  if (idx >= 0) all[idx] = campaign;
  else all.push(campaign);
  await saveCampaigns(all);
}

export async function getCampaign(id: string): Promise<Campaign | null> {
  const all = await loadCampaigns();
  return all.find((c) => c.id === id) || null;
}

// Campaigns the user still considers live — running or merely paused. Used by
// the UI to decide what to surface as "in flight"; the scheduler below only
// cares about the 'running' subset.
export function activeCampaigns(all: Campaign[]): Campaign[] {
  return all.filter((c) => c.status === 'running' || c.status === 'paused');
}

// ---- Searching history ----
//
// "Who did I send the September offer to?" is the question history exists to
// answer, and scrolling fifty collapsed cards is not an answer. The search runs
// over two different haystacks because a hit means two different things:
//
//   * the CAMPAIGN's own text (its name, its template) — every recipient is a
//     hit, because the whole send matched;
//   * a RECIPIENT's text (their name, the exact message they were sent, the
//     error it failed with) — only those rows are hits, and the card should
//     open on them rather than on 200 unrelated names.
//
// Terms are ANDed and each may land in either haystack, so "dana september"
// finds the September campaign that included Dana.

function terms(query: string): string[] {
  return (query || '').toLowerCase().split(/\s+/).filter(Boolean);
}

function campaignHaystack(c: Campaign): string {
  return `${c.name}\n${c.template}`.toLowerCase();
}

function recipientHaystack(r: CampaignRecipient): string {
  return `${r.participantName}\n${r.renderedMessage}\n${r.error || ''}`.toLowerCase();
}

/** Does this campaign match every term, in its own text or in any recipient's? */
export function campaignMatchesQuery(c: Campaign, query: string): boolean {
  const t = terms(query);
  if (t.length === 0) return true;
  const own = campaignHaystack(c);
  const rest = t.filter((term) => !own.includes(term));
  if (rest.length === 0) return true;
  // Every remaining term has to be satisfied by the SAME recipient — otherwise
  // "dana september" would match a campaign that mentions September and,
  // separately, has a recipient called Dana in a different one.
  return c.recipients.some((r) => {
    const hay = recipientHaystack(r);
    return rest.every((term) => hay.includes(term));
  });
}

/**
 * The recipients worth showing for this query. A campaign matched on its own
 * name or template shows everyone (nothing about the query singles anyone out);
 * otherwise only the rows that matched.
 */
export function matchingRecipients(c: Campaign, query: string): CampaignRecipient[] {
  const t = terms(query);
  if (t.length === 0) return c.recipients;
  const own = campaignHaystack(c);
  const rest = t.filter((term) => !own.includes(term));
  if (rest.length === 0) return c.recipients;
  return c.recipients.filter((r) => {
    const hay = recipientHaystack(r);
    return rest.every((term) => hay.includes(term));
  });
}

/** Everyone in this campaign whose send failed and could be tried again. */
// The bubble appeared but no verdict could be read. That is NOT a failure to
// send: measured live 2026-10-18, these were delivered every time — the status
// just sat further up the DOM than the reader looked. Retrying through another
// route then delivers a second copy (Meghan Richey, Kristin Wood Hasselblad),
// because the drawer's history is still "Loading..." when the duplicate check
// runs. So once a bubble has posted, nothing sends again for this recipient.
// `deliveryStatus` is only ever set after the bubble posted.
export function postedUnconfirmed(a: { ok: boolean; deliveryStatus?: string }): boolean {
  return !a.ok && (a.deliveryStatus === 'unknown' || a.deliveryStatus === 'pending');
}

// What a posted-but-unconfirmed send becomes once the chat has been reloaded
// and read again (nothing retyped). 'sent' is a success. 'failed' is Facebook's
// own "Couldn't send", the same verdict a first attempt can read, so it gets
// the same recovery. 'unknown' leaves the attempt exactly as it was.
export function afterReloadCheck<A extends { ok: boolean; error?: string; failureKind?: SendFailureKind; deliveryStatus?: string }>(
  attempt: A,
  verdict: 'sent' | 'failed' | 'unknown'
): A | { ok: boolean; error?: string; failureKind?: SendFailureKind; deliveryStatus: string } {
  if (verdict === 'sent') return { ok: true, deliveryStatus: 'sent' };
  if (verdict === 'failed') {
    return {
      ok: false,
      error: "Facebook couldn't send the message (seen after reloading the chat)",
      failureKind: 'not-delivered',
      deliveryStatus: 'failed',
    };
  }
  return attempt;
}

export function failedRecipients(c: Campaign): CampaignRecipient[] {
  return c.recipients.filter((r) => r.status === 'error');
}

// The error a recipient row shows is the LAST attempt's — usually the profile
// recovery's. What sent it into recovery in the first place is only recorded
// as a log line, and that is the one that says why the normal send failed.
const FIRST_ATTEMPT_RE = /first attempt did not confirm as sent: (.*)$/;

export function firstAttemptError(r: CampaignRecipient): string | null {
  for (const line of r.log || []) {
    const m = FIRST_ATTEMPT_RE.exec(line);
    if (m) return m[1];
  }
  return null;
}

// Plain-text dump of every failed recipient, full logs included, for pasting
// into a bug report. Tallies go first so the common pattern is visible before
// fifty logs of detail.
export function failureReport(c: Campaign, profileUrlFor: (threadId: string) => string | undefined = () => undefined): string {
  const failed = failedRecipients(c);
  const sum = summarize(c);
  const tally = (keys: string[]) => {
    const m = new Map<string, number>();
    for (const k of keys) m.set(k, (m.get(k) || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `  ${n} × ${k}`);
  };

  const out: string[] = [
    `Campaign: ${c.name} (${c.id})`,
    `Status: ${c.status}${c.dryRun ? ' · DRY RUN' : ''}${c.skipIfUnread ? ' · skip-if-unread' : ''} · send as ${campaignSendAs(c).mode}${c.sendAsPageId ? ` ${c.sendAsPageId}` : ''}`,
    `Started: ${new Date(c.startedAt || c.createdAt).toISOString()}${c.completedAt ? ` · finished ${new Date(c.completedAt).toISOString()}` : ''}`,
    `Totals: ${sum.sent} sent · ${sum.errors} failed · ${sum.pending} pending · ${sum.total} total`,
    `Report copied: ${new Date().toISOString()}`,
    '',
    'Template:',
    c.template,
    '',
    'Final error (what the row shows):',
    ...tally(failed.map((r) => `[${r.errorKind || 'no kind'}] ${r.error || '(no error text)'}`)),
    '',
    'First-attempt error (why it went to recovery):',
    ...tally(failed.map((r) => firstAttemptError(r) || '(no recovery — first attempt was final)')),
    '',
    'Sent:',
    ...c.recipients.filter((r) => r.status === 'sent').map((r) => `  ${r.participantName} (${r.threadId}) ${r.sentAt ? new Date(r.sentAt).toISOString() : ''}`),
  ];

  failed.forEach((r, i) => {
    out.push(
      '',
      `===== ${i + 1}/${failed.length}: ${r.participantName} =====`,
      `threadId: ${r.threadId}`,
      `chatUrl: ${r.chatUrl || '(none)'}`,
      `profileUrl: ${profileUrlFor(r.threadId) || '(none)'}`,
      `errorKind: ${r.errorKind || '(none)'}`,
      `error: ${r.error || '(none)'}`,
      `firstAttemptError: ${firstAttemptError(r) || '(none)'}`,
      `attempts: ${r.attempts}${r.failedAt ? ` · failedAt ${new Date(r.failedAt).toISOString()}` : ''}`,
      `log (${r.log?.length || 0} lines${(r.log?.length || 0) >= MAX_LOG_LINES ? `, capped at ${MAX_LOG_LINES}` : ''}):`,
      ...(r.log || ['(no log)']),
    );
  });
  return out.join('\n');
}

// =====================================================================
//  The central send queue
// =====================================================================
//
// Several campaigns can be 'running' at once, but the actual SENDING is still
// strictly one-at-a-time: there is one sender tab, and — more importantly —
// Facebook rate-limits the account, not the campaign. Running three campaigns
// with their own 2-4 minute timers would triple the real send rate and get the
// account flagged.
//
// So pacing lives HERE, on the queue, not on the individual campaign: one gap
// between sends and one batch counter, shared by everything. A campaign
// contributes its recipients and its config; the queue decides who goes next
// and when. Adding a campaign therefore never speeds the account up, it just
// changes what the next message will be.

export const QUEUE_KEY = 'facebook_crm_send_queue';

// How the queue divides its attention between campaigns.
//   'interleave' — round-robin, one message per campaign per turn. Every group
//                  makes progress from the moment it's queued.
//   'sequential' — oldest campaign first, drain it, then the next one. The
//                  pre-queue behaviour, minus the babysitting.
// Since the send plan (sendPlan.ts) this only describes the queue when no plan
// has been stored, and is kept in step with the plan's first stage so a machine
// on an older build still sends in a sensible order.
export type QueueMode = 'interleave' | 'sequential';

export interface QueueState {
  paused: boolean;              // global stop, independent of campaign status
  mode: QueueMode;
  /** Stages, shares and order (sendPlan.ts). CONTROL. Absent = one stage per `mode`. */
  plan?: SendPlan;
  /** Smooth weighted round-robin state, campaignId → credit. PACING. */
  credits?: Record<string, number>;
  nextSendAt?: number;          // when the next message (any campaign) goes out
  pausedForBatchUntil?: number; // set while in a long inter-batch pause
  /** Outside the Sending schedule (sendSchedule.ts): nothing sends until this. PACING. */
  scheduleWaitUntil?: number;
  sentSinceBatchPause: number;  // global count toward the next pause
  currentBatchTarget: number;   // randomized threshold for the next pause
  lastCampaignId?: string;      // round-robin cursor
  // Set while a send is actually in flight, so a restarted service worker can
  // tell "mid-send" from "stalled" and the UI can name who's being messaged.
  inFlight?: { campaignId: string; threadId: string; startedAt: number };
  updatedAt: number;
  // ---- cross-machine sync bookkeeping ----
  //
  // The queue's fields fall into two groups that must merge by different rules,
  // because they have different authors:
  //
  //   CONTROL (paused, mode) is user intent. Any machine can change it — you
  //   should be able to hit "Pause all" from the laptop while the desktop is the
  //   one sending — so it merges last-write-wins on `controlUpdatedAt`.
  //
  //   PACING (nextSendAt, pausedForBatchUntil, sentSinceBatchPause,
  //   currentBatchTarget, lastCampaignId, inFlight) belongs to whichever machine
  //   holds the sender lease. Only it writes them, and on merge the sending
  //   machine's copy wins outright — a non-sender's stale clock must never be
  //   able to move the next send earlier.
  controlUpdatedAt?: number;
  pacingUpdatedAt?: number;
  /** Device id of the machine that last wrote the pacing fields. */
  ownerDeviceId?: string;
}

// `updatedAt: 0` marks a queue that has never been persisted, which is how the
// upgrade path in background.ts recognizes a first run and seeds pacing from a
// campaign that was already in flight. saveQueue always stamps a real time.
export function defaultQueueState(): QueueState {
  return {
    paused: false,
    mode: 'interleave',
    sentSinceBatchPause: 0,
    currentBatchTarget: nextBatchTarget(defaultConfig()),
    updatedAt: 0,
  };
}

export async function loadQueue(): Promise<QueueState> {
  const q = await localGet<Partial<QueueState>>(QUEUE_KEY);
  // Merge over the defaults so a queue persisted by an older build (or a
  // half-written one) can't leave a required field undefined.
  return { ...defaultQueueState(), ...(q || {}) };
}

function queueControl(q: QueueState): string {
  return JSON.stringify({ paused: q.paused, mode: q.mode, plan: q.plan ?? null });
}

function queuePacing(q: QueueState): string {
  return JSON.stringify({
    nextSendAt: q.nextSendAt, pausedForBatchUntil: q.pausedForBatchUntil, scheduleWaitUntil: q.scheduleWaitUntil,
    sentSinceBatchPause: q.sentSinceBatchPause, currentBatchTarget: q.currentBatchTarget,
    lastCampaignId: q.lastCampaignId, inFlight: q.inFlight, credits: q.credits ?? null,
  });
}

export async function saveQueue(q: QueueState): Promise<void> {
  const now = Date.now();
  const prev = await loadQueue();
  const next: QueueState = { ...q, updatedAt: now };

  if (queueControl(prev) !== queueControl(next)) next.controlUpdatedAt = now;
  else next.controlUpdatedAt = prev.controlUpdatedAt ?? next.controlUpdatedAt;

  if (queuePacing(prev) !== queuePacing(next)) {
    next.pacingUpdatedAt = now;
    // Whoever moved the clock owns it. Recorded so a merge can tell the sending
    // machine's pacing from a bystander's stale copy.
    next.ownerDeviceId = await currentDeviceId();
  }

  await localSet(QUEUE_KEY, next);
  await markDirty();
}

async function currentDeviceId(): Promise<string | undefined> {
  try { return await getDeviceId(); } catch { return undefined; }
}

/**
 * Replace the queue wholesale WITHOUT re-stamping, for the Drive sync writing
 * back a merged result. Same reasoning as replaceCampaigns: the stamps came out
 * of the merge and re-deriving them would make another machine's edit look like
 * one this machine had just made.
 */
export async function replaceQueue(q: QueueState): Promise<void> {
  await localSet(QUEUE_KEY, q);
}

// ---- Selection ----

// Index of the next recipient in this campaign that still needs work, or -1 if
// it's done. 'sending' counts as needing work: it means a previous step died
// mid-send, and the attempt cap in background.ts is what stops it looping.
export function nextRecipientIndex(c: Campaign): number {
  for (let i = Math.max(0, c.cursor); i < c.recipients.length; i++) {
    const st = c.recipients[i].status;
    if (st === 'pending' || st === 'sending') return i;
  }
  return -1;
}

// Campaigns with work left, oldest first. Start order is the tiebreak so the
// round-robin is stable as campaigns come and go. A campaign past its stop
// time is never runnable, even before the sweep in background.ts has ended it
// — this is the guard that actually keeps a late send from starting.
export function runnableCampaigns(all: Campaign[], now = Date.now()): Campaign[] {
  return all
    .filter((c) => c.status === 'running' && !pastStopAt(c, now) && nextRecipientIndex(c) !== -1)
    .sort((a, b) => (a.startedAt || a.createdAt) - (b.startedAt || b.createdAt));
}

// Index of the next recipient that may be messaged NOW: an interrupted
// 'sending' one first (it must be resolved before anything else), else the
// first pending one not held by contact protection (contactPolicy.ts). -1 when
// everyone left is held — the campaign still has work (nextRecipientIndex), it
// just can't do any of it yet.
export function nextSendableIndex(c: Campaign, now = Date.now()): number {
  const from = Math.max(0, c.cursor);
  for (let i = from; i < c.recipients.length; i++) {
    if (c.recipients[i].status === 'sending') return i;
  }
  for (let i = from; i < c.recipients.length; i++) {
    const r = c.recipients[i];
    if (r.status === 'pending' && !activeHold(r, now)) return i;
  }
  return -1;
}

// Where the cursor goes after recipient `idx` is dealt with. It means
// "everything before here is finished", so it can't move past someone still
// waiting — a held recipient earlier in the list would otherwise never be
// reached again. With nobody held this is idx + 1, as it always was.
export function cursorAfter(c: Campaign, idx: number): number {
  for (let i = 0; i <= idx && i < c.recipients.length; i++) {
    const st = c.recipients[i].status;
    if (i !== idx && (st === 'pending' || st === 'sending')) return i;
  }
  return idx + 1;
}

// Running campaigns with someone they could message right now.
export function sendableCampaigns(all: Campaign[], now = Date.now()): Campaign[] {
  return runnableCampaigns(all, now).filter((c) => nextSendableIndex(c, now) !== -1);
}

export interface QueuePick {
  campaign: Campaign;
  index: number;
  /** The round-robin credits to store when this send is claimed. */
  credits: Record<string, number>;
}

// Held recipients (contact protection) are left out: they aren't going out in
// this run of the queue, and counting them would make every estimate late.
function pendingCount(c: Campaign, now = Date.now()): number {
  return c.recipients.slice(Math.max(0, c.cursor)).filter((r) => r.status === 'sending' || (r.status === 'pending' && !activeHold(r, now))).length;
}

/**
 * Campaigns as the plan sees them. A running campaign with work is runnable; a
 * paused one with work can hold later stages. `left` overrides the pending
 * count (the estimate drains its own copy), and `at` is the moment judged for
 * stop times.
 */
export function planEntries(all: Campaign[], plan: SendPlan, at: number, left?: Map<string, number>): PlanEntry[] {
  const out: PlanEntry[] = [];
  for (const c of all) {
    if (c.status !== 'running' && c.status !== 'paused') continue;
    if (pastStopAt(c, at)) continue;
    // A running campaign whose only people left are held (contact protection)
    // has nothing to send now, and mustn't hold later stages while it waits.
    const n = left ? (left.get(c.id) || 0)
      : c.status === 'running' ? (nextSendableIndex(c, at) === -1 ? 0 : 1)
      : (nextRecipientIndex(c) === -1 ? 0 : 1);
    if (n <= 0) continue;
    const slot = slotOf(plan, c.id);
    out.push({
      id: c.id, stageIndex: slot.stageIndex, share: slot.share, rank: slot.rank,
      startedAt: c.startedAt || c.createdAt,
      runnable: c.status === 'running', holds: c.status === 'paused',
    });
  }
  return out;
}

/** The plan this queue is following. */
export function queuePlan(q: QueueState): SendPlan {
  return effectivePlan(q.plan, q.mode);
}

// Who gets the next send. Pure — it reads the queue's plan and cursor and
// returns the pick; the caller writes `lastCampaignId` and `credits` back when
// it claims the send. Null when nothing can send, including when a stage is
// holding later ones for a paused campaign (see planHold).
export function pickNext(all: Campaign[], q: QueueState, now = Date.now()): QueuePick | null {
  const plan = queuePlan(q);
  const choice = choosePlan(plan.stages, planEntries(all, plan, now), q.credits || {}, q.lastCampaignId);
  if (!choice || choice.kind !== 'send') return null;
  const campaign = all.find((c) => c.id === choice.id)!;
  return { campaign, index: nextSendableIndex(campaign, now), credits: choice.credits };
}

/**
 * Still has a place in the plan's running order: scheduled, running or paused
 * with someone left to message. Finished campaigns keep their placement (so a
 * finished stage can say what it sent) but no longer count toward it.
 */
export function isPlanLive(c: Campaign): boolean {
  if (c.status === 'scheduled') return true;
  return (c.status === 'running' || c.status === 'paused') && nextRecipientIndex(c) !== -1;
}

/** Index of the first stage with a live campaign in it (stages.length when none). */
export function firstLiveStageIndex(plan: SendPlan, all: Campaign[]): number {
  let first = plan.stages.length;
  for (const c of all) if (isPlanLive(c)) first = Math.min(first, slotOf(plan, c.id).stageIndex);
  return first;
}

/** When a stage is holding the queue for a paused campaign: which, and where. */
export function planHold(all: Campaign[], q: QueueState, now = Date.now()): { stageId: string; campaignId: string } | null {
  const plan = queuePlan(q);
  const choice = choosePlan(plan.stages, planEntries(all, plan, now), q.credits || {}, q.lastCampaignId);
  return choice && choice.kind === 'wait' ? { stageId: plan.stages[choice.stageIndex].id, campaignId: choice.waitingOn } : null;
}

// How many messages the queue still has to send, across every live campaign.
export function queueDepth(all: Campaign[]): { pending: number; campaigns: number } {
  let pending = 0;
  let campaigns = 0;
  for (const c of all) {
    if (c.status !== 'running' && c.status !== 'paused') continue;
    const n = c.recipients.filter((r) => r.status === 'pending' || r.status === 'sending').length;
    if (n > 0) { pending += n; campaigns++; }
  }
  return { pending, campaigns };
}

// ---- Completion estimate ----
//
// Rough time a send itself takes — opening the thread, typing, confirming —
// before the gap to the next one starts (background.ts schedules the delay
// from when the send FINISHES, not from when it began).
export const EST_SEND_MS = 30_000;

export interface CompletionEstimate {
  /** Per running campaign: when its last pending recipient should go out. */
  byCampaign: Record<string, number>;
  /** When the whole queue should be empty. */
  queueDoneAt?: number;
  /**
   * Per campaign with a stop time: how many of its pending sends would not
   * have started by then, and so will be abandoned. Absent when all make it.
   */
  cutOff: Record<string, number>;
  /**
   * The global queue is paused, so the times above assume sending resumes
   * right now — they are "this long once resumed", not a wall-clock promise.
   */
  assumesResume: boolean;
  /** Per campaign: when its first remaining send should go out. */
  firstAt: Record<string, number>;
  /** The next sends in order (at most UPCOMING_MAX) — the "Next up" strip. */
  upcoming: Array<{ campaignId: string; at: number }>;
  /** The estimate stopped here: a stage is holding for a paused campaign. */
  held?: { stageId: string; campaignId: string };
}

export const UPCOMING_MAX = 30;

export interface EstimateOptions {
  /** A not-yet-created campaign to include (the composer's "if you start this now"). */
  extra?: Campaign;
  /**
   * The pace to assume for a campaign. The dashboard passes the Sending pace
   * from Settings here; without it each campaign's own stored config is used.
   */
  paceFor?: (c: Campaign) => CampaignConfig;
}

/**
 * When each running campaign should finish, given the queue's mode.
 *
 * Replays the real scheduler: the same pick order as pickNext (round-robin in
 * 'interleave', oldest-first in 'sequential'), the gap of the campaign that
 * just sent (its pace — see EstimateOptions.paceFor), and the shared batch counter — at the AVERAGE of every random
 * range, so it is an estimate, not a schedule. Every pending send is assumed
 * to succeed (errors don't count toward pacing, so failures only make the real
 * thing faster). Paused campaigns don't send and get no estimate; a campaign
 * that resumes later changes everyone's.
 */
export function estimateCompletion(all: Campaign[], q: QueueState, now = Date.now(), opts: EstimateOptions = {}): CompletionEstimate {
  const { extra, paceFor = (c: Campaign) => c.config } = opts;
  const list = extra ? [...all, extra] : all;
  const out: CompletionEstimate = { byCampaign: {}, assumesResume: q.paused, cutOff: {}, firstAt: {}, upcoming: [] };
  const pendingIn = (c: Campaign) => pendingCount(c, now);
  const plan = queuePlan(q);
  // Already past its stop time (the sweep just hasn't ended it yet): nothing
  // more of it goes out.
  for (const c of list) {
    if (c.status === 'running' && pastStopAt(c, now)) {
      const n = pendingIn(c);
      if (n > 0) out.cutOff[c.id] = n;
    }
  }
  const queue = runnableCampaigns(list, now);
  if (queue.length === 0) return out;

  const remaining = new Map<string, number>();
  for (const c of queue) remaining.set(c.id, pendingIn(c));
  // Paused campaigns never send here, but they can hold later stages.
  const counts = new Map(remaining);
  for (const c of list) if (c.status === 'paused') counts.set(c.id, pendingIn(c));
  let credits = { ...(q.credits || {}) };

  const mean = (a: number, b: number) => (a + b) / 2;
  let t = now;
  if (!q.paused && !q.inFlight) t = Math.max(t, q.pausedForBatchUntil || 0, q.nextSendAt || 0, q.scheduleWaitUntil || 0);
  let sent = q.sentSinceBatchPause || 0;
  let target = q.currentBatchTarget || paceFor(queue[0]).batchSize || DEFAULTS.batchSize;
  let last = q.lastCampaignId;
  // (The in-flight send's turn, and its credits, were claimed before it began.)
  // A send already in flight is the next one out, whatever the cursor says.
  let forced = !q.paused && q.inFlight && remaining.has(q.inFlight.campaignId) ? q.inFlight.campaignId : undefined;
  if (forced && q.inFlight) t = Math.max(now, q.inFlight.startedAt + EST_SEND_MS) - EST_SEND_MS;

  let left = [...remaining.values()].reduce((a, b) => a + b, 0);
  let lastDone: number | undefined;
  while (left > 0) {
    // A campaign whose stop time has come by the moment this send would start
    // gets nothing more: the sender won't start a send for it (see
    // runnableCampaigns), and the queue moves on to the others.
    for (const c of queue) {
      const n = remaining.get(c.id) || 0;
      if (n > 0 && pastStopAt(c, t)) {
        out.cutOff[c.id] = n;
        remaining.set(c.id, 0);
        left -= n;
      }
    }
    if (left <= 0) break;
    let pick: Campaign;
    if (forced && (remaining.get(forced) || 0) > 0) {
      pick = queue.find((c) => c.id === forced)!;
      forced = undefined;
    } else {
      forced = undefined;
      for (const [id, n] of remaining) counts.set(id, n);
      const choice = choosePlan(plan.stages, planEntries(list, plan, t, counts), credits, last);
      if (!choice) break;
      if (choice.kind === 'wait') {
        out.held = { stageId: plan.stages[choice.stageIndex].id, campaignId: choice.waitingOn };
        break;
      }
      credits = choice.credits;
      pick = queue.find((c) => c.id === choice.id)!;
    }
    if (out.firstAt[pick.id] == null) out.firstAt[pick.id] = t;
    if (out.upcoming.length < UPCOMING_MAX) out.upcoming.push({ campaignId: pick.id, at: t });

    t += EST_SEND_MS;
    lastDone = t;
    remaining.set(pick.id, (remaining.get(pick.id) || 0) - 1);
    left--;
    last = pick.id;
    sent++;
    if ((remaining.get(pick.id) || 0) === 0) out.byCampaign[pick.id] = t;
    if (left === 0) break;

    const cfg = paceFor(pick);
    if (sent >= target) {
      t += mean(cfg.pauseMinMs, cfg.pauseMaxMs);
      sent = 0;
      target = Math.max(1, cfg.batchSize);
    } else {
      t += mean(cfg.minDelayMs, cfg.maxDelayMs);
    }
  }
  out.queueDoneAt = lastDone;
  return out;
}

// Recipients that are already waiting to be messaged by a live campaign, keyed
// by threadId → the campaigns queuing them. With several groups in flight at
// once it's easy to include the same person twice without noticing, so the
// composer warns about the overlap before a campaign is created.
export function pendingRecipientIndex(all: Campaign[], excludeCampaignId?: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const c of all) {
    if (c.id === excludeCampaignId) continue;
    if (c.status !== 'running' && c.status !== 'paused') continue;
    for (const r of c.recipients) {
      if (r.status !== 'pending' && r.status !== 'sending') continue;
      const names = map.get(r.threadId);
      if (names) { if (!names.includes(c.name)) names.push(c.name); }
      else map.set(r.threadId, [c.name]);
    }
  }
  return map;
}

// =====================================================================
//  Cross-machine merge
// =====================================================================
//
// Pure reconciliation of two copies of the same campaign list / queue, one from
// this machine and one from Drive. Kept here (rather than in queueSync.ts) so
// the rules sit next to the types they interpret and stay easy to reason about
// on their own.

// How far a recipient has got. Used only as a TIE-BREAK, when two machines
// stamped the same recipient at the same millisecond — but it encodes the one
// asymmetry that matters: a terminal outcome ('sent' above all) must never be
// undone by a copy that still thinks the message is queued.
const STATUS_RANK: Record<RecipientStatus, number> = { sent: 3, error: 2, sending: 1, pending: 0 };

function pickRecipient(a: CampaignRecipient, b: CampaignRecipient): CampaignRecipient {
  const winner = electRecipient(a, b);
  const loser = winner === a ? b : a;
  // The copy that goes to Drive has the logs of successful sends stripped out
  // (they're bulky and only interesting when something failed — see
  // stripForUpload in queueSync.ts). So a winner that arrived from Drive can be
  // the right record with the log missing: keep the local one's log rather than
  // letting a sync erase diagnostics on the machine that produced them.
  if (!winner.log?.length && loser.log?.length && winner.status === loser.status) {
    return { ...winner, log: loser.log };
  }
  return winner;
}

function electRecipient(a: CampaignRecipient, b: CampaignRecipient): CampaignRecipient {
  // 'sent' is final and irreversible — a recipient that has been messaged must
  // never revert to pending just because another machine's copy is newer. That
  // would send the same person the same message twice, which is the single worst
  // thing this whole system can do.
  if (a.status === 'sent' && b.status !== 'sent') return a;
  if (b.status === 'sent' && a.status !== 'sent') return b;

  const at = a.updatedAt ?? 0;
  const bt = b.updatedAt ?? 0;
  if (at !== bt) return at > bt ? a : b;
  return STATUS_RANK[a.status] >= STATUS_RANK[b.status] ? a : b;
}

function mergeCampaign(a: Campaign, b: Campaign): Campaign {
  // Campaign-level fields (status, config, cursor…) travel together, so the
  // whole set comes from whichever side changed them last. Splitting them would
  // let a "cancelled" status land on top of another machine's cursor.
  const base = (a.updatedAt ?? 0) >= (b.updatedAt ?? 0) ? a : b;

  const removedRecipients: Record<string, number> = { ...(a.removedRecipients || {}) };
  for (const [id, at] of Object.entries(b.removedRecipients || {})) {
    if (!removedRecipients[id] || at > removedRecipients[id]) removedRecipients[id] = at;
  }

  // Recipient ORDER is the send order, so it has to survive the merge. Take the
  // side that changed last as the spine and append anything only the other side
  // knows about — a campaign created on one machine and extended on another.
  const spine = base === a ? a : b;
  const other = base === a ? b : a;
  const otherById = new Map(other.recipients.map((r) => [r.threadId, r]));

  const recipients: CampaignRecipient[] = [];
  for (const r of spine.recipients) {
    const o = otherById.get(r.threadId);
    recipients.push(o ? pickRecipient(r, o) : r);
    otherById.delete(r.threadId);
  }
  for (const r of other.recipients) {
    if (otherById.has(r.threadId)) recipients.push(r);
  }

  // Apply removals last, so it doesn't matter which side contributed the copy.
  // A recipient re-added after a removal has the newer stamp and survives.
  const kept = recipients.filter((r) => {
    const removedAt = removedRecipients[r.threadId];
    return !removedAt || (r.updatedAt ?? 0) > removedAt;
  });

  // The workspace is set when the campaign is made (and only re-pointed by
  // merging a deleted team): a copy from an older build that never wrote it
  // must not re-home a team campaign to Personal (N11).
  const ws = base.workspace ? {} : other.workspace ? { workspace: other.workspace, ...(other.workspaceName ? { workspaceName: other.workspaceName } : {}) } : {};
  // Written once; a newer copy without it (an older build) must not erase it.
  const source = !base.source && other.source ? { source: other.source } : {};
  const resend = !base.resendOf && other.resendOf ? { resendOf: other.resendOf } : {};
  return { ...base, recipients: kept, removedRecipients, ...ws, ...source, ...resend };
}

/**
 * Reconcile two campaign lists. Order-independent: merge(a,b) === merge(b,a).
 *
 * `trimmed` is both sides' record of aged-out campaigns (see mergeTrimmed). A
 * listed campaign is dropped whatever its status or how recently it changed:
 * a stale copy can look like either. The record returned includes anything
 * this merge aged out itself.
 */
export function mergeCampaigns(
  a: Campaign[], b: Campaign[], trimmed: TrimmedCampaigns = {},
): { campaigns: Campaign[]; trimmed: TrimmedCampaigns } {
  const byId = new Map<string, Campaign>();
  for (const c of a) byId.set(c.id, c);
  for (const c of b) {
    const cur = byId.get(c.id);
    byId.set(c.id, cur ? mergeCampaign(cur, c) : c);
  }
  // Same trim as saveCampaigns, so every machine keeps the same window of
  // history rather than reviving each other's aged-out campaigns. Applied after
  // the per-campaign merge, so it judges the merged status.
  const { kept, aged } = trimCampaigns(Array.from(byId.values()).filter((c) => !(c.id in trimmed)));
  return { campaigns: kept, trimmed: mergeTrimmed(trimmed, aged) };
}

/** mergeCampaigns, for callers that only want the list. */
export function mergeCampaignLists(a: Campaign[], b: Campaign[]): Campaign[] {
  return mergeCampaigns(a, b).campaigns;
}

/**
 * Reconcile two queue states. Control (what the user asked for) merges
 * last-write-wins; pacing (the shared clock) comes from whichever side the
 * sending machine wrote — see the comments on QueueState.
 *
 * `senderDeviceId` is the machine that currently holds the sender lease. When
 * neither side was written by it (a lease that has just moved), the newer pacing
 * stamp wins, which is the same rule with less information.
 */
export function mergeQueueStates(a: QueueState, b: QueueState, senderDeviceId: string | null): QueueState {
  const control = (a.controlUpdatedAt ?? a.updatedAt ?? 0) >= (b.controlUpdatedAt ?? b.updatedAt ?? 0) ? a : b;

  let pacing: QueueState;
  const aOwns = !!senderDeviceId && a.ownerDeviceId === senderDeviceId;
  const bOwns = !!senderDeviceId && b.ownerDeviceId === senderDeviceId;
  if (aOwns !== bOwns) pacing = aOwns ? a : b;
  else pacing = (a.pacingUpdatedAt ?? a.updatedAt ?? 0) >= (b.pacingUpdatedAt ?? b.updatedAt ?? 0) ? a : b;

  return {
    paused: control.paused,
    mode: control.mode,
    ...(control.plan ? { plan: sanitizePlan(control.plan) || undefined } : {}),
    controlUpdatedAt: control.controlUpdatedAt,
    nextSendAt: pacing.nextSendAt,
    pausedForBatchUntil: pacing.pausedForBatchUntil,
    ...(pacing.scheduleWaitUntil ? { scheduleWaitUntil: pacing.scheduleWaitUntil } : {}),
    sentSinceBatchPause: pacing.sentSinceBatchPause,
    currentBatchTarget: pacing.currentBatchTarget,
    lastCampaignId: pacing.lastCampaignId,
    ...(pacing.credits ? { credits: pacing.credits } : {}),
    inFlight: pacing.inFlight,
    pacingUpdatedAt: pacing.pacingUpdatedAt,
    ownerDeviceId: pacing.ownerDeviceId,
    updatedAt: Math.max(a.updatedAt || 0, b.updatedAt || 0),
  };
}

// ---- Failed-message notice ----
//
// Campaigns run unattended in a background window, so a failure that happens
// while the dashboard is closed would otherwise only be found by expanding the
// right campaign in History. Instead we track when the user last acknowledged
// the failure notice and surface everything that failed since.
//
// WHY THIS LIVES IN store.settings AND NOT chrome.storage.local:
//
// Campaigns themselves sync across machines (queueSync.ts), so a send that
// failed on the laptop is reported by the desktop too — correctly, it is the
// same failure. What did NOT sync was the DISMISSAL. Clearing 79 failed sends
// on one machine left all 79 sitting on the other, and clearing them there
// again did nothing for the first: two machines each keeping their own private
// idea of what had been read, about one shared list of events.
//
// So both records now sit in the store's settings bag, which is what already
// carries per-machine-editable state across machines. Neither merges as an
// ordinary scalar, and both reasons are in settingsMerge.ts: the ack is a
// WATERMARK (Math.max, because an older ack is a stale reading and not a
// competing opinion), and the cleared list is a COLLECTION (per-record, because
// dismissing this person here and that person there are two changes that should
// both survive).

export const FAILED_NOTICE_ACK_KEY = 'failedNoticeAck';

/**
 * Where the ack used to live, per machine. Still READ — folded into the value
 * below — so upgrading doesn't resurface everything a user already dismissed,
 * and cleared on the next write. See readFailedNoticeAck.
 */
const LEGACY_ACK_KEY = 'facebook_crm_failed_notice_ack';
const LEGACY_CLEARED_KEY = 'facebook_crm_failed_notice_cleared';

export interface FailedSend {
  campaignId: string;
  campaignName: string;
  threadId: string;
  participantName: string;
  error?: string;
  errorKind?: SendFailureKind;
  failedAt: number;
}

/** The dismiss-everything watermark the store carries. */
export function noticeAckIn(store: Store): number {
  const stored = store.settings?.[FAILED_NOTICE_ACK_KEY];
  return typeof stored === 'number' && Number.isFinite(stored) ? stored : 0;
}

// Individually-cleared failures. The ack timestamp above dismisses everything at
// once; this lets the user clear one person at a time from the notice instead.
export const FAILED_NOTICE_CLEARED_KEY = 'clearedFailures';
export const FAILED_NOTICE_CLEARED_DELETED_KEY = 'clearedFailuresDeleted';

/** One dismissed failure: its key, and when it was dismissed. */
export interface ClearedFailure {
  id: string;
  at: number;
}

// Enough to absorb a bad night's sending several times over without the list
// itself becoming the problem — in legacy mode it shares one 8 KB sync item
// with everything else in `settings`.
const MAX_CLEARED_FAILURES = 300;

// How long a dismissal is remembered. Pruning by AGE rather than by "is this
// failure still in the campaign history" is deliberate: campaign history syncs
// on its own schedule, so a machine that hasn't caught up yet would read a
// still-live failure as gone, drop the dismissal, and un-clear the notice on
// every other machine. Age is something both machines agree on without having
// to agree about anything else first.
const CLEARED_FAILURE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

// Stable identity for a single failed send. `failedAt` is part of the key so a
// FRESH failure by the same recipient (a later attempt, a new timestamp) still
// surfaces rather than staying hidden under an earlier dismissal.
export function failureKey(f: { campaignId: string; threadId: string; failedAt: number }): string {
  return `${f.campaignId}|${f.threadId}|${f.failedAt}`;
}

/** Every dismissal in a settings bag, normalized. Uncapped — see readAll. */
function allClearedIn(settings: SettingsBag | undefined): ClearedFailure[] {
  const raw = settings?.[FAILED_NOTICE_CLEARED_KEY];
  if (!Array.isArray(raw)) return [];
  const out: ClearedFailure[] = [];
  for (const item of raw) {
    // Tolerates the pre-sync shape (a bare array of key strings) so a bag
    // written by an older build, or restored from an old backup, still reads.
    if (typeof item === 'string') { out.push({ id: item, at: 0 }); continue; }
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<ClearedFailure>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    out.push({ id: rec.id, at: typeof rec.at === 'number' && Number.isFinite(rec.at) ? rec.at : 0 });
  }
  return out.sort(compareCleared);
}

// Newest dismissal first, so both machines drop the same records when a union
// overflows MAX_CLEARED_FAILURES — the id breaks ties so the order is total.
function compareCleared(x: ClearedFailure, y: ClearedFailure): number {
  return y.at - x.at || x.id.localeCompare(y.id);
}

export const CLEARED_FAILURES_COLLECTION: SettingsCollection<ClearedFailure> = {
  key: FAILED_NOTICE_CLEARED_KEY,
  deletedKey: FAILED_NOTICE_CLEARED_DELETED_KEY,
  max: MAX_CLEARED_FAILURES,
  readAll: allClearedIn,
  id: (c) => c.id,
  compare: compareCleared,
  revision: (c) => c.at,
  stamp: (c, now) => ({ ...c, at: now }),
  // The id IS the content — a dismissal has nothing else to change. So an
  // existing record is never re-stamped, which is what keeps a rewrite of the
  // list from making every old dismissal outrank a tombstone elsewhere.
  content: (c) => c.id,
};

/** The dismissed-failure keys the store carries. */
export function clearedFailureKeysIn(store: Store): string[] {
  return allClearedIn(store.settings).map((c) => c.id);
}

/** This machine's dismissal state from before any of this synced. */
export interface LegacyNoticeState {
  ack: number;
  cleared: string[];
}

/**
 * Read the pre-sync, machine-local dismissal state.
 *
 * Folded into the synced values by the readers below rather than replacing
 * them, and folded by MAX / UNION rather than by precedence: both are real
 * dismissals the user made, one before this feature synced and one after, so
 * taking either side alone would resurface notices somebody has already dealt
 * with. Returns zeroes once clearLegacyNoticeState has run.
 */
export async function readLegacyNoticeState(): Promise<LegacyNoticeState> {
  const [ack, cleared] = await Promise.all([
    localGet<number>(LEGACY_ACK_KEY),
    localGet<string[]>(LEGACY_CLEARED_KEY),
  ]);
  return {
    ack: typeof ack === 'number' && Number.isFinite(ack) ? ack : 0,
    cleared: Array.isArray(cleared) ? cleared.filter((k): k is string => typeof k === 'string') : [],
  };
}

/** The watermark and cleared keys a surface should actually apply. */
export async function readNoticeState(store: Store): Promise<{ ackAt: number; cleared: Set<string> }> {
  const legacy = await readLegacyNoticeState();
  return {
    ackAt: Math.max(noticeAckIn(store), legacy.ack),
    cleared: new Set([...clearedFailureKeysIn(store), ...legacy.cleared]),
  };
}

/**
 * The settings bag with these dismissals recorded — the only supported way to
 * save them, because writeCollection is what stamps and tombstones so the
 * result can survive a merge.
 *
 * Takes the full key list rather than a delta, matching how the dashboard holds
 * it. Records already present keep their original `at` (see `content` above),
 * so re-saving the list is not an edit to every dismissal in it.
 */
export function writeClearedFailures(
  settings: SettingsBag | undefined,
  keys: string[],
  now = Date.now(),
): SettingsBag {
  const existing = new Map(allClearedIn(settings).map((c) => [c.id, c]));
  const next = Array.from(new Set(keys))
    .map((id) => {
      const prev = existing.get(id);
      // `at: 0` is a record read out of the pre-sync shape (a bare key string),
      // which carries no date. Adopting `now` for those is what lets them age
      // out later and what gets them a revision that can win a merge — left at
      // zero they would be both immortal and outranked by everything.
      return prev && prev.at > 0 ? prev : { id, at: now };
    })
    // Age-pruned here rather than at read time, so the list shrinks in the
    // store instead of only looking smaller on whichever machine read it.
    .filter((c) => now - c.at <= CLEARED_FAILURE_TTL_MS);
  return writeCollection(CLEARED_FAILURES_COLLECTION, settings, next, now);
}

/** The settings bag with the dismiss-everything watermark moved to `ts`. */
export function writeFailedNoticeAck(settings: SettingsBag | undefined, ts: number): SettingsBag {
  const current = settings?.[FAILED_NOTICE_ACK_KEY];
  const prev = typeof current === 'number' && Number.isFinite(current) ? current : 0;
  // Never moves backwards, so a stale tab can't un-dismiss by writing an older
  // stamp — the same rule the cross-machine merge applies.
  return { ...(settings || {}), [FAILED_NOTICE_ACK_KEY]: Math.max(prev, ts) };
}

/**
 * Drop this machine's pre-sync copies. Called once the same dismissals are
 * safely in the store, so the fold in the readers above stops finding them and
 * the machine-local keys don't linger forever.
 */
export async function clearLegacyNoticeState(): Promise<void> {
  await Promise.all([localRemove(LEGACY_ACK_KEY), localRemove(LEGACY_CLEARED_KEY)]);
}

// Failures the user hasn't acknowledged yet, newest first. Recipients that
// failed before `failedAt` was recorded have no timestamp and count as already
// seen, so upgrading the extension doesn't resurface old campaign history.
// `cleared` holds keys the user dismissed one-by-one (see failureKey).
/** The workspace a campaign belongs to — Personal for campaigns made before workspaces were recorded. */
export function campaignWorkspace(c: Pick<Campaign, 'workspace'>): string {
  return c.workspace || 'personal';
}

// One message to one contact, across the runs that send it: a campaign and its
// resends share it, and so do an action's runs. A different campaign reaching
// the same person is a different message and does not count.
function recoveryKey(c: Campaign, threadId: string): string {
  return `${historyItemKey(c)}|${threadId}`;
}

/**
 * When each message last went out, per recoveryKey. Archived runs count: a
 * send is a send, wherever the run that made it has been filed.
 */
function latestRecoveries(campaigns: Campaign[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of campaigns) {
    for (const r of c.recipients) {
      if (r.status !== 'sent') continue;
      // A sent recipient with no sentAt predates that field; updatedAt is the
      // closest record of when it changed.
      const at = r.sentAt ?? r.updatedAt ?? 0;
      const key = recoveryKey(c, r.threadId);
      if (at > (out.get(key) ?? 0)) out.set(key, at);
    }
  }
  return out;
}

/**
 * Failures not yet dismissed, minus any whose message a later run sent to the
 * same contact. With `workspace`, only from campaigns started in
 * that workspace: the dismissals being compared against are that workspace's,
 * so another workspace's failures would always look undismissed here.
 */
export function collectUnseenFailures(campaigns: Campaign[], ackAt: number, cleared: Set<string> = new Set(), workspace?: string): FailedSend[] {
  const recovered = latestRecoveries(campaigns);
  const out: FailedSend[] = [];
  for (const c of campaigns) {
    if (workspace && campaignWorkspace(c) !== workspace) continue;
    // Archiving a campaign is the user saying they're done with it, which
    // includes its failures — otherwise filing one away would leave its
    // banner on screen and there'd be no way to make it stop.
    if (c.archived) continue;
    for (const r of c.recipients) {
      if (r.status !== 'error' || !r.failedAt || r.failedAt <= ackAt) continue;
      // Contact protection held them back on purpose (contactPolicy.ts): the
      // Waiting on you list is where those are seen, not the failure alert.
      if (r.errorKind === 'held') continue;
      // The same message got through on a later run (a resend, or the
      // action's next run), so this failure no longer needs anybody.
      if ((recovered.get(recoveryKey(c, r.threadId)) ?? 0) > r.failedAt) continue;
      const fs: FailedSend = {
        campaignId: c.id,
        campaignName: c.name,
        threadId: r.threadId,
        participantName: r.participantName,
        error: r.error,
        errorKind: r.errorKind,
        failedAt: r.failedAt,
      };
      if (cleared.has(failureKey(fs))) continue;
      out.push(fs);
    }
  }
  return out.sort((a, b) => b.failedAt - a.failedAt);
}
