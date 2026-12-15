// Service worker for Not Another Social CRM.
//
// Two responsibilities:
//   1. CRM store proxy — reads/writes go through the shared storage module so
//      popup/dashboard changes shard into chrome.storage.sync like everything
//      else.
//   2. Bulk-messaging orchestrator — owns the central send queue and the
//      human-like pacing (random 2-4 min gaps, a 30-45 min pause every ~20
//      messages). It drives a browser tab to each contact's chat and asks the
//      content script to type, send, and VALIDATE delivery before a recipient
//      is marked sent (otherwise it's marked error, with full diagnostics).
//
// Any number of campaigns can be running at once and the queue interleaves
// them, so you never have to wait for one group to finish before queuing the
// next. What does NOT parallelize is the sending itself: one message goes out
// at a time, on one shared clock, because the rate limit belongs to the
// Facebook account rather than to any one campaign. Each tick asks the queue
// who's next (see pickNext in campaigns.ts), sends exactly one message, writes
// the outcome back to that campaign, and schedules the next tick.
//
// Why chrome.alarms? An MV3 service worker is killed after ~30s idle, so we
// can't hold a setTimeout across minute-scale gaps. Instead we persist the
// campaign to storage and schedule the next step with an alarm; the worker
// wakes, does one send, schedules the next alarm, and goes back to sleep. A
// periodic watchdog alarm self-heals any stall (e.g. if the worker was killed
// mid-step).

import { classifySender, refuseMessage, presetWebhookUrlAllowed, isSignInSender } from './messageAuth';
import { isSafeId, safeColor } from './escape';
import { readTrustState, writeTrustState, applyPull, isHeld, trustedWebhooks, heldIn, approve, approveAll, HELD_MESSAGE } from './teamTrust';
import { EMPTY_STORE, loadStore, saveStore, flushDriveIfDirty, syncDriveNow, isDriveEnabled, DRIVE_SYNC_ALARM, DRIVE_SYNC_PERIOD_MINUTES, removeTagsFrom, isStoreChangeKey, loadStoreIn, saveStoreIn, readPersonalCache, readTeamCache, myActorKey } from './storage';
import type { Store, SaveResult, Conversation } from './storage';
import { APPLIED_KEY, WRITE_TTL_MS, WRITE_MAX_ATTEMPTS, isWriteKey, writeIdAt, sortWriteIds, validWriteEntry, pruneApplied, dropSupersededTagOps, type WriteEntry } from './writeOutbox';
import { applyMutations } from './mutations';
import type { Mutation } from './mutations';
import {
  getEntitlement,
  refreshEntitlement,
  getStoredSession,
  signIn as accountSignIn,
  signOut as accountSignOut,
  adoptExternalSession,
  openWebSignIn,
  isSignedIn,
  getAccessToken,
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  PLATFORM_URL,
  ENTITLEMENT_ALARM,
  ENTITLEMENT_PERIOD_MINUTES,
} from './license';
import { pollInbound, readInboundSettings, type InboundDeps, type InboundStatus, type SendMessageQueued } from './inbound';
import {
  DAILY_REPORT_ALARM, REPORT_CHECK_MINUTES, appendReportLog, buildReportPayload, computeReportMetrics, isReportDue,
  localDay, readReportConfig, readReportLog, reportChannels, reportHook,
  type DailyReportConfig, type ReportDelivery,
} from './dailyReport';
import { makeInboundClient, inboundEndpointUrl } from './inboundClient';
import {
  makeTeamClient, getActiveWorkspaceId, getCachedWorkspaces, getWorkspaceInfo, isTeamWorkspace, localSet, WORKSPACE_NOTICE_KEY, type WorkspaceNotice,
  PERSONAL_WORKSPACE, TEAM_SYNC_ALARM, TEAM_SYNC_PERIOD_MINUTES,
} from './team';
import { makeTeamService } from './teamService';
import { parseTeamSeed } from './workspaceTransfer';
import type { SenderRequirement } from './senderIdentity';
import { advanceEditsFor, isNoOpStageEdit } from './funnel';

import {
  Campaign,
  createCampaign,
  withoutAlreadyQueued,
  loadCampaigns,
  pendingRecipientIndex,
  saveCampaigns,
  getCampaign,
  upsertCampaign,
  randMs,
  nextBatchTarget,
  NewCampaignInput,
  SendFailureKind,
  type SentAs,
  campaignSendAs,
  QueueState,
  QueueMode,
  isPlanLive,
  firstLiveStageIndex,
  loadQueue,
  saveQueue,
  pickNext,
  nextRecipientIndex,
  runnableCampaigns,
  queueDepth,
  collectUnseenFailures,
  readNoticeState,
  summarize,
  postedUnconfirmed,
  afterReloadCheck,
  campaignWorkspace,
  expireCampaign,
  pastStopAt,
  notSentCount,
  dueToStart,
  activateScheduled,
  type CampaignConfig,
  type CampaignSourcePart,
  lastHistoryWriteError,
  cursorAfter,
  queuePlan,
} from './campaigns';
import { readPace, paceToConfig, effectivePace } from './pace';
import { readSchedule, scheduleDecision, type SendingSchedule } from './sendSchedule';
import {
  applyHolds, chatTurnHold, contactFacts, DEFAULT_TOUCH_POLICY, dropHeld, lastAutoSends, nextHoldWake, readTouchPolicy, replyTaskTitle,
  sendAnyway, wantTurnCheck, protectionSummary, type ApplyResult, type PolicyContext,
} from './contactPolicy';
import { newTask, openTasksOf } from './tasks';
import { readTrackers, BETA_PREF } from './tracker';
import { readUiPref } from './uiPrefs';
import {
  BIRTHDAY_FIELD_ID, BIRTHDAYS_PREF, BIRTHDAY_DIRECTORY_KEY, BIRTHDAY_SCAN_KEY, BIRTHDAY_FIRED_KEY,
  birthdayWrites, indexDirectory, directoryEntries, toDirectory, birthdayScanDue, birthdayTriggerHits, markBirthdayFired, onceThisYear,
  type BirthdayDirectory, type BirthdayScanState, type BirthdayScanReport, type BirthdayFired,
} from './birthdays';
import { applyAutoPause, clearAutoPause, dueToResume, resumeIsRisky, RESUME_RISK_WARNING, DEFAULT_FAILURE_STREAK_LIMIT, readFailureStreakLimit } from './failureStreak';
import { sanitizePlan, derivedMode, updateStage, materialize, placeNew, clampShare, slotOf, type PlacementRequest } from './sendPlan';
import { audiencePart, narrowView, queryLines, readCampaignSource, savedSearchPart } from './campaignSource';
import { resolveAudience } from './campaignAudience';
import { resolveMessage } from './templates';
import {
  heartbeat,
  isSendingDevice,
  getDeviceOverview,
  getDeviceId,
  getDeviceName,
  setDeviceName,
  pinSendingDevice,
  forgetDevice,
  CLAIM_SETTLE_MS,
  type HeartbeatResult,
} from './devices';
import { maybeSyncQueue, syncQueueNow, announceQueueNow, getQueueLastSync } from './queueSync';
import {
  getSendHold, holdSending, releaseSending, getSyncStatus,
  type SendHoldReason,
} from './syncHealth';
import { ensureFreshToken } from './drive';
import { threadAliases, buildThreadIndex } from './contacts';
import {
  chunkObservations,
  chunkDelayMs,
  tally,
  idleScan,
  READ_SCAN_KEY,
  type ReadScanState,
  type ScanReport,
} from './readScan';
import { MAX_READ_STATE_WRITES } from './mutations';
import { e2eeVariantOf } from './threadUrl';
import {
  readActions, shortTagTrigger, resolveUnread, contactsPassingCondition, actionFilterProblem, savedSearchProblem, messageSentTargets, messageReadHits, repliedHits, matchSavedSearch, planActions, planMessage, messageSkipped, isDue, whyNotRunnable, automationChangesOf,
  tagTriggerHits, withResolvedMessage, normalizeAutomation,
  AUTOMATION_RUNS_KEY,
  type Automation, type AutomationRun, type AutomationRuns, type UnreadScanReport,
} from './automations';
import { upcomingActions, type UpcomingView, type UpcomingWorkspace } from './upcoming';
import { messageHistory, fairOrder, lastRunAnywhere, type ActionMessagePreview } from './actionMessages';
import {
  readWebhooks, subscribersOf, buildPayload, deliver, diffContactEvents,
  writeWebhooks, isValidWebhookUrl, presetHook, buildPresetPayload, buildBatchPresetPayload, contactSummary, TEST_CONTACT,
  type WebhookEvent, type PendingEvent, type WebhookConfig, type WebhookDelivery,
} from './webhooks';
import { webhookFailureArg, type AutomationChange } from './history';
import { webhookSendsFor, isDestructive, campaignSendsFor, isFlowSend, MAX_PANEL_OPENS } from './presets';
import { isOpenableChatUrl, addPendingOpens, claimPendingOpen, PANEL_PENDING_KEY, type PendingPanelOpens } from './panelOpen';

const TICK_ALARM = 'crm-campaign-tick';
const WATCHDOG_ALARM = 'crm-campaign-watchdog';
const SENDER_TAB_KEY = 'facebook_crm_sender_tab';

// Chrome clamps one-shot alarms to a 30s floor; our real gaps are minutes.
// All alarm calls are guarded: if the "alarms" permission isn't active yet
// (e.g. the extension hasn't been fully reloaded after the manifest change),
// they must NOT throw — otherwise the service worker would crash on startup and
// never register the message handler below, hanging the dashboard's Start button.
function scheduleTick(delayMs: number): void {
  try { chrome.alarms?.create(TICK_ALARM, { delayInMinutes: Math.max(0.5, delayMs / 60_000) }); }
  catch (e) { console.warn('[CRM] alarms unavailable (scheduleTick):', e); }
}

function clearTick(): void {
  try { chrome.alarms?.clear(TICK_ALARM); } catch { /* ignore */ }
}

function ensureWatchdog(): void {
  try { chrome.alarms?.create(WATCHDOG_ALARM, { periodInMinutes: 1 }); }
  catch (e) { console.warn('[CRM] alarms unavailable (watchdog):', e); }
}

// Periodic Drive reconcile. Only created when missing: re-creating an alarm
// resets its countdown, and the service worker restarts often enough that
// doing so on every startup could starve the sync — and would make the "next
// sync" time the dashboard shows jump around.
function ensureDriveSync(): void {
  try {
    chrome.alarms?.get(DRIVE_SYNC_ALARM, (existing) => {
      void chrome.runtime.lastError;
      if (existing) return;
      try {
        chrome.alarms?.create(DRIVE_SYNC_ALARM, {
          delayInMinutes: DRIVE_SYNC_PERIOD_MINUTES,
          periodInMinutes: DRIVE_SYNC_PERIOD_MINUTES,
        });
      } catch (e) { console.warn('[CRM] alarms unavailable (drive sync):', e); }
    });
  } catch (e) { console.warn('[CRM] alarms unavailable (drive sync):', e); }
}

// Periodic entitlement re-check, so a subscription that starts (or lapses) on
// the website takes effect here without the user doing anything.
function ensureEntitlementCheck(): void {
  try {
    chrome.alarms?.get(ENTITLEMENT_ALARM, (existing) => {
      void chrome.runtime.lastError;
      if (existing) return;
      try {
        chrome.alarms?.create(ENTITLEMENT_ALARM, {
          delayInMinutes: ENTITLEMENT_PERIOD_MINUTES,
          periodInMinutes: ENTITLEMENT_PERIOD_MINUTES,
        });
      } catch (e) { console.warn('[CRM] alarms unavailable (entitlement):', e); }
    });
  } catch (e) { console.warn('[CRM] alarms unavailable (entitlement):', e); }
}


// ---- store mutation lock ----
//
// Every CRM edit from every tab funnels through here, and each one is a
// read-modify-write. Run two concurrently and the second overwrites the first:
// both loaded the same store, and the later save wins wholesale. That is not
// hypothetical — the sidebar in each open tab emits mutations on its own timer,
// so with several tabs the interleaving is the normal case, and it is how
// renames and deletes were getting undone.
//
// So mutations are serialized: each waits for the previous one to finish before
// it loads. The lock is per-worker, which is the whole story for edits made on
// this machine; edits from other machines are still reconciled by mergeStores.
let storeLock: Promise<unknown> = Promise.resolve();

function withStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = storeLock.then(fn, fn);
  // Keep the chain alive after a rejection so one failed mutation can't wedge
  // every later one.
  storeLock = run.catch(() => { /* swallowed; the caller still sees it */ });
  return run;
}

interface MutateResponse {
  success: boolean;
  changed: boolean;
  store: Store;
  conversationId?: string;
  result?: SaveResult;
  error?: string;
}

/**
 * Apply mutations against a freshly loaded store and persist the result. Skips
 * the write entirely when nothing changed, which is the common case: the
 * sidebar re-asserts a contact's chat URL on every repaint and almost never has
 * anything new to say.
 */
/**
 * Stamp the signed-in member on the edits that record a chat link, so in a
 * team workspace each member's chat is kept under them (Conversation.memberChats).
 * The ops ignore it outside a team.
 */
async function withMember(mutations: Mutation[]): Promise<Mutation[]> {
  if (!mutations.some((m) => m.op === 'upsertContact' || m.op === 'setChatUrl' || m.op === 'setResolvedThread')) return mutations;
  const me = await myActorKey();
  if (!me) return mutations;
  return mutations.map((m) =>
    (m.op === 'upsertContact' || m.op === 'setChatUrl' || m.op === 'setResolvedThread') && !m.member ? { ...m, member: me } : m);
}

async function mutateStore(input: Mutation[], opts: { triggerDepth?: number } = {}): Promise<MutateResponse> {
  // The open workspace AS OF THIS CALL — the one the caller was looking at —
  // written by name, so a switch while the edit waits for the lock can't send
  // it to the next workspace (N10). See mutateStoreIn.
  return mutateStoreIn(await getActiveWorkspaceId(), input, opts);
}

// ---- the page-write outbox (see writeOutbox.ts) ----

/** Apply one page edit as the MUTATE_STORE handler always has. */
function runPageWrite(e: WriteEntry): Promise<MutateResponse & { savedTo?: SavedTo }> {
  const madeAt = isWriteKey(e.id) ? e.at : undefined;
  return (async () => e.here
    ? mutateStoreIn(e.workspace || await getActiveWorkspaceId(), e.mutations, madeAt ? { madeAt } : {})
    : mutateFromPage(e.mutations, e.target, e.workspace, madeAt))();
}

// Every outbox edit goes through this one chain, so an edit is never applied
// twice by two deliveries racing, and older ones go first.
let outboxChain: Promise<unknown> = Promise.resolve();
function onOutboxChain<T>(fn: () => Promise<T>): Promise<T> {
  const run = outboxChain.then(fn, fn);
  outboxChain = run.catch(() => undefined);
  return run;
}

async function pendingWriteIds(): Promise<string[]> {
  const area = chrome.storage.local as chrome.storage.LocalStorageArea & { getKeys?: () => Promise<string[]> };
  const keys = area.getKeys ? await area.getKeys() : Object.keys(await area.get(null));
  return sortWriteIds(keys);
}

/**
 * Apply `entry` unless it already was, then forget it. A result that can
 * never succeed (a read-only workspace, the plan limit) is forgotten too; a
 * signed-out worker or a throw keeps it for the next replay.
 */
async function applyOne(entry: WriteEntry, applied: Record<string, number>): Promise<MutateResponse & { savedTo?: SavedTo; alreadyApplied?: boolean }> {
  if (applied[entry.id]) {
    await chrome.storage.local.remove(entry.id);
    return { success: true, changed: false, store: await loadStore(), alreadyApplied: true };
  }
  if (Date.now() - entry.at > WRITE_TTL_MS || (entry.attempts || 0) >= WRITE_MAX_ATTEMPTS) {
    console.warn('[CRM] dropping a page edit that never landed', entry);
    await chrome.storage.local.remove(entry.id);
    return { success: false, changed: false, store: await loadStore(), error: 'Too old to apply' };
  }
  let res: MutateResponse & { savedTo?: SavedTo };
  try {
    res = await runPageWrite(entry);
  } catch (e) {
    await chrome.storage.local.set({ [entry.id]: { ...entry, attempts: (entry.attempts || 0) + 1 } });
    throw e;
  }
  if (res.result?.signedOut) return res;
  applied[entry.id] = Date.now();
  await chrome.storage.local.set({ [APPLIED_KEY]: applied });
  await chrome.storage.local.remove(entry.id);
  return res;
}

async function loadApplied(): Promise<Record<string, number>> {
  const got = await chrome.storage.local.get(APPLIED_KEY);
  return pruneApplied(got[APPLIED_KEY] as Record<string, number> | undefined);
}

/** Apply every pending edit made before `before` (all of them without it), oldest first. */
async function drainOlderWrites(applied: Record<string, number>, before = Infinity): Promise<number> {
  const ids = (await pendingWriteIds()).filter((id) => writeIdAt(id) < before);
  if (!ids.length) return 0;
  const got = await chrome.storage.local.get(ids);
  let done = 0;
  for (const id of ids) {
    const e = got[id];
    if (!validWriteEntry(e)) { await chrome.storage.local.remove(id); continue; }
    try {
      const res = await applyOne(e, applied);
      if (res.result?.signedOut) break; // nothing will land until sign-in
      done++;
    } catch (err) {
      console.warn('[CRM] replaying a page edit failed; will retry', id, err);
      break; // keep the order: don't jump ahead of an edit that didn't land
    }
  }
  return done;
}

/** A live page edit that is in the outbox: older pending edits first, then this one, once. */
function applyPageWrite(entry: WriteEntry): Promise<MutateResponse & { savedTo?: SavedTo }> {
  return onOutboxChain(async () => {
    if (!(await isSignedIn())) return runPageWrite(entry); // answers "signed out"; the entry waits
    const applied = await loadApplied();
    await drainOlderWrites(applied, entry.at);
    return applyOne(entry, applied);
  });
}

/** The minute replay: edits whose tab gave up, or was closed, before the worker answered. */
function replayPendingWrites(): Promise<number> {
  return onOutboxChain(async () => {
    if (!(await isSignedIn())) return 0;
    const n = await drainOlderWrites(await loadApplied());
    if (n) console.log('[CRM] applied', n, 'page edit(s) from the outbox');
    return n;
  }).catch((e) => { console.warn('[CRM] outbox replay failed', e); return 0; });
}

// ---- edits from Messenger / profile pages: saving a new contact elsewhere ----
//
// The panel's new-contact screens offer "Save to [workspace]" (the open one by
// default). A page edit carrying `target` that would CREATE a contact is saved
// into that workspace instead; edits to someone already in the open workspace
// stay there. The answer says where it went, so the panel can say so.

interface SavedTo { workspaceId: string; name: string }

/** A workspace a contact may be written into, other than the open one. Null = use the open one. */
async function writableTarget(id: string | undefined, active: string): Promise<SavedTo | null> {
  if (!id || id === active) return null;
  if (id === PERSONAL_WORKSPACE) return { workspaceId: id, name: 'Personal' };
  const info = await getWorkspaceInfo(id);
  // A team we've left, or one that's read-only: fall back to the open workspace.
  if (!info || info.status !== 'active' || !info.active) return null;
  return { workspaceId: id, name: info.name };
}

async function mutateFromPage(mutations: Mutation[], targetId?: string, pageWs?: string, madeAt?: number): Promise<MutateResponse & { savedTo?: SavedTo }> {
  const o = madeAt ? { madeAt } : {};
  // `pageWs`: the workspace the page was showing when the user acted. Older
  // pages don't say; then it's whatever is open as the message arrives.
  const here = pageWs || await getActiveWorkspaceId();
  const creates = mutations.length === 1 && (
    (mutations[0].op === 'upsertContact' && mutations[0].allowCreate) || mutations[0].op === 'addProfileContact');
  if (!creates) return mutateStoreIn(here, mutations, o);
  const target = await writableTarget(targetId, here);
  if (!target) return mutateStoreIn(here, mutations, o);
  // Would this create someone in the page's workspace? If not it's an update
  // to a contact that already lives there, and stays there.
  const current = await loadStoreIn(here);
  const trial = applyMutations(current, mutations);
  if (!Object.keys(trial.store.conversations).some((id) => !current.conversations[id])) return mutateStoreIn(here, mutations, o);

  // Into the chosen workspace, with ITS triggers and webhooks (F12).
  const res = await mutateStoreIn(target.workspaceId, mutations, o);
  const saved = wrote(res);
  return { success: saved, changed: false, store: current, result: res.result, ...(saved ? { savedTo: target } : { error: res.result?.reason || res.error }) };
}

/**
 * Apply edits to ONE named workspace's store, whichever is open. Campaign
 * history (queued / sent), a move's delete, an automation run: each belongs to
 * a workspace decided when it STARTED, and a switch can happen while it waits
 * for the lock — a scheduled campaign can even start while another workspace is
 * open. Writing to "the open store" would file the edit in the wrong place.
 *
 * The workspace is resolved INSIDE the lock and the store is loaded and saved
 * by name (loadStoreIn / saveStoreIn), so a switch at any moment can't divert
 * the write: at worst it lands in the right workspace after that workspace
 * stopped being the open one. An empty id is Personal, as for campaigns
 * (campaignWorkspace). When the workspace is the open one, the write sets off
 * its triggers and webhooks as mutateStore does; otherwise it is pushed (team)
 * and fires nothing (F12). A team we can no longer write to is skipped.
 */
async function mutateStoreIn(ws: string, input: Mutation[], opts: { triggerDepth?: number; madeAt?: number } = {}): Promise<MutateResponse & { skipped?: boolean }> {
  const target = ws || PERSONAL_WORKSPACE;
  const stamped = await withMember(input);
  const depth = opts.triggerDepth ?? 0;
  let open = false;
  const res = await withStoreLock(async (): Promise<MutateResponse & { skipped?: boolean }> => {
    open = target === await getActiveWorkspaceId();
    if (!open && !(await writableTarget(target, ''))) {
      console.warn(`[CRM] can't write into workspace ${target} (left, or read-only) — skipped`);
      return { success: false, changed: false, store: { ...EMPTY_STORE }, skipped: true, error: 'That workspace is read-only, or you are no longer in it.' };
    }
    const store = await loadStoreIn(target);
    // A page edit replayed from the outbox: tag edits a newer change has
    // overtaken while it waited are left out (see writeOutbox.ts).
    const mutations = opts.madeAt ? dropSupersededTagOps(store, stamped, opts.madeAt) : stamped;
    const { store: next, changed, conversationId } = applyMutations(store, mutations);
    // Steps that act regardless of a change ("Run another action", a manual
    // send) belong to the workspace written, whichever is open.
    fireRunActionSteps(mutations, next, depth, target);
    fireManualSendTriggers(mutations, target, store);
    if (!changed) return { success: true, changed: false, store, conversationId };
    const result = await saveStoreIn(target, next);
    // A refused save changed nothing: say so, and set nothing off (N1).
    if (!result.ok && result.pending === 0) {
      return { success: false, changed: false, store, conversationId, result, error: result.reason };
    }
    // After the save, and deliberately not awaited: a webhook endpoint that
    // takes ten seconds to answer must not hold the store lock for ten seconds
    // — every other tab's edits would queue behind it. The hooks and actions
    // are the written workspace's own (F12).
    void fireContactWebhooks(store, next, target);
    fireTagTriggers(store, next, depth, target);
    fireMessageReadTriggers(store, next, target);
    void fillNewContactBirthdays(store, next, target);
    return { success: true, changed: true, store: next, conversationId, result };
  });
  // The open team pushes itself (onStoreChanged); any other is pushed now.
  if (!open && res.changed && isTeamWorkspace(target)) void teamService.syncTeam(target);
  return res;
}

/**
 * Workspace `ws`'s store, pulled from the server first when it's a team that
 * isn't open: only the open team is kept current by the minute alarm, so any
 * other team's copy here can be stale, or missing if this computer never
 * opened it (B4). Null = there's no copy to go on. Never call it while holding
 * the store lock: the pull writes under it.
 */
async function freshStoreIn(ws: string): Promise<Store | null> {
  const target = ws || PERSONAL_WORKSPACE;
  if (!isTeamWorkspace(target) || target === await getActiveWorkspaceId()) return loadStoreIn(target);
  try { await teamService.syncTeam(target); } catch (e) { console.warn('[CRM] could not pull team', target, e); }
  if (!(await readTeamCache(target))) return null;
  return loadStoreIn(target);
}

/**
 * Why a campaign's workspace can't take its history any more, or null when it
 * can: left / removed / team deleted ('gone'), or owner's plan lapsed
 * ('read-only'). Personal never goes away.
 */
async function lostWorkspace(c: Campaign): Promise<'gone' | 'read-only' | null> {
  const ws = campaignWorkspace(c);
  if (!isTeamWorkspace(ws) || c.workspaceLossAccepted) return null;
  const info = await getWorkspaceInfo(ws);
  if (!info || info.status !== 'active') return 'gone';
  return info.active ? null : 'read-only';
}

/**
 * Pause a campaign whose workspace was lost and say so (F10: pause and
 * notify). Resuming it sends the rest without their history; see resumeCampaign.
 */
async function pauseForLostWorkspace(c: Campaign, why: 'gone' | 'read-only'): Promise<void> {
  c.status = 'paused';
  c.pausedReason = 'workspace-lost';
  c.nextSendAt = undefined;
  const name = c.workspaceName || campaignWorkspace(c);
  const what = why === 'read-only'
    ? `the team “${name}” is read-only (its owner's Pro plan isn't active)`
    : `you're no longer in the team “${name}”`;
  try {
    await localSet(WORKSPACE_NOTICE_KEY, {
      at: Date.now(),
      text: `Campaign “${c.name}” is paused because ${what}. Resume it to send the rest without saving their history, or cancel it.`,
    } satisfies WorkspaceNotice);
  } catch { /* the pause itself is what matters */ }
  console.warn(`[CRM] campaign "${c.name}" paused: workspace ${campaignWorkspace(c)} ${why}`);
}

/** Whether a mutateStoreIn write actually reached storage (or is queued to). */
function wrote(res: MutateResponse & { skipped?: boolean }): boolean {
  if (res.skipped || !res.success) return false;
  return !res.result || res.result.ok || res.result.pending > 0;
}

/**
 * A campaign message went out (content script, CRM_SEND_MESSAGE with logTo):
 * stamp the contact and log the text in the campaign's workspace. Saved
 * contacts only, resolved through aliases there — same rule as the content
 * script's own markContacted.
 */
async function logCampaignSend(ws: string, threadId: string, message: string, dryRun: boolean): Promise<boolean> {
  const find = (s: Store) => s.conversations[threadId] || buildThreadIndex(s).get(threadId.toLowerCase());
  let conv = find(await loadStoreIn(ws || PERSONAL_WORKSPACE));
  // Not in this computer's copy of a team that isn't open: it may just be
  // stale or missing. Pull it before dropping the history (F16).
  if (!conv && isTeamWorkspace(ws)) {
    const fresh = await freshStoreIn(ws);
    conv = fresh ? find(fresh) : undefined;
  }
  if (!conv) return false;
  return wrote(await mutateStoreIn(ws, [{ op: 'markContacted', conversationId: conv.id, message, dryRun }]));
}

/**
 * Move a contact from the open workspace into another one: copied there (with
 * its history; tags the target doesn't have are dropped, since tag ids are per
 * workspace), then deleted from where it came from. Used right after a contact
 * was captured into the wrong workspace.
 *
 * "Where it came from" is fixed when the move starts. The panel offers "Switch
 * to <target>" right after a save, and a switch mid-move used to send the
 * delete to whatever was open by then — the target — deleting the copy just
 * made, or a teammate's existing record, and tombstoning it team-wide (F2).
 */
async function moveContact(conversationId: string, toId: string): Promise<{ ok: boolean; error?: string; savedTo?: SavedTo }> {
  const from = await getActiveWorkspaceId();
  const target = await writableTarget(toId, from);
  if (!target) return { ok: false, error: "That workspace can't take contacts (it's read-only, or you're not in it)." };
  const saved = await withStoreLock(async (): Promise<SaveResult | 'gone'> => {
    const current = await loadStoreIn(from);
    const conv = current.conversations[conversationId];
    if (!conv) return 'gone';
    const other = await loadStoreIn(target.workspaceId);
    if (other.conversations[conv.id] || buildThreadIndex(other).has(conv.id.toLowerCase())) {
      return { ok: true, pending: 0, itemLimitReached: false } as SaveResult; // already there
    }
    const tags = conv.tags.filter((t) => !!other.tags[t]);
    const deleted = { ...(other.deleted || {}) };
    delete deleted[conv.id];
    const next: Store = {
      ...other,
      conversations: { ...other.conversations, [conv.id]: { ...conv, tags, updatedAt: Date.now() } },
      history: { ...(other.history || {}), ...(current.history?.[conv.id] ? { [conv.id]: current.history[conv.id] } : {}) },
      deleted,
    };
    return saveStoreIn(target.workspaceId, next);
  });
  if (saved === 'gone') return { ok: false, error: 'That contact is no longer here.' };
  if (!saved.ok && saved.pending === 0) return { ok: false, error: saved.reason || 'Could not save it there.' };
  if (isTeamWorkspace(target.workspaceId) && target.workspaceId !== await getActiveWorkspaceId()) void teamService.syncTeam(target.workspaceId);
  await mutateStoreIn(from, [{ op: 'deleteContact', conversationId }]);
  return { ok: true, savedTo: target };
}

