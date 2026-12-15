// Content script for Not Another Social CRM.
//
// Two anchor points for a stable, class-name-independent approach:
//   1. Every conversation link contains /t/<id> in its href  → sidebar injection
//   2. The current open thread id lives in window.location.pathname → panel
//
// Sidebar: we scan all a[href*="/t/"] links, look up tags per thread id, and
//   inject small colored chip rows inside each link. A MutationObserver
//   re-runs the scan whenever the sidebar DOM changes (lazy-loading, SPA nav).
//
// Pick mode: lets the user click any sidebar item to register it as the
//   "current" conversation for the panel when the URL-based detection fails.

import { readCollapsedSections, type PanelSection } from './panelSections';
import { isUsableDate, wireDateInput } from './panelDateInput';
import {
  isCrmSyncKey,
  isStoreChangeKey,
  loadStore as _loadStore,
  tagGroupMode,
} from './storage';
import type { Store, Tag, Conversation, CustomFieldDef, TagGroup } from './storage';
import { bucketTags, showsGroupLabels, tagDisplayOrder, collapseToFurthestStage, type TagBucket } from './tagGrouping';
import { quickTagRows, quickTagToggle, quickTagCreate } from './quickTag';
import { funnelsFor, hiddenFunnelIds, stageEditsFor, isNoOpStageEdit, describeStage, stagePosition, stageTitle, type FunnelView, removeFromFunnelEdits, isExclusiveFunnel, neighbourStages, stepEditsFor } from './funnel';
import {
  stepsFor, describePreset, isDestructive, needsConfirm, campaignSendsFor, webhookSendsFor,
  type PresetAction, type PresetCampaignSend, type PresetWebhookSend,
} from './presets';
import {
  openTasksOf, sortTasks, isOverdue, formatDue, priorityOf, newTask, dueFromOffset, inputsToDue, rescheduleDue, rescheduleToDate, dueToInputs,
  RESCHEDULE_DAYS, TASK_TITLE_MAX,
} from './tasks';
import { PRODUCT_NAME, WORKER_NOT_LOADED } from './product';
import { readableFill, chipOutline, ON_DARK } from './ui/contrast';
import { escapeHtml, safeColor, cssAttrValue } from './escape';
import {
  stepVariants, isSplit, chooseVariant, FIRST_VARIANT,
  readTrackers, nodeById, responsesFrom, downstreamMessages, layoutOrder, stepTemplate, trackStatus, lastSentHere, offersNextMessage,
  newResponseId, newNodeId, describeNewResponse, renderForContact, conversionsToConfirm, BETA_PREF,
  OUTCOMES, OUTCOME_LABEL, OUTCOME_SYMBOL, STATUS_LABEL,
  convertedAt,
  type Outcome, type Tracker, type TrackerNode, type TrackerResponse, type ContactTrack,
} from './tracker';
import { templateVersions, currentVersionId, versionBody, versionLabel } from './templates';
import { readTrustState, isHeld, HELD_MESSAGE, TRUST_KEY } from './teamTrust';
import { eyeOffSvgMarkup } from './ui/icons';
import { stepperCardHtml, funnelMenuButtonHtml, funnelMenuHtml, hiddenFunnelsToggleHtml, type FunnelUndo } from './funnelCard';
import type { Mutation, ThreadProfile } from './mutations';
import { createPrefStore } from './uiPrefStore';
import { launcherSignals, launcherTooltip, launcherPrefName, type LauncherContext } from './launcherSignals';
import { readUiPref, type UiMutation } from './uiPrefs';
import { PLATFORM_URL, SESSION_KEY } from './license';

import { profileKey, normalizeProfileUrl, extractThreadFromProfileUrl, RESERVED_FB_PATHS } from './csv';
import { buildThreadIndex, isUnboundOrphan, planOrphanBinds, threadAliases } from './contacts';
import type { ThreadRow } from './contacts';
import { extractNameFromLink, extractActiveThreadName, extractProfilePageName, looksLikePersonName, isDamagedName, explainNameFromLink, explainActiveThreadName, cleanName, looksLikeName } from './names';
import { headerNameSuggestion } from './nameSuggestion';
import { normalizeText } from './text';
import { hasConversationRows, hasConversationListRows, mutationsAddedRows } from './sidebarTargets';
import {
  DELIVERY_FAILED_PATTERNS,
  DELIVERY_SENT_PATTERNS,
  DELIVERY_PENDING_PATTERNS,
  ALT_FRAGMENT_MAX,
  readStateOfLastOutgoing,
  threadTurnState,
  hasReadReceipt,
  hasUnreadMessage,
} from './messageStatus';
import type { ReadState } from './messageStatus';
import type { ReadStateObservation } from './mutations';
import { noteState, buildReport, emptyReport, type ScanReport } from './readScan';
import { readActionButtons, readActions, type UnreadScanReport, type UnreadThread } from './automations';
import { lastCrmChange, panelHistoryItems, summarizeEvent, describeHistoryText, byText, formatStamp } from './historyText';
import type { SendFailureKind } from './campaigns';
import { actionSource } from './campaignSource';
import { isE2eeThreadUrl, threadChatUrl } from './threadUrl';
import {
  getActiveWorkspaceId, getCachedWorkspaces, localGet, localSet,
  WORKSPACE_NOTICE_KEY, type WorkspaceNotice,
} from './team';
import { isPlaceholderThreadText, profileOwnerIdFromHtml, staysPlaceholder } from './profileOwner';
import { checkSender, detectSenderIdentity, type SenderIdentity, type SenderRequirement } from './senderIdentity';
import { parseBirthdayPayload, parseBirthdayText, type BirthdayEntry, type BirthdayScanReport } from './birthdays';
import { newWriteId } from './writeOutbox';
import { OUTBOX_KEY, readOutbox, enqueueContact, settleContact, deferContact, dueContacts, type OutboxStorage } from './contactOutbox';

const THREAD_RE = /\/t\/([^/?#]+)/;
const COLORS = ['#FF6B6B', '#4ECDC4', '#45B7D1', '#FFA07A', '#98D8C8', '#F7DC6F', '#BB8FCE', '#85C1E2'];

// ---- Helpers ----

function genId(): string { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function randomColor(): string { return COLORS[Math.floor(Math.random() * COLORS.length)]; }
function extractThreadId(href: string): string | null { const m = href.match(THREAD_RE); return m ? m[1] : null; }
function formatRelative(ts?: number): string {
  if (!ts) return 'never';
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  return new Date(ts).toLocaleDateString();
}
function getActiveThreadId(): string | null { return extractThreadId(window.location.pathname); }

// Name extraction now lives in ./names (the "intelligent namegrabber"): it
// prefers the profile-photo alt / accessible label, strips "Conversation with",
// trailing timestamps ("· 3h"), status words and message previews, and validates
// that what's left actually looks like a name. These thin wrappers keep the
// existing call sites unchanged.
function getActiveThreadName(): string {
  return extractActiveThreadName(getActiveThreadId());
}

function getNameFromLink(link: HTMLAnchorElement): string {
  return extractNameFromLink(link);
}

// The first CONFIRMED name we managed to read off the profile page we are on.
//
// Every name that gets WRITTEN — a save, a repair — comes from here, so none
// of them can disagree with each other. (The panel's live display, unlike a
// write, is allowed to show an unconfirmed guess in the meantime — see
// getProfilePageName.) The two used to be able to disagree with each OTHER:
// both called extractProfilePageName, but at different moments, and a Facebook
// profile gets HARDER to read as it hydrates, not easier. The extractor's
// structural fallback anchors on the profile's follower/friend counters, and
// once the timeline and the left rail have streamed in there are counters all
// over the page — so the climb from the tightest pair can land in page chrome
// rather than in the header. That is how a panel showing "Michelina Aichele"
// went on to save a contact called "Offers": the panel read the page while the
// header was the only name-shaped thing on it, and the save re-read it after
// the rest of the page had arrived.
//
// An early read is the trustworthy one, so the first CONFIRMED answer for a
// profile is remembered and reused for as long as we are on that profile. Keyed
// on the profile URL, so an SPA navigation to somebody else starts fresh.
//
// "Confirmed" is load-bearing, and is why this is only ever written inside
// pollForProfileName: that's the one reader that requires the SAME name off
// two reads, CONFIRM_MS apart, before it trusts one. A single unconfirmed
// read can land on a page that hasn't hydrated yet — the header isn't up,
// but something else name-shaped already is: a post or comment author
// further down the page, a stale document.title/og:title still describing
// whoever was on screen before this navigation (see ProfileNameOptions in
// names.ts). Every one of those is a real person's name, so nothing about
// its SHAPE marks it as wrong — only reading it again a moment later does.
//
// getProfilePageName used to write here too, off one unconfirmed read of its
// own — the first call the panel happened to make, often before the header
// existed. Once written, every later caller (a save, the repair pass below)
// trusted it without ever looking again. That is how a click on "Add to CRM"
// could save one profile's contact under an entirely different, unrelated
// person's name: whichever page was on screen a moment earlier, or whoever's
// name the still-loading timeline happened to show first, got pinned and
// never reconsidered.
let firstProfileName: { key: string; name: string } | null = null;

function currentProfileKey(): string {
  return profileKey(window.location.href) || window.location.href;
}

// Is `n` an answer worth keeping? extractProfilePageName reports failure as the
// 'Unknown' sentinel, which is itself name-shaped, and this is a profile page,
// so a real answer has to look like a PERSON (not like the sentence a post
// header is) — the same bar a write has always had to clear.
function isUsableProfileName(n: string | null | undefined): n is string {
  return !!n && n !== 'Unknown' && looksLikePersonName(n);
}

/**
 * The profile page's name: the CONFIRMED read for this profile if
 * pollForProfileName has settled on one yet, otherwise a live, unconfirmed
 * guess. Returns 'Unknown' — same as extractProfilePageName — when the page
 * has nothing to offer.
 *
 * The guess is for DISPLAY ONLY — showing something while the confirmed
 * answer is still a moment away — and is deliberately never written to
 * firstProfileName. Anything that needs to be sure (a save, a repair) has to
 * go through establishProfileName/pollForProfileName instead, which is what
 * actually confirms a name before trusting it. See the comment on
 * firstProfileName for what went wrong when this function did the pinning
 * itself.
 */
function getProfilePageName(): string {
  const key = currentProfileKey();
  if (firstProfileName && firstProfileName.key === key) return firstProfileName.name;
  return extractProfilePageName();
}

/**
 * The sidebar row for a specific thread, or null when that person isn't on
 * screen. Matched on the PARSED thread id rather than an href substring, so a
 * lookup for /t/123 can't pick up /t/1234's row.
 */
function sidebarLinkForThread(threadId: string): HTMLAnchorElement | null {
  for (const link of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/t/"]'))) {
    if (extractThreadId(link.href) === threadId) return link;
  }
  return null;
}

/**
 * The name this page is entitled to OFFER for the contact the panel is bound to
 * (`forThreadId`), or '' when it isn't a credible source for one.
 *
 * A Facebook profile page is not a Messenger thread, and extractActiveThreadName
 * reads it like one. With no /t/<id> in the URL it has no sidebar row to anchor
 * on, so it falls through to the first img[alt], then the first heading, then
 * the document title inside [role="main"] — and on a profile page that region is
 * the TIMELINE. Cover-photo alt text, a post's author sentence and a card label
 * are all it finds there, and its checks are the loose Messenger ones (group
 * chats are named freely, so it can't demand a person-shaped name).
 *
 * That read ran on every panel render, because renderPanel calls
 * ensureConversation. So clicking "Add to CRM" wrote the carefully-read profile
 * name and the re-render immediately after it offered a timeline scrape for the
 * same contact — a direct hit on the store key, which upsertContact takes
 * unconditionally. That is why the name was right until the moment it was
 * saved, and it happened again on every later render of that panel.
 *
 * On a profile page the only name worth offering is the one already established
 * for this profile, and when there isn't one we offer nothing rather than
 * guessing: a contact keeping the name it has always beats a fresh look at a
 * page that gets harder to read as it hydrates (see firstProfileName).
 *
 * In Messenger the equivalent trap is WHOSE thread the page describes.
 * getActiveThreadName reads the open conversation — the header photo's alt, the
 * headings inside [role="main"], the document title — and the panel is not
 * always bound to that conversation. The sidebar "+" button opens the panel for
 * a row WITHOUT navigating into it, and renderPanel then calls
 * ensureConversation with no link, so the open conversation's name was offered
 * for the person who was clicked. upsertContact takes a name unconditionally on
 * a direct store-key hit, so it landed: every "+" click renamed that contact to
 * whoever the page happened to be sitting on (the thread that was open at page
 * load, since clicking "+" never navigates).
 *
 * So when the panel is on somebody other than the open thread, the only
 * credible source for their name is their OWN sidebar row — and when they have
 * no row on screen we offer nothing rather than the page's idea of a name.
 */
function pageOfferedName(forThreadId?: string | null): string {
  if (isProfilePage()) {
    const n = getProfilePageName();
    return isUsableProfileName(n) ? n : '';
  }
  if (forThreadId && forThreadId !== getActiveThreadId()) {
    const link = sidebarLinkForThread(forThreadId);
    return link ? getNameFromLink(link) : '';
  }
  return getActiveThreadName();
}

// ---- Storage ----
// Delegates to shared storage module (chrome.storage.local + IndexedDB mirror).
// In-memory cache keeps repeated reads fast without hitting async storage on
// every sidebar render cycle.

let storeCache: Store | null = null;
// Shared in-flight read. injectSidebarTags runs from three independent triggers
// (the 2s safety interval, the scroll handler, the MutationObserver) and each
// used to fire its own GET_STORE; with several tabs open that multiplied into
// enough concurrent Drive round-trips to stall the service worker.
let storeInFlight: Promise<Store> | null = null;

// Timestamp of our own most recent write. The storage onChanged listener uses
// this to tell "we just saved this" apart from "another tab/device changed
// something", so our own writes don't trigger a full panel rebuild (which would
// steal focus from — and wipe — the new-tag inputs while the user is typing).
let lastSelfWriteAt = 0;

// A background round trip that cannot hang forever. Without the timeout, a
// saturated or restarting service worker leaves `await getStore()` pending
// indefinitely — the sidebar never repaints and the panel never opens, which is
// what the "extension froze" reports actually looked like. On timeout we fall
// back to the local cache: stale-but-rendered beats frozen.
const BG_TIMEOUT_MS = 8_000;

function sendBg<T>(message: unknown, timeoutMs = BG_TIMEOUT_MS): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v: T | null) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError) { finish(null); return; }
        finish((res as T) ?? null);
      });
    } catch { finish(null); }
  });
}

// The background owns the store: it holds the Drive OAuth token (content
// scripts have no chrome.identity) and it serializes every write, so reads go
// through it too and everyone sees the same snapshot. If it can't be reached,
// fall back to reading the local cache directly rather than blocking the UI.
async function getStore(): Promise<Store> {
  if (storeCache) return storeCache;
  if (storeInFlight) return storeInFlight;

  storeInFlight = (async () => {
    const res = await sendBg<Store>({ type: 'GET_STORE' });
    if (res && res.conversations) return res;
    return _loadStore();
  })()
    .then((s) => { storeCache = s; return s; })
    .finally(() => { storeInFlight = null; });

  return storeInFlight;
}

/**
 * Apply store changes. Content scripts describe INTENT rather than writing a
 * store: several tabs each saving their own whole-store snapshot is what was
 * undoing renames and deletes (see mutations.ts). The background applies these
 * against a freshly loaded store, under a lock.
 *
 * Returns the store as it stands after the mutation, so callers can render from
 * it without a second round trip.
 */
interface MutateResponse {
  success?: boolean;
  changed?: boolean;
  store?: Store;
  result?: { ok?: boolean; planLimitReached?: boolean; signedOut?: boolean; reason?: string };
  /** A new contact went to another workspace (NEW_CONTACT_TARGET_KEY), not the open one. */
  savedTo?: SavedTo;
}

/** A workspace a new contact was saved into instead of the open one. */
interface SavedTo { workspaceId: string; name: string }

// Set by mutate() when the background put a NEW contact into another
// workspace; read once by the caller that asked for the contact.
let lastSavedTo: SavedTo | null = null;
// Why the last write was refused, when the background said (a read-only team
// workspace, say). Shown by the panel instead of a generic "couldn't load".
let lastSaveRefusal: string | null = null;
// Threads (and 'profile:<key>' profiles) whose contact was saved into another
// workspace this session, so the panel says where they went instead of
// re-saving them on every repaint. Cleared on a workspace switch.
const routedThreads = new Map<string, SavedTo>();
// "Is this contact also in another workspace?" answers, per open workspace and
// thread, for a short while — the lookup reads other workspaces' local copies.
const elsewhereCache = new Map<string, { at: number; list: SavedTo[] }>();
const ELSEWHERE_TTL_MS = 30_000;
// The workspace the panel last rendered, to notice a switch.
let panelWorkspace: string | undefined;
// The thread whose contact this panel just created, for "Saved to X · Move to…".
let justCreatedThread: string | null = null;

// ---- Panel busy state ----
//
// A save goes to the background worker and back, and with a big store or a
// slow machine that can take seconds. Without a sign that it's still working,
// people click again (a second tag, a second task) or close the panel or tab
// before it lands. So every panel action that writes runs through
// panelAction: while one is in flight the panel carries `fb-crm-busy` (header
// reads "Saving…" and a bar runs along the top — see content.css), clicks on
// it are blocked, and leaving the page asks first.
//
// Actions QUEUE rather than being dropped while busy: a field that commits on
// blur can fire during another save, and throwing that edit away would be
// worse than making it wait its turn. Double clicks are stopped by the blocked
// pointer events, not by dropping work.

let panelBusyDepth = 0;
let panelQueue: Promise<void> = Promise.resolve();

function setPanelBusy(delta: number): void {
  panelBusyDepth = Math.max(0, panelBusyDepth + delta);
  const busy = panelBusyDepth > 0;
  panelEl?.classList.toggle('fb-crm-busy', busy);
  panelEl?.setAttribute('aria-busy', String(busy));
}

/** Run one panel action that writes, showing the busy state until it finishes. */
function panelAction(fn: () => Promise<void>): Promise<void> {
  const run = async () => {
    setPanelBusy(1);
    try {
      await fn();
    } catch (err) {
      console.warn('[CRM] panel action failed', err);
    } finally {
      setPanelBusy(-1);
    }
  };
  const done = panelQueue.then(run);
  panelQueue = done;
  return done;
}

// Closing or navigating away mid-save: the browser's own "Leave site?" prompt.
window.addEventListener('beforeunload', (e) => {
  if (panelBusyDepth === 0) return;
  e.preventDefault();
  e.returnValue = '';
});

/** `target`: save a NEW contact into this workspace instead of the open one. */
interface MutateOpts { here?: boolean; target?: string }

// How the last mutate() went, for callers that must retry a write that didn't
// land (the last-contacted outbox) instead of treating the returned store as
// proof: 'skipped' = no confirmed sign-in (a fresh tab whose worker hasn't
// answered yet reads as signed out), 'failed' = the worker never answered.
// 'queued' = the worker didn't answer, but the edit is in the durable outbox
// and the worker will apply it on its own (even after this tab closes).
let lastMutateOutcome: 'ok' | 'skipped' | 'failed' | 'refused' | 'queued' = 'ok';

/**
 * Put an edit in the durable outbox (writeOutbox.ts) before sending it.
 * chrome.storage is served by the browser rather than the worker, so this
 * works while the worker is stuck; it's capped at a few seconds anyway so a
 * slammed browser can't hold the edit up. Null = not queued (an orphaned
 * script after an extension update, or storage refused it).
 */
async function queueWrite(payload: { mutations: Mutation[]; workspace?: string; here?: boolean; target?: string }): Promise<string | null> {
  if (!isExtensionAlive()) return null;
  const at = Date.now();
  const id = newWriteId(at);
  const saved = new Promise<'saved' | 'refused'>((resolve) => {
    try { chrome.storage.local.set({ [id]: { id, at, ...payload } }).then(() => resolve('saved'), () => resolve('refused')); }
    catch { resolve('refused'); }
  });
  const state = await Promise.race([saved, new Promise<'slow'>((r) => setTimeout(() => r('slow'), 4_000))]);
  // A write still in flight ('slow') will most likely land: send the id anyway
  // — the worker applies each id once, whichever delivery reaches it first.
  return state === 'refused' ? null : id;
}

async function mutate(mutations: Mutation[], opts: MutateOpts = {}): Promise<Store> {
  lastSavedTo = null;
  lastMutateOutcome = 'ok';
  if (!mutations.length) return getStore();

  // Locked without an account. The background refuses these writes anyway; this
  // stops the passes that run on intervals (profile-thread resolution, name
  // repair, last-contacted tracking) from sending doomed writes.
  //
  // Deliberately silent, no notice: none of the callers that can reach this
  // while locked is a deliberate CRM action — the panel is showing the sign-in
  // prompt, so there is nothing for the user to have just clicked. The notice
  // still fires below if a write is refused *after* passing this check, which is
  // the case where they did act and the session died underneath them.
  // Only a KNOWN signed-out state stops the write here. A fresh tab whose
  // worker hasn't answered yet (10–15 tabs loading at once) reads as "not
  // signed in" without knowing; its edit goes to the outbox and the worker,
  // which enforces sign-in itself, decides.
  if (!(await isSignedIn()) && signedInCache === false) {
    console.info('[CRM] Skipped store write — no account signed in.');
    lastMutateOutcome = 'skipped';
    return getStore();
  }

  lastSelfWriteAt = Date.now();
  invalidateThreadIndex();

  // The workspace this panel is showing, so a switch made elsewhere while
  // the edit is in flight can't land it in the other one (N10).
  const payload = { mutations, ...(storeCache?.workspace ? { workspace: storeCache.workspace } : {}), ...(opts.here ? { here: true } : {}), ...(opts.target ? { target: opts.target } : {}) };
  const outboxId = await queueWrite(payload);
  const send = (timeoutMs: number) =>
    sendBg<MutateResponse>({ type: 'MUTATE_STORE', payload: { ...payload, ...(outboxId ? { outboxId } : {}) } }, timeoutMs);

  // A null response means the worker didn't answer in time — it was asleep, or
  // busy with a campaign send. Give it one more, longer go before giving up:
  // dropping the write silently would lose a rename or a delete the user just
  // made, and applying it locally instead is exactly the whole-store write that
  // used to clobber other tabs.
  let res = await send(BG_TIMEOUT_MS);
  if (!res) res = await send(BG_TIMEOUT_MS * 2);

  if (res?.result?.signedOut) showSignedOutNotice();
  else if (res?.result?.planLimitReached) showPlanLimitNotice();
  if (res?.result?.signedOut) lastMutateOutcome = 'skipped';
  else if (res?.result && res.result.ok === false) lastMutateOutcome = 'refused';

  invalidateThreadIndex();
  lastSavedTo = res?.savedTo || null;
  lastSaveRefusal = res?.result && res.result.ok === false && !res.result.signedOut && !res.result.planLimitReached
    ? res.result.reason || null
    : null;
  if (res?.store) {
    try {
      const changed = nameChanges(storeCache, res.store);
      for (const [id, [before, after]] of Object.entries(changed)) {
        recordNameTrace({
          at: Date.now(), kind: 'write', threadId: id, before, after,
          ops: mutations.map((m) => m.op + ('name' in m && m.name ? `(name=${JSON.stringify(m.name)})` : '')),
          from: traceCaller(),
        });
      }
    } catch { /* diagnostic only */ }
    storeCache = res.store;
    // Cover the window until chrome.storage fires onChanged for this write.
    lastSelfWriteAt = Date.now();
    return res.store;
  }

  // Still nothing. Say so rather than letting the panel re-render as if the
  // edit had landed, and drop the cache so the next read re-fetches.
  console.warn('[CRM] store mutation did not reach the background worker', mutations, outboxId ? '(queued: ' + outboxId + ')' : '');
  lastMutateOutcome = outboxId ? 'queued' : 'failed';
  showSaveFailedNotice(!!outboxId);
  storeCache = null;
  lastSelfWriteAt = Date.now();
  return getStore();
}

// ---- Sign-in gate ----
//
// An account is required to use the extension at all, not just to save. Nothing
// is injected into Messenger and the panel offers only a sign-in prompt until
// somebody signs in. Enforcement still lives in the background (saveStore
// refuses when signed out) — this is what stops the UI from pretending to work.
//
// The answer is cached because the sidebar pass runs on a 2s interval and a
// round trip per pass would be pure waste. Two things refresh it: the TTL, and
// the session key changing (signing in from the popup or the website unlocks
// every open Messenger tab straight away, no reload).

const SIGNED_IN_TTL_MS = 30_000;
let signedInCache: boolean | null = null;
let signedInCheckedAt = 0;
let signedInInFlight: Promise<boolean> | null = null;

async function isSignedIn(): Promise<boolean> {
  if (signedInCache !== null && Date.now() - signedInCheckedAt < SIGNED_IN_TTL_MS) return signedInCache;
  if (signedInInFlight) return signedInInFlight;

  signedInInFlight = (async () => {
    const res = await sendBg<{ signedIn?: boolean }>({ type: 'GET_SIGNED_IN' });
    // No answer means the worker is asleep or restarting — not that the user is
    // signed out. Keep the last known answer rather than locking a working
    // session out mid-use; a fresh tab with no answer yet stays locked, which is
    // the safe direction.
    if (res && typeof res.signedIn === 'boolean') {
      signedInCache = res.signedIn;
      signedInCheckedAt = Date.now();
    }
    return signedInCache ?? false;
  })().finally(() => { signedInInFlight = null; });

  return signedInInFlight;
}

/** Forget the cached answer so the next check really asks. */
function invalidateSignedIn(): void {
  signedInCache = null;
  signedInCheckedAt = 0;
}

// Remove everything we've injected into Messenger. Runs when a sidebar pass
// finds the extension locked, so signing out clears the page instead of leaving
// stale chips and "+" buttons behind on rows the user can no longer act on.
function removeInjectedSidebarUi(): void {
  document.querySelectorAll('[data-crm-chips]').forEach((el) => el.remove());
  document.querySelectorAll('[data-crm-add-tag]').forEach((el) => el.remove());
}

// The write never reached the service worker. Rare, but silent data loss is
// worse than an unwelcome toast — the person needs to know their edit didn't
// take so they can redo it.
let saveFailedNoticeShownAt = 0;
function showSaveFailedNotice(queued = false): void {
  if (Date.now() - saveFailedNoticeShownAt < 20_000) return;
  saveFailedNoticeShownAt = Date.now();
  const el = document.createElement('div');
  el.setAttribute('data-crm-savefail-notice', '1');
  el.style.cssText =
    'position:fixed;bottom:20px;right:20px;z-index:2147483647;max-width:320px;background:#5c1c1c;' +
    'color:#fff;font:13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;padding:14px 16px;' +
    'border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.28);';
  el.innerHTML = queued
    ? '<strong style="display:block;margin-bottom:4px;">Saving that change is delayed</strong>' +
      'The extension is busy and didn\'t answer. Your change is kept and will be saved automatically within ' +
      'a minute or two of it recovering — you can close this tab. It may not show here until then.'
    : '<strong style="display:block;margin-bottom:4px;">That change wasn\'t saved</strong>' +
      `${WORKER_NOT_LOADED} Reload this tab and try again.`;
  if (queued) el.style.background = '#5c4a1c';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 12_000);
}

// Nothing works without an account — free or paid. Say so where the person is
// working, with a one-click way to fix it, rather than failing silently.
let signedOutNoticeShownAt = 0;
function showSignedOutNotice(): void {
  if (Date.now() - signedOutNoticeShownAt < 30_000) return;
  signedOutNoticeShownAt = Date.now();
  const el = document.createElement('div');
  el.setAttribute('data-crm-signedout-notice', '1');
  el.style.cssText =
    'position:fixed;bottom:20px;right:20px;z-index:2147483647;max-width:320px;background:#1c1c1c;' +
    'color:#fff;font:13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;padding:14px 16px;' +
    'border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.28);';
  el.innerHTML =
    `<strong style="display:block;margin-bottom:4px;">Sign in to use ${PRODUCT_NAME}</strong>` +
    'Nothing was saved. Sign in with Google or email to unlock the extension — free accounts store up to 25 contacts. ' +
    '<button type="button" data-crm-signin="1" ' +
    'style="color:#7fb3ff;font-weight:600;background:none;border:0;padding:0;cursor:pointer;font:inherit;text-decoration:underline;">Sign in</button>';
  // Through the background, so it knows a website sign-in is expected (security review A3).
  el.querySelector('[data-crm-signin]')?.addEventListener('click', () => { void sendBg({ type: 'ACCOUNT_SIGN_IN_WEB' }); });
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 15_000);
}

// The free plan stores 25 contacts. When a save is turned away because of that,
// say so plainly right where the person is working instead of failing quietly.
let planNoticeShownAt = 0;
function showPlanLimitNotice(): void {
  if (Date.now() - planNoticeShownAt < 60_000) return; // don't nag
  planNoticeShownAt = Date.now();
  const el = document.createElement('div');
  el.setAttribute('data-crm-plan-notice', '1');
  el.style.cssText =
    'position:fixed;bottom:20px;right:20px;z-index:2147483647;max-width:320px;background:#1c1c1c;' +
    'color:#fff;font:13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;padding:14px 16px;' +
    'border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.28);';
  el.innerHTML =
    '<strong style="display:block;margin-bottom:4px;">Free plan is full (25 contacts)</strong>' +
    'Your existing contacts are safe — new ones just aren\'t being saved. ' +
    '<a href="' + PLATFORM_URL + '/account/billing" target="_blank" rel="noopener" ' +
    'style="color:#7fb3ff;font-weight:600;">Upgrade for unlimited</a>';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 12_000);
}


function isExtensionAlive(): boolean {
  try {
    return typeof chrome !== 'undefined' && typeof chrome.runtime !== 'undefined' && !!chrome.runtime.id;
  } catch {
    return false;
  }
}

// Build the canonical chat URL for a thread. Prefer the live href from a
// sidebar link so we get the exact URL Facebook uses (some threads use numeric
// ids, others use usernames). Fall back to constructing from the current page.
function buildChatUrl(threadId: string, link?: HTMLAnchorElement): string {
  if (link?.href) {
    // Strip any trailing query/hash but keep the path
    try {
      const u = new URL(link.href);
      return u.origin + u.pathname;
    } catch { /* fall through */ }
  }
  // If we're currently on this thread's page, use window.location
  if (window.location.pathname.includes(`/t/${threadId}`)) {
    return `${window.location.origin}${window.location.pathname}`;
  }
  return `https://www.facebook.com/messages/t/${threadId}/`;
}

// ---- Thread identity resolution ----
//
// The alias logic itself lives in ./contacts (pure, testable). Here we only
// memoize the index: sidebar injection resolves every visible row on each pass
// and runs on a 2s safety interval, so rebuilding it per row would be
// O(rows × contacts) of URL parsing on a page Facebook is already thrashing.
// Invalidated on every write (saveStore) and every external change.
let threadIndex: Map<string, Conversation> | null = null;
let threadIndexFor: Store | null = null;

function invalidateThreadIndex(): void {
  threadIndex = null;
  threadIndexFor = null;
}

/**
 * The stored contact that owns `threadId`, matching on any of its aliases. An
 * exact store-key hit always wins; alias matches are the fallback that lets a
 * profile-added contact line up with their Messenger row.
 */
function findConversationForThread(store: Store, threadId: string): Conversation | null {
  const direct = store.conversations[threadId];
  if (direct) return direct;
  if (!threadIndex || threadIndexFor !== store) {
    threadIndex = buildThreadIndex(store);
    threadIndexFor = store;
  }
  return threadIndex.get(threadId.toLowerCase()) || null;
}

/**
 * Snapshot every name this page could offer, for the capture diagnostic.
 *
 * Read at capture time and never again: the whole class of bug this exists to
 * explain is "a later read saw something different", so a record assembled
 * afterwards would be evidence of the wrong moment. Each reader is called
 * inside its own try/catch — a diagnostic must never be the thing that breaks
 * a save.
 */
function nameCandidates(threadId: string | null, link?: HTMLAnchorElement): Record<string, string> {
  const out: Record<string, string> = {};
  const safe = (key: string, fn: () => string) => {
    try {
      const v = fn();
      if (v) out[key] = v;
    } catch (e) {
      out[key] = `<threw: ${String(e)}>`;
    }
  };
  safe('pageOffered', () => pageOfferedName(threadId));
  if (link) safe('sidebarLink', () => getNameFromLink(link));
  safe('activeThread', () => getActiveThreadName());
  if (isProfilePage()) {
    safe('profilePage', () => getProfilePageName());
    safe('profileExtractorLive', () => extractProfilePageName());
    if (firstProfileName) out.firstProfileNamePinned = firstProfileName.name;
  }
  safe('documentTitle', () => document.title);
  return out;
}

// ---- Name-change trace (diagnostic) ----
//
// Debugging "the contact's name turns into 'Draft' / the message being sent
// while I'm in the chat, then fixes itself when I click the panel". Every name
// a page read OFFERED for a contact, and every name change a write actually
// made, goes into a ring buffer in chrome.storage.local (per machine, never
// synced, never part of the store). The 🩺 button in the panel header copies
// it as text to paste into a bug report.
//
// Offers that match the stored name are only counted, not logged with a full
// DOM breakdown, so a panel that re-renders every few seconds doesn't push the
// interesting entries out of the buffer.
const NAME_TRACE_KEY = 'crmNameTrace';
const NAME_TRACE_MAX = 200;
interface NameTraceEntry { at: number; kind: string; threadId?: string; [k: string]: unknown }
let nameTrace: NameTraceEntry[] | null = null;
let nameTraceSaveTimer: ReturnType<typeof setTimeout> | null = null;
let nameTraceQuietOffers = 0;

async function loadNameTrace(): Promise<NameTraceEntry[]> {
  if (nameTrace) return nameTrace;
  try {
    const got = await chrome.storage.local.get(NAME_TRACE_KEY);
    const list = got?.[NAME_TRACE_KEY];
    nameTrace = Array.isArray(list) ? list : [];
  } catch {
    nameTrace = [];
  }
  return nameTrace;
}

// Contacts whose stored name changed by itself (not a rename typed in the
// panel) since the trace was last copied, with the names it went through, so
// a flip that has already flipped back ("Jane → Draft → Jane") still shows.
// In memory only: it's a cue to copy the trace, which IS persisted.
interface NameChangeAlert { id: string; names: string[]; changes: number; firstAt: number }
const nameChangeAlerts = new Map<string, NameChangeAlert>();

function noteNameChange(id: string, before: string, after: string): void {
  const a = nameChangeAlerts.get(id) ?? { id, names: [before], changes: 0, firstAt: Date.now() };
  a.names.push(after);
  if (a.names.length > 6) a.names.splice(1, a.names.length - 6);
  a.changes++;
  nameChangeAlerts.set(id, a);
  refreshNameChangeIndicator();
}

function recordNameTrace(entry: NameTraceEntry): void {
  if ((entry.kind === 'write' || entry.kind === 'external') && entry.threadId
      && typeof entry.before === 'string' && typeof entry.after === 'string'
      && !(Array.isArray(entry.ops) && entry.ops.some((o) => /^(renameContact|adoptPageName)/.test(String(o))))) {
    noteNameChange(entry.threadId, entry.before, entry.after);
  }
  void loadNameTrace().then((list) => {
    list.push(entry);
    if (list.length > NAME_TRACE_MAX) list.splice(0, list.length - NAME_TRACE_MAX);
    if (nameTraceSaveTimer) return;
    nameTraceSaveTimer = setTimeout(() => {
      nameTraceSaveTimer = null;
      try { void chrome.storage.local.set({ [NAME_TRACE_KEY]: list }); } catch { /* extension reloaded */ }
    }, 400);
  }).catch(() => { /* a diagnostic never breaks anything */ });
}

/** Short call-site hint: which function asked. Unminified build, so names survive. */
function traceCaller(): string {
  const lines = (new Error().stack || '').split('\n').slice(3, 7);
  return lines.map((l) => l.trim().replace(/^at\s+/, '').replace(/\(?chrome-extension:\/\/[^)]*\)?/, '').trim()).filter(Boolean).join(' < ');
}

/** What the page looks like around a name read, step by step (see explainNameFromLink). */
function nameReadContext(threadId: string, link?: HTMLAnchorElement): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const safe = (key: string, fn: () => unknown) => {
    try { out[key] = fn(); } catch (e) { out[key] = `<threw: ${String(e)}>`; }
  };
  safe('url', () => location.href);
  safe('openThreadId', () => getActiveThreadId());
  safe('panelOnOpenThread', () => threadId === getActiveThreadId());
  if (link) safe('clickedRow', () => explainNameFromLink(link));
  else safe('ownRow', () => { const l = sidebarLinkForThread(threadId); return l ? explainNameFromLink(l) : null; });
  safe('activeThread', () => explainActiveThreadName(getActiveThreadId()));
  safe('focusInComposer', () => {
    const a = document.activeElement as HTMLElement | null;
    return !!a && (a.isContentEditable || a.getAttribute('role') === 'textbox');
  });
  return out;
}

/** Contacts whose stored name differs between two stores (ids → [before, after]). */
function nameChanges(before: Store | null, after: Store): Record<string, [string, string]> {
  const out: Record<string, [string, string]> = {};
  if (!before) return out;
  for (const [id, conv] of Object.entries(after.conversations)) {
    const prev = before.conversations[id];
    if (prev && prev.participantName !== conv.participantName) out[id] = [prev.participantName, conv.participantName];
  }
  return out;
}

async function copyNameTrace(): Promise<string> {
  const list = await loadNameTrace();
  const store = storeCache;
  const header = [
    `CRM name trace — ${new Date().toISOString()}`,
    `page: ${location.href}`,
    `entries: ${list.length} (newest last); offers matching the stored name skipped since load: ${nameTraceQuietOffers}`,
    `extension: ${(() => { try { return chrome.runtime.getManifest().version; } catch { return '?'; } })()}`,
  ];
  const rows = list.map((e) => {
    const name = e.threadId && store?.conversations[e.threadId]?.participantName;
    return JSON.stringify({ ...e, at: new Date(e.at).toISOString(), ...(name ? { nameNow: name } : {}) });
  });
  const text = [...header, '', ...rows].join('\n');
  try { await navigator.clipboard.writeText(text); } catch {
    // Clipboard can be refused without a fresh user gesture; fall back to a textarea copy.
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } finally { ta.remove(); }
  }
  return text;
}

// Path segments that are Facebook pages, not people's profiles.
const NOT_PROFILE_PATHS = new Set([
  'messages', 't', 'e2ee', 'groups', 'events', 'watch', 'marketplace', 'gaming', 'photo', 'photos', 'stories',
  'hashtag', 'notifications', 'settings', 'help', 'friends', 'pages', 'reel', 'reels', 'search', 'bookmarks',
  'saved', 'policies', 'privacy', 'login', 'me', 'home.php', 'ads', 'business', 'fundraisers', 'memories',
  'permalink.php', 'story.php', 'share', 'l.php', 'sharer', 'dialog', 'video', 'videos', 'live',
]);

/**
 * Who the OPEN conversation is with, from the profile link in its header (the
 * name/avatar at the top of the chat). A Messenger chat id is per pair of
 * people, but the profile is the person — the same for every team member.
 *
 * Only links in the header strip count: the messages below can contain links
 * to other people's profiles and pages. Not verified against every layout —
 * null when nothing qualifies, and nothing else depends on it being found.
 */
function openThreadProfile(): ThreadProfile | null {
  return headerProfileLinks()[0]?.profile ?? null;
}

/**
 * The open conversation's own name, from its header only: the text of the
 * header's profile link (the same links openThreadProfile trusts), else a
 * heading inside the header strip (group chats have no profile link). Never
 * the sidebar row, whose text runs the name together with the preview line —
 * that is where "Draft" came from. '' when the header hasn't rendered.
 */
function openThreadHeaderName(): string {
  for (const { a } of headerProfileLinks()) {
    for (const raw of [a.getAttribute('aria-label'), a.querySelector('img[alt]')?.getAttribute('alt'), a.textContent]) {
      const n = cleanName(raw);
      if (looksLikeName(n)) return n;
    }
  }
  const main = document.querySelector<HTMLElement>('[role="main"]');
  if (!main) return '';
  const top = main.getBoundingClientRect().top;
  for (const h of Array.from(main.querySelectorAll<HTMLElement>('h1, h2, [role="heading"]'))) {
    const r = h.getBoundingClientRect();
    const dy = r.top - top;
    if (!r.width || dy < -4 || dy > 140) continue;
    const n = cleanName(h.textContent);
    if (looksLikeName(n)) return n;
  }
  return '';
}

// The header must give the SAME name on two reads at least this far apart
// before the panel suggests it, so a header caught mid-render (or still showing
// the previous chat) can't be offered.
const HEADER_CONFIRM_MS = 1_000;
let headerRead: { threadId: string; name: string; at: number } | null = null;
let headerRecheckTimer: ReturnType<typeof setTimeout> | null = null;

/** The header name once it has held still for HEADER_CONFIRM_MS, else ''. */
function confirmedHeaderName(threadId: string): string {
  const name = openThreadHeaderName();
  if (!name) { headerRead = null; return ''; }
  const now = Date.now();
  if (headerRead && headerRead.threadId === threadId && headerRead.name === name) {
    if (now - headerRead.at >= HEADER_CONFIRM_MS) return name;
  } else {
    headerRead = { threadId, name, at: now };
  }
  // Not confirmed yet: look again shortly, once, so the suggestion appears
  // without waiting for something else to re-render the panel.
  if (!headerRecheckTimer) {
    headerRecheckTimer = setTimeout(() => {
      headerRecheckTimer = null;
      if (panelEl && panelEl.style.display !== 'none' && currentPanelThreadId === threadId) void renderPanel();
    }, HEADER_CONFIRM_MS + 200);
  }
  return '';
}

/** Header-strip links to a Facebook profile, top to bottom. */
function headerProfileLinks(): Array<{ a: HTMLAnchorElement; profile: ThreadProfile }> {
  const out: Array<{ a: HTMLAnchorElement; profile: ThreadProfile }> = [];
  const main = document.querySelector<HTMLElement>('[role="main"]');
  if (!main) return out;
  const top = main.getBoundingClientRect().top;
  for (const a of Array.from(main.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    const r = a.getBoundingClientRect();
    // Header strip only: from the pane's top edge down ~140px. Messages
    // scrolled up out of view sit ABOVE the top (negative offset) and can hold
    // links to other people's profiles, so those don't count either.
    // Measured 2026-11-03: the name/avatar links sit ~22px and ~110px down.
    const dy = r.top - top;
    if (!r.width || dy < -4 || dy > 140) continue;
    let u: URL;
    try { u = new URL(a.href, location.href); } catch { continue; }
    if (!/(^|\.)facebook\.com$/i.test(u.hostname)) continue;
    const seg = u.pathname.split('/').filter(Boolean);
    if (seg[0] === 'profile.php') {
      const id = u.searchParams.get('id');
      if (id && /^\d+$/.test(id)) out.push({ a, profile: { fbUserId: id, profileUrl: `https://www.facebook.com/profile.php?id=${id}` } });
      continue;
    }
    if (seg.length !== 1 || NOT_PROFILE_PATHS.has(seg[0].toLowerCase()) || !/^[A-Za-z0-9.]+$/.test(seg[0])) continue;
    out.push({
      a,
      profile: /^\d+$/.test(seg[0])
        ? { fbUserId: seg[0], profileUrl: `https://www.facebook.com/profile.php?id=${seg[0]}` }
        : { fbUsername: seg[0], profileUrl: `https://www.facebook.com/${seg[0]}` },
    });
  }
  return out;
}

async function ensureConversation(threadId: string, link?: HTMLAnchorElement, opts: MutateOpts = {}): Promise<Conversation | null> {
  // Only assembled when this could be a FIRST capture — an already-saved
  // contact re-asserting its chat URL on the sidebar's 2s pass is the common
  // case by a wide margin, and building a diagnostic for it every time would
  // be pure waste. The mutation drops it when the contact turns out to exist.
  const storeNow = await getStore();
  const knownConv = findConversationForThread(storeNow, threadId);
  const known = !!knownConv;
  // A name is offered only when it could be TAKEN: a first capture, or a
  // stored name that is damaged and may be repaired. upsertContact writes a
  // name once and never replaces a fine one from a page read (its comment has
  // why), so reading the page on every render for a known contact was all risk
  // and no use. Real name changes come through the header suggestion instead
  // (see headerNameSuggestion).
  const wantsName = !knownConv || (!knownConv.nameManual
    && isDamagedName(knownConv.participantName, Object.values(storeNow.tags).map((t) => t.name)));
  const offered = !wantsName ? '' : link ? getNameFromLink(link) : pageOfferedName(threadId);
  const nameBefore = knownConv?.participantName;
  // Diagnostic: an offer that differs from what's stored is the interesting
  // case (see NAME_TRACE_KEY). Read the page NOW, at the moment of the offer.
  const offerDiffers = !!offered && offered !== 'Unknown' && offered !== nameBefore;
  const traceCtx = offerDiffers ? nameReadContext(threadId, link) : null;
  const traceFrom = offerDiffers ? traceCaller() : '';
  if (!offerDiffers) nameTraceQuietOffers++;

  const next = await mutate([
    {
      op: 'upsertContact',
      threadId,
      chatUrl: buildChatUrl(threadId, link),
      // Offer whatever THIS page is a credible source for (pageOfferedName —
      // '' when it isn't one); whether the offer is actually taken depends on
      // how the record was matched and whether the name was hand-set, and that
      // rule lives in the mutation so it runs against the real store.
      name: offered,
      allowCreate: true,
      // The person's profile, when this is the conversation on screen.
      ...(threadId === getActiveThreadId() ? (() => { const p = openThreadProfile(); return p ? { profile: p } : {}; })() : {}),
      ...(known ? {} : {
        diag: {
          at: Date.now(),
          via: 'messenger' as const,
          saved: offered || 'Unknown',
          url: window.location.href,
          urlThreadId: getActiveThreadId() || undefined,
          threadId,
          candidates: nameCandidates(threadId, link),
          notes: [
            link ? 'name read from the sidebar row that was clicked' : 'no sidebar row — name came from pageOfferedName',
            threadId === getActiveThreadId() ? 'panel is on the open conversation' : 'panel is on a DIFFERENT conversation than the open one',
          ],
        },
      }),
    },
  ], opts);
  if (offerDiffers) {
    const after = findConversationForThread(next, threadId);
    recordNameTrace({
      at: Date.now(),
      kind: 'offer',
      threadId: knownConv?.id ?? threadId,
      before: nameBefore ?? null,
      offered,
      after: after?.participantName ?? null,
      taken: !!after && after.participantName === offered && offered !== nameBefore,
      source: link ? 'clicked sidebar row' : 'pageOfferedName',
      nameManual: !!after?.nameManual,
      from: traceFrom,
      page: traceCtx,
    });
  }
  if (lastSavedTo) {
    // Saved into the workspace picked for it, not the open one.
    routedThreads.set(threadId.toLowerCase(), lastSavedTo);
    lastSavedTo = null;
    return null;
  }
  const found = findConversationForThread(next, threadId);
  // Just created here: the panel offers "Move to…" another workspace for it.
  if (!known && found) justCreatedThread = threadId.toLowerCase();
  return found;
}

// Find an already-saved contact that matches a profile page, by profile URL
// or by the Messenger thread id the URL resolves to.
function findConversationForProfile(store: Store, profileUrl: string): Conversation | null {
  const pk = profileKey(profileUrl);
  if (pk) {
    for (const conv of Object.values(store.conversations)) {
      if (profileKey(conv.profileUrl) === pk) return conv;
    }
  }
  const thread = extractThreadFromProfileUrl(profileUrl);
  if (thread) {
    const byUrlThread = findConversationForThread(store, thread.threadId);
    if (byUrlThread) return byUrlThread;
  }
  // A vanity profile URL carries no numeric id, so a contact captured from
  // Messenger (keyed on that numeric id, and with no profileUrl to match on)
  // would look like a stranger here — and clicking "Add to CRM" would make a
  // second copy of them. Read the numeric id off the page itself to catch it.
  if (isProfilePage()) {
    const pageThread = getProfilePageThreadId();
    if (pageThread) {
      const byPage = findConversationForThread(store, pageThread);
      if (byPage) return byPage;
    }
  }
  return null;
}

// Create a new contact directly from a profile page (no Messenger thread
// required yet). Mirrors the CSV-import identity resolution so the contact
// lines up with any Messenger-captured or imported copy of the same person.
async function addProfileContact(profileUrl: string, name: string, opts: MutateOpts = {}): Promise<Conversation | null> {
  const norm = normalizeProfileUrl(profileUrl) || profileUrl;
  const thread = extractThreadFromProfileUrl(profileUrl);
  // The numeric fbid read off the page. This is the id the Messenger sidebar
  // uses, so keying on it (rather than on a vanity username) is what keeps this
  // contact and their message-list row the same person from the start.
  const pageThread = isProfilePage() ? getProfilePageThreadId() : null;

  const next = await mutate([
    {
      op: 'addProfileContact',
      profileUrl: norm,
      name,
      pageThreadId: pageThread,
      urlThreadId: thread?.threadId ?? null,
      urlThreadNumeric: thread?.numeric,
      diag: {
        at: Date.now(),
        via: 'profile' as const,
        saved: name,
        url: window.location.href,
        threadId: pageThread || thread?.threadId || undefined,
        candidates: nameCandidates(null),
        // The confirmed read is the one the panel pinned for this profile —
        // see firstProfileName. Its ABSENCE here is itself the finding: it
        // means the name was saved off an unconfirmed read.
        confirmed: !!firstProfileName && firstProfileName.key === currentProfileKey(),
        notes: [
          pageThread ? `numeric fbid read off the page: ${pageThread}` : 'no numeric fbid could be read off the page',
        ],
      },
    },
  ], opts);
  if (lastSavedTo) {
    routedThreads.set(`profile:${profileKey(norm) || norm}`, lastSavedTo);
    lastSavedTo = null;
    return null;
  }
  return findConversationForProfile(next, profileUrl);
}

// ---- Sidebar tag injection ----

let sidebarDebounce: number | null = null;
let lastInjectAt = 0;
let lastLoggedLinkCount = -1;

// Open the CRM panel bound to a specific thread, without navigating the page
// into that conversation. Used by the per-row "add tags" button so the user can
// tag people straight from the message list.
//
// `anchor` is where on screen the panel should open — the "+" button that was
// clicked. Tagging from the list is a per-row gesture, and docking the panel in
// the corner made every one of those a full trip across the window and back.
async function openPanelForThread(threadId: string, link?: HTMLAnchorElement, anchor?: AnchorBox) {
  if (!panelEl) buildLauncher();

  // Locked: open the panel on the sign-in prompt rather than creating a contact
  // that the background would refuse to save anyway.
  if (!(await isSignedIn())) {
    currentPanelThreadId = null;
    panelAnchor = anchor ?? null;
    if (panelEl) {
      if (!panelAnchor) resetPanelPosition();
      panelEl.style.display = 'block';
      await renderPanel();
    }
    return;
  }

  // Reaching for this person from the sidebar is an explicit "I want them in
  // the CRM", so it lifts any earlier removal.
  removedThreads.delete(threadId);
  try {
    await ensureConversation(threadId, link);
  } catch (e) {
    console.error('[CRM] openPanelForThread: failed to ensure conversation', e);
  }
  currentPanelThreadId = threadId;
  panelAnchor = anchor ?? null;
  if (panelEl) {
    if (!panelAnchor) resetPanelPosition();
    panelEl.style.display = 'block';
    await renderPanel(); // repositions to panelAnchor once the content is in
  }
}

// Attach a small always-visible "+" button to a sidebar conversation link
// (idempotent). It's absolutely positioned inside the link so it adds no row
// height. Its own click/mousedown are swallowed so clicking it opens the panel
// for this exact person instead of following the link into the thread.
function ensureAddTagButton(link: HTMLAnchorElement) {
  if (link.querySelector('[data-crm-add-tag]')) return;

  // Anchor must be a positioning context so the button can sit in its corner.
  if (getComputedStyle(link).position === 'static') link.style.position = 'relative';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('data-crm-add-tag', '');
  btn.className = 'fb-crm-add-tag-btn';
  btn.title = 'Add tags';
  btn.textContent = '+';

  // Swallow the events Facebook's row uses for navigation so clicking the
  // button tags the person instead of opening the conversation.
  const swallow = (e: Event) => { e.preventDefault(); e.stopPropagation(); };
  btn.addEventListener('mousedown', swallow, true);
  btn.addEventListener('click', (e) => {
    swallow(e);
    // Measured before any awaiting: the panel opens where the button is right
    // now, not where a virtualized list has moved it to by the time the store
    // read comes back.
    const at = anchorBoxOf(btn);
    // Resolve the thread from the current link href at click time (Facebook
    // recycles row nodes, so a captured id could be stale).
    const anchor = btn.closest<HTMLAnchorElement>('a[href*="/t/"]');
    const id = anchor ? extractThreadId(anchor.href) : null;
    if (id) openPanelForThread(id, anchor || undefined, at);
  }, true);

  link.appendChild(btn);
}

// One injection pass at a time. The three triggers (2s safety interval, scroll,
// MutationObserver) fire independently and each pass awaits a store read, so
// without this they pile up — several passes in flight at once, all doing the
// same work against the same DOM. A trailing re-run keeps the last request from
// being dropped.
let injectInFlight = false;
let injectQueued = false;

async function injectSidebarTags(): Promise<void> {
  if (injectInFlight) { injectQueued = true; return; }
  injectInFlight = true;
  try {
    do {
      injectQueued = false;
      await injectSidebarTagsOnce();
    } while (injectQueued);
  } finally {
    injectInFlight = false;
  }
}

async function injectSidebarTagsOnce() {
  lastInjectAt = Date.now();

  // Locked without an account: draw nothing, and take down anything a previous
  // signed-in pass left behind. The launcher stays so there's still a way to
  // reach the sign-in prompt.
  if (!(await isSignedIn())) {
    removeInjectedSidebarUi();
    return;
  }

  const store = await getStore();
  const links = document.querySelectorAll<HTMLAnchorElement>('a[href*="/t/"]');

  // Repair legacy contacts before rendering, so their chips appear on this pass
  // rather than the next one. No-op once everyone visible is bound, which is
  // why it can sit in the hot path.
  await bindOrphansByName(store, Array.from(links));
  // Only log when the link count changes, to avoid spamming the console
  // (this now runs on a periodic safety interval as well).
  if (links.length !== lastLoggedLinkCount) {
    lastLoggedLinkCount = links.length;
    console.log(`[CRM] Sidebar injection: found ${links.length} conversation links`);
  }

  links.forEach(link => {
    const threadId = extractThreadId(link.href);
    if (!threadId) return;

    // Resolve by alias, not just by store key: a contact first captured from
    // their profile page is keyed on that profile's id, which differs from the
    // /t/<id> Facebook uses here. Without this their chips never render.
    const conv = findConversationForThread(store, threadId);
    // hideInSidebar tags are deliberately dropped here and only here: they stay
    // fully present in the CRM panel, the dashboard and search. It's for tags
    // that sit on most of your contacts, where a chip on every row is noise.
    const tags: Tag[] = conv
      // "Only show the furthest tag" funnels collapse first, so a hidden
      // furthest stage hides the group's chip rather than promoting another.
      ? (collapseToFurthestStage(conv.tags, store.tags, store.tagGroups)
          .map(tid => store.tags[tid]).filter((t): t is Tag => !!t && !t.hideInSidebar))
      : [];

    // Find or create our chip container inside the link
    let container = link.querySelector<HTMLElement>('[data-crm-chips]');
    if (!container) {
      container = document.createElement('div');
      container.setAttribute('data-crm-chips', threadId);
      // Prevent click-through so interacting with chips doesn't navigate
      container.addEventListener('click', e => e.stopPropagation());
      container.addEventListener('mousedown', e => e.stopPropagation());
      link.appendChild(container);
    } else if (container.getAttribute('data-crm-chips') !== threadId) {
      // Facebook virtualizes the message list and recycles row nodes, so this
      // container can still be showing the row's PREVIOUS occupant's tags.
      // Clear it and retarget it now rather than leaving one person's chips
      // sitting under another person's name until the repaint below.
      container.innerHTML = '';
      container.setAttribute('data-crm-chips', threadId);
    }

    if (tags.length === 0) {
      container.innerHTML = '';
      container.style.display = 'none';
    } else {
      container.style.display = 'flex';
      container.innerHTML = tags
        // Same computed foreground as every other chip. These sit on
        // Messenger's own conversation rows, where a white label on a pale tag
        // was effectively invisible.
        .map(t => {
          const { fill, fg } = readableFill(t.color);
          return `<span class="fb-crm-sidebar-chip" style="background:${fill};color:${fg}">${escapeHtml(t.name)}</span>`;
        })
        .join('');
    }

    // Add-tags button: a small always-visible "+" on each conversation row that
    // opens the CRM panel for THIS person without navigating into the thread.
    // Absolutely positioned so it never adds height to the row.
    ensureAddTagButton(link);
  });
}

// Throttle (not a pure debounce). Facebook mutates the DOM constantly —
// presence dots, typing indicators, virtualized scrolling — so a debounce
// that resets on every mutation can be starved indefinitely and never fire.
// This guarantees injection runs at least once every MIN_GAP ms while
// mutations keep coming, while still coalescing bursts.
function scheduleSidebarInject() {
  const MIN_GAP = 500;
  if (sidebarDebounce !== null) clearTimeout(sidebarDebounce);
  const sinceLast = Date.now() - lastInjectAt;
  if (sinceLast >= MIN_GAP) {
    injectSidebarTags();
  } else {
    sidebarDebounce = window.setTimeout(injectSidebarTags, MIN_GAP - sinceLast);
  }
}

/**
 * Apply planOrphanBinds (see ./contacts for the matching rules and why they are
 * as strict as they are) to the rows currently on screen. Every bind is logged.
 * Returns how many were made.
 */
async function bindOrphansByName(store: Store, links: HTMLAnchorElement[]): Promise<number> {
  const byThread = new Map<string, HTMLAnchorElement>();
  const rows: ThreadRow[] = [];
  for (const link of links) {
    const threadId = extractThreadId(link.href);
    if (!threadId || byThread.has(threadId)) continue;
    byThread.set(threadId, link);
    rows.push({ threadId, name: extractNameFromLink(link) });
  }
  if (!rows.length) return 0;

  const binds = planOrphanBinds(store, rows);
  if (!binds.length) return 0;

  const mutations: Mutation[] = [];
  for (const { conversationId, threadId } of binds) {
    const conv = store.conversations[conversationId];
    if (!conv) continue;
    mutations.push({
      op: 'bindThread',
      conversationId,
      threadId,
      chatUrl: buildChatUrl(threadId, byThread.get(threadId)),
    });
    console.log(`[CRM] Linked "${conv.participantName}" (${conv.id}) to thread ${threadId} by name`);
  }

  if (mutations.length) await mutate(mutations);
  return mutations.length;
}

// ---- Diagnostic: how well do sidebar rows line up with the CRM? ----
//
// Runs in the content script because it is the only place that can see BOTH the
// store and the Messenger DOM. Read-only, and it reports through the same
// planOrphanBinds the binder uses, so it can never drift from real behaviour.
// Logs once per page load.
async function diagnoseSidebarMatching(): Promise<void> {
  if (!isMessagesPage()) return;
  const store = await getStore();
  const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/t/"]'));
  const convs = Object.values(store.conversations);
  const orphans = convs.filter(isUnboundOrphan);

  const seen = new Set<string>();
  const rows: ThreadRow[] = [];
  for (const link of links) {
    const threadId = extractThreadId(link.href);
    if (!threadId || seen.has(threadId)) continue;
    seen.add(threadId);
    rows.push({ threadId, name: extractNameFromLink(link) });
  }

  const pending = planOrphanBinds(store, rows);
  const bindFor = new Map(pending.map((b) => [b.threadId, b.conversationId]));
  const report = rows.map((r) => {
    const hit = findConversationForThread(store, r.threadId);
    return {
      threadId: r.threadId,
      numeric: /^\d+$/.test(r.threadId),
      rowName: r.name,
      inCrm: !!hit,
      tags: hit ? hit.tags.length : 0,
      pendingBindTo: bindFor.get(r.threadId) || '',
    };
  });
  const matched = report.filter((r) => r.inCrm).length;
  const unresolved = report.length - matched - pending.length;

  console.log(
    `[CRM-DIAG] rows=${report.length} contacts=${convs.length} unbound-orphans=${orphans.length}\n` +
    `[CRM-DIAG] matched=${matched} · pending name-bind=${pending.length} · still unresolved=${unresolved}`,
  );
  console.table(report.slice(0, 30));
  if (!report.length) {
    console.warn('[CRM-DIAG] No /t/ conversation links found — either this is not the message list, or Facebook changed the row markup.');
  }
}

// ---- MutationObserver ----

function startSidebarObserver() {
  const obs = new MutationObserver(mutations => {
    // Only react to mutations that don't originate from our own injections
    const ours = mutations.every(m =>
      m.addedNodes.length > 0 &&
      Array.from(m.addedNodes).every(n => {
        const el = n as HTMLElement;
        return el.nodeType === 1 && (el.hasAttribute?.('data-crm-chips') || el.closest?.('[data-crm-chips]'));
      })
    );
    if (ours) return;

    // On Messenger, react to everything: the list virtualizes, so a row can
    // change occupant without a single node being added.
    if (isMessagesPage()) { scheduleSidebarInject(); return; }

    // Anywhere else, the script is running alongside the news feed and every
    // other part of facebook.com, which mutate constantly and have nothing to
    // do with us. React only when conversation rows actually arrive — which is
    // exactly what opening the chat dropdown, and scrolling it, do.
    if (mutationsAddedRows(mutations)) scheduleSidebarInject();
  });
  obs.observe(document.body, { childList: true, subtree: true });
}

// Re-inject whenever the store changes. Two sources:
//   * local namespace, STORE_REV_KEY  → same-machine writes (panel/popup mirror)
//   * sync  namespace, crm shard keys → updates arriving from ANOTHER machine
// Both just invalidate the cache and re-render; injection is idempotent.
//
// Deliberately NOT keyed on STORAGE_KEY: that is the local cache, rewritten by
// every store *read* as well as every write. Listening on it meant a read
// notified every tab, every tab re-read, and each of those reads notified
// again — a loop that saturated the service worker once more than one tab was
// open. STORE_REV_KEY only moves when the contents genuinely changed.
if (isExtensionAlive()) {
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      // Signed in or out somewhere else (the popup, the website's hand-off).
      // Re-check immediately instead of waiting out SIGNED_IN_TTL_MS, so the
      // page locks or unlocks as soon as it happens.
      if (area === 'local' && TRUST_KEY in changes && panelEl && panelEl.style.display !== 'none') void renderPanel();
      if (area === 'local' && SESSION_KEY in changes) {
        invalidateSignedIn();
        storeCache = null;
        void injectSidebarTags();
        if (panelEl && panelEl.style.display !== 'none') void renderPanel();
        return;
      }

      const relevant =
        (area === 'local' && Object.keys(changes).some(isStoreChangeKey)) ||
        (area === 'sync' && Object.keys(changes).some(isCrmSyncKey));
      if (!relevant) return;
      const prevStore = storeCache;
      storeCache = null;
      invalidateThreadIndex();
      scheduleSidebarInject();
      void refreshLauncherSignals();
      // Skip the panel rebuild if this change is the echo of our own save —
      // the action handlers already call renderPanel() explicitly when needed.
      // Rebuilding here on every self-write created a render→save→onChanged
      // loop that wiped the new-tag input and re-randomized the color picker.
      const selfTriggered = Date.now() - lastSelfWriteAt < 1500;
      // Diagnostic: a rename made somewhere else (another tab, the background,
      // a Drive pull) — the name trace would otherwise only see this tab's writes.
      if (!selfTriggered && prevStore) {
        void getStore().then((s) => {
          for (const [id, [before, after]] of Object.entries(nameChanges(prevStore, s))) {
            recordNameTrace({ at: Date.now(), kind: 'external', threadId: id, before, after, area });
          }
        }).catch(() => { /* diagnostic only */ });
      }
      if (!selfTriggered && panelEl && panelEl.style.display !== 'none') renderPanel();
    });
  } catch (e) {
    console.warn('[CRM] Failed to register storage listener:', e);
  }
}

// ---- Pick mode ----

let pickActive = false;
let pickHandler: ((e: MouseEvent) => void) | null = null;

function enterPickMode() {
  if (pickActive) { exitPickMode(); return; }
  pickActive = true;

  // Highlight every detected sidebar link
  document.querySelectorAll('a[href*="/t/"]').forEach(el => el.setAttribute('data-crm-pick', ''));

  // Instruction banner
  const banner = document.createElement('div');
  banner.id = 'fb-crm-pick-banner';
  banner.innerHTML = `
    <span>🎯 Click a conversation in the sidebar to select it</span>
    <button id="fb-crm-pick-cancel">Cancel</button>
  `;
  document.body.appendChild(banner);
  document.getElementById('fb-crm-pick-cancel')?.addEventListener('click', exitPickMode);

  pickHandler = async (e: MouseEvent) => {
    const target = e.target as Element;
    // Walk up to find a /t/ link
    let el: Element | null = target;
    let threadId: string | null = null;
    let foundLink: HTMLAnchorElement | null = null;
    for (let i = 0; i < 25 && el; i++) {
      if (el.tagName === 'A' && el.hasAttribute('href')) {
        const href = (el as HTMLAnchorElement).href;
        const id = extractThreadId(href);
        if (id) {
          threadId = id;
          foundLink = el as HTMLAnchorElement;
          break;
        }
      }
      el = el.parentElement;
    }

    if (threadId && foundLink) {
      e.preventDefault();
      e.stopPropagation();
      exitPickMode();

      // Same gesture as the "+" button — the user is pointing at a row — so the
      // panel opens beside that row rather than back in the corner.
      const at = anchorBoxOf(foundLink);
      try {
        removedThreads.delete(threadId);
        await ensureConversation(threadId, foundLink);
        currentPanelThreadId = threadId;
        panelAnchor = at;
        if (panelEl) {
          panelEl.style.display = 'block';
          await renderPanel();
        }
      } catch (err) {
        console.error('Failed to select conversation:', err);
      }
    }
  };

  document.addEventListener('click', pickHandler, true);
}

function exitPickMode() {
  pickActive = false;
  document.querySelectorAll('[data-crm-pick]').forEach(el => el.removeAttribute('data-crm-pick'));
  document.getElementById('fb-crm-pick-banner')?.remove();
  if (pickHandler) { document.removeEventListener('click', pickHandler, true); pickHandler = null; }
}

// ---- Panel ----

let panelEl: HTMLElement | null = null;
let currentPanelThreadId: string | null = null;
let lastRenderedThread: string | null = null;
// Rename draft. null means the name row is showing the name; a string (possibly
// empty) means the row is showing its inline editor, and this is what has been
// typed so far. Kept at module scope so a re-render mid-edit doesn't drop it.
// Deliberately an in-panel editor rather than prompt(): a native dialog blocks
// the page and can't be driven by scripted/automated input.
let editingName: string | null = null;
let editingNameFocused = false;

// ---- Panel placement ----
//
// The panel normally docks above the launcher in the bottom-right corner. When
// it is opened from a specific spot on the page — the sidebar "+" button, or a
// row picked in pick mode — it opens THERE instead, so tagging a row is a click
// and a short reach rather than a trip to the far corner and back.
//
// A viewport-relative box is enough (the panel is position:fixed), and it is
// captured at click time: Facebook virtualizes the message list, so the button
// the user aimed at may have moved by the time the store read returns.

interface AnchorBox { top: number; bottom: number; left: number; right: number; }

// Where the panel is currently pinned, or null when it is on its corner dock.
// Kept at module scope because every re-render has to re-apply it: a render can
// change the panel's height (tags added, the delete confirmation opening), and
// a taller panel pinned near the bottom would otherwise run off screen.
let panelAnchor: AnchorBox | null = null;

function anchorBoxOf(el: Element): AnchorBox {
  const r = el.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
}

const PANEL_GAP = 10;       // breathing room between the anchor and the panel
const VIEWPORT_MARGIN = 8;  // never let an edge touch the window

function positionPanelAt(anchor: AnchorBox): void {
  if (!panelEl || panelEl.style.display === 'none') return;
  panelEl.classList.add('fb-crm-panel-anchored');

  // Measured after the render, so this is THIS contact's panel height rather
  // than the previous one's.
  const w = panelEl.offsetWidth;
  const h = panelEl.offsetHeight;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;

  // Open to the right of the "+" — the conversation list is on the left, so
  // that is where the room is — and flip to the other side when it isn't.
  let left = anchor.right + PANEL_GAP;
  if (left + w > vw - VIEWPORT_MARGIN) left = anchor.left - PANEL_GAP - w;
  left = Math.min(Math.max(left, VIEWPORT_MARGIN), Math.max(VIEWPORT_MARGIN, vw - w - VIEWPORT_MARGIN));

  // Top-aligned to the button, nudged only as far as it takes to fit. Aligning
  // the top (rather than centring) keeps the cursor inside the panel, next to
  // the tag controls it came for.
  let top = anchor.top - PANEL_GAP;
  top = Math.min(Math.max(top, VIEWPORT_MARGIN), Math.max(VIEWPORT_MARGIN, vh - h - VIEWPORT_MARGIN));

  panelEl.style.left = `${Math.round(left)}px`;
  panelEl.style.top = `${Math.round(top)}px`;
}

/** Put the panel back on its dock in the bottom-right corner. */
function resetPanelPosition(): void {
  panelAnchor = null;
  if (!panelEl) return;
  panelEl.classList.remove('fb-crm-panel-anchored');
  panelEl.style.left = '';
  panelEl.style.top = '';
}


// The header's "+ Tag" search (quickTag.ts). Module scope so a redraw — any
// store write, a message arriving included — puts it back as it was. Closed on
// moving to another contact and on closing the panel.
let quickTagOpen = false;
let quickTagQuery = '';
/** Index of the highlighted row among the ones that can be picked. */
let quickTagActive = 0;
/** Whether the search had focus, and how far its list was scrolled, when a redraw removed it. */
let quickTagRefocus = false;
let quickTagListTop = 0;
/** "Added X", shown over the panel for a few seconds after a pick. */
let quickTagNotice: { text: string; error: boolean; until: number } | null = null;
// ---- Conversation tracker (beta) -------------------------------------------
//
// The panel's half of tracker.ts: under the funnels, each flow this contact is
// in — the step they're at, whose turn it is, the message to send next (put in
// the Messenger box, not sent blind), and ✓ / ✗ / ⚠ to log how they answered.
// A response that isn't in the flow yet can be added from here, after a
// sentence confirming exactly what will change. Shown only with beta features on.

/** Which flow's response chooser is open, and the "add it to the flow" draft. */
let trackerUi: { trackerId: string; outcome: Outcome; adding: boolean; confirming: boolean; label: string; to: string; newTitle: string; converts: boolean } | null = null;
/** The step / version picked to send next, per flow (otherwise the proposal). */
const trackerPick = new Map<string, { nodeId: string; variantId?: string; versionId?: string }>();
/** Flow chosen in "Add to flow". */
let trackerAddFlow = '';
let trackerNotice: string | null = null;
let trackerRemoveArmed: string | null = null;
/**
 * A flow message put in the Messenger box. Recorded as sent when the user
 * actually sends from this thread (handleSendFrom) — not on insert, since they
 * may rewrite it or not send it at all. Dropped after 30 minutes.
 */
let pendingTrackerSend: { threadId: string; trackerId: string; nodeId: string; variantId?: string; versionId?: string; at: number } | null = null;
const PENDING_TRACKER_SEND_MS = 30 * 60 * 1000;

async function betaOn(): Promise<boolean> {
  await panelPrefs.ready();
  return panelPrefs.current(BETA_PREF) === true;
}

/**
 * The message a flow card shows for a step: on a split-tested step the one that
 * is this contact's unless another was picked, rendered with its {a|b} chosen.
 */
function trackerMessage(store: Store, tracker: Tracker, conv: Conversation, nodeId: string, pick?: { variantId?: string; versionId?: string }) {
  const node = nodeById(tracker, nodeId);
  if (!node) return null;
  const variantId = stepVariants(node).find((v) => v.id === pick?.variantId)?.id ?? chooseVariant(store, node, conv, tracker.id).id;
  const tpl = stepTemplate(store, node, variantId);
  const versionId = !tpl ? undefined : templateVersions(tpl).some((v) => v.id === pick?.versionId) ? pick!.versionId! : currentVersionId(tpl);
  const body = tpl ? renderForContact(versionBody(tpl, versionId), conv.participantName, `${conv.id}|${nodeId}|${variantId}|${versionId}`) : '';
  return { node, variantId, tpl, versionId, body };
}

/** The step a flow proposes sending next: theirs when it's their turn, else the first step one answer away. */
function proposedStep(tracker: Tracker, nodeId: string, yourTurn: boolean): string {
  if (yourTurn) return nodeId;
  return downstreamMessages(tracker, nodeId)[0]?.node.id || nodeId;
}

/** The thread id the composer reports for this contact (what handleSendFrom resolves). */
function threadKeyOf(conv: Conversation): string {
  return (conv.resolvedThreadId || conv.id).toLowerCase();
}

function trackerSectionHtml(conv: Conversation, store: Store): string {
  const flows = readTrackers(store);
  if (!flows.length) return '';
  const mine = flows.filter((t) => conv.trackers?.[t.id]);
  const free = flows.filter((t) => !conv.trackers?.[t.id]);
  if (!free.some((t) => t.id === trackerAddFlow)) trackerAddFlow = free[0]?.id || '';

  // Collapsible like the other panel sections (account-wide). Collapsed, the
  // title row still says how many flows this contact is in.
  const beta = '<span class="fb-crm-tracker__beta">BETA</span>';
  if (collapsedSections.has('flows')) {
    const count = mine.length ? `<span class="fb-crm-tracker__count">${mine.length} active</span>` : '';
    return `<div class="fb-crm-tracker fb-crm-tracker--collapsed" aria-label="Conversation flows">${sectionTitleRow('flows', 'Conversation flows', `${count}${beta}`, true)}</div>`;
  }

  const cards = mine.map((tracker) => {
    const track = conv.trackers![tracker.id];
    const node = nodeById(tracker, track.node);
    const status = trackStatus(tracker, track);
    const tid = escapeHtml(tracker.id);
    const sent = lastSentHere(track);
    const head = `
      <div class="fb-crm-tracker__head">
        <span class="fb-crm-tracker__flow">${escapeHtml(tracker.name)}</span>
        <span class="fb-crm-tracker__at">· ${escapeHtml(node?.title || 'deleted step')}</span>
        <span class="fb-crm-tracker__status fb-crm-tracker__status--${status}">${escapeHtml(STATUS_LABEL[status])}</span>
      </div>
      ${status === 'waiting' && sent ? `<div class="fb-crm-tracker__meta">Sent ${escapeHtml(formatRelative(sent.at))} — waiting on their answer</div>` : ''}`;
    if (!node || node.kind !== 'message') {
      return `<div class="fb-crm-tracker__card" data-tracker-card="${tid}">${head}${trackerFootHtml(tracker, track)}</div>`;
    }

    // What to send next.
    const pick = trackerPick.get(tracker.id);
    const stepId = pick && nodeById(tracker, pick.nodeId) ? pick.nodeId : proposedStep(tracker, track.node, status === 'yourTurn');
    const shown = trackerMessage(store, tracker, conv, stepId, pick);
    const { tpl, versionId } = shown || {};
    const body = shown?.body || '';
    const downstream = downstreamMessages(tracker, track.node);
    const allSteps = layoutOrder(tracker).filter((n) => n.kind === 'message');
    const opt = (n: TrackerNode, label: string) => `<option value="${escapeHtml(n.id)}"${n.id === stepId ? ' selected' : ''}>${escapeHtml(label)}</option>`;
    const stepOptions = [
      `<optgroup label="This step">${opt(node, node.title)}</optgroup>`,
      downstream.length ? `<optgroup label="Next in the flow">${downstream.map(({ node: n, via }) => opt(n, `${n.title} — if ${via.map((v) => `${OUTCOME_SYMBOL[v.outcome]} ${v.label}`).join(' / ')}`)).join('')}</optgroup>` : '',
      `<optgroup label="Any message">${allSteps.filter((n) => n.id !== node.id && !downstream.some((d) => d.node.id === n.id)).map((n) => opt(n, n.title)).join('')}</optgroup>`,
    ].join('');
    const versions = tpl ? templateVersions(tpl) : [];
    const versionSelect = tpl && versions.length > 1
      ? `<select class="fb-crm-tracker__select fb-crm-tracker__select--narrow" data-tracker-version="${tid}" aria-label="Version">${versions.map((v) => `<option value="${escapeHtml(v.id)}"${v.id === versionId ? ' selected' : ''}>${escapeHtml(versionLabel(tpl, v.id))}${v.id === currentVersionId(tpl) ? ' ✓' : ''}</option>`).join('')}</select>`
      : '';
    const variantSelect = shown && isSplit(shown.node)
      ? `<select class="fb-crm-tracker__select fb-crm-tracker__select--variant" data-tracker-variant="${tid}" aria-label="Split test message" title="This step is a split test. Theirs is picked for you; change it only if you need to.">${stepVariants(shown.node).map((v) => `<option value="${escapeHtml(v.id)}"${v.id === shown.variantId ? ' selected' : ''}>${escapeHtml(v.name)}${v.off ? ' (off)' : ''}</option>`).join('')}</select>`
      : '';
    // The preview text can be collapsed (account-wide, like the panel sections) to reach the controls below it.
    const previewCollapsed = collapsedSections.has('flowPreview');
    const pending = pendingTrackerSend && pendingTrackerSend.trackerId === tracker.id && pendingTrackerSend.threadId === threadKeyOf(conv);
    const next = !offersNextMessage(tracker, track) ? '' : `
      <div class="fb-crm-tracker__next">
        <div class="fb-crm-tracker__row">
          <button type="button" class="fb-crm-tracker__label fb-crm-tracker__preview-toggle" data-section-toggle="flowPreview" aria-expanded="${!previewCollapsed}"
            title="${previewCollapsed ? 'Show' : 'Hide'} the message preview on every flow card"><span aria-hidden="true">${previewCollapsed ? '▸' : '▾'}</span> ${status === 'yourTurn' ? 'Send next' : 'Send'}</button>
          <select class="fb-crm-tracker__select" data-tracker-step="${tid}" aria-label="Message to send">${stepOptions}</select>
          ${variantSelect}
          ${versionSelect}
        </div>
        ${previewCollapsed ? '' : `<div class="fb-crm-tracker__msg${body ? '' : ' fb-crm-tracker__msg--empty'}">${body ? escapeHtml(body) : 'No message for this step yet — write it on the dashboard’s Conversation flows page.'}</div>`}
        <div class="fb-crm-tracker__row">
          <button type="button" class="fb-crm-tracker__btn fb-crm-tracker__btn--primary" data-tracker-insert="${tid}" ${body ? '' : 'disabled'} title="Puts it in the Messenger box to edit and send — recorded as sent when you send it">Put in message box</button>
          <button type="button" class="fb-crm-funnel__link" data-tracker-mark="${tid}" title="You sent it another way — record it as sent">Mark sent</button>
        </div>
        ${pending ? '<div class="fb-crm-tracker__meta">In the message box — it’s recorded when you send it.</div>' : ''}
      </div>`;

    // How they answered.
    const ui = trackerUi && trackerUi.trackerId === tracker.id ? trackerUi : null;
    const outcomes = `
      <div class="fb-crm-tracker__label">How did they answer “${escapeHtml(node.title)}”?</div>
      <div class="fb-crm-tracker__outcomes">
        ${OUTCOMES.map((o) => `<button type="button" class="fb-crm-tracker__outcome fb-crm-tracker__outcome--${o}" aria-pressed="${ui?.outcome === o}" data-tracker-outcome="${o}" data-tracker-id="${tid}">${OUTCOME_SYMBOL[o]} ${OUTCOME_LABEL[o]}</button>`).join('')}
      </div>
      ${ui ? trackerChooserHtml(tracker, node, ui, conv.participantName) : ''}`;

    return `<div class="fb-crm-tracker__card" data-tracker-card="${tid}">${head}${next}${outcomes}${trackerFootHtml(tracker, track)}</div>`;
  }).join('');

  const add = free.length ? `
    <div class="fb-crm-tracker__add">
      ${free.length > 1 ? `<select class="fb-crm-tracker__select" id="fb-crm-tracker-addflow" aria-label="Flow">${free.map((t) => `<option value="${escapeHtml(t.id)}"${t.id === trackerAddFlow ? ' selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}</select>` : ''}
      <button type="button" class="fb-crm-tracker__btn" id="fb-crm-tracker-place">+ Add to ${free.length === 1 ? `“${escapeHtml(free[0].name)}”` : 'flow'}</button>
    </div>` : '';

  return `
    <div class="fb-crm-tracker" aria-label="Conversation flows">
      ${sectionTitleRow('flows', 'Conversation flows', beta, true)}
      ${cards}
      ${trackerNotice ? `<div class="fb-crm-tracker__notice" role="status">${escapeHtml(trackerNotice)}</div>` : ''}
      ${add}
    </div>`;
}

/**
 * "Converted?" — shown at the top of the panel, like the name-changed notice,
 * only while this contact matches a flow's "also converted when…" rule and
 * isn't marked converted or waved off ("Not yet"). Nothing changes until
 * confirmed.
 */
function trackerGoalBannerHtml(conv: Conversation, store: Store): string {
  const ctx = { now: Date.now(), tags: store.tags, tagGroups: store.tagGroups, fieldDefs: store.fieldDefs, history: store.history, savedSearches: store.savedSearches };
  const due = conversionsToConfirm(readTrackers(store), [conv], ctx);
  if (!due.length) return '';
  return due.map((g) => {
    const tid = escapeHtml(g.tracker.id);
    return `
    <div class="fb-crm-goal-alert" role="status">
      <div class="fb-crm-goal-alert-text">🏁 <b>Converted?</b> ${escapeHtml(conv.participantName || 'They')} match${conv.participantName ? 'es' : ''} what counts as converted in ${escapeHtml(g.tracker.name)}.</div>
      <div class="fb-crm-goal-alert-actions">
        <button type="button" class="fb-crm-goal-alert-yes" data-goal-confirm="${tid}" title="Count them as converted in this flow">Confirm</button>
        <button type="button" data-goal-notyet="${tid}" title="Don’t ask again about this contact in this flow">Not yet</button>
      </div>
    </div>`;
  }).join('');
}

function trackerFootHtml(tracker: Tracker, track: ContactTrack): string {
  const nodeId = track.node;
  const tid = escapeHtml(tracker.id);
  const armed = trackerRemoveArmed === tracker.id;
  // By hand: mark converted, or undo a conversion marked by hand (one recorded
  // from a converting answer or send stays — undo that by logging differently).
  const converted = trackStatus(tracker, track) === 'converted';
  const convertBtn = !converted
    ? `<button type="button" class="fb-crm-funnel__link" data-tracker-convert="${tid}" title="Count them as converted in this flow">🏁 Mark converted</button>`
    : track.converted && convertedAt(tracker, { ...track, converted: undefined }) === undefined
      ? `<button type="button" class="fb-crm-funnel__link" data-tracker-unconvert="${tid}" title="Undo: not converted after all">Undo converted</button>`
      : '';
  return `
    <div class="fb-crm-tracker__row fb-crm-tracker__foot">
      <select class="fb-crm-tracker__select" data-tracker-move="${tid}" aria-label="Move to a step">
        <option value="">Move to a step…</option>
        ${layoutOrder(tracker).filter((n) => n.id !== nodeId).map((n) => `<option value="${escapeHtml(n.id)}">${escapeHtml(n.title)}</option>`).join('')}
      </select>
      ${convertBtn}
      ${armed
        ? `<button type="button" class="fb-crm-funnel__confirm-btn" data-tracker-remove-confirm="${tid}">Remove</button><button type="button" class="fb-crm-funnel__link" data-tracker-remove-cancel="1">Keep</button>`
        : `<button type="button" class="fb-crm-funnel__link" data-tracker-remove="${tid}" title="Take them out of this flow">Remove</button>`}
    </div>`;
}

type TrackerUi = NonNullable<typeof trackerUi>;

/** The chosen outcome's responses as chips, and the "not in the flow yet" form. */
function trackerChooserHtml(tracker: Tracker, node: TrackerNode, ui: TrackerUi, name: string): string {
  const options = responsesFrom(tracker, node.id).filter((r) => r.outcome === ui.outcome);
  const chips = options.map((r) => {
    const to = nodeById(tracker, r.to);
    return `<button type="button" class="fb-crm-tracker__chip fb-crm-tracker__chip--${r.outcome}" data-tracker-respond="${escapeHtml(r.id)}" title="${escapeHtml(to ? `Then: ${to.title}` : 'No next step set yet')}">${escapeHtml(r.label)}${to ? ` → ${escapeHtml(to.title)}` : ''}</button>`;
  }).join('');
  const adding = ui.adding || options.length === 0;
  if (!adding) {
    return `<div class="fb-crm-tracker__chooser fb-crm-tracker__chooser--${ui.outcome}">${chips}<button type="button" class="fb-crm-funnel__link" data-tracker-other="1">Something else…</button></div>`;
  }
  const steps = layoutOrder(tracker).filter((n) => n.id !== node.id);
  const toOpts = [
    `<option value="">No next step yet</option>`,
    ...steps.map((n) => `<option value="${escapeHtml(n.id)}"${ui.to === n.id ? ' selected' : ''}>${escapeHtml(n.title)}</option>`),
    `<option value="new:message"${ui.to === 'new:message' ? ' selected' : ''}>＋ A new message step…</option>`,
    `<option value="new:exit"${ui.to === 'new:exit' ? ' selected' : ''}>＋ A new exit…</option>`,
  ].join('');
  const label = ui.label.trim();
  const sentence = label ? trackerSentence(tracker, node, ui) : '';
  const placeholder = ui.outcome === 'exception' ? 'What they said — e.g. Too expensive' : ui.outcome === 'yes' ? 'e.g. Sounds good' : 'e.g. Not right now';
  return `
    <div class="fb-crm-tracker__chooser fb-crm-tracker__chooser--${ui.outcome}">
      ${chips}
      <div class="fb-crm-tracker__hint">Not in the flow yet — add it, and it’s logged for ${escapeHtml(name || 'this contact')} too.</div>
      <input class="fb-crm-tracker__input" id="fb-crm-tracker-label" value="${escapeHtml(ui.label)}" placeholder="${escapeHtml(placeholder)}" aria-label="What they said" />
      <div class="fb-crm-tracker__row"><span class="fb-crm-tracker__label">then →</span><select class="fb-crm-tracker__select" id="fb-crm-tracker-to" aria-label="What you send next">${toOpts}</select></div>
      ${ui.to.startsWith('new:') ? `<input class="fb-crm-tracker__input" id="fb-crm-tracker-newtitle" value="${escapeHtml(ui.newTitle)}" placeholder="Name of the new step" aria-label="New step name" />` : ''}
      <label class="fb-crm-tracker__hint"><input type="checkbox" id="fb-crm-tracker-converts"${ui.converts ? ' checked' : ''} /> 🏁 Counts as converted</label>
      ${ui.confirming && label ? `
        <div class="fb-crm-tracker__confirm">${escapeHtml(sentence)}</div>
        <div class="fb-crm-tracker__row">
          <button type="button" class="fb-crm-tracker__btn fb-crm-tracker__btn--primary" data-tracker-add-confirm="1">Yes, add and log it</button>
          <button type="button" class="fb-crm-funnel__link" data-tracker-add-change="1">Change</button>
        </div>` : `
        <div class="fb-crm-tracker__row">
          <button type="button" class="fb-crm-tracker__btn fb-crm-tracker__btn--primary" data-tracker-add-review="1">Add to flow…</button>
          <button type="button" class="fb-crm-funnel__link" data-tracker-just-log="1" title="Log it on this contact only, without changing the flow">Just log it</button>
        </div>`}
    </div>`;
}

function trackerSentence(tracker: Tracker, node: TrackerNode, ui: TrackerUi): string {
  const draft = { from: node.id, outcome: ui.outcome, label: ui.label.trim(), to: ui.to.startsWith('new:') ? undefined : ui.to || undefined, converts: ui.converts };
  const base = describeNewResponse(tracker, draft);
  if (!ui.to.startsWith('new:')) return base;
  const kind = ui.to.slice(4);
  const title = ui.newTitle.trim() || (kind === 'exit' ? 'Closed' : 'Next message');
  return base.replace(/, with no next step yet\?$/, `, leading to a new ${kind === 'message' ? 'message step' : kind} “${title}”?`);
}

/** Read the "add it to the flow" inputs back into trackerUi before a redraw throws them away. */
function syncTrackerDraft(): void {
  if (!trackerUi || !panelEl) return;
  const label = panelEl.querySelector<HTMLInputElement>('#fb-crm-tracker-label');
  const title = panelEl.querySelector<HTMLInputElement>('#fb-crm-tracker-newtitle');
  const to = panelEl.querySelector<HTMLSelectElement>('#fb-crm-tracker-to');
  if (label) trackerUi.label = label.value;
  if (title) trackerUi.newTitle = title.value;
  if (to) trackerUi.to = to.value;
  const converts = panelEl.querySelector<HTMLInputElement>('#fb-crm-tracker-converts');
  if (converts) trackerUi.converts = converts.checked;
  const active = document.activeElement as HTMLElement | null;
  trackerFocusId = active && (active === label || active === title) ? active.id : null;
}

/** Which of the draft's text boxes had focus before the last redraw, to put it back. */
let trackerFocusId: string | null = null;

function wirePanelTracker(conv: Conversation, store: Store): void {
  if (!panelEl) return;
  const flows = readTrackers(store);
  const flowById = (id: string | undefined) => flows.find((t) => t.id === id);
  const redraw = () => void renderPanel();
  const write = (mutations: Mutation[], notice: string | null = null) => panelAction(async () => {
    trackerNotice = notice;
    await mutate(mutations);
    await renderPanel();
  });

  // The "Converted?" banner (trackerGoalBannerHtml), above everything, and
  // "Mark converted" / "Undo converted" in each flow card's foot.
  const convertIn = (trackerId: string | undefined, notice: string) => {
    const tracker = flowById(trackerId);
    if (tracker) void write([{ op: 'trackerConvert', conversationId: conv.id, trackerId: tracker.id }], notice.replace('{flow}', tracker.name));
  };
  panelEl.querySelectorAll<HTMLElement>('[data-goal-confirm]').forEach((btn) => btn.addEventListener('click', () => convertIn(btn.dataset.goalConfirm, '🏁 Confirmed — converted in “{flow}”.')));
  panelEl.querySelectorAll<HTMLElement>('[data-tracker-convert]').forEach((btn) => btn.addEventListener('click', () => convertIn(btn.dataset.trackerConvert, '🏁 Marked converted in “{flow}”.')));
  panelEl.querySelectorAll<HTMLElement>('[data-tracker-unconvert]').forEach((btn) => btn.addEventListener('click', () => {
    const tracker = flowById(btn.dataset.trackerUnconvert);
    if (tracker) void write([{ op: 'trackerUnconvert', conversationId: conv.id, trackerId: tracker.id }], `No longer counted as converted in “${tracker.name}”.`);
  }));
  panelEl.querySelectorAll<HTMLElement>('[data-goal-notyet]').forEach((btn) => btn.addEventListener('click', () => {
    const tracker = flowById(btn.dataset.goalNotyet);
    if (tracker) void write([{ op: 'trackerNotYet', conversationId: conv.id, trackerId: tracker.id }], `Won’t ask whether they converted in “${tracker.name}” again.`);
  }));

  const root = panelEl.querySelector<HTMLElement>('.fb-crm-tracker');
  if (!root) return;

  root.querySelector<HTMLSelectElement>('#fb-crm-tracker-addflow')?.addEventListener('change', (e) => { trackerAddFlow = (e.target as HTMLSelectElement).value; });
  root.querySelector('#fb-crm-tracker-place')?.addEventListener('click', () => {
    const flow = flowById(trackerAddFlow) || flows.find((t) => !conv.trackers?.[t.id]);
    if (flow) void write([{ op: 'trackerPlace', conversationId: conv.id, trackerId: flow.id }], `Added to “${flow.name}” at “${nodeById(flow, flow.startNodeId)?.title || 'the start'}”.`);
  });

  root.querySelectorAll<HTMLSelectElement>('[data-tracker-step]').forEach((sel) => sel.addEventListener('change', () => {
    trackerPick.set(sel.dataset.trackerStep!, { nodeId: sel.value });
    redraw();
  }));
  const shownPick = (id: string) => ({
    nodeId: root.querySelector<HTMLSelectElement>(`[data-tracker-step="${cssAttrValue(id)}"]`)?.value || '',
    variantId: root.querySelector<HTMLSelectElement>(`[data-tracker-variant="${cssAttrValue(id)}"]`)?.value,
    versionId: root.querySelector<HTMLSelectElement>(`[data-tracker-version="${cssAttrValue(id)}"]`)?.value,
  });
  root.querySelectorAll<HTMLSelectElement>('[data-tracker-variant]').forEach((sel) => sel.addEventListener('change', () => {
    const id = sel.dataset.trackerVariant!;
    trackerPick.set(id, { ...shownPick(id), versionId: undefined });
    redraw();
  }));
  root.querySelectorAll<HTMLSelectElement>('[data-tracker-version]').forEach((sel) => sel.addEventListener('change', () => {
    const id = sel.dataset.trackerVersion!;
    trackerPick.set(id, shownPick(id));
    redraw();
  }));

  /** The step, message and version currently shown as "send next" in a flow's card. */
  const shownSend = (trackerId: string): { tracker: Tracker; nodeId: string; variantId?: string; versionId?: string; body: string } | null => {
    const tracker = flowById(trackerId);
    const track = conv.trackers?.[trackerId];
    if (!tracker || !track) return null;
    const pick = shownPick(trackerId);
    const nodeId = pick.nodeId || track.node;
    const shown = trackerMessage(store, tracker, conv, nodeId, pick);
    return {
      tracker, nodeId, versionId: shown?.versionId, body: shown?.body || '',
      ...(shown && shown.variantId !== FIRST_VARIANT ? { variantId: shown.variantId } : {}),
    };
  };

  root.querySelectorAll<HTMLElement>('[data-tracker-insert]').forEach((btn) => btn.addEventListener('click', () => void panelAction(async () => {
    const send = shownSend(btn.dataset.trackerInsert!);
    if (!send || !send.body) return;
    const composer = findComposer();
    if (!composer) {
      trackerNotice = 'Open the conversation’s message box first, then try again.';
      await renderPanel();
      return;
    }
    if (composerText(composer).trim()) {
      trackerNotice = 'The message box already has text in it — clear it first, then try again.';
      await renderPanel();
      return;
    }
    composer.focus();
    await typeMessage(composer, send.body);
    if (!composerText(composer).trim()) {
      trackerNotice = 'Couldn’t type into the message box — copy the text instead.';
      await renderPanel();
      return;
    }
    pendingTrackerSend = { threadId: threadKeyOf(conv), trackerId: send.tracker.id, nodeId: send.nodeId, variantId: send.variantId, versionId: send.versionId, at: Date.now() };
    trackerNotice = null;
    await renderPanel();
  })));

  root.querySelectorAll<HTMLElement>('[data-tracker-mark]').forEach((btn) => btn.addEventListener('click', () => {
    const send = shownSend(btn.dataset.trackerMark!);
    if (!send) return;
    if (pendingTrackerSend?.trackerId === send.tracker.id) pendingTrackerSend = null;
    trackerPick.delete(send.tracker.id);
    void write([{ op: 'trackerSent', conversationId: conv.id, trackerId: send.tracker.id, nodeId: send.nodeId, ...(send.versionId ? { versionId: send.versionId } : {}), ...(send.variantId ? { variantId: send.variantId } : {}) }],
      `Recorded “${nodeById(send.tracker, send.nodeId)?.title}” as sent.`);
  }));

  root.querySelectorAll<HTMLElement>('[data-tracker-outcome]').forEach((btn) => btn.addEventListener('click', () => {
    const trackerId = btn.dataset.trackerId!;
    const outcome = btn.dataset.trackerOutcome as Outcome;
    trackerNotice = null;
    trackerUi = trackerUi && trackerUi.trackerId === trackerId && trackerUi.outcome === outcome
      ? null
      : { trackerId, outcome, adding: false, confirming: false, label: '', to: '', newTitle: '', converts: false };
    redraw();
  }));

  const respondWith = (tracker: Tracker, r: TrackerResponse, extra: Mutation[] = []) => {
    const track = conv.trackers?.[tracker.id];
    if (!track) return;
    trackerUi = null;
    trackerPick.delete(tracker.id);
    const to = nodeById(tracker, r.to);
    void write([
      ...extra,
      { op: 'trackerRespond', conversationId: conv.id, trackerId: tracker.id, nodeId: track.node, responseId: r.id, outcome: r.outcome },
    ], `Logged ${OUTCOME_SYMBOL[r.outcome]} “${r.label}”${r.converts ? ' — 🏁 converted' : ''}${to ? ` — now at “${to.title}”` : ''}.`);
  };

  root.querySelectorAll<HTMLElement>('[data-tracker-respond]').forEach((btn) => btn.addEventListener('click', () => {
    const tracker = flowById(trackerUi?.trackerId);
    const r = tracker?.responses.find((x) => x.id === btn.dataset.trackerRespond);
    if (tracker && r) respondWith(tracker, r);
  }));
  root.querySelector('[data-tracker-other]')?.addEventListener('click', () => { if (trackerUi) { trackerUi.adding = true; redraw(); } });

  const review = () => { syncTrackerDraft(); if (trackerUi?.label.trim()) { trackerUi.confirming = true; redraw(); } };
  const labelInput = root.querySelector<HTMLInputElement>('#fb-crm-tracker-label');
  labelInput?.addEventListener('input', () => { if (trackerUi) { trackerUi.label = labelInput.value; trackerUi.confirming = false; } });
  labelInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); review(); } });
  // Back into the box being typed in (the panel redraws on its own schedule),
  // or into "what they said" when the form has just opened.
  const refocus = (trackerFocusId && root.querySelector<HTMLInputElement>(`#${trackerFocusId}`))
    || (labelInput && trackerUi && !trackerUi.label && !trackerUi.confirming ? labelInput : null);
  if (refocus && document.activeElement !== refocus) {
    refocus.focus();
    refocus.setSelectionRange(refocus.value.length, refocus.value.length);
  }
  trackerFocusId = null;
  root.querySelector<HTMLSelectElement>('#fb-crm-tracker-to')?.addEventListener('change', () => { syncTrackerDraft(); if (trackerUi) trackerUi.confirming = false; redraw(); });
  root.querySelector<HTMLInputElement>('#fb-crm-tracker-converts')?.addEventListener('change', () => { syncTrackerDraft(); if (trackerUi) trackerUi.confirming = false; redraw(); });
  root.querySelector<HTMLInputElement>('#fb-crm-tracker-newtitle')?.addEventListener('input', (e) => { if (trackerUi) { trackerUi.newTitle = (e.target as HTMLInputElement).value; trackerUi.confirming = false; } });
  root.querySelector('[data-tracker-add-review]')?.addEventListener('click', review);
  root.querySelector('[data-tracker-add-change]')?.addEventListener('click', () => { if (trackerUi) { trackerUi.confirming = false; redraw(); } });

  root.querySelector('[data-tracker-just-log]')?.addEventListener('click', () => {
    syncTrackerDraft();
    const ui = trackerUi;
    const track = ui ? conv.trackers?.[ui.trackerId] : undefined;
    if (!ui || !track || !ui.label.trim()) return;
    trackerUi = null;
    void write([
      { op: 'trackerRespond', conversationId: conv.id, trackerId: ui.trackerId, nodeId: track.node, outcome: ui.outcome, label: ui.label.trim() },
      ...(ui.converts ? [{ op: 'trackerConvert' as const, conversationId: conv.id, trackerId: ui.trackerId }] : []),
    ], `Logged ${OUTCOME_SYMBOL[ui.outcome]} “${ui.label.trim()}”${ui.converts ? ' — 🏁 converted' : ''} (not added to the flow).`);
  });

  root.querySelector('[data-tracker-add-confirm]')?.addEventListener('click', () => {
    const ui = trackerUi;
    const tracker = flowById(ui?.trackerId);
    const track = tracker ? conv.trackers?.[tracker.id] : undefined;
    if (!ui || !tracker || !track || !ui.label.trim()) return;
    const now = Date.now();
    let node: TrackerNode | undefined;
    if (ui.to.startsWith('new:')) {
      // A new message step has no template until its text is written on the
      // dashboard — an empty one made here was usually never used.
      const kind = ui.to.slice(4) as TrackerNode['kind'];
      node = { id: newNodeId(now), kind, title: ui.newTitle.trim() || (kind === 'exit' ? 'Closed' : 'Next message') };
    }
    const response: TrackerResponse = {
      id: newResponseId(now), from: track.node, outcome: ui.outcome, label: ui.label.trim(),
      ...(node ? { to: node.id } : ui.to && nodeById(tracker, ui.to) ? { to: ui.to } : {}),
      ...(ui.converts ? { converts: true } : {}),
    };
    respondWith({ ...tracker, nodes: node ? [...tracker.nodes, node] : tracker.nodes }, response, [
      { op: 'trackerAddResponse', trackerId: tracker.id, response, ...(node ? { node } : {}) },
    ]);
  });

  root.querySelectorAll<HTMLSelectElement>('[data-tracker-move]').forEach((sel) => sel.addEventListener('change', () => {
    const tracker = flowById(sel.dataset.trackerMove);
    if (!tracker || !sel.value) return;
    trackerPick.delete(tracker.id);
    void write([{ op: 'trackerMove', conversationId: conv.id, trackerId: tracker.id, nodeId: sel.value }], `Moved to “${nodeById(tracker, sel.value)?.title}”.`);
  }));
  root.querySelectorAll<HTMLElement>('[data-tracker-remove]').forEach((btn) => btn.addEventListener('click', () => { trackerRemoveArmed = btn.dataset.trackerRemove!; redraw(); }));
  root.querySelector('[data-tracker-remove-cancel]')?.addEventListener('click', () => { trackerRemoveArmed = null; redraw(); });
  root.querySelector<HTMLElement>('[data-tracker-remove-confirm]')?.addEventListener('click', (e) => {
    const id = (e.currentTarget as HTMLElement).dataset.trackerRemoveConfirm!;
    trackerRemoveArmed = null;
    void write([{ op: 'trackerRemove', conversationId: conv.id, trackerId: id }], 'Removed from the flow.');
  });
}

/**
 * A real send from a thread that has a flow message waiting in its box: record
 * that step (and version) as sent. Called from handleSendFrom.
 */
function notePendingTrackerSend(threadId: string): void {
  const p = pendingTrackerSend;
  if (!p) return;
  if (Date.now() - p.at > PENDING_TRACKER_SEND_MS) { pendingTrackerSend = null; return; }
  if (p.threadId !== threadId.toLowerCase()) return;
  pendingTrackerSend = null;
  void (async () => {
    const store = await getStore();
    const id = Object.values(store.conversations).find((c) => threadKeyOf(c) === p.threadId || c.id.toLowerCase() === p.threadId)?.id;
    if (!id) return;
    await mutate([{ op: 'trackerSent', conversationId: id, trackerId: p.trackerId, nodeId: p.nodeId, ...(p.versionId ? { versionId: p.versionId } : {}), ...(p.variantId ? { variantId: p.variantId } : {}) }]);
    trackerPick.delete(p.trackerId);
    trackerNotice = 'Sent — recorded in the flow.';
    await renderPanel();
  })().catch(() => { /* storage hiccup — the send itself is unaffected */ });
}

/** The funnel a pick landed in, to scroll to and flash once the panel is redrawn. */
let quickTagReveal: { groupId: string; until: number; scrolled: boolean } | null = null;
const QUICK_TAG_NOTICE_MS = 3_000;
const QUICK_TAG_FLASH_MS = 1_600;

// In-progress custom-field edits, keyed by field id, for the same reason as
// the old create-tag draft: any storage change rebuilds the panel, and without this a
// half-typed value would be replaced by the stored one mid-keystroke. An entry
// is dropped once its value is committed, and the whole map is cleared when the
// panel moves to another contact — a draft must never leak onto someone else.
const fieldDrafts = new Map<string, string>();
let focusedFieldId: string | null = null;
/** Caret of the focused field at the moment a re-render removed it. */
let fieldCaret: [number, number] | null = null;

// Threads the user has explicitly removed from the CRM on this page. Without
// it, auto-capture would re-create the contact on the very next panel render —
// you'd delete someone and watch them walk straight back in. Cleared whenever
// the user deliberately re-adds them (the "Add back" button, the sidebar "+"
// button, or pick mode).
const removedThreads = new Set<string>();

// Two-step delete: the quiet footer link only *arms* the confirmation, and the
// destructive click is a separate one. Module-scoped so a storage-driven
// re-render can't disarm it (or leave it armed) mid-decision.
let deleteArmed = false;

// Same two-step shape for a preset action that deletes the contact or messages
// them (see presets.ts needsConfirm). Holds the id of the preset awaiting
// confirmation, or null.
let presetArmed: string | null = null;

// One line under the quick actions saying what an "Add to campaign" press did —
// queued, already waiting, or why not. Cleared with presetArmed.
let presetNotice: { text: string; error: boolean } | null = null;

// Completed funnels (contact at the last stage) collapse to a one-line
// "Completed" row; these are the group ids opened back up to show the bar.
// View state only, so it lives here and resets with the conversation.
const expandedFunnels = new Set<string>();
// Removing a contact from a funnel clears that funnel's tags, so it is two
// clicks like delete: the ✕ arms it (holds the group id) and the confirm row
// under the title does it. Reset with the conversation and on panel close.
let funnelRemoveArmed: string | null = null;
// A one-tag funnel's card (funnelCard.ts): the group whose "All stages" list is
// open, the group whose ⋯ menu is open, whether the hidden funnels are listed,
// and the last move offered back as Undo until `until`. View state only, reset
// with the conversation.
let funnelStagesOpen: string | null = null;
let funnelMenuOpen: string | null = null;
let hiddenFunnelsShown = false;
let funnelUndo: (FunnelUndo & { until: number }) | null = null;
/** How long a funnel move stays undoable from the card. */
const FUNNEL_UNDO_MS = 10_000;

// In-progress "add follow-up" row, module-scoped for the same reason as
// the field drafts above. `due` is a day offset as a string ('' = no due date, 'custom' =
// use `date`), and `date` is the YYYY-MM-DD a custom pick left behind.
//
// Three days is the default because "follow up" almost never means "later
// today". Tomorrow is offered as a choice but isn't the default.
const taskDraft: { title: string; due: string; date: string } = { title: '', due: '3', date: '' };
/** The open task whose "Date…" chip was pressed: its date field shows under the chips. */
let reschedPickId: string | null = null;
let taskTitleFocused = false;

/** How many open follow-ups the panel lists before pointing at the dashboard. */
const PANEL_TASKS_VISIBLE = 5;

// ---- Panel preferences ---------------------------------------------------
//
// Whether each of the panel's two tag sections is split by tag group. Two
// independent preferences, not one: "Tags on this conversation" is usually
// short (a handful of tags on one person) where grouping mostly adds heading
// noise, while "Add existing tag" is the whole tag library and grouping is
// how you find one you half-remember. A user who wants one grouped and the
// other flat shouldn't have to choose.
//
// Saved with the user's other UI preferences (uiPrefs.ts), so the panel looks
// the same on every computer and on both sites it runs on.
const PANEL_PREF_NAMES = ['tagsGrouped', 'addTagGrouped'];
/** Where this computer kept them before they synced. */
const OLD_PANEL_PREF_PREFIX = 'fb_crm_panel_';

// Collapsed panel sections, account-wide (panelSections.ts). Read from the
// store at the top of each contact render; the section helpers below look here.
let collapsedSections = new Set<PanelSection>();
// Toggles clicked but not yet seen in the store. The panel redraws at once
// from these and the save runs in the background; a click used to wait for the
// save (a Drive round trip) behind the busy overlay. Dropped once the store
// agrees.
const sectionToggles = new Map<PanelSection, boolean>();

function applySectionToggles(fromStore: Set<PanelSection>): Set<PanelSection> {
  const out = new Set(fromStore);
  for (const [section, collapsed] of sectionToggles) {
    if (fromStore.has(section) === collapsed) { sectionToggles.delete(section); continue; }
    if (collapsed) out.add(section); else out.delete(section);
  }
  return out;
}

/**
 * A section's title row with a ▾/▸ toggle that collapses it for every contact.
 * `extra` is whatever else the row carries (a Group toggle, a count).
 */
function sectionTitleRow(section: PanelSection, title: string, extra = '', keepExtraWhenCollapsed = false): string {
  const collapsed = collapsedSections.has(section);
  return `
    <div class="fb-crm-section-title-row">
      <button class="fb-crm-section-toggle" data-section-toggle="${section}" aria-expanded="${!collapsed}"
        title="${collapsed ? 'Show' : 'Hide'} this section for every contact">
        <span class="fb-crm-section-caret" aria-hidden="true">${collapsed ? '▸' : '▾'}</span>
        <span class="fb-crm-section-title">${title}</span>
      </button>
      ${collapsed && !keepExtraWhenCollapsed ? '' : extra}
    </div>`;
}

const panelPrefs = createPrefStore({
  legacy: {
    read: (settings, at) => new Promise((resolve) => {
      try {
        chrome.storage.local.get(PANEL_PREF_NAMES.map((n) => OLD_PANEL_PREF_PREFIX + n), (res) => {
          if (chrome.runtime.lastError) { resolve([]); return; }
          resolve(PANEL_PREF_NAMES.flatMap((n): UiMutation[] => {
            const value = res?.[OLD_PANEL_PREF_PREFIX + n];
            const name = `panel.${n}`;
            return typeof value === 'boolean' && !readUiPref(settings, name) ? [{ op: 'setUiPref', name, value, at }] : [];
          }));
        });
      } catch {
        resolve([]); // storage unavailable — nothing to hand over
      }
    }),
  },
});

async function readPanelPref(key: string, fallback: boolean): Promise<boolean> {
  await panelPrefs.ready();
  const v = panelPrefs.current(`panel.${key}`);
  return typeof v === 'boolean' ? v : fallback;
}

function writePanelPref(key: string, value: boolean): void {
  panelPrefs.set(`panel.${key}`, value);
}

/**
 * Render one of the panel's tag sections: a title with an optional
 * Group/Ungroup toggle, then the tags themselves — bucketed by tag group when
 * `grouped` is on, one flat wrap when it's off. `chip` renders a single tag;
 * `emptyHtml` covers the section having nothing to show.
 *
 * The toggle only appears once there's more than one group in play, matching
 * the dashboard's tag filter — with a single group, "Group" and "Ungroup"
 * would look identical and the button would just be noise.
 */
function tagSectionHtml(opts: {
  title: string;
  tags: Tag[];
  groups: Record<string, TagGroup>;
  grouped: boolean;
  toggleKey: string;
  chip: (t: Tag) => string;
  emptyHtml?: string;
  /** Collapsible (account-wide) under this id. */
  section?: PanelSection;
}): string {
  const { title, tags, groups, grouped, toggleKey, chip, emptyHtml, section } = opts;
  if (section && collapsedSections.has(section)) return sectionTitleRow(section, title);
  // The toggle is only worth showing when it would actually change anything.
  // That's true the moment ANY tag here belongs to a real group — even just
  // one tag in one group gets a heading when grouped and none when flat, so
  // this isn't "more than one group", it's "at least one". A threshold of
  // "more than one" hid the button for exactly the case someone would reach
  // for it: a single tag sitting under a group heading they'd rather not see.
  const anyRealGroup = tags.some((t) => t.groupId && groups[t.groupId]);
  const toggle = anyRealGroup
    ? `<button class="fb-crm-group-toggle" data-group-toggle="${toggleKey}" title="${grouped ? 'Show every tag in one list' : 'Split tags by tag group'}">${grouped ? 'Ungroup' : 'Group'}</button>`
    : '';

  let body: string;
  if (tags.length === 0) {
    body = emptyHtml || '';
  } else {
    const buckets = bucketTags(tags, groups, grouped);
    const withLabels = showsGroupLabels(buckets);
    body = buckets.map((b: TagBucket) => `
      ${withLabels ? `
        <div class="fb-crm-tag-group-label">
          ${b.color ? `<span class="fb-crm-tag-group-dot" style="background:${safeColor(b.color)}"></span>` : ''}${escapeHtml(b.label)}
        </div>` : ''}
      <div class="fb-crm-chips">${b.tags.map(chip).join('')}</div>
    `).join('');
  }

  const head = section
    ? sectionTitleRow(section, title, toggle)
    : `
    <div class="fb-crm-section-title-row">
      <div class="fb-crm-section-title">${title}</div>
      ${toggle}
    </div>`;
  return `${head}
    ${body}`;
}

/**
 * The funnel bars: one per tag group in funnel mode, each a horizontal row of
 * ordered stages filled up to where this contact has reached.
 *
 * Sits above the tag sections because "where is this person" is the question
 * the panel is opened to answer, and the chips below are the detail behind it.
 * The group's tags still appear as ordinary chips down there — the bar is a
 * second, faster route to the same tags, not a replacement, so removing a
 * stage by hand keeps working the way it always did.
 *
 * A funnel that allows several tags is a row of buttons, one per tag. A one-tag
 * funnel is a position to move, so it is a card (funnelCard.ts): where they
 * are as a sentence, a thin progress track, one "Done — next" button, and
 * quiet Back / All stages links.
 *
 * Every stage of a several-tag funnel is labelled. This panel is narrow, so a
 * long funnel WRAPS onto a second row rather than shrinking each stage to a
 * nameless sliver.
 *
 * Two things keep this from eating the panel. A funnel the contact has
 * COMPLETED (at its last stage) collapses to its title and a "✓ Completed"
 * toggle — the bar has nothing left to say and the tags are still in the chips
 * below. And a funnel that doesn't apply to this contact can be hidden for
 * them (Conversation.hiddenFunnels, from the ⋯ menu). Hidden ones fold into a
 * single "N hidden funnels · Show" line; Show lists each with an Unhide link.
 * One row per hidden funnel was a full section heading each for something the
 * user had said they didn't want to see.
 */
function funnelBarsHtml(allViews: FunnelView[], hiddenIds: string[], now: number): string {
  if (!allViews.length) return '';
  const hidden = new Set(hiddenIds);
  const visible = allViews.filter((v) => !hidden.has(v.group.id));
  const hiddenViews = allViews.filter((v) => hidden.has(v.group.id));
  const undo = funnelUndo && funnelUndo.until > now ? funnelUndo : null;

  const titleHtml = (view: FunnelView, accent: string) => `
        <div class="fb-crm-section-title">
          <span class="fb-crm-tag-group-dot" style="background:${accent}"></span>${escapeHtml(view.group.name)}
        </div>`;

  const bars = visible.map((view) => {
    const accent = safeColor(view.group.color, '#065fd4');
    const groupId = escapeHtml(view.group.id);
    const groupName = escapeHtml(view.group.name);

    // One ⋯ menu instead of two unlabeled icons (eye-off and ✕) that looked
    // alike. Remove is only offered when there's a stage to clear.
    const heldNames = view.stages.filter((_, i) => view.held?.[i] ?? i === view.currentIndex).map((s) => s.name);
    const menuOpen = funnelMenuOpen === view.group.id;
    const armed = funnelRemoveArmed === view.group.id && heldNames.length > 0;
    const completed = view.currentIndex === view.stages.length - 1;
    const expanded = expandedFunnels.has(view.group.id);

    const status = completed
      ? `<button class="fb-crm-funnel__done" data-funnel-expand="${groupId}" aria-expanded="${expanded}"
           title="${escapeHtml(describeStage(view))} — ${expanded ? 'hide' : 'show'} the pipeline">✓ Completed ${expanded ? '▴' : '▾'}</button>`
      : '';

    const header = `
      <div class="fb-crm-section-title-row" data-funnel-row="${groupId}">
        ${titleHtml(view, accent)}
        <span class="fb-crm-funnel__meta">${status}${funnelMenuButtonHtml(view.group.id, view.group.name, menuOpen)}</span>
      </div>${menuOpen ? funnelMenuHtml(view.group.id, view.group.name, heldNames.length > 0) : ''}`;
    if (armed) {
      const count = heldNames.length;
      return `${header}
      <div class="fb-crm-funnel__confirm" role="alertdialog" aria-label="Remove from ${groupName}?">
        <div class="fb-crm-funnel__confirm-text">Remove from ${groupName}? This clears ${count === 1 ? 'the tag' : `${count} tags`}: <strong>${heldNames.map(escapeHtml).join(', ')}</strong>.</div>
        <div class="fb-crm-funnel__confirm-actions">
          <button class="fb-crm-funnel__confirm-btn" data-funnel-remove-confirm="${groupId}">Remove</button>
          <button class="fb-crm-funnel__link" data-funnel-remove-cancel="1">Cancel</button>
        </div>
      </div>`;
    }
    // A move that just landed on the last stage keeps its card (and its Undo) open.
    const justMoved = undo?.groupId === view.group.id;
    if (completed && !expanded && !justMoved) return header;

    if (isExclusiveFunnel(view.group)) {
      return header + stepperCardHtml(view, accent, { stagesOpen: funnelStagesOpen === view.group.id, undo, now });
    }

    const steps = view.stages.map((stage, i) => {
      const reached = i <= view.currentIndex;
      const current = i === view.currentIndex;
      const cls = ['fb-crm-funnel__step'];
      if (reached) cls.push('fb-crm-funnel__step--reached');
      if (current) cls.push('fb-crm-funnel__step--current');
      const title = stageTitle(view, i);
      return `<button
        class="${cls.join(' ')}"
        style="--fb-crm-funnel-accent:${accent}"
        data-stage-group="${escapeHtml(view.group.id)}"
        data-stage-index="${i}"
        aria-pressed="${current}"
        title="${escapeHtml(title)}"
      >${escapeHtml(stage.name)}</button>`;
    }).join('');

    return `${header}
      <div class="fb-crm-funnel" data-funnel-bar="${groupId}" role="group" aria-label="${escapeHtml(describeStage(view))}">${steps}</div>`;
  }).join('');

  const hiddenRows = hiddenFunnelsShown
    ? hiddenViews.map((view) => {
        const accent = safeColor(view.group.color, '#065fd4');
        const groupName = escapeHtml(view.group.name);
        return `
      <div class="fb-crm-section-title-row fb-crm-funnel__row--hidden">
        ${titleHtml(view, accent)}
        <span class="fb-crm-funnel__meta">
          ${view.currentIndex >= 0 ? `<span class="fb-crm-funnel__pos" title="${escapeHtml(describeStage(view))}">${escapeHtml(stagePosition(view))}</span>` : ''}
          <button class="fb-crm-funnel__link" data-funnel-unhide="${escapeHtml(view.group.id)}" title="Show ${groupName} for this contact again">Unhide</button>
        </span>
      </div>`;
      }).join('')
    : '';

  return bars + hiddenFunnelsToggleHtml(hiddenViews.length, hiddenFunnelsShown) + hiddenRows;
}

/**
 * Single-choice groups (TagGroup.singleChoice) as one labelled dropdown each:
 * the group name, then a select of its tags plus a blank "—" to clear it.
 *
 * A contact tagged before the group was switched to single choice can still
 * hold several of its tags; the dropdown shows the most recently added one, and
 * the next pick clears the rest (the mutation layer does that).
 */
function choiceGroupsHtml(conv: Conversation, store: Store): string {
  const groups = Object.values(store.tagGroups)
    .filter((g) => tagGroupMode(g) === 'single')
    .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
  const rows = groups.map((g) => {
    const options = Object.values(store.tags).filter((t) => t.groupId === g.id).sort(tagDisplayOrder);
    if (!options.length) return '';
    const held = options.filter((t) => conv.tags.includes(t.id));
    const current = held.sort((a, b) => (conv.tagAddedAt?.[b.id] ?? 0) - (conv.tagAddedAt?.[a.id] ?? 0))[0];
    const accent = safeColor(g.color, '#065fd4');
    return `
      <label class="fb-crm-choice">
        <span class="fb-crm-choice__label"><span class="fb-crm-tag-group-dot" style="background:${accent}"></span>${escapeHtml(g.name)}</span>
        <select class="fb-crm-choice__select" data-choice-group="${escapeHtml(g.id)}" aria-label="${escapeHtml(g.name)}">
          <option value="">—</option>
          ${options.map((t) => `<option value="${escapeHtml(t.id)}"${t.id === current?.id ? ' selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}
        </select>
      </label>`;
  }).join('');
  return rows ? `<div class="fb-crm-choices">${rows}</div>` : '';
}

/**
 * The preset-action buttons: one small button per preset, applying the whole
 * bundle of edits in one press (see presets.ts).
 *
 * Rendered high in the panel, above the tag sections, because that is the
 * ordering of the work — the presets are the reason most people open this at
 * all, and the tag chips below are the manual fallback for whatever the preset
 * didn't cover.
 *
 * A preset that deletes gets an armed confirmation, the same two-control shape
 * as the footer's Remove: the first press only arms it. So does one that
 * messages the contact (Add to campaign), since a sent message can't be undone
 * either. Nothing else does, because everything else a preset can do is
 * reversible from this same panel.
 */
function presetActionsHtml(presets: PresetAction[], store: Store, armedId: string | null): string {
  if (presets.length === 0) return '';

  const buttons = presets.map((p) => {
    const armed = armedId === p.id;
    const destructive = isDestructive(p);
    const title = escapeHtml(p.description || describePreset(p, store));
    // Still pressable, so the press can say why: a tooltip alone is easy to miss.
    if (p.blocked) {
      return `<button class="fb-crm-preset-btn fb-crm-preset-blocked" data-preset="${escapeAttr(p.id)}" aria-disabled="true" title="${escapeHtml(p.blocked)}">⚠ ${escapeHtml(p.label)}</button>`;
    }
    if (armed) {
      return `<button class="fb-crm-preset-btn fb-crm-preset-armed" data-preset-confirm="${escapeAttr(p.id)}" title="${title}">Apply “${escapeHtml(p.label)}”?</button>
        <button class="fb-crm-preset-btn" data-preset-cancel="1" title="Cancel">✕</button>`;
    }
    const style = p.color ? ` style="${chipFillStyle(p.color)}"` : '';
    return `<button class="fb-crm-preset-btn${destructive ? ' fb-crm-preset-danger' : ''}" data-preset="${escapeAttr(p.id)}"${style} title="${title}">${escapeHtml(p.label)}</button>`;
  }).join('');

  if (collapsedSections.has('quickActions')) return sectionTitleRow('quickActions', 'Actions');
  return `
    ${sectionTitleRow('quickActions', 'Actions')}
    <div class="fb-crm-presets">${buttons}</div>
    ${presetNotice ? `<div class="fb-crm-preset-notice${presetNotice.error ? ' fb-crm-preset-notice--error' : ''}" role="status">${escapeHtml(presetNotice.text)}</div>` : ''}`;
}

/**
 * Queue one "Add to campaign" step from a panel press. Pressed here it is one
 * contact, so a one-recipient campaign; the background drops them if they're
 * already waiting for this same message (a double press).
 */
async function queuePresetCampaign(send: PresetCampaignSend, label: string): Promise<{ text: string; error: boolean }> {
  if (!send.recipients.length) return { text: 'Not messaged: no chat link saved for this contact yet.', error: true };
  const res = await sendBg<{ success: boolean; error?: string }>({
    type: 'START_CAMPAIGN',
    payload: {
      ...(storeCache?.workspace ? { workspace: storeCache.workspace } : {}),
      template: send.template,
      recipients: send.recipients,
      ...(storeCache ? {
        source: actionSource(label, {
          title: 'Pressed in the Messenger panel',
          criteria: [`Contact: ${send.recipients[0].participantName || 'Unknown'}`],
        }, send, storeCache),
      } : {}),
      skipIfUnread: send.skipIfUnread,
      dryRun: send.dryRun,
      sendAs: send.sendAs,
      sendAsPageId: send.sendAsPageId,
      skipAlreadyQueued: true,
    },
  });
  if (res?.success) {
    console.info(`[CRM] Queued preset campaign for ${send.recipients[0].threadId}${send.dryRun ? ' (dry run)' : ''}`);
    return { text: `Added to a campaign${send.dryRun ? ' (dry run)' : ''} — it will send with your usual pacing.`, error: false };
  }
  return { text: `Not messaged: ${res?.error || WORKER_NOT_LOADED}`, error: true };
}

/**
 * POST this contact for a "Send to webhook" step. The background delivers,
 * logs the outcome in the contact's history, and never throws; this only
 * turns its answer into the panel's one-line notice.
 */
async function sendPanelWebhook(send: PresetWebhookSend, presetLabel: string): Promise<{ text: string; error: boolean }> {
  const res = await sendBg<{ success: boolean; sent: number; failed: number; error?: string }>({
    type: 'SEND_PRESET_WEBHOOK',
    payload: { url: send.url, presetLabel, conversationIds: send.conversationIds, batch: !!send.batch },
  }, 30_000);
  if (!res) return { text: 'Webhook: no answer yet — the result will show in this contact’s history.', error: true };
  if (res.failed) return { text: `Webhook failed${res.error ? ` (${res.error})` : ''} — logged in this contact’s history.`, error: true };
  return { text: 'Sent to webhook.', error: false };
}

/**
 * Follow-ups for this contact: open tasks with a tick box, and a one-line
 * "add" row. Deliberately the quick version — title and a due-date shortcut.
 * Notes, times, priority and editing live in the dashboard; the panel is where
 * you are mid-conversation and just need to not forget.
 *
 * The title input's value is set on the live element by wirePanelTasks, not
 * baked in here — see fieldRowHtml for why.
 */
function tasksSectionHtml(conv: Conversation): string {
  const now = Date.now();
  const open = sortTasks(openTasksOf(conv));
  const shown = open.slice(0, PANEL_TASKS_VISIBLE);
  const overdue = open.filter((t) => isOverdue(t, now)).length;

  const rows = shown.map((t) => {
    const late = isOverdue(t, now);
    const pri = priorityOf(t);
    return `
      <div class="fb-crm-task${late ? ' fb-crm-task--overdue' : ''}">
        <input type="checkbox" class="fb-crm-task-check" data-task-done="${escapeAttr(t.id)}" aria-label="Mark done: ${escapeAttr(t.title)}" />
        <div class="fb-crm-task-body">
          <div class="fb-crm-task-title">${pri === 'high' ? '<span class="fb-crm-task-pri">!</span>' : ''}${escapeHtml(t.title)}</div>
          <div class="fb-crm-task-due">${escapeHtml(formatDue(t, now))}</div>
          <div class="fb-crm-task-resched" role="group" aria-label="Reschedule">${RESCHEDULE_DAYS
            .map((n) => `<button type="button" data-task-resched="${escapeAttr(t.id)}" data-days="${n}" title="${n === 1 ? 'Due tomorrow' : `Due ${n} days from today`}">+${n}d</button>`)
            .join('')}<button type="button" data-task-resched-pick="${escapeAttr(t.id)}" aria-expanded="${reschedPickId === t.id}"
              title="Pick the day it's due">Date…</button></div>
          ${reschedPickId === t.id ? `<input type="date" class="fb-crm-task-resched-date" data-task-resched-date="${escapeAttr(t.id)}"
            aria-label="New due date: ${escapeAttr(t.title)}" min="${dateInputValue(now)}" max="${dateInputValue(now + 5 * 366 * 86_400_000)}"
            value="${escapeAttr(t.dueAt !== undefined && t.dueAt >= now ? dueToInputs(t).date : '')}" />` : ''}
        </div>
      </div>`;
  }).join('');

  const more = open.length > shown.length
    ? `<div class="fb-crm-muted fb-crm-task-more">+${open.length - shown.length} more in the dashboard</div>`
    : '';

  const dueOptions = PANEL_DUE_CHOICES
    .map((c) => `<option value="${c.value}"${c.value === taskDraft.due ? ' selected' : ''}>${c.label}</option>`)
    .join('');

  // The date field shows only while "Pick a date…" is chosen. It sits on its
  // own line: the add row is already three controls wide in a 320px panel.
  // Always rendered (hidden otherwise) so choosing it in the select only
  // toggles visibility: redrawing the panel to add it replaced the element
  // under the open calendar, which left the calendar frozen.
  const datePicker = `<input type="date" id="fb-crm-task-date" class="fb-crm-task-date" aria-label="Due date"
         min="${dateInputValue(Date.now())}" max="${dateInputValue(Date.now() + 5 * 366 * 86_400_000)}" value="${escapeAttr(taskDraft.date)}"${taskDraft.due === PANEL_DUE_CUSTOM ? '' : ' style="display:none"'} />`;

  const count = open.length ? `<span class="fb-crm-task-count${overdue ? ' fb-crm-task-count--overdue' : ''}">${open.length} open${overdue ? ` · ${overdue} overdue` : ''}</span>` : '';
  if (collapsedSections.has('followUps')) {
    // Still says how many are open (and overdue) while collapsed.
    return sectionTitleRow('followUps', 'Follow-ups', count, true);
  }
  return `
    ${sectionTitleRow('followUps', 'Follow-ups', count)}
    ${rows ? `<div class="fb-crm-tasks">${rows}</div>${more}` : ''}
    <div class="fb-crm-task-new">
      <input type="text" id="fb-crm-task-title" maxlength="${TASK_TITLE_MAX}" placeholder="Add a follow-up…" aria-label="New follow-up" />
      <select id="fb-crm-task-due" aria-label="Due">${dueOptions}</select>
      <button id="fb-crm-task-add">Add</button>
    </div>
    ${datePicker}`;
}

/** Same as escapeHtml, which now escapes quotes too. Kept so call sites read as attribute-safe. */
const escapeAttr = escapeHtml;

/** A timestamp as the YYYY-MM-DD a date input wants, in local time. */
function dateInputValue(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Day offsets, plus the two that aren't offsets: no date at all, and a date the
// user picks. The offsets are the common runs; the picker is what stops the
// list having to grow a month, a quarter and a year option for the follow-up
// that genuinely is that far out.
const PANEL_DUE_CUSTOM = 'custom';

const PANEL_DUE_CHOICES: { value: string; label: string }[] = [
  { value: '0', label: 'Today' },
  { value: '1', label: 'Tomorrow' },
  { value: '3', label: '3 days' },
  { value: '7', label: '1 week' },
  { value: '14', label: '2 weeks' },
  { value: '30', label: '1 month' },
  { value: PANEL_DUE_CUSTOM, label: 'Pick a date…' },
  { value: '', label: 'No date' },
];

/** A preset button's own colour, using the same readable-fill rules as tag chips. */
function chipFillStyle(hex: string): string {
  const { fill, fg } = readableFill(hex);
  return `background:${fill};color:${fg};border-color:${chipOutline(hex)}`;
}

function buildLauncher() {
  const existing = document.getElementById('fb-crm-launcher');
  if (existing) {
    console.log('[CRM] buildLauncher: launcher already exists, skipping');
    return;
  }

  console.log('[CRM] buildLauncher: creating launcher button...');
  try {
    const btn = document.createElement('button');
    btn.id = 'fb-crm-launcher';
    btn.innerHTML = '<span class="fb-crm-launcher-label">🏷️ CRM</span><span class="fb-crm-launcher-signals" aria-live="polite"></span>';
    btn.title = PRODUCT_NAME;
    btn.addEventListener('click', togglePanel);
    launcherSignalsHtml = '';

    console.log('[CRM] Appending button to document.body (body exists?', !!document.body, ')');
    document.body.appendChild(btn);

    const verifyBtn = document.getElementById('fb-crm-launcher');
    console.log('[CRM] Button created and appended, verification:', !!verifyBtn);
    if (!verifyBtn) {
      console.error('[CRM] Button exists in memory but not in DOM!');
    }

    const panel = document.createElement('div');
    panel.id = 'fb-crm-panel';
    panel.style.display = 'none';
    console.log('[CRM] Appending panel to document.body');
    document.body.appendChild(panel);

    const verifyPanel = document.getElementById('fb-crm-panel');
    console.log('[CRM] Panel created and appended, verification:', !!verifyPanel);

    panelEl = panel;
    console.log('[CRM] buildLauncher complete, panelEl set');
    void refreshLauncherSignals();
  } catch (e) {
    console.error('[CRM] buildLauncher error:', e);
  }
}

// ---- What the button says about the open conversation ----
//
// The panel is usually closed, so the button carries what must not be missed
// while typing — overdue / pending to-dos and the like (launcherSignals.ts).
// Each signal is switched on or off in Settings → Behavior, synced per person.
// Recomputed on navigation, on store changes, after a panel render and on the
// 2s safety tick (which is also what turns a to-do overdue on time). Writes the
// DOM only when the result changed.

let launcherSignalsHtml = '';
let launcherRefreshing = false;
/** A refresh asked for while one was running: run again once it ends (it may have read the old page). */
let launcherRefreshAgain = false;
let launcherPrefsWatched = false;

async function refreshLauncherSignals(): Promise<void> {
  const btn = document.getElementById('fb-crm-launcher');
  if (!btn) return;
  if (launcherRefreshing) { launcherRefreshAgain = true; return; }
  launcherRefreshing = true;
  try {
    if (!launcherPrefsWatched) {
      launcherPrefsWatched = true;
      panelPrefs.subscribe(() => { void refreshLauncherSignals(); });
    }
    const threadId = isMessagesPage() ? getActiveThreadId() : null;
    let ctx: LauncherContext | null = null;
    if (threadId && await isSignedIn()) {
      const store = await getStore();
      ctx = {
        conv: findConversationForThread(store, threadId),
        now: Date.now(),
        tags: store.tags || {},
        tagGroups: store.tagGroups || {},
      };
    }
    const signals = ctx
      ? launcherSignals(ctx, (id) => {
          const v = panelPrefs.current(launcherPrefName(id));
          return typeof v === 'boolean' ? v : undefined;
        })
      : [];
    const html = signals
      .map((s) => `<span class="fb-crm-launcher-signal fb-crm-launcher-signal--${s.tone}" data-signal="${escapeAttr(s.id)}">${escapeHtml(s.text)}</span>`)
      .join('');
    const title = ctx ? launcherTooltip(ctx, PRODUCT_NAME) : PRODUCT_NAME;
    const live = document.getElementById('fb-crm-launcher');
    if (!live) return;
    if (html !== launcherSignalsHtml) {
      launcherSignalsHtml = html;
      const holder = live.querySelector('.fb-crm-launcher-signals');
      if (holder) holder.innerHTML = html;
      live.classList.toggle('fb-crm-launcher--has-signals', signals.length > 0);
      live.classList.toggle('fb-crm-launcher--danger', signals.some((s) => s.tone === 'danger'));
    }
    if (live.title !== title) live.title = title;
  } catch (e) {
    console.warn('[CRM] launcher signals not updated:', e);
  } finally {
    launcherRefreshing = false;
    if (launcherRefreshAgain) { launcherRefreshAgain = false; void refreshLauncherSignals(); }
  }
}

async function togglePanel() {
  if (!panelEl) return;
  if (panelEl.style.display === 'none') {
    currentPanelThreadId = getActiveThreadId();
    // Opened from the launcher, so it belongs on the launcher's dock — not
    // still pinned beside whichever row was tagged last.
    resetPanelPosition();
    panelEl.style.display = 'block';
    await renderPanel();
  } else {
    deleteArmed = false; // never leave a delete armed behind a closed panel
    presetArmed = null; presetNotice = null;
    funnelRemoveArmed = null;
    funnelStagesOpen = null; funnelMenuOpen = null;
    resetQuickTag();
    panelEl.style.display = 'none';
  }
}

/**
 * Render the panel and put it back where it belongs. The reposition lives out
 * here, wrapping every one of renderPanelContent's exits, because the height it
 * has to clamp against isn't known until the content is in the DOM — and it
 * changes on every render (a tag added, the delete confirmation opening).
 */
// ---- Workspace strip ----
//
// Only for people in a team. One line at the top of the panel: which workspace
// is open (and a switcher), where contacts first saved from here go, any notice
// about a workspace change the user didn't make, and whether this contact also
// exists in another workspace. Without it the panel gave no hint which
// workspace it was reading or writing.

interface StripData {
  active: string;
  teams: Array<{ id: string; name: string; writable: boolean }>;
  notice: WorkspaceNotice | null;
  elsewhere: SavedTo[];
}

async function workspaceStripData(threadId: string | null): Promise<StripData | null> {
  const [cache, active, notice] = await Promise.all([
    getCachedWorkspaces(), getActiveWorkspaceId(), localGet<WorkspaceNotice>(WORKSPACE_NOTICE_KEY),
  ]);
  const teams = cache.list.filter((w) => w.status === 'active').map((w) => ({ id: w.id, name: w.name, writable: w.active }));
  if (!teams.length && !notice) return null;
  let elsewhere: SavedTo[] = [];
  if (teams.length && threadId) {
    const key = `${active}:${threadId.toLowerCase()}`;
    const hit = elsewhereCache.get(key);
    if (hit && Date.now() - hit.at < ELSEWHERE_TTL_MS) elsewhere = hit.list;
    else {
      const res = await sendBg<{ workspaces?: SavedTo[] }>({ type: 'CONTACT_ELSEWHERE', payload: { threadId } });
      elsewhere = res?.workspaces || [];
      elsewhereCache.set(key, { at: Date.now(), list: elsewhere });
    }
  }
  return { active, teams, notice: notice?.text ? notice : null, elsewhere };
}

/** The open workspace's name, for the strip label. */
function workspaceName(d: StripData): string {
  return d.active === 'personal' ? 'Personal' : (d.teams.find((w) => w.id === d.active)?.name || 'Team');
}

/**
 * Notice, a quiet "<name> workspace" label (switching lives in the toolbar
 * popup), and "Also in …" when the person exists in another workspace.
 */
function workspaceStripHtml(d: StripData | null): string {
  if (!d) return '';
  const notice = d.notice
    ? `<div class="fb-crm-ws-notice" role="status">${escapeHtml(d.notice.text)}
         <button class="fb-crm-ws-notice-x" data-ws-notice-dismiss="1" aria-label="Dismiss">✕</button></div>`
    : '';
  if (!d.teams.length) return notice;
  const also = d.elsewhere.length
    ? ` · also in ${d.elsewhere.map((w) =>
        `<button class="fb-crm-ws-link" data-ws-switch="${escapeHtml(w.workspaceId)}" title="Switch to ${escapeHtml(w.name)}">${escapeHtml(w.name)}</button>`).join(', ')}`
    : '';
  return `${notice}
    <div class="fb-crm-ws-label" title="Switch workspace from the extension's toolbar icon"><strong>${escapeHtml(workspaceName(d))}</strong> workspace${also}</div>`;
}

/** The workspaces a new contact can be saved into: the open one first (the default). */
function saveTargets(d: StripData | null): Array<{ id: string; name: string }> {
  if (!d?.teams.length) return [];
  const all = [{ id: 'personal', name: 'Personal', writable: true }, ...d.teams].filter((w) => w.writable);
  const open = all.find((w) => w.id === d.active);
  return [...(open ? [open] : []), ...all.filter((w) => w.id !== d.active)];
}

/** "Save to [workspace ▾]" for the new-contact screens. Empty with no teams. */
function saveTargetHtml(d: StripData | null): string {
  const targets = saveTargets(d);
  if (targets.length < 2) return '';
  return `<label class="fb-crm-ws-save">Save to
      <select id="fb-crm-save-target" aria-label="Workspace to save this contact in">
        ${targets.map((w, i) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)}${i === 0 ? ' (open)' : ''}</option>`).join('')}
      </select>
    </label>`;
}

/** The chosen "Save to" workspace, or undefined for the open one. */
function chosenSaveTarget(d: StripData | null): string | undefined {
  const v = panelEl?.querySelector<HTMLSelectElement>('#fb-crm-save-target')?.value;
  return v && v !== d?.active ? v : undefined;
}

/** "Saved to Acme · Move to [▾]" under a contact this panel just created. */
function justCreatedHtml(d: StripData | null): string {
  const targets = saveTargets(d).slice(1);
  if (!d || !targets.length) return '';
  return `<div class="fb-crm-ws-save" role="status">Saved to <strong>${escapeHtml(workspaceName(d))}</strong> ·
      <select id="fb-crm-move-target" aria-label="Move this contact to another workspace">
        <option value="">Move to…</option>
        ${targets.map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)}</option>`).join('')}
      </select>
    </div>`;
}

function wireWorkspaceStrip(): void {
  if (!panelEl) return;
  const switchTo = (id: string) => void panelAction(async () => {
    const res = await sendBg<{ ok?: boolean; error?: string }>({ type: 'TEAM_SWITCH', payload: { id } }, 60_000);
    if (!res?.ok) { presetNotice = { text: res?.error || 'Could not switch workspace.', error: true }; }
    storeCache = null;
    await renderPanel();
    await injectSidebarTags();
  });
  panelEl.querySelectorAll<HTMLElement>('[data-ws-switch]').forEach((b) => {
    b.addEventListener('click', () => switchTo(b.dataset.wsSwitch!));
  });
  panelEl.querySelector('[data-ws-notice-dismiss]')?.addEventListener('click', () => {
    void (async () => { await localSet(WORKSPACE_NOTICE_KEY, null); await renderPanel(); })();
  });
}

/** The panel for a contact that was saved into another workspace than the open one. */
function renderSavedElsewhere(name: string, to: SavedTo, strip: string, saveHere: () => Promise<void>): void {
  if (!panelEl) return;
  panelEl.innerHTML = `
    <div class="fb-crm-header">
      <span>${PRODUCT_NAME}</span>
      <button class="fb-crm-close">✕</button>
    </div>
    <div class="fb-crm-body">
      ${strip}
      <div class="fb-crm-name-row"><div class="fb-crm-name">${escapeHtml(name || 'This contact')}</div></div>
      <div class="fb-crm-muted" style="margin:6px 0 12px">
        Saved to <strong>${escapeHtml(to.name)}</strong> — that's where new contacts go. Switch to it to tag or edit them.
      </div>
      <button class="fb-crm-pick-btn" data-ws-switch="${escapeHtml(to.workspaceId)}">Switch to ${escapeHtml(to.name)}</button>
      <button class="fb-crm-pick-btn" id="fb-crm-save-here" style="margin-top:6px">➕ Also save in this workspace</button>
    </div>`;
  wireClose();
  wireWorkspaceStrip();
  panelEl.querySelector('#fb-crm-save-here')?.addEventListener('click', () => void panelAction(saveHere));
}

// While a date field is in use, a redraw (a message arriving is a store write,
// and every write redraws) would replace it mid-entry, or under its open
// calendar. Redraws wait until it is done with. The browser says nothing when
// the calendar is dismissed by clicking away, so the hold also ends on any click
// in the page (capture phase, so the clicked control's own handler still runs
// before the deferred redraw) and after a minute without input.
let datePickerOpenedAt = 0;
let renderDeferred = false;
const DATE_PICKER_HOLD_MS = 60_000;

function datePickerHolding(): boolean {
  return datePickerOpenedAt > 0 && Date.now() - datePickerOpenedAt < DATE_PICKER_HOLD_MS;
}

function holdForDate(): void {
  datePickerOpenedAt = Date.now();
}

function closeDatePicker(): void {
  if (!datePickerOpenedAt) return;
  datePickerOpenedAt = 0;
  if (renderDeferred) {
    renderDeferred = false;
    // After the change/blur handlers have finished with the old element.
    setTimeout(() => { if (panelEl && panelEl.style.display !== 'none') void renderPanel(); }, 0);
  }
}

document.addEventListener('click', () => closeDatePicker(), true);

async function renderPanel(): Promise<void> {
  if (datePickerHolding()) { renderDeferred = true; return; }
  datePickerOpenedAt = 0;
  await renderPanelContent();
  restorePanelScroll();
  revealQuickTagFunnel();
  if (panelAnchor) positionPanelAt(panelAnchor);
  void refreshLauncherSignals();
}

// Where the panel body was scrolled to, for the contact it was showing. Every
// render replaces the panel's HTML, and a fresh body starts at the top — so
// with messages arriving (each one a store write, each write a render) the
// panel kept jumping back up while you were working further down it. Tracked
// by a scroll listener rather than read just before the render, because a
// render awaits store reads, and a scroll made during that wait must win.
let panelScroll: { thread: string | null; top: number } = { thread: null, top: 0 };

function restorePanelScroll(): void {
  const body = panelEl?.querySelector<HTMLElement>('.fb-crm-body');
  if (!body) return;
  if (panelScroll.thread === lastRenderedThread) {
    if (panelScroll.top > 0) body.scrollTop = panelScroll.top;
  } else {
    // Another contact: start at the top.
    panelScroll = { thread: lastRenderedThread, top: 0 };
  }
  body.addEventListener('scroll', () => {
    panelScroll = { thread: lastRenderedThread, top: body.scrollTop };
  }, { passive: true });
}

async function renderPanelContent() {
  if (!panelEl) return;
  panelEl.classList.remove('fb-crm-quick-open');

  // Nothing but the sign-in prompt until there's an account. This is the whole
  // panel — no contact, no tags, no "save this contact" — because none of it
  // would be allowed to write.
  if (!(await isSignedIn())) {
    renderSignInPanel();
    return;
  }

  // A workspace switch (here, in the dashboard, or forced) leaves nothing from
  // the old workspace behind: drafts, armed buttons, "saved elsewhere" notes.
  const wsNow = (await getStore()).workspace || 'personal';
  if (panelWorkspace !== undefined && wsNow !== panelWorkspace) {
    lastRenderedThread = null;
    routedThreads.clear();
    elsewhereCache.clear();
    justCreatedThread = null;
  }
  panelWorkspace = wsNow;

  let threadId = currentPanelThreadId || getActiveThreadId();

  // On a profile page there's no thread id in the URL. If this profile has
  // already been saved (from Messenger or CSV import), bind the panel to that
  // existing contact so the normal tag-editing UI below just works.
  if (!threadId && isProfilePage()) {
    const profileUrl = normalizeProfileUrl(window.location.href) || window.location.href;
    const store = await getStore();
    const existing = findConversationForProfile(store, profileUrl);
    if (existing) threadId = existing.id;
  }
  // Bind the panel to the contact's real store key when the thread id in the URL
  // is only one of their aliases. Every action below (tag add/remove, rename,
  // delete) writes through store.conversations[threadId], so an unresolved id
  // would leave those handlers editing a record that isn't there.
  if (threadId) {
    const store = await getStore();
    if (!store.conversations[threadId]) {
      const owner = findConversationForThread(store, threadId);
      if (owner) threadId = owner.id;
    }
  }
  // Moving to a different contact always disarms a pending delete — an armed
  // confirmation must never carry over onto someone else. Uncommitted field
  // edits go with it, for the same reason.
  if (threadId !== lastRenderedThread) {
    deleteArmed = false;
    presetArmed = null; presetNotice = null;
    funnelRemoveArmed = null;
    funnelStagesOpen = null; funnelMenuOpen = null;
    hiddenFunnelsShown = false;
    funnelUndo = null;
    fieldDrafts.clear();
    focusedFieldId = null;
    editingName = null;
    editingNameFocused = false;
    expandedFunnels.clear();
    taskDraft.title = '';
    taskTitleFocused = false;
    resetQuickTag();
  }
  currentPanelThreadId = threadId;
  lastRenderedThread = threadId;

  if (!threadId) {
    if (isProfilePage()) {
      const profileUrl = normalizeProfileUrl(window.location.href) || window.location.href;
      const guessName = getProfilePageName();
      const routedProfile = routedThreads.get(`profile:${profileKey(profileUrl) || profileUrl}`);
      if (routedProfile) {
        renderSavedElsewhere(guessName, routedProfile, workspaceStripHtml(await workspaceStripData(null)), async () => {
          routedThreads.delete(`profile:${profileKey(profileUrl) || profileUrl}`);
          const name = await establishProfileName();
          const conv = await addProfileContact(profileUrl, name || 'Unknown', { here: true });
          if (conv) currentPanelThreadId = conv.id;
          await renderPanel();
        });
        return;
      }
      const profileStrip = await workspaceStripData(null);
      panelEl.innerHTML = `
        <div class="fb-crm-header">
          <span>${PRODUCT_NAME}</span>
          <button class="fb-crm-close">✕</button>
        </div>
        <div class="fb-crm-body">
          ${workspaceStripHtml(profileStrip)}
          <div class="fb-crm-name-row"><div class="fb-crm-name">${escapeHtml(guessName)}</div></div>
          <div class="fb-crm-muted" style="margin:6px 0 12px">Not in your CRM yet.</div>
          ${saveTargetHtml(profileStrip)}
          <button class="fb-crm-pick-btn" id="fb-crm-add-profile">➕ Add to CRM</button>
        </div>`;
      wireClose();
      wireWorkspaceStrip();
      panelEl.querySelector('#fb-crm-add-profile')?.addEventListener('click', () => void panelAction(async () => {
        // Save the name the panel is SHOWING. It came from getProfilePageName,
        // so establishProfileName below returns that same remembered read
        // rather than a second, later look at a page that has since filled up
        // with things that read like names (see firstProfileName). What the user
        // saw in the panel is what lands in the CRM.
        //
        // The polling read still matters when the panel had nothing real to show
        // — an automated click lands milliseconds after navigation, before the
        // profile header exists — which is the case it waits for. Every other
        // consumer of this profile's name (the re-render below, the repair pass)
        // reads the same established value, so none of them can disagree.
        const btn = panelEl?.querySelector<HTMLButtonElement>('#fb-crm-add-profile');
        if (btn) {
          btn.disabled = true;
          if (!isUsableProfileName(guessName)) btn.textContent = '⏳ Reading name…';
        }
        const target = chosenSaveTarget(profileStrip);
        const name = await establishProfileName();
        const conv = await addProfileContact(profileUrl, name || 'Unknown', target ? { target } : {});
        // A null result means the write couldn't reach the background. Re-render
        // either way: the panel then reflects whatever actually got saved rather
        // than claiming success.
        if (conv) currentPanelThreadId = conv.id;
        await renderPanel();
        await injectSidebarTags();
      }));
      return;
    }

    panelEl.innerHTML = `
      <div class="fb-crm-header">
        <span>${PRODUCT_NAME}</span>
        <button class="fb-crm-close">✕</button>
      </div>
      <div class="fb-crm-body">
        <div class="fb-crm-empty">No conversation detected from the URL.</div>
        <button class="fb-crm-pick-btn">🎯 Select from sidebar</button>
      </div>`;
    wireClose();
    panelEl.querySelector('.fb-crm-pick-btn')?.addEventListener('click', enterPickMode);
    return;
  }

  // Auto-capture: by default we save (and keep fresh) any thread you open while
  // the panel is visible. When the user turns this off, only contacts they've
  // already saved are updated — a new thread shows a "Save contact" button
  // instead of being added silently.
  const preStore = await getStore();
  const autoCapture = (preStore.settings as Record<string, unknown>)?.autoCapture !== false;
  const wasRemoved = removedThreads.has(threadId);
  const stripData = await workspaceStripData(threadId);
  const strip = workspaceStripHtml(stripData);
  const routed = routedThreads.get(threadId.toLowerCase());
  if (routed && !findConversationForThread(preStore, threadId)) {
    const tid = threadId;
    renderSavedElsewhere(pageOfferedName(threadId), routed, strip, async () => {
      routedThreads.delete(tid.toLowerCase());
      await ensureConversation(tid, undefined, { here: true });
      await renderPanel();
      await injectSidebarTags();
    });
    return;
  }
  if ((!autoCapture || wasRemoved) && !preStore.conversations[threadId]) {
    // Read through the same resolver the save below will use, so this screen
    // can't show one person's name and store another's.
    const guessName = pageOfferedName(threadId) || 'Unknown';
    panelEl.innerHTML = `
      <div class="fb-crm-header">
        <span>${PRODUCT_NAME}</span>
        <button class="fb-crm-close">✕</button>
      </div>
      <div class="fb-crm-body">
        ${strip}
        <div class="fb-crm-name-row"><div class="fb-crm-name">${escapeHtml(guessName)}</div></div>
        <div class="fb-crm-muted" style="margin:6px 0 12px">${wasRemoved ? 'Removed from your CRM.' : 'Not saved yet · auto-capture is off.'}</div>
        ${saveTargetHtml(stripData)}
        <button class="fb-crm-pick-btn" id="fb-crm-save-contact">➕ ${wasRemoved ? 'Add back to CRM' : 'Save this contact'}</button>
      </div>`;
    wireClose();
    wireWorkspaceStrip();
    panelEl.querySelector('#fb-crm-save-contact')?.addEventListener('click', () => void panelAction(async () => {
      removedThreads.delete(threadId);
      const target = chosenSaveTarget(stripData);
      await ensureConversation(threadId, undefined, target ? { target } : {});
      await renderPanel();
      await injectSidebarTags();
    }));
    return;
  }

  const conv = await ensureConversation(threadId);
  if (!conv && routedThreads.has(threadId.toLowerCase())) {
    // Just saved into another workspace — say where.
    await renderPanel();
    return;
  }
  if (!conv) {
    // The contact couldn't be created or read back — the background is
    // unreachable, or the save was refused (signed out, free plan full; both
    // already surface their own notice). Say so instead of rendering an empty
    // panel that looks like the contact has no tags.
    panelEl.innerHTML = `
      <div class="fb-crm-header">
        <span>${PRODUCT_NAME}</span>
        <button class="fb-crm-close">✕</button>
      </div>
      <div class="fb-crm-body">
        ${strip}
        <div class="fb-crm-empty">${escapeHtml(lastSaveRefusal || "Couldn't load this contact. Check your connection and try again.")}</div>
      </div>`;
    wireClose();
    wireWorkspaceStrip();
    return;
  }
  const store = await getStore();
  const convTags = conv.tags.map(tid => store.tags[tid]).filter(Boolean) as Tag[];
  // Custom fields the user opted into showing here (dashboard → Fields → "In
  // panel"). Same order as the dashboard's detail view.
  const panelFields = Object.values(store.fieldDefs)
    .filter(f => f.showInPanel)
    .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);

  // Independent per section — see the PANEL_PREF_NAMES comment above.
  const tagsGrouped = await readPanelPref('tagsGrouped', true);
  const beta = await betaOn();
  // Keep a half-typed "add it to the flow" answer across this redraw.
  syncTrackerDraft();

  // A button a teammate changed is held until approved on this computer (teamTrust.ts).
  const [trust, panelWs] = await Promise.all([readTrustState(), getActiveWorkspaceId()]);
  const presets = readActionButtons(store).map((p) =>
    !p.blocked && isHeld(trust, panelWs, store, 'action', p.id) ? { ...p, blocked: HELD_MESSAGE } : p);
  collapsedSections = applySectionToggles(readCollapsedSections(store));

  // "Facebook now shows X — use it?" Only for the conversation that is open
  // (the header describes that one and nobody else), and never mid-rename.
  const suggestedName = editingName === null && !isProfilePage() && threadId === getActiveThreadId()
    ? headerNameSuggestion(conv, confirmedHeaderName(threadId))
    : null;

  // Read before the redraw removes the quick-add search. A redraw that only
  // follows one already in progress keeps the earlier answer.
  const openSearch = panelEl.querySelector<HTMLElement>('.fb-crm-quick');
  if (openSearch) {
    quickTagRefocus = openSearch.contains(document.activeElement);
    quickTagListTop = openSearch.querySelector('.fb-crm-quick-list')?.scrollTop ?? 0;
  }

  panelEl.innerHTML = `
    <div class="fb-crm-header">
      <span>${PRODUCT_NAME}</span>
      <button type="button" class="fb-crm-quick-btn" aria-haspopup="dialog" aria-expanded="${quickTagOpen}"
        title="Search tags and add one to this contact"><span aria-hidden="true">+</span> Tag</button>
      <button class="fb-crm-close">✕</button>
    </div>
    <div class="fb-crm-body">
      ${strip}
      ${beta ? trackerGoalBannerHtml(conv, store) : ''}
      ${justCreatedThread === threadId.toLowerCase() ? justCreatedHtml(stripData) : ''}
      ${nameRowHtml(conv.participantName, !isProfilePage())}
      ${suggestedName ? `
        <div class="fb-crm-name-suggest" role="status">
          <span class="fb-crm-name-suggest-text">Facebook shows <b>${escapeHtml(suggestedName)}</b></span>
          <button type="button" class="fb-crm-name-suggest-use" id="fb-crm-name-suggest-use">Use it</button>
          <button type="button" class="fb-crm-name-suggest-keep" id="fb-crm-name-suggest-keep" title="Keep the current name">Keep</button>
        </div>` : ''}
      ${lastContactedHtml(conv, threadId)}
      ${activityLogHtml(conv, store)}

      ${presetActionsHtml(presets, store, presetArmed)}

      ${tasksSectionHtml(conv)}

      ${funnelBarsHtml(funnelsFor(conv, store.tags, store.tagGroups), hiddenFunnelIds(conv, store.tagGroups), Date.now())}

      ${beta ? trackerSectionHtml(conv, store) : ''}

      ${choiceGroupsHtml(conv, store)}

      ${panelFields.length > 0 ? `
        ${sectionTitleRow('details', 'Details')}
        ${collapsedSections.has('details') ? '' : `<div class="fb-crm-fields">
          ${panelFields.map(fieldRowHtml).join('')}
        </div>`}` : ''}

      ${tagSectionHtml({
        title: 'Tags on this conversation',
        tags: convTags,
        groups: store.tagGroups,
        grouped: tagsGrouped,
        toggleKey: 'tagsGrouped',
        section: 'tagsOn',
        emptyHtml: '<div class="fb-crm-chips"><span class="fb-crm-muted">No tags yet</span></div>',
        chip: (t) =>
          `<span class="${chipClass(t)}" style="${chipStyle(t)}" title="${chipTitle(t)}">${chipHiddenMark(t)}${escapeHtml(t.name)}<button class="fb-crm-chip-x" data-remove="${escapeAttr(t.id)}" aria-label="Remove tag ${escapeHtml(t.name)}">✕</button></span>`,
      })}

      <div class="fb-crm-footer">
        ${deleteArmed ? `
          <div class="fb-crm-confirm">
            <div class="fb-crm-confirm-text">
              Delete <strong>${escapeHtml(conv.participantName)}</strong> from your CRM? Their tags and history go too.
            </div>
            <div class="fb-crm-confirm-actions">
              <button class="fb-crm-confirm-keep" id="fb-crm-delete-cancel">Keep</button>
              <button class="fb-crm-confirm-yes" id="fb-crm-delete-confirm">Delete contact</button>
            </div>
          </div>
        ` : `
          <button class="fb-crm-remove" id="fb-crm-delete" title="Remove this contact from your CRM">Remove from CRM</button>
        `}
      </div>
    </div>`;

  wireClose();
  panelEl.querySelector('.fb-crm-pick-icon')?.addEventListener('click', enterPickMode);
  // Bind to the record's own store key, not the id in the URL. ensureConversation
  // may have adopted this thread onto an existing contact keyed under one of its
  // aliases, and every action below addresses the contact by key.
  wirePanelActions(conv.id);
  if (suggestedName) {
    panelEl.querySelector('#fb-crm-name-suggest-use')?.addEventListener('click', () => void panelAction(async () => {
      await mutate([{ op: 'adoptPageName', conversationId: conv.id, name: suggestedName }]);
      await renderPanel();
      await injectSidebarTags();
    }));
    panelEl.querySelector('#fb-crm-name-suggest-keep')?.addEventListener('click', () => void panelAction(async () => {
      await mutate([{ op: 'declinePageName', conversationId: conv.id, name: suggestedName }]);
      await renderPanel();
    }));
  }
  wireLastContacted(conv, threadId);
  wireActivityLog(conv);
  wirePanelFields(conv.id, conv, panelFields);
  wirePanelTasks(conv);
  if (beta) wirePanelTracker(conv, store);
  wireWorkspaceStrip();
  panelEl.querySelector<HTMLSelectElement>('#fb-crm-move-target')?.addEventListener('change', (e) => {
    const to = (e.target as HTMLSelectElement).value;
    if (!to) return;
    const convId = conv.id;
    const tid = threadId;
    void panelAction(async () => {
      const res = await sendBg<{ ok?: boolean; error?: string; savedTo?: SavedTo }>(
        { type: 'MOVE_CONTACT', payload: { conversationId: convId, to } }, 60_000);
      if (res?.ok && res.savedTo) {
        justCreatedThread = null;
        routedThreads.set(tid.toLowerCase(), res.savedTo);
        storeCache = null;
      } else {
        presetNotice = { text: res?.error || 'Could not move this contact.', error: true };
      }
      await renderPanel();
      await injectSidebarTags();
    });
  });

  wireQuickTag(conv.id, store);
}

// ---- Quick-add tag ("+ Tag" in the header) ----
//
// One click and a few letters, wherever the panel is scrolled and whatever is
// collapsed. The button lives in the header (which never scrolls), and the
// search covers the panel body rather than hanging off the button: with
// sections collapsed the panel is short, and it clips anything that overflows.
//
// It is the panel's one way to add tags, and a multi-select: it stays open
// between picks, a ticked (held) tag is taken off by clicking it again, the
// list sits under group headings until you type, and a name no tag has yet
// can be created from the search. Rows and order come from quickTag.ts /
// tagPicker.ts — the same as the dashboard's tag picker.

function resetQuickTag(): void {
  quickTagOpen = false;
  quickTagQuery = '';
  quickTagActive = 0;
  quickTagRefocus = false;
  quickTagListTop = 0;
  quickTagNotice = null;
  quickTagReveal = null;
}

function wireQuickTag(threadId: string, store: Store): void {
  panelEl?.querySelector('.fb-crm-quick-btn')?.addEventListener('click', () => {
    if (quickTagOpen) { closeQuickTag(); return; }
    resetQuickTag();
    quickTagOpen = true;
    quickTagRefocus = true;
    panelEl?.querySelector('.fb-crm-quick-toast')?.remove();
    mountQuickTag(threadId, store);
    if (panelAnchor) positionPanelAt(panelAnchor);
  });
  if (quickTagOpen) mountQuickTag(threadId, store);
  showQuickTagNotice();
}

function closeQuickTag(focusButton = false): void {
  quickTagOpen = false;
  quickTagQuery = '';
  panelEl?.querySelector('.fb-crm-quick')?.remove();
  panelEl?.classList.remove('fb-crm-quick-open');
  const btn = panelEl?.querySelector<HTMLButtonElement>('.fb-crm-quick-btn');
  btn?.setAttribute('aria-expanded', 'false');
  if (focusButton) btn?.focus({ preventScroll: true });
  if (panelAnchor) positionPanelAt(panelAnchor);
}

/** Build the search over the panel body. `store` is the one the panel was drawn from. */
function mountQuickTag(threadId: string, store: Store): void {
  const conv = store.conversations[threadId];
  if (!panelEl || !conv) return;
  panelEl.querySelector('.fb-crm-quick')?.remove();

  const box = document.createElement('div');
  box.className = 'fb-crm-quick';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', 'Add or remove tags');
  box.innerHTML = `
    <div class="fb-crm-quick-top">
      <input type="text" class="fb-crm-quick-input" placeholder="Search or create a tag…" autocomplete="off" spellcheck="false"
        role="combobox" aria-expanded="true" aria-controls="fb-crm-quick-list" aria-autocomplete="list" aria-label="Search tags to add" />
      <button type="button" class="fb-crm-quick-done">Done</button>
    </div>
    <div class="fb-crm-quick-list" id="fb-crm-quick-list" role="listbox" aria-label="Tags" aria-multiselectable="true"></div>
    <div class="fb-crm-quick-hint">↑↓ to choose · Enter to add or remove · Esc to close</div>`;
  panelEl.appendChild(box);
  panelEl.classList.add('fb-crm-quick-open');
  panelEl.querySelector('.fb-crm-quick-btn')?.setAttribute('aria-expanded', 'true');

  const input = box.querySelector<HTMLInputElement>('.fb-crm-quick-input')!;
  const list = box.querySelector<HTMLElement>('.fb-crm-quick-list')!;
  input.value = quickTagQuery;

  const pickable = () => Array.from(list.querySelectorAll<HTMLElement>('[data-quick-add], [data-quick-create]'));

  const highlight = (scroll: boolean) => {
    const rows = pickable();
    quickTagActive = Math.max(0, Math.min(quickTagActive, rows.length - 1));
    rows.forEach((row, i) => row.classList.toggle('fb-crm-quick-row--active', i === quickTagActive));
    const active = rows[quickTagActive];
    if (!active) { input.removeAttribute('aria-activedescendant'); return; }
    input.setAttribute('aria-activedescendant', active.id);
    if (!scroll) return;
    // By hand: scrollIntoView would scroll the Messenger page behind too.
    const above = active.offsetTop - list.scrollTop;
    const below = active.offsetTop + active.offsetHeight - list.scrollTop - list.clientHeight;
    if (above < 0) list.scrollTop += above;
    else if (below > 0) list.scrollTop += below;
  };

  const draw = () => {
    const rows = quickTagRows(conv, store.tags, store.tagGroups, quickTagQuery);
    if (!rows.length) {
      list.innerHTML = `<div class="fb-crm-quick-empty">${Object.keys(store.tags).length
        ? `No tags match “${escapeHtml(quickTagQuery.trim())}”`
        : 'No tags yet. Type a name to create one.'}</div>`;
    } else {
      let i = 0;
      list.innerHTML = rows.map((row) => {
        if (row.kind === 'heading') {
          return `<div class="fb-crm-quick-heading" role="presentation">${row.color ? `<span class="fb-crm-tag-group-dot" style="background:${safeColor(row.color)}"></span>` : ''}${escapeHtml(row.label)}</div>`;
        }
        if (row.kind === 'create') {
          return `<div class="fb-crm-quick-row fb-crm-quick-row--create" id="fb-crm-quick-opt-${i++}" role="option" aria-selected="false"
            data-quick-create="${escapeAttr(row.name)}">Create “${escapeHtml(row.name)}”</div>`;
        }
        const { tag, held, hint } = row.option;
        return `
        <div class="fb-crm-quick-row${held ? ' fb-crm-quick-row--held' : ''}" id="fb-crm-quick-opt-${i++}" role="option"
          aria-selected="${held}" data-quick-add="${escapeAttr(tag.id)}">
          <span class="fb-crm-quick-check" aria-hidden="true">${held ? '✓' : ''}</span>
          <span class="${chipClass(tag)}" style="${chipStyle(tag)}" title="${chipTitle(tag)}">${chipHiddenMark(tag)}${escapeHtml(tag.name)}</span>
          <span class="fb-crm-quick-meta">${held ? 'Added · click to remove' : escapeHtml(hint)}</span>
        </div>`;
      }).join('');
    }
    highlight(false);
  };
  const choose = (row: HTMLElement | undefined) => {
    if (!row) return;
    quickTagListTop = list.scrollTop;
    if (row.dataset.quickCreate) createQuickTag(threadId, row.dataset.quickCreate);
    else if (row.dataset.quickAdd) pickQuickTag(threadId, row.dataset.quickAdd);
  };

  draw();
  list.scrollTop = quickTagListTop;

  input.addEventListener('input', () => {
    quickTagQuery = input.value;
    quickTagActive = 0;
    draw();
    list.scrollTop = 0;
  });
  // Keys stop at the box, so Messenger's own shortcuts never see them.
  box.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = pickable().length;
      if (!n) return;
      quickTagActive = (quickTagActive + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      highlight(true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(pickable()[quickTagActive]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (input.value) {
        input.value = '';
        input.dispatchEvent(new Event('input'));
      } else {
        closeQuickTag(true);
      }
    } else if (e.key === 'Tab') {
      e.preventDefault();
      closeQuickTag(true);
    }
  });
  // Keeps focus in the search while the list is being clicked.
  list.addEventListener('mousedown', (e) => e.preventDefault());
  list.addEventListener('click', (e) => {
    const row = (e.target as Element).closest<HTMLElement>('[data-quick-add], [data-quick-create]');
    if (!row) return;
    quickTagActive = Math.max(0, pickable().indexOf(row));
    choose(row);
  });
  box.querySelector('.fb-crm-quick-done')?.addEventListener('click', () => closeQuickTag(true));

  if (quickTagRefocus) {
    input.focus({ preventScroll: true });
    try { input.setSelectionRange(input.value.length, input.value.length); } catch { /* ignore */ }
  }
}

/**
 * Add or take off the clicked tag. The search stays open for the next one; the
 * redraw that follows the write puts it back with the same query, scroll and
 * highlighted row, so "Enter, Enter" adds the next match.
 */
function pickQuickTag(threadId: string, tagId: string): void {
  void quickTagWrite(threadId, (conv, store) => quickTagToggle(conv, tagId, store.tags, store.tagGroups),
    // Landed when the tag's presence flipped.
    (next, before) => !!next.conversations[threadId]?.tags.includes(tagId) !== before.tags.includes(tagId));
}

/** Make the searched-for name a tag and put it on the contact. */
function createQuickTag(threadId: string, name: string): void {
  const id = genId();
  quickTagQuery = '';
  void quickTagWrite(threadId, (conv) => quickTagCreate(conv, name, randomColor(), id, Date.now()),
    (next) => !!next.conversations[threadId]?.tags.includes(id));
}

async function quickTagWrite(
  threadId: string,
  plan: (conv: Conversation, store: Store) => { mutations: Mutation[]; funnelGroupId: string | null; notice: string },
  landed: (next: Store, before: Conversation) => boolean,
): Promise<void> {
  const pickedOn = lastRenderedThread;
  quickTagRefocus = true;
  await panelAction(async () => {
    // A fresh read, as for a funnel-stage click: the contact may have changed since the list was drawn.
    const store = await getStore();
    const conv = store.conversations[threadId];
    if (!conv) return;
    const pick = plan(conv, store);
    if (!pick.mutations.length) return;
    const next = await mutate(pick.mutations);
    const saved = landed(next, conv);
    // Nothing to say if the panel moved to another contact while this was saving.
    if (lastRenderedThread === pickedOn) {
      quickTagNotice = {
        text: saved ? pick.notice : lastSaveRefusal || "Couldn't change that tag. Try again.",
        error: !saved,
        until: Date.now() + QUICK_TAG_NOTICE_MS,
      };
      if (saved && pick.funnelGroupId) {
        // A last-stage pick would otherwise collapse the bar to "Completed".
        expandedFunnels.add(pick.funnelGroupId);
      }
    }
    await renderPanel();
    await injectSidebarTags();
  });
}

/** The confirmation line: the one sign of a plain tag landing while "Tags on this conversation" is collapsed. */
function showQuickTagNotice(): void {
  panelEl?.querySelector('.fb-crm-quick-toast')?.remove();
  const notice = quickTagNotice;
  if (!panelEl || !notice || notice.until <= Date.now()) { quickTagNotice = null; return; }
  const el = document.createElement('div');
  el.className = `fb-crm-quick-toast${notice.error ? ' fb-crm-quick-toast--error' : ''}`;
  el.setAttribute('role', 'status');
  el.textContent = `${notice.error ? '' : '✓ '}${notice.text}`;
  panelEl.appendChild(el);
  setTimeout(() => el.remove(), notice.until - Date.now());
}

/** Bring the funnel a quick-added stage belongs to into view, and flash it. */
function revealQuickTagFunnel(): void {
  const reveal = quickTagReveal;
  if (!reveal) return;
  if (reveal.until <= Date.now()) { quickTagReveal = null; return; }
  const body = panelEl?.querySelector<HTMLElement>('.fb-crm-body');
  const find = (attr: string) => Array.from(body?.querySelectorAll<HTMLElement>(`[${attr}]`) ?? [])
    .find((el) => el.getAttribute(attr) === reveal.groupId);
  const row = find('data-funnel-row');
  if (!body || !row) return;
  const bar = find('data-funnel-bar');
  bar?.classList.add('fb-crm-funnel--flash');
  if (reveal.scrolled) return;
  reveal.scrolled = true;
  const view = body.getBoundingClientRect();
  const top = row.getBoundingClientRect().top;
  const bottom = (bar ?? row).getBoundingClientRect().bottom;
  if (top >= view.top && bottom <= view.bottom) return;
  body.scrollTop += top - view.top - 8;
  panelScroll = { thread: lastRenderedThread, top: body.scrollTop };
}

// A press anywhere but the search or its button closes it. Capture phase, so
// the pressed control's own handler still runs.
document.addEventListener('pointerdown', (e) => {
  if (!quickTagOpen) return;
  const target = e.target as Element | null;
  if (target?.closest?.('.fb-crm-quick, .fb-crm-quick-btn')) return;
  closeQuickTag();
}, true);

/**
 * The only thing the panel shows while no account is signed in. The button
 * opens the platform's sign-in page in a new tab; when the session comes back
 * the SESSION_KEY watcher below re-renders this panel into the real one.
 */
function renderSignInPanel(): void {
  if (!panelEl) return;
  // A locked panel has no contact and no armed delete to carry forward.
  deleteArmed = false;
  presetArmed = null; presetNotice = null;
  fieldDrafts.clear();
  focusedFieldId = null;
  editingName = null;
  editingNameFocused = false;
  lastRenderedThread = null;

  panelEl.innerHTML = `
    <div class="fb-crm-header">
      <span>${PRODUCT_NAME}</span>
      <button class="fb-crm-close">✕</button>
    </div>
    <div class="fb-crm-body">
      <div class="fb-crm-name-row"><div class="fb-crm-name">Sign in to continue</div></div>
      <div class="fb-crm-muted" style="margin:6px 0 12px;line-height:1.5">
        ${PRODUCT_NAME} needs an account before it can tag, save or sync anything.
        Free accounts store up to 25 contacts.
      </div>
      <button class="fb-crm-pick-btn" id="fb-crm-signin">Sign in or create an account</button>
    </div>`;

  wireClose();
  panelEl.querySelector('#fb-crm-signin')?.addEventListener('click', () => {
    void sendBg({ type: 'ACCOUNT_SIGN_IN_WEB' });
  });
}

// ---- Tag chip presentation ----
//
// A tag with hideInSidebar set doesn't get a chip on Messenger's conversation
// rows, so the panel has to say so — otherwise applying it looks like nothing
// happened. That marker used to be diagonal stripes; it is now an eye-off
// icon, because the stripes' contrast depended on the tag's own colour and
// they competed with the label for the same pixels.
//
// Both the fill and the label colour come from the same `readableFill` the
// dashboard uses, so a chip for one tag looks identical on both surfaces —
// and, more importantly, is legible on both. These chips previously hardcoded
// white text over a user-chosen colour.

function isHiddenTag(t: Tag): boolean {
  return !!t.hideInSidebar;
}

function chipClass(t: Tag): string {
  const { fg } = readableFill(t.color);
  const onLight = fg !== ON_DARK ? ' fb-crm-chip-on-light' : '';
  return `fb-crm-chip${onLight}`;
}

function chipStyle(t: Tag): string {
  const { fill, fg, adjusted } = readableFill(t.color);
  const border = adjusted ? `;border-color:${chipOutline(t.color)}` : '';
  return `background:${fill};color:${fg}${border}`;
}

/** The eye-off marker, for tags kept out of the conversation rows. */
function chipHiddenMark(t: Tag): string {
  return isHiddenTag(t) ? eyeOffSvgMarkup('fb-crm-chip-icon') : '';
}

function chipTitle(t: Tag): string {
  return isHiddenTag(t) ? 'Hidden from the Messenger sidebar' : '';
}

// The contact's name, either displayed with an edit button or — once editing
// starts — as an inline text input with save/cancel. Like the Details rows
// below, the input's value is set on the live element by wirePanelActions
// rather than baked into a value="…" attribute, because escapeHtml escapes
// text, not attribute quotes.
// `showPick` adds the round 🎯 button beside the rename one — "select a
// different conversation", which used to be a full-width button of its own.
function nameRowHtml(participantName: string, showPick = false): string {
  if (editingName === null) {
    return `
      <div class="fb-crm-name-row">
        <div class="fb-crm-name">${escapeHtml(participantName)}</div>
        <button class="fb-crm-name-edit" title="Edit name">✎</button>
        ${showPick ? '<button class="fb-crm-name-edit fb-crm-pick-icon" title="Select a different conversation" aria-label="Select a different conversation">🎯</button>' : ''}
        <button type="button" class="fb-crm-name-edit fb-crm-diag-btn" title="Copy name diagnostics (paste them into a bug report)" aria-label="Copy name diagnostics">🩺</button>
      </div>`;
  }
  return `
    <div class="fb-crm-name-row fb-crm-name-row-editing">
      <input type="text" class="fb-crm-name-input" id="fb-crm-name-input"
             placeholder="Contact name" aria-label="Contact name" />
      <button class="fb-crm-name-save" id="fb-crm-name-save" title="Save name">✓</button>
      <button class="fb-crm-name-cancel" id="fb-crm-name-cancel" title="Cancel rename">✕</button>
    </div>`;
}

// One row of the panel's "Details" section. Values are deliberately NOT baked
// into the markup: escapeHtml escapes text, not attribute quotes, so a stored
// value containing a double quote would break out of value="…". wirePanelFields
// sets .value on the live element instead. Select options carry no value
// attribute either — an <option> without one takes its (escaped) text as the
// value, which is exactly what we want.
function fieldRowHtml(def: CustomFieldDef): string {
  const label = `<label class="fb-crm-field-label" for="fb-crm-field-${escapeAttr(def.id)}">${escapeHtml(def.name)}</label>`;
  const attrs = `class="fb-crm-field-input" id="fb-crm-field-${escapeAttr(def.id)}" data-field="${escapeAttr(def.id)}"`;

  if (def.type === 'select') {
    const options = ['<option value="">—</option>']
      .concat((def.options || []).map(o => `<option>${escapeHtml(o)}</option>`))
      .join('');
    return `<div class="fb-crm-field-row">${label}<select ${attrs}>${options}</select></div>`;
  }

  // Free text is a textarea that grows with its content (see autoGrowField),
  // so a note longer than a few words can be read in full.
  if (def.type === 'text') {
    return `<div class="fb-crm-field-row">${label}<textarea rows="1" ${attrs} placeholder="Add value…"></textarea></div>`;
  }

  const inputType = def.type === 'number' ? 'number' : 'date';
  const range = def.type === 'date' ? ' min="1900-01-01" max="2200-12-31"' : '';
  return `<div class="fb-crm-field-row">${label}<input type="${inputType}" ${attrs}${range} /></div>`;
}

// Fit a text field's height to its content, up to the CSS max-height (past
// that it scrolls).
function autoGrowField(el: HTMLTextAreaElement): void {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight + 2}px`; // + top/bottom border
}

// Fill in the Details inputs and commit edits. Free text and numbers commit on
// blur or Enter (so we don't write — and sync — on every keystroke); dropdowns
// commit as soon as they change, since there's nothing to finish typing. Dates
// are typed or picked (see panelDateInput). In a text field Shift+Enter adds a
// new line.
//
// A panel re-render replaces these elements, and Chrome fires `blur` on a
// focused element when it is removed. That blur is not the user leaving the
// field, so it must not save: re-renders land often (any storage change), and
// saving on each one meant saving — and trimming away the space just typed —
// in the middle of typing. The blur handler waits a tick and only commits if
// the element is still in the page; otherwise the draft survives in
// fieldDrafts and the rebuilt field picks up where the user was.
function wirePanelFields(threadId: string, conv: Conversation, defs: CustomFieldDef[]) {
  if (!panelEl) return;

  for (const def of defs) {
    const el = panelEl.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[data-field="${cssAttrValue(def.id)}"]`);
    if (!el) continue;
    const stored = conv.customFields?.[def.id] ?? '';
    el.value = fieldDrafts.get(def.id) ?? stored;
    if (el instanceof HTMLTextAreaElement) {
      autoGrowField(el);
      el.addEventListener('input', () => autoGrowField(el));
    }

    const commit = () => {
      const value = el.value.trim();
      fieldDrafts.delete(def.id);
      if (focusedFieldId === def.id) focusedFieldId = null;
      if (value === stored) return;
      void panelAction(async () => {
        await mutate([{ op: 'setCustomField', conversationId: threadId, fieldId: def.id, value }]);
        await renderPanel();
      });
    };

    if (def.type === 'select') {
      el.addEventListener('change', commit);
      continue;
    }
    if (def.type === 'date') {
      const dateInput = el as HTMLInputElement;
      wireDateInput(dateInput, {
        hold: holdForDate,
        release: closeDatePicker,
        commit: () => { if (isUsableDate(dateInput)) commit(); },
      });
      continue;
    }
    const textEl = el as HTMLInputElement | HTMLTextAreaElement;
    el.addEventListener('input', () => { fieldDrafts.set(def.id, el.value); });
    el.addEventListener('focus', () => { focusedFieldId = def.id; });
    el.addEventListener('blur', () => {
      try { fieldCaret = [textEl.selectionStart ?? el.value.length, textEl.selectionEnd ?? el.value.length]; } catch { fieldCaret = null; }
      setTimeout(() => { if (el.isConnected) commit(); }, 0);
    });
    el.addEventListener('keydown', e => {
      const k = e as KeyboardEvent;
      if (k.key === 'Enter' && !k.shiftKey) { k.preventDefault(); el.blur(); }
    });
  }

  // A re-render that lands mid-edit rebuilt the field the user was typing in;
  // put the focus and caret back where they left them.
  if (focusedFieldId) {
    const el = panelEl.querySelector<HTMLInputElement | HTMLTextAreaElement>(`input[data-field="${cssAttrValue(focusedFieldId)}"], textarea[data-field="${cssAttrValue(focusedFieldId)}"]`);
    if (el) {
      el.focus({ preventScroll: true });
      const end = el.value.length;
      const [start, stop] = fieldCaret ?? [end, end];
      try { el.setSelectionRange(Math.min(start, end), Math.min(stop, end)); } catch { /* number inputs have no caret */ }
    }
  }
  fieldCaret = null;
}

// Follow-up tick boxes and the add row. The task is built here, id and all, so
// the mutation is idempotent if the background retries it.
function wirePanelTasks(conv: Conversation) {
  if (!panelEl) return;
  const threadId = conv.id;

  panelEl.querySelectorAll<HTMLInputElement>('[data-task-done]').forEach(box => {
    box.addEventListener('change', () => {
      box.disabled = true;
      void panelAction(async () => {
        await mutate([{ op: 'updateTask', conversationId: threadId, taskId: box.dataset.taskDone!, patch: { done: box.checked } }]);
        await renderPanel();
      });
    });
  });

  panelEl.querySelectorAll<HTMLButtonElement>('[data-task-resched]').forEach(btn => {
    btn.addEventListener('click', () => {
      const t = openTasksOf(conv).find((x) => x.id === btn.dataset.taskResched);
      if (!t) return;
      btn.disabled = true;
      void panelAction(async () => {
        const patch = rescheduleDue(t, Number(btn.dataset.days), Date.now());
        await mutate([{ op: 'updateTask', conversationId: threadId, taskId: t.id, patch }]);
        await renderPanel();
      });
    });
  });

  // "Date…": show a date field for that task (pressed again, hide it). A day
  // picked from the calendar, or typed and confirmed, becomes the due date.
  panelEl.querySelectorAll<HTMLButtonElement>('[data-task-resched-pick]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.taskReschedPick!;
      reschedPickId = reschedPickId === id ? null : id;
      void renderPanel().then(() => {
        const el = panelEl?.querySelector<HTMLInputElement>('[data-task-resched-date]');
        if (!el) return;
        el.focus();
        try { el.showPicker(); } catch { /* no user activation left: the field's own icon still works */ }
      });
    });
  });

  panelEl.querySelectorAll<HTMLInputElement>('[data-task-resched-date]').forEach(el => {
    let done = false;
    wireDateInput(el, {
      hold: holdForDate,
      release: closeDatePicker,
      commit: () => {
        if (done || !el.value || !isUsableDate(el)) return;
        const t = openTasksOf(conv).find((x) => x.id === el.dataset.taskReschedDate);
        const patch = t && rescheduleToDate(t, el.value);
        if (!t || !patch) return;
        done = true;
        reschedPickId = null;
        el.disabled = true;
        void panelAction(async () => {
          await mutate([{ op: 'updateTask', conversationId: threadId, taskId: t.id, patch }]);
          await renderPanel();
        });
      },
    });
    el.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      reschedPickId = null;
      void renderPanel();
    });
  });

  const titleEl = panelEl.querySelector<HTMLInputElement>('#fb-crm-task-title');
  const dueEl = panelEl.querySelector<HTMLSelectElement>('#fb-crm-task-due');
  const addEl = panelEl.querySelector<HTMLButtonElement>('#fb-crm-task-add');
  const dateEl = panelEl.querySelector<HTMLInputElement>('#fb-crm-task-date');
  if (!titleEl || !dueEl || !addEl) return;

  titleEl.value = taskDraft.title;
  titleEl.addEventListener('input', () => { taskDraft.title = titleEl.value; });
  titleEl.addEventListener('focus', () => { taskTitleFocused = true; });
  titleEl.addEventListener('blur', () => { taskTitleFocused = false; });
  titleEl.addEventListener('keydown', e => { if (e.key === 'Enter') addEl.click(); });
  dueEl.addEventListener('change', () => {
    taskDraft.due = dueEl.value;
    // Only the date field's visibility changes — no redraw, so the field the
    // focus moves to is the one that stays in the page.
    if (!dateEl) return;
    const custom = taskDraft.due === PANEL_DUE_CUSTOM;
    dateEl.style.display = custom ? '' : 'none';
    // Focused rather than popping the calendar, which would take the keyboard
    // away from the field. The calendar is on the field's icon.
    if (custom) dateEl.focus();
    else closeDatePicker();
  });
  if (dateEl) {
    const keepDraft = () => { taskDraft.date = isUsableDate(dateEl) ? dateEl.value : ''; };
    dateEl.addEventListener('input', keepDraft);
    wireDateInput(dateEl, {
      hold: holdForDate,
      release: closeDatePicker,
      commit: keepDraft,
      enter: () => addEl.click(),
    });
  }

  addEl.addEventListener('click', async () => {
    const title = titleEl.value.trim();
    if (!title) { titleEl.focus(); return; }
    const now = Date.now();
    const custom = dueEl.value === PANEL_DUE_CUSTOM;
    // Half typed, or a year outside min..max: stay on the field.
    if (custom && !(dateEl?.value && isUsableDate(dateEl))) { dateEl?.focus(); return; }
    const due = custom
      ? (({ dueAt, allDay }) => (dueAt === null ? undefined : { dueAt, allDay }))(inputsToDue(dateEl!.value, ''))
      : dueEl.value === ''
        ? undefined
        : dueFromOffset(Number(dueEl.value), undefined, now);
    const task = newTask({ title, dueAt: due?.dueAt, allDay: due?.allDay }, now);
    if (!task) return;
    // Clear the title but keep the chosen due offset — adding several
    // follow-ups for the same day is the common run.
    taskDraft.title = '';
    addEl.disabled = true;
    await panelAction(async () => {
      await mutate([{ op: 'addTask', conversationId: threadId, task }]);
      await renderPanel();
    });
  });

  if (taskTitleFocused) {
    titleEl.focus({ preventScroll: true });
    try { titleEl.setSelectionRange(titleEl.value.length, titleEl.value.length); } catch { /* ignore */ }
  }
}

/** Copy the trace, flash ✓ on `btn`, and clear the name-change alerts (they've been reported). */
function copyNameTraceFrom(btn: HTMLElement): void {
  const label = btn.textContent;
  void copyNameTrace().then((text) => {
    const n = Math.max(0, text.split('\n').length - 5);
    nameChangeAlerts.clear();
    refreshNameChangeIndicator();
    btn.textContent = btn.classList.contains('fb-crm-diag-btn') ? '✓' : '✓ Copied';
    btn.title = `Copied ${n} entries — paste them into the bug report`;
    setTimeout(() => { btn.textContent = label; }, 1500);
  });
}

/**
 * The 🩺 badge and the "name changed" banner, brought in line with
 * nameChangeAlerts. Runs on every panel render (from wireClose) and straight
 * after a change is recorded, so a flip shows up without waiting for a render.
 */
function refreshNameChangeIndicator(): void {
  if (!panelEl) return;
  const diag = panelEl.querySelector<HTMLElement>('.fb-crm-diag-btn');
  const total = nameChangeAlerts.size;
  if (diag) {
    diag.classList.toggle('fb-crm-diag-alert', total > 0);
    if (!diag.textContent?.startsWith('✓')) {
      diag.title = total
        ? `A contact's name changed by itself (${total} contact${total === 1 ? '' : 's'}) — click to copy name diagnostics`
        : 'Copy name diagnostics (paste them into a bug report)';
    }
  }

  // The banner is for the contact this panel is on.
  const tid = currentPanelThreadId;
  const convId = tid && storeCache ? findConversationForThread(storeCache, tid)?.id ?? tid : tid;
  const alert = (convId && nameChangeAlerts.get(convId)) || (tid && nameChangeAlerts.get(tid)) || undefined;
  let banner = panelEl.querySelector<HTMLElement>('.fb-crm-name-alert');
  if (!alert) { banner?.remove(); return; }
  const body = panelEl.querySelector<HTMLElement>('.fb-crm-body');
  if (!body) return;
  if (!banner) {
    banner = document.createElement('div');
    banner.className = 'fb-crm-name-alert';
    banner.setAttribute('role', 'status');
    body.prepend(banner);
  }
  const mins = Math.floor((Date.now() - alert.firstAt) / 60000);
  const ago = mins < 1 ? 'just now' : `${mins}m ago`;
  banner.innerHTML = `
    <div class="fb-crm-name-alert-text">
      <b>⚠ Name changed${alert.changes > 1 ? ` ${alert.changes}×` : ''}</b> (${ago}):
      ${alert.names.map((n) => `“${escapeHtml(n)}”`).join(' → ')}
    </div>
    <div class="fb-crm-name-alert-actions">
      <button type="button" class="fb-crm-name-alert-copy">Copy diagnostics</button>
      <button type="button" class="fb-crm-name-alert-dismiss" title="Dismiss (the trace is kept)">✕</button>
    </div>`;
  banner.querySelector<HTMLElement>('.fb-crm-name-alert-copy')?.addEventListener('click', (e) => copyNameTraceFrom(e.currentTarget as HTMLElement));
  banner.querySelector('.fb-crm-name-alert-dismiss')?.addEventListener('click', () => {
    nameChangeAlerts.delete(alert.id);
    refreshNameChangeIndicator();
  });
}

function wireClose() {
  // The name-trace diagnostic (🩺) sits in the name row, beside ✎ and 🎯
  // (nameRowHtml); wired here because every render passes through wireClose.
  const diag = panelEl?.querySelector<HTMLElement>('.fb-crm-diag-btn');
  if (diag && !diag.dataset.wired) {
    diag.dataset.wired = '1';
    diag.addEventListener('click', () => copyNameTraceFrom(diag));
  }
  refreshNameChangeIndicator();
  panelEl?.querySelector('.fb-crm-close')?.addEventListener('click', () => {
    deleteArmed = false; // never leave a delete armed behind a closed panel
    presetArmed = null; presetNotice = null;
    editingName = null;  // ...nor a half-typed rename
    editingNameFocused = false;
    resetQuickTag();
    if (panelEl) panelEl.style.display = 'none';
  });
}

function wirePanelActions(threadId: string) {
  if (!panelEl) return;

  // Collapse / expand a section for every contact (stored in the CRM settings).
  panelEl.querySelectorAll<HTMLElement>('[data-section-toggle]').forEach(btn => {
    btn.addEventListener('click', () => {
      const section = btn.dataset.sectionToggle as PanelSection;
      const collapsed = btn.getAttribute('aria-expanded') === 'true';
      sectionToggles.set(section, collapsed);
      void renderPanel();
      // Saved in the background — not awaited, no busy overlay.
      void mutate([{ op: 'setPanelSectionCollapsed', section, collapsed }]).catch(() => { sectionToggles.delete(section); });
    });
  });

  panelEl.querySelectorAll<HTMLElement>('[data-group-toggle]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.groupToggle!;
      const current = await readPanelPref(key, true);
      writePanelPref(key, !current);
      await renderPanel(); // no store change — just re-read the preference and redraw
    });
  });

  // Preset actions. `stepsFor` turns the preset into the same mutations the
  // manual controls emit, so a preset can never do something the panel itself
  // couldn't — and the background applies them under its usual lock.
  const applyPreset = (presetId: string) => panelAction(async () => {
    const store = await getStore();
    const preset = readActionButtons(store).find((p) => p.id === presetId);
    const conv = store.conversations[threadId];
    if (!preset || !conv) return;
    // Before anything else, the removed-thread marking below included.
    if (preset.blocked) {
      presetArmed = null;
      presetNotice = { text: `“${preset.label}” didn’t run. ${preset.blocked} Edit it on the dashboard’s Actions page.`, error: true };
      await renderPanel();
      return;
    }

    // A preset that deletes has to mark the contact removed before the write,
    // for the same reason the footer's delete does: auto-capture and the
    // sidebar pass both run the moment the mutation resolves, and would put
    // the contact straight back.
    if (isDestructive(preset)) {
      removedThreads.add(threadId);
      for (const alias of threadAliases(conv)) removedThreads.add(alias);
      const active = getActiveThreadId();
      if (active) removedThreads.add(active);
    }

    const mutations = stepsFor(preset, conv, store);
    // "Add to campaign" reads the same pre-press snapshot as the edits, and is
    // queued before them so a preset that also deletes still has a contact.
    const sends = campaignSendsFor(preset, [conv], store);
    const hooks = webhookSendsFor(preset, [conv], store);
    presetArmed = null; presetNotice = null;
    const notes: { text: string; error: boolean }[] = [];
    for (const send of sends) notes.push(await queuePresetCampaign(send, preset.label));
    // Webhooks after the edits, so the panel updates without waiting on an
    // endpoint — unless the preset deletes, when the contact must still exist
    // to be sent and logged.
    const deletes = isDestructive(preset);
    if (deletes) for (const h of hooks) notes.push(await sendPanelWebhook(h, preset.label));
    if (mutations.length) {
      await mutate(mutations);
      console.info(`[CRM] Applied preset "${preset.label}" to ${threadId}: ${describePreset(preset, store)}`);
    }
    if (!deletes && hooks.length) {
      presetNotice = { text: 'Sending to webhook…', error: false };
      await renderPanel();
      for (const h of hooks) notes.push(await sendPanelWebhook(h, preset.label));
    }
    presetNotice = notes.length
      ? { text: notes.map((n) => n.text).join(' '), error: notes.some((n) => n.error) }
      : null;
    await renderPanel();
    await injectSidebarTags();
  });

  panelEl.querySelectorAll<HTMLElement>('[data-preset]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.preset!;
      const store = await getStore();
      const preset = readActionButtons(store).find((p) => p.id === id);
      if (preset && !preset.blocked && needsConfirm(preset)) {
        presetArmed = id;
        presetNotice = null;
        await renderPanel();
        return;
      }
      await applyPreset(id);
    });
  });

  panelEl.querySelector<HTMLElement>('[data-preset-confirm]')?.addEventListener('click', (e) => {
    void applyPreset((e.currentTarget as HTMLElement).dataset.presetConfirm!);
  });

  panelEl.querySelector<HTMLElement>('[data-preset-cancel]')?.addEventListener('click', async () => {
    presetArmed = null; presetNotice = null;
    await renderPanel();
  });

  // Every plain tag edit in the panel: write, redraw, refresh the sidebar chips.
  const tagEdit = (mutations: Mutation[]) => panelAction(async () => {
    if (!mutations.length) return;
    await mutate(mutations);
    await renderPanel();
    await injectSidebarTags();
  });

  panelEl.querySelectorAll<HTMLElement>('[data-remove]').forEach(btn => {
    btn.addEventListener('click', () => {
      void tagEdit([{ op: 'removeTags', conversationId: threadId, tagIds: [btn.dataset.remove!] }]);
    });
  });

  // Single-choice groups (TagGroup.singleChoice): the dropdown. Picking a tag
  // is an ordinary addTags — the mutation layer clears the group's other tags
  // — and picking the blank option clears the group.
  panelEl.querySelectorAll<HTMLSelectElement>('[data-choice-group]').forEach(sel => {
    sel.addEventListener('change', () => {
      const groupId = sel.dataset.choiceGroup!;
      const tagId = sel.value;
      void panelAction(async () => {
        const store = await getStore();
        const conv = store.conversations[threadId];
        if (!conv) return;
        const held = conv.tags.filter((t) => store.tags[t]?.groupId === groupId);
        if (tagId) {
          if (!held.includes(tagId) || held.length > 1) {
            await mutate([{ op: 'addTags', conversationId: threadId, tagIds: [tagId] }]);
          }
        } else if (held.length) {
          await mutate([{ op: 'removeTags', conversationId: threadId, tagIds: held }]);
        }
        await renderPanel();
        await injectSidebarTags();
      });
    });
  });

  // Funnel stages. The view is rebuilt from a FRESH store read rather than
  // captured when the panel was rendered: this panel can sit open for minutes
  // while another tab or another machine edits the same contact, and acting on
  // the stage list as it looked back then could clear a tag that has since
  // moved groups. Both ops go in ONE mutate call, remove first, so the contact
  // is never momentarily at two stages of the same group.
  const writeStage = async (edits: { add: string[]; remove: string[] }) => {
    const mutations: Mutation[] = [];
    if (edits.remove.length) mutations.push({ op: 'removeTags', conversationId: threadId, tagIds: edits.remove });
    if (edits.add.length) mutations.push({ op: 'addTags', conversationId: threadId, tagIds: edits.add });
    await mutate(mutations);
    await renderPanel();
    await injectSidebarTags();
  };
  const freshFunnel = async (groupId: string | undefined) => {
    const store = await getStore();
    const conv = store.conversations[threadId];
    const view = conv && funnelsFor(conv, store.tags, store.tagGroups).find(v => v.group.id === groupId);
    return conv && view ? { conv, view } : null;
  };
  panelEl.querySelectorAll<HTMLElement>('[data-stage-group]').forEach(btn => {
    btn.addEventListener('click', () => void panelAction(async () => {
      const fresh = await freshFunnel(btn.dataset.stageGroup);
      if (!fresh) return;

      const edits = stageEditsFor(fresh.view, fresh.conv, Number(btn.dataset.stageIndex));
      if (isNoOpStageEdit(edits)) return;
      await writeStage(edits);
    }));
  });
  // Every move on a one-tag funnel's card — Done / Start, Back, and a row of
  // the All stages list — is a step from the stage the card was drawn at.
  panelEl.querySelectorAll<HTMLElement>('[data-step-group]').forEach(btn => {
    btn.addEventListener('click', () => void panelAction(async () => {
      const { stepGroup, stepFrom, stepTo } = btn.dataset;
      const fresh = await freshFunnel(stepGroup);
      if (!fresh) return;

      const edits = stepEditsFor(fresh.view, fresh.conv, stepFrom!, stepTo!);
      if (isNoOpStageEdit(edits)) { await renderPanel(); return; }
      const { view } = fresh;
      const toIndex = view.stages.findIndex((s) => s.id === stepTo);
      const verb = toIndex < view.currentIndex ? 'Moved back to' : 'Moved to';
      funnelStagesOpen = null;
      funnelUndo = { groupId: view.group.id, from: stepFrom!, to: stepTo!, text: `${verb} ${view.stages[toIndex].name}`, until: Date.now() + FUNNEL_UNDO_MS };
      const offered = funnelUndo;
      // Redraw once it lapses, so the Undo link doesn't outlive what it promises.
      setTimeout(() => { if (funnelUndo === offered) { funnelUndo = null; void renderPanel(); } }, FUNNEL_UNDO_MS + 50);
      // Reaching the last stage would collapse the card and take Back with it.
      expandedFunnels.add(view.group.id);
      await writeStage(edits);
    }));
  });
  // Undo the last card move — only while they are still where it put them.
  panelEl.querySelectorAll<HTMLElement>('[data-funnel-undo]').forEach(btn => {
    btn.addEventListener('click', () => void panelAction(async () => {
      const { funnelUndo: groupId, undoAt, undoBackTo } = btn.dataset;
      funnelUndo = null;
      const fresh = await freshFunnel(groupId);
      if (!fresh) { await renderPanel(); return; }
      const { view, conv } = fresh;
      const at = view.stages[view.currentIndex]?.id ?? '';
      const edits = !undoBackTo
        // They weren't in the funnel before: clearing the stage they hold is the way back out.
        ? (at === undoAt && isExclusiveFunnel(view.group) ? stageEditsFor(view, conv, view.currentIndex) : { add: [], remove: [] })
        : stepEditsFor(view, conv, undoAt!, undoBackTo);
      if (isNoOpStageEdit(edits)) { await renderPanel(); return; }
      await writeStage(edits);
    }));
  });
  panelEl.querySelectorAll<HTMLElement>('[data-funnel-stages]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.funnelStages!;
      funnelStagesOpen = funnelStagesOpen === id ? null : id;
      await renderPanel();
    });
  });
  panelEl.querySelectorAll<HTMLElement>('[data-funnel-menu]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.funnelMenu!;
      funnelMenuOpen = funnelMenuOpen === id ? null : id;
      await renderPanel();
    });
  });
  panelEl.querySelector<HTMLElement>('[data-funnel-hidden-toggle]')?.addEventListener('click', async () => {
    hiddenFunnelsShown = !hiddenFunnelsShown;
    await renderPanel();
  });

  // Completed funnels: open or close the bar. View state only — no write.
  panelEl.querySelectorAll<HTMLElement>('[data-funnel-expand]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.funnelExpand!;
      if (expandedFunnels.has(id)) expandedFunnels.delete(id);
      else expandedFunnels.add(id);
      await renderPanel();
    });
  });

  // Hide / unhide a funnel for this contact. Stored on the contact, so it
  // holds on every machine and every time the panel opens for them.
  const setFunnelHidden = (groupId: string, hidden: boolean) => panelAction(async () => {
    await mutate([{ op: 'setFunnelHidden', conversationId: threadId, groupId, hidden }]);
    await renderPanel();
  });
  panelEl.querySelectorAll<HTMLElement>('[data-funnel-hide]').forEach(btn => {
    btn.addEventListener('click', () => { funnelMenuOpen = null; void setFunnelHidden(btn.dataset.funnelHide!, true); });
  });
  // Remove from a funnel: the ⋯ menu's "Remove from funnel…" arms the confirm
  // row, the confirm clears every tag of that group the contact holds. Read
  // from a FRESH store, like the stage clicks, so a tag added elsewhere since
  // render goes too.
  panelEl.querySelectorAll<HTMLElement>('[data-funnel-remove]').forEach(btn => {
    btn.addEventListener('click', async () => {
      funnelMenuOpen = null;
      funnelRemoveArmed = btn.dataset.funnelRemove!;
      await renderPanel();
    });
  });
  panelEl.querySelector<HTMLElement>('[data-funnel-remove-cancel]')?.addEventListener('click', async () => {
    funnelRemoveArmed = null;
    await renderPanel();
  });
  panelEl.querySelector<HTMLElement>('[data-funnel-remove-confirm]')?.addEventListener('click', (e) => {
    const groupId = (e.currentTarget as HTMLElement).dataset.funnelRemoveConfirm!;
    void panelAction(async () => {
      funnelRemoveArmed = null;
      const store = await getStore();
      const conv = store.conversations[threadId];
      if (!conv) return;
      const edits = removeFromFunnelEdits(conv, groupId, store.tags, store.tagGroups);
      if (edits.length) await mutate(edits);
      expandedFunnels.delete(groupId);
      await renderPanel();
      await injectSidebarTags();
    });
  });
  panelEl.querySelectorAll<HTMLElement>('[data-funnel-unhide]').forEach(btn => {
    btn.addEventListener('click', () => { void setFunnelHidden(btn.dataset.funnelUnhide!, false); });
  });

  // Delete contact. Deliberately two clicks on two different controls: the
  // quiet footer link only arms the confirmation, and the destructive button
  // doesn't exist until then — so no single misplaced click can lose a contact.
  panelEl.querySelector('#fb-crm-delete')?.addEventListener('click', async () => {
    deleteArmed = true;
    await renderPanel();
  });

  panelEl.querySelector('#fb-crm-delete-cancel')?.addEventListener('click', async () => {
    deleteArmed = false;
    await renderPanel();
  });

  panelEl.querySelector('#fb-crm-delete-confirm')?.addEventListener('click', () => void panelAction(async () => {
    const store = await getStore();
    const conv = store.conversations[threadId];
    const name = conv?.participantName || threadId;
    // Mark the thread removed BEFORE the write. renderPanel and the sidebar
    // pass both run again as soon as the mutation resolves, and auto-capture
    // would otherwise re-create the contact we just deleted.
    //
    // Every id this contact answers to has to be marked, not just the store
    // key: once the record is gone nothing resolves the URL's thread id back to
    // it, so a contact keyed under an alias would be re-captured under the id
    // in the address bar a moment later.
    removedThreads.add(threadId);
    if (conv) for (const alias of threadAliases(conv)) removedThreads.add(alias);
    const active = getActiveThreadId();
    if (active) removedThreads.add(active);
    deleteArmed = false;
    // The mutation records a tombstone, which is what makes the delete survive
    // the next reconcile against Drive (see storage.ts `deleted`).
    await mutate([{ op: 'deleteContact', conversationId: threadId }]);
    console.info(`[CRM] Removed contact ${threadId} ("${name}") from the CRM`);
    await renderPanel();
    await injectSidebarTags();
  }));

  // Name edit button — opens the inline editor below.
  panelEl.querySelector('.fb-crm-name-edit:not(.fb-crm-pick-icon):not(.fb-crm-diag-btn)')?.addEventListener('click', async () => {
    const nameEl = panelEl?.querySelector<HTMLElement>('.fb-crm-name');
    if (!nameEl) return;
    editingName = nameEl.textContent || '';
    editingNameFocused = true;
    await renderPanel();
  });

  // Inline rename editor. The draft lives in `editingName` so a re-render
  // can't lose it, but commit reads the input's live value: that way a name
  // set programmatically (automation, tests) commits even if no `input` event
  // was dispatched to update the draft.
  const nameInputEl = panelEl.querySelector<HTMLInputElement>('#fb-crm-name-input');
  if (nameInputEl) {
    nameInputEl.value = editingName ?? '';

    const cancelRename = async () => {
      editingName = null;
      editingNameFocused = false;
      await renderPanel();
    };

    const commitRename = async () => {
      const name = nameInputEl.value.trim();
      // An empty name would leave the contact unidentifiable; keep the editor
      // open with the field focused instead of silently discarding the edit.
      if (!name) { nameInputEl.focus(); return; }
      editingName = null;
      editingNameFocused = false;
      await panelAction(async () => {
        await mutate([{ op: 'renameContact', conversationId: threadId, name }]);
        await renderPanel();
        await injectSidebarTags();
      });
    };

    nameInputEl.addEventListener('input', () => { editingName = nameInputEl.value; });
    nameInputEl.addEventListener('focus', () => { editingNameFocused = true; });
    nameInputEl.addEventListener('blur', () => { editingNameFocused = false; });
    nameInputEl.addEventListener('keydown', e => {
      const key = (e as KeyboardEvent).key;
      if (key === 'Enter') { e.preventDefault(); void commitRename(); }
      else if (key === 'Escape') { e.preventDefault(); void cancelRename(); }
    });

    panelEl.querySelector('#fb-crm-name-save')?.addEventListener('click', commitRename);
    panelEl.querySelector('#fb-crm-name-cancel')?.addEventListener('click', cancelRename);

    // Same as the Details inputs: a re-render rebuilt the field the user was
    // typing in, so put the caret back at the end of what they'd typed.
    if (editingNameFocused) {
      nameInputEl.focus({ preventScroll: true });
      const v = nameInputEl.value;
      try { nameInputEl.setSelectionRange(v.length, v.length); } catch { /* ignore */ }
    }
  }
}

// ---- Last-contacted tracking ----
//
// We record `lastContactedAt` when the user SENDS a message to a contact that
// is already saved in the CRM. We detect the send *action* (Enter on the
// composer, or a click on the Send button) rather than trying to parse message
// bubbles out of Facebook's obfuscated DOM — that makes it reliable.
//
// Safety gates (so we never record garbage):
//   1. The target must be the message composer (a contenteditable textbox),
//      which excludes the search <input>.
//   2. The composer must contain actual text at send time.
//   3. We must resolve the thread id with confidence (URL on /messages pages,
//      or an unambiguous single-thread popup container on regular FB pages).
//   4. The thread must already exist as a saved conversation — we never
//      auto-create a contact just because a message was sent.

// Is this element the Messenger message composer (not the search box)?
function isMessageComposer(el: Element | null): el is HTMLElement {
  if (!el) return false;
  const node = el as HTMLElement;
  // The composer is a contenteditable div with role="textbox". The sidebar
  // search is a plain <input>, which is never contentEditable, so this check
  // cleanly excludes it.
  if (!node.isContentEditable) return false;
  const role = node.getAttribute('role');
  if (role && role !== 'textbox') return false;
  return true;
}

// Resolve which saved thread a composer belongs to, with confidence.
// Returns null when we can't be sure (so the caller does nothing).
function resolveSendThreadId(composer: Element): string | null {
  // Primary: the open conversation from the URL. On /messages/t/<id> the
  // composer you type in *is* this conversation. Fully reliable.
  const urlId = getActiveThreadId();
  if (urlId) return urlId;

  // Popup case (regular FB page, chat bubble): no thread id in the URL.
  // Walk up from the composer looking for a self-contained container that
  // references EXACTLY ONE thread id. If a subtree references many distinct
  // ids (e.g. we've climbed up to the whole-page sidebar), it's ambiguous —
  // bail rather than guess.
  let el: Element | null = composer;
  for (let i = 0; i < 15 && el; i++) {
    const links = el.querySelectorAll<HTMLAnchorElement>('a[href*="/t/"]');
    if (links.length > 0) {
      const ids = new Set<string>();
      links.forEach(l => { const id = extractThreadId(l.href); if (id) ids.add(id); });
      if (ids.size === 1) return [...ids][0]; // unambiguous → confident
      if (ids.size > 1) return null;          // too broad → bail
    }
    el = el.parentElement;
  }
  return null;
}

// Stamp lastContactedAt — but only for an already-saved contact. A campaign
// send passes the text it sent, which goes into the contact's history.
type ContactOutcome = 'recorded' | 'not-saved' | 'retry';

async function markContacted(threadId: string, sent?: { message: string; dryRun: boolean }, manual = false, logTo?: string, at?: number): Promise<ContactOutcome> {
  // A campaign send: its history belongs to the CAMPAIGN's workspace, which
  // need not be the one open here. The background files it there.
  if (sent && logTo) {
    await sendBg({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: logTo, threadId, message: sent.message, dryRun: sent.dryRun } }, BG_TIMEOUT_MS * 2);
    if (panelEl && panelEl.style.display !== 'none') renderPanel();
    return 'recorded';
  }
  const store = await getStore();
  // Saved contacts only — never auto-create one just because a message went
  // out. Resolve through aliases so a profile-added contact still counts.
  const conv = findConversationForThread(store, threadId);
  if (!conv) return 'not-saved';
  // The coalescing window for rapid repeat sends lives in the mutation, so it
  // applies whichever tab the send came from.
  await mutate([{ op: 'markContacted', conversationId: conv.id, ...(sent ? { message: sent.message, dryRun: sent.dryRun } : {}), ...(manual ? { manual: true } : {}), ...(at ? { at } : {}) }]);
  // 'queued' is handed off: the worker applies it from the durable outbox.
  if (lastMutateOutcome === 'skipped' || lastMutateOutcome === 'failed') {
    console.warn('[CRM] lastContacted not recorded yet (' + lastMutateOutcome + ') for', conv.participantName || threadId);
    return 'retry';
  }
  console.log('[CRM] Recorded lastContacted for', conv.participantName || threadId);
  if (panelEl && panelEl.style.display !== 'none') renderPanel();
  return 'recorded';
}

// ---- Last-contacted outbox ----
//
// A manual send is written to the outbox (page localStorage, see
// contactOutbox.ts) BEFORE we ask the worker to record it, and leaves only once
// the worker has. With 10–15 Messenger tabs loading at once the worker can stop
// answering for a minute or more; the send used to be lost then, leaving the
// contact in "not contacted" searches. Now it is retried with backoff, from this
// tab or any other tab on the same site (including one loaded after an
// extension update orphaned this one), until it lands.

function outboxStorage(): OutboxStorage | null {
  try { return window.localStorage; } catch { return null; }
}

let outboxDraining: Promise<number> | null = null;
let outboxTimer: ReturnType<typeof setTimeout> | null = null;

/** Sends still waiting to be recorded (all threads, or one). */
function pendingContactCount(threadId?: string): number {
  const st = outboxStorage();
  if (!st) return 0;
  const list = readOutbox(st);
  if (!threadId) return list.length;
  const t = threadId.toLowerCase();
  return list.filter((e) => e.threadId.toLowerCase() === t).length;
}

function scheduleOutboxDrain(): void {
  const st = outboxStorage();
  if (!st || outboxTimer) return;
  const list = readOutbox(st);
  if (!list.length) return;
  const soonest = Math.min(...list.map((e) => e.nextAt));
  // A little jitter so a dozen tabs that loaded together don't all retry in
  // the same instant and stall the worker again.
  const wait = Math.max(1_000, soonest - Date.now()) + Math.floor(Math.random() * 3_000);
  outboxTimer = setTimeout(() => { outboxTimer = null; void drainContactOutbox(); }, wait);
}

/**
 * Try every due entry once. `force` (the panel's Retry button) ignores the
 * backoff. Returns how many entries are still waiting afterwards.
 */
function drainContactOutbox(force = false): Promise<number> {
  if (outboxDraining) return outboxDraining;
  const before = pendingContactCount();
  outboxDraining = (async () => {
    const st = outboxStorage();
    if (!st) return 0;
    // An orphaned script (extension reloaded) can't reach anything. Leave the
    // entries for a live tab; this one only keeps catching new sends.
    if (!isExtensionAlive()) return readOutbox(st).length;
    for (const entry of dueContacts(st, Date.now(), force)) {
      let outcome: ContactOutcome;
      try { outcome = await markContacted(entry.threadId, undefined, entry.manual, undefined, entry.at); }
      catch { outcome = 'retry'; }
      if (outcome === 'recorded') settleContact(st, entry);
      else deferContact(st, entry, Date.now(), outcome === 'not-saved');
      // The worker is down: the rest would only time out one by one.
      if (outcome === 'retry' && !force) break;
    }
    return readOutbox(st).length;
  })().finally(() => {
    outboxDraining = null;
    scheduleOutboxDrain();
    // Only when the waiting count moved; a recorded send already repainted.
    if (pendingContactCount() !== before && panelEl && panelEl.style.display !== 'none') void renderPanel();
  });
  return outboxDraining;
}

/** The panel's "Last contacted" line, with a manual stamp and any sends still waiting. */
function lastContactedHtml(conv: Conversation, threadId: string): string {
  const waitingHere = pendingContactCount(threadId);
  const waitingAll = pendingContactCount();
  const waiting = waitingAll
    ? `<div class="fb-crm-meta fb-crm-contact-pending" role="status">⏳ ${waitingHere ? 'Your message to this contact isn\'t' : `${waitingAll} sent message${waitingAll === 1 ? ' isn\'t' : 's aren\'t'}`} recorded yet — the extension was busy. It keeps retrying.
        <button type="button" class="fb-crm-link-btn" id="fb-crm-contact-retry">Retry now</button></div>`
    : '';
  return `<div class="fb-crm-meta">📨 Last contacted: <strong>${formatRelative(conv.lastContactedAt)}</strong>
      <button type="button" class="fb-crm-link-btn" id="fb-crm-mark-contacted"
        title="Record that you contacted them just now — for a message the CRM missed">Mark contacted</button></div>${waiting}`;
}

// ---- Activity log (the contact's history, in the panel) ----
//
// "Last contacted" only says when a message went out; it says nothing about
// when the record itself was last changed. Coming back to a panel left open,
// that is the question: did I already tag / update this one? So the panel
// shows the last CRM change with an absolute stamp (a "5m ago" drawn once is
// wrong an hour later), and an Activity log button that opens the contact's
// history right here — the same events the dashboard details pane lists.

const ACTIVITY_PREVIEW = 15;
/** Contact whose log is open (cleared by moving to another contact), and whether it shows everything. */
let activityLogOpenFor: string | null = null;
let activityLogShowAll = false;

function activityLogHtml(conv: Conversation, store: Store): string {
  const encoded = store.history?.[conv.id];
  const last = lastCrmChange(conv, encoded);
  const open = activityLogOpenFor === conv.id;
  const head = `<div class="fb-crm-meta">🕘 Last CRM change: ${last
    ? `<strong title="${escapeHtml(new Date(last.at).toLocaleString())}">${escapeHtml(formatStamp(last.at))}</strong>
       <span class="fb-crm-activity-what">— ${escapeHtml(describeHistoryText(last, store) + byText(last, store))}</span>`
    : '<strong>none recorded</strong>'}
      <button type="button" class="fb-crm-link-btn" id="fb-crm-activity-toggle" aria-expanded="${open}"
        title="Everything recorded for this contact: tags, fields, follow-ups, messages, automations">${open ? 'Hide activity log' : 'Activity log'}</button></div>`;
  if (!open) return head;
  const items = panelHistoryItems(conv, encoded);
  if (!items.length) return `${head}<div class="fb-crm-activity-log fb-crm-meta">Nothing recorded yet.</div>`;
  const names = new Map(readActions(store).map((a) => [a.id, a.name]));
  const shown = activityLogShowAll ? items : items.slice(0, ACTIVITY_PREVIEW);
  const row = (at: number, text: string, extra = '') => `<li class="fb-crm-activity-row${extra}">
      <span class="fb-crm-activity-time" title="${escapeHtml(new Date(at).toLocaleString())}">${escapeHtml(formatStamp(at))}</span>
      <span class="fb-crm-activity-text">${escapeHtml(text)}</span></li>`;
  const lis = shown.map((item) => {
    if (item.kind === 'event') return row(item.event.at, summarizeEvent(item.event, store, names));
    const children = item.children.map((c) => row(c.at, describeHistoryText(c, store) + byText(c, store), ' fb-crm-activity-child')).join('');
    return row(item.event.at, summarizeEvent(item.event, store, names, item.run)) + children;
  }).join('');
  const more = items.length > ACTIVITY_PREVIEW
    ? `<button type="button" class="fb-crm-link-btn" id="fb-crm-activity-more">${activityLogShowAll ? 'Show less' : `Show all ${items.length}`}</button>`
    : '';
  return `${head}<div class="fb-crm-activity-log"><ol>${lis}</ol>${more}</div>`;
}

function wireActivityLog(conv: Conversation): void {
  // A redraw for a different contact closes a log left open on the last one.
  if (activityLogOpenFor && activityLogOpenFor !== conv.id) { activityLogOpenFor = null; activityLogShowAll = false; }
  panelEl?.querySelector('#fb-crm-activity-toggle')?.addEventListener('click', () => {
    activityLogOpenFor = activityLogOpenFor === conv.id ? null : conv.id;
    activityLogShowAll = false;
    void renderPanel();
  });
  panelEl?.querySelector('#fb-crm-activity-more')?.addEventListener('click', () => {
    activityLogShowAll = !activityLogShowAll;
    void renderPanel();
  });
}

function wireLastContacted(conv: Conversation, threadId: string): void {
  panelEl?.querySelector('#fb-crm-mark-contacted')?.addEventListener('click', () => void panelAction(async () => {
    await mutate([{ op: 'markContacted', conversationId: conv.id }]);
    if (lastMutateOutcome === 'ok') {
      // Whatever was waiting for this thread is covered by this stamp.
      const st = outboxStorage();
      if (st) for (const e of readOutbox(st)) if (e.threadId.toLowerCase() === threadId.toLowerCase()) settleContact(st, e);
    }
    await renderPanel();
  }));
  panelEl?.querySelector('#fb-crm-contact-retry')?.addEventListener('click', () => void panelAction(async () => {
    await drainContactOutbox(true);
    await renderPanel();
  }));
}

function watchContactOutbox(): void {
  // Entries left by an earlier page (a tab that froze, was closed, or was
  // orphaned by an extension update). Wait out the load storm first.
  setTimeout(() => void drainContactOutbox(), 8_000 + Math.floor(Math.random() * 7_000));
  // Coming back to a tab is a good moment to retry: the burst is usually over.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void drainContactOutbox();
  });
  // Another tab added or settled entries: make sure someone is retrying.
  window.addEventListener('storage', (e) => { if (e.key === OUTBOX_KEY) scheduleOutboxDrain(); });
}

// Given a send originating from `composer`, record contact if everything checks
// out. Guards: composer is the real composer, it has text, and the thread is a
// confidently-resolved saved contact.
//
// `trusted` is the event's isTrusted: a real key press or click by the user.
// The send queue types with dispatched (untrusted) events that land here too,
// and those sends already fire their own "message sent" triggers from the
// queue, so only a trusted send is reported as a manual one.
function handleSendFrom(composer: Element | null, trusted = false): void {
  if (!isMessageComposer(composer)) return;
  const text = (composer as HTMLElement).textContent?.trim() || '';
  if (text.length === 0) return; // empty composer doesn't send a message
  const threadId = resolveSendThreadId(composer);
  if (!threadId) return;
  // Outbox first (a synchronous local write that needs nothing from the
  // worker), then try to record it now; a try that doesn't land is retried.
  const st = outboxStorage();
  if (st) {
    enqueueContact(st, threadId, Date.now(), trusted);
    void drainContactOutbox(true);
  } else {
    markContacted(threadId, undefined, trusted).catch(() => { /* storage hiccup — ignore */ });
  }
  // A conversation-flow message put in this box from the panel is now sent.
  if (trusted) notePendingTrackerSend(threadId);
  // A message we just sent has not been read. Said here rather than left to the
  // next sweep so the CRM doesn't keep showing the PREVIOUS message's receipt
  // as though it belonged to this one.
  noteReadState(threadId, 'unread');
}

function watchOutgoingMessages() {
  // Enter (without Shift) in the composer sends the message. Capture phase so
  // we see it before Facebook's own handlers clear the composer.
  document.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      handleSendFrom(e.target as Element, e.isTrusted);
    },
    true
  );

  // Send button click (covers cases where the user clicks the paper-plane
  // instead of pressing Enter). The button lives next to the composer; find the
  // composer within the same conversation form/container.
  document.addEventListener(
    'click',
    (e: MouseEvent) => {
      const target = e.target as Element;
      const btn = target.closest?.('[aria-label]');
      if (!btn) return;
      const label = btn.getAttribute('aria-label') || '';
      if (!/send/i.test(label)) return;
      // Find the composer nearest this send button.
      let container: Element | null = btn;
      for (let i = 0; i < 12 && container; i++) {
        const composer = container.querySelector<HTMLElement>('[contenteditable="true"][role="textbox"], [contenteditable="true"]');
        if (composer && isMessageComposer(composer)) { handleSendFrom(composer, e.isTrusted); return; }
        container = container.parentElement;
      }
    },
    true
  );
}

// ---- Page detection ----

// The content script now loads on ALL of facebook.com (so it survives SPA
// navigation from the homepage into Messenger, which would otherwise never
// inject the script). We only show the CRM UI on the Messenger pages.
function isMessagesPage(): boolean {
  return window.location.hostname.includes('messenger.com')
    || /^\/messages(\/|$)/.test(window.location.pathname);
}

// Whether the CRM launcher/panel should be shown at all: Messenger threads
// (the original use case) plus profile pages, so "add a person" works from
// wherever a profile is being viewed, not just from an open conversation.
function shouldShowLauncher(): boolean {
  return isMessagesPage() || isProfilePage();
}

function removeLauncher() {
  document.getElementById('fb-crm-launcher')?.remove();
  document.getElementById('fb-crm-panel')?.remove();
  panelEl = null;
  panelAnchor = null;
}

// A pinned panel is clamped to the window it was opened in. Re-clamp on resize
// so it can't end up half off screen.
window.addEventListener('resize', () => {
  if (panelAnchor) positionPanelAt(panelAnchor);
});

// ---- Navigation watcher (SPA) ----

function watchNavigation() {
  let lastPath = window.location.pathname;
  console.log('[CRM] watchNavigation started, initial path:', lastPath);
  setInterval(() => {
    const path = window.location.pathname;
    if (path !== lastPath) {
      console.log('[CRM] Navigation detected: ', lastPath, ' -> ', path);
      lastPath = path;
      // Entering Messenger or a profile page from elsewhere in the SPA: build
      // the UI. Leaving both: tear it down so it doesn't linger elsewhere.
      if (shouldShowLauncher()) {
        console.log('[CRM] Navigated to Messenger/profile page, building launcher');
        buildLauncher();
        void refreshLauncherSignals();
        if (isMessagesPage()) scheduleSidebarInject();
      } else {
        console.log('[CRM] Navigated away from Messenger/profile page, removing launcher');
        removeLauncher();
      }
      // Landed on a profile? Try to resolve any imported contact's thread id,
      // and start settling on the new profile's name straight away — the same
      // early read init does, for a page arriving through the SPA instead.
      setTimeout(resolveImportedProfileOnThisPage, 1200);
      if (isProfilePage()) void establishProfileName();

      // Re-render an open panel for the new page (new thread, or a different
      // profile — renderPanel() re-resolves both from scratch).
      if (panelEl && panelEl.style.display !== 'none') {
        currentPanelThreadId = getActiveThreadId();
        // The row this panel was pinned beside belongs to the page we just
        // left; back to the dock.
        resetPanelPosition();
        console.log('[CRM] Re-rendering panel for new page');
        renderPanel();
      }
    }
  }, 800);
}

// ---- Resolve imported contacts' thread ids from their profile page ----
//
// CSV-imported contacts start with a chat URL derived from their profile URL
// (numeric for profile.php?id=N, the vanity username otherwise). When the user
// actually opens such a profile on facebook.com we read the *exact* thread id
// Facebook uses — preferring the numeric fbid — and upgrade the stored contact
// so the bulk messenger targets the canonical /t/<id>/ URL. We only ever touch
// the contact whose stored profile URL matches the page we're on.

function isProfilePage(): boolean {
  if (isMessagesPage()) return false;
  if (!/(^|\.)facebook\.com$/i.test(window.location.hostname.replace(/^www\./i, ''))) return false;
  if (/^\/profile\.php$/i.test(window.location.pathname)) return true;
  const segs = window.location.pathname.split('/').filter(Boolean);
  // facebook.com/<username> — a single path segment that isn't one of FB's own
  // app/section paths (marketplace, groups, watch, settings, …).
  return segs.length === 1 && !RESERVED_FB_PATHS.has(segs[0].toLowerCase());
}

function getProfilePageThreadId(): string | null {
  // profile.php?id=N — exact, straight from the URL.
  if (/^\/profile\.php$/i.test(window.location.pathname)) {
    const id = new URLSearchParams(window.location.search).get('id');
    if (id && /^\d+$/.test(id)) return id;
  }
  // The page's own app deep link → numeric fbid (specific to this profile).
  const meta = document.querySelector<HTMLMetaElement>('meta[property="al:android:url"], meta[property="al:ios:url"]');
  const metaId = meta?.content.match(/fb:\/\/(?:profile|page)\/(\d+)/);
  if (metaId) return metaId[1];
  // The page's embedded data — the only source left on vanity-URL profiles.
  const owner = profileOwnerIdFromHtml(document.documentElement.innerHTML);
  if (owner) return owner;
  // Constrained fallback: a single, unambiguous /messages/t/<id> link.
  const ids = new Set<string>();
  document.querySelectorAll<HTMLAnchorElement>('a[href*="/messages/t/"]').forEach((a) => {
    const id = extractThreadId(a.href);
    if (id) ids.add(id);
  });
  if (ids.size === 1) return [...ids][0];
  // Last resort: the first profile deep link anywhere in the page source.
  const html = document.documentElement.innerHTML.match(/fb:\/\/profile\/(\d+)/);
  return html ? html[1] : null;
}

let lastProfileResolveAt = 0;
async function resolveImportedProfileOnThisPage(): Promise<void> {
  if (!isProfilePage()) return;
  if (Date.now() - lastProfileResolveAt < 2500) return;
  lastProfileResolveAt = Date.now();

  const pageKey = profileKey(window.location.href);
  if (!pageKey) return;
  const threadId = getProfilePageThreadId();
  if (!threadId) return;
  const numeric = /^\d+$/.test(threadId);
  const chatUrl = `https://www.facebook.com/messages/t/${threadId}/`;

  const store = await getStore();
  // Nothing to do unless this page matches a stored contact — checked here so
  // the common case costs no background round trip. The mutation re-derives the
  // same set against the authoritative store before writing. It upgrades a
  // contact when there's no chat URL yet, or when the more reliable numeric id
  // disagrees with an earlier vanity guess.
  const affected = Object.values(store.conversations).filter(
    (conv) => profileKey(conv.profileUrl) === pageKey && (!conv.chatUrl || (numeric && conv.chatUrl !== chatUrl)),
  );
  if (!affected.length) return;
  for (const conv of affected) {
    console.log('[CRM] Resolved imported contact thread id from profile:', conv.participantName, '→', threadId);
  }
  await mutate([{ op: 'resolveProfileThread', profileKey: pageKey, threadId, chatUrl }]);
}

/**
 * Settle on THE name for the profile we are on, once, and remember it.
 *
 * Reading the page at whatever instant we happen to look is what put "Personal
 * details" and "Pinned post" into the CRM as people. Facebook streams a profile
 * in pieces, and the timeline can be there before the header is: an early read
 * sees only page chrome, and chrome that survives cleanName is name-shaped
 * enough to be saved. Blocklisting each label as it turns up is a race we lose
 * one label at a time — the part that generalizes is WHEN we read, not what we
 * reject afterwards.
 *
 * So this does two things a single read can't:
 *   * polls until the page offers a real name at all, rather than accepting
 *     whatever is on screen the moment we asked; and
 *   * requires two consecutive reads, CONFIRM_MS apart, to agree. A name still
 *     standing a beat later came from a settled header, not from markup
 *     Facebook was still swapping out underneath us.
 *
 * Both are about a page that hasn't finished arriving, and both stop mattering
 * the moment we have an answer. Once a name has been established for a profile
 * it IS the name — for the panel, for a save, and for a repair. Looking again
 * later is not a second opinion, it is a worse one: the page only accumulates
 * more name-shaped text as it hydrates (see firstProfileName).
 *
 * Started at page load and after every SPA navigation onto a profile, so the
 * answer is usually already sitting in firstProfileName by the time anything
 * asks. Concurrent callers share one poll rather than racing their own.
 */
let establishInFlight: { key: string; promise: Promise<string | null> } | null = null;

function establishProfileName(timeoutMs = 8_000): Promise<string | null> {
  const key = currentProfileKey();
  if (firstProfileName && firstProfileName.key === key) return Promise.resolve(firstProfileName.name);
  if (establishInFlight && establishInFlight.key === key) return establishInFlight.promise;
  const promise = pollForProfileName(key, timeoutMs);
  establishInFlight = { key, promise };
  return promise;
}

async function pollForProfileName(key: string, timeoutMs: number): Promise<string | null> {
  const CONFIRM_MS = 400;
  const deadline = Date.now() + timeoutMs;
  let previous: string | null = null;
  try {
    for (;;) {
      // Another poll for this same profile confirmed one while we slept —
      // the establishInFlight de-dupe covers same-tick callers, this covers
      // the rest. getProfilePageName's own guess never lands here: it's
      // display-only and deliberately never writes firstProfileName.
      if (firstProfileName && firstProfileName.key === key) return firstProfileName.name;
      // Navigated off this profile mid-poll: whatever is on screen now belongs
      // to somebody else and must never be filed under this key.
      if (currentProfileKey() !== key) return null;

      // Trust only this profile's own header until the deadline is close: the
      // og:title/document.title fallbacks can still be describing the page we
      // navigated FROM, and a stale title holds still across both confirmation
      // reads instead of being caught by them (names.ProfileNameOptions).
      const name = extractProfilePageName(document, { domOnly: Date.now() < deadline - 2_000 });
      if (isUsableProfileName(name) && name === previous) {
        firstProfileName = { key, name };
        return name;
      }
      previous = isUsableProfileName(name) ? name : null;
      if (Date.now() >= deadline) return null;
      await sleep(CONFIRM_MS);
    }
  } finally {
    if (establishInFlight && establishInFlight.key === key) establishInFlight = null;
  }
}

// Repair contacts stored with a name that isn't one — page chrome read before
// the profile header rendered, the 'Unknown' sentinel, or one of the user's own
// tag names scraped off our injected sidebar chips. Any of those sits in the CRM
// until someone edits it by hand, so a contact matching the profile we're on
// gets the real name written over it.
//
// The repair does NOT read the page. It writes the name already established for
// this profile — the same string the panel showed and a save would have written
// — and if there isn't one yet, it does nothing and waits. That restriction is
// the whole point of this pass now: an earlier version re-read the DOM at repair
// time, which meant the correction was taken from a page in a LATER, worse state
// than the capture it was correcting. It is also why this can run off a plain
// interval without being a race against hydration — with no read of its own,
// there is no such thing as running it too early.
//
// One attempt per contact per profile. Either the established name is accepted
// (in which case the name is no longer damaged and the pass has nothing left to
// do) or the mutation refused it against the authoritative store, and repeating
// the same write on a 2.5s timer would not change that answer.
let repairInFlight = false;
const repairAttempted = new Set<string>();

async function repairProfileNameOnThisPage(): Promise<void> {
  if (!isProfilePage() || repairInFlight) return;

  // The established name for this profile, or nothing to repair with.
  const key = currentProfileKey();
  if (!firstProfileName || firstProfileName.key !== key) return;
  const name = firstProfileName.name;

  // getStore is memory-cached, so a pass with nothing to repair — the
  // overwhelming majority — stays cheap.
  const profileUrl = normalizeProfileUrl(window.location.href) || window.location.href;
  const store = await getStore();
  const conv = findConversationForProfile(store, profileUrl);
  // The mutation re-checks all of this against the authoritative store; this is
  // just to avoid a pointless round trip on every pass.
  if (!conv || conv.nameManual || conv.participantName === name) return;
  if (!isDamagedName(conv.participantName, Object.values(store.tags).map((t) => t.name))) return;

  const attemptKey = `${key}::${conv.id}`;
  if (repairAttempted.has(attemptKey)) return;

  repairInFlight = true;
  try {
    repairAttempted.add(attemptKey);
    console.log('[CRM] Repaired contact name from profile page:', conv.participantName, '→', name);
    await mutate([{ op: 'repairName', conversationId: conv.id, name }]);
    if (panelEl && panelEl.style.display !== 'none') await renderPanel();
  } finally {
    repairInFlight = false;
  }
}

// ---- "Open the CRM panel" action step ----
//
// A dashboard press of an action with that step opens the contact's chat in a
// new tab (background OPEN_CRM_PANEL). This tab asks once, as it starts,
// whether it is one of those, and opens the panel if so (panelOpen.ts). It asks
// a second time a little later in case it started before the background had
// recorded the tab. The thread is read once Messenger has routed to it, as the
// launcher does, so the panel shows the contact the chat link led to.
async function claimPanelOpen(): Promise<void> {
  for (const delay of [0, 3000]) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const res = await sendBg<{ open?: boolean }>({ type: 'CLAIM_PANEL_OPEN' });
    if (!res?.open) continue;
    const deadline = Date.now() + 10_000;
    let threadId = getActiveThreadId();
    while (!threadId && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
      threadId = getActiveThreadId();
    }
    if (panelEl && panelEl.style.display !== 'none') return; // already open
    if (threadId) await openPanelForThread(threadId);
    else await togglePanel(); // a profile page: the launcher's own open
    return;
  }
}

// ---- Init ----

function init() {
  console.log('[CRM] Script initializing...');
  console.log('[CRM] document.readyState:', document.readyState);
  console.log('[CRM] Current URL:', window.location.href);
  console.log('[CRM] isMessagesPage():', isMessagesPage());

  startSidebarObserver();
  watchNavigation();
  watchOutgoingMessages();
  watchContactOutbox();

  // Opportunistically resolve imported contacts' thread ids while the user
  // browses profiles. Self-gates to profile pages and self-throttles, so it's
  // cheap to poll. Runs once shortly after load, then periodically.
  setTimeout(resolveImportedProfileOnThisPage, 2000);
  setInterval(resolveImportedProfileOnThisPage, 2500);

  // Settle this profile's name early, before the timeline and the left rail
  // have filled the page with other name-shaped text. Everything that needs a
  // name for this profile then reuses that one answer, so the panel, the save
  // and the repair below cannot disagree about who this is.
  if (isProfilePage()) void establishProfileName();
  setInterval(repairProfileNameOnThisPage, 2500);

  // Finish a legacy-link thread-id resolution that a page load interrupted
  // (see applyPendingThreadResolve). No-op unless a marker is waiting.
  void applyPendingThreadResolve();

  // Read-state observer. The first pass waits for the thread pane to hydrate —
  // a status is the last thing in a conversation to render — and after that it
  // is a timer that usually finds nothing new to say. See sweepReadStates.
  setTimeout(() => { void sweepReadStates(); }, 6000);
  setInterval(() => { void sweepReadStates(); }, READ_STATE_SWEEP_MS);

  if (shouldShowLauncher()) {
    console.log('[CRM] On Messenger/profile page, building launcher...');
    buildLauncher();
    console.log('[CRM] Launcher button element:', document.getElementById('fb-crm-launcher'));
    void claimPanelOpen();
    // First injection once the sidebar has had a moment to render (Messenger only).
    if (isMessagesPage()) {
      setTimeout(injectSidebarTags, 1500);
      // Read-only report on how rows line up with the CRM. Late enough that the
      // list has hydrated and the store has loaded.
      setTimeout(() => { void diagnoseSidebarMatching(); }, 5000);
    }
  } else {
    console.log('[CRM] NOT on Messenger/profile page, skipping launcher');
  }

  // Safety net: every 2s, if we're on a Messenger or profile page, make sure
  // the launcher still exists (Facebook's React re-renders can remove our
  // nodes) and re-run sidebar injection. Facebook lazy-loads conversations via
  // AJAX as you scroll and the MutationObserver can miss bursts on a
  // constantly-mutating page. Both operations are idempotent and cheap.
  setInterval(() => {
    if (shouldShowLauncher()) {
      buildLauncher();      // no-op if it already exists; self-heals if removed
      void refreshLauncherSignals();
      if (!document.getElementById('fb-crm-launcher')) {
        // Only worth saying when something is actually wrong — the routine
        // "still there, injecting" chatter every 2s just buries real messages.
        console.warn('[CRM] Launcher button not found after buildLauncher() call!');
      }
    }
    // Injection is a separate question from the launcher. The chat dropdown
    // puts conversation rows on pages that get no launcher at all, and on a
    // profile page (which does get one) isMessagesPage() is false — so keying
    // this off either of those left the dropdown's rows bare. Ask about the
    // rows instead. The URL test comes first so Messenger never pays for the
    // DOM scan.
    if (isMessagesPage() || hasConversationRows()) injectSidebarTags();
  }, 2000);

  // Re-inject on scroll too, so freshly lazy-loaded rows get chips immediately
  // rather than waiting for the next interval tick. Capture phase catches
  // scrolls inside Facebook's inner scroll containers.
  let scrollThrottle = 0;
  document.addEventListener(
    'scroll',
    () => {
      // Throttle FIRST, so the row check below runs at most a few times a
      // second no matter how fast the page is scrolling.
      const now = Date.now();
      if (now - scrollThrottle < 300) return;
      scrollThrottle = now;
      // Same reasoning as the interval above: the chat dropdown is a scrollable
      // conversation list that isn't on a Messenger URL.
      if (!isMessagesPage() && !hasConversationRows()) return;
      scheduleSidebarInject();
    },
    true
  );
}

// ---- Automated bulk messaging (driven by the background service worker) ----
//
// The background worker owns the campaign queue and the human-like pacing
// (random 2-4 min gaps, 30-45 min batch pauses). For each recipient it
// navigates a tab to the chat and asks THIS content script to actually type
// and send the message, then to VALIDATE that it really went out before the
// recipient is marked "sent". Every step is logged so a failed send carries
// enough diagnostics to figure out what broke.

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Count non-overlapping occurrences of needle in haystack.
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let i = 0;
  while ((i = haystack.indexOf(needle, i)) !== -1) {
    count++;
    i += needle.length;
  }
  return count;
}

// Poll `fn` until it returns truthy or we time out. Returns the truthy value
// or null. Used instead of fixed sleeps so we react as soon as Facebook's UI
// settles (it lazy-renders, so timings vary).
async function pollFor<T>(fn: () => T, timeoutMs: number, intervalMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const v = fn();
      if (v) return v;
    } catch { /* keep polling */ }
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

// Locate the message composer for the open thread. The composer is a
// contenteditable textbox inside [role="main"]; the sidebar search box is a
// plain <input>, so this never grabs it.
function findComposer(): HTMLElement | null {
  const main = document.querySelector('[role="main"]') || document;
  const candidates = main.querySelectorAll<HTMLElement>(
    '[contenteditable="true"][role="textbox"], [contenteditable="true"]'
  );
  for (const el of candidates) {
    if (isMessageComposer(el) && el.offsetParent !== null) return el;
  }
  return null;
}

// ---- Recovery when the composer never appears ----
//
// Three reasons a thread page can render without a composer, in the order we
// check them: a stale link showing an interstitial, a recipient who can't be
// messaged, or something we can't explain.

// Facebook answers old/legacy Messenger links (the vanity-handle URLs that CSV
// imports produce, links that have since been re-keyed, e2ee upgrades) with a
// short confirmation page carrying a single "Continue" button instead of the
// conversation — and the URL still holds the un-resolved id. Clicking through
// loads the real thread, and with it the canonical numeric thread id.
const CONTINUE_LABELS = ['continue', 'continue to messenger', 'open in messenger'];

function findContinueButton(): HTMLElement | null {
  const root = document.querySelector('[role="main"]') || document.body;
  if (!root) return null;
  for (const el of root.querySelectorAll<HTMLElement>('[role="button"], button, a')) {
    if (el.offsetParent === null) continue; // not visible
    const label = (el.innerText || el.textContent || '').trim().toLowerCase();
    // Whole-label match only. Substring matching would happily hit an ancestor
    // that wraps the entire page and click something arbitrary.
    if (CONTINUE_LABELS.includes(label)) return el;
  }
  return null;
}

// Facebook renders an explanatory notice where the composer would be when the
// recipient can't be reached — they blocked us, deactivated the account, or
// restrict who may message them. The exact wording varies ("X isn't available
// on Messenger", "You can't message this account"), so match on the shapes
// rather than one fixed string.
const UNAVAILABLE_PATTERNS: RegExp[] = [
  /(?:is|isn['’]t|are|aren['’]t|not)\s+available\s+on\s+messenger/i,
  /person\s+(?:is|isn['’]t)\s+(?:un)?available/i,
  /you\s+can['’]?t\s+(?:message|reply\s+to)\s+this\s+(?:account|person|conversation)/i,
  /can['’]?t\s+reply\s+to\s+this\s+conversation/i,
  /you\s+can\s+no\s+longer\s+(?:message|reply)/i,
];

// Returns Facebook's own sentence when one of the notices is on screen, so the
// campaign log and dashboard show their wording rather than our regex. Matching
// is done per element and the *smallest* match wins: slicing a sentence out of
// the whole pane's innerText drags in whatever unrelated text happens to sit
// next to it (sidebar entries, headers), since these notices carry no reliable
// punctuation to cut on.
function detectUnavailableNotice(): string | null {
  const root = (document.querySelector('[role="main"]') || document.body) as HTMLElement | null;
  if (!root) return null;
  const matches = (s: string) => UNAVAILABLE_PATTERNS.some((re) => re.test(s));
  if (!matches(normalizeText(root.innerText || ''))) return null; // fast path: nothing on the page

  let best: string | null = null;
  for (const el of root.querySelectorAll<HTMLElement>('span, div, p, h1, h2, h3')) {
    const text = normalizeText(el.textContent || '');
    if (text.length === 0 || text.length > 200) continue;
    if (!matches(text)) continue;
    if (best === null || text.length < best.length) best = text;
  }
  return best ? best.slice(0, 160) : 'This person is not available on Messenger';
}

// The saved thread id we were asked to send to may be a legacy one that
// Facebook resolves to a different canonical id. Remember that mapping so the
// mismatch guard doesn't abort the next send to this contact.
async function getResolvedThreadId(threadId: string): Promise<string | null> {
  try {
    const store = await getStore();
    return store.conversations[threadId]?.resolvedThreadId || null;
  } catch {
    return null;
  }
}

// Persist the canonical thread id we landed on after the Continue interstitial,
// and point the contact's chat URL straight at it so the next send skips the
// interstitial entirely. The store key stays as the originally captured id —
// re-keying would orphan every campaign recipient that references it.
//
// `e2ee` must say which route the id was seen on. Leaving it to the mutation's
// default writes the classic /messages/t/ route, and an encrypted thread's id
// on that route is an empty shell that rejects every send (see threadUrl.ts).
async function saveResolvedThreadId(requestedThreadId: string, resolvedThreadId: string, e2ee: boolean): Promise<boolean> {
  if (!resolvedThreadId || resolvedThreadId === requestedThreadId) return false;
  const store = await getStore();
  const conv = store.conversations[requestedThreadId];
  if (!conv) return false;
  const chatUrl = threadChatUrl(resolvedThreadId, e2ee);
  if (conv.resolvedThreadId === resolvedThreadId && conv.chatUrl === chatUrl) return true; // already recorded
  await mutate([
    { op: 'setResolvedThread', conversationId: requestedThreadId, threadId: resolvedThreadId, chatUrl },
  ]);
  return true;
}

// Clicking Continue often triggers a full page load rather than an SPA
// transition, which tears this content script down mid-send — so the resolved
// id can't be saved by the code that did the clicking. A marker written
// *before* the click lets the next script instance finish the job: if we come
// back up on a real conversation under a different id, that's the resolution
// we were after.
const PENDING_RESOLVE_KEY = 'facebook_crm_pending_thread_resolve';
const PENDING_RESOLVE_TTL_MS = 120_000;

interface PendingResolve { threadId: string; at: number }

function readPendingResolve(): Promise<PendingResolve | null> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(PENDING_RESOLVE_KEY, (res) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        const v = res?.[PENDING_RESOLVE_KEY] as PendingResolve | undefined;
        resolve(v && typeof v.threadId === 'string' && typeof v.at === 'number' ? v : null);
      });
    } catch { resolve(null); }
  });
}

function writePendingResolve(v: PendingResolve | null): Promise<void> {
  return new Promise((resolve) => {
    try {
      if (v) chrome.storage.local.set({ [PENDING_RESOLVE_KEY]: v }, () => { void chrome.runtime.lastError; resolve(); });
      else chrome.storage.local.remove(PENDING_RESOLVE_KEY, () => { void chrome.runtime.lastError; resolve(); });
    } catch { resolve(); }
  });
}

// Run on load: finish a thread-id resolution that a page reload interrupted.
async function applyPendingThreadResolve(): Promise<void> {
  const pending = await readPendingResolve();
  if (!pending) return;
  if (Date.now() - pending.at > PENDING_RESOLVE_TTL_MS) { await writePendingResolve(null); return; }
  if (!isMessagesPage()) return; // wrong page; the marker expires on its own

  // Only trust the URL once a real conversation has rendered — otherwise we
  // could record the id of the very interstitial we just clicked through.
  const composer = await pollFor(() => findComposer(), 15_000, 400);
  if (!composer) return; // leave the marker; a later load may still resolve it

  const active = getActiveThreadId();
  if (active && active !== pending.threadId) {
    const saved = await saveResolvedThreadId(pending.threadId, active, isE2eeThreadUrl(window.location.pathname));
    console.log('[CRM] Resolved legacy thread id after Continue:', pending.threadId, '→', active, 'saved:', saved);
  }
  await writePendingResolve(null);
}

function composerText(composer: HTMLElement): string {
  return normalizeText(composer.innerText || composer.textContent || '');
}

// Truncated DOM snapshot for diagnosing whether a line break actually made it
// in as a structural element (<br>/<div> boundary) or the insertion collapsed
// everything into one run of text — logged so future failures are diagnosable
// from the log alone instead of guessing.
function composerHtmlSnippet(composer: HTMLElement): string {
  const html = composer.innerHTML || '';
  return html.length > 400 ? html.slice(0, 400) + '…' : html;
}

// Simulate the user pressing Enter to send. Facebook listens on keydown, but
// we fire the full sequence for safety.
function pressEnter(target: HTMLElement): void {
  for (const type of ['keydown', 'keypress', 'keyup'] as const) {
    const ev = new KeyboardEvent(type, {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
      bubbles: true, cancelable: true,
    });
    target.dispatchEvent(ev);
  }
}

// Simulate Shift+Enter — Messenger's own keydown handler inserts a soft line
// break for this (same reason plain Enter triggers send: the editor reacts to
// the dispatched keydown, it doesn't rely on native contenteditable behavior).
// A raw "\n" character passed straight through execCommand('insertText') gets
// silently dropped by Messenger's editor, so line breaks must be created this
// way rather than embedded in the inserted string.
function pressShiftEnter(target: HTMLElement): void {
  for (const type of ['keydown', 'keypress', 'keyup'] as const) {
    const ev = new KeyboardEvent(type, {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
      shiftKey: true, bubbles: true, cancelable: true,
    });
    target.dispatchEvent(ev);
  }
}

// Type a (possibly multi-line) message into the composer, inserting each line
// via execCommand and creating real line breaks with Shift+Enter in between.
async function typeMessage(composer: HTMLElement, message: string): Promise<boolean> {
  const lines = message.split('\n');
  let allInserted = true;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) {
      // A synthetic (untrusted) Shift+Enter keydown doesn't trigger the
      // browser's native "insert line break" default action, so it's not
      // enough on its own. insertLineBreak/insertParagraph are scripted
      // execCommands — like insertText, they run regardless of event trust
      // and fire the beforeinput/input events Messenger's editor reacts to.
      let broke = false;
      try { broke = document.execCommand('insertLineBreak', false); } catch { /* ignore */ }
      if (!broke) {
        try { broke = document.execCommand('insertParagraph', false); } catch { /* ignore */ }
      }
      if (!broke) {
        try { broke = document.execCommand('insertHTML', false, '<br>'); } catch { /* ignore */ }
      }
      if (!broke) pressShiftEnter(composer);
      await sleep(30);
    }
    if (lines[i].length === 0) continue;
    try {
      if (!document.execCommand('insertText', false, lines[i])) allInserted = false;
    } catch {
      allInserted = false;
    }
  }
  return allInserted;
}

// Insert text via a synthetic paste. Pasting multi-line clipboard content
// (addresses, signatures, etc.) is a code path every rich-text editor has to
// handle correctly regardless of how it wires up keyboard shortcuts, so it's
// far more likely than execCommand/keydown tricks to preserve line breaks —
// both of those turned out to still silently drop embedded "\n" characters.
function dispatchPaste(composer: HTMLElement, text: string): boolean {
  try {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    const before = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    composer.dispatchEvent(before);
    return true;
  } catch {
    return false;
  }
}

// Temporarily block getUserMedia({audio:...}) so nothing can start an actual
// mic recording during the send window. Belt-and-suspenders: we no longer
// click any on-screen button to retry a send (see performAutomatedSend step
// 6 — clicking was how the voice-note button used to get triggered, since
// Messenger swaps a mic control into the exact same toolbar slot as Send
// when it considers the composer empty), but this guarantees no audio is
// ever captured even if some other path reaches that control.
function blockMicAccess(): () => void {
  const md = navigator.mediaDevices as (MediaDevices & { getUserMedia?: typeof navigator.mediaDevices.getUserMedia }) | undefined;
  if (!md || typeof md.getUserMedia !== 'function') return () => { /* nothing to restore */ };
  const original = md.getUserMedia.bind(md);
  md.getUserMedia = (constraints?: MediaStreamConstraints) => {
    if (constraints && constraints.audio) {
      return Promise.reject(new DOMException('Blocked during automated send', 'NotAllowedError'));
    }
    return original(constraints);
  };
  return () => { md.getUserMedia = original; };
}

// ---- Delivery status of a message we just sent ----
//
// A bubble appearing in the thread is NOT proof the message went out. When a
// conversation's encrypted (e2ee) route no longer resolves — a saved thread URL
// Messenger has since re-keyed, which is what started all this — Facebook still
// renders the bubble AND still clears the composer, then prints a small
// "Couldn't send" under it. Our old confirmation (composer cleared + bubble
// present) is satisfied by exactly that failure, which is why undelivered
// messages were being recorded as sent. So after the bubble shows up we read
// the status line Facebook attaches to it and only accept an explicit "Sent".

type DeliveryStatus = 'sent' | 'failed' | 'pending' | 'unknown';

// The status vocabularies themselves live in messageStatus.ts, next to the
// read-receipt reader that shares them. Failures are checked first here:
// several of them contain the word "sent" ("Not sent") and would otherwise
// land in the success bucket.

// What we actually search the DOM for. A bubble does not always contain the
// whole message: Messenger truncates long ones behind a "See more", and the
// chat drawer is narrow enough to hit that routinely — which is why a drawer
// send could go out and still fail to confirm. A distinctive prefix is present
// either way, and is still far too specific to collide with anything else in
// the conversation.
const MESSAGE_PROBE_LEN = 60;

function messageProbe(target: string): string {
  return target.length > MESSAGE_PROBE_LEN ? target.slice(0, MESSAGE_PROBE_LEN) : target;
}

// Every separately-labelled piece of text attached to `el`, with the message
// itself removed so words in the message body can never be read as a status.
// aria-labels count because Messenger renders "Sent"/"Seen" as icons whose only
// text is an accessible label.
function statusFragments(el: HTMLElement, target: string): string[] {
  const out: string[] = [];
  const probe = messageProbe(target);
  const push = (raw: string) => {
    for (const piece of (raw || '').split(/[\n\r·•|]+/)) {
      const s = normalizeText(target ? piece.split(target).join(' ') : piece);
      if (!s) continue;
      // A truncated copy survives the strip above, and left in it would blow
      // the size cap in statusForMessageNode before the status is ever reached.
      if (probe && s.includes(probe)) continue;
      out.push(s);
    }
  };
  // innerText keeps the line structure that separates a status from the bubble;
  // textContent is the fallback for elements that aren't laid out.
  push(el.innerText || el.textContent || '');
  const own = el.getAttribute('aria-label');
  if (own) push(own);
  el.querySelectorAll('[aria-label]').forEach((n) => {
    const l = n.getAttribute('aria-label');
    if (l) push(l);
  });
  // alt text, because a message that has ALREADY been read carries no status
  // text at all — just the reader's avatar, an <img alt="Seen by <name> at
  // <time>">. Without this, re-checking an old delivered message reads
  // 'unknown', and the recovery path's 'sent-only' guard would send it twice.
  // Long alts are dropped: attachment descriptions are the only other alt in a
  // thread, and they'd blow the size cap in statusForMessageNode before a real
  // status was reached.
  const pushAlt = (raw: string | null) => {
    if (raw && normalizeText(raw).length <= ALT_FRAGMENT_MAX) push(raw);
  };
  pushAlt(el.getAttribute('alt'));
  el.querySelectorAll('[alt]').forEach((n) => pushAlt(n.getAttribute('alt')));
  return out;
}

// The innermost elements holding this message — i.e. the message bubbles.
// Ancestors all "contain" the text too, so anything with a matching descendant
// is dropped, and anything inside a contenteditable is skipped so text sitting
// in the composer is never counted as a sent bubble. That exclusion is what
// makes this usable as the send confirmation itself.
function findMessageNodes(scope: HTMLElement, target: string): HTMLElement[] {
  if (!target) return [];
  const probe = messageProbe(target);
  const hits: HTMLElement[] = [];
  for (const el of scope.querySelectorAll<HTMLElement>('div, span, p')) {
    // Cheap length gate first: this runs over the whole thread pane on a poll,
    // and normalizing every container's text would dominate the cost.
    const raw = el.textContent || '';
    if (raw.length < probe.length || raw.length > target.length * 1.5 + 200) continue;
    const t = normalizeText(raw);
    if (!t.includes(probe)) continue;
    if (t.length > target.length + 60) continue; // a container, not the bubble
    if (el.closest('[contenteditable="true"]')) continue;
    hits.push(el);
  }
  return hits.filter((el) => !hits.some((other) => other !== el && el.contains(other)));
}

// How far above the text a bubble's status can sit. Was 8, which is too short
// for an e2ee bubble carrying a link: measured live 2026-10-18, its "Seen by"
// receipt was 11 levels up. Every such send then read 'unknown', and recovery
// sent the message again through the drawer — Meghan Richey got it twice.
const STATUS_WALK_MAX = 16;

// Each message row carries one "Message actions" toolbar, present in the DOM
// without hovering. An element holding two of them spans two messages, and
// anything read from it may be the other message's status.
function spansSeveralMessages(el: HTMLElement): boolean {
  return el.querySelectorAll('[aria-label="Message actions"]').length > 1;
}

// Walk out from a bubble looking for its status. The first status found wins
// and we stop: climbing further would eventually reach a container holding the
// NEXT message's status and read that instead. The size cap and the row check
// are what keep the longer walk from doing exactly that.
function statusForMessageNode(node: HTMLElement, target: string, scope: HTMLElement): DeliveryStatus {
  let el: HTMLElement | null = node;
  for (let i = 0; i < STATUS_WALK_MAX && el; i++) {
    if (spansSeveralMessages(el)) break;
    const fragments = statusFragments(el, target);
    const total = fragments.reduce((n, f) => n + f.length, 0);
    if (total > 300) break; // dragging in neighbouring messages — stop
    if (fragments.some((f) => DELIVERY_FAILED_PATTERNS.some((re) => re.test(f)))) return 'failed';
    if (fragments.some((f) => DELIVERY_SENT_PATTERNS.some((re) => re.test(f)))) return 'sent';
    if (fragments.some((f) => DELIVERY_PENDING_PATTERNS.some((re) => re.test(f)))) return 'pending';
    if (el === scope) break;
    el = el.parentElement;
  }
  return 'unknown';
}

// Facebook's own words next to the newest copy of the message, for the log.
// 'failed' is a pattern match; this is what the pattern matched against, which
// is the only clue to WHY ("couldn't send" alone, or a reason after it).
function deliveryStatusDetail(scope: HTMLElement, target: string): string {
  const nodes = findMessageNodes(scope, target);
  let el: HTMLElement | null = nodes[nodes.length - 1] || null;
  const seen: string[] = [];
  for (let i = 0; i < STATUS_WALK_MAX && el && !spansSeveralMessages(el); i++) {
    for (const f of statusFragments(el, target)) if (!seen.includes(f)) seen.push(f);
    if (seen.join(' | ').length > 300 || el === scope) break;
    el = el.parentElement;
  }
  return seen.join(' | ').slice(0, 300);
}

function deliveryStatuses(scope: HTMLElement, target: string): DeliveryStatus[] {
  return findMessageNodes(scope, target).map((n) => statusForMessageNode(n, target, scope));
}

// Status of the LAST copy of the message in the thread — the one we just sent.
// Polls until it settles on a terminal value, since Messenger shows "Sending…"
// first and only then resolves to Sent or Couldn't send.
// See the measurement where this is used. The background's send port allows
// SEND_PORT_TIMEOUT_MS for the whole send, which has to cover this too.
const DELIVERY_STATUS_TIMEOUT_MS = 60_000;

// How long a "Facebook user" header may take to turn into the contact's name
// before we believe the thread really is a placeholder. A genuine placeholder
// never changes (it still read "Loading..." after 15s, measured 2026-10-28).
const PLACEHOLDER_SETTLE_MS = 10_000;

async function pollDeliveryStatus(paneOf: () => HTMLElement, target: string, timeoutMs: number): Promise<DeliveryStatus> {
  const terminal = await pollFor(() => {
    const all = deliveryStatuses(paneOf(), target);
    const last = all[all.length - 1];
    return last === 'sent' || last === 'failed' ? last : null;
  }, timeoutMs, 500);
  if (terminal) return terminal;
  const all = deliveryStatuses(paneOf(), target);
  return all.length ? all[all.length - 1] : 'unknown';
}

// Is a copy of this message already sitting in this thread, delivered? Used
// only on the recovery path: a re-keyed thread id can resolve back to the very
// same conversation, so without this check a retry would deliver the message
// twice. The failed bubble from the attempt we're recovering from is sitting
// right there, which is why it never counts.
//
// How much a copy of *unknown* status counts depends on what the failed attempt
// saw, because that tells us whether status reading works here at all:
//
//   'sent-only'  — the first attempt read an explicit "Couldn't send", so our
//                  status reading is working and the message demonstrably did
//                  not go out. Only an explicit "Sent" copy blocks the retry;
//                  anything vaguer would be the same false success all over.
//   'not-failed' — the first attempt couldn't read a status at all, so we can't
//                  tell a delivered copy from an unreadable one. Here the worse
//                  outcome is messaging someone twice, so any copy that isn't
//                  marked failed blocks the retry.
type DupGuard = 'sent-only' | 'not-failed';

function hasDeliveredCopy(scope: HTMLElement, target: string, guard: DupGuard): boolean {
  const all = deliveryStatuses(scope, target);
  return guard === 'sent-only' ? all.some((s) => s === 'sent') : all.some((s) => s !== 'failed');
}

// ---- Has the last thing we sent been read? ----
//
// See messageStatus.ts: readStateOfLastOutgoing does the reading, and the
// comment there explains why the answer arrives as an avatar rather than a
// word. The gate that uses it is in typeSendAndConfirm below.

// How long that gate waits for the thread to say anything about its last
// outgoing message before giving up and calling the state unknown.
const READ_STATE_TIMEOUT_MS = 4000;

// ---- Recording read state onto the contacts themselves ----
//
// The gate above answers the question for one thread at the moment of a send.
// This does the same reading as the user browses, so the CRM can say whether
// someone has opened your last message without a campaign having to discover
// it one refusal at a time.
//
// It is a passive observer, and everything below follows from that being the
// whole point:
//
//   * It reads only what is ALREADY on screen and never opens a conversation.
//     Opening one marks it read on the user's own account — it clears their
//     unread badge and tells the other person you've seen their message. A
//     background job with side effects on somebody's inbox is not one.
//   * The open thread and any chat drawer are read in full, so they can report
//     'read' or 'unread'.
//   * A sidebar row can report 'responded', and its absence means nothing —
//     see hasUnreadMessage. It is checked for a receipt too, but in practice
//     the conversation list does not render one (measured: zero across 80+
//     rows — see hasReadReceipt), so 'read' effectively only ever comes from
//     an open pane or a drawer.
//   * Nothing is reported twice: each thread's last reported answer is kept
//     here, so a tab sitting on an unchanged screen sends no messages at all.
const READ_STATE_SWEEP_MS = 20_000;
const reportedReadState = new Map<string, ReadState>();

/** What one look at a batch of conversation rows turned up. */
interface RowHarvest {
  /** Only threads a row said something about. See noteState — no 'unknown'. */
  states: Map<string, ReadState>;
  /**
   * Every thread whose row was looked at, whether or not it answered. This is
   * how the scan tells "we saw them and Messenger showed nothing" apart from
   * "we never got to them" — two very different things to report.
   */
  seenThreadIds: Set<string>;
}

/**
 * Read every conversation row under `root`.
 *
 * The single place the CRM turns a sidebar row into a read state, shared by the
 * passive sweep and the on-demand scan (scanReadStates). Two copies of this
 * would be two answers to one DOM question the first time either was touched —
 * the same reason sidebarTargets.ts exists.
 *
 * `activeThreadId` is the conversation currently open, which is never reported
 * as 'responded': Messenger clears the unread marker a beat AFTER the thread is
 * opened, and in that gap the open pane and its own row disagree. The pane is
 * right. Reporting 'responded' there would put a "they replied, go look" marker
 * on the one thread that plainly doesn't need it, and it would flip back on the
 * next pass — a write, a sync and a Drive upload for a state that lasted two
 * seconds.
 */
function harvestRows(root: ParentNode, activeThreadId: string | null): RowHarvest {
  const states = new Map<string, ReadState>();
  const seenThreadIds = new Set<string>();

  for (const row of Array.from(root.querySelectorAll<HTMLElement>('[role="row"]'))) {
    const link = row.querySelector<HTMLAnchorElement>('a[href*="/t/"]');
    if (!link) continue;
    const threadId = extractThreadId(link.href);
    if (!threadId) continue;
    seenThreadIds.add(threadId);
    if (threadId !== activeThreadId && hasUnreadMessage(row)) {
      noteState(states, threadId, 'responded');
    } else if (hasReadReceipt(row)) {
      noteState(states, threadId, 'read');
    }
  }

  return { states, seenThreadIds };
}

function collectReadStateObservations(at: number): ReadStateObservation[] {
  const seen = new Map<string, ReadState>();
  const note = (threadId: string | null | undefined, state: ReadState) => { noteState(seen, threadId, state); };

  // The thread the user is looking at. Its sidebar row is ignored (see
  // harvestRows): the open pane itself is the better witness. threadTurnState
  // asks whose message is last BEFORE looking at receipts — their reply at the
  // bottom means 'responded' (needs response) even once you've opened it,
  // rather than the "Seen" on your earlier message reading as 'read'.
  const activeThreadId = isMessagesPage() ? getActiveThreadId() : null;

  if (isMessagesPage()) {
    const main = document.querySelector<HTMLElement>('[role="main"]');
    if (main) note(activeThreadId, threadTurnState(main));
  }

  for (const composer of findDrawerComposers()) {
    const scope = drawerScope(composer);
    const ids = drawerIdentity(scope).threadIds;
    // Only a drawer that names exactly one thread. An ambiguous one would
    // attribute one conversation's receipt to somebody else.
    if (ids.length !== 1) continue;
    note(ids[0], threadTurnState(scope));
  }

  for (const [threadId, state] of harvestRows(document, activeThreadId).states) note(threadId, state);

  const out: ReadStateObservation[] = [];
  for (const [threadId, state] of seen) {
    if (reportedReadState.get(threadId) !== state) out.push({ threadId, state, at });
  }
  return out;
}

/**
 * One pass of the observer. Safe to call as often as you like: it reads the
 * DOM, drops everything it has already said, and returns without a message
 * when there is nothing new — which is the normal outcome.
 */
async function sweepReadStates(): Promise<void> {
  if (!isMessagesPage() && !isProfilePage()) return;
  const observations = collectReadStateObservations(Date.now());
  if (!observations.length) return;
  // Recorded BEFORE the round trip, or a second tick during a slow one would
  // send the same batch again.
  for (const ob of observations) reportedReadState.set(ob.threadId, ob.state);
  try {
    await mutate([{ op: 'observeReadStates', observations }]);
  } catch (e) {
    // Nothing here is worth retrying or telling the user about: the next pass
    // re-reads the same DOM and says the same thing. Forget the batch so it
    // can, and leave the contact alone until then.
    for (const ob of observations) reportedReadState.delete(ob.threadId);
    console.info('[CRM] read-state sweep not recorded (harmless, will retry):', e);
  }
}

/**
 * Report what we know about ONE thread right now, out of band from the sweep.
 * Used straight after a send: the message we just delivered is by definition
 * unread, and waiting up to a sweep interval to say so would leave the CRM
 * showing the previous message's receipt as if it were this one's.
 */
function noteReadState(threadId: string | null | undefined, state: ReadState): void {
  if (!threadId || state === 'unknown') return;
  if (reportedReadState.get(threadId) === state) return;
  reportedReadState.set(threadId, state);
  void mutate([{ op: 'observeReadStates', observations: [{ threadId, state, at: Date.now() }] }])
    .catch(() => { reportedReadState.delete(threadId); });
}

// ---- Checking a whole selection at once, on demand ----
//
// Everything above is a bystander: it reports what the user's own browsing
// happened to put on screen. This is asked a question — "of these 300 people,
// who has read my message?" — about contacts who may not have been scrolled
// past in months.
//
// It answers WITHOUT OPENING ANYTHING, and that is the whole design rather
// than a nicety. Opening a conversation marks it read on the user's own
// account: it clears their unread badge, tells the other person you've seen
// their message, and destroys the very 'responded' flag the scan exists to
// report. So this drives Messenger's conversation LIST, which renders both
// answers on its rows and costs nothing to look at — the same rows the passive
// sweep reads, via the same harvestRows.
//
// What it CANNOT do follows from the same choice, and the report says so
// rather than papering over it: the list is ordered by recency, so a contact
// far enough down may not be reached within the budget, and a row Messenger
// renders no receipt on has told us nothing. Neither is evidence, and neither
// is written. See ScanReport for the three buckets.

/** Give up on a scan after this long, however much is left. */
const READ_SCAN_MAX_MS = 5 * 60_000;
/** How long to wait for a scroll to bring in more rows before trying again. */
const READ_SCAN_ROW_WAIT_MS = 1200;
/**
 * How long to wait for the next page once the list is at its bottom. Facebook
 * fetches the next page only then, and the fetch can take far longer than a
 * mid-list scroll: measured live 2026-10-31, a foreground walk of the Unread
 * list ended at 91 of 94 on a single slow fetch, and the automation runs in a
 * background window where timers and requests are throttled — it gave up at 52.
 */
const READ_SCAN_BOTTOM_WAIT_MS = 6000;
/** Consecutive scrolls that add nothing before the list is called exhausted. */
const READ_SCAN_STALL_LIMIT = 3;

/** Set by CRM_CANCEL_READ_SCAN so a running scan can be stopped mid-scroll. */
let readScanCancelled = false;

/**
 * Open Facebook's chat dropdown — the conversation list from the top-bar
 * Messenger icon, over the ordinary feed.
 *
 * This is where the scan runs, and the reason is the whole point of the
 * feature. BOTH of Messenger's own list URLs auto-select a conversation:
 * loading `messenger.com/` redirects to `/t/<most recent thread>`, and
 * `facebook.com/messages/` does the same. Either one would mark that thread
 * read on the user's account on every single scan — clearing their unread
 * badge, telling the other person they'd looked, and destroying exactly the
 * 'responded' flag the scan exists to report. Confirmed against the live site,
 * both hosts.
 *
 * The dropdown has no such behaviour: it renders the same conversation rows,
 * with the same unread markers, over whatever page is already loaded, and
 * opens nothing. sidebarTargets.ts already treats it as a first-class list
 * surface for the same reason.
 *
 * Returns once rows are on screen, or gives up quietly — a caller that finds no
 * rows reports an empty scan, which is honest, rather than an error.
 */
async function openChatDropdown(): Promise<boolean> {
  // Brand name rather than a translated word, so this survives a non-English
  // UI far better than most label matching in here. Several elements can carry
  // it (the toolbar icon and its inner button), so each is tried in turn.
  const buttons = Array.from(
    document.querySelectorAll<HTMLElement>('[role="button"][aria-label]')
  ).filter((b) => /^messenger$/i.test((b.getAttribute('aria-label') || '').trim()));

  for (const button of buttons) {
    if (readScanCancelled) break;
    try { button.click(); } catch { continue; }
    if (await pollFor(() => readScanCancelled || hasConversationListRows(), 4_000, 250)) break;
  }
  return hasConversationListRows();
}

/**
 * Messenger's own list filters — the "All / Unread / Groups / Communities" tabs
 * at the top of both the chat dropdown and the Messenger page.
 *
 * The Unread tab is the single most valuable thing on either surface for this
 * CRM, and we were ignoring it. Measured live on 2026-09-17: the dropdown's All
 * list renders about 16 conversations and does NOT paginate — it ends in "See
 * all in Messenger" — so no amount of scrolling reaches further, and a scan for
 * unread threads could never see past the most recent handful. Selecting Unread
 * asks Facebook to do the filtering and listed 29-30 conversations instead, all
 * of them unread.
 *
 * Matched on the label's START rather than its whole text: the tab's accessible
 * name carries a state suffix on some layouts ("AllHas new content").
 */
type ChatFilter = 'all' | 'unread';

async function selectChatFilter(filter: ChatFilter): Promise<boolean> {
  const want = filter === 'unread' ? /^unread\b/i : /^all\b/i;
  const tabs = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]'))
    .filter((t) => want.test(normalizeText(t.getAttribute('aria-label') || t.textContent || '')));
  if (!tabs.length) return false;

  for (const tab of tabs) {
    if (readScanCancelled) return false;
    if (tab.getAttribute('aria-selected') === 'true') return true;
    // Switching tabs throws the whole list away, scroll container included, and
    // builds a new one. Measured live 2026-09-19: the old container is detached
    // within 850ms of the click. Waiting only for "rows exist" was satisfied at
    // once by the OLD rows, so the walk latched onto a list that was about to
    // be discarded, scrolled a dead element, stalled, and gave up after one
    // screenful — about 19 conversations out of 45 unread. So wait for the old
    // list to actually go, and then for the new one to arrive.
    const before = firstRowLink();
    try { tab.click(); } catch { continue; }
    if (before) await pollFor(() => readScanCancelled || !before.isConnected, 4_000, 150);
    if (await pollFor(() => readScanCancelled || (hasConversationListRows() && firstRowLink()), 4_000, 250)) {
      if (readScanCancelled) return false;
      await sleep(600); // let the first screenful settle before harvesting
      return true;
    }
  }
  return false;
}

/**
 * A link that is really a conversation row, to climb from.
 *
 * NOT `a[href*="/t/"]`, which is what this used to be and was wrong: the FIRST
 * such link in the document is Messenger's "Skip to messages" accessibility
 * skip-link, which points at a thread but sits in the page header, nowhere near
 * the list. Climbing from it found no scroll container at all, so the scan
 * harvested one screen and stopped. Confirmed against the live page — the
 * skip-link's href even carries `?focus_target=1`.
 */
function firstRowLink(root: ParentNode = document): HTMLAnchorElement | null {
  return root.querySelector<HTMLAnchorElement>('[role="row"] a[href*="/t/"]');
}

/**
 * The element that actually scrolls the conversation list.
 *
 * Found by climbing from a row rather than by selector: Facebook's class names
 * are generated and its list is several divs deep in a layout that has been
 * rearranged more than once. The scroll container is whatever ancestor
 * overflows, which is a structural fact and survives a redesign that renaming
 * a class would not.
 */
function scrollParentOf(el: Element | null): HTMLElement | null {
  let node: HTMLElement | null = el?.parentElement ?? null;
  while (node && node !== document.body) {
    const overflowY = getComputedStyle(node).overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 8) return node;
    node = node.parentElement;
  }
  return null;
}

/**
 * Walk the conversation list, harvesting read state as it goes.
 *
 * `threadIds` is what was asked about (lowercased, already alias-expanded by
 * the caller — a contact answers to more than one id; see
 * contacts.threadAliases). The walk stops early once every one of them has
 * been seen, so a selection of recently-messaged contacts costs a screen or
 * two rather than the whole history.
 */
/**
 * Scroll Messenger's conversation list from the top, handing every pass of
 * rendered rows to `harvest`, until `done` says enough, the budget runs out,
 * the scan is cancelled, or the list stops growing.
 *
 * Shared by the reply check and the unread-tagging automation. Both need the
 * same careful walk — dropdown, hydration wait, recycled rows, stall detection,
 * scroll restored afterwards — and differ only in what they read off a row and
 * when they have seen enough.
 *
 * `harvest` returns how many CONVERSATIONS it had not seen before. Progress is
 * counted in new thread ids rather than in row nodes because Messenger's list
 * recycles: rows scrolling off the top can be removed as rows arrive at the
 * bottom, so the node count can sit still through a perfectly productive
 * scroll. Counting nodes would read that as the end of the list and stop three
 * scrolls in.
 *
 * Returns null when no list could be put on screen at all.
 */
async function walkConversationList(opts: {
  budgetMs: number;
  harvest: (root: ParentNode, activeThreadId: string | null) => number;
  done: () => boolean;
  onProgress: () => void;
  /** Which of Messenger's own list filters to walk. Omitted = whatever is showing. */
  filter?: ChatFilter;
}): Promise<{ exhausted: boolean } | null> {
  if (readScanCancelled) return { exhausted: false };

  // The list has to be ON SCREEN before anything can be read off it, and on the
  // feed that means opening the chat dropdown ourselves. See openChatDropdown
  // for why the scan is run from there rather than from Messenger proper.
  //
  // Asked with the STRICT predicate. The loose one is true on any page carrying
  // a /t/ link — the feed's Contacts rail alone supplies dozens — which is how
  // both scans used to conclude the list was already up, never open the
  // dropdown, and report nothing at all. See hasConversationListRows.
  //
  // Stop is checked after every wait below, so pressing it while the list is
  // still opening ends the scan in well under a second rather than after the
  // waits time out. Stopped is not "couldn't reach the list", so it isn't null.
  if (!hasConversationListRows()) await openChatDropdown();
  if (readScanCancelled) return { exhausted: false };
  if (!hasConversationListRows()) return null;

  if (opts.filter) await selectChatFilter(opts.filter);
  if (readScanCancelled) return { exhausted: false };
  if (!hasConversationListRows()) return null;

  // Give the list a moment to hydrate — a scan that starts on an empty pane
  // would call the list exhausted before Messenger had drawn a single row.
  await pollFor(() => readScanCancelled || firstRowLink(), 15_000, 300);
  if (readScanCancelled) return { exhausted: false };

  const activeThreadId = isMessagesPage() ? getActiveThreadId() : null;
  let container = scrollParentOf(firstRowLink());
  let root: ParentNode = container || document;
  const startScrollTop = container?.scrollTop ?? 0;
  // Facebook can rebuild the list under us (see selectChatFilter). A detached
  // container scrolls nothing and its stale rows never grow, which reads as the
  // end of the list — so find the live one again whenever it has gone.
  const refreshContainer = () => {
    if (container && container.isConnected) return;
    const next = scrollParentOf(firstRowLink());
    if (next) { container = next; root = next; }
  };

  let exhausted = false;
  const deadline = Date.now() + Math.min(opts.budgetMs || READ_SCAN_MAX_MS, READ_SCAN_MAX_MS);
  let stalls = 0;

  try {
    opts.harvest(root, activeThreadId);
    opts.onProgress();

    while (!readScanCancelled && Date.now() < deadline && !opts.done()) {
      refreshContainer();
      if (!container) { exhausted = true; break; }

      container.scrollTop += Math.max(200, container.clientHeight * 0.8);

      // Harvesting IS the wait: each poll both collects and asks whether
      // anything new arrived, so rows that appear mid-wait are picked up rather
      // than raced past. Requiring several stalls in a row rather than one
      // keeps a slow network from being mistaken for the end of the list.
      let grew = !!(await pollFor(() => readScanCancelled || opts.harvest(root, activeThreadId) > 0, READ_SCAN_ROW_WAIT_MS, 200));
      // At the bottom with nothing new: the next page is either on its way or
      // the list has ended. Give a slow fetch a real chance, and nudge the list
      // up and back down once so Facebook's own "near the bottom" trigger fires
      // again if it was missed. Only a quiet bottom of this length counts as a stall.
      if (!grew && !readScanCancelled && container.scrollTop + container.clientHeight >= container.scrollHeight - 8) {
        container.scrollTop = Math.max(0, container.scrollTop - container.clientHeight * 0.6);
        await sleep(250);
        container.scrollTop = container.scrollHeight;
        grew = !!(await pollFor(() => readScanCancelled || opts.harvest(root, activeThreadId) > 0, READ_SCAN_BOTTOM_WAIT_MS, 200));
      }
      opts.onProgress();
      if (readScanCancelled) break;
      // A scroll through rows already harvested adds nothing, and that is not
      // the end of the list. The Unread tab draws its first ~29 rows at once and
      // fetches the next page only when scrolled to the very BOTTOM (measured
      // live 2026-09-19), so counting those mid-list scrolls as stalls gave up
      // three screens in and never reached the rows past 29. Only a scroll that
      // finds nothing new while sitting at the bottom counts.
      const atBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 8;
      stalls = grew || !atBottom ? 0 : stalls + 1;
      if (stalls >= READ_SCAN_STALL_LIMIT) { exhausted = true; break; }
    }
  } finally {
    // Put the list back where the user left it. A scan is meant to be
    // invisible, and this window may be one they have open.
    if (container) container.scrollTop = startScrollTop;
  }

  return { exhausted };
}

/**
 * Walk the Unread list and then the All list, harvesting both.
 *
 * Both scans want both, for different halves of their answer. Unread is where
 * the evidence is — it is Facebook's own filter, it reaches conversations the
 * All list never renders (which stops at ~16 and does not paginate), and every
 * row on it is by definition a thread with something waiting. All is what says
 * a thread was LOOKED at and had nothing to say, which is how "no reply" stays
 * distinguishable from "never got to them".
 *
 * The budget is split between the passes so a slow Unread list can't spend the
 * whole allowance and leave nothing for the second.
 */
async function walkBothFilters(opts: {
  budgetMs: number;
  harvest: (root: ParentNode, activeThreadId: string | null) => number;
  done: () => boolean;
  onProgress: () => void;
}): Promise<{ exhausted: boolean; reached: boolean; unreadExhausted: boolean }> {
  const budget = Math.min(opts.budgetMs || READ_SCAN_MAX_MS, READ_SCAN_MAX_MS);
  const unread = await walkConversationList({ ...opts, filter: 'unread', budgetMs: Math.round(budget / 2) });
  // Read before the All pass: Stop during that pass doesn't undo a finished Unread walk.
  const unreadExhausted = !!unread?.exhausted && !readScanCancelled;
  if (readScanCancelled || opts.done()) {
    return { exhausted: !!unread?.exhausted, reached: !!unread, unreadExhausted };
  }
  const all = await walkConversationList({ ...opts, filter: 'all', budgetMs: Math.round(budget / 2) });
  return {
    // Exhausted only when the pass that can actually run out did.
    exhausted: !!all?.exhausted,
    reached: !!unread || !!all,
    unreadExhausted,
  };
}

async function scanReadStates(threadIds: string[], budgetMs: number, aliasGroups: string[][] = []): Promise<ScanReport> {
  readScanCancelled = false;
  const wanted = new Set(threadIds.map((t) => t.toLowerCase()));
  // A contact answers to several ids (store key, user id, the encrypted-chat
  // thread id, a vanity handle), and a row's href carries whichever one
  // Messenger uses for that thread today. Every alias maps back to the id the
  // background asked about, so a row under ANY of them accounts for the contact.
  const keyOf = new Map<string, string>();
  for (const group of aliasGroups) {
    const key = group[0]?.toLowerCase();
    if (!key || !wanted.has(key)) continue;
    for (const alias of group) {
      const a = alias.toLowerCase();
      if (a && !keyOf.has(a)) keyOf.set(a, key);
    }
  }
  const canonical = (id: string) => { const lower = id.toLowerCase(); return keyOf.get(lower) ?? lower; };

  const states = new Map<string, ReadState>();
  const seenThreadIds = new Set<string>();

  /**
   * Read whatever is rendered right now. Ids are lowercased on the way in, to
   * match the wanted-set — Messenger's hrefs carry vanity handles as well as
   * numeric ids, and 'Jane.Doe' and 'jane.doe' are the same conversation.
   */
  const harvest = (root: ParentNode, activeThreadId: string | null): number => {
    const pass = harvestRows(root, activeThreadId);
    let added = 0;
    for (const id of pass.seenThreadIds) {
      const key = canonical(id);
      if (!seenThreadIds.has(key)) { seenThreadIds.add(key); added++; }
    }
    for (const [threadId, state] of pass.states) noteState(states, canonical(threadId), state);
    return added;
  };

  // How many of the contacts asked about have been accounted for. The scan can
  // run for minutes on a long history, so this is reported as it goes — see
  // reportScanProgress.
  const resolved = () => {
    let n = 0;
    for (const id of wanted) if (seenThreadIds.has(id)) n++;
    return n;
  };

  const walk = await walkBothFilters({
    budgetMs,
    harvest,
    done: () => resolved() >= wanted.size,
    onProgress: () => reportScanProgress(resolved(), seenThreadIds.size),
  });
  if (!walk.reached) return emptyReport('list', Array.from(wanted));
  const { exhausted } = walk;

  return buildReport({
    wanted,
    states,
    seenThreadIds,
    rowsSeen: seenThreadIds.size,
    exhausted,
    source: 'list',
    at: Date.now(),
    unreadComplete: walk.unreadExhausted,
  });
}

/**
 * Tell the background how far along the scan is, so the dashboard's progress
 * bar moves during a scroll that can run for minutes.
 *
 * Fire-and-forget on purpose: progress is not the result. The result comes
 * back over the port when the scan finishes, and a dropped progress ping — a
 * service worker that idled out between messages, say — must not be able to
 * fail the scan that produced it.
 */
function reportScanProgress(scanned: number, rowsSeen: number): void {
  void sendBg({ type: 'READ_SCAN_PROGRESS', payload: { scanned, rowsSeen } }).catch(() => { /* see above */ });
}

// ---- Automations: every unread conversation, not a chosen few ----
//
// The reply check asks about a selection and stops once it has found them.
// The "tag unread conversations" automation (automations.ts) asks the open
// question — which threads have something unread in them? — so it walks the
// list collecting each unread row's thread id and the name it shows (for
// creating a contact, if the automation is set to).
//
// It walks Messenger's UNREAD filter first (see selectChatFilter), which is
// both the complete answer and a far shorter walk than scrolling everything and
// testing each row — and then the All list up to the depth asked for, which
// catches anything the filter's own view hasn't caught up with yet.
//
// The unread test is harvestRows' own: hasUnreadMessage on the row, and never
// the conversation currently open. Same rule, same reason — see harvestRows.

/** Most conversations one automation run will look through. */
const UNREAD_SCAN_MAX_ROWS = 500;

async function scanUnreadThreads(depth: number, budgetMs: number): Promise<UnreadScanReport> {
  readScanCancelled = false;
  const limit = Math.max(1, Math.min(depth || 100, UNREAD_SCAN_MAX_ROWS));
  const seen = new Set<string>();
  const unread = new Map<string, UnreadThread>();
  // The depth cap applies to the All pass only. On the Unread pass every row IS
  // an answer, and cutting that short at a number the user picked to mean "how
  // far back to look" would silently drop unread threads it had already found.
  let capped = true;

  const harvest = (root: ParentNode, activeThreadId: string | null): number => {
    let added = 0;
    for (const row of Array.from(root.querySelectorAll<HTMLElement>('[role="row"]'))) {
      const link = row.querySelector<HTMLAnchorElement>('a[href*="/t/"]');
      if (!link) continue;
      const threadId = extractThreadId(link.href);
      if (!threadId) continue;
      const key = threadId.toLowerCase();
      if (!seen.has(key)) {
        // Past the depth asked for: rows beyond it are neither counted nor read,
        // so "look through the most recent 100" means exactly that.
        if (capped && seen.size >= limit) continue;
        seen.add(key);
        added++;
      }
      if (threadId === activeThreadId || unread.has(key)) continue;
      if (hasUnreadMessage(row)) {
        unread.set(key, { threadId, name: getNameFromLink(link) || undefined, chatUrl: buildChatUrl(threadId, link) });
      }
    }
    return added;
  };

  const onProgress = () => {
    void sendBg({ type: 'AUTOMATION_PROGRESS', payload: { rowsSeen: seen.size, unreadFound: unread.size } })
      .catch(() => { /* progress only — see reportScanProgress */ });
  };

  const budget = Math.min(budgetMs || READ_SCAN_MAX_MS, READ_SCAN_MAX_MS);

  capped = false;
  const unreadPass = await walkConversationList({
    budgetMs: Math.round(budget / 2),
    harvest,
    filter: 'unread',
    done: () => false, // walk the whole filtered list; it only holds answers
    onProgress,
  });

  capped = true;
  const allPass = readScanCancelled
    ? null
    : await walkConversationList({
        budgetMs: Math.round(budget / 2),
        harvest,
        filter: 'all',
        done: () => seen.size >= limit,
        onProgress,
      });

  return {
    unread: Array.from(unread.values()),
    rowsSeen: seen.size,
    exhausted: allPass ? allPass.exhausted : true,
    cancelled: readScanCancelled,
    // Neither pass could even find a list to read — an empty result here means
    // "we couldn't look", not "you have no unread messages".
    unreachable: !readScanCancelled && !unreadPass && !allPass,
  };
}

interface SendResult {
  ok: boolean;
  error?: string;
  failureKind?: SendFailureKind;
  deliveryStatus?: DeliveryStatus;
  // Who Facebook was acting as when the send was made (or refused).
  sentAs?: SentAs;
  log: string[];
}

type SentAs = Pick<SenderIdentity, 'kind' | 'actorId' | 'name'>;

// Read fresh at the moment of sending: the cookie follows a profile switch made
// in any tab, the page data is what this tab loaded as. See senderIdentity.ts.
function currentSenderIdentity(): SenderIdentity {
  const html = Array.from(document.scripts, (s) => s.textContent || '').join('\n');
  return detectSenderIdentity(document.cookie, html);
}

interface SendOptions {
  // Settings → Send as (Page or personal profile). Checked before anything is typed.
  requireSender?: SenderRequirement;
  // Recovery path only: when set, an already-delivered copy of this message in
  // this thread counts as success instead of being sent again. See DupGuard for
  // what each mode treats as "delivered".
  skipIfDelivered?: DupGuard;
  // Refuse the send unless the thread's last outgoing message reads as read.
  // See readStateOfLastOutgoing, and Campaign.skipIfUnread for the why.
  skipIfUnread?: boolean;
  // Contact protection (contactPolicy.ts): refuse, before typing, when their
  // message is the last one in the thread — they're waiting on a reply, and a
  // campaign message now would read as ignoring them. Unlike skipIfUnread, a
  // thread that never shows whose message is last SENDS: this is on for
  // everyone, and failing closed would turn a slow page into a held contact.
  holdIfTheirTurn?: boolean;
  // Which contact to file the gate's reading against. The gate reads a thread
  // that a campaign has just navigated to, which is the most authoritative
  // look anything gets — worth keeping rather than throwing away once it has
  // answered this one send's question.
  observeAs?: string;
  // The campaign's workspace: where the "sent" history goes (see markContacted).
  logTo?: string;
}

// Type into `composer`, send, and confirm delivery by watching `scope` (the
// thread pane for a full conversation, the chat drawer for a profile popup).
// Shared by both send paths so they validate identically.
async function typeSendAndConfirm(
  composer: HTMLElement,
  scope: HTMLElement,
  message: string,
  dryRun: boolean,
  stamp: (m: string) => void,
  opts: SendOptions,
  // Re-locate the composer inside this same conversation. Messenger can replace
  // the element on send, and a retry aimed at the detached node does nothing.
  refind?: () => HTMLElement | null,
  // Re-locate `scope` if Messenger swaps it out. The first message to someone
  // creates the conversation, and the pane can re-render around it: the bubble
  // is seen in the old pane, and then the status lands in a new one that a
  // detached `scope` never sees — 'unknown' on a message that was delivered.
  rescope?: () => HTMLElement | null
): Promise<{ ok: boolean; error?: string; failureKind?: SendFailureKind; deliveryStatus?: DeliveryStatus; sentAs?: SentAs }> {
  const target = normalizeText(message);

  // Which profile is about to send. Always logged; refused when "Only send as a
  // Page" is on and this isn't verifiably that Page. Before the delivered-copy
  // check on purpose: a copy found in the wrong identity's inbox says nothing.
  const who = currentSenderIdentity();
  const sentAs: SentAs = { kind: who.kind, actorId: who.actorId, name: who.name };
  stamp(`sender: ${who.kind} actor=${who.actorId || '?'}${who.name ? ` "${who.name}"` : ''} — ${who.reason}`);
  const refused = opts.requireSender ? checkSender(who, opts.requireSender) : null;
  if (refused) {
    stamp(`REFUSED by sender guard: ${refused}`);
    return { ok: false, error: refused, failureKind: 'wrong-sender', sentAs };
  }

  // Recovery path: don't send a second copy of something that already landed.
  if (opts.skipIfDelivered && hasDeliveredCopy(scope, target, opts.skipIfDelivered)) {
    stamp(`message already present in this thread (guard=${opts.skipIfDelivered}) — treating as delivered, not re-sending`);
    return { ok: true, deliveryStatus: 'sent', sentAs };
  }

  // "Not while they're waiting on you." Before the unread gate: a reply makes
  // the receipt on our own message moot (see threadTurnState).
  if (opts.holdIfTheirTurn) {
    const turn = await pollFor(() => {
      const t = threadTurnState(scope);
      return t === 'unknown' ? null : t;
    }, READ_STATE_TIMEOUT_MS, 300);
    stamp(`holdIfTheirTurn: turn=${turn || 'unknown'}`);
    if (turn === 'responded') {
      noteReadState(opts.observeAs, 'responded');
      return {
        ok: false,
        error: 'Held — their message is the last one in the chat (waiting on your reply)',
        failureKind: 'their-turn',
        sentAs,
      };
    }
  }

  // "Only if they've read the last one." Checked BEFORE anything is typed, so a
  // refusal leaves the composer exactly as it was found.
  if (opts.skipIfUnread) {
    // Polled, not read once. The status is the last thing in a thread to
    // render — the read receipt is an avatar image, so it also has to LOAD —
    // and a single early read comes back 'unknown', which this gate treats as
    // "don't send". That turns a slow paint into a skipped contact, so give
    // the pane a few seconds to produce an answer before believing there
    // isn't one. A thread with genuinely no status pays the full wait once.
    const settled = await pollFor(() => {
      const r = readStateOfLastOutgoing(scope);
      return r.state === 'unknown' ? null : r;
    }, READ_STATE_TIMEOUT_MS, 300);
    const { state, label } = settled || readStateOfLastOutgoing(scope);
    stamp(`skipIfUnread: last outgoing status=${state}${label ? ` ("${label}")` : ' (no status label found)'}`);
    noteReadState(opts.observeAs, state);
    if (state !== 'read') {
      return {
        ok: false,
        error: state === 'unknown'
          ? "Skipped — couldn't tell whether the last message had been read"
          : `Skipped — the last message hasn't been read${label ? ` (status: ${label})` : ''}`,
        failureKind: 'unread',
      };
    }
  }

  let pane = scope;
  const livePane = (): HTMLElement => {
    if (!pane.isConnected && rescope) {
      const next = rescope();
      if (next && next !== pane) {
        stamp('conversation pane was re-rendered — following the new one');
        pane = next;
      }
    }
    return pane;
  };

  // Snapshot the thread so we can detect the NEW outgoing bubble afterwards.
  const beforeCount = findMessageNodes(scope, target).length;
  // The text itself, not just its length: a short pane is an empty or
  // placeholder conversation, and what it says is the diagnosis.
  stamp(`bubblesBefore=${beforeCount} scopeTextLen=${(scope.innerText || '').length} scopeText="${normalizeText(scope.innerText || '').slice(0, 300)}"`);

  // Type the message. execCommand('insertText') fires the beforeinput/input
  // events Facebook's editor expects, unlike setting textContent directly.
  // A raw "\n" embedded in that string gets silently dropped by Messenger's
  // editor, so multi-line messages try a synthetic paste first, then fall
  // back to typing line-by-line with simulated line breaks (typeMessage).
  composer.focus();
  await sleep(80);
  try { document.execCommand('selectAll', false); } catch { /* ignore */ }
  let inserted = false;
  let typed = '';

  // Multi-line messages: try a synthetic paste first. execCommand line-break
  // tricks and synthetic Shift+Enter keydowns both turned out to still lose
  // the "\n" characters entirely (Messenger's editor only reacted to the
  // plain-text insertion, not the line-break signal) — paste is the one path
  // every rich-text editor has to get right for real multi-line clipboard
  // content, so it's the best shot at preserving line breaks.
  if (message.includes('\n')) {
    dispatchPaste(composer, message);
    await sleep(150);
    typed = composerText(composer);
    stamp(`afterPaste composerLen=${typed.length} html=${composerHtmlSnippet(composer)}`);
  }

  if (!typed.includes(target)) {
    try { document.execCommand('selectAll', false); } catch { /* ignore */ }
    try {
      inserted = await typeMessage(composer, message);
    } catch (e) {
      stamp(`execCommand threw: ${String(e)}`);
    }
    await sleep(150);
    typed = composerText(composer);
    stamp(`afterInsert execCommandReturned=${inserted} composerLen=${typed.length} html=${composerHtmlSnippet(composer)}`);
  }

  // Fallback: dispatch a manual beforeinput/input pair if the editor ignored us.
  if (!typed.includes(target) || typed.length === 0) {
    stamp('insertText incomplete — trying InputEvent fallback');
    composer.focus();
    try {
      composer.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: message, bubbles: true, cancelable: true }));
      composer.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: message, bubbles: true }));
    } catch (e) {
      stamp(`InputEvent fallback threw: ${String(e)}`);
    }
    await sleep(200);
    typed = composerText(composer);
    stamp(`afterFallback composerLen=${typed.length}`);
  }

  if (typed.length === 0) {
    return { ok: false, error: 'Could not type message into composer' };
  }
  if (!typed.includes(target)) {
    stamp(`WARN composer text does not match target. composer="${typed.slice(0, 120)}"`);
  }

  // Dry run: stop here — message is sitting in the composer, nothing sent.
  if (dryRun) {
    if (!typed.includes(target)) {
      return { ok: false, error: 'Dry run: typed text did not match the template' };
    }
    stamp('DRY RUN OK — message typed into composer but NOT sent (no Enter, no Send click)');
    return { ok: true, sentAs };
  }

  // Send. Block mic access for the whole send+confirm window: we used to
  // retry by clicking whatever on-screen button looked like "Send" when
  // confirmation was slow, but Messenger swaps a voice-note/mic control into
  // that exact same toolbar slot once it considers the composer empty, so
  // that click could start an actual recording. We now only ever retry via
  // Enter (see below), never a click — this is just a hard backstop.
  const restoreMic = blockMicAccess();
  try {
    pressEnter(composer);
    stamp('pressed Enter');

    // The bubble appearing is step one of two: it only means Messenger accepted
    // the text into the conversation, not that it reached anyone.
    //
    // Counted as BUBBLES, not as occurrences of the text in the pane. The pane
    // text includes the composer, so counting text meant also requiring the
    // composer to have cleared, to tell "typed but not sent" from "sent" — and
    // that requirement is what made drawer sends report failure: Messenger
    // swaps the drawer's composer element out on send, leaving us reading a
    // detached node that still holds the text, so it never looked cleared.
    // findMessageNodes ignores anything inside a contenteditable, so a bubble
    // count can only go up when a message is actually posted.
    const bubbleCount = () => findMessageNodes(livePane(), target).length;

    let confirmed = await pollFor(() => bubbleCount() > beforeCount, 10_000, 400);
    if (!confirmed) {
      // Retry by pressing Enter again rather than clicking any button — Enter
      // is the one action we know Facebook's own JS reliably reacts to
      // (that's how every send here works), and unlike a click it can never
      // land on the mic. Re-find the composer first for the swap case above.
      stamp('not confirmed after Enter — retrying Enter once');
      pressEnter(refind?.() || composer);
      confirmed = await pollFor(() => bubbleCount() > beforeCount, 8_000, 400);
    }
    if (!confirmed) {
      const live = refind?.() || composer;
      stamp(
        `FAILED bubblesAfter=${bubbleCount()} composerLen=${composerText(live).length} ` +
        `scopeTextLen=${(livePane().innerText || '').length} scopeTail="${normalizeText(livePane().innerText || '').slice(-160)}"`
      );
      return { ok: false, error: 'Could not confirm message was delivered', failureKind: 'unconfirmed' };
    }
  } finally {
    restoreMic();
  }

  // Step two: Facebook's own verdict on the bubble we just added.
  //
  // A message with a link carries no status at all until its preview has been
  // built — measured live 2026-10-21: bubble, then ~3s of nothing, "Sending",
  // then "Sent", in a classic thread. E2ee threads build the preview in the
  // browser and took longer than the 15s this used to allow, so every
  // delivered link message there read 'unknown'. Hence the long wait, and the
  // elapsed time in the log so the next measurement is free.
  const statusStarted = Date.now();
  const status = await pollDeliveryStatus(livePane, target, DELIVERY_STATUS_TIMEOUT_MS);
  stamp(`deliveryStatus=${status} after ${Math.round((Date.now() - statusStarted) / 1000)}s`);
  if (status === 'failed') {
    stamp(`failure text: "${deliveryStatusDetail(livePane(), target)}"`);
    stamp(`scopeAfter="${normalizeText(livePane().innerText || '').slice(-400)}"`);
    return {
      ok: false,
      error: "Facebook couldn't send the message (the conversation link didn't resolve)",
      failureKind: 'not-delivered',
      deliveryStatus: status,
    };
  }
  if (status !== 'sent') {
    // Never confirmed as sent. Treated as a failure so the caller runs the
    // profile-resolution recovery, which re-checks this thread before typing
    // anything (skipIfDelivered) and so can't duplicate a message that did in
    // fact go out.
    return {
      ok: false,
      error: `Message was not confirmed as sent (status: ${status})`,
      failureKind: 'unconfirmed',
      deliveryStatus: status,
    };
  }

  stamp('CONFIRMED sent (composer cleared, new bubble present, Facebook reports sent)');
  return { ok: true, deliveryStatus: status, sentAs };
}

// Core send + validate routine. Returns ok only after CONFIRMING the message
// text appears as a new bubble in the thread AND Facebook reports it as sent.
async function performAutomatedSend(threadId: string, rawMessage: string, dryRun = false, opts: SendOptions = {}): Promise<SendResult> {
  // Templates typed/pasted from other editors can carry CRLF or the Unicode
  // LINE/PARAGRAPH SEPARATOR characters (U+2028/U+2029) instead of a plain
  // "\n" — textareas preserve whatever the clipboard had verbatim. Every line-
  // break check below (message.includes('\n'), message.split('\n')) only
  // recognizes "\n", so a message with one of those other separators would
  // silently skip the multi-line typing path entirely and fall through to a
  // single insertText call — which is exactly what was happening: the raw
  // separator character then got dropped with no replacement by Messenger's
  // editor/execCommand, one character per line break, with none of our line-
  // break-preserving logic ever running. Normalize up front so everything
  // downstream only ever has to deal with "\n".
  const message = rawMessage.replace(/\r\n|\r|\u2028|\u2029/g, '\n');
  const log: string[] = [];
  const stamp = (m: string) => log.push(`[${new Date().toISOString()}] ${m}`);
  const target = normalizeText(message);

  stamp(`mode=${dryRun ? 'DRY RUN (type, do not send)' : 'live send'}`);
  stamp(`url=${window.location.href}`);
  stamp(`requestedThread=${threadId} activeThread=${getActiveThreadId() || '(none)'}`);
  stamp(`messageLength=${message.length} normalizedLength=${target.length}`);

  if (!isMessagesPage()) {
    return { ok: false, error: 'Not on a Messenger page', log };
  }

  // 1. Make sure we're on the right thread (background navigates first, but the
  //    URL is our last line of defence against sending to the wrong person).
  const active = getActiveThreadId();
  if (active && active !== threadId) {
    // Unless this contact's saved id is a legacy one we've already followed to
    // its canonical thread — then landing on that other id is exactly right.
    const resolved = await getResolvedThreadId(threadId);
    if (active !== resolved) {
      return { ok: false, error: `Thread mismatch: on ${active}, expected ${threadId}`, log };
    }
    stamp(`on resolved thread ${active} for saved id ${threadId}`);
  }

  // 2. Find the composer (poll — the thread view renders asynchronously).
  let composer = await pollFor(() => findComposer(), 12_000, 300);
  if (!composer) {
    stamp('composer NOT found within 12s — checking for a recoverable page state');

    // 2a. Stale/legacy link: Facebook shows a "Continue" interstitial instead
    //     of the thread and the URL still carries the un-resolved id. Click
    //     through, then save whatever canonical id we land on.
    const cont = findContinueButton();
    if (cont) {
      stamp('found Continue button — clicking to load the full conversation');
      // Written before the click: if this turns into a full page load, this
      // script dies here and the next instance finishes the resolution.
      await writePendingResolve({ threadId, at: Date.now() });
      cont.click();
      composer = await pollFor(() => findComposer(), 15_000, 300);
      stamp(`after Continue composerFound=${!!composer} url=${window.location.href}`);
      if (composer) {
        const resolved = getActiveThreadId();
        if (resolved && resolved !== threadId) {
          const saved = await saveResolvedThreadId(threadId, resolved, isE2eeThreadUrl(window.location.pathname));
          stamp(`thread id resolved ${threadId} → ${resolved} (saved=${saved})`);
        }
        await writePendingResolve(null);
      }
    } else {
      stamp('no Continue button on the page');
    }

    // 2b. Recipient can't be messaged (blocked us, deactivated, restricted).
    //     Facebook puts an explanatory notice where the composer would be, so
    //     there's nothing to retry — fail with their wording. Checked after
    //     the Continue click too, since the interstitial can hide it.
    if (!composer) {
      const notice = detectUnavailableNotice();
      if (notice) {
        stamp(`recipient unavailable: ${notice}`);
        return { ok: false, error: `Can't message this person — ${notice}`, failureKind: 'unavailable', log };
      }
      stamp('no Continue button and no unavailable notice — giving up');
      return { ok: false, error: 'Message composer not found', failureKind: 'no-composer', log };
    }
  }
  stamp('composer found');

  // 3. Type, send, and validate against the conversation pane.
  const currentMain = () => (document.querySelector('[role="main"]') as HTMLElement) || document.body;
  let scope = currentMain();

  // A thread id that maps to nobody: refuse before typing rather than send a
  // message Facebook is certain to reject. 'unconfirmed' so the caller still
  // runs profile recovery, which finds the person's real conversation.
  //
  // Only once the header has had time to settle. A real encrypted chat ALSO
  // reads "Conversation with Facebook user" for the first moments of a load,
  // before the name arrives. Checked the instant the composer appeared, that
  // sent 11 real conversations into recovery on 2026-10-27, which then landed
  // back on the same chats and posted with no readable status.
  if (isPlaceholderThreadText(scope.innerText || '')) {
    if (await staysPlaceholder(() => currentMain().innerText || '', PLACEHOLDER_SETTLE_MS)) {
      stamp(`thread is a "Facebook user" placeholder after ${PLACEHOLDER_SETTLE_MS / 1000}s — this id is not the contact's conversation; nothing typed`);
      return { ok: false, error: 'Saved chat link opens an empty "Facebook user" conversation', failureKind: 'unconfirmed', log };
    }
    scope = currentMain();
    stamp(`header read "Facebook user" while loading, then settled to "${normalizeText(scope.innerText || '').slice(0, 60)}" — continuing`);
    composer = findComposer() || composer;
  }
  const res = await typeSendAndConfirm(composer, scope, message, dryRun, stamp, opts, () => findComposer(),
    () => document.querySelector('[role="main"]') as HTMLElement | null);
  if (!res.ok) {
    return { ok: false, error: res.error, failureKind: res.failureKind, deliveryStatus: res.deliveryStatus, sentAs: res.sentAs, log };
  }

  // Stamp lastContacted on the saved contact, mirroring manual sends, and log
  // the exact text that went out.
  try { await markContacted(threadId, { message, dryRun }, false, opts.logTo); } catch { /* non-fatal */ }
  // Nothing was actually sent in a dry run, so the thread's read state is still
  // whatever it was — saying 'unread' here would be a lie the next campaign
  // would act on.
  if (!dryRun) noteReadState(threadId, 'unread');

  return { ok: true, deliveryStatus: res.deliveryStatus, sentAs: res.sentAs, log };
}

// ---- Read-only delivery check ----
//
// Facebook's verdict on a message that is ALREADY in this thread, read from a
// freshly loaded page. Never types anything.
//
// Why it exists: on 2026-10-27, 12 sends made right after clicking Continue
// (archive → encrypted chat, in the same page) posted their bubble and then
// showed no status for the full 60s. Every one was delivered: reloaded, the
// same reader finds "Sent" on them straight away. Four more were cut off
// mid-send by the worker, and all four were delivered too. So the background
// reloads and asks here before calling a posted message unconfirmed.
async function checkDelivery(rawMessage: string): Promise<{ ok: boolean; status: DeliveryStatus; copies: number; log: string[] }> {
  // normalizeText folds every kind of line break to a space, so this matches
  // the target performAutomatedSend used.
  const target = normalizeText(rawMessage);
  const log: string[] = [];
  const stamp = (m: string) => log.push(`[${new Date().toISOString()}] ${m}`);
  const pane = () => (document.querySelector('[role="main"]') as HTMLElement) || document.body;
  const copies = () => findMessageNodes(pane(), target).length;

  stamp(`delivery check at ${window.location.href}`);
  await pollFor(() => copies() > 0 || findComposer() || findContinueButton(), 15_000, 300);

  // An account-id URL opens the pre-encryption archive; the message is on the
  // other side of Continue.
  if (!copies()) {
    const cont = findContinueButton();
    if (cont) {
      stamp('message not in view — clicking Continue');
      cont.click();
      await pollFor(() => findComposer(), 15_000, 300);
    }
  }
  // History can arrive after the composer does.
  await pollFor(() => copies() > 0, 15_000, 400);
  const n = copies();
  if (!n) {
    stamp('message not found in this thread');
    return { ok: true, status: 'unknown', copies: 0, log };
  }
  const status = await pollDeliveryStatus(pane, target, 15_000);
  stamp(`${n} cop${n === 1 ? 'y' : 'ies'} of the message here; newest reads ${status} ("${deliveryStatusDetail(pane(), target)}")`);
  return { ok: true, status, copies: n, log };
}

// ---- Recovery path: send from the contact's profile ----
//
// When a thread URL stops resolving, the profile page still knows the truth:
// its own numeric fbid (getProfilePageThreadId) gives us a fresh thread URL,
// and its "Message" button opens a chat drawer wired to the CURRENT
// conversation regardless of what the stored URL says. The background worker
// drives this: it navigates the sender tab to the profile, asks for the id
// here, and then either retries the thread or falls back to the drawer.

// Everything we can read as a label for an editable box.
function editorLabel(el: HTMLElement): string {
  const parts = [
    el.getAttribute('aria-label') || '',
    el.getAttribute('aria-placeholder') || '',
    el.getAttribute('data-placeholder') || '',
    el.getAttribute('placeholder') || '',
  ];
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    for (const id of labelledBy.split(/\s+/)) {
      const n = document.getElementById(id);
      if (n) parts.push(n.textContent || '');
    }
  }
  return normalizeText(parts.join(' ')).toLowerCase();
}

// A profile page is full of contenteditable boxes that are NOT chat composers —
// comment fields, the post box, the search bar. Typing a campaign message into
// one of those and pressing Enter would publish it publicly, so the drawer
// composer has to be positively identified (a message-ish label) rather than
// merely "the contenteditable we found". When nothing matches we report
// no-composer and the send is logged as an error, which is the right way to be
// wrong here.
const NON_MESSAGE_EDITOR_RE = /comment|reply|post|write something|on your mind|search|caption|story|bio|answer|note/i;
const MESSAGE_EDITOR_RE = /(^|\s)aa(\s|$)|\bmessage\b/i;

// Every chat composer currently on the page, dialogs first. There can be
// several: Facebook keeps previously-opened drawers docked, so "the composer we
// found" is emphatically NOT "the person we want" — see verifyDrawer.
function findDrawerComposers(): HTMLElement[] {
  const inDialog: HTMLElement[] = [];
  const loose: HTMLElement[] = [];
  for (const el of document.querySelectorAll<HTMLElement>('[contenteditable="true"][role="textbox"]')) {
    if (!isMessageComposer(el) || el.offsetParent === null) continue;
    const label = editorLabel(el);
    if (NON_MESSAGE_EDITOR_RE.test(label)) continue;
    if (!MESSAGE_EDITOR_RE.test(label)) continue;
    (el.closest('[role="dialog"]') ? inDialog : loose).push(el);
  }
  return [...inDialog, ...loose];
}

function composerCount(root: ParentNode): number {
  return root.querySelectorAll('[contenteditable="true"][role="textbox"]').length;
}

// The subtree of ONE chat drawer: the scope for identity, bubble and status
// checks. Both boundaries matter. Too narrow (a few levels up from the
// composer) and it misses the message list, so a send that worked can't be
// confirmed — that was the "could not confirm message was delivered" on drawer
// sends. Too wide and it swallows the neighbouring docked drawers, which is far
// worse: a campaign sends the SAME text to everyone, so another drawer's copy
// of it would read as this one's confirmation.
//
// So: take Facebook's own dialog boundary when there is one, otherwise climb as
// far as possible while the subtree still holds exactly one composer, and never
// out into the profile page itself.
function drawerScope(composer: HTMLElement): HTMLElement {
  const dialog = composer.closest('[role="dialog"]') as HTMLElement | null;
  // Only when that dialog is one conversation — if Facebook ever docks several
  // chats inside a single dialog, fall through to the one-composer climb below.
  if (dialog && composerCount(dialog) === 1) return dialog;
  const main = document.querySelector('[role="main"]');
  let el: HTMLElement = composer;
  while (el.parentElement && el.parentElement !== document.body) {
    const parent = el.parentElement;
    if (main && parent.contains(main)) break;   // that's the page, not a drawer
    if (composerCount(parent) > 1) break;       // would swallow another chat
    el = parent;
  }
  return el;
}

// ---- Whose drawer is this? ----
//
// A docked drawer from an earlier send is indistinguishable from a fresh one by
// shape alone, so every drawer is checked against the person whose profile we
// are standing on BEFORE a single character is typed. Identity comes from the
// conversation links inside the drawer (exact), falling back to the name in its
// header (Facebook doesn't always link the thread). Unverifiable means we do
// not send — messaging the wrong person is far worse than a logged failure.

// `e2ee`: the drawer's conversation links use the encrypted route, which has
// to be kept when the id is saved (see saveResolvedThreadId).
interface DrawerIdentity { threadIds: string[]; text: string; e2ee: boolean }

function drawerIdentity(scope: HTMLElement): DrawerIdentity {
  const ids = new Set<string>();
  let e2ee = false;
  scope.querySelectorAll<HTMLAnchorElement>('a[href*="/t/"]').forEach((a) => {
    const id = extractThreadId(a.href);
    if (id) ids.add(id.toLowerCase());
    if (id && isE2eeThreadUrl(a.href)) e2ee = true;
  });
  const labels: string[] = [];
  const own = scope.getAttribute('aria-label');
  if (own) labels.push(own);
  scope.querySelectorAll('h1, h2, h3, h4, [role="heading"]').forEach((n) => labels.push(n.textContent || ''));
  scope.querySelectorAll<HTMLImageElement>('img[alt]').forEach((n) => labels.push(n.alt || ''));
  scope.querySelectorAll<HTMLAnchorElement>('a[href*="/t/"]').forEach((n) => labels.push(n.textContent || ''));
  return { threadIds: [...ids], text: normalizeText(labels.join(' ')).toLowerCase(), e2ee };
}

// Three verdicts, not two. 'mismatch' is a hard stop — that drawer is somebody
// else. 'unknown' means the drawer gave us nothing to check against, which is
// only acceptable for a drawer our own click just opened (see performDrawerSend)
// because there its provenance is the evidence.
type DrawerVerdict = 'match' | 'mismatch' | 'unknown';

// `pageIds` are read off the profile we're standing on and can veto a drawer.
// `storedIds` are the contact's saved ids, which are exactly what may have gone
// stale — they can confirm a drawer but must never reject one.
function verifyDrawer(id: DrawerIdentity, pageIds: string[], storedIds: string[], name: string): { verdict: DrawerVerdict; why: string } {
  const page = pageIds.filter(Boolean).map((s) => s.toLowerCase());
  const stored = storedIds.filter(Boolean).map((s) => s.toLowerCase());

  if (id.threadIds.length > 0) {
    const pageHit = id.threadIds.find((t) => page.includes(t));
    if (pageHit) return { verdict: 'match', why: `thread id ${pageHit} matches this profile` };
    if (page.length > 0) {
      return { verdict: 'mismatch', why: `drawer links thread [${id.threadIds.join(', ')}] but this profile is [${page.join(', ')}]` };
    }
    const storedHit = id.threadIds.find((t) => stored.includes(t));
    if (storedHit) return { verdict: 'match', why: `thread id ${storedHit} matches the saved contact` };
    return { verdict: 'unknown', why: `drawer links [${id.threadIds.join(', ')}]; nothing authoritative to compare it to` };
  }

  const n = normalizeText(name).toLowerCase();
  if (!n) return { verdict: 'unknown', why: 'drawer links no thread and the profile has no readable name' };
  const parts = n.split(' ').filter((p) => p.length > 1);
  if (id.text.includes(n) || (parts.length >= 2 && parts.every((p) => id.text.includes(p)))) {
    return { verdict: 'match', why: `header names "${name}"` };
  }
  if (!id.text) return { verdict: 'unknown', why: 'drawer exposes neither a thread link nor a header name' };
  return { verdict: 'mismatch', why: `drawer header "${id.text.slice(0, 80)}" does not name "${name}"` };
}

// The profile's own "Message" button. Whole-label matching only ("Message" or
// "Message <name>") — a substring match would happily hit an ancestor wrapping
// half the page — and the near-miss labels that share that shape are excluded
// outright.
const NOT_THE_MESSAGE_BUTTON_RE = /request|setting|report|block|delete|archive|see\s+all|spam/i;

function findProfileMessageButton(): HTMLElement | null {
  const root = (document.querySelector('[role="main"]') || document.body) as HTMLElement;
  for (const el of root.querySelectorAll<HTMLElement>('[role="button"], button, a')) {
    if (el.offsetParent === null) continue;
    const label = normalizeText(el.getAttribute('aria-label') || el.innerText || el.textContent || '');
    if (label.length === 0 || label.length > 40) continue;
    if (NOT_THE_MESSAGE_BUTTON_RE.test(label)) continue;
    if (/^message(\s+\S.*)?$/i.test(label)) return el;
  }
  return null;
}

// Send through the chat drawer opened from a profile page. This is the backup
// when a re-keyed thread URL can't be repaired: the drawer is opened by
// Facebook itself, so it always points at the live conversation.
async function performDrawerSend(threadId: string, rawMessage: string, dryRun = false, opts: SendOptions = {}): Promise<SendResult> {
  // Same separator normalization as performAutomatedSend — see the comment there.
  const message = rawMessage.replace(/\r\n|\r|\u2028|\u2029/g, '\n');
  const log: string[] = [];
  const stamp = (m: string) => log.push(`[${new Date().toISOString()}] ${m}`);

  stamp(`drawer send mode=${dryRun ? 'DRY RUN' : 'live'} url=${window.location.href}`);
  if (!isProfilePage()) {
    return { ok: false, error: 'Not on a profile page — cannot open the message drawer', failureKind: 'no-composer', log };
  }

  // Who this profile belongs to. The page's own fbid and name are authoritative;
  // the contact's saved ids can only corroborate, never veto — being stale is
  // the whole reason we are down here in the first place.
  const profileThread = getProfilePageThreadId();
  const profileName = getProfilePageName();
  const pageIds = [profileThread || ''];
  const storedIds = [threadId, (await getResolvedThreadId(threadId)) || ''];
  stamp(`profile identity: name="${profileName}" pageThread=${profileThread || '(none)'} stored=[${storedIds.filter(Boolean).join(', ')}]`);

  // ALWAYS click Message. Docked drawers from earlier sends look identical to a
  // fresh one, so adopting whichever composer happens to be on the page is how
  // a message ends up in someone else's chat. Clicking is also what makes
  // Facebook open the conversation it considers current — the whole point of
  // this fallback.
  const btn = await pollFor(() => findProfileMessageButton(), 10_000, 400);
  if (!btn) {
    stamp('no Message button on this profile');
    return { ok: false, error: 'No Message button on this profile', failureKind: 'no-composer', log };
  }
  const before = new Set(findDrawerComposers());
  stamp(`clicking Message (${before.size} chat drawer(s) already open)`);
  btn.click();
  const clickedAt = Date.now();

  // Pick the drawer. A positive identity match always wins. Failing that, a
  // drawer that appeared in response to OUR click on THIS profile's Message
  // button is acceptable on provenance — but only if it told us nothing either
  // way. A drawer that names someone else is never used, fresh or not, and
  // neither is a pre-existing drawer we can't identify.
  let rejected = '';
  const picked = await pollFor(() => {
    const all = findDrawerComposers();
    const ordered = [...all.filter((c) => !before.has(c)), ...all.filter((c) => before.has(c))];
    let provisional: { composer: HTMLElement; scope: HTMLElement; ident: DrawerIdentity; why: string; fresh: boolean } | null = null;
    for (const c of ordered) {
      const scope = drawerScope(c);
      const ident = drawerIdentity(scope);
      const fresh = !before.has(c);
      const v = verifyDrawer(ident, pageIds, storedIds, profileName);
      if (v.verdict === 'match') return { composer: c, scope, ident, why: v.why, fresh };
      // Held back for a few seconds: a drawer that has only just opened often
      // hasn't rendered its header or thread link yet, and accepting it on
      // provenance immediately would throw away the identity check that is
      // about to become available.
      if (v.verdict === 'unknown' && fresh && !provisional && Date.now() - clickedAt > 5_000) {
        provisional = { composer: c, scope, ident, why: `opened by our click on this profile's Message button (${v.why})`, fresh };
      }
      rejected = `${v.verdict}: ${v.why}`;
    }
    return provisional;
  }, 15_000, 500);

  if (!picked) {
    const open = findDrawerComposers().length;
    stamp(`no drawer could be confirmed as this contact (${open} drawer(s) on page; last check: ${rejected || 'none opened'})`);
    return open === 0
      ? { ok: false, error: 'Message drawer did not open', failureKind: 'no-composer', log }
      : { ok: false, error: 'Could not confirm the chat drawer belongs to this contact — nothing was typed', failureKind: 'unconfirmed', log };
  }
  stamp(`drawer accepted for this contact: ${picked.why} (freshly opened=${picked.fresh})`);

  // The drawer links the conversation Facebook considers current — that's the
  // id future sends should use.
  if (picked.ident.threadIds.length === 1 && picked.ident.threadIds[0] !== threadId) {
    const saved = await saveResolvedThreadId(threadId, picked.ident.threadIds[0], picked.ident.e2ee);
    stamp(`drawer belongs to thread ${picked.ident.threadIds[0]} (saved for ${threadId}=${saved})`);
  }

  const composer = picked.composer;
  const res = await typeSendAndConfirm(composer, picked.scope, message, dryRun, stamp, opts, () => {
    // Messenger can swap the drawer's composer element on send; re-find it
    // within this same, already-verified drawer rather than page-wide.
    const live = picked.scope.querySelector<HTMLElement>('[contenteditable="true"][role="textbox"]');
    return live && isMessageComposer(live) ? live : null;
  });
  if (!res.ok) {
    return { ok: false, error: res.error, failureKind: res.failureKind, deliveryStatus: res.deliveryStatus, sentAs: res.sentAs, log };
  }
  try { await markContacted(threadId, { message, dryRun }, false, opts.logTo); } catch { /* non-fatal */ }
  if (!dryRun) noteReadState(threadId, 'unread');
  return { ok: true, deliveryStatus: res.deliveryStatus, sentAs: res.sentAs, log };
}

interface ProfileResolveResult {
  ok: boolean;
  threadId?: string;
  chatUrl?: string;
  name?: string;
  error?: string;
  log: string[];
}

// Read the canonical thread id off the profile page we're sitting on, and
// record it against the contact whose send failed so the retry (and every
// later send) targets the URL Facebook actually uses.
async function resolveProfileThreadFor(requestedThreadId: string): Promise<ProfileResolveResult> {
  const log: string[] = [];
  const stamp = (m: string) => log.push(`[${new Date().toISOString()}] ${m}`);
  stamp(`resolving profile thread id at ${window.location.href}`);

  if (!isProfilePage()) {
    return { ok: false, error: 'Not on a Facebook profile page', log };
  }
  const threadId = await pollFor(() => getProfilePageThreadId(), 12_000, 500);
  if (!threadId) {
    stamp('no thread id could be read from this profile');
    return { ok: false, error: 'Could not read a thread id from the profile page', log };
  }
  stamp(`profile thread id = ${threadId}`);
  if (requestedThreadId && threadId !== requestedThreadId) {
    // A profile's fbid is an account id, which lives on the classic route.
    const saved = await saveResolvedThreadId(requestedThreadId, threadId, false);
    stamp(`recorded ${requestedThreadId} → ${threadId} (saved=${saved})`);
  }
  return {
    ok: true,
    threadId,
    chatUrl: `https://www.facebook.com/messages/t/${threadId}/`,
    name: getProfilePageName(),
    log,
  };
}

// ---- Birthdays (BETA): read facebook.com/events/birthdays ----
//
// The page's inline JSON holds ~3 months; the rest arrives in Facebook's own
// GraphQL responses as the page scrolls, which public/birthdayHook.js (page
// world) forwards here. Scroll until all twelve month cards are on the page
// and nothing new has come in for a few rounds. See birthdays.ts.

const MONTH_HEADING_RE = /^(January|February|March|April|May|June|July|August|September|October|November|December)$/;

async function scanBirthdaysPage(budgetMs: number): Promise<BirthdayScanReport> {
  const log: string[] = [];
  if (!/^\/events\/birthdays/i.test(window.location.pathname)) {
    return { ok: false, error: 'Not on the Facebook Birthdays page', entries: [], monthsSeen: 0, log };
  }
  const found = new Map<string, BirthdayEntry>();
  const onMessage = (ev: MessageEvent) => {
    if (ev.source !== window || !ev.data || ev.data.source !== 'crm-birthdays' || typeof ev.data.text !== 'string') return;
    parseBirthdayPayload(ev.data.text, found);
  };
  window.addEventListener('message', onMessage);
  try {
    window.postMessage({ source: 'crm-birthdays-replay' }, window.location.origin);
    await pollFor(() => document.querySelector('[role="main"]'), 15_000, 500);
    document.querySelectorAll('script[type="application/json"]').forEach((el) => {
      const t = el.textContent || '';
      if (t.indexOf('"birthdate"') < 0) return;
      const before = found.size;
      parseBirthdayPayload(t.replace(/\n/g, ' '), found);
      if (found.size === before) parseBirthdayText(t, found);
    });
    log.push(`inline: ${found.size}`);
    const deadline = Date.now() + Math.max(20_000, budgetMs || 0);
    let still = 0;
    let last = -1;
    while (Date.now() < deadline) {
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(1500);
      const months = new Set([...document.querySelectorAll('h2,h3,[role="heading"]')]
        .map((h) => (h.textContent || '').trim()).filter((t) => MONTH_HEADING_RE.test(t)));
      still = found.size === last ? still + 1 : 0;
      last = found.size;
      if (months.size >= 12 && still >= 3) break;
    }
    const monthsSeen = new Set([...found.values()].map((e) => e.month)).size;
    log.push(`total: ${found.size}, months with data: ${monthsSeen}`);
    return { ok: found.size > 0, ...(found.size ? {} : { error: 'No birthdays found on the page' }), entries: [...found.values()], monthsSeen, log };
  } finally {
    window.removeEventListener('message', onMessage);
  }
}

// The long-running requests the background worker can make of this page.
// Returns a promise for anything it handles, or null when the request isn't
// ours — so both transports below (one-shot message and Port) can share it.
function handleCrmRequest(request: any): Promise<unknown> | null {
  const payload = request?.payload || {};
  const guard: DupGuard | undefined =
    payload.skipIfDelivered === 'sent-only' || payload.skipIfDelivered === 'not-failed' ? payload.skipIfDelivered : undefined;
  const skipIfUnread = !!payload.skipIfUnread;
  const holdIfTheirTurn = !!payload.holdIfTheirTurn;
  const requireSender: SenderRequirement | undefined = typeof payload.requireSender?.requirePage === 'boolean'
    ? {
        requirePage: payload.requireSender.requirePage,
        pageId: typeof payload.requireSender.pageId === 'string' ? payload.requireSender.pageId : undefined,
      }
    : undefined;
  const logTo = typeof payload.logTo === 'string' && payload.logTo ? payload.logTo : undefined;
  switch (request?.type) {
    case 'CRM_SEND_MESSAGE':
      return performAutomatedSend(String(payload.threadId), String(payload.message), !!payload.dryRun, { skipIfDelivered: guard, skipIfUnread, holdIfTheirTurn, requireSender, observeAs: String(payload.threadId), logTo });
    case 'CRM_SEND_VIA_DRAWER':
      return performDrawerSend(String(payload.threadId), String(payload.message), !!payload.dryRun, { skipIfDelivered: guard, skipIfUnread, holdIfTheirTurn, requireSender, observeAs: String(payload.threadId), logTo });
    case 'CRM_GET_SENDER_IDENTITY':
      return Promise.resolve(currentSenderIdentity());
    case 'CRM_RESOLVE_PROFILE':
      return resolveProfileThreadFor(String(payload.threadId || ''));
    case 'CRM_CHECK_DELIVERY':
      return checkDelivery(String(payload.message || ''));
    case 'CRM_SCAN_READ_STATES':
      return scanReadStates(
        Array.isArray(payload.threadIds) ? payload.threadIds.map(String) : [],
        Number(payload.budgetMs) || 0,
        Array.isArray(payload.aliasGroups)
          ? payload.aliasGroups.filter(Array.isArray).map((g: unknown[]) => g.map(String))
          : [],
      );
    case 'CRM_SCAN_BIRTHDAYS':
      return scanBirthdaysPage(Number(payload.budgetMs) || 0);
    case 'CRM_SCAN_UNREAD_THREADS':
      return scanUnreadThreads(Number(payload.depth) || 0, Number(payload.budgetMs) || 0);
    default:
      return null;
  }
}

if (isExtensionAlive()) {
  try {
    chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
      if (!request || typeof request.type !== 'string') return;

      if (request.type === 'CRM_PING') {
        sendResponse({
          pong: true,
          threadId: getActiveThreadId(),
          url: window.location.href,
          ready: isMessagesPage(),
          // The recovery path parks the sender tab on a profile page, which is
          // "ready" for a different set of requests than a thread page.
          onProfile: isProfilePage(),
        });
        return; // synchronous
      }

      // Stopping a scan has to arrive while the scan itself is still occupying
      // its port, so it comes in on the one-shot listener and only sets a flag.
      // The scan notices at its next scroll and returns what it has — a partial
      // report is a real result, not a failure.
      if (request.type === 'CRM_CANCEL_READ_SCAN') {
        readScanCancelled = true;
        sendResponse({ ok: true });
        return; // synchronous
      }

      const handled = handleCrmRequest(request);
      if (handled) {
        handled
          .then((res) => sendResponse(res))
          .catch((e) => sendResponse({ ok: false, error: 'Exception: ' + String(e), log: [String(e)] }));
        return true; // async response
      }
    });
  } catch (e) {
    console.warn('[CRM] Failed to register send-message listener:', e);
  }

  // A send-and-validate cycle can run 30s+ (composer/confirmation polling),
  // which regularly outlives a plain chrome.tabs.sendMessage round trip once
  // the MV3 service worker's idle timer fires — the background script then
  // sees the callback error out with "message port closed" and reports the
  // send as failed even though we're still typing. An open chrome.runtime
  // Port is treated as ongoing activity and keeps the service worker alive
  // for as long as it stays connected, so every long-running request (send,
  // drawer send, profile resolve) is also served over a port; the one-shot
  // listener above stays for CRM_PING and as a fallback for older background
  // builds.
  try {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== 'crm-send') return;
      port.onMessage.addListener((request) => {
        const handled = handleCrmRequest(request);
        if (!handled) return;
        handled
          .then((res) => { try { port.postMessage(res); } catch { /* port gone */ } })
          .catch((e) => { try { port.postMessage({ ok: false, error: 'Exception: ' + String(e), log: [String(e)] }); } catch { /* port gone */ } });
      });
    });
  } catch (e) {
    console.warn('[CRM] Failed to register send-message port listener:', e);
  }
}

console.log('[CRM] Content script loaded, document.readyState:', document.readyState);
if (document.readyState === 'loading') {
  console.log('[CRM] Waiting for DOMContentLoaded...');
  document.addEventListener('DOMContentLoaded', init);
} else {
  console.log('[CRM] Document already loaded, running init immediately');
  init();
}