/** Which OTHER workspaces this computer has a copy of `threadId` in (from their local copies). */
async function contactElsewhere(threadId: string): Promise<SavedTo[]> {
  const active = await getActiveWorkspaceId();
  const teams = (await getCachedWorkspaces()).list.filter((w) => w.status === 'active');
  const candidates: Array<{ id: string; name: string }> = [
    { id: PERSONAL_WORKSPACE, name: 'Personal' },
    ...teams.map((w) => ({ id: w.id, name: w.name })),
  ].filter((w) => w.id !== active);
  const key = threadId.toLowerCase();
  const out: SavedTo[] = [];
  for (const w of candidates) {
    const s = w.id === PERSONAL_WORKSPACE ? await readPersonalCache() : await readTeamCache(w.id);
    if (!s?.conversations) continue;
    if (s.conversations[threadId] || buildThreadIndex(s as Store).has(key)) out.push({ workspaceId: w.id, name: w.name });
  }
  return out;
}

// ---- tag-triggered automations ----
//
// "When a tag is added / removed" automations run on the contact the moment
// this machine writes the change — from the panel, the dashboard, a quick
// action, or another automation. Changes that arrive from other machines by
// sync never come through here, so each change fires once, on the machine
// where it was made.
//
// An automation's own edits can set off another tag trigger (that's how they
// chain), but only MAX_TAG_TRIGGER_DEPTH deep, so two automations that add and
// remove each other's tags can't loop forever.
//
// The same queue carries the other contact-level triggers: "a message was sent
// to them" (fireMessageSentTriggers) and "another action ran this one" (a
// `runAction` step, fireRunActionSteps). Queued per action AND trigger, so a
// run's history says what actually started it.
const MAX_TAG_TRIGGER_DEPTH = 3;
type QueuedTrigger = 'tag' | 'message' | 'action' | 'read' | 'replied' | 'birthday';
const tagTriggerQueue = new Map<string, { id: string; trigger: QueuedTrigger; ids: Set<string>; depth: number; source: string; ws?: string }>();
const tagTriggerDraining = new Set<string>();

/** Queue a contact-level run of action `automationId` on `ids`, `depth` triggers deep. */
function queueTriggeredRun(automationId: string, trigger: QueuedTrigger, ids: Iterable<string>, depth: number, source: string, ws?: string): void {
  if (depth > MAX_TAG_TRIGGER_DEPTH) return;
  // Per workspace too: the same action id can exist in two workspaces (one
  // copied from the other), and each run belongs to the one that fired it.
  const key = `${trigger}|${ws || ''}|${automationId}`;
  const q = tagTriggerQueue.get(key) || { id: automationId, trigger, ids: new Set<string>(), depth, source, ws };
  for (const id of ids) q.ids.add(id);
  q.depth = Math.max(q.depth, depth);
  tagTriggerQueue.set(key, q);
  void drainTagTriggers(key);
}

function fireTagTriggers(prev: Store, next: Store, depth: number, ws?: string): void {
  try {
    if (depth >= MAX_TAG_TRIGGER_DEPTH) return;
    const automations = readActions(next);
    for (const hit of tagTriggerHits(prev, next, automations)) {
      const source = hit.fired.map((t) => shortTagTrigger(t, next)).join(', ');
      queueTriggeredRun(hit.automationId, 'tag', hit.ids, depth + 1, source, ws);
    }
  } catch (e) {
    console.warn('[CRM] tag trigger check failed', e);
  }
}

/**
 * "Run another action" steps in a write: each names an action to run on one
 * contact. Read from the mutations rather than the store diff, because the
 * step changes nothing - so it fires even when the rest of the write was a
 * no-op.
 */
function fireRunActionSteps(mutations: Mutation[], store: Store, depth: number, ws?: string): void {
  try {
    if (depth >= MAX_TAG_TRIGGER_DEPTH) return;
    const byTarget = new Map<string, Set<string>>();
    for (const m of mutations) {
      if (m.op !== 'runAction') continue;
      let set = byTarget.get(m.automationId);
      if (!set) byTarget.set(m.automationId, (set = new Set()));
      set.add(m.conversationId);
    }
    if (!byTarget.size) return;
    const actions = new Set(readActions(store).map((a) => a.id));
    for (const [target, ids] of byTarget) {
      if (!actions.has(target)) continue; // deleted since the step was set up
      queueTriggeredRun(target, 'action', ids, depth + 1, 'another action', ws);
    }
  } catch (e) {
    console.warn('[CRM] run-action step failed', e);
  }
}

/**
 * A confirmed send to a contact: run every action with the "message sent"
 * trigger on them. `queuedBy` is the action whose message this was. It never
 * triggers itself, and a send queued by an action that ITSELF has this
 * trigger sets nothing else off, so two such actions that each send a message
 * can't message someone back and forth forever.
 */
async function fireMessageSentTriggers(threadId: string, queuedBy: string | undefined, manual = false, ws?: string): Promise<void> {
  try {
    // ws: whose send it was — a campaign's workspace, not whatever is open (F5).
    const target = ws || await getActiveWorkspaceId();
    const store = await loadStoreIn(target);
    const actions = readActions(store);
    if (queuedBy && actions.find((a) => a.id === queuedBy)?.onMessageSent) return;
    const targets = messageSentTargets(actions, queuedBy, manual);
    if (!targets.length) return;
    const id = store.conversations[threadId] ? threadId : buildThreadIndex(store).get(threadId.toLowerCase())?.id;
    if (!id) return;
    for (const a of targets) queueTriggeredRun(a.id, 'message', [id], 1, 'message sent', target);
  } catch (e) {
    console.warn('[CRM] message-sent trigger check failed', e);
  }
}

// A double Enter, or Enter and the send button together, reports one send
// twice. One trigger per contact within this window.
const MANUAL_SEND_DEDUPE_MS = 3000;
const lastManualSendAt = new Map<string, number>();

/** Messages the user typed and sent themselves in Messenger (markContacted with `manual`). */
function fireManualSendTriggers(mutations: Mutation[], ws?: string, before?: Store): void {
  const now = Date.now();
  for (const m of mutations) {
    if (m.op !== 'markContacted' || !m.manual || m.dryRun) continue;
    // A replayed send that is already on record (another tab got it in first)
    // has had its triggers fired once already.
    const had = before?.conversations[m.conversationId]?.lastContactedAt;
    if (m.at && had && had >= m.at) continue;
    if (now - (lastManualSendAt.get(m.conversationId) ?? 0) < MANUAL_SEND_DEDUPE_MS) continue;
    lastManualSendAt.set(m.conversationId, now);
    void fireMessageSentTriggers(m.conversationId, undefined, true, ws);
  }
}

/** Read-state changes: "message read" (unread → read) and "they replied" (→ responded) actions. */
function fireMessageReadTriggers(prev: Store, next: Store, ws?: string): void {
  try {
    const actions = readActions(next);
    const read = messageReadHits(prev, next, actions);
    for (const id of read.automationIds) queueTriggeredRun(id, 'read', read.ids, 1, 'message read', ws);
    const replied = repliedHits(prev, next, actions);
    for (const id of replied.automationIds) queueTriggeredRun(id, 'replied', replied.ids, 1, 'they replied', ws);
  } catch (e) {
    console.warn('[CRM] message-read trigger check failed', e);
  }
}

/**
 * Run one triggered action on everyone queued for it, one run at a time. A
 * bulk edit tags people in chunks, so contacts that arrive while a run is
 * going wait and go in the next run rather than being dropped.
 */
async function drainTagTriggers(key: string): Promise<void> {
  if (tagTriggerDraining.has(key)) return;
  tagTriggerDraining.add(key);
  try {
    let busyRetries = 0;
    while (tagTriggerQueue.has(key)) {
      const id = tagTriggerQueue.get(key)!.id;
      // Already running (Run now, or a run from before): wait for it.
      if (runningSearchIds.has(id)) {
        if (++busyRetries > 200) break;
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      const q = tagTriggerQueue.get(key)!;
      tagTriggerQueue.delete(key);
      await new Promise<void>((resolve) => {
        void startAutomation(id, q.trigger, {
          ids: [...q.ids],
          triggerDepth: q.depth,
          source: q.source,
          ...(q.ws ? { workspace: q.ws } : {}),
          onJob: (job) => { void job.finally(() => resolve()); },
        }).then((res) => {
          if (!res.success) {
            console.info('[CRM] tag-triggered automation did not run:', res.error);
            resolve();
          }
        }, () => resolve());
      });
    }
  } finally {
    tagTriggerDraining.delete(key);
  }
}

// ---- webhooks ----
//
// Fired from the background because it is the only context with the host
// permissions to reach an arbitrary endpoint, and the only one that sees every
// write. See webhooks.ts for the delivery contract (best-effort, one attempt).

/**
 * Dispatch one event to every webhook subscribed to it.
 *
 * Never rejects, and never blocks anything: a webhook is an outbound courtesy,
 * so a dead endpoint must not be able to fail a save or stall the send queue.
 * The outcome is written back onto the webhook so Settings can show it — under
 * the store lock, since that write is a store write like any other.
 */
type DeliveryRecord = { id: string; delivery: WebhookConfig['lastDelivery'] };

async function dispatchWebhook(
  event: WebhookEvent,
  data: Record<string, unknown>,
  hooks?: WebhookConfig[],
  // When provided, the receipts are pushed here instead of being written
  // immediately — the caller is dispatching a batch and will record once.
  collect?: DeliveryRecord[],
  // Whose webhooks these are. Campaign and message events belong to the
  // CAMPAIGN's workspace, which needn't be the open one: a Personal campaign
  // sending while a team is open must not post Personal contacts to the
  // team's shared endpoint, nor skip its own (F1). Absent = the open one.
  ws?: string,
): Promise<void> {
  try {
    const hookWs = ws || await getActiveWorkspaceId();
    const hookStore = await loadStoreIn(hookWs);
    // Held (teammate-changed, not approved here) webhooks don't fire (A1).
    const subscribers = subscribersOf(trustedWebhooks(await readTrustState(), hookWs, hookStore, hooks ?? readWebhooks(hookStore)), event);
    if (subscribers.length === 0) return;

    const results = await Promise.all(
      subscribers.map(async (hook) => ({ id: hook.id, delivery: await deliver(hook, buildPayload(hook, event, data)) }))
    );

    if (collect) collect.push(...results);
    else await recordDeliveries(results, ws);
  } catch (e) {
    console.warn('[CRM] webhook dispatch failed', e);
  }
}

// ---- quick action: "Send to webhook" ----

/** POSTs in flight at once for one press — enough to be quick, not enough to look like a flood. */
const PRESET_WEBHOOK_CONCURRENCY = 4;
/** Contacts per history write, so a long bulk run that's cut short still has what it did logged. */
const PRESET_WEBHOOK_LOG_CHUNK = 20;

interface PresetWebhookResult {
  success: boolean;
  sent: number;
  failed: number;
  /** The commonest failure reason, for the one-line notice. */
  error?: string;
}

/**
 * POST each contact to `url`, one request per contact, and log every outcome in
 * that contact's history.
 *
 * Built to fail gracefully, because a bulk press can be hundreds of contacts
 * and the endpoint is whatever the user typed: it never throws, one contact's
 * failure never stops the others, a bad URL is logged against every contact
 * rather than refused silently, and logging failures are swallowed — the POSTs
 * have already happened and must not be reported as failed because the
 * bookkeeping hiccupped.
 */
async function sendPresetWebhook(url: string, presetLabel: string, conversationIds: string[], batch = false, ws?: string): Promise<PresetWebhookResult> {
  const result: PresetWebhookResult = { success: true, sent: 0, failed: 0 };
  const reasons = new Map<string, number>();
  try {
    // ws: an automation run's workspace (see AutomationRunOptions.workspace).
    const store = ws ? await loadStoreIn(ws) : await loadStore();
    const contacts = conversationIds.map((id) => store.conversations[id]).filter((c): c is Conversation => !!c);
    const invalid = isValidWebhookUrl(url);
    const hook = presetHook(url, presetLabel);

    // "One request for all": a single POST with every contact, its one outcome
    // logged on each of them. Counted per contact so the notices read the same.
    if (batch) {
      if (contacts.length === 0) return result;
      let delivery: WebhookDelivery;
      try {
        delivery = invalid
          ? { at: Date.now(), ok: false, error: invalid }
          : await deliver(hook, buildBatchPresetPayload(hook, presetLabel, contacts.map((c) => contactSummary(c, store))));
      } catch (e) {
        delivery = { at: Date.now(), ok: false, error: String(e) };
      }
      const why = delivery.ok ? undefined : (invalid ? 'bad URL' : webhookFailureArg(delivery));
      if (delivery.ok) result.sent = contacts.length;
      else { result.failed = contacts.length; result.error = why; }
      const arg = delivery.ok ? (delivery.status ? String(delivery.status) : undefined) : why;
      for (let start = 0; start < contacts.length; start += PRESET_WEBHOOK_LOG_CHUNK) {
        const logs: Mutation[] = contacts.slice(start, start + PRESET_WEBHOOK_LOG_CHUNK).map((conv): Mutation => ({
          op: 'logWebhook', conversationId: conv.id, ok: delivery.ok, at: delivery.at, arg,
        }));
        try { await (ws ? mutateStoreIn(ws, logs) : mutateStore(logs)); } catch (e) { console.warn('[CRM] could not log webhook results', e); }
      }
      console.info(`[CRM] Preset "${presetLabel}" batch webhook (${contacts.length} contacts): ${delivery.ok ? 'sent' : `failed (${why})`}`);
      return result;
    }

    for (let start = 0; start < contacts.length; start += PRESET_WEBHOOK_LOG_CHUNK) {
      const chunk = contacts.slice(start, start + PRESET_WEBHOOK_LOG_CHUNK);
      const logs: Mutation[] = [];
      let next = 0;
      const worker = async () => {
        while (next < chunk.length) {
          const conv = chunk[next++];
          let delivery: WebhookDelivery;
          try {
            delivery = invalid
              ? { at: Date.now(), ok: false, error: invalid }
              : await deliver(hook, buildPresetPayload(hook, presetLabel, contactSummary(conv, store)));
          } catch (e) {
            delivery = { at: Date.now(), ok: false, error: String(e) };
          }
          if (delivery.ok) result.sent++;
          else {
            result.failed++;
            const why = invalid ? 'bad URL' : webhookFailureArg(delivery);
            reasons.set(why, (reasons.get(why) || 0) + 1);
          }
          logs.push({
            op: 'logWebhook',
            conversationId: conv.id,
            ok: delivery.ok,
            at: delivery.at,
            arg: delivery.ok ? (delivery.status ? String(delivery.status) : undefined) : (invalid ? 'bad URL' : webhookFailureArg(delivery)),
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(PRESET_WEBHOOK_CONCURRENCY, chunk.length) }, worker));
      try { await (ws ? mutateStoreIn(ws, logs) : mutateStore(logs)); } catch (e) { console.warn('[CRM] could not log webhook results', e); }
    }
  } catch (e) {
    console.warn('[CRM] preset webhook run failed', e);
    result.success = false;
    reasons.set(String(e), 1);
  }
  const top = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0];
  if (top) result.error = top[0];
  console.info(`[CRM] Preset "${presetLabel}" webhook: ${result.sent} sent, ${result.failed} failed`);
  return result;
}

/**
 * Persist the last-delivery result for each webhook that just fired.
 *
 * Takes a whole batch, because this is a store write and therefore (with Drive
 * on) a sync: recording one receipt per event would mean a CSV import of 500
 * contacts costing 500 writes purely in bookkeeping about the webhook. Within
 * a batch only the LAST receipt per webhook is kept — that's what the field
 * means, and it's the one the user is shown.
 */
async function recordDeliveries(results: DeliveryRecord[], ws?: string): Promise<void> {
  if (results.length === 0) return;
  let pushTeam: string | null = null;
  await withStoreLock(async () => {
    // The receipt goes on the webhook that fired, in ITS workspace (see
    // dispatchWebhook's `ws`), resolved inside the lock so a switch can't move it.
    const active = await getActiveWorkspaceId();
    const target = ws || active;
    if (target !== active && !(await writableTarget(target, ''))) return;
    const store = await loadStoreIn(target);
    const hooks = readWebhooks(store);
    let touched = false;
    const next = hooks.map((h) => {
      // Last write wins within the batch.
      const hit = [...results].reverse().find((r) => r.id === h.id);
      if (!hit || !hit.delivery) return h;
      touched = true;
      return { ...h, lastDelivery: hit.delivery };
    });
    if (!touched) return;
    // Written straight into settings rather than through a mutation, because a
    // delivery receipt is bookkeeping about the webhook itself — it must never
    // look like CRM activity and re-enter diffContactEvents. It also must not
    // read as an EDIT to the webhook: writeWebhooks leaves the revision alone
    // for a change that is only `lastDelivery`, so this machine's receipt can't
    // outrank a configuration change made on another one.
    await saveStoreIn(target, { ...store, settings: writeWebhooks(store.settings, next) });
    if (target !== active && isTeamWorkspace(target)) pushTeam = target;
  });
  if (pushTeam) void teamService.syncTeam(pushTeam);
}

/**
 * How many events one write may produce. A CSV import of a few thousand rows
 * is one store write and one diff, and dispatching all of it — sequentially,
 * each with a 10s timeout — could run for hours against a slow endpoint while
 * the user has long since moved on.
 *
 * So a bulk change is reported as its first `MAX_EVENTS_PER_WRITE` events and
 * then stops. That is a deliberate limitation of a best-effort notification
 * channel rather than a bug: an endpoint that needs the whole import should
 * reconcile against an export (this is exactly the case docs/WEBHOOKS.md tells
 * receivers not to rely on webhooks for).
 */
const MAX_EVENTS_PER_WRITE = 50;

/** Diff two store snapshots and fire whatever the change amounts to. */
async function fireContactWebhooks(prev: Store, next: Store, ws?: string): Promise<void> {
  try {
    const hooks = readWebhooks(next);
    if (hooks.length === 0) return;
    const events: PendingEvent[] = diffContactEvents(prev, next);
    if (events.length === 0) return;

    if (events.length > MAX_EVENTS_PER_WRITE) {
      console.warn(
        `[CRM] ${events.length} webhook events from one write — sending the first ${MAX_EVENTS_PER_WRITE} and dropping the rest.`,
      );
    }

    // Sequential rather than parallel: firing a hundred requests simultaneously
    // at one endpoint is a self-inflicted flood the receiver will rate-limit us
    // for. Receipts are collected and written once at the end.
    const receipts: DeliveryRecord[] = [];
    for (const e of events.slice(0, MAX_EVENTS_PER_WRITE)) {
      await dispatchWebhook(e.event, e.data, hooks, receipts);
    }
    await recordDeliveries(receipts, ws);
  } catch (e) {
    console.warn('[CRM] webhook diff failed', e);
  }
}

// ---- sender tab bookkeeping (survives SW restarts) ----

function getStoredSenderTab(): Promise<number | null> {
  return new Promise((resolve) => {
    chrome.storage.local.get(SENDER_TAB_KEY, (res) => {
      if (chrome.runtime.lastError) { resolve(null); return; }
      const id = res?.[SENDER_TAB_KEY];
      resolve(typeof id === 'number' ? id : null);
    });
  });
}

function setStoredSenderTab(tabId: number | null): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [SENDER_TAB_KEY]: tabId }, () => { void chrome.runtime.lastError; resolve(); });
  });
}

function getTab(tabId: number): Promise<chrome.tabs.Tab | null> {
  return new Promise((resolve) => {
    try {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError || !tab) { resolve(null); return; }
        resolve(tab);
      });
    } catch { resolve(null); }
  });
}

// Tabs opened by an "Open the CRM panel" step, waiting for their content
// script to claim the panel (panelOpen.ts). Session storage: it outlives a
// sleeping worker but not the browser, which is all a two-minute window needs.
// Updates are chained so two presses close together can't drop each other's tabs.
let panelPendingChain: Promise<void> = Promise.resolve();
function updatePanelPending(fn: (cur: PendingPanelOpens | undefined) => PendingPanelOpens): Promise<void> {
  const area = chrome.storage.session ?? chrome.storage.local;
  panelPendingChain = panelPendingChain.then(() => new Promise<void>((resolve) => {
    try {
      area.get(PANEL_PENDING_KEY, (got) => {
        void chrome.runtime.lastError;
        const next = fn(got?.[PANEL_PENDING_KEY] as PendingPanelOpens | undefined);
        area.set({ [PANEL_PENDING_KEY]: next }, () => { void chrome.runtime.lastError; resolve(); });
      });
    } catch { resolve(); }
  }));
  return panelPendingChain;
}

function createTab(url: string): Promise<chrome.tabs.Tab | null> {
  return new Promise((resolve) => {
    try {
      chrome.tabs.create({ url, active: true }, (tab) => {
        if (chrome.runtime.lastError || !tab) { resolve(null); return; }
        resolve(tab);
      });
    } catch { resolve(null); }
  });
}

// Opens the sender tab in its own dedicated, unfocused window — a "pop-under"
// rather than a popup. The tab is still `active` *within that window* (so
// Facebook doesn't throttle its timers; see ensureSenderTab), but the window
// itself is created with focused:false so it never steals the user's
// keyboard focus or interrupts whatever they're currently doing.
//
// Messenger's layout collapses the composer (and other UI), which breaks
// typing/sending, once the window drops below roughly this size. Never let a
// sender window get (or stay) smaller than this.
const MIN_SENDER_WIDTH = 1024;
const MIN_SENDER_HEIGHT = 768;

// This must be a regular ("normal") window at a normal browser size, not the
// chromeless "popup" window type — Messenger's layout collapses the composer
// (and other UI) below certain width/type breakpoints, which broke typing.
function createSenderWindow(url: string): Promise<chrome.windows.Window | null> {
  return new Promise((resolve) => {
    try {
      chrome.windows.create(
        { url, focused: false, type: 'normal', width: 1280, height: 900 },
        (win) => {
          if (chrome.runtime.lastError || !win) { resolve(null); return; }
          resolve(win);
        }
      );
    } catch { resolve(null); }
  });
}

// Bring a window out of a minimized state without giving it OS focus (omitting
// `focused` leaves the current focus untouched).
function unminimizeWindow(windowId: number): Promise<void> {
  return new Promise((resolve) => {
    try { chrome.windows.update(windowId, { state: 'normal' }, () => { void chrome.runtime.lastError; resolve(); }); }
    catch { resolve(); }
  });
}

// The sender window is reused across sends rather than recreated, so it can
// end up smaller than our minimum (e.g. someone drags/resizes it, or the OS
// restores it undersized) and stay that way indefinitely. Check and restore
// it on every reuse rather than only at creation time.
function ensureSenderWindowSize(windowId: number): Promise<void> {
  return new Promise((resolve) => {
    try {
      chrome.windows.get(windowId, (win) => {
        if (chrome.runtime.lastError || !win) { resolve(); return; }
        const width = Math.max(win.width ?? 0, MIN_SENDER_WIDTH);
        const height = Math.max(win.height ?? 0, MIN_SENDER_HEIGHT);
        if (width === win.width && height === win.height) { resolve(); return; }
        chrome.windows.update(windowId, { width, height }, () => { void chrome.runtime.lastError; resolve(); });
      });
    } catch { resolve(); }
  });
}

function updateTab(tabId: number, props: chrome.tabs.UpdateProperties): Promise<chrome.tabs.Tab | null> {
  return new Promise((resolve) => {
    try {
      chrome.tabs.update(tabId, props, (tab) => {
        if (chrome.runtime.lastError || !tab) { resolve(null); return; }
        resolve(tab);
      });
    } catch { resolve(null); }
  });
}

async function waitForTabComplete(tabId: number, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tab = await getTab(tabId);
    if (!tab) return false;
    if (tab.status === 'complete') return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}

function sendToTab<T = any>(tabId: number, message: unknown): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, (res) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(res as T);
      });
    } catch { resolve(null); }
  });
}

// Like sendToTab, but over a long-lived Port. A send-and-validate cycle can
// run 30s+ (composer/confirmation polling in the content script), which
// regularly outlives a plain sendMessage round trip once this MV3 service
// worker's idle timer fires mid-wait — the callback then errors out with
// "message port closed" and we'd wrongly report the send as failed. An open
// Port counts as activity and keeps the worker alive for as long as it's
// connected, so use one for anything that can run long. timeoutMs is a
// backstop in case the content script never responds (e.g. tab closed).
function sendViaPort<T = any>(tabId: number, message: unknown, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    let port: chrome.runtime.Port;
    const finish = (val: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { port?.disconnect(); } catch { /* ignore */ }
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      port = chrome.tabs.connect(tabId, { name: 'crm-send' });
    } catch {
      clearTimeout(timer);
      resolve(null);
      return;
    }
    port.onMessage.addListener((res) => finish(res as T));
    port.onDisconnect.addListener(() => { void chrome.runtime.lastError; finish(null); });
    try {
      port.postMessage(message);
    } catch {
      finish(null);
    }
  });
}

// PING the content script until it answers and reports it's on the kind of page
// we navigated it to — a Messenger thread for a send, a profile page for the
// recovery path. Keeps the worker alive (tab messaging resets the idle timer)
// while the SPA finishes rendering.
async function waitForContentReady(tabId: number, log: string[], expect: 'messages' | 'profile' | 'list' = 'messages'): Promise<boolean> {
  const deadline = Date.now() + 25_000;
  for (;;) {
    const res = await sendToTab<{ pong?: boolean; ready?: boolean; onProfile?: boolean; threadId?: string | null }>(tabId, { type: 'CRM_PING' });
    if (res?.pong) {
      // Older content builds don't report onProfile at all; treat a plain pong
      // on the profile path as good enough rather than stalling for 25s.
      //
      // 'list' asks only that the content script is alive. The read scan runs
      // on the ordinary feed and opens the chat dropdown itself, so there is no
      // page-shape test to make here — isMessagesPage() is false on the feed by
      // design, and requiring it would stall every scan for the full 25s.
      const ready = expect === 'list' ? true
        : expect === 'messages' ? !!res.ready
        : res.onProfile !== false;
      if (ready) {
        // Don't hard-require thread match here (FB sometimes lags updating the
        // path); the content script re-checks before sending. Just log it.
        log.push(`content ready on ${expect} (tabThread=${res.threadId || 'none'})`);
        return true;
      }
    }
    if (Date.now() >= deadline) {
      log.push(`content script not ready (${expect}) within 25s`);
      return false;
    }
    await new Promise((r) => setTimeout(r, 700));
  }
}

// Ensure a single reusable "sender" tab is open and pointed at chatUrl, kept as
// the active tab *within its own dedicated window*. Tab-foreground matters:
// Facebook throttles timers in background tabs, which would break the content
// script's validation polling. Window-foreground does NOT matter for that (page
// visibility only cares about the tab's position within its window, not OS
// focus), so we deliberately never steal OS focus — the sender window opens
// and stays as a pop-under, behind whatever the user is currently doing.
async function ensureSenderTab(chatUrl: string, log: string[]): Promise<number | null> {
  let tabId = await getStoredSenderTab();
  let tab = tabId != null ? await getTab(tabId) : null;

  if (!tab) {
    log.push('creating new sender window');
    const win = await createSenderWindow(chatUrl);
    tab = win?.tabs?.[0] ?? null;
    if (!tab || tab.id == null) { log.push('failed to create sender window'); return null; }
    tabId = tab.id;
    await setStoredSenderTab(tabId);
  } else {
    log.push(`reusing sender tab ${tabId}`);
    await updateTab(tabId!, { url: chatUrl, active: true });
    if (tab.windowId != null) {
      await unminimizeWindow(tab.windowId);
      await ensureSenderWindowSize(tab.windowId);
    }
  }

  const ok = await waitForTabComplete(tabId!);
  log.push(`tab load complete=${ok}`);
  if (!ok) return null;
  // Small settle so the SPA mounts the thread view before we PING.
  await new Promise((r) => setTimeout(r, 800));
  return tabId!;
}

interface SendResult { ok: boolean; error?: string; failureKind?: SendFailureKind; deliveryStatus?: string; sentAs?: SentAs; log: string[] }

// The chat URL to navigate to for a recipient. A campaign snapshots each
// recipient's chatUrl at creation time, but a contact's Facebook profile/chat
// URL can change (or was wrong to begin with) and the user may have corrected
// it in the dashboard since. The CRM store is the source of truth, so always
// prefer the contact's CURRENT chatUrl and fall back to the snapshot only when
// the contact is gone. This is what makes a retry pick up an edited URL.
async function resolveChatUrl(r: Campaign['recipients'][number], log: string[], ws?: string): Promise<string | undefined> {
  try {
    // ws: the campaign's workspace — its copy of the contact, not the open one's (F6).
    const store = ws ? await loadStoreIn(ws) : await loadStore();
    const conv = store.conversations[r.threadId];
    if (conv?.chatUrl) {
      if (conv.chatUrl !== r.chatUrl) {
        log.push(`using contact's current chat URL ${conv.chatUrl} (recipient snapshot was ${r.chatUrl || 'none'})`);
      }
      return conv.chatUrl;
    }
  } catch (e) {
    log.push(`could not read current contact URL, using snapshot: ${String(e)}`);
  }
  return r.chatUrl;
}

// The contact's Facebook PROFILE url, which is what the recovery path needs.
// A profile outlives the thread link: whatever Messenger has done to the
// conversation's id, the profile page still carries the account's real fbid and
// still offers a Message button wired to the live conversation.
//
// Preference order is most-explicit-first. The final fallback exploits the fact
// that a 1:1 thread id IS the other person's account id (see csv.ts), so a
// contact captured from Messenger — which has no stored profile URL — can still
// be turned into one.
async function resolveProfileUrl(r: Campaign['recipients'][number], log: string[], ws?: string): Promise<string | null> {
  let conv: Store['conversations'][string] | undefined;
  try {
    const store = ws ? await loadStoreIn(ws) : await loadStore();
    conv = store.conversations[r.threadId];
  } catch (e) {
    log.push(`could not read contact for profile lookup: ${String(e)}`);
  }
  if (conv?.profileUrl) return conv.profileUrl;
  if (conv?.fbUserId) return `https://www.facebook.com/profile.php?id=${conv.fbUserId}`;
  if (conv?.fbUsername) return `https://www.facebook.com/${conv.fbUsername}`;

  const seg = (conv?.resolvedThreadId || r.threadId || '').trim();
  if (!seg) return null;
  return /^\d+$/.test(seg)
    ? `https://www.facebook.com/profile.php?id=${seg}`
    : `https://www.facebook.com/${seg}`;
}

// Persist the thread id the profile page reported, so later sends (and the
// dashboard's chat links) go straight to the URL that works. The store key
// stays as the originally captured id — re-keying it would orphan every
// campaign recipient that references it.
async function recordResolvedThread(requestedThreadId: string, resolvedThreadId: string, chatUrl: string, log: string[], ws?: string): Promise<void> {
  if (!resolvedThreadId || resolvedThreadId === requestedThreadId) return;
  try {
    const edit: Mutation[] = [{ op: 'setResolvedThread', conversationId: requestedThreadId, threadId: resolvedThreadId, chatUrl }];
    const res = ws ? await mutateStoreIn(ws, edit) : await mutateStore(edit);
    if (res.changed) log.push(`saved resolved thread id ${requestedThreadId} → ${resolvedThreadId}`);
  } catch (e) {
    log.push(`could not save resolved thread id: ${String(e)}`);
  }
}

// Save a chat URL a send just proved, so the next send goes straight there.
async function recordChatUrl(conversationId: string, chatUrl: string, log: string[], ws?: string): Promise<void> {
  try {
    const edit: Mutation[] = [{ op: 'setChatUrl', conversationId, chatUrl }];
    const res = ws ? await mutateStoreIn(ws, edit) : await mutateStore(edit);
    if (res.changed) log.push(`saved working chat URL ${chatUrl}`);
  } catch (e) {
    log.push(`could not save chat URL: ${String(e)}`);
  }
}

// Outcome of one attempt, minus the log — every step here appends to a single
// shared log array instead, so the diagnostics stay in chronological order
// across the first attempt and both recovery paths.
//
// `deliveryStatus` is only set once the message's bubble appeared in the
// thread — i.e. Messenger took it. See postedUnconfirmed.
interface Attempt { ok: boolean; error?: string; failureKind?: SendFailureKind; deliveryStatus?: string; sentAs?: SentAs }

const POSTED_UNCONFIRMED_NOTE = 'message was posted but Facebook never showed a status — not retried, to avoid sending it twice';

// How a retry decides an already-present copy of the message counts as
// delivered; see the DupGuard comment in content.ts. Only the retries pass one.
type DupGuard = 'sent-only' | 'not-failed';

// Campaign-level conditions on whether a send is allowed to happen at all, as
// opposed to how it is performed. Threaded down to the content script, which is
// the only place that can see the conversation and answer them.
// logTo: the campaign's workspace — the content script hands the "sent" log
// back to logCampaignSend for it instead of writing into the open workspace.
interface SendGate { skipIfUnread?: boolean; holdIfTheirTurn?: boolean; requireSender?: SenderRequirement; logTo?: string }

// The campaign's own "Send as" choice (Campaign.sendAs), as the content
// script's sender check wants it.
function senderRequirementFor(c: Pick<Campaign, 'sendAs' | 'sendAsPageId'>): SenderRequirement {
  const { mode, pageId } = campaignSendAs(c);
  return { requirePage: mode === 'page', pageId };
}

// A first attempt that read an explicit "Couldn't send" proves both that the
// message didn't go out AND that status reading works on this page, so the
// retry can insist on an explicit "Sent". Any other failure leaves us unable to
// tell delivered from unreadable, so the retry errs against double-messaging.
function dupGuardFor(first: Attempt): DupGuard {
  return first.failureKind === 'not-delivered' ? 'sent-only' : 'not-failed';
}

// How long one content-script send may take, end to end: finding the composer
// (12s), a Continue interstitial (15s), typing, bubble confirmation (18s) and
// then up to 60s for Facebook's verdict on a link message (see
// DELIVERY_STATUS_TIMEOUT_MS in content.ts). 120s no longer covered that.
const SEND_PORT_TIMEOUT_MS = 180_000;

// One send attempt against an already-open chat page.
async function attemptSend(tabId: number, r: Campaign['recipients'][number], dryRun: boolean, skipIfDelivered: DupGuard | undefined, log: string[], opts: SendGate = {}, reloaded = false): Promise<Attempt> {
  const res = await sendViaPort<SendResult>(tabId, {
    type: 'CRM_SEND_MESSAGE',
    payload: { threadId: r.threadId, message: r.renderedMessage, dryRun, skipIfDelivered, skipIfUnread: opts.skipIfUnread, holdIfTheirTurn: opts.holdIfTheirTurn, requireSender: opts.requireSender, logTo: opts.logTo },
  }, SEND_PORT_TIMEOUT_MS);
  if (!res) {
    log.push('send port closed without a response');
    // Usually the Continue interstitial: an account-id URL opens the
    // pre-encryption archive, and clicking Continue can be a full page load
    // into the live e2ee chat, which kills the script mid-request. The tab is
    // then sitting on the right conversation, so finish there — once, and with
    // a duplicate guard in case the script got as far as sending.
    if (!reloaded) {
      const url = (await getTab(tabId))?.url || '';
      if (/\/messages\/(e2ee\/)?t\//.test(url)) {
        log.push(`page reloaded into ${url} — sending there`);
        if (await waitForContentReady(tabId, log, 'messages')) {
          return attemptSend(tabId, r, dryRun, skipIfDelivered || 'not-failed', log, opts, true);
        }
      }
    }
    return { ok: false, error: 'No response from content script (tab closed or send timed out)' };
  }
  log.push(...(res.log || []));
  const out: Attempt = { ok: res.ok, error: res.error, failureKind: res.failureKind, deliveryStatus: res.deliveryStatus, sentAs: res.sentAs };
  if (dryRun || !postedUnconfirmed(out)) return out;

  // Posted, but no status within the wait. Reload the chat and read again
  // (nothing is typed). On 2026-10-27 all 12 of these were delivered, and a
  // fresh page shows their "Sent" at once. The chat the send ended on is the
  // one to reload: after a Continue click that is the encrypted chat, not the
  // URL we navigated to.
  const url = (await getTab(tabId))?.url || '';
  if (!/\/messages\/(e2ee\/)?t\//.test(url)) return out;
  log.push(`posted with no status — reloading ${url} to read it again`);
  const t = await ensureSenderTab(url, log);
  if (t == null) return out;
  const verdict = await checkDeliveryOnTab(t, r.renderedMessage, log);
  if (verdict === 'sent') log.push('delivery confirmed after reload');
  return afterReloadCheck(out, verdict);
}

// Facebook's verdict on a message already in the open chat, from the content
// script's read-only check. 'unknown' covers "not found" and "no status".
async function checkDeliveryOnTab(tabId: number, message: string, log: string[]): Promise<'sent' | 'failed' | 'unknown'> {
  if (!(await waitForContentReady(tabId, log, 'messages'))) return 'unknown';
  const res = await sendViaPort<{ ok: boolean; status?: string; log?: string[] }>(
    tabId,
    { type: 'CRM_CHECK_DELIVERY', payload: { message } },
    75_000
  );
  if (!res) {
    log.push('delivery check: no response from the page');
    return 'unknown';
  }
  log.push(...(res.log || []));
  return res.status === 'sent' || res.status === 'failed' ? res.status : 'unknown';
}

// Open the recipient's chat and check whether an interrupted send got through.
async function checkInterruptedSend(r: Campaign['recipients'][number], log: string[], ws?: string): Promise<'sent' | 'failed' | 'unknown'> {
  const chatUrl = await resolveChatUrl(r, log, ws);
  if (!chatUrl) return 'unknown';
  log.push(`checking whether the interrupted send arrived: ${chatUrl}`);
  const tabId = await ensureSenderTab(chatUrl, log);
  if (tabId == null) return 'unknown';
  return checkDeliveryOnTab(tabId, r.renderedMessage, log);
}

// ---- Recovery: repair the conversation link via the contact's profile ----
//
// A saved thread URL can stop resolving to the live conversation (Messenger
// re-keys threads, e2ee upgrades change the id). Facebook still accepts the
// message into the page — bubble renders, composer clears — and then marks it
// "Couldn't send", which is why these used to be recorded as successes.
//
// The profile page is the way back: it carries the account's canonical id, and
// its Message button opens a drawer on the current conversation whatever the
// stored id says. So we go there, take the id, retry the thread, and if that
// still won't send, send through the drawer instead. Both retries pass
// skipIfDelivered, so a message that did quietly go out is never sent twice.
async function recoverViaProfile(r: Campaign['recipients'][number], dryRun: boolean, guard: DupGuard, log: string[], opts: SendGate = {}): Promise<Attempt | null> {
  const profileUrl = await resolveProfileUrl(r, log, opts.logTo);
  if (!profileUrl) {
    log.push('recovery: no profile URL for this contact — cannot recover');
    return null;
  }

  log.push(`recovery: opening profile ${profileUrl}`);
  let tabId = await ensureSenderTab(profileUrl, log);
  if (tabId == null) return null;
  if (!(await waitForContentReady(tabId, log, 'profile'))) {
    log.push('recovery: profile page never became ready');
    return null;
  }

  const resolved = await sendViaPort<{ ok: boolean; threadId?: string; chatUrl?: string; error?: string; log?: string[] }>(
    tabId,
    { type: 'CRM_RESOLVE_PROFILE', payload: { threadId: r.threadId } },
    45_000
  );
  log.push(...(resolved?.log || []));

  // 1. A different, canonical thread id — retry the conversation at that URL.
  if (resolved?.ok && resolved.threadId && resolved.chatUrl && resolved.threadId !== r.threadId) {
    await recordResolvedThread(r.threadId, resolved.threadId, resolved.chatUrl, log, opts.logTo);
    log.push(`recovery: retrying on resolved thread ${resolved.threadId}`);
    tabId = await ensureSenderTab(resolved.chatUrl, log);
    if (tabId != null && (await waitForContentReady(tabId, log, 'messages'))) {
      const retry = await attemptSend(tabId, r, dryRun, guard, log, opts);
      if (retry.ok) return retry;
      if (postedUnconfirmed(retry)) {
        log.push(`recovery: ${POSTED_UNCONFIRMED_NOTE}`);
        return retry;
      }
      log.push(`recovery: resolved-thread retry failed (${retry.error || 'unknown'}) — falling back to the profile drawer`);
    }
  } else if (!resolved?.ok) {
    log.push(`recovery: could not resolve a thread id from the profile (${resolved?.error || 'no response'})`);
  } else {
    log.push('recovery: profile reports the same thread id — going straight to the drawer');
  }

  // 2. Drawer fallback: let Facebook open the conversation itself.
  log.push('recovery: opening the chat drawer from the profile');
  tabId = await ensureSenderTab(profileUrl, log);
  if (tabId == null) return null;
  if (!(await waitForContentReady(tabId, log, 'profile'))) {
    log.push('recovery: profile page never became ready for the drawer');
    return null;
  }
  const drawerTabId = tabId;
  const drawer = await sendViaPort<SendResult>(drawerTabId, {
    type: 'CRM_SEND_VIA_DRAWER',
    payload: { threadId: r.threadId, message: r.renderedMessage, dryRun, skipIfDelivered: guard, skipIfUnread: opts.skipIfUnread, holdIfTheirTurn: opts.holdIfTheirTurn, requireSender: opts.requireSender, logTo: opts.logTo },
  }, SEND_PORT_TIMEOUT_MS);
  if (drawer) log.push(...(drawer.log || []));

  // Some layouts answer the Message button with a navigation to the full
  // conversation instead of a docked drawer. That tears down the content script
  // mid-request (so the port dies, or it reports no composer) — but it also
  // lands us exactly where we wanted to be, on a thread URL Facebook chose
  // itself. Finish the send there.
  if (!drawer || (!drawer.ok && drawer.failureKind === 'no-composer')) {
    const tab = await getTab(drawerTabId);
    const url = tab?.url || '';
    if (/\/messages\/(e2ee\/)?t\//.test(url)) {
      log.push(`recovery: Message opened a full conversation (${url}) — sending there instead`);
      if (await waitForContentReady(drawerTabId, log, 'messages')) {
        return await attemptSend(drawerTabId, r, dryRun, guard, log, opts);
      }
    }
  }

  if (!drawer) {
    log.push('recovery: no response from the drawer send');
    return null;
  }
  return { ok: drawer.ok, error: drawer.error, failureKind: drawer.failureKind, deliveryStatus: drawer.deliveryStatus, sentAs: drawer.sentAs };
}

// A first attempt that ended in anything other than a confirmed "sent" gets the
// profile recovery — EXCEPT when there was no composer to type into at all
// ('no-composer', and 'unavailable', which is the diagnosed version of it).
// Those aren't link problems: the page told us plainly there's nowhere to type,
// and the profile can't change that.
function shouldRecover(a: Attempt): boolean {
  if (a.ok) return false;
  // 'unread' is a deliberate refusal, not a failure to reach the thread — the
  // send went nowhere BECAUSE we decided it shouldn't. Recovering it would open
  // the profile and send through the drawer, i.e. do the exact thing the option
  // was ticked to prevent.
  // 'wrong-sender' likewise: the profile can't change who you're logged in as.
  // 'their-turn' too: the chat was reached, and it said they're waiting on you.
  return a.failureKind !== 'no-composer' && a.failureKind !== 'unavailable' && a.failureKind !== 'unread'
    && a.failureKind !== 'wrong-sender' && a.failureKind !== 'their-turn';
}

async function sendToRecipient(r: Campaign['recipients'][number], dryRun: boolean, gate: SendGate = {}): Promise<SendResult> {
  const log: string[] = [];
  if (gate.requireSender) {
    log.push(gate.requireSender.requirePage
      ? `sender guard: only as a Page${gate.requireSender.pageId ? ` (${gate.requireSender.pageId})` : ''}`
      : 'sender guard: only as the personal profile');
  }
  const chatUrl = await resolveChatUrl(r, log, gate.logTo);
  if (!chatUrl) {
    return { ok: false, error: 'No saved chat URL for this contact', log: [...log, 'missing chatUrl — cannot navigate'] };
  }
  log.push(`navigating to ${chatUrl}`);

  let first: Attempt;
  const tabId = await ensureSenderTab(chatUrl, log);
  if (tabId == null) {
    first = { ok: false, error: 'Could not open/navigate sender tab' };
  } else if (!(await waitForContentReady(tabId, log, 'messages'))) {
    first = { ok: false, error: 'Content script not ready on the chat page' };
  } else {
    first = await attemptSend(tabId, r, dryRun, undefined, log, gate);
  }
  const sentAs = first.sentAs;
  if (first.ok) return { ok: true, sentAs, log };
  if (postedUnconfirmed(first)) {
    log.push(POSTED_UNCONFIRMED_NOTE);
    return { ok: false, error: 'Posted, but Facebook never showed it as sent — check the conversation', failureKind: 'unconfirmed', sentAs, log };
  }
  if (!shouldRecover(first)) return { ok: false, error: first.error, failureKind: first.failureKind, sentAs, log };

  // Cheapest repair first: the same id on the encrypted route. An e2ee thread
  // opened at /messages/t/<id> is an empty shell whose sends all come back
  // "Couldn't send" — exactly the not-delivered verdict — and saved URLs lost
  // their "e2ee/" segment for a long time (see threadUrl.ts). The profile
  // recovery below can't fix that: it rebuilds a classic URL too.
  log.push(`first attempt did not confirm as sent: ${first.error || 'unknown'}`);
  if (first.failureKind === 'not-delivered') {
    const e2eeUrl = e2eeVariantOf(chatUrl);
    if (e2eeUrl) {
      log.push(`e2ee retry: trying the encrypted route ${e2eeUrl}`);
      const t = await ensureSenderTab(e2eeUrl, log);
      if (t != null && (await waitForContentReady(t, log, 'messages'))) {
        // 'sent-only': the first attempt read an explicit "Couldn't send", so
        // only an explicit "Sent" copy here may count as already delivered.
        const retry = await attemptSend(t, r, dryRun, 'sent-only', log, gate);
        if (retry.ok) {
          await recordChatUrl(r.threadId, e2eeUrl, log, gate.logTo);
          return { ok: true, sentAs: retry.sentAs || sentAs, log };
        }
        if (postedUnconfirmed(retry)) {
          log.push(POSTED_UNCONFIRMED_NOTE);
          return { ok: false, error: 'Posted, but Facebook never showed it as sent — check the conversation', failureKind: 'unconfirmed', log };
        }
        log.push(`e2ee retry failed (${retry.error || 'unknown'}) — falling back to profile recovery`);
      }
    }
  }

  // Not confirmed sent. Try to repair the conversation link via the profile.
  const recovery = await recoverViaProfile(r, dryRun, dupGuardFor(first), log, gate);
  if (recovery?.ok) return { ok: true, sentAs: recovery.sentAs || sentAs, log };
  if (recovery && postedUnconfirmed(recovery)) {
    return { ok: false, error: 'Posted, but Facebook never showed it as sent — check the conversation', failureKind: 'unconfirmed', log };
  }

  // Recovery couldn't run, or ran and also failed — either way this is a real
  // failure now and is recorded as one, with the whole trail attached.
  return {
    ok: false,
    error: recovery?.error || first.error,
    failureKind: recovery?.failureKind || first.failureKind || 'unconfirmed',
    log,
  };
}

// ---- On-demand read-state scan ----
//
// "Of these 300 contacts, who has read my message?" — asked deliberately,
// rather than waiting for the passive sweep to happen past them.
//
// This owns the tab, the writes and the progress; the actual looking is
// scanReadStates in the content script, which scrolls Messenger's conversation
// LIST and never opens a thread. See the comment there for why that matters:
// opening a conversation marks it read on the user's own account and destroys
// the 'responded' flag the scan exists to report.
//
// Deliberately NOT gated on the sender lease (canSendFromThisMachine). That
// lease exists so two machines can't both be sending as one Facebook account.
// A scan sends nothing and changes nothing on Facebook's side, so there is
// nothing to serialize across machines. What it does share is this machine's
// sender WINDOW, which is why it interlocks with processTick below.

/** How long the content script may spend scrolling before giving up. */
const READ_SCAN_BUDGET_MS = 5 * 60_000;
/** Port timeout — the budget plus enough slack to return a partial report. */
const READ_SCAN_PORT_MS = READ_SCAN_BUDGET_MS + 60_000;
/** Don't start a scan if a queued send is due sooner than this. */
const READ_SCAN_SEND_CLEARANCE_MS = 30_000;

// Set for as long as a scan holds the sender window. processTick checks it and
// defers rather than navigating the tab out from under a scroll in progress.
let scanning = false;

function getReadScan(): Promise<ReadScanState> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(READ_SCAN_KEY, (res) => {
        if (chrome.runtime.lastError) { resolve(idleScan()); return; }
        resolve((res?.[READ_SCAN_KEY] as ReadScanState) || idleScan());
      });
    } catch { resolve(idleScan()); }
  });
}

function setReadScan(next: ReadScanState): Promise<void> {
  return new Promise((resolve) => {
    try { chrome.storage.local.set({ [READ_SCAN_KEY]: next }, () => { void chrome.runtime.lastError; resolve(); }); }
    catch { resolve(); }
  });
}

async function patchReadScan(patch: Partial<ReadScanState>): Promise<void> {
  await setReadScan({ ...(await getReadScan()), ...patch });
}

/**
 * The thread id to look for on Messenger's rows, for one contact.
 *
 * A contact's STORE KEY is whatever id was captured first, and is often not
 * the id Messenger puts in a row's href — it can be a vanity handle, a profile
 * id, or a legacy thread id that Facebook has since redirected. Rows carry the
 * numeric one, so that is what the scan asks about; the applier resolves it
 * back to whichever contact owns it via ownerIdFor, so the write still lands
 * on the right record.
 *
 * Returns null for a contact with no numeric id anywhere (isUnboundOrphan in
 * contacts.ts). Those are reported as unscannable up front rather than counted
 * as "not reached", which would suggest scrolling further would find them.
 */
function scanThreadIdFor(conv: Store['conversations'][string]): string | null {
  const aliases = threadAliases(conv);
  const numeric = aliases.find((a) => /^\d+$/.test(a));
  if (numeric) return numeric;
  return conv.resolvedThreadId ? conv.resolvedThreadId.toLowerCase() : null;
}

/**
 * Apply one scan's findings, in ops small enough that none is truncated.
 *
 * The pacing between chunks is a storage-quota measure (see chunkDelayMs), so
 * it is only paid by a chunk that actually WROTE something. A long scroll walks
 * past hundreds of conversations and most of them will be reporting the state
 * the CRM already had — mutateStore skips the save entirely for those, and
 * sleeping twelve seconds after a write that never happened would turn a
 * confirm-everything scan into a quarter of an hour of nothing.
 */
async function applyScanReport(report: ScanReport, ws?: string): Promise<void> {
  // ws: the workspace the reply check was started in. The scroll runs for
  // minutes; a switch meanwhile must not send the results to the other
  // workspace's copy of the same people.
  const target = ws || await getActiveWorkspaceId();
  const chunks = chunkObservations(report.observations, MAX_READ_STATE_WRITES);
  if (!chunks.length) return;
  const delay = chunkDelayMs(await isDriveEnabled());
  for (let i = 0; i < chunks.length; i++) {
    const res = await mutateStoreIn(target, [{ op: 'observeReadStates', observations: chunks[i] }]);
    if (res.changed && i < chunks.length - 1) await new Promise((r) => setTimeout(r, delay));
  }
}

/**
 * Why the sender window can't be lent to a scan right now, or null when it can.
 * The caller must already hold `scanning` — see the claim in startReadScan.
 *
 * The scan is the one that yields: it has no deadline and the queue's pacing
 * does.
 */
async function scanWindowBusy(): Promise<string | null> {
  if (processing) return 'A message is being sent right now. Try again in a moment.';
  const q = await loadQueue();
  if (q.inFlight) return 'A message is being sent right now. Try again in a moment.';
  if (q.nextSendAt && q.nextSendAt - Date.now() < READ_SCAN_SEND_CLEARANCE_MS && !q.paused) {
    return 'A queued message is about to send. Try again in a minute.';
  }
  return null;
}

async function startReadScan(conversationIds: string[], wsIn?: string): Promise<{ success: boolean; error?: string }> {
  if (scanning) {
    return { success: false, error: runningAutomationId ? 'An automation is running. Try again when it finishes.' : 'A reply check is already running.' };
  }

  // Claimed BEFORE the first await, not after the checks below.
  //
  // The scan drives the same window the campaign queue sends from, and every
  // check here is asynchronous — so a tick firing partway through would pass
  // the "is a send in flight?" test, start sending, and then have the scan
  // navigate its half-typed message away. Claiming first makes processTick
  // defer for as long as this is deciding; anything that decides not to run
  // has to hand the claim back, which is what `handedOff` and the finally do.
  scanning = true;
  let handedOff = false;
  try {
    if (!(await isSignedIn())) return { success: false, error: 'Sign in to check for replies.' };

    // The other side of the same race: a send that was already underway when
    // the claim landed.
    const busy = await scanWindowBusy();
    if (busy) return { success: false, error: busy };

    // Pinned now: the selection belongs to the workspace it was made in (the
    // dashboard says which), and its results go back there by name.
    const ws = wsIn || await getActiveWorkspaceId();
    const store = await loadStoreIn(ws);
    const targets = new Map<string, string>(); // thread id -> conversation key
    // Every id each contact answers to, asked-about id first, so a row under
    // any of them counts (see scanReadStates).
    const aliasGroups: string[][] = [];
    let unscannable = 0;
    for (const id of conversationIds) {
      const conv = store.conversations[id];
      if (!conv) continue;
      const threadId = scanThreadIdFor(conv);
      if (!threadId) { unscannable++; continue; }
      targets.set(threadId, id);
      aliasGroups.push([threadId, ...threadAliases(conv).filter((a) => a !== threadId)]);
    }

    if (!targets.size) {
      return { success: false, error: 'None of the selected contacts have a Messenger thread to check.' };
    }

    await setReadScan({
      running: true,
      phase: 'scanning',
      startedAt: Date.now(),
      total: targets.size,
      scanned: 0,
      rowsSeen: 0,
      unscannable,
    });

    // Deliberately not awaited: the scan runs for minutes and the dashboard
    // watches chrome.storage, not this response. Awaiting here would hold the
    // message channel open for the whole scroll. From this point the JOB owns
    // the claim and releases it when it finishes.
    handedOff = true;
    void runReadScan(Array.from(targets.keys()), aliasGroups, ws).finally(() => { scanning = false; });
    return { success: true };
  } catch (e) {
    return { success: false, error: String((e as Error)?.message || e) };
  } finally {
    // Every path that declined to run — a check that said no, or a throw —
    // hands the claim back here, so a refused scan can't wedge the send queue.
    if (!handedOff) scanning = false;
  }
}

async function runReadScan(threadIds: string[], aliasGroups: string[][] = [], ws?: string): Promise<void> {
  const log: string[] = [];
  try {
    // The ordinary feed, NOT a Messenger URL.
    //
    // Both `messenger.com/` and `facebook.com/messages/` redirect to
    // `/t/<most recent thread>` and open it — which would mark that thread read
    // on every scan, the exact harm this feature exists to avoid. The content
    // script opens the top-bar chat dropdown instead, which lists the same
    // conversations and opens none of them. See openChatDropdown in content.ts.
    const tabId = await ensureSenderTab('https://www.facebook.com/', log);
    if (tabId == null) throw new Error('Could not open a Facebook window.');
    if (!(await waitForContentReady(tabId, log, 'list'))) {
      throw new Error('Facebook did not finish loading.');
    }

    const report = await sendViaPort<ScanReport>(
      tabId,
      { type: 'CRM_SCAN_READ_STATES', payload: { threadIds, aliasGroups, budgetMs: READ_SCAN_BUDGET_MS } },
      READ_SCAN_PORT_MS
    );
    if (!report) throw new Error('The Messenger window stopped responding.');

    await patchReadScan({ phase: 'saving' });
    await applyScanReport(report, ws);

    const wanted = new Set(threadIds.map((t) => t.toLowerCase()));
    await patchReadScan({
      running: false,
      phase: undefined,
      finishedAt: Date.now(),
      scanned: report.judged.length + report.seenNoAnswer.length + (report.noUnread?.length ?? 0),
      rowsSeen: report.rowsSeen,
      source: report.source,
      tally: tally(report, wanted),
      error: undefined,
    });
  } catch (e) {
    console.warn('[CRM] read scan failed', e, log);
    await patchReadScan({ running: false, finishedAt: Date.now(), error: String((e as Error)?.message || e) });
  }
}

/**
 * Stop a running scan.
 *
 * Only raises a flag in the content script. The scan notices at its next
 * scroll, stops walking, and returns everything it has gathered so far — which
 * is then written and summarized like any other result. A partial answer is a
 * real answer, and throwing it away because the user got impatient would mean
 * re-scrolling the same rows next time.
 */
async function cancelReadScan(): Promise<{ success: boolean }> {
  const tabId = await getStoredSenderTab();
  if (tabId != null) await sendToTab(tabId, { type: 'CRM_CANCEL_READ_SCAN' });
  return { success: true };
}

/** Forget the last result, so it stops appearing every time the dashboard opens. */
async function dismissReadScan(): Promise<{ success: boolean }> {
  if (!scanning) await setReadScan(idleScan());
  return { success: true };
}

// ---- Automations ----
//
// Saved jobs from the dashboard's Automations section (automations.ts). The one
// kind so far walks Messenger's conversation list, finds every unread thread,
// and tags the contacts they belong to.
//
// It borrows the sender window exactly as the reply check does, and shares its
// claim: `scanning` is held for the whole run, so processTick defers, a reply
// check can't start on top of it, and neither can a second automation. Only the
// content-script half differs (scanUnreadThreads rather than scanReadStates).
//
// Scheduled runs happen on ONE machine — the one holding the sender lease — so
// two browsers signed into the same account don't each open a Facebook window
// every hour to apply the same tags. "Run now" works on any machine.

const AUTOMATION_ALARM = 'crm-automations';
/** How often the schedule is checked. Automations can't be set more often than every 15 minutes. */
const AUTOMATION_CHECK_MINUTES = 5;

/** The automation holding `scanning`, when it's an automation rather than a reply check. */
let runningAutomationId: string | null = null;

// Stop pressed on the running unread automation. Kept here as well as in the
// content script because the job can be stopped before the scan has started —
// while the Facebook window is still opening or loading — and the content
// script resets its own flag when a scan begins.
let automationStopRequested = false;
let automationStopSignal: { promise: Promise<'stopped'>; fire: () => void } = makeStopSignal();

function makeStopSignal(): { promise: Promise<'stopped'>; fire: () => void } {
  let fire = () => {};
  const promise = new Promise<'stopped'>((resolve) => { fire = () => resolve('stopped'); });
  return { promise, fire };
}

/** `work`, or 'stopped' as soon as Stop is pressed — whichever comes first. */
function unlessStopped<T>(work: Promise<T>): Promise<T | 'stopped'> {
  return Promise.race([work, automationStopSignal.promise]);
}

function ensureAutomationAlarm(): void {
  try {
    chrome.alarms?.get(AUTOMATION_ALARM, (existing) => {
      void chrome.runtime.lastError;
      if (existing) return;
      try {
        chrome.alarms?.create(AUTOMATION_ALARM, {
          delayInMinutes: AUTOMATION_CHECK_MINUTES,
          periodInMinutes: AUTOMATION_CHECK_MINUTES,
        });
      } catch (e) { console.warn('[CRM] alarms unavailable (automations):', e); }
    });
  } catch (e) { console.warn('[CRM] alarms unavailable (automations):', e); }
}

function getAutomationRuns(): Promise<AutomationRuns> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(AUTOMATION_RUNS_KEY, (res) => {
        if (chrome.runtime.lastError) { resolve({}); return; }
        const raw = res?.[AUTOMATION_RUNS_KEY];
        resolve(raw && typeof raw === 'object' ? (raw as AutomationRuns) : {});
      });
    } catch { resolve({}); }
  });
}

// Run records are one map in chrome.storage.local, and progress pings from the
// content script arrive while the job is also patching it — serialized, or a
// late progress write could put `running: true` back over a finished run.
let automationRunsLock: Promise<unknown> = Promise.resolve();

function patchAutomationRun(id: string, patch: Partial<AutomationRun> | AutomationRun, replace = false): Promise<void> {
  const run = automationRunsLock.then(async () => {
    const runs = await getAutomationRuns();
    const base = runs[id];
    if (!replace && !base) return;
    const next = replace ? (patch as AutomationRun) : { ...base, ...patch };
    await new Promise<void>((resolve) => {
      try { chrome.storage.local.set({ [AUTOMATION_RUNS_KEY]: { ...runs, [id]: next } }, () => { void chrome.runtime.lastError; resolve(); }); }
      catch { resolve(); }
    });
  });
  automationRunsLock = run.catch(() => { /* keep the chain alive */ });
  return run;
}

/**
 * Optional per-run changes, used by incoming webhooks (inbound.ts). Absent for
 * manual and scheduled runs, which behave exactly as before.
 */
interface AutomationRunOptions {
  /** Applied to the automation as loaded at run time (vars, dryRun). */
  transform?: (a: Automation) => Automation;
  /** Act on exactly these contacts instead of the automation's own source. */
  ids?: string[];
  /** Receives the job once it has started, so the caller can wait for it. */
  onJob?: (job: Promise<void>) => void;
  /** What started it, in the user's words (an incoming webhook's token label), for contact history. */
  source?: string;
  /** How `ids` were chosen (the "Run on…" search), for the campaign's record. */
  selection?: CampaignSourcePart;
  /** How many tag triggers deep this run is (see fireTagTriggers). Absent = 0. */
  triggerDepth?: number;
  /**
   * The workspace the run belongs to: the one open when it STARTED. Every
   * read and write of the run goes there by name, so switching workspace while
   * it runs (an unread scan scrolls for minutes) can't move its edits, or its
   * message campaign, onto the other workspace's copy of the same people (F3).
   * Set by startAutomation; callers leave it out.
   */
  workspace?: string;
}

/** How a run is written into each touched contact's history (history.ts, 'a' events). */
interface RunLogContext {
  trigger: AutomationRun['trigger'];
  source?: string;
  /** When the run's actions began. Events from then until the log is written are grouped under it. */
  startedAt: number;
  /** Log these contacts even if nothing changed for them (contacts a webhook named, contacts the run added). */
  alwaysLog?: string[];
  /** Passed to this run's writes, so tag triggers they set off know how deep they are. */
  triggerDepth?: number;
  /** The run's workspace (AutomationRunOptions.workspace). */
  workspace: string;
  /** How the run's contacts were chosen, for its message campaign's record. */
  chosenBy: CampaignSourcePart;
}

/** What chose a run's contacts, when no search did. */
const ACTION_TARGETS: Record<AutomationRun['trigger'], string> = {
  manual: 'Contacts chosen by hand',
  schedule: 'Contacts due on its schedule',
  webhook: 'Contacts named by an incoming webhook',
  tag: 'Contacts whose tags changed',
  message: 'Contacts who had just been sent a message',
  action: 'Contacts passed on by another action',
  read: 'Contacts who had just read your message',
  replied: 'Contacts who had just replied',
  birthday: 'Contacts whose birthday is today',
};

async function startAutomation(id: string, trigger: AutomationRun['trigger'], runOpts: AutomationRunOptions = {}): Promise<{ success: boolean; error?: string }> {
  // Pinned now: the run belongs to the workspace open when it was started.
  const ws = runOpts.workspace || await getActiveWorkspaceId();
  const opts: AutomationRunOptions = { ...runOpts, workspace: ws };
  // A saved-search automation is pure CRM work: no Facebook window, so it
  // neither needs nor takes the `scanning` claim, and can run alongside a
  // reply check or the send queue. Same for any run given explicit contacts.
  const wsStore = await loadStoreIn(ws);
  const peek = readActions(wsStore).find((a) => a.id === id);
  // Changed by a teammate and not approved on this computer: don't run (A1).
  if (peek && isHeld(await readTrustState(), ws, wsStore, 'action', id)) return { success: false, error: HELD_MESSAGE };
  if (peek?.kind === 'search' || opts.ids) return startSearchAutomation(id, trigger, opts);

  if (scanning) {
    return { success: false, error: runningAutomationId ? 'Another automation is already running.' : 'A reply check is running. Try again when it finishes.' };
  }

  // Claimed before the first await, for the reason spelled out in startReadScan.
  scanning = true;
  let handedOff = false;
  try {
    if (!(await isSignedIn())) return { success: false, error: 'Sign in to run automations.' };
    const busy = await scanWindowBusy();
    if (busy) return { success: false, error: busy };

    const store = await loadStoreIn(ws);
    const automation = readActions(store).find((a) => a.id === id);
    if (!automation) return { success: false, error: 'That automation no longer exists.' };
    const why = whyNotRunnable(automation, store);
    if (why) return { success: false, error: why };

    await patchAutomationRun(id, {
      automationId: id,
      running: true,
      phase: 'scanning',
      trigger,
      startedAt: Date.now(),
      rowsSeen: 0,
    }, true);

    handedOff = true;
    runningAutomationId = id;
    automationStopRequested = false;
    automationStopSignal = makeStopSignal();
    const job = runAutomationJob(automation, trigger, opts).finally(() => { scanning = false; runningAutomationId = null; });
    opts.onJob?.(job);
    void job;
    return { success: true };
  } catch (e) {
    return { success: false, error: String((e as Error)?.message || e) };
  } finally {
    if (!handedOff) scanning = false;
  }
}

/** Saved-search automations in flight. They don't hold `scanning`, so they're tracked here. */
const runningSearchIds = new Set<string>();

async function startSearchAutomation(id: string, trigger: AutomationRun['trigger'], opts: AutomationRunOptions = {}): Promise<{ success: boolean; error?: string }> {
  if (runningSearchIds.has(id)) return { success: false, error: 'This automation is already running.' };
  runningSearchIds.add(id);
  let handedOff = false;
  try {
    if (!(await isSignedIn())) return { success: false, error: 'Sign in to run automations.' };
    const store = await loadStoreIn(opts.workspace || await getActiveWorkspaceId());
    const automation = readActions(store).find((a) => a.id === id);
    if (!automation) return { success: false, error: 'That automation no longer exists.' };
    const why = whyNotRunnable(automation, store);
    if (why) return { success: false, error: why };

    await patchAutomationRun(id, {
      automationId: id, running: true, phase: 'saving', trigger, startedAt: Date.now(), rowsSeen: 0,
    }, true);
    handedOff = true;
    const job = runSearchAutomationJob(id, trigger, opts).finally(() => { runningSearchIds.delete(id); });
    opts.onJob?.(job);
    void job;
    return { success: true };
  } catch (e) {
    return { success: false, error: String((e as Error)?.message || e) };
  } finally {
    if (!handedOff) runningSearchIds.delete(id);
  }
}

async function runSearchAutomationJob(id: string, trigger: AutomationRun['trigger'], opts: AutomationRunOptions = {}): Promise<void> {
  try {
    const startedAt = Date.now();
    const ws = opts.workspace || await getActiveWorkspaceId();
    const store = await loadStoreIn(ws);
    const found = readActions(store).find((a) => a.id === id);
    if (!found) throw new Error('The automation was deleted while it was running.');
    const stored = withResolvedMessage(found, store);
    const automation = opts.transform ? opts.transform(stored) : stored;

    let ids = opts.ids;
    let chosenBy = opts.selection;
    if (!ids) {
      const search = automation.savedSearchId ? store.savedSearches[automation.savedSearchId] : undefined;
      if (!search) throw new Error('It has no saved search to run on. Use “Run on…” to choose who.');
      const problem = savedSearchProblem(search, store);
      if (problem) throw new Error(problem);
      ids = matchSavedSearch(search, store).map((c) => c.id);
      chosenBy = savedSearchPart(search, store);
    }
    chosenBy ??= { title: ACTION_TARGETS[trigger] + (trigger === 'webhook' && opts.source ? ` “${opts.source}”` : ''), criteria: [] };
    const result = await applyAutomationActions(automation, ids, {
      trigger, source: opts.source, startedAt, triggerDepth: opts.triggerDepth, workspace: ws, chosenBy,
      // Contacts a webhook named explicitly are logged even when nothing
      // changed, so "did my request reach them?" has an answer.
      ...(opts.ids ? { alwaysLog: ids } : {}),
    });
    await patchAutomationRun(id, {
      running: false, phase: undefined, finishedAt: Date.now(), matched: ids.length, error: undefined, ...result,
    });
  } catch (e) {
    console.warn('[CRM] automation failed', e);
    await patchAutomationRun(id, { running: false, phase: undefined, finishedAt: Date.now(), error: String((e as Error)?.message || e) });
  }
}

// Who each automation has messaged, per machine — the backstop to the campaign
// history (Campaign.automationId), which syncs but is trimmed to MAX_CAMPAIGNS.
const AUTOMATION_MESSAGED_KEY = 'facebook_crm_automation_messaged';
const MAX_MESSAGED_PER_AUTOMATION = 5000;

function getAutomationMessaged(): Promise<Record<string, string[]>> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(AUTOMATION_MESSAGED_KEY, (res) => {
        if (chrome.runtime.lastError) { resolve({}); return; }
        const raw = res?.[AUTOMATION_MESSAGED_KEY];
        resolve(raw && typeof raw === 'object' ? (raw as Record<string, string[]>) : {});
      });
    } catch { resolve({}); }
  });
}

async function noteAutomationMessaged(automationId: string, threadIds: string[]): Promise<void> {
  const all = await getAutomationMessaged();
  const next = Array.from(new Set([...(all[automationId] || []), ...threadIds])).slice(-MAX_MESSAGED_PER_AUTOMATION);
  await new Promise<void>((resolve) => {
    try { chrome.storage.local.set({ [AUTOMATION_MESSAGED_KEY]: { ...all, [automationId]: next } }, () => { void chrome.runtime.lastError; resolve(); }); }
    catch { resolve(); }
  });
}

/**
 * The part both sources share: run the automation's steps on these contacts
 * (paced, chunked writes), then — if it has a message — queue one campaign to
 * whichever of them should get it. Planned against a store loaded NOW, and
 * the message against the store AFTER the steps, so a step that deletes or
 * archives someone is respected.
 */
async function applyAutomationActions(automation: Automation, allIds: string[], ctx: RunLogContext): Promise<Partial<AutomationRun>> {
  // "Only run if...": everyone else is left out of the steps AND the message.
  let ids = allIds;
  if (automation.when || automation.steps.some((s) => s.when)) {
    const store = await loadStoreIn(ctx.workspace);
    // Checked again here: an unread scan takes minutes, long enough for a
    // field a condition uses to be deleted after the run was allowed to start.
    const problem = actionFilterProblem(automation, store);
    if (problem) throw new Error(problem);
    if (automation.when) ids = contactsPassingCondition(automation, allIds, store);
  }
  // Who this run touched, and the changes history has no event of its own for.
  // Written to each of them as one 'a' event at the end — in `finally`, so a
  // run that fails half-way still shows on the contacts it did reach.
  const touched = new Map<string, Set<AutomationChange>>();
  const touch = (id: string, changes: AutomationChange[] = []) => {
    let s = touched.get(id);
    if (!s) touched.set(id, (s = new Set()));
    for (const c of changes) s.add(c);
  };
  for (const id of ctx.alwaysLog || []) touch(id);
  let failed = false;
  try {
    const result = await applyAutomationActionsInner(automation, ids, touch, ctx.triggerDepth ?? 0, ctx.workspace, ctx.chosenBy);
    return automation.when ? { ...result, passed: ids.length } : result;
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    if (touched.size) {
      try {
        await mutateStoreIn(ctx.workspace, [{
          op: 'logAutomationRun',
          at: ctx.startedAt,
          run: {
            trigger: ctx.trigger,
            automationId: automation.id,
            durationMs: Date.now() - ctx.startedAt,
            ...(ctx.source ? { source: ctx.source } : {}),
            ...(failed ? { failed: true } : {}),
          },
          entries: [...touched].map(([conversationId, s]) => ({ conversationId, changes: [...s] })),
        }]);
      } catch (e) {
        // Bookkeeping: the actions have already happened.
        console.warn('[CRM] could not log the automation run in contact history', e);
      }
    }
  }
}

async function applyAutomationActionsInner(
  automation: Automation,
  ids: string[],
  touch: (id: string, changes?: AutomationChange[]) => void,
  triggerDepth = 0,
  ws = PERSONAL_WORKSPACE,
  chosenBy?: CampaignSourcePart,
): Promise<Partial<AutomationRun>> {
  const store = await loadStoreIn(ws);
  const plan = planActions(automation, ids, store);

  // "Send to webhook" steps, read from the same pre-edit snapshot as the
  // edits. Sent after them, unless the automation deletes — then before, so
  // the contacts still exist to be sent and logged. sendPresetWebhook never
  // throws, so a dead endpoint can't stop the run.
  const asPreset = { id: automation.id, label: automation.name, order: 0, createdAt: 0, steps: automation.steps };
  const hooks = webhookSendsFor(asPreset, ids.map((id) => store.conversations[id]).filter((c): c is Conversation => !!c), store);
  const hookTally = { sent: 0, failed: 0 };
  const sendHooks = async () => {
    for (const h of hooks) {
      const r = await sendPresetWebhook(h.url, automation.name, h.conversationIds, !!h.batch, ws);
      hookTally.sent += r.sent;
      hookTally.failed += r.failed;
      for (const id of h.conversationIds) touch(id);
    }
  };
  const deletesFirst = isDestructive(asPreset);
  if (deletesFirst) await sendHooks();

  const chunks: Array<{ start: number; mutations: Mutation[] }> = [];
  for (let i = 0; i < plan.groups.length; i += MAX_READ_STATE_WRITES) {
    chunks.push({ start: i, mutations: plan.groups.slice(i, i + MAX_READ_STATE_WRITES).flat() });
  }
  // Paced like the reply check's writes, and for the same storage-quota
  // reason — see chunkDelayMs.
  const delay = chunkDelayMs(await isDriveEnabled());
  for (let i = 0; i < chunks.length; i++) {
    const res = await mutateStoreIn(ws, chunks[i].mutations, { triggerDepth });
    for (let g = chunks[i].start; g < Math.min(chunks[i].start + MAX_READ_STATE_WRITES, plan.groups.length); g++) {
      touch(plan.groupIds[g], automationChangesOf(plan.groups[g]));
    }
    if (res.changed && i < chunks.length - 1) await new Promise((r) => setTimeout(r, delay));
  }
  if (!deletesFirst) await sendHooks();
  const out: Partial<AutomationRun> = { tagged: plan.changed, alreadyTagged: plan.unchanged };
  if (hooks.length) { out.webhookSent = hookTally.sent; out.webhookFailed = hookTally.failed; }

  const message = automation.message;
  if (message && message.template.trim()) {
    const after = await loadStoreIn(ws);
    const campaigns = await loadCampaigns();
    const history = messageHistory(automation.id, campaigns, (await getAutomationMessaged())[automation.id], ws);
    const { lastMessaged } = history;
    // A birthday greeting is once a YEAR, not once ever (birthdays.ts).
    const before = automation.onBirthday ? onceThisYear(history.before, lastMessaged) : history.before;
    const queued = new Set(pendingRecipientIndex(campaigns).keys());
    const mp = planMessage(message, fairOrder(message, ids, lastMessaged), after, before, queued);
    out.messaged = 0;
    out.messageSkipped = messageSkipped(mp);
    if (mp.recipients.length) {
      const res = await startCampaign({
        template: message.template,
        recipients: mp.recipients,
        dryRun: message.dryRun,
        skipIfUnread: message.skipIfUnread,
        sendAs: message.sendAs,
        sendAsPageId: message.sendAsPageId,
        automationId: automation.id,
        name: `${automation.name} (automation)`,
        workspace: ws,
        source: {
          parts: [{
            ...(chosenBy?.view ? { view: narrowView(chosenBy.view, automation.when, store) } : {}),
            title: `Action “${automation.name}”${chosenBy ? ` · ${chosenBy.title}` : ''}`,
            criteria: [
              ...(chosenBy?.criteria || []),
              ...(automation.when ? queryLines(automation.when, store, 'Only run if') : []),
              ...(message.oncePerContact ? ['Skipped anyone this action had already messaged'] : ['Whoever this action messaged longest ago went first']),
              ...(message.maxPerRun > 0 ? [`At most ${message.maxPerRun} messages per run`] : []),
            ],
            count: mp.recipients.length,
            matched: ids.length,
          }],
        },
      });
      if (!res.success) throw new Error(res.error || 'Could not queue the message.');
      out.messaged = mp.recipients.length;
      out.campaignId = res.campaignId;
      for (const r of mp.recipients) touch(r.threadId);
      await noteAutomationMessaged(automation.id, mp.recipients.map((r) => r.threadId));
    }
  }
  // "Enroll in flow" and "Send their next flow message" steps (tracker.ts): one
  // campaign per flow message, from the same pre-edit snapshot as the edits — which is also where
  // stepsFor recorded each send. Pressed buttons queue these themselves.
  const flowSteps = automation.steps.filter(isFlowSend);
  if (flowSteps.length) {
    const convs = ids.map((id) => store.conversations[id]).filter((c): c is Conversation => !!c);
    for (const send of campaignSendsFor({ ...asPreset, steps: flowSteps }, convs, store)) {
      if (!send.recipients.length) continue;
      const res = await startCampaign({
        template: send.template,
        recipients: send.recipients,
        dryRun: send.dryRun,
        skipIfUnread: false,
        sendAs: 'profile',
        automationId: automation.id,
        name: `${automation.name} — ${send.flowMessage || 'flow message'}`,
        workspace: ws,
        source: {
          parts: [{
            title: `Action “${automation.name}” · ${send.flowMessage || 'a conversation flow message'}`,
            criteria: ['Contacts this flow message was due to'],
            count: send.recipients.length,
            matched: ids.length,
          }],
        },
        skipAlreadyQueued: true,
      });
      if (!res.success) continue;
      out.messaged = (out.messaged || 0) + (res.queued ?? send.recipients.length);
      for (const r of send.recipients) touch(r.threadId);
    }
  }

  return out;
}

async function runAutomationJob(automation: Automation, trigger: AutomationRun['trigger'], opts: AutomationRunOptions = {}): Promise<void> {
  const transform = opts.transform;
  const log: string[] = [];
  const id = automation.id;
  try {
    // Stopped before the scan began: there is nothing found to apply, so finish
    // straight away rather than opening Messenger only to close it again.
    const finishStopped = () => patchAutomationRun(id, {
      running: false, phase: undefined, stopping: undefined, finishedAt: Date.now(),
      rowsSeen: 0, unreadFound: 0, cancelled: true, error: undefined,
    });

    // The feed, not a Messenger URL — see runReadScan for why.
    const tabId = await ensureSenderTab('https://www.facebook.com/', log);
    if (automationStopRequested) { await finishStopped(); return; }
    if (tabId == null) throw new Error('Could not open a Facebook window.');
    const ready = await unlessStopped(waitForContentReady(tabId, log, 'list'));
    if (ready === 'stopped' || automationStopRequested) { await finishStopped(); return; }
    if (!ready) throw new Error('Facebook did not finish loading.');
    if (automationStopRequested) { await finishStopped(); return; }

    const report = await sendViaPort<UnreadScanReport>(
      tabId,
      { type: 'CRM_SCAN_UNREAD_THREADS', payload: { depth: automation.depth, budgetMs: READ_SCAN_BUDGET_MS } },
      READ_SCAN_PORT_MS
    );
    if (!report || !Array.isArray(report.unread)) throw new Error('The Messenger window stopped responding.');
    // "Couldn't look" is not "nothing to find" — say so rather than recording a
    // confident zero.
    if (report.unreachable) throw new Error('Could not open Messenger’s conversation list in the background window.');

    await patchAutomationRun(id, { phase: 'saving', rowsSeen: report.rowsSeen, unreadFound: report.unread.length });

    // Planned against a store loaded NOW, not when the run started: the scroll
    // can take minutes, and in that time the automation may have been edited or
    // deleted, or contacts tagged by hand.
    const ws = opts.workspace || await getActiveWorkspaceId();
    const store = await loadStoreIn(ws);
    const found = readActions(store).find((a) => a.id === id);
    if (!found) throw new Error('The automation was deleted while it was running.');
    const stored = withResolvedMessage(found, store);
    const current = transform ? transform(stored) : stored;
    const resolved = resolveUnread(current, report.unread, store);

    // New contacts first, so the actions below can act on them too. Their
    // "Added to CRM" falls inside the run's window, so it's grouped under it.
    const actionsStartedAt = Date.now();
    for (let i = 0; i < resolved.creates.length; i += MAX_READ_STATE_WRITES) {
      await mutateStoreIn(ws, resolved.creates.slice(i, i + MAX_READ_STATE_WRITES));
    }
    const result = await applyAutomationActions(current, [...resolved.ownerIds, ...resolved.createdIds], {
      trigger, source: opts.source, startedAt: actionsStartedAt, alwaysLog: resolved.createdIds, workspace: ws,
      chosenBy: { title: 'Unread chats found on Messenger', criteria: [] },
    });

    await patchAutomationRun(id, {
      running: false,
      phase: undefined,
      stopping: undefined,
      finishedAt: Date.now(),
      rowsSeen: report.rowsSeen,
      unreadFound: report.unread.length,
      created: resolved.createdIds.length,
      notInCrm: resolved.notInCrm,
      exhausted: report.exhausted,
      cancelled: report.cancelled || automationStopRequested,
      error: undefined,
      ...result,
    });
  } catch (e) {
    console.warn('[CRM] automation failed', e, log);
    await patchAutomationRun(id, { running: false, phase: undefined, stopping: undefined, finishedAt: Date.now(), error: String((e as Error)?.message || e) });
  }
}

/**
 * Stop the running automation. Like cancelReadScan: the scan returns what it
 * has, and that is still applied. The run record says "Stopping…" at once, so
 * the dashboard reacts to the click rather than to the scan winding down.
 */
async function cancelAutomation(): Promise<{ success: boolean }> {
  const id = runningAutomationId;
  if (!id) return { success: true };
  automationStopRequested = true;
  automationStopSignal.fire();
  await patchAutomationRun(id, { stopping: true });
  const tabId = await getStoredSenderTab();
  // Not awaited: the scan's own port is busy, and the reply can lag behind it.
  if (tabId != null) {
    void sendToTab(tabId, { type: 'CRM_CANCEL_READ_SCAN' });
    // Once more shortly after, in case Stop landed just as the scan was
    // starting — starting a scan clears the content script's flag.
    setTimeout(() => {
      if (runningAutomationId === id) void sendToTab(tabId, { type: 'CRM_CANCEL_READ_SCAN' });
    }, 1500);
  }
  return { success: true };
}

/** The schedule. Starts at most one due automation per check; the rest wait for the next. */
/**
 * Every workspace this computer runs scheduled jobs for: Personal, and each
 * team it can write to. Not just the open one — a schedule used to stop
 * whenever its workspace wasn't the one open in the switcher (F11).
 */
async function scheduledWorkspaces(): Promise<string[]> {
  const teams = (await getCachedWorkspaces()).list.filter((w) => w.status === 'active' && w.active).map((w) => w.id);
  return [PERSONAL_WORKSPACE, ...teams];
}

/**
 * For the action editor: who a run of this (unsaved) action would message right
 * now, worked out exactly as the run would. Saved-search actions only — the
 * other sources aren't known until a run.
 */
async function previewActionMessage(raw: unknown, ws: string): Promise<ActionMessagePreview | null> {
  const automation = normalizeAutomation(raw);
  const message = automation?.message;
  if (!automation || !message || automation.kind !== 'search' || !automation.savedSearchId) return null;
  const store = await loadStoreIn(ws);
  const search = store.savedSearches[automation.savedSearchId];
  if (!search || savedSearchProblem(search, store) || actionFilterProblem(automation, store)) return null;
  const ids = contactsPassingCondition(automation, matchSavedSearch(search, store).map((c) => c.id), store);
  const campaigns = await loadCampaigns();
  const { before, lastMessaged } = messageHistory(automation.id, campaigns, (await getAutomationMessaged())[automation.id], ws);
  const plan = planMessage(message, fairOrder(message, ids, lastMessaged), store, before, new Set(pendingRecipientIndex(campaigns).keys()));
  return {
    matching: ids.length, messaged: plan.recipients.length,
    alreadyMessaged: plan.alreadyMessaged, alreadyQueued: plan.alreadyQueued, noChatLink: plan.noChatLink, overCap: plan.overCap,
  };
}

/** Campaigns → Upcoming: the actions that message on a schedule, in every workspace this computer runs. */
async function upcomingNow(): Promise<UpcomingView> {
  const names = new Map((await getCachedWorkspaces()).list.map((w) => [w.id, w.name]));
  const workspaces: UpcomingWorkspace[] = [];
  for (const ws of await scheduledWorkspaces()) {
    const store = await loadStoreIn(ws);
    const mine = new Set<string>();
    for (const a of readActions(store)) {
      if (await teamService.mayRunScheduledAutomations(a, ws)) mine.add(a.id);
    }
    workspaces.push({
      workspace: ws,
      ...(ws === PERSONAL_WORKSPACE ? {} : { workspaceName: names.get(ws) || 'Team' }),
      store,
      isMine: (a) => mine.has(a.id),
    });
  }
  return upcomingActions({
    workspaces,
    runs: await getAutomationRuns(),
    isSender: await canSendFromThisMachine(),
    campaigns: await loadCampaigns(),
    now: Date.now(),
  });
}

async function runDueAutomations(): Promise<void> {
  try {
    if (!(await isSignedIn())) return;
    if (!(await canSendFromThisMachine())) return;
    await runBirthdayTick();
    const runs = await getAutomationRuns();
    // A run on another computer counts: it queued a campaign that synced here.
    const campaigns = await loadCampaigns();
    const now = Date.now();
    // In a team workspace each job runs on one member's computer only (its
    // "Runs on" choice; the owner's by default).
    const due: Array<{ a: Automation; ws: string }> = [];
    for (const ws of await scheduledWorkspaces()) {
      const store = await loadStoreIn(ws);
      for (const a of readActions(store)) {
        if (!isDue(a, lastRunAnywhere(runs[a.id]?.startedAt, campaigns, ws, a.id), now) || whyNotRunnable(a, store)) continue;
        if (await teamService.mayRunScheduledAutomations(a, ws)) due.push({ a, ws });
      }
    }
    // Every due saved-search job (no window, cheap), and at most one unread
    // scan — the rest of those wait for the next check.
    for (const { a, ws } of due.filter((x) => x.a.kind === 'search')) {
      if (runningSearchIds.has(a.id)) continue;
      const res = await startAutomation(a.id, 'schedule', { workspace: ws });
      if (!res.success) console.info('[CRM] scheduled automation deferred:', res.error);
    }
    const scan = due.find((x) => x.a.kind === 'tagUnread');
    if (!scan || scanning) return;
    const res = await startAutomation(scan.a.id, 'schedule', { workspace: scan.ws });
    if (!res.success) console.info('[CRM] scheduled automation deferred:', res.error);
  } catch (e) {
    console.warn('[CRM] automation schedule check failed', e);
  }
}

// ---- Birthdays (BETA) ----
//
// See birthdays.ts. The machine that sends scans facebook.com/events/birthdays
// in the sender window — weekly, and on "Scan now" — and keeps everyone it
// found as a local directory. From that directory the Birthday field is filled
// for every contact that matches, including contacts added later (on the
// write that adds them, and on each automation check for ones synced in from
// another computer). The same check fires "On their birthday" actions.

const BIRTHDAY_SCAN_BUDGET_MS = 120_000;
const BIRTHDAY_SCAN_PORT_MS = 180_000;
const BIRTHDAY_URL = 'https://www.facebook.com/events/birthdays';

function readLocal<T>(key: string): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(key, (res) => { void chrome.runtime.lastError; resolve((res?.[key] as T) ?? null); });
    } catch { resolve(null); }
  });
}

function writeLocal(key: string, value: unknown): Promise<void> {
  return new Promise((resolve) => {
    try { chrome.storage.local.set({ [key]: value }, () => { void chrome.runtime.lastError; resolve(); }); } catch { resolve(); }
  });
}

/** Beta switch AND the Birthdays switch, both synced prefs in Personal settings. */
async function birthdaysEnabled(): Promise<boolean> {
  const settings = (await loadStoreIn(PERSONAL_WORKSPACE)).settings;
  return readUiPref(settings, BETA_PREF)?.value === true && readUiPref(settings, BIRTHDAYS_PREF)?.value === true;
}

let birthdayIndexCache: { scannedAt: number; index: ReturnType<typeof indexDirectory> } | null = null;
async function birthdayIndex(): Promise<ReturnType<typeof indexDirectory> | null> {
  const dir = await readLocal<BirthdayDirectory>(BIRTHDAY_DIRECTORY_KEY);
  if (!dir?.scannedAt) return null;
  if (birthdayIndexCache?.scannedAt !== dir.scannedAt) {
    birthdayIndexCache = { scannedAt: dir.scannedAt, index: indexDirectory(directoryEntries(dir)) };
  }
  return birthdayIndexCache.index;
}

async function writeBirthdays(ws: string, writes: Array<{ conversationId: string; value: string }>): Promise<number> {
  for (let i = 0; i < writes.length; i += MAX_READ_STATE_WRITES) {
    await mutateStoreIn(ws, writes.slice(i, i + MAX_READ_STATE_WRITES).map((w) => ({ op: 'setCustomField' as const, conversationId: w.conversationId, fieldId: BIRTHDAY_FIELD_ID, value: w.value })));
  }
  return writes.length;
}

/** Fill the Birthday field from the directory for every matching contact in `ws`. */
async function fillBirthdaysFromDirectory(ws: string): Promise<number> {
  const index = await birthdayIndex();
  if (!index) return 0;
  const store = await loadStoreIn(ws);
  return writeBirthdays(ws, birthdayWrites(store, index));
}

/** A write that added contacts: give them their birthday straight away, when it's known. */
async function fillNewContactBirthdays(prev: Store, next: Store, ws: string): Promise<void> {
  try {
    if (!next.fieldDefs[BIRTHDAY_FIELD_ID]) return;
    const added = Object.keys(next.conversations).filter((id) => !prev.conversations[id]);
    if (!added.length) return;
    const index = await birthdayIndex();
    if (!index) return;
    const writes = birthdayWrites(next, index, added);
    if (writes.length) await writeBirthdays(ws, writes);
  } catch (e) {
    console.warn('[CRM] birthday fill for new contacts failed', e);
  }
}

async function patchBirthdayScan(patch: Partial<BirthdayScanState>): Promise<void> {
  const cur = (await readLocal<BirthdayScanState>(BIRTHDAY_SCAN_KEY)) || { running: false };
  await writeLocal(BIRTHDAY_SCAN_KEY, { ...cur, ...patch });
}

/** Start a scan of the Birthdays page in the sender window. Shares the read scan's claim on that window. */
async function startBirthdayScan(): Promise<{ success: boolean; error?: string }> {
  if (scanning) return { success: false, error: 'The Facebook window is busy with another scan. Try again when it finishes.' };
  scanning = true;
  let handedOff = false;
  try {
    if (!(await isSignedIn())) return { success: false, error: 'Sign in to scan birthdays.' };
    const busy = await scanWindowBusy();
    if (busy) return { success: false, error: busy };
    await writeLocal(BIRTHDAY_SCAN_KEY, { running: true, startedAt: Date.now() } satisfies BirthdayScanState);
    handedOff = true;
    void runBirthdayScan().finally(() => { scanning = false; });
    return { success: true };
  } catch (e) {
    return { success: false, error: String((e as Error)?.message || e) };
  } finally {
    if (!handedOff) scanning = false;
  }
}

async function runBirthdayScan(): Promise<void> {
  const log: string[] = [];
  try {
    const tabId = await ensureSenderTab(BIRTHDAY_URL, log);
    if (tabId == null) throw new Error('Could not open a Facebook window.');
    if (!(await waitForContentReady(tabId, log, 'list'))) throw new Error('Facebook did not finish loading.');
    const report = await sendViaPort<BirthdayScanReport>(tabId, { type: 'CRM_SCAN_BIRTHDAYS', payload: { budgetMs: BIRTHDAY_SCAN_BUDGET_MS } }, BIRTHDAY_SCAN_PORT_MS);
    if (!report) throw new Error('The Facebook window stopped responding.');
    if (!report.ok || !report.entries.length) throw new Error(report.error || 'No birthdays found on the page.');
    // A partial page (fewer months than before) is kept added to what was known, not in place of it.
    const old = directoryEntries(await readLocal<BirthdayDirectory>(BIRTHDAY_DIRECTORY_KEY));
    const merged = new Map(old.map((e) => [e.id, e]));
    for (const e of report.entries) merged.set(e.id, e);
    await writeLocal(BIRTHDAY_DIRECTORY_KEY, toDirectory([...merged.values()], Date.now()));
    let filled = 0;
    for (const ws of await scheduledWorkspaces()) filled += await fillBirthdaysFromDirectory(ws);
    await writeLocal(BIRTHDAY_SCAN_KEY, {
      running: false, finishedAt: Date.now(), found: report.entries.length, monthsSeen: report.monthsSeen, filled,
    } satisfies BirthdayScanState);
  } catch (e) {
    console.warn('[CRM] birthday scan failed', e, log);
    await patchBirthdayScan({ running: false, finishedAt: Date.now(), error: String((e as Error)?.message || e) });
  }
}

/** On every automation check, on the sending machine: fill, fire, and scan when due. */
async function runBirthdayTick(): Promise<void> {
  try {
    if (!(await birthdaysEnabled())) return;
    const now = new Date();
    let fired = (await readLocal<BirthdayFired>(BIRTHDAY_FIRED_KEY)) || {};
    let firedChanged = false;
    for (const ws of await scheduledWorkspaces()) {
      let store = await loadStoreIn(ws);
      if (!store.fieldDefs[BIRTHDAY_FIELD_ID]) continue;
      if (await fillBirthdaysFromDirectory(ws)) store = await loadStoreIn(ws);
      const actions = readActions(store);
      for (const hit of birthdayTriggerHits(store, actions, fired, now)) {
        const a = actions.find((x) => x.id === hit.automationId);
        if (!a || whyNotRunnable(a, store) || !(await teamService.mayRunScheduledAutomations(a, ws))) continue;
        queueTriggeredRun(hit.automationId, 'birthday', hit.ids, 1, 'birthday', ws);
        fired = markBirthdayFired(fired, hit.automationId, hit.ids, now.getFullYear());
        firedChanged = true;
      }
    }
    if (firedChanged) await writeLocal(BIRTHDAY_FIRED_KEY, fired);
    const state = await readLocal<BirthdayScanState>(BIRTHDAY_SCAN_KEY);
    const dir = await readLocal<BirthdayDirectory>(BIRTHDAY_DIRECTORY_KEY);
    if (!scanning && birthdayScanDue(state, dir, Date.now())) {
      const res = await startBirthdayScan();
      if (!res.success) console.info('[CRM] birthday scan deferred:', res.error);
    }
  } catch (e) {
    console.warn('[CRM] birthday check failed', e);
  }
}

// ---- incoming webhooks (EXPERIMENTAL, off by default) ----
//
// See inbound.ts. Every minute the machine holding the sender lease asks
// Supabase for pending commands, runs them, and reports back. While the
// setting is off the poll returns before touching the network.

const INBOUND_ALARM = 'crm-inbound';
const INBOUND_POLL_MINUTES = 1;
const INBOUND_STATUS_KEY = 'crm_inbound_status';

const inboundClient = makeInboundClient({
  baseUrl: SUPABASE_URL,
  anonKey: SUPABASE_ANON_KEY,
  endpointUrl: inboundEndpointUrl(PLATFORM_URL),
  getToken: getAccessToken,
  // Late-bound so it's the worker's global fetch at call time.
  fetch: (input, init) => fetch(input, init),
});

function ensureInboundAlarm(): void {
  try {
    chrome.alarms?.get(INBOUND_ALARM, (existing) => {
      void chrome.runtime.lastError;
      if (existing) return;
      try { chrome.alarms?.create(INBOUND_ALARM, { delayInMinutes: INBOUND_POLL_MINUTES, periodInMinutes: INBOUND_POLL_MINUTES }); }
      catch (e) { console.warn('[CRM] alarms unavailable (inbound):', e); }
    });
  } catch (e) { console.warn('[CRM] alarms unavailable (inbound):', e); }
}

/** Run an (already overridden) automation for a webhook and wait for its run record. */
async function runInboundAutomation(overridden: Automation, ids: string[] | undefined, source?: string, workspace?: string): Promise<AutomationRun> {
  let job = null as Promise<void> | null;
  const res = await startAutomation(overridden.id, 'webhook', {
    // The workspace the command was checked against (inbound.ts), not
    // whichever is open by the time it starts.
    ...(workspace ? { workspace } : {}),
    // Applied to the automation as loaded when the job runs: its current steps,
    // with the request's message overrides.
    transform: (stored) => ({ ...stored, message: overridden.message }),
    ...(ids ? { ids } : {}),
    ...(source ? { source } : {}),
    onJob: (j) => { job = j; },
  });
  if (!res.success) throw new Error(res.error || 'The automation could not start.');
  if (job) await job;
  const run = (await getAutomationRuns())[overridden.id];
  if (!run) throw new Error('The automation finished without a run record.');
  return run;
}

/**
 * `message.send` from a webhook: the caller's own text to one contact. It goes
 * on the same send queue as everything else (pacing, sender identity check,
 * duplicate guard, `message.sent` webhooks), as a one-person entry with no
 * automation. Deliberately NOT skipAlreadyQueued: two different messages to the
 * same person both go out, one after the other. The server's idempotencyKey is
 * what stops a retried request from sending twice.
 */
async function sendInboundMessage(input: { contactId: string; message: string; dryRun: boolean; source: string; workspace?: string; respectContactPolicy?: boolean }): Promise<SendMessageQueued> {
  // The workspace the command found the contact in (inbound.ts). Called
  // without one (tests, older callers): the open one, or else the one other
  // workspace that has them — never a guess between several.
  let ws = input.workspace || await getActiveWorkspaceId();
  let store = await loadStoreIn(ws);
  if (!input.workspace && !store.conversations[input.contactId]) {
    const hits = (await inboundOtherStores()).filter((o) => o.store.conversations[input.contactId]);
    if (hits.length === 1) { ws = hits[0].workspace; store = hits[0].store; }
  }
  const conv = store.conversations[input.contactId];
  if (!conv) throw new Error('That contact is not in the CRM.');
  const name = conv.participantName || 'contact';
  const res = await startCampaign({
    template: input.message,
    recipients: [{
      threadId: conv.id,
      participantName: conv.participantName,
      chatUrl: conv.chatUrl || `https://www.facebook.com/messages/t/${conv.id}/`,
    }],
    dryRun: input.dryRun,
    name: `${input.source} → ${name}`,
    workspace: ws,
    source: { parts: [{ title: `Incoming webhook “${input.source}”`, criteria: [`Sent to one contact: ${name}`] }] },
    // One deliberate message, often transactional: contact protection doesn't
    // hold it unless the caller asks (it still counts toward the touch cap).
    ...(input.respectContactPolicy ? {} : { bypassContactPolicy: true }),
  });
  if (!res.success || !res.campaignId) throw new Error(res.error || 'Could not queue the message.');
  const camp = await getCampaign(res.campaignId);
  const rendered = camp?.recipients[0]?.renderedMessage ?? input.message;
  return { messageId: res.campaignId, contact: { id: conv.id, name: conv.participantName }, message: rendered };
}

/** Token labels, cached for a minute so a poll with several requests lists them once. */
let tokenLabels: { at: number; byId: Map<string, string> } | null = null;

/** Every workspace other than the open one that this computer can write to, with its local copy. */
async function inboundOtherStores(): Promise<Array<{ workspace: string; name: string; store: Store }>> {
  const active = await getActiveWorkspaceId();
  const teams = (await getCachedWorkspaces()).list.filter((w) => w.status === 'active' && w.active);
  const candidates = [{ id: PERSONAL_WORKSPACE, name: 'Personal' }, ...teams.map((w) => ({ id: w.id, name: w.name }))]
    .filter((w) => w.id !== active);
  const out: Array<{ workspace: string; name: string; store: Store }> = [];
  for (const w of candidates) {
    const s = await loadStoreIn(w.id);
    if (Object.keys(s.conversations || {}).length) out.push({ workspace: w.id, name: w.name, store: s });
  }
  return out;
}

const inboundDeps: InboundDeps = {
  loadStore,
  otherStores: inboundOtherStores,
  getSettings: async () => {
    const ws = await getActiveWorkspaceId();
    const store = await loadStoreIn(ws);
    // Switched on or widened by a teammate and not approved here: stay off (A1).
    if (isHeld(await readTrustState(), ws, store, 'inbound', 'settings')) return { enabled: false, automationIds: [], allowMessages: false };
    return readInboundSettings(store);
  },
  isSignedIn,
  isSender: canSendFromThisMachine,
  deviceId: getDeviceId,
  version: (() => { try { return chrome.runtime.getManifest().version; } catch { return 'unknown'; } })(),
  claim: (device) => inboundClient.claim(device),
  complete: (id, outcome) => inboundClient.complete(id, outcome),
  runAutomation: runInboundAutomation,
  sendMessage: sendInboundMessage,
  tokenLabel: async (tokenId) => {
    // Up to CLAIM_LIMIT requests per poll, so one listing per poll at most.
    const now = Date.now();
    if (!tokenLabels || now - tokenLabels.at > 60_000) {
      const r = await inboundClient.listTokens();
      tokenLabels = { at: now, byId: new Map('tokens' in r ? r.tokens.map((t) => [t.id, t.label || t.token_prefix]) : []) };
    }
    return tokenLabels.byId.get(tokenId);
  },
  saveStatus: (s) => new Promise<void>((resolve) => {
    try { chrome.storage.local.set({ [INBOUND_STATUS_KEY]: s }, () => { void chrome.runtime.lastError; resolve(); }); }
    catch { resolve(); }
  }),
  now: () => Date.now(),
};

let inboundPolling: Promise<InboundStatus> | null = null;

/** One poll at a time: a slow automation must not be claimed twice by overlapping alarms. */
function pollInboundNow(): Promise<InboundStatus> {
  if (!inboundPolling) inboundPolling = pollInbound(inboundDeps).finally(() => { inboundPolling = null; });
  return inboundPolling;
}

function getInboundStatus(): Promise<InboundStatus | null> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(INBOUND_STATUS_KEY, (res) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve((res?.[INBOUND_STATUS_KEY] as InboundStatus) ?? null);
      });
    } catch { resolve(null); }
  });
}

// ---- multi-machine coordination ----
//
// The queue and its history are shared across machines (queueSync.ts), but the
// SENDING is not: one machine holds the sender lease and drains the queue, the
// rest sync it, display it, and take control actions. Without that, two browsers
// signed into the same account would each run their own 2-4 minute clock against
// one Facebook account and double the real send rate — the exact thing the
// pacing exists to prevent.
//
// The lease election lives in devices.ts. Everything here needs to know is:
// am I the one sending right now?

// When this machine last took the lease from someone else. A takeover is the one
// moment two machines can briefly both believe they hold it (there is no
// compare-and-swap on a Drive blob), so the first send after one is deliberately
// delayed and re-verified — see settleLease.
let leaseTakenAt = 0;

/**
 * May this machine send right now? With Drive sync off there is only one machine
 * in the picture and the answer is always yes, which keeps single-machine
 * behaviour exactly as it was.
 *
 * With sync on there are now TWO conditions, and the second is new: holding the
 * lease is not enough if we can't currently tell anyone what we're doing. See
 * the hold section below.
 */
async function canSendFromThisMachine(): Promise<boolean> {
  if (!(await isDriveEnabled())) return true;
  if (await getSendHold()) return false;
  return isSendingDevice();
}

// ---- the send hold ----
//
// The lease alone was never enough. isSendingDevice gives a machine a
// LEASE_TTL_MS (5 minute) grace period after its last successful heartbeat, on
// the reasoning that a brief Drive hiccup shouldn't interrupt a campaign. But a
// machine that keeps sending through that window publishes nothing, and the
// machine that inherits the lease at the end of it reads a campaign document
// that predates every one of those sends — and sends them all again.
//
// At a 2-4 minute gap that is one or two real people messaged twice per
// outage. So sending now requires proof, not grace: if the outcome of a send
// cannot be published, the send does not happen.

/** Stop sending on this machine and stand down until sync is demonstrably back. */
async function holdQueue(reason: SendHoldReason, detail: string): Promise<void> {
  await holdSending(reason, detail);
  clearTick();
}

/**
 * Release the hold, but only on evidence: a complete sync round trip AND a lease
 * this machine can still verify. Called from the watchdog, so recovery takes at
 * most one minute after Drive comes back.
 */
async function tryReleaseHold(): Promise<boolean> {
  if (!(await getSendHold())) return false;

  const synced = await announceQueueNow();
  if (!synced.ok) return false;
  // Sync is back. Whether we still get to send is a separate question — the
  // lease may well have moved to another machine while we were held, and that
  // machine is now the authority on what has already gone out.
  if (!(await isSendingDevice())) {
    await releaseSending();
    return false;
  }
  await releaseSending();
  return true;
}

/**
 * Hold off the first send after a takeover until the claim has had time to
 * settle, then confirm we still hold the lease. This is what turns a contended
 * takeover into "one machine waits 8 seconds" instead of "two machines each send
 * a message".
 */
async function settleLease(): Promise<boolean> {
  if (!(await isDriveEnabled())) return true;
  const since = Date.now() - leaseTakenAt;
  if (since >= CLAIM_SETTLE_MS) return true;
  await new Promise((r) => setTimeout(r, CLAIM_SETTLE_MS - since));
  const res = await heartbeat();
  return res.isSender;
}

/** Publish presence and run the election. Resolves null when Drive sync is off. */
async function heartbeatIfSynced(): Promise<HeartbeatResult | null> {
  if (!(await isDriveEnabled())) return null;
  try {
    const res = await heartbeat();
    if (res.tookOver) {
      leaseTakenAt = Date.now();
      console.log('[CRM] this machine has taken over the send queue');
    }
    return res;
  } catch (e) {
    console.warn('[CRM] heartbeat failed:', e);
    return null;
  }
}

/** Push local queue changes to the other machines without blocking the caller. */
function pushQueueSoon(): void {
  void syncQueueNow().catch(() => { /* the watchdog retries */ });
}

// ---- the orchestrator step ----

let processing = false;

// Mirror the queue's clock onto every campaign that's waiting on it, so each
// card in the dashboard can show the countdown without knowing about the queue.
// Campaigns that aren't waiting on anything get their timers cleared.
function mirrorQueueClock(all: Campaign[], q: QueueState): void {
  const waiting = new Set(runnableCampaigns(all).map((c) => c.id));
  for (const c of all) {
    if (c.status === 'running' && waiting.has(c.id) && !q.paused) {
      c.nextSendAt = q.nextSendAt;
      c.pausedForBatchUntil = q.pausedForBatchUntil;
    } else {
      c.nextSendAt = undefined;
      c.pausedForBatchUntil = undefined;
    }
  }
}

// Mark any running campaign that has nothing left to do as completed. This has
// to run over ALL campaigns, not just the one that was served: a campaign whose
// last recipient was removed by hand would otherwise sit "running" forever and
// keep the queue's campaign count wrong.
function sweepFinished(all: Campaign[]): boolean {
  let changed = false;
  for (const c of all) {
    if (c.status === 'running' && nextRecipientIndex(c) === -1) {
      finishCampaign(c);
      changed = true;
    }
  }
  return changed;
}

/**
 * Give back a recipient we claimed but never actually messaged.
 *
 * Re-reads from storage rather than editing the in-memory copy: the announce
 * that just failed may still have PULLED a merged list down first, so the array
 * we were holding is no longer the one that's persisted.
 */
async function unmarkSending(campaignId: string, threadId: string): Promise<void> {
  const all = await loadCampaigns();
  const c = all.find((x) => x.id === campaignId);
  const r = c?.recipients.find((x) => x.threadId === threadId);
  if (!c || !r || r.status !== 'sending') return;
  r.status = 'pending';
  r.attempts = Math.max(0, r.attempts - 1);
  // The cursor was moved onto this recipient in anticipation of the send; rewind
  // it so the next pass picks them up again rather than stepping over them.
  c.cursor = Math.min(c.cursor, c.recipients.indexOf(r));
  await saveCampaigns(all);
}

// End every live campaign whose stop time has passed. runnableCampaigns already
// refuses to pick one, so this is not what stops the sends — it is what makes
// the campaign SAY it stopped (History, the queue count) instead of sitting
// "running" with nothing it is allowed to do.
/**
 * Turn back on any paused campaign whose user-chosen resume time has come
 * (Campaign.resumeAt). Sender only, like scheduled starts. One past its stop
 * time is left for sweepExpired to end. Returns whether anything changed.
 */
function resumeDue(all: Campaign[], now = Date.now()): boolean {
  let changed = false;
  for (const c of all) {
    if (!dueToResume(c, now)) continue;
    if (pastStopAt(c, now)) { c.resumeAt = undefined; changed = true; continue; }
    clearAutoPause(c, now);
    c.status = 'running';
    changed = true;
    console.log(`[CRM] Campaign "${c.name}" resumed at its chosen time`);
  }
  return changed;
}

/**
 * The Sending schedule from Settings in the campaign's own workspace, read live
 * like settingsPaceFor. When it can't be read, no schedule (send as before) —
 * a broken read must not silently stop the queue for good.
 */
async function scheduleFor(c: Campaign): Promise<SendingSchedule> {
  try {
    const ws = campaignWorkspace(c);
    if (isTeamWorkspace(ws) && !(await readTeamCache(ws))) return readSchedule(null);
    return readSchedule(await loadStoreIn(ws));
  } catch (e) {
    console.warn('[CRM] could not read the Sending schedule — sending without one', e);
    return readSchedule(null);
  }
}

/**
 * The failures-in-a-row limit from Settings, read live from the campaign's own
 * workspace (like settingsPaceFor). The default when it can't be read.
 */
async function failureStreakLimitFor(c: Campaign): Promise<number> {
  try {
    const ws = campaignWorkspace(c);
    if (isTeamWorkspace(ws) && !(await readTeamCache(ws))) return DEFAULT_FAILURE_STREAK_LIMIT;
    return readFailureStreakLimit(await loadStoreIn(ws));
  } catch (e) {
    console.warn('[CRM] could not read the failure limit — using the default', e);
    return DEFAULT_FAILURE_STREAK_LIMIT;
  }
}

/** Pause `c` if it has failed too often in a row (failureStreak.ts). The note
 *  the user sees is on the campaign (autoPauseNote). Caller saves. */
async function autoPauseIfFailing(c: Campaign): Promise<void> {
  const limit = await failureStreakLimitFor(c);
  if (applyAutoPause(c, Date.now(), limit)) {
    console.warn(`[CRM] campaign "${c.name}" paused automatically after ${limit} failed sends in a row`);
  }
}

function sweepExpired(all: Campaign[], now = Date.now()): boolean {
  let changed = false;
  for (const c of all) {
    if (!expireCampaign(c, now)) continue;
    changed = true;
    const tally = summarize(c);
    const notSent = notSentCount(c);
    console.log(`[CRM] Campaign "${c.name}" reached its stop time — ${notSent} not sent`);
    void dispatchWebhook('campaign.completed', {
      campaign: { id: c.id, name: c.name, dryRun: c.dryRun, skipIfUnread: !!c.skipIfUnread },
      total: tally.total,
      sent: tally.sent,
      failed: tally.errors,
      stoppedAtDeadline: true,
      notSent,
    }, undefined, undefined, campaignWorkspace(c));
  }
  return changed;
}

// Start every scheduled campaign whose start time has come: resolve its
// audience against the contacts as they are NOW (that's the whole point of
// scheduling it rather than queuing it — tags changed in between count) and
// turn it into an ordinary running campaign at the back of the queue. Sender
// only, like the sends themselves, so two machines don't each resolve it.
// Returns whether anything changed; `all` is edited in place.
async function startDueScheduled(all: Campaign[], now = Date.now()): Promise<boolean> {
  let changed = false;
  for (const c of all) {
    if (!dueToStart(c, now)) continue;
    if (!c.audience) {
      // Can't happen through the composer; don't leave it stuck forever.
      activateScheduled(c, [], 0, now);
      changed = true;
      continue;
    }
    // Its team is gone or read-only: don't start it as "sent to nobody" —
    // pause it and say why (N7, F10).
    const lost = await lostWorkspace(c);
    if (lost) {
      await pauseForLostWorkspace(c, lost);
      changed = true;
      continue;
    }
    let store: Store | null;
    try {
      // Pulled first: this computer's copy of a team that isn't open can be
      // stale, or missing altogether (F7).
      store = await freshStoreIn(campaignWorkspace(c));
    } catch (e) {
      console.warn('[CRM] could not load contacts for a scheduled campaign — will retry', e);
      continue;
    }
    if (!store) {
      if (!c.workspaceLossAccepted) {
        console.warn(`[CRM] no copy of workspace ${campaignWorkspace(c)} yet for scheduled campaign "${c.name}" — will retry`);
        continue;
      }
      store = { ...EMPTY_STORE };
    }
    const res = resolveAudience(c.audience, store, now);
    // Its saved search can't be applied as written. Left scheduled, not marked
    // sent to nobody: it starts once the search is fixed.
    if (res.blocked) {
      console.warn(`[CRM] scheduled campaign "${c.name}" is held. ${res.blocked}`);
      continue;
    }
    // A linked saved template is read now, from the same copy of the workspace
    // as the contacts.
    activateScheduled(c, res.recipients, res.matched, now, resolveMessage(store, c.templateId, c.template));
    // A tag or saved-search rule is recorded as it read for this run; hand
    // picks were recorded when they were picked.
    if (c.audience.kind !== 'contacts') {
      c.source = { parts: [{ ...audiencePart(c.audience, store, now), count: c.recipients.length, matched: res.matched }] };
    }
    changed = true;
    console.log(`[CRM] Scheduled campaign "${c.name}" started — ${c.recipients.length} recipient(s) of ${res.matched} matched${res.missing ? ` (${res.missing})` : ''}`);
    if (c.recipients.length > 0) {
      // The same bookkeeping an immediate start does, into the campaign's own
      // workspace whichever one is open right now.
      try {
        await mutateStoreIn(campaignWorkspace(c), [{
          op: 'logQueued', at: now, dryRun: c.dryRun,
          entries: c.recipients.map((r) => ({ conversationId: r.threadId, message: r.renderedMessage })),
        }]);
      } catch (e) {
        console.warn('[CRM] could not log queued messages', e);
      }
      void dispatchWebhook('campaign.started', {
        campaign: { id: c.id, name: c.name, dryRun: c.dryRun, skipIfUnread: !!c.skipIfUnread },
        recipientCount: c.recipients.length,
        scheduled: true,
      }, undefined, undefined, campaignWorkspace(c));
    }
  }
  return changed;
}

// ---- Contact protection (contactPolicy.ts) ----------------------------------

// A webhook's single message: not held, though its sends still count as touches.
const BYPASS_POLICY: PolicyContext = { policy: { ...DEFAULT_TOUCH_POLICY, enabled: false }, contact: () => undefined };

/**
 * Each live campaign workspace's policy and contacts, read once per pass. Null
 * for a workspace that can't be read (a team with no copy on this computer):
 * its holds are left as they are rather than guessed at.
 */
async function loadPolicyContexts(all: Campaign[]): Promise<Map<string, PolicyContext | null>> {
  const out = new Map<string, PolicyContext | null>();
  for (const c of all) {
    if (c.status !== 'running') continue;
    const ws = campaignWorkspace(c);
    if (out.has(ws)) continue;
    try {
      if (isTeamWorkspace(ws) && !(await readTeamCache(ws))) { out.set(ws, null); continue; }
      const store = await loadStoreIn(ws);
      const index = buildThreadIndex(store);
      const flowNames: Record<string, string> = {};
      for (const t of readTrackers(store)) flowNames[t.id] = t.name;
      out.set(ws, {
        policy: readTouchPolicy(store),
        contact: (threadId) => store.conversations[threadId] || index.get(threadId.toLowerCase()),
        flowNames,
      });
    } catch (e) {
      console.warn('[CRM] contact protection: could not read the workspace — holds left as they are', e);
      out.set(ws, null);
    }
  }
  return out;
}

function policyFor(c: Campaign, ctxs: Map<string, PolicyContext | null>): PolicyContext | null {
  if (c.bypassContactPolicy) return BYPASS_POLICY;
  return ctxs.get(campaignWorkspace(c)) ?? null;
}

/**
 * The "reply to them" nudge for a new their-turn hold: an open follow-up task
 * on the contact, unless one with the same title is already open. Best effort —
 * the hold itself is what keeps the campaign from talking over them.
 */
async function leaveReplyTask(c: Campaign, threadId: string, name: string, ctxs: Map<string, PolicyContext | null>): Promise<void> {
  const ctx = policyFor(c, ctxs);
  const conv = ctx?.contact(threadId);
  if (!conv) return;
  const title = replyTaskTitle(name || conv.participantName);
  if (openTasksOf(conv).some((t) => t.title === title)) return;
  const task = newTask({ title, dueAt: Date.now(), priority: 'high', notes: `Campaign “${c.name}” is holding its message until you've answered.` });
  if (!task) return;
  try {
    await mutateStoreIn(campaignWorkspace(c), [{ op: 'addTask', conversationId: conv.id, task }]);
  } catch (e) {
    console.warn('[CRM] could not leave the reply task', e);
  }
}

/** What a hold pass leads to beyond the campaigns themselves: nudges and webhooks. */
async function afterHoldPass(all: Campaign[], pass: ApplyResult, ctxs: Map<string, PolicyContext | null>): Promise<void> {
  for (const h of pass.newTheirTurn) {
    const c = all.find((x) => x.id === h.campaignId);
    if (c) await leaveReplyTask(c, h.threadId, h.name, ctxs);
  }
  for (const g of pass.gaveUp) {
    const c = all.find((x) => x.id === g.campaignId);
    const r = c?.recipients.find((x) => x.threadId === g.threadId);
    if (!c || !r) continue;
    void dispatchWebhook('message.failed', {
      campaign: { id: c.id, name: c.name, dryRun: c.dryRun },
      contact: { id: r.threadId, name: r.participantName, chatUrl: r.chatUrl },
      error: r.error || '',
      reason: 'held',
      skipped: true,
    }, undefined, undefined, campaignWorkspace(c));
  }
}

async function processTick(): Promise<void> {
  if (processing) return;
  // A read-state scan is scrolling the sender window right now. Navigating it
  // to a chat mid-scroll would abandon the scan and, worse, do it by OPENING a
  // conversation — the one thing the scan is built never to do. The send waits;
  // a scan is bounded by its own budget, so this can't stall the queue for long.
  if (scanning) { scheduleTick(READ_SCAN_SEND_CLEARANCE_MS); return; }
  processing = true;
  try {
    // Only the machine holding the sender lease drains the queue. The others
    // still keep their copy current so their dashboard shows what's happening.
    if (!(await canSendFromThisMachine())) {
      clearTick();
      await maybeSyncQueue();
      return;
    }
    // Pull first: another machine may have queued a campaign, paused everything,
    // or requeued a failure since the last pass, and all of that has to be in
    // hand before we decide who goes next.
    //
    // This result used to be discarded, which quietly downgraded "pull first" to
    // "pull if convenient" — a failed pull left us choosing who to message from a
    // local copy that could be minutes behind the machine that had been sending.
    const pulled = await maybeSyncQueue();
    if (pulled.error) {
      await holdQueue('sync-lost', pulled.error);
      return;
    }

    let q = await loadQueue();
    const now = Date.now();

    // A globally paused queue stops everything, whatever the campaigns say.
    if (q.paused) { clearTick(); return; }

    // Honour an in-progress inter-batch pause. It's global: the account needs
    // the rest, so adding a fresh campaign can't be used to skip it. The 1s
    // tolerance matters — a tick that fires a hair EARLY would otherwise
    // reschedule for a few milliseconds, which Chrome clamps up to 30s.
    if (q.pausedForBatchUntil && q.pausedForBatchUntil > now + 1_000) {
      scheduleTick(q.pausedForBatchUntil - now);
      return;
    }
    if (q.pausedForBatchUntil) q.pausedForBatchUntil = undefined;

    const all = await loadCampaigns();
    await startDueScheduled(all);
    resumeDue(all);
    sweepExpired(all);

    // Contact protection: who has to wait, before anyone is picked. A give-up
    // here can finish a campaign, so it runs before the finished sweep.
    const policyCtxs = await loadPolicyContexts(all);
    const plan = queuePlan(q);
    const holdPass = applyHolds(all, (c) => policyFor(c, policyCtxs), (id) => slotOf(plan, id).stageIndex, now);
    await afterHoldPass(all, holdPass, policyCtxs);

    sweepFinished(all);

    const pick = pickNext(all, q);
    if (!pick) {
      // Queue drained — or everyone left is held. Leave `lastCampaignId` alone
      // so a campaign added later doesn't jump the round-robin ahead of one
      // that was already waiting.
      q.nextSendAt = undefined;
      q.inFlight = undefined;
      q.scheduleWaitUntil = undefined;
      mirrorQueueClock(all, q);
      await saveCampaigns(all);
      await saveQueue(q);
      // Held people: look again when the first timed hold lifts, or soon
      // enough to notice a reply that lifts an open-ended one.
      const wake = nextHoldWake(all, Date.now());
      if (wake !== undefined) scheduleTick(Math.max(1_000, wake - Date.now()));
      else clearTick();
      return;
    }

    const camp = pick.campaign;
    const idx = pick.index;
    const r = camp.recipients[idx];

    // Sending schedule (Settings → Behavior): outside the allowed days and
    // hours nothing goes out — a send at 3am reads as an automated tool to
    // Facebook. The queue waits rather than failing anyone, re-checking every
    // few minutes so an edited schedule lands, and starts a few random minutes
    // after the window opens.
    const sched = scheduleDecision(await scheduleFor(camp), now, q.scheduleWaitUntil);
    if (!sched.send) {
      q.scheduleWaitUntil = sched.until;
      q.nextSendAt = undefined;
      q.inFlight = undefined;
      mirrorQueueClock(all, q);
      await saveCampaigns(all);
      await saveQueue(q);
      scheduleTick(sched.recheckIn ?? 60_000);
      return;
    }
    q.scheduleWaitUntil = undefined;

    // Its team can't take the history any more: pause it and say so, before
    // anything goes out (F10). The rest of the queue carries on.
    const lost = await lostWorkspace(camp);
    if (lost) {
      await pauseForLostWorkspace(camp, lost);
      await saveCampaigns(all);
      pushQueueSoon();
      scheduleTick(1_000);
      return;
    }

    // A recipient still marked 'sending' means a previous attempt died somewhere
    // between "about to type" and "confirmed sent" — a worker killed by an
    // extension update, a browser quit, a crashed tab.
    //
    // This used to be retried up to MAX_ATTEMPTS, which is the wrong default.
    // The attempt that died may well have delivered the message, and Facebook
    // will not tell us either way. Retrying trades a possible missed send for a
    // possible duplicate, and for this product a duplicate is much the more
    // expensive mistake. So it becomes an explicit decision instead: park it as
    // an unconfirmed failure and let the user hit Requeue once they have looked
    // at the thread.
    //
    // Before parking it, look: the chat itself says whether it arrived. All four
    // interrupted sends on 2026-10-27 had. This only reads, never types, so it
    // can't cause the duplicate the paragraph above is avoiding.
    if (r.status === 'sending') {
      const checkLog: string[] = [`interrupted after ${r.attempts} attempt(s); not retried automatically`];
      const verdict = camp.dryRun ? 'unknown' : await checkInterruptedSend(r, checkLog, campaignWorkspace(camp));

      // The check navigates and waits, so re-read before writing.
      const fresh = await loadCampaigns();
      const fc = fresh.find((c) => c.id === camp.id);
      const fr = fc?.recipients.find((x) => x.threadId === r.threadId);
      if (fc && fr && fr.status === 'sending') {
        fr.log = [...(fr.log || []), ...checkLog];
        if (verdict === 'sent') {
          fr.status = 'sent';
          fr.sentAt = Date.now();
          fr.error = undefined;
          fr.errorKind = undefined;
          fr.failedAt = undefined;
          fr.log.push('found delivered in the chat — marked sent');
          void dispatchWebhook('message.sent', {
            campaign: { id: fc.id, name: fc.name, dryRun: fc.dryRun },
            contact: { id: fr.threadId, name: fr.participantName, chatUrl: fr.chatUrl },
            message: fr.renderedMessage,
            dryRun: fc.dryRun,
          }, undefined, undefined, campaignWorkspace(fc));
          if (!fc.dryRun) void fireMessageSentTriggers(fr.threadId, fc.automationId, false, campaignWorkspace(fc));
        } else {
          fr.status = 'error';
          fr.error = verdict === 'failed'
            ? "Interrupted mid-send — Facebook shows it as Couldn't send"
            : 'Interrupted mid-send — delivery unconfirmed';
          fr.errorKind = verdict === 'failed' ? 'not-delivered' : 'unconfirmed';
          fr.failedAt = Date.now();
          await autoPauseIfFailing(fc);
        }
        fc.cursor = fc.recipients.indexOf(fr) + 1;
      }
      sweepFinished(fresh);
      await saveCampaigns(fresh);
      pushQueueSoon();
      scheduleTick(1_000);
      return;
    }

    // Open (or continue) this campaign's current batch. Batches stay
    // per-campaign because they're a reporting device ("these went out
    // together"); the counter that TRIGGERS a pause is the queue's.
    let batch = camp.batches[camp.batches.length - 1];
    if (!batch || batch.endedAt) {
      batch = { index: camp.batches.length, startedAt: now, count: 0 };
      camp.batches.push(batch);
    }

    // Last check before anything goes out: if this machine only just took the
    // lease, let the claim settle and confirm it still holds. Everything above
    // this line is reversible; the send is not.
    if (!(await settleLease())) {
      console.log('[CRM] lost the send lease while settling — standing down');
      clearTick();
      return;
    }

    r.status = 'sending';
    r.attempts += 1;
    camp.cursor = idx;
    await saveCampaigns(all);

    // Tell the other machines this person is being messaged NOW, before it
    // happens rather than after — and WAIT for that to land.
    //
    // Fire-and-forget here was the single biggest source of duplicates: when the
    // push failed we sent anyway, and the machine that inherited the lease five
    // minutes later had no idea this recipient had ever been touched. Failing
    // closed costs a delayed campaign; failing open costs somebody a message
    // they have already had.
    if (await isDriveEnabled()) {
      const announced = await announceQueueNow();
      if (!announced.ok) {
        await unmarkSending(camp.id, r.threadId);
        await holdQueue('announce-failed', announced.error || 'Could not publish the queue before sending.');
        return;
      }

      // The announce PULLED as well as pushed. If it brought back a 'sent' for
      // this recipient from another machine — and the merge always lets 'sent'
      // win — then they have already been messaged and this attempt has to be
      // abandoned. Cheap check, and it closes the last window in which two
      // machines mid-handover could both reach the same person.
      const afterAnnounce = await loadCampaigns();
      const claim = afterAnnounce.find((c) => c.id === camp.id)
        ?.recipients.find((x) => x.threadId === r.threadId);
      if (!claim || claim.status !== 'sending') {
        console.log(`[CRM] ${r.participantName} was resolved elsewhere while announcing — not sending`);
        scheduleTick(1_000);
        return;
      }
    }

    // Claim the turn before sending. Writing `lastCampaignId` up front (rather
    // than after) means a worker killed mid-send still advances the round-robin
    // on restart, so one campaign can't monopolize the queue by crashing.
    q.lastCampaignId = camp.id;
    q.credits = pick.credits;
    q.inFlight = { campaignId: camp.id, threadId: r.threadId, startedAt: now };
    await saveQueue(q);

    // Perform the actual send (navigates a tab, types, validates). Minutes can
    // pass in here, so everything below re-reads from storage.
    // Contact protection's look at the open thread — only when the store says
    // the conversation has been live lately (see wantTurnCheck).
    const pctx = policyFor(camp, policyCtxs);
    const holdIfTheirTurn = !!pctx && wantTurnCheck(pctx.policy, contactFacts(pctx.contact(r.threadId)), lastAutoSends(all).get(r.threadId), now, !!r.policyOverride);
    const result = await sendToRecipient(r, camp.dryRun, { skipIfUnread: !!camp.skipIfUnread, holdIfTheirTurn, requireSender: senderRequirementFor(camp), logTo: campaignWorkspace(camp) });

    q = await loadQueue();
    q.inFlight = undefined;

    const all2 = await loadCampaigns();
    const after = all2.find((c) => c.id === camp.id);

    // The user may have cancelled this campaign (or removed this recipient)
    // while we were sending. Either way the result is discarded — but the other
    // campaigns in the queue still need their turn, so we fall through to
    // scheduling rather than returning.
    const rr = after && after.status !== 'cancelled'
      ? after.recipients.find((x) => x.threadId === r.threadId)
      : undefined;

    let heldNow = false;
    if (after && rr) {
      const b = after.batches[after.batches.length - 1] || batch;
      if (result.sentAs) rr.sentAs = result.sentAs;
      if (!result.ok && result.failureKind === 'wrong-sender') {
        // Every later send would be refused the same way until the user
        // switches profile, so stop the queue instead of burning through
        // the list. The recipient goes back to pending; nothing was typed.
        rr.status = 'pending';
        rr.attempts = Math.max(0, rr.attempts - 1);
        rr.error = result.error;
        rr.errorKind = 'wrong-sender';
        rr.log = result.log;
        for (const c of all2) {
          if (c.status === 'running') { c.status = 'paused'; c.nextSendAt = undefined; }
        }
        after.cursor = Math.min(after.cursor, after.recipients.indexOf(rr));
        console.warn(`[CRM] sender guard refused a send — all running campaigns paused: ${result.error}`);
        void dispatchWebhook('message.failed', {
          campaign: { id: after.id, name: after.name, dryRun: after.dryRun },
          contact: { id: rr.threadId, name: rr.participantName, chatUrl: rr.chatUrl },
          error: rr.error || '',
          reason: 'wrong-sender',
          skipped: true,
        }, undefined, undefined, campaignWorkspace(after));
        await saveCampaigns(all2);
        await saveQueue(q);
        if (await isDriveEnabled()) await announceQueueNow();
        clearTick();
        return;
      }
      if (!result.ok && result.failureKind === 'their-turn') {
        // Seen in the chat: they're waiting on a reply. Nothing was typed, so
        // the attempt doesn't count and it isn't a failure — they stay pending,
        // held, until you've answered them (or choose Send anyway / Drop).
        rr.status = 'pending';
        rr.attempts = Math.max(0, rr.attempts - 1);
        rr.error = undefined;
        rr.errorKind = undefined;
        rr.failedAt = undefined;
        rr.hold = chatTurnHold(Date.now());
        rr.log = result.log;
        heldNow = true;
        await leaveReplyTask(after, rr.threadId, rr.participantName, policyCtxs);
        console.log(`[CRM] ${rr.participantName} is waiting on your reply — "${after.name}" holds its message`);
      } else if (result.ok) {
        rr.status = 'sent';
        rr.sentAt = Date.now();
        rr.batchIndex = b.index;
        rr.error = undefined;
        rr.errorKind = undefined;
        rr.failedAt = undefined;
        rr.log = result.log;
        b.count += 1;
        q.sentSinceBatchPause += 1;
        void dispatchWebhook('message.sent', {
          campaign: { id: after.id, name: after.name, dryRun: after.dryRun },
          contact: { id: rr.threadId, name: rr.participantName, chatUrl: rr.chatUrl },
          message: rr.renderedMessage,
          dryRun: after.dryRun,
        }, undefined, undefined, campaignWorkspace(after));
        // A dry run typed but never sent: nothing to react to.
        if (!after.dryRun) void fireMessageSentTriggers(rr.threadId, after.automationId, false, campaignWorkspace(after));
      } else {
        rr.status = 'error';
        rr.error = result.error;
        rr.errorKind = result.failureKind;
        rr.failedAt = Date.now();
        rr.batchIndex = b.index;
        rr.log = result.log;
        // Errors don't count toward batch pacing — only confirmed sends do.
        // The diagnostic log is deliberately NOT sent: it is long, it carries
        // page text, and an endpoint that wants it can be asked for it by hand.
        void dispatchWebhook('message.failed', {
          campaign: { id: after.id, name: after.name, dryRun: after.dryRun },
          contact: { id: rr.threadId, name: rr.participantName, chatUrl: rr.chatUrl },
          error: rr.error || '',
          reason: rr.errorKind || 'unconfirmed',
          // Tells a receiver "held back on purpose" apart from "went wrong".
          skipped: rr.errorKind === 'unread',
        }, undefined, undefined, campaignWorkspace(after));
        // Too many failures in a row: stop this campaign before it adds to
        // whatever is going wrong (failureStreak.ts). The rest of the queue
        // carries on.
        await autoPauseIfFailing(after);
      }
      // The cursor tracks position, and the recipient list can have shifted
      // under us, so re-derive it from where this recipient actually sits now
      // — never past someone still held earlier in the list.
      after.cursor = cursorAfter(after, after.recipients.indexOf(rr));
    } else {
      console.log(`[CRM] send finished for a campaign/recipient that is no longer queued — result discarded`);
    }

    sweepFinished(all2);

    // Decide the next delay: long pause after ~batchSize sends, else 2-4 min.
    // The pace is the LIVE Sending pace from Settings, read now, so a change
    // there reaches campaigns already queued — unless the campaign that just
    // sent had its pace overridden in the composer (effectivePace).
    const cfg = effectivePace(after || camp, await settingsPaceFor(after || camp));
    let delay: number;
    if (heldNow) {
      // Nothing was sent: a short, human-ish gap before the next person rather
      // than the full pace, and no step toward the batch pause.
      delay = randMs(20_000, 40_000);
    } else if (q.sentSinceBatchPause >= q.currentBatchTarget) {
      delay = randMs(cfg.pauseMinMs, cfg.pauseMaxMs);
      q.sentSinceBatchPause = 0;
      q.currentBatchTarget = nextBatchTarget(cfg);
      q.pausedForBatchUntil = Date.now() + delay;
      // The pause is global, so it ends every open batch, not just this one.
      for (const c of all2) {
        const ob = c.batches[c.batches.length - 1];
        if (ob && !ob.endedAt) ob.endedAt = Date.now();
      }
      console.log(`[CRM] Batch complete — pausing ${Math.round(delay / 60000)} min`);
    } else {
      delay = randMs(cfg.minDelayMs, cfg.maxDelayMs);
    }

    const stillRunnable = runnableCampaigns(all2).length > 0;
    q.nextSendAt = stillRunnable ? Date.now() + delay : undefined;
    mirrorQueueClock(all2, q);
    await saveCampaigns(all2);
    await saveQueue(q);

    // Publish the outcome and the new clock — blocking, for the same reason the
    // pre-send announce is. An unpublished 'sent' is exactly the record another
    // machine will fail to see, and then act on: the merge in campaigns.ts
    // protects a 'sent' recipient from being un-sent, but only once it has
    // actually reached Drive.
    if (await isDriveEnabled()) {
      const published = await announceQueueNow();
      if (!published.ok) {
        await holdQueue('sync-lost', published.error || 'The send outcome could not be published to Drive.');
        return;
      }
    }

    if (stillRunnable) scheduleTick(delay);
    else clearTick();
  } catch (e) {
    console.warn('[CRM] processTick error:', e);
  } finally {
    processing = false;
  }
}

function finishCampaign(c: Campaign): void {
  c.status = 'completed';
  c.completedAt = Date.now();
  c.nextSendAt = undefined;
  c.pausedForBatchUntil = undefined;
  const b = c.batches[c.batches.length - 1];
  if (b && !b.endedAt) b.endedAt = Date.now();
  console.log(`[CRM] Campaign "${c.name}" complete`);
  const tally = summarize(c);
  void dispatchWebhook('campaign.completed', {
    campaign: { id: c.id, name: c.name, dryRun: c.dryRun, skipIfUnread: !!c.skipIfUnread },
    total: tally.total,
    sent: tally.sent,
    failed: tally.errors,
  }, undefined, undefined, campaignWorkspace(c));
}

/**
 * The Sending pace from Settings in the campaign's own workspace (Settings are
 * per workspace). Undefined when the store can't be read, so the caller falls
 * back to the campaign's stored config rather than to the shipped defaults.
 */
async function settingsPaceFor(c: Campaign): Promise<CampaignConfig | undefined> {
  try {
    // No copy of the campaign's team on this computer: its Settings are
    // unknown, which is "use the campaign's own config", not the shipped
    // defaults (N3).
    const ws = campaignWorkspace(c);
    if (isTeamWorkspace(ws) && !(await readTeamCache(ws))) return undefined;
    return paceToConfig(readPace(await loadStoreIn(ws)));
  } catch (e) {
    console.warn('[CRM] could not read the Sending pace — using the campaign config', e);
    return undefined;
  }
}

// Before the central queue existed, pacing lived on the campaign itself and
// only one could run at a time. If we're starting up with no persisted queue
// but a campaign already in flight, carry that campaign's pacing across so the
// upgrade is invisible: the batch counter keeps counting, and the gap the user
// is already waiting out isn't skipped.
async function seedQueueFromLegacyCampaign(): Promise<void> {
  const q = await loadQueue();
  if (q.updatedAt !== 0) return; // queue already established — nothing to do

  const all = await loadCampaigns();
  // The old model allowed exactly one running campaign, so this is unambiguous.
  const legacy = all.find((c) => c.status === 'running');
  if (legacy) {
    q.sentSinceBatchPause = legacy.sentSinceBatchPause || 0;
    q.currentBatchTarget = legacy.currentBatchTarget || nextBatchTarget(legacy.config);
    q.nextSendAt = legacy.nextSendAt;
    q.pausedForBatchUntil = legacy.pausedForBatchUntil;
    q.lastCampaignId = legacy.id;
    console.log(`[CRM] Adopted in-flight campaign "${legacy.name}" into the send queue`);
  }
  await saveQueue(q);
}

// Nudge the queue after something changed (a campaign started, resumed, was
// paused…). Critically, this RESPECTS the existing clock: if the queue is
// already waiting out a gap or a batch pause, we re-arm the alarm for that
// same moment instead of sending now. Otherwise "start another campaign"
// would be a way to bypass the pacing that protects the account.
async function kickQueue(): Promise<void> {
  const q = await loadQueue();
  if (q.paused) return;
  ensureWatchdog();
  // Nothing to arm on a machine that isn't the sender — the control action that
  // led here has already been pushed to the one that is (see the callers).
  if (!(await canSendFromThisMachine())) return;
  const waitUntil = Math.max(q.nextSendAt || 0, q.pausedForBatchUntil || 0);
  const now = Date.now();
  if (waitUntil > now) { scheduleTick(waitUntil - now); return; }
  void processTick();
}

// ---- campaign control (called from dashboard messages) ----

// Queue a new campaign. There is deliberately no "one at a time" check any
// more: a campaign started while others are running simply joins the queue and
// starts taking turns. The pacing is shared, so this adds messages to send
// without adding to the rate at which they go out.
/** A new campaign's workspace (the one named, else the open one) and its name. */
async function workspaceStamp(ws?: string): Promise<{ workspace: string; workspaceName?: string }> {
  const workspace = ws || await getActiveWorkspaceId();
  if (!isTeamWorkspace(workspace)) return { workspace };
  const name = (await getWorkspaceInfo(workspace))?.name;
  return name ? { workspace, workspaceName: name } : { workspace };
}

async function startCampaign(
  input: NewCampaignInput,
): Promise<{ success: boolean; campaignId?: string; error?: string; queued?: number; alreadyQueued?: number }> {
  const scheduled = input.startAt != null;
  if (scheduled) {
    if (!(typeof input.startAt === 'number' && Number.isFinite(input.startAt) && input.startAt > Date.now())) {
      return { success: false, error: 'The start time has already passed — pick a later one, or send now.' };
    }
    if (!input.audience) return { success: false, error: 'A scheduled campaign needs to know who it is for.' };
    if (input.stopAt != null && !(input.stopAt > input.startAt)) {
      return { success: false, error: 'The stop time has to be after the start time.' };
    }
  } else if (!input.recipients || input.recipients.length === 0) {
    return { success: false, error: 'No recipients selected.' };
  }
  if (!input.template || !input.template.trim()) {
    return { success: false, error: 'Template message is empty.' };
  }
  if (input.stopAt != null && !(typeof input.stopAt === 'number' && input.stopAt > Date.now())) {
    return { success: false, error: 'The stop time has already passed — pick a later one, or leave it blank.' };
  }
  if (scheduled) {
    // Nobody is resolved, logged or messaged yet: that all happens at the
    // start time, in startDueScheduled. The watchdog keeps the minute.
    const camp = createCampaign({ ...input, source: readCampaignSource(input.source), recipients: [], ...(await workspaceStamp(input.workspace)) });
    await upsertCampaign(camp);
    await placeNewCampaign(camp.id, input.placement);
    pushQueueSoon();
    return { success: true, campaignId: camp.id, queued: 0 };
  }

  let alreadyQueued = 0;
  if (input.skipAlreadyQueued) {
    const fresh = withoutAlreadyQueued(await loadCampaigns(), input.template, input.recipients);
    alreadyQueued = input.recipients.length - fresh.length;
    if (fresh.length === 0) {
      return { success: false, alreadyQueued, error: 'Everyone is already waiting to be sent this message.' };
    }
    input = { ...input, recipients: fresh };
  }

  // Arrives in a message, so only the shape History can draw is kept. A
  // single-route count is of whoever is actually queued, after the drop above.
  const source = readCampaignSource(input.source);
  if (alreadyQueued && source?.parts.length === 1 && source.parts[0].count !== undefined) {
    source.parts[0].count = input.recipients.length;
  }
  input = { ...input, source };

  // Recorded so its failure alerts show only in this workspace (Campaign.workspace).
  const camp = createCampaign({ ...input, ...(await workspaceStamp(input.workspace)) });
  camp.startedAt = Date.now();
  await upsertCampaign(camp);
  await placeNewCampaign(camp.id, input.placement);
  // The exact message each recipient will get (variations already rolled),
  // into their history. A log write failing must not undo a queued campaign.
  try {
    await mutateStoreIn(campaignWorkspace(camp), [{
      op: 'logQueued',
      at: camp.startedAt,
      dryRun: camp.dryRun,
      entries: camp.recipients.map((r) => ({ conversationId: r.threadId, message: r.renderedMessage })),
    }]);
  } catch (e) {
    console.warn('[CRM] could not log queued messages', e);
  }
  void dispatchWebhook('campaign.started', {
    campaign: { id: camp.id, name: camp.name, dryRun: camp.dryRun, skipIfUnread: !!camp.skipIfUnread },
    recipientCount: camp.recipients.length,
  }, undefined, undefined, campaignWorkspace(camp));
  await kickQueue();
  return { success: true, campaignId: camp.id, queued: camp.recipients.length, alreadyQueued };
}

// Pausing/cancelling ONE campaign leaves the rest of the queue running — the
// tick alarm stays armed, and the next tick just picks somebody else.
async function pauseCampaign(id: string): Promise<{ success: boolean }> {
  const c = await getCampaign(id);
  if (!c) return { success: false };
  c.status = 'paused';
  c.nextSendAt = undefined;
  c.pausedForBatchUntil = undefined;
  await upsertCampaign(c);
  await kickQueue();
  return { success: true };
}

async function resumeCampaign(id: string, acknowledgeRisk = false): Promise<{ success: boolean; error?: string; needsRiskAck?: boolean }> {
  const c = await getCampaign(id);
  if (!c) return { success: false, error: 'Campaign not found.' };
  if (pastStopAt(c)) {
    return { success: false, error: 'This campaign is past its stop time. Move the stop time later (or clear it) to resume.' };
  }
  // Within 24h of pausing itself for failures: only with the warning seen.
  if (resumeIsRisky(c) && !acknowledgeRisk) {
    return { success: false, needsRiskAck: true, error: RESUME_RISK_WARNING };
  }
  if (c.pausedReason === 'failure-streak') clearAutoPause(c);
  c.resumeAt = undefined;
  if (c.pausedReason === 'workspace-lost') {
    // The user saw why and chose to go on: the rest send without history.
    c.workspaceLossAccepted = true;
    c.pausedReason = undefined;
    // A scheduled one that was stopped before it started goes back to waiting.
    if (c.audience && c.recipients.length === 0 && typeof c.startAt === 'number' && !c.startedAt) {
      c.status = 'scheduled';
      await upsertCampaign(c);
      await kickQueue();
      return { success: true };
    }
  }
  c.status = 'running';
  await upsertCampaign(c);
  await kickQueue();
  return { success: true };
}

/**
 * Set or clear the time a paused campaign turns itself back on
 * (Campaign.resumeAt). The user's choice only — an automatic pause never sets
 * one. A time inside the 24h risk window needs the warning acknowledged.
 */
async function setCampaignResumeAt(id: string, resumeAt: number | null, acknowledgeRisk = false): Promise<{ success: boolean; error?: string; needsRiskAck?: boolean }> {
  const c = await getCampaign(id);
  if (!c) return { success: false, error: 'That campaign no longer exists.' };
  if (c.status !== 'paused') return { success: false, error: 'Only a paused campaign can be set to resume later.' };
  if (resumeAt !== null) {
    if (!Number.isFinite(resumeAt) || resumeAt <= Date.now()) return { success: false, error: 'Pick a time in the future — or use Resume.' };
    if (c.stopAt && resumeAt >= c.stopAt) return { success: false, error: 'That is after its stop time. Move the stop time first.' };
    if (resumeIsRisky(c, resumeAt) && !acknowledgeRisk) {
      return { success: false, needsRiskAck: true, error: RESUME_RISK_WARNING };
    }
    c.resumeAt = resumeAt;
  } else {
    c.resumeAt = undefined;
  }
  await upsertCampaign(c);
  return { success: true };
}

async function cancelCampaign(id: string): Promise<{ success: boolean }> {
  const c = await getCampaign(id);
  if (!c) return { success: false };
  c.status = 'cancelled';
  c.completedAt = Date.now();
  c.nextSendAt = undefined;
  c.pausedForBatchUntil = undefined;
  await upsertCampaign(c);
  await kickQueue();
  return { success: true };
}

/**
 * Move a scheduled campaign's start time, or (startAt null) start it now. Its
 * audience is resolved when it actually starts either way.
 */
async function rescheduleCampaign(id: string, startAt: number | null): Promise<{ success: boolean; error?: string }> {
  const all = await loadCampaigns();
  const c = all.find((x) => x.id === id);
  if (!c) return { success: false, error: 'That campaign no longer exists.' };
  if (c.status !== 'scheduled') return { success: false, error: 'This campaign has already started.' };
  const now = Date.now();
  if (startAt !== null) {
    if (!Number.isFinite(startAt) || startAt <= now) return { success: false, error: 'Pick a time in the future — or use Start now.' };
    if (c.stopAt && c.stopAt <= startAt) return { success: false, error: 'That is after its stop time. Move the stop time first.' };
    c.startAt = startAt;
    await saveCampaigns(all);
    pushQueueSoon();
    return { success: true };
  }
  if (pastStopAt(c, now)) return { success: false, error: 'Its stop time has already passed.' };
  c.startAt = now;
  // Starting is the sender's job (it resolves the audience). If this machine
  // is the sender, do it right away rather than waiting for the next minute.
  if (await canSendFromThisMachine()) await startDueScheduled(all, now);
  await saveCampaigns(all);
  pushQueueSoon();
  await kickQueue();
  return { success: true };
}

/**
 * Set, move or clear a campaign's stop time (Campaign.stopAt).
 *
 * On a live campaign the new time has to be in the future — "stop now" is
 * Cancel. On a campaign the stop time already ended, moving it later (or
 * clearing it) brings the campaign back as PAUSED with the not-sent people
 * still queued: the holiday list that ran out of day can be finished tomorrow,
 * but only after an explicit Resume, same as a requeue.
 */
async function setCampaignStopAt(id: string, stopAt: number | null): Promise<{ success: boolean; error?: string }> {
  const c = await getCampaign(id);
  if (!c) return { success: false, error: 'That campaign no longer exists.' };
  if (stopAt !== null && !Number.isFinite(stopAt)) {
    return { success: false, error: 'That is not a valid time.' };
  }
  if (stopAt !== null && stopAt <= Date.now()) {
    return { success: false, error: 'Pick a time in the future — to stop it now, use Cancel.' };
  }
  if (c.status === 'scheduled' && stopAt !== null && c.startAt && stopAt <= c.startAt) {
    return { success: false, error: 'The stop time has to be after the start time.' };
  }
  const live = c.status === 'running' || c.status === 'paused' || c.status === 'scheduled';
  if (!live && !(c.status === 'cancelled' && c.stoppedAtDeadline)) {
    return { success: false, error: 'This campaign has already finished.' };
  }
  if (stopAt === null) delete c.stopAt;
  else c.stopAt = stopAt;
  if (!live) {
    c.status = 'paused';
    c.stoppedAtDeadline = undefined;
    c.completedAt = undefined;
  }
  await upsertCampaign(c);
  if (c.status === 'running') await kickQueue();
  return { success: true };
}

/**
 * File a campaign away from Past sends, or bring it back.
 *
 * Refused while the campaign is still live. Archiving hides it and silences
 * its failure notices, which for something still sending would mean messages
 * going out with no way to see them — pause or cancel it first.
 */
async function setCampaignArchived(id: string, archived: boolean): Promise<{ success: boolean; error?: string }> {
  const c = await getCampaign(id);
  if (!c) return { success: false, error: 'That campaign no longer exists.' };
  if (archived && (c.status === 'running' || c.status === 'paused')) {
    return { success: false, error: 'Cancel or finish this campaign before archiving it.' };
  }
  if (!!c.archived === archived) return { success: true };
  c.archived = archived;
  await upsertCampaign(c);
  return { success: true };
}

// ---- queue control ----
//
// Distinct from pausing a campaign: this stops the processor itself, so
// nothing goes out from any campaign until it's resumed. Campaign statuses are
// left untouched, so resuming picks up exactly where it left off.
async function pauseQueue(): Promise<{ success: boolean }> {
  const q = await loadQueue();
  q.paused = true;
  // `nextSendAt` is deliberately left in place: resuming should serve out
  // whatever gap was still owed, not restart the clock at zero. Otherwise
  // pause-then-resume would be a way to send the next message early.
  await saveQueue(q);
  const all = await loadCampaigns();
  mirrorQueueClock(all, q);
  await saveCampaigns(all);
  clearTick();
  return { success: true };
}

async function resumeQueue(): Promise<{ success: boolean; error?: string }> {
  const q = await loadQueue();
  q.paused = false;
  // Drop a batch pause that expired while the queue was stopped, rather than
  // making the user wait it out twice.
  if (q.pausedForBatchUntil && q.pausedForBatchUntil <= Date.now()) q.pausedForBatchUntil = undefined;
  await saveQueue(q);

  // Resume is also the natural "try again now" button when the queue is held on
  // a sync failure, so take the opportunity rather than making the user wait for
  // the watchdog. It still only clears against a real round trip — pressing
  // Resume cannot talk this machine into sending blind.
  if (await getSendHold()) {
    if (!(await tryReleaseHold())) {
      const hold = await getSendHold();
      return {
        success: false,
        error: hold
          ? `Still can't reach Google Drive — the queue stays held so nobody gets messaged twice. (${hold.detail})`
          : 'The send queue moved to another machine while this one was held.',
      };
    }
  }

  await kickQueue();
  return { success: true };
}

async function setQueueMode(mode: QueueMode): Promise<{ success: boolean; error?: string }> {
  if (mode !== 'interleave' && mode !== 'sequential') {
    return { success: false, error: 'Unknown queue mode.' };
  }
  const q = await loadQueue();
  q.mode = mode;
  // With a single stage the two buttons are that stage's mix.
  if (q.plan && q.plan.stages.length === 1) q.plan = updateStage(q.plan, q.plan.stages[0].id, { mix: mode === 'sequential' ? 'ordered' : 'share' });
  await saveQueue(q);
  return { success: true };
}

// The send plan as the dashboard edited it (stages, shares, order). Replaced
// whole: the dashboard materializes it from what the user was looking at.
async function setSendPlan(raw: unknown): Promise<{ success: boolean; error?: string }> {
  const plan = sanitizePlan(raw);
  if (!plan || plan.stages.length === 0) return { success: false, error: 'That send plan could not be read.' };
  const q = await loadQueue();
  q.plan = plan;
  q.mode = derivedMode(plan);
  await saveQueue(q);
  // A change can release a held stage or put a different campaign next.
  await kickQueue();
  return { success: true };
}

// Where the composer asked a new campaign to go. 'after' with share 1 is where
// an unplaced campaign goes anyway, so it writes nothing.
async function placeNewCampaign(id: string, req: PlacementRequest | undefined): Promise<void> {
  if (!req || (req.where === 'after' && clampShare(req.share ?? 1) === 1)) return;
  const all = await loadCampaigns();
  const q = await loadQueue();
  const others = all.filter((c) => c.id !== id);
  const base = materialize(q.plan, q.mode, others.map((c) => ({ id: c.id, startedAt: c.startedAt || c.createdAt, live: isPlanLive(c) })));
  const firstLive = firstLiveStageIndex(base, others);
  q.plan = placeNew(base, id, req, firstLive);
  q.mode = derivedMode(q.plan);
  await saveQueue(q);
}

// Drop a single recipient from a campaign's queue (e.g. sent in error, or the
// user changed their mind). Refuses to touch one that's actively mid-send —
// that recipient is about to be written back by the in-flight processTick,
// and removing it out from under that write would race.
async function removeCampaignRecipient(id: string, threadId: string): Promise<{ success: boolean; error?: string }> {
  const c = await getCampaign(id);
  if (!c) return { success: false, error: 'Campaign not found.' };
  const idx = c.recipients.findIndex((r) => r.threadId === threadId);
  if (idx === -1) return { success: false, error: 'Recipient not found.' };
  if (c.recipients[idx].status === 'sending') {
    return { success: false, error: 'That message is sending right now — try again in a moment.' };
  }
  c.recipients.splice(idx, 1);
  if (idx < c.cursor) c.cursor -= 1;
  await upsertCampaign(c);
  return { success: true };
}

// Contact protection's two answers to a held recipient (Waiting on you).
// "Send anyway" skips the policy for that one send; "Drop" leaves them out of
// this campaign as a deliberate skip.
async function resolveHeldRecipient(id: string, threadId: string, action: 'send' | 'drop'): Promise<{ success: boolean; error?: string }> {
  const c = await getCampaign(id);
  if (!c) return { success: false, error: 'Campaign not found.' };
  const ok = action === 'send' ? sendAnyway(c, threadId) : dropHeld(c, threadId, Date.now());
  if (!ok) return { success: false, error: 'They are no longer waiting in this campaign.' };
  await upsertCampaign(c);
  if (c.status === 'running') await kickQueue();
  return { success: true };
}

// Put a failed recipient back in the queue for another attempt. The cursor
// only ever moves forward, so it must be rewound to (or before) this
// recipient's index or processTick would just skip past it again. A campaign
// that already finished/was cancelled is revived as 'paused' so the resend
// requires an explicit Resume rather than silently kicking off.
async function requeueCampaignRecipient(id: string, threadId: string): Promise<{ success: boolean; error?: string }> {
  const c = await getCampaign(id);
  if (!c) return { success: false, error: 'Campaign not found.' };
  const idx = c.recipients.findIndex((r) => r.threadId === threadId);
  if (idx === -1) return { success: false, error: 'Recipient not found.' };
  if (c.recipients[idx].status !== 'error') {
    return { success: false, error: 'Only failed messages can be requeued.' };
  }

  c.recipients[idx].status = 'pending';
  c.recipients[idx].error = undefined;
  c.recipients[idx].errorKind = undefined;
  c.recipients[idx].failedAt = undefined;
  c.cursor = Math.min(c.cursor, idx);

  if (c.status === 'completed' || c.status === 'cancelled') {
    c.status = 'paused';
    c.completedAt = undefined;
    c.pausedForBatchUntil = undefined;
    c.nextSendAt = undefined;
  }

  await upsertCampaign(c);
  // Queued again, with the same frozen wording — log it like the first time.
  try {
    await mutateStoreIn(campaignWorkspace(c), [{
      op: 'logQueued', at: Date.now(), dryRun: c.dryRun,
      entries: [{ conversationId: threadId, message: c.recipients[idx].renderedMessage }],
    }]);
  } catch (e) {
    console.warn('[CRM] could not log requeued message', e);
  }
  if (c.status === 'running') await kickQueue();
  return { success: true };
}

// Watchdog: catch stalls (worker killed mid-step, missed alarm, etc.) and keep
// this machine's place in the multi-machine picture.
//
// This is also the heartbeat: every pass republishes this machine's presence and
// re-runs the sender election, which is what makes the switchover automatic. A
// machine that sleeps, quits the browser, or loses its network stops
// heartbeating, its lease lapses after LEASE_TTL_MS, and the next machine to run
// this function elects itself and picks the queue up where it was left.
async function watchdog(): Promise<void> {
  // Reconcile any Drive write that didn't land (offline, worker killed mid-flush).
  void flushDriveIfDirty();

  // Renew the Google access token on a schedule, from a worker that is awake and
  // has a minute to spare, rather than lazily at the moment a send needs it.
  // Renewal happening on the send path is how an ordinary hourly token rollover
  // used to turn into a stalled campaign.
  if (await isDriveEnabled()) void ensureFreshToken();

  // If this machine is holding the queue because sync broke, this is where it
  // gets to come back — but only against evidence, and at most a minute late.
  if (await getSendHold()) {
    if (await tryReleaseHold()) void kickQueue();
    return;
  }

  const hb = await heartbeatIfSynced();
  await maybeSyncQueue(hb?.presence);

  // Stop times are kept on the minute even when nothing else would wake the
  // sender — the queue paused, a batch pause running, or the gap to the next
  // send longer than the time left. Sender only, and never mid-send: that send
  // is about to write its own outcome back over this list.
  if (!processing && (await canSendFromThisMachine())) {
    const list = await loadCampaigns();
    const started = await startDueScheduled(list);
    const resumed = resumeDue(list);
    const expired = sweepExpired(list);
    if (started || resumed || expired) {
      mirrorQueueClock(list, await loadQueue());
      await saveCampaigns(list);
      pushQueueSoon();
      if (started || resumed) void kickQueue();
    }
  }

  // A machine that has just inherited the queue shouldn't sit out the rest of
  // this pass waiting for a tick alarm the previous holder was going to fire.
  if (hb?.tookOver) { void kickQueue(); return; }

  const q = await loadQueue();
  if (q.paused) return;
  if (!(await canSendFromThisMachine())) return;
  const now = Date.now();
  if (q.pausedForBatchUntil && q.pausedForBatchUntil > now) return; // legitimately pausing
  if (q.nextSendAt && q.nextSendAt > now + 5_000) return;           // legitimately waiting
  if (q.scheduleWaitUntil && q.scheduleWaitUntil > now + 5_000) return; // outside the Sending schedule

  // A send that's genuinely in flight can run for minutes; `processing` guards
  // it within one worker lifetime, and this guards across a restart.
  if (q.inFlight && now - q.inFlight.startedAt < 5 * 60_000) return;

  const all = await loadCampaigns();
  if (!pickNext(all, q)) return; // nothing to do — not a stall
  void processTick();
}

// ---- daily report ----
//
// See dailyReport.ts. Checked every few minutes; sent by the sending machine
// only, so two open browsers don't each send it. The log entry and the "sent
// today" mark are written in one store write, and synced, so the next machine
// to check sees it is done.

function ensureDailyReportAlarm(): void {
  try {
    chrome.alarms?.get(DAILY_REPORT_ALARM, (existing) => {
      void chrome.runtime.lastError;
      if (existing) return;
      try { chrome.alarms?.create(DAILY_REPORT_ALARM, { delayInMinutes: 1, periodInMinutes: REPORT_CHECK_MINUTES }); }
      catch (e) { console.warn('[CRM] alarms unavailable (daily report):', e); }
    });
  } catch (e) { console.warn('[CRM] alarms unavailable (daily report):', e); }
}

/** Send the report to its webhook and log the outcome. */
async function sendDailyReport(trigger: 'scheduled' | 'test', cfg: DailyReportConfig, wsIn?: string): Promise<ReportDelivery[]> {
  const now = Date.now();
  // The report's own workspace, fixed now: its numbers come from there and its
  // "sent today" goes back there, even if the user switches while it's being
  // delivered — otherwise the log lands elsewhere and it sends again (N5).
  const ws = wsIn || await getActiveWorkspaceId();
  const metrics = computeReportMetrics((await freshStoreIn(ws)) || await loadStoreIn(ws), now);
  // What contact protection held back today, from this workspace's campaigns.
  try {
    const mine = (await loadCampaigns()).filter((c) => campaignWorkspace(c) === ws);
    metrics.protection = protectionSummary(mine, now - 24 * 60 * 60 * 1000, now);
  } catch (e) {
    console.warn('[CRM] daily report: could not count contact protection holds', e);
  }
  const test = trigger === 'test';
  const out: ReportDelivery[] = [];
  const channels = reportChannels(cfg);
  if (channels.includes('webhook')) {
    const payload = buildReportPayload(cfg, metrics, test);
    const d = await deliver(reportHook(cfg), payload);
    out.push({
      at: d.at, channel: 'webhook', ok: d.ok, trigger, target: cfg.webhookUrl, payload,
      ...(d.status !== undefined ? { status: d.status } : {}), ...(d.error ? { error: d.error } : {}),
    });
  }
  await withStoreLock(async () => {
    const store = await loadStoreIn(ws);
    const day = trigger === 'scheduled' ? localDay(now) : null;
    await saveStoreIn(ws, { ...store, settings: appendReportLog(store.settings, out, day) });
  });
  if (isTeamWorkspace(ws) && ws !== await getActiveWorkspaceId()) void teamService.syncTeam(ws);
  console.info(`[CRM] Daily report (${trigger}): ${out.map((d) => `${d.channel} ${d.ok ? 'ok' : `failed — ${d.error}`}`).join('; ') || 'no channels'}`);
  return out;
}

let dailyReportRunning: Promise<void> | null = null;

/** One check at a time, so an overlapping alarm can't send the report twice. */
function runDailyReportIfDue(): Promise<void> {
  if (dailyReportRunning) return dailyReportRunning;
  dailyReportRunning = (async () => {
    try {
      if (!(await canSendFromThisMachine())) return;
      // Each workspace's own report, open or not (F11).
      for (const ws of await scheduledWorkspaces()) {
        const store = await loadStoreIn(ws);
        const cfg = readReportConfig(store.settings);
        if (!isReportDue(cfg, readReportLog(store.settings), Date.now())) continue;
        // A report configured in a team workspace is shared by every member;
        // like scheduled automations, only the owner's machine sends it.
        if (!(await teamService.mayRunScheduledAutomations(undefined, ws))) continue;
        await sendDailyReport('scheduled', cfg, ws);
      }
    } catch (e) {
      console.warn('[CRM] Daily report check failed:', e);
    }
  })().finally(() => { dailyReportRunning = null; });
  return dailyReportRunning;
}

// ---- team workspaces (see teamService.ts, docs/TEAM_WORKSPACES.md) ----

const teamService = makeTeamService({
  client: makeTeamClient({
    baseUrl: SUPABASE_URL,
    anonKey: SUPABASE_ANON_KEY,
    getToken: getAccessToken,
    fetch: (input, init) => fetch(input, init),
  }),
  withStoreLock,
  isPro: async () => (await getEntitlement()).isPro,
  myEmail: async () => (await getStoredSession())?.email || null,
  // Hold teammate-changed webhooks/automations until approved here (A1).
  onPulled: async (teamId, before, after) => {
    await writeTrustState(applyPull(await readTrustState(), teamId, before, after));
  },
});

function ensureTeamSyncAlarm(): void {
  try {
    chrome.alarms?.get(TEAM_SYNC_ALARM, (existing) => {
      void chrome.runtime.lastError;
      if (existing) return;
      try {
        chrome.alarms?.create(TEAM_SYNC_ALARM, { delayInMinutes: TEAM_SYNC_PERIOD_MINUTES, periodInMinutes: TEAM_SYNC_PERIOD_MINUTES });
      } catch (e) { console.warn('[CRM] alarms unavailable (team sync):', e); }
    });
  } catch (e) { console.warn('[CRM] alarms unavailable (team sync):', e); }
}

// A save in a team workspace marks it dirty and bumps the store revision; push
// it shortly after (debounced inside the service).
try {
  chrome.storage?.onChanged.addListener((changes, area) => {
    if (area === 'local' && Object.keys(changes).some(isStoreChangeKey)) void teamService.onStoreChanged();
  });
} catch (e) {
  console.warn('[CRM] could not register team sync listener:', e);
}

try {
  chrome.alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name === TICK_ALARM) processTick();
    else if (alarm.name === DAILY_REPORT_ALARM) void runDailyReportIfDue();
    else if (alarm.name === WATCHDOG_ALARM) { watchdog(); void replayPendingWrites(); }
    else if (alarm.name === DRIVE_SYNC_ALARM) void syncDriveNow();
    else if (alarm.name === ENTITLEMENT_ALARM) void refreshEntitlement().catch(() => { /* offline — cache stands */ });
    else if (alarm.name === AUTOMATION_ALARM) void runDueAutomations();
    else if (alarm.name === INBOUND_ALARM) void pollInboundNow();
    else if (alarm.name === TEAM_SYNC_ALARM) void teamService.onAlarm();

  });
} catch (e) {
  console.warn('[CRM] could not register alarm listener:', e);
}

// Re-arm the watchdog whenever the worker spins up. The queue seed runs first
// so the watchdog's first pass (a minute out) sees real pacing rather than an
// empty queue that looks overdue.
void seedQueueFromLegacyCampaign();
ensureWatchdog();
// Edits left in the outbox when the worker last stopped (or that tabs queued
// while it was stuck). A short wait so startup's own reads go first.
setTimeout(() => void replayPendingWrites(), 5_000);
ensureDriveSync();
ensureEntitlementCheck();
ensureAutomationAlarm();
ensureInboundAlarm();
ensureDailyReportAlarm();
ensureTeamSyncAlarm();
void teamService.syncActiveTeam();


// On startup, push up any local edits that didn't reach Drive last session.
void flushDriveIfDirty();

// Announce this machine and reconcile the shared queue immediately, rather than
// waiting up to a minute for the first watchdog pass. This is what makes opening
// the browser on a second machine show the real queue straight away — and what
// lets it take over promptly if the machine that was sending is gone.
void (async () => {
  const hb = await heartbeatIfSynced();
  await maybeSyncQueue(hb?.presence);
  if (hb?.isSender) void kickQueue();
})();

// If the sender tab is closed, forget it so the next send opens a fresh one.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const stored = await getStoredSenderTab();
  if (stored === tabId) await setStoredSenderTab(null);
});

/**
 * The workspace a page or popup request is about: the one it says it was
 * showing (payload.workspace), else the open one as the message arrives. Older
 * pages don't say, which is the best that can be done for them (N10).
 */
async function requestWorkspace(request: { workspace?: unknown; payload?: { workspace?: unknown } }): Promise<string> {
  // Top level for handlers whose payload IS the record (ADD_TAG's tag), so the
  // stamp never ends up stored inside it.
  const w = request?.workspace ?? request?.payload?.workspace;
  return typeof w === 'string' && w ? w : getActiveWorkspaceId();
}

/** Campaigns of workspace `from` now belong to `to` (a deleted team merged into it). */
async function repointCampaigns(from: string, to: string): Promise<void> {
  const all = await loadCampaigns();
  const name = to === PERSONAL_WORKSPACE ? undefined : (await getWorkspaceInfo(to))?.name;
  let changed = false;
  for (const c of all) {
    if (campaignWorkspace(c) !== from) continue;
    c.workspace = to;
    if (name) c.workspaceName = name; else delete c.workspaceName;
    c.updatedAt = Date.now();
    changed = true;
  }
  if (changed) { await saveCampaigns(all); pushQueueSoon(); }
}

// ---- message router ----

// Control actions that change the shared queue. Whichever machine the user did
// it on has to get the change out to the others — above all to the one actually
// sending, which is the machine that has to act on it. Handled in one place so a
// new control action can't quietly end up local-only.
const QUEUE_MUTATING = new Set([
  'START_CAMPAIGN', 'PAUSE_CAMPAIGN', 'RESUME_CAMPAIGN', 'CANCEL_CAMPAIGN',
  'PAUSE_QUEUE', 'RESUME_QUEUE', 'SET_QUEUE_MODE', 'SET_SEND_PLAN',
  'REMOVE_CAMPAIGN_RECIPIENT', 'REQUEUE_CAMPAIGN_RECIPIENT', 'SET_CAMPAIGN_STOP_AT', 'RESCHEDULE_CAMPAIGN',
  'SET_CAMPAIGN_RESUME_AT',
]);

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // Caller check first (security review B3): the Messenger content script gets
  // only the actions it uses; anything not ours gets nothing.
  const refusal = refuseMessage(classifySender(sender, chrome.runtime.id, chrome.runtime.getURL('')), request?.type);
  if (refusal) {
    console.warn('[CRM] refused message:', refusal);
    sendResponse({ success: false, ok: false, error: refusal });
    return false;
  }
  (async () => {
    try {
      switch (request.type) {
        case 'GET_CONVERSATIONS': {
          const store = await loadStore();
          sendResponse({ conversations: Object.values(store.conversations) });
          break;
        }
        case 'ADD_CONVERSATION': {
          // Ids become object keys: refuse __proto__ and other odd shapes (B8).
          if (!isSafeId(request.payload?.id)) { sendResponse({ success: false, error: 'Invalid id' }); break; }
          const ws = await requestWorkspace(request);
          await withStoreLock(async () => {
            const store = await loadStoreIn(ws);
            store.conversations[request.payload.id] = request.payload;
            await saveStoreIn(ws, store);
          });
          sendResponse({ success: true });
          break;
        }
        case 'UPDATE_CONVERSATION': {
          if (!isSafeId(request.payload?.id)) { sendResponse({ success: false, error: 'Invalid id' }); break; }
          const ws = await requestWorkspace(request);
          const ok = await withStoreLock(async () => {
            const store = await loadStoreIn(ws);
            const existing = store.conversations[request.payload.id];
            if (!existing) return false;
            store.conversations[request.payload.id] = {
              ...existing,
              ...request.payload.updates,
              updatedAt: Date.now(),
            };
            await saveStoreIn(ws, store);
            return true;
          });
          sendResponse(ok ? { success: true } : { success: false, error: 'Conversation not found' });
          break;
        }
        case 'ADD_TAG': {
          if (!isSafeId(request.payload?.id)) { sendResponse({ success: false, error: 'Invalid id' }); break; }
          const ws = await requestWorkspace(request);
          await withStoreLock(async () => {
            const store = await loadStoreIn(ws);
            // updatedAt stamped here so the popup (a plain script that can't
            // import storage.ts) doesn't have to know about the merge rule.
            store.tags[request.payload.id] = { ...request.payload, color: safeColor(request.payload.color), updatedAt: Date.now() };
            await saveStoreIn(ws, store);
          });
          sendResponse({ success: true });
          break;
        }
        case 'DELETE_TAG': {
          const ws = await requestWorkspace(request);
          await withStoreLock(async () => {
            const store = await loadStoreIn(ws);
            delete store.tags[request.payload.tagId];
            const ts = Date.now();
            for (const convId of Object.keys(store.conversations)) {
              store.conversations[convId] = removeTagsFrom(store.conversations[convId], [request.payload.tagId], ts);
            }
            await saveStoreIn(ws, store);
          });
          sendResponse({ success: true });
          break;
        }
        case 'GET_STORE': {
          // Coalesced and briefly cached in storage.ts, so the several tabs that
          // ask on their own repaint timers share one underlying read.
          const store = await loadStore();
          sendResponse(store);
          break;
        }
        // The single write path for content scripts. See mutations.ts for why
        // they no longer hand over whole stores.
        case 'MUTATE_STORE': {
          if (!(await isSignedIn())) {
            sendResponse({ success: false, changed: false, error: 'Signed out', result: { ok: false, pending: 0, itemLimitReached: false, signedOut: true, reason: 'Sign in to save contacts.' } });
            break;
          }
          // `here`: the user asked to save in the open workspace regardless.
          const pageMutations = (request.payload?.mutations || []) as Mutation[];
          // `workspace`: what the page was showing (N10); absent from older pages.
          const pageWs = typeof request.payload?.workspace === 'string' && request.payload.workspace ? request.payload.workspace : undefined;
          const entry: WriteEntry = {
            id: typeof request.payload?.outboxId === 'string' ? request.payload.outboxId : '',
            at: writeIdAt(String(request.payload?.outboxId || '')) || Date.now(),
            mutations: pageMutations,
            ...(pageWs ? { workspace: pageWs } : {}),
            ...(request.payload?.here ? { here: true } : {}),
            ...(typeof request.payload?.target === 'string' ? { target: request.payload.target } : {}),
          };
          // Queued in the outbox by the page: applied once and in order, even
          // when the page's retry and the minute replay both deliver it.
          sendResponse(isWriteKey(entry.id) ? await applyPageWrite(entry) : await runPageWrite(entry));
          break;
        }
        case 'LOG_CAMPAIGN_SEND': {
          const p = request.payload || {};
          sendResponse({ ok: await logCampaignSend(String(p.workspace || ''), String(p.threadId || ''), String(p.message || ''), !!p.dryRun) });
          break;
        }
        case 'MOVE_CONTACT': {
          if (!(await isSignedIn())) { sendResponse({ ok: false, error: 'Signed out' }); break; }
          sendResponse(await moveContact(String(request.payload?.conversationId || ''), String(request.payload?.to || '')));
          break;
        }
        case 'CONTACT_ELSEWHERE': {
          sendResponse({ workspaces: await contactElsewhere(String(request.payload?.threadId || '')) });
          break;
        }
        case 'ADVANCE_FUNNEL': {
          // The popup's advance icon on a funnel tag chip. The edits are worked
          // out here, against the store as it is now, rather than from the
          // popup's few-seconds-old snapshot.
          if (!(await isSignedIn())) {
            sendResponse({ success: false, error: 'Signed out' });
            break;
          }
          const conversationId = String(request.payload?.conversationId || '');
          const tagId = String(request.payload?.tagId || '');
          const ws = await requestWorkspace(request);
          const current = await loadStoreIn(ws);
          const conv = current.conversations[conversationId];
          const edits = conv ? advanceEditsFor(conv, tagId, current.tags, current.tagGroups) : { add: [], remove: [] };
          if (isNoOpStageEdit(edits)) {
            sendResponse({ success: true, changed: false, store: current });
            break;
          }
          // Remove first, in one call, so the contact is never at two stages
          // of an exclusive funnel (same order as the in-page panel).
          const mutations: Mutation[] = [];
          if (edits.remove.length) mutations.push({ op: 'removeTags', conversationId, tagIds: edits.remove });
          if (edits.add.length) mutations.push({ op: 'addTags', conversationId, tagIds: edits.add });
          sendResponse(await mutateStoreIn(ws, mutations));
          break;
        }
        case 'SET_STORE': {
          if (!(await isSignedIn())) {
            sendResponse({ success: false, result: { ok: false, pending: 0, itemLimitReached: false, signedOut: true, reason: 'Sign in to save contacts.' } });
            break;
          }
          // Whole-store replace (dashboard/popup import). Takes the same lock so
          // it can't interleave with a content script's mutation.
          const incoming = request.payload as Store;
          const result = await withStoreLock(async () => {
            // Read the outgoing store INSIDE the lock, so the "before" snapshot
            // the webhook diff runs against is the one this write replaced and
            // not whatever was there when the message arrived.
            const before = await loadStore();
            const saved = await saveStore(incoming);
            // Refused (another workspace's copy, read-only, signed out): nothing
            // changed, so nothing is reported — the diff would compare two
            // different workspaces and invent events (N2).
            if (!saved.ok && saved.pending === 0) return saved;
            const ws = before.workspace || await getActiveWorkspaceId();
            void fireContactWebhooks(before, incoming, ws);
            // Against what was actually saved, not what the page sent: the
            // save merges, and only real tag changes should start automations.
            try { fireTagTriggers(before, await loadStore(), 0, ws); } catch { /* best effort */ }
            return saved;
          });
          sendResponse({ success: true, result });
          break;
        }

        // ---- account / plan ----
        case 'GET_ACCOUNT': {
          const [entitlement, session] = await Promise.all([getEntitlement(), getStoredSession()]);
          sendResponse({ entitlement, email: session?.email ?? null, signedIn: !!session });
          break;
        }
        // Just "is anyone signed in?" — a local storage read, no network. The
        // content script asks this on a short interval to decide whether the
        // extension is unlocked at all, so it must not go through
        // getEntitlement()'s (possibly networked) path the way GET_ACCOUNT does.
        case 'GET_SIGNED_IN': {
          sendResponse({ signedIn: await isSignedIn() });
          break;
        }
        case 'REFRESH_ACCOUNT': {
          try {
            sendResponse({ success: true, entitlement: await refreshEntitlement() });
          } catch (e) {
            sendResponse({ success: false, error: String(e), entitlement: await getEntitlement() });
          }
          break;
        }
        case 'ACCOUNT_SIGN_IN': {
          const res = await accountSignIn(request.payload.email, request.payload.password);
          sendResponse({ ...res, entitlement: await getEntitlement() });
          break;
        }
        case 'ACCOUNT_SIGN_IN_WEB': {
          // Google (and email) sign-in happens on the website; we just open it.
          await openWebSignIn();
          sendResponse({ ok: true });
          break;
        }
        case 'ACCOUNT_SIGN_OUT': {
          await accountSignOut();
          sendResponse({ success: true });
          break;
        }



        // ---- bulk messaging ----
        case 'START_CAMPAIGN': {
          if (!(await isSignedIn())) {
            sendResponse({ success: false, error: 'Sign in to your Not Another Social CRM account to run campaigns.' });
            break;
          }
          sendResponse(await startCampaign(request.payload as NewCampaignInput));
          break;
        }
        case 'GET_CAMPAIGNS': {
          // The queue rides along: the dashboard polls this on a timer and
          // needs both to render the queue header and the per-campaign cards.
          sendResponse({ campaigns: await loadCampaigns(), queue: await loadQueue(), saveError: lastHistoryWriteError() });
          break;
        }
        case 'GET_QUEUE': {
          sendResponse({ queue: await loadQueue() });
          break;
        }

        // What needs the user's attention right now, answered here rather than
        // recomputed by each surface.
        //
        // The popup is a plain script and cannot import campaigns.ts, so it
        // used to count these itself — and got both wrong. It counted pending
        // recipients across *every* campaign, including cancelled ones whose
        // messages will never go out, and it reported every failure ever
        // recorded, including the ones the user had already cleared.
        case 'GET_NOTIFICATIONS': {
          // The dismissal state rides in the CRM store now, so that clearing a
          // notice on one machine clears it on all of them — see the note above
          // FAILED_NOTICE_ACK_KEY. Read through loadStore like any other
          // setting, which means it also benefits from the freshness window
          // rather than costing a Drive round-trip per popup open.
          const store = await loadStore();
          const [campaigns, queue, notice] = await Promise.all([
            loadCampaigns(), loadQueue(), readNoticeState(store),
          ]);
          const { ackAt, cleared } = notice;
          // queueDepth counts running and paused campaigns only — the same
          // rule the dashboard's queue card uses.
          const depth = queueDepth(campaigns);
          const unseen = collectUnseenFailures(campaigns, ackAt, cleared, store.workspace || 'personal');
          sendResponse({
            queued: depth.pending,
            queuedCampaigns: depth.campaigns,
            paused: !!queue.paused,
            failures: unseen.length,
          });
          break;
        }

        // ---- machines / sender lease ----
        case 'GET_DEVICES': {
          const [overview, lastSync, driveOn, sync] = await Promise.all([
            getDeviceOverview(), getQueueLastSync(), isDriveEnabled(), getSyncStatus(),
          ]);
          sendResponse({ ...overview, lastSyncAt: lastSync, syncEnabled: driveOn, sync });
          break;
        }
        // Sync health and the send hold, for the queue header. Cheap and local —
        // no Drive round trip — so the dashboard can poll it freely.
        case 'GET_SYNC_STATUS': {
          sendResponse(await getSyncStatus());
          break;
        }
        // The dashboard calls this on a short timer while it's open, so the
        // queue on a machine somebody is actually looking at stays close to live
        // instead of moving on the one-minute watchdog cadence.
        case 'SYNC_QUEUE_NOW': {
          if (!(await isDriveEnabled())) { sendResponse({ ok: false, syncEnabled: false }); break; }
          const hb = await heartbeatIfSynced();
          await maybeSyncQueue(hb?.presence);
          sendResponse({ ok: true, syncEnabled: true });
          break;
        }
        case 'SET_SENDING_DEVICE': {
          if (!(await isDriveEnabled())) {
            sendResponse({ success: false, error: 'Turn on Google Drive sync to send from another machine.' });
            break;
          }
          const res = await pinSendingDevice(request.payload?.deviceId ?? null);
          if (!res.online) {
            sendResponse({ success: false, error: 'Could not reach Google Drive to hand the queue over.' });
            break;
          }
          // If we just gave the queue to ourselves, start draining it now.
          if (res.isSender) { leaseTakenAt = Date.now(); void kickQueue(); }
          else clearTick();
          sendResponse({ success: true, senderId: res.presence.sender?.deviceId ?? null });
          break;
        }
        case 'RENAME_DEVICE': {
          await setDeviceName(String(request.payload?.name || ''));
          await heartbeatIfSynced(); // republish under the new name
          sendResponse({ success: true, name: await getDeviceName() });
          break;
        }
        case 'FORGET_DEVICE': {
          const selfId = await getDeviceId();
          if (request.payload?.deviceId === selfId) {
            sendResponse({ success: false, error: "This is the machine you're using." });
            break;
          }
          await forgetDevice(String(request.payload?.deviceId || ''));
          sendResponse({ success: true });
          break;
        }
        case 'PAUSE_QUEUE': {
          sendResponse(await pauseQueue());
          break;
        }
        case 'RESUME_QUEUE': {
          sendResponse(await resumeQueue());
          break;
        }
        case 'SET_QUEUE_MODE': {
          sendResponse(await setQueueMode(request.payload.mode as QueueMode));
          break;
        }
        case 'SET_SEND_PLAN': {
          sendResponse(await setSendPlan(request.payload?.plan));
          break;
        }
        case 'PAUSE_CAMPAIGN': {
          sendResponse(await pauseCampaign(request.payload.campaignId));
          break;
        }
        case 'RESUME_CAMPAIGN': {
          sendResponse(await resumeCampaign(request.payload.campaignId, request.payload?.acknowledgeRisk === true));
          break;
        }
        case 'CANCEL_CAMPAIGN': {
          sendResponse(await cancelCampaign(request.payload.campaignId));
          break;
        }
        case 'REMOVE_CAMPAIGN_RECIPIENT': {
          sendResponse(await removeCampaignRecipient(request.payload.campaignId, request.payload.threadId));
          break;
        }
        case 'SEND_HELD_ANYWAY':
        case 'DROP_HELD_RECIPIENT': {
          sendResponse(await resolveHeldRecipient(request.payload.campaignId, request.payload.threadId, request.type === 'SEND_HELD_ANYWAY' ? 'send' : 'drop'));
          break;
        }
        case 'REQUEUE_CAMPAIGN_RECIPIENT': {
          sendResponse(await requeueCampaignRecipient(request.payload.campaignId, request.payload.threadId));
          break;
        }
        case 'SET_CAMPAIGN_RESUME_AT': {
          const raw = request.payload?.resumeAt;
          sendResponse(await setCampaignResumeAt(request.payload.campaignId, raw === null || raw === undefined ? null : Number(raw), request.payload?.acknowledgeRisk === true));
          break;
        }
        case 'SET_CAMPAIGN_STOP_AT': {
          const raw = request.payload?.stopAt;
          sendResponse(await setCampaignStopAt(request.payload.campaignId, raw === null || raw === undefined ? null : Number(raw)));
          break;
        }
        case 'RESCHEDULE_CAMPAIGN': {
          const raw = request.payload?.startAt;
          sendResponse(await rescheduleCampaign(request.payload.campaignId, raw === null || raw === undefined ? null : Number(raw)));
          break;
        }
        case 'SET_CAMPAIGN_ARCHIVED': {
          sendResponse(await setCampaignArchived(request.payload.campaignId, !!request.payload.archived));
          break;
        }

        // ---- webhooks ----
        //
        // Sent from Settings so the user can prove an endpoint works before
        // trusting it with real events. Deliberately a real POST of a real
        // payload — a test that takes a different path than production is a
        // test of the wrong thing — with `test: true` in the data so the
        // receiver can discard it.
        // ---- read-state scan ----
        //
        // Not in QUEUE_MUTATING: a scan touches no campaign and no queue state,
        // so there is nothing for the other machines to be told about. The
        // contact writes it produces sync the ordinary way.
        case 'START_READ_SCAN': {
          sendResponse(await startReadScan((request.payload?.conversationIds || []) as string[], await requestWorkspace(request)));
          break;
        }
        // ---- birthdays (beta) ----
        case 'START_BIRTHDAY_SCAN': {
          sendResponse(await startBirthdayScan());
          break;
        }
        case 'GET_BIRTHDAY_SCAN': {
          sendResponse({ state: await readLocal<BirthdayScanState>(BIRTHDAY_SCAN_KEY), directory: { scannedAt: (await readLocal<BirthdayDirectory>(BIRTHDAY_DIRECTORY_KEY))?.scannedAt ?? null } });
          break;
        }
        case 'FILL_BIRTHDAYS': {
          sendResponse({ success: true, filled: await fillBirthdaysFromDirectory(await requestWorkspace(request)) });
          break;
        }
        case 'GET_READ_SCAN': {
          sendResponse(await getReadScan());
          break;
        }
        case 'CANCEL_READ_SCAN': {
          sendResponse(await cancelReadScan());
          break;
        }
        case 'DISMISS_READ_SCAN': {
          sendResponse(await dismissReadScan());
          break;
        }

        // ---- automations ----
        //
        // Not in QUEUE_MUTATING, for the same reason as the reply check.
        // ---- incoming webhooks ----
        // ---- team workspaces ----
        // Teammate-changed behaviour held on this computer (teamTrust.ts, A1).
        // Extension pages only: not in messageAuth's CONTENT_ALLOWED.
        case 'TEAM_HISTORY': {
          sendResponse(await teamService.history(String(request.payload?.teamId || '')));
          break;
        }
        case 'TEAM_RESTORE': {
          sendResponse(await teamService.restore(String(request.payload?.teamId || ''), Number(request.payload?.version) || 0));
          break;
        }
        case 'TRUST_PENDING': {
          const ws = await requestWorkspace(request);
          sendResponse({ workspace: ws, held: heldIn(await readTrustState(), ws, await loadStoreIn(ws)) });
          break;
        }
        case 'TRUST_APPROVE': {
          const ws = await requestWorkspace(request);
          const kind = request.payload?.kind;
          const id = String(request.payload?.id || '');
          if (kind !== 'webhook' && kind !== 'action' && kind !== 'inbound') { sendResponse({ ok: false, error: 'Unknown item.' }); break; }
          await writeTrustState(approve(await readTrustState(), ws, kind, id));
          sendResponse({ ok: true });
          break;
        }
        case 'TRUST_APPROVE_ALL': {
          const ws = await requestWorkspace(request);
          await writeTrustState(approveAll(await readTrustState(), ws));
          sendResponse({ ok: true });
          break;
        }
        case 'TEAM_WORKSPACES': {
          sendResponse(await teamService.getWorkspaces(!!request.payload?.refresh));
          break;
        }
        case 'TEAM_SWITCH': {
          sendResponse(await teamService.switchTo(String(request.payload?.id || '')));
          break;
        }
        case 'TEAM_SYNC_NOW': {
          sendResponse(await teamService.syncActiveTeam());
          break;
        }
        case 'TEAM_CREATE': {
          sendResponse(await teamService.createTeam(String(request.payload?.name || '').slice(0, 60), parseTeamSeed(request.payload?.seed)));
          break;
        }
        case 'TEAM_MEMBERS': {
          sendResponse(await teamService.members(String(request.payload?.teamId || '')));
          break;
        }
        case 'TEAM_INVITE': {
          sendResponse(await teamService.invite(String(request.payload?.teamId || ''), String(request.payload?.email || '')));
          break;
        }
        case 'TEAM_SET_SEAT_POLICY': {
          const policy = request.payload?.policy === 'members' ? 'members' : 'owner';
          sendResponse(await teamService.setSeatPurchasePolicy(String(request.payload?.teamId || ''), policy));
          break;
        }
        case 'TEAM_REMOVE_MEMBER': {
          sendResponse(await teamService.removeMember(String(request.payload?.teamId || ''), String(request.payload?.email || '')));
          break;
        }
        case 'TEAM_SET_ROLE': {
          const role = request.payload?.role === 'admin' ? 'admin' : 'member';
          sendResponse(await teamService.setMemberRole(String(request.payload?.teamId || ''), String(request.payload?.email || ''), role));
          break;
        }
        case 'TEAM_TRANSFER_OWNERSHIP': {
          sendResponse(await teamService.transferOwnership(String(request.payload?.teamId || ''), String(request.payload?.email || '')));
          break;
        }
        case 'TEAM_ACCEPT': {
          sendResponse(await teamService.accept(String(request.payload?.teamId || '')));
          break;
        }
        case 'TEAM_LEAVE': {
          sendResponse(await teamService.leave(String(request.payload?.teamId || '')));
          break;
        }
        case 'TEAM_DELETE': {
          const into = request.payload?.mergeInto;
          const teamId = String(request.payload?.teamId || '');
          const target = typeof into === 'string' && into ? into : undefined;
          const res = await teamService.deleteTeam(teamId, target);
          // Merged: the team's contacts now live in `target`, so its campaigns
          // file their history there too (F10). Discarded: the queue's pause
          // check stops them with a notice.
          if (res.ok && target) await repointCampaigns(teamId, target);
          sendResponse(res);
          break;
        }

        case 'INBOUND_INFO': {
          sendResponse({ endpointUrl: inboundClient.endpointUrl, status: await getInboundStatus() });
          break;
        }
        case 'INBOUND_POLL_NOW': {
          sendResponse(await pollInboundNow());
          break;
        }
        case 'INBOUND_TOKENS': {
          sendResponse(await inboundClient.listTokens());
          break;
        }
        case 'INBOUND_TOKEN_HISTORY': {
          sendResponse(await inboundClient.listForToken(String(request.payload?.id || '')));
          break;
        }
        case 'INBOUND_TOKEN_CREATE': {
          sendResponse(await inboundClient.createToken(String(request.payload?.label || '').slice(0, 60)));
          break;
        }
        case 'INBOUND_TOKEN_REVOKE': {
          sendResponse(await inboundClient.revokeToken(String(request.payload?.id || '')));
          break;
        }
        case 'INBOUND_RECENT': {
          sendResponse(await inboundClient.listRecent(20));
          break;
        }

        case 'RUN_AUTOMATION': {
          // `ids`: "Run on…" from the Actions page, or a button pressed for a selection.
          const runIds = Array.isArray(request.payload?.ids) ? (request.payload.ids as unknown[]).map(String) : undefined;
          const selection = readCampaignSource({ parts: [request.payload?.selection] })?.parts[0];
          sendResponse(await startAutomation(String(request.payload?.automationId || ''), 'manual', runIds ? { ids: runIds, ...(selection ? { selection } : {}) } : {}));
          break;
        }
        case 'CANCEL_AUTOMATION': {
          sendResponse(await cancelAutomation());
          break;
        }
        case 'PREVIEW_ACTION_MESSAGE': {
          sendResponse(await previewActionMessage(request.payload?.automation, await requestWorkspace(request)));
          break;
        }
        case 'GET_UPCOMING': {
          sendResponse(await upcomingNow());
          break;
        }
        case 'GET_AUTOMATION_RUNS': {
          sendResponse({
            runs: await getAutomationRuns(),
            runningId: runningAutomationId,
            runningIds: [...(runningAutomationId ? [runningAutomationId] : []), ...runningSearchIds],
          });
          break;
        }
        case 'AUTOMATION_PROGRESS': {
          // Only while one is actually scanning — a ping that arrives after the
          // job moved on to saving (or finished) must not rewind it.
          if (runningAutomationId) {
            const runs = await getAutomationRuns();
            if (runs[runningAutomationId]?.phase === 'scanning') {
              await patchAutomationRun(runningAutomationId, {
                rowsSeen: Number(request.payload?.rowsSeen) || 0,
                unreadFound: Number(request.payload?.unreadFound) || 0,
              });
            }
          }
          sendResponse({ ok: true });
          break;
        }
        // Sent by the content script as it scrolls, so the progress bar moves
        // during a scan that can run for minutes. Never fails the scan — see
        // reportScanProgress in content.ts.
        case 'READ_SCAN_PROGRESS': {
          const current = await getReadScan();
          if (current.running) {
            await setReadScan({
              ...current,
              scanned: Math.min(Number(request.payload?.scanned) || 0, current.total),
              rowsSeen: Number(request.payload?.rowsSeen) || current.rowsSeen,
            });
          }
          sendResponse({ ok: true });
          break;
        }

        case 'TEST_WEBHOOK': {
          const hook = readWebhooks(await loadStore()).find((h) => h.id === request.payload?.id);
          if (!hook) { sendResponse({ ok: false, error: 'That webhook no longer exists.' }); break; }
          const event: WebhookEvent = hook.events[0] || 'contact.created';
          const delivery = await deliver(hook, buildPayload(hook, event, {
            test: true,
            note: 'Test delivery from Not Another Social CRM. No CRM data changed.',
            contact: { id: 'test_contact', name: 'Test Contact', tags: ['example'], archived: false },
          }));
          await recordDeliveries([{ id: hook.id, delivery }]);
          sendResponse({ ok: delivery.ok, status: delivery.status, error: delivery.error });
          break;
        }

        // Settings → Data → Daily report → "Send test now": the webhook, real
        // numbers, logged as a test (doesn't count as today's).
        case 'TEST_DAILY_REPORT': {
          const cfg = readReportConfig((await loadStore()).settings);
          if (reportChannels(cfg).length === 0) {
            sendResponse({ ok: false, deliveries: [], error: 'Add a webhook URL first.' });
            break;
          }
          const deliveries = await sendDailyReport('test', cfg);
          sendResponse({ ok: deliveries.every((d) => d.ok), deliveries });
          break;
        }

        // "Open the CRM panel" action step, pressed on the dashboard (panelOpen.ts).
        case 'OPEN_CRM_PANEL': {
          const raw: unknown[] = Array.isArray(request.payload?.chatUrls) ? request.payload.chatUrls : [];
          const urls = [...new Set(raw.filter(isOpenableChatUrl))].slice(0, MAX_PANEL_OPENS);
          if (!urls.length) { sendResponse({ success: false, opened: 0, error: 'No Messenger chat to open.' }); break; }
          const tabIds: number[] = [];
          for (const url of urls) {
            const tab = await createTab(url);
            if (tab?.id !== undefined) tabIds.push(tab.id);
          }
          await updatePanelPending((cur) => addPendingOpens(cur, tabIds, Date.now()));
          sendResponse(tabIds.length
            ? { success: true, opened: tabIds.length }
            : { success: false, opened: 0, error: 'Chrome did not open the tab.' });
          break;
        }

        // The content script in a tab OPEN_CRM_PANEL opened, asking whether to open its panel.
        case 'CLAIM_PANEL_OPEN': {
          const tabId = typeof sender.tab?.id === 'number' ? sender.tab.id : undefined;
          let open = false;
          await updatePanelPending((cur) => {
            const r = claimPendingOpen(cur, tabId, Date.now());
            open = r.open;
            return r.pending;
          });
          sendResponse({ success: true, open });
          break;
        }

        case 'SEND_PRESET_WEBHOOK': {
          const p = request.payload || {};
          const ids = Array.isArray(p.conversationIds) ? p.conversationIds.filter((x: unknown): x is string => typeof x === 'string') : [];
          const url = String(p.url || '');
          // Only a URL a stored preset names (security review B4).
          const pws = await requestWorkspace(request);
          const pstore = await loadStoreIn(pws);
          if (!presetWebhookUrlAllowed(pstore, url, await readTrustState(), pws)) {
            sendResponse({ success: false, sent: 0, failed: ids.length, error: 'That webhook is not part of any saved preset.' });
            break;
          }
          sendResponse(await sendPresetWebhook(url, String(p.presetLabel || ''), ids, p.batch === true));
          break;
        }

        // The editor's "Send test": the same POST a press makes, with a
        // placeholder contact, and nothing logged anywhere.
        case 'TEST_PRESET_WEBHOOK': {
          const url = String(request.payload?.url || '');
          const invalid = isValidWebhookUrl(url);
          if (invalid) { sendResponse({ ok: false, error: invalid }); break; }
          const hook = presetHook(url, String(request.payload?.presetLabel || 'Test'));
          const delivery = await deliver(hook, request.payload?.batch === true
            ? buildBatchPresetPayload(hook, hook.name || 'Test', [TEST_CONTACT], true)
            : buildPresetPayload(hook, hook.name || 'Test', TEST_CONTACT, true));
          sendResponse({ ok: delivery.ok, status: delivery.status, error: delivery.error });
          break;
        }

        default:
          sendResponse({ success: false, error: 'Unknown message type' });
      }
    } catch (e) {
      console.warn('[CRM] background handler error:', e);
      try { sendResponse({ success: false, error: String(e) }); } catch { /* channel closed */ }
    } finally {
      // Fire-and-forget: the UI shouldn't wait on a Drive round trip, and the
      // dirty flag means the watchdog retries anything this push doesn't land.
      if (QUEUE_MUTATING.has(request.type)) pushQueueSoon();
    }
  })();

  // Keep the message channel open for the async response.
  return true;
});


// ---- sign-in handoff from the website ----
//
// notanothersocialcrm.com/extension-auth posts the signed-in session here after
// the person authenticates on the site (Google or email/password). Only the
// origins listed in manifest externally_connectable can reach this.
try {
  chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== 'CRM_EXTENSION_SESSION') return;
    // Belt and braces with the manifest list (security review A3).
    if (!isSignInSender(sender)) {
      sendResponse({ ok: false, error: 'Sign-in is only accepted from the website.' });
      return;
    }
    void adoptExternalSession(message.payload || {}).then((res) => sendResponse(res));
    return true;
  });
} catch (e) {
  console.warn('[CRM] external messaging unavailable:', e);
}

// ---- test seam ----
// Internals the cross-workspace suite (src/test/*.test.ts) drives directly:
// alarm-driven jobs whose promise the alarm listener drops, and the store lock
// a test holds to force a race. Not an export: this file is built as an IIFE
// (which can't have exports), and MODE is 'test' only under vitest, so the
// production bundle drops the whole block.
if (import.meta.env?.MODE === 'test') {
  (globalThis as Record<string, unknown>).__crmBackgroundTest = {
    processTick, startDueScheduled, runDueAutomations, runDailyReportIfDue, startAutomation,
    withStoreLock, mutateStore, mutateStoreIn, moveContact, logCampaignSend, startCampaign,
    fireMessageSentTriggers, sendInboundMessage, applyScanReport, startReadScan, dispatchWebhook, inboundDeps,
    idle: async () => { await storeLock; },
  };
}
