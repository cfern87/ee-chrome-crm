// Typed store mutations.
//
// WHY THIS EXISTS: content scripts used to edit the CRM by loading the whole
// store, mutating the object in memory, and writing the whole thing back. With
// one tab that is merely wasteful. With several it loses data, because each tab
// holds its own snapshot and a Drive write replaces the entire file:
//
//   1. Tab A renames a contact and saves.
//   2. Tab B — whose snapshot predates the rename — captures a chat URL on the
//      sidebar's routine 2s pass and saves ITS whole store.
//   3. Tab B's copy, still carrying the old name, is now the canonical one.
//
// Nothing in that sequence is a conflict a merge could resolve: both writes are
// "the whole store", so the later one simply wins. The same shape erased
// deletes and tag edits.
//
// So content scripts no longer write stores — they describe *intent* ("add
// these tags to this contact") and the background applies it against a freshly
// loaded store. Two tabs editing different contacts no longer touch each
// other's records at all, and two tabs editing the same one are serialized by
// the background's mutation lock rather than racing.
//
// Everything here is pure: no chrome, no DOM, no I/O. The background owns the
// load/save around it.

import { readCollapsedSections, withSectionCollapsed, PANEL_COLLAPSED_KEY, type PanelSection } from './panelSections';
import { appendHistory, automationRunArg, messageArg, type AutomationChange, type AutomationRunInfo } from './history';
import type { Store, Conversation, Tag, NameDiag } from './storage';
import {
  addTagsWithChoice, removeTagsFrom, tombstone,
  readPinnedContacts, PINNED_CONTACTS_KEY, MAX_PINNED_CONTACTS,
} from './storage';
import { buildThreadIndex } from './contacts';
import { sidecarStampKey } from './settingsMerge';
import { applyUiMutation, type UiMutation } from './uiPrefs';
import { looksLikeName, isDamagedName } from './names';
import { profileKey } from './csv';
import {
  trackerById, placeIn, recordSent, recordResponse, moveTo, removeFrom, dismissRule, markConverted, unmarkConverted, nodeById, addResponse, putTracker, sweepFlowTemplates,
  readTrackers, writeTrackers, normalizeTracker,
  type Outcome, type TrackerResponse, type TrackerNode, type Tracker,
} from './tracker';
import { readTemplates, writeTemplates, type MessageTemplate } from './templates';
import {
  tasksOf, normalizeTask, patchTask, pruneDoneTasks,
  type FollowUpTask, type TaskPatch,
} from './tasks';

/** A Facebook profile read off a Messenger conversation's header. */
export interface ThreadProfile {
  profileUrl?: string;
  fbUserId?: string;
  fbUsername?: string;
}

export type Mutation =
  // Create-or-update the contact for a Messenger sidebar thread. `allowCreate`
  // is false when auto-capture is off or the user removed this person.
  | {
      op: 'upsertContact';
      threadId: string;
      chatUrl?: string;
      name?: string;
      allowCreate: boolean;
      // Capture diagnostics, recorded ONLY when this actually creates the
      // contact — see NameDiag. Ignored on an update, where the interesting
      // moment has already passed.
      diag?: NameDiag;
      // Who the open chat is with, read off the conversation header. Saved on
      // the contact, and used to recognise a contact another team member
      // already captured under their own (different) chat id.
      profile?: ThreadProfile;
      // Team workspaces: the member doing this (stamped by the background).
      // Their chat goes into memberChats rather than over the shared link.
      member?: string;
    }
  // The user accepted (adopt) or turned down (decline) the panel's suggestion
  // to use the name the open conversation's header shows. The ONLY way a page
  // read renames a contact whose stored name is fine — see upsertContact.
  | { op: 'adoptPageName'; conversationId: string; name: string }
  | { op: 'declinePageName'; conversationId: string; name: string }
  // Attach a legacy/vanity-keyed contact to the real Messenger thread id.
  | { op: 'bindThread'; conversationId: string; threadId: string; chatUrl?: string }
  // Add a contact seen on a Facebook profile page, reusing an existing record
  // when the profile already matches one.
  | {
      op: 'addProfileContact';
      profileUrl: string;
      name: string;
      pageThreadId?: string | null;
      urlThreadId?: string | null;
      urlThreadNumeric?: boolean;
      diag?: NameDiag;
    }
  | { op: 'addTags'; conversationId: string; tagIds: string[] }
  | { op: 'removeTags'; conversationId: string; tagIds: string[] }
  | { op: 'createTag'; tag: Tag; attachTo?: string }
  | { op: 'renameContact'; conversationId: string; name: string }
  // Set (or clear, when value is '') one custom field on a contact.
  | { op: 'setCustomField'; conversationId: string; fieldId: string; value: string }
  // Replace a stored name that isn't a name (a heading scraped before the
  // profile header rendered, or the 'Unknown' sentinel) with a real one.
  | { op: 'repairName'; conversationId: string; name: string }
  // Archive or unarchive a contact. Exists because preset actions (presets.ts)
  // can include it; the dashboard still archives through a whole-store write.
  | { op: 'setArchived'; conversationId: string; archived: boolean }
  // Pin/unpin a contact in the toolbar popup. A mutation rather than a
  // whole-store write because the popup is the only thing that sends it, and
  // the popup's snapshot of the store is up to 5s stale (it polls) — writing
  // that back wholesale is exactly the clobber mutations.ts exists to stop.
  | { op: 'setPinned'; conversationId: string; pinned: boolean }
  // "Run another action" step (presets.ts). Changes nothing in the store: the
  // background reads it out of the batch and queues that action's run.
  | { op: 'runAction'; conversationId: string; automationId: string }
  // Collapse or expand one Messenger-panel section for the whole account (panelSections.ts).
  | { op: 'setPanelSectionCollapsed'; section: PanelSection; collapsed: boolean }
  // Hide or show one funnel bar in this contact's panel (Conversation.hiddenFunnels).
  | { op: 'setFunnelHidden'; conversationId: string; groupId: string; hidden: boolean }
  // Forget any hide/show choice made for this funnel on this contact, so it
  // follows the group's "hidden by default" setting again.
  | { op: 'resetFunnelVisibility'; conversationId: string; groupId: string }
  | { op: 'deleteContact'; conversationId: string }
  // `message` is the exact text a campaign sent, logged with the history event;
  // manual sends leave it out.
  // `manual`: the user sent it themselves from Messenger (a real key press or
  // click), which fires "message sent" action triggers (background.ts).
  /**
   * `at`: when the message actually went out. A send recorded late (the
   * content script's outbox replaying it after the worker stalled) stamps
   * that time, and one already at or past it is a no-op, so a replay is safe.
   */
  | { op: 'markContacted'; conversationId: string; message?: string; dryRun?: boolean; manual?: boolean; at?: number }
  // A campaign was queued: log each recipient's exact (already rendered)
  // message in their history, before anything is sent.
  | { op: 'logQueued'; entries: Array<{ conversationId: string; message: string }>; dryRun?: boolean; at: number }
  // Record a quick action's webhook POST in the contact's history ('w' sent,
  // 'x' failed). `arg` is the HTTP status, or a short failure reason.
  | { op: 'logWebhook'; conversationId: string; ok: boolean; arg?: string; at: number }
  // An automation run touched these contacts ('a' events; see history.ts).
  // `at` is when the run's actions started.
  | {
      op: 'logAutomationRun'; at: number;
      run: Omit<AutomationRunInfo, 'changes'>;
      entries: Array<{ conversationId: string; changes: AutomationChange[] }>;
    }
  | { op: 'setResolvedThread'; conversationId: string; threadId: string; chatUrl?: string; member?: string }
  // Point a contact at a chat URL that has just been proven to work, without
  // touching its thread ids — the e2ee repair, where the id was right all along
  // and only the route was wrong (see threadUrl.ts).
  | { op: 'setChatUrl'; conversationId: string; chatUrl: string; member?: string }
  // Record what Messenger last showed about OUR last message in one or more
  // threads. Batched because the sweep that produces these reports everything
  // it can see in one pass, and one mutation is one store lock rather than
  // twenty.
  | { op: 'observeReadStates'; observations: ReadStateObservation[] }
  // Follow-up tasks (tasks.ts). The task is built by the SENDER — id and
  // stamps included — so the optimistic preview and the background's result
  // agree on the id, and the panel can address the task it just created.
  | { op: 'addTask'; conversationId: string; task: FollowUpTask }
  | { op: 'updateTask'; conversationId: string; taskId: string; patch: TaskPatch }
  | { op: 'deleteTask'; conversationId: string; taskId: string }
  // Tick off every open task on the contact — what a "they replied" preset
  // means by "done with the follow-ups".
  | { op: 'completeOpenTasks'; conversationId: string }
  // Upgrade every contact whose stored profile URL matches this page with the
  // canonical thread id read off it.
  | { op: 'resolveProfileThread'; profileKey: string; threadId: string; chatUrl: string }
  // Conversation tracker (beta, tracker.ts). A contact's place in a flow…
  //   trackerPlace — put them in a flow at a step (left alone if already in
  //                  it, unless `restart`)
  //   trackerSent  — a step's message went out, as version `versionId`
  //                  (and message `variantId` of a split-tested step)
  //   trackerRespond — they answered `nodeId`; a `responseId` from the flow
  //                  decides where they go next (read from the flow when this
  //                  is applied, so a just-edited arrow is honoured)
  //   trackerMove / trackerRemove — by hand
  | { op: 'trackerPlace'; conversationId: string; trackerId: string; nodeId?: string; restart?: boolean }
  | { op: 'trackerSent'; conversationId: string; trackerId: string; nodeId: string; versionId?: string; variantId?: string }
  | { op: 'trackerRespond'; conversationId: string; trackerId: string; nodeId: string; responseId?: string; outcome: Outcome; label?: string }
  | { op: 'trackerMove'; conversationId: string; trackerId: string; nodeId: string }
  | { op: 'trackerRemove'; conversationId: string; trackerId: string }
  //   trackerConvert / trackerUnconvert — mark them converted by hand (or by
  //   confirming the flow's "also converted when" rule), or undo that
  //   trackerNotYet — they match that rule but haven't converted: stop asking
  | { op: 'trackerConvert'; conversationId: string; trackerId: string }
  | { op: 'trackerUnconvert'; conversationId: string; trackerId: string }
  | { op: 'trackerNotYet'; conversationId: string; trackerId: string }
  // …and the flow itself. trackerAddResponse is "add it to the flow" from a
  // contact: the response, plus the new step (and its message template) it
  // leads to when one was made for it, applied together so a trackerRespond
  // later in the same batch already sees the arrow.
  | { op: 'trackerAddResponse'; trackerId: string; response: TrackerResponse; node?: TrackerNode; template?: MessageTemplate }
  // The builder's edits: a whole flow (and any templates it created or
  // revised) saved as records — merged against a fresh store, never a stale one.
  | { op: 'trackerSave'; tracker: Tracker; templates?: MessageTemplate[] }
  | { op: 'trackerDelete'; trackerId: string }
  | { op: 'templateSave'; template: MessageTemplate }
  // How the user likes things shown. Always sent to the Personal workspace.
  | UiMutation;

/**
 * One sighting of a thread's read state, as seen in the Messenger DOM.
 *
 * `state: 'unknown'` is worth sending rather than dropping at the source: it
 * is how the applier learns that a thread WAS looked at and had nothing to
 * say, which is different from a thread nobody has passed by. It still never
 * overwrites a recorded state — see the op.
 */
export interface ReadStateObservation {
  threadId: string;
  /**
   * 'read'/'unread' are about OUR last outgoing message; 'responded' means the
   * thread holds a message we haven't opened, which is them writing back. See
   * Conversation.readState for why all three share one field.
   */
  state: 'read' | 'unread' | 'responded' | 'unknown';
  /** When it was seen (epoch ms). */
  at: number;
}

// Most contacts one pass may rewrite. A sweep sees everything on screen at
// once, and the first sweep after this feature ships has an opinion about
// every one of them — several hundred contacts would be several hundred sync
// item writes in one go, which is how you trip chrome.storage's write quota.
// The pass is idempotent and runs again, so a cap costs nothing but time.
//
// Exported because the on-demand scan (readScan.ts) has to chunk to it. The
// scan is NOT idempotent in the same forgiving way — it is a one-shot job the
// user is watching a progress bar for — so it splits its findings into ops of
// this size rather than handing over one batch that would be silently cut off
// at 25.
export const MAX_READ_STATE_WRITES = 25;

export interface MutationOutcome {
  store: Store;
  changed: boolean;
  /** Store key of the contact the mutation landed on, when there is one. */
  conversationId?: string;
}

/** Shallow-copy the store so callers never mutate the one they were handed. */
function copy(store: Store): Store {
  return {
    ...store,
    conversations: { ...store.conversations },
    tags: { ...store.tags },
    tagGroups: { ...store.tagGroups },
    fieldDefs: { ...store.fieldDefs },
    savedSearches: { ...store.savedSearches },
    notes: { ...store.notes },
    settings: { ...store.settings },
    deleted: { ...(store.deleted || {}) },
  };
}

/**
 * The contact that owns `threadId`, matching store key first and then any of
 * the aliases a contact can answer to (see contacts.threadAliases). Returns the
 * store KEY, which is what every other op addresses records by.
 */
function ownerIdFor(store: Store, threadId: string): string | null {
  if (store.conversations[threadId]) return threadId;
  const hit = buildThreadIndex(store).get(threadId.toLowerCase());
  return hit ? hit.id : null;
}

function findByProfile(store: Store, profileUrl: string, pageThreadId?: string | null): Conversation | null {
  const pk = profileKey(profileUrl);
  if (pk) {
    for (const conv of Object.values(store.conversations)) {
      if (profileKey(conv.profileUrl) === pk) return conv;
    }
  }
  if (pageThreadId) {
    const id = ownerIdFor(store, pageThreadId);
    if (id) return store.conversations[id];
  }
  return null;
}

/** Whether a store is a team workspace's (its load stamp says so). Member chats only apply there. */
function inTeam(store: Store): boolean {
  return !!store.workspace && store.workspace !== 'personal';
}

/** The contact a header profile points at: by account id, username, or profile URL. */
function findByThreadProfile(store: Store, p: ThreadProfile | undefined): string | null {
  if (!p) return null;
  for (const id of [p.fbUserId, p.fbUsername]) {
    if (!id) continue;
    const hit = ownerIdFor(store, id);
    if (hit) return hit;
  }
  if (p.profileUrl) {
    const pk = profileKey(p.profileUrl);
    if (pk) for (const c of Object.values(store.conversations)) if (profileKey(c.profileUrl) === pk) return c.id;
  }
  return null;
}

/** Fill in the profile fields a contact is missing. Returns whether anything changed. */
function backfillProfile(conv: Conversation, p: ThreadProfile | undefined): boolean {
  if (!p) return false;
  let changed = false;
  if (p.fbUserId && !conv.fbUserId) { conv.fbUserId = p.fbUserId; changed = true; }
  if (p.fbUsername && !conv.fbUsername) { conv.fbUsername = p.fbUsername; changed = true; }
  if (p.profileUrl && !conv.profileUrl) { conv.profileUrl = p.profileUrl; changed = true; }
  return changed;
}

/** Record `member`'s own chat on a contact. Returns whether anything changed. */
function setMemberChat(conv: Conversation, member: string, threadId: string, chatUrl: string | undefined): boolean {
  const cur = conv.memberChats?.[member];
  if (cur && cur.threadId === threadId && (!chatUrl || cur.chatUrl === chatUrl)) return false;
  conv.memberChats = { ...(conv.memberChats || {}), [member]: { threadId, ...(chatUrl || cur?.chatUrl ? { chatUrl: chatUrl || cur?.chatUrl } : {}) } };
  return true;
}

function applyOne(store: Store, m: Mutation, now: number): MutationOutcome {
  switch (m.op) {
    case 'upsertContact': {
      // A chat id we don't know may still be someone we have — a teammate's
      // capture of the same person, under THEIR chat id — so match the
      // conversation header's profile before creating anyone.
      const ownerId = ownerIdFor(store, m.threadId) || findByThreadProfile(store, m.profile);
      const memberMode = !!m.member && inTeam(store);

      if (ownerId) {
        const conv = { ...store.conversations[ownerId] };
        let changed = backfillProfile(conv, m.profile);
        if (memberMode) {
          // In a team this member's chat is theirs alone: recorded under them,
          // never over the shared link or another member's thread id.
          if (setMemberChat(conv, m.member!, m.threadId, m.chatUrl)) changed = true;
        } else {
          // Adopt this sidebar thread id onto the existing record rather than
          // making a second copy of the same person.
          if (ownerId !== m.threadId && conv.resolvedThreadId !== m.threadId) {
            conv.resolvedThreadId = m.threadId;
            conv.participantId = m.threadId;
            changed = true;
          }
          if (m.chatUrl && m.chatUrl !== conv.chatUrl) {
            conv.chatUrl = m.chatUrl;
            changed = true;
          }
        }
        // Names are written ONCE, when the contact is created (below). After
        // that a page read may only REPAIR a stored name that is damaged (see
        // isDamagedName: 'Unknown', page chrome, one of the user's own tag
        // names scraped off our chips, a post header). A fine name is never
        // replaced from a read: real name changes go through the panel's
        // suggestion (adoptPageName), and the user's own edits through
        // renameContact. A hand-set name is never repaired either.
        //
        // This used to keep a direct store-key hit "in step with what Messenger
        // shows", which gave every read a vote: the panel re-reads on each of
        // its many renders, so a single bad read ("Draft", off an unsent-draft
        // preview) renamed the contact, synced to every tab, and the next clean
        // read renamed it back — while the name reader grew one more special
        // case per Facebook layout. Write-once makes a bad read at worst a bad
        // first capture, which the suggestion then offers to fix.
        const mayTakeName =
          !conv.nameManual &&
          isDamagedName(conv.participantName, Object.values(store.tags).map((t) => t.name));
        if (m.name && m.name !== 'Unknown' && mayTakeName && conv.participantName !== m.name) {
          conv.participantName = m.name;
          changed = true;
        }
        if (!changed) return { store, changed: false, conversationId: ownerId };
        conv.updatedAt = now;
        const next = copy(store);
        next.conversations[ownerId] = conv;
        return { store: next, changed: true, conversationId: ownerId };
      }

      if (!m.allowCreate) return { store, changed: false };

      const next = copy(store);
      next.conversations[m.threadId] = {
        id: m.threadId,
        participantName: m.name || 'Unknown',
        participantId: m.threadId,
        lastMessage: '',
        lastMessageTime: now,
        tags: [],
        archived: false,
        createdAt: now,
        updatedAt: now,
        chatUrl: m.chatUrl,
        ...(m.diag ? { nameDiag: m.diag } : {}),
        ...(m.profile?.fbUserId ? { fbUserId: m.profile.fbUserId } : {}),
        ...(m.profile?.fbUsername ? { fbUsername: m.profile.fbUsername } : {}),
        ...(m.profile?.profileUrl ? { profileUrl: m.profile.profileUrl } : {}),
        ...(memberMode ? { memberChats: { [m.member!]: { threadId: m.threadId, ...(m.chatUrl ? { chatUrl: m.chatUrl } : {}) } } } : {}),
      };
      // Re-adding someone clears their tombstone, so the merge can't undo it.
      delete next.deleted[m.threadId];
      return { store: next, changed: true, conversationId: m.threadId };
    }

    case 'bindThread': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      if (conv.resolvedThreadId === m.threadId && (!m.chatUrl || conv.chatUrl === m.chatUrl)) {
        return { store, changed: false, conversationId: m.conversationId };
      }
      const next = copy(store);
      next.conversations[m.conversationId] = {
        ...conv,
        resolvedThreadId: m.threadId,
        participantId: m.threadId,
        chatUrl: m.chatUrl ?? conv.chatUrl,
        updatedAt: now,
      };
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'setResolvedThread': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      if (m.member && inTeam(store)) {
        const c = { ...conv };
        if (!setMemberChat(c, m.member, m.threadId, m.chatUrl ?? `https://www.facebook.com/messages/t/${m.threadId}/`)) {
          return { store, changed: false, conversationId: m.conversationId };
        }
        const next = copy(store);
        next.conversations[m.conversationId] = { ...c, updatedAt: now };
        return { store: next, changed: true, conversationId: m.conversationId };
      }
      if (conv.resolvedThreadId === m.threadId && (!m.chatUrl || conv.chatUrl === m.chatUrl)) {
        return { store, changed: false, conversationId: m.conversationId };
      }
      const next = copy(store);
      next.conversations[m.conversationId] = {
        ...conv,
        resolvedThreadId: m.threadId,
        participantId: m.threadId,
        chatUrl: m.chatUrl ?? `https://www.facebook.com/messages/t/${m.threadId}/`,
        updatedAt: now,
      };
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'setChatUrl': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      if (m.member && inTeam(store)) {
        const c = { ...conv };
        const threadId = c.memberChats?.[m.member]?.threadId || (m.chatUrl.match(/\/t\/([^/?#]+)/)?.[1] ?? c.id);
        if (!setMemberChat(c, m.member, threadId, m.chatUrl)) return { store, changed: false, conversationId: m.conversationId };
        const next = copy(store);
        next.conversations[m.conversationId] = { ...c, updatedAt: now };
        return { store: next, changed: true, conversationId: m.conversationId };
      }
      if (conv.chatUrl === m.chatUrl) return { store, changed: false, conversationId: m.conversationId };
      const next = copy(store);
      next.conversations[m.conversationId] = { ...conv, chatUrl: m.chatUrl, updatedAt: now };
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    // Fold a batch of read-state sightings into the contacts they belong to.
    //
    // Three rules, and all three exist to keep an observational field from
    // becoming a source of churn or of confident wrong answers:
    //
    //   * A sighting NEVER creates a contact. The sweep sees every thread in
    //     the sidebar, including people who aren't in the CRM and shouldn't be
    //     dragged into it by having glanced at them.
    //   * 'unknown' never overwrites a state we already have. It means "the
    //     thread didn't say", which is not the same as "not read" — treating
    //     it as one would flip half the CRM to unknown every time a pane was
    //     read before it finished rendering.
    //   * An observation that agrees with what's stored writes nothing. That
    //     is the common case by a wide margin: the sweep re-reports the same
    //     answer every pass, and each no-op costs one comparison instead of a
    //     store write, a sync item and a Drive upload.
    //
    // The write does bump `updatedAt`. It has to: that stamp is what the
    // cross-machine merge resolves records by, and a change that didn't move
    // it could be silently reverted by another machine's older copy — then
    // re-observed here, then reverted again. A field that flaps between two
    // machines forever is the write-back loop, just wearing a different hat.
    case 'observeReadStates': {
      let next: Store | null = null;
      let writes = 0;
      for (const ob of m.observations) {
        if (writes >= MAX_READ_STATE_WRITES) break;
        if (ob.state === 'unknown') continue;
        const ownerId = ownerIdFor(next || store, ob.threadId);
        if (!ownerId) continue;
        const conv = (next || store).conversations[ownerId];
        if (ob.state === 'responded') {
          // Already 'responded': the same reply seen again, so leave the record
          // (and the sync) alone. Contact protection reads readStateAt as the
          // reply time for those (contactPolicy.ts).
          if (conv.readState === 'responded') continue;
          next = next || copy(store);
          // lastReplyAt is sticky: answering them replaces readState, but
          // contact protection still times the quiet spell from the reply.
          next.conversations[ownerId] = {
            ...conv,
            readState: 'responded',
            readStateAt: ob.at,
            lastReplyAt: Math.max(conv.lastReplyAt || 0, ob.at),
            updatedAt: now,
          };
          writes++;
          continue;
        }
        if (conv.readState === ob.state) continue;
        next = next || copy(store);
        next.conversations[ownerId] = {
          ...conv,
          readState: ob.state,
          readStateAt: ob.at,
          updatedAt: now,
        };
        writes++;
      }
      if (!next) return { store, changed: false };
      return { store: next, changed: true };
    }

    case 'addProfileContact': {
      const existing = findByProfile(store, m.profileUrl, m.pageThreadId);
      if (existing) {
        // Backfill what this page tells us, so the match is direct next time.
        const conv = { ...existing };
        let changed = false;
        if (!conv.profileUrl) { conv.profileUrl = m.profileUrl; changed = true; }
        if (m.pageThreadId && conv.id !== m.pageThreadId && conv.resolvedThreadId !== m.pageThreadId) {
          conv.resolvedThreadId = m.pageThreadId;
          changed = true;
        }
        if (m.pageThreadId && /^\d+$/.test(m.pageThreadId) && !conv.fbUserId) {
          conv.fbUserId = m.pageThreadId;
          changed = true;
        }
        if (m.urlThreadId && !m.urlThreadNumeric && !conv.fbUsername) {
          conv.fbUsername = m.urlThreadId;
          changed = true;
        }
        if (!changed) return { store, changed: false, conversationId: conv.id };
        conv.updatedAt = now;
        const next = copy(store);
        next.conversations[conv.id] = conv;
        return { store: next, changed: true, conversationId: conv.id };
      }

      // The id scheme (imp_<key>_<rand>) is shared with CSV import — not because
      // this IS an import, but so a contact added this way lines up under the
      // same synthetic-id convention if a CSV row for the same person turns up
      // later. `source` below is what actually records how they got here.
      const pk = profileKey(m.profileUrl) || Math.random().toString(36).slice(2);
      const id =
        m.pageThreadId ||
        m.urlThreadId ||
        `imp_${pk.replace(/[^a-z0-9]+/gi, '_').slice(0, 40)}_${Math.random().toString(36).slice(2, 6)}`;
      const next = copy(store);
      next.conversations[id] = {
        id,
        participantName: m.name || 'Unknown',
        participantId: id,
        lastMessage: '',
        lastMessageTime: now,
        tags: [],
        profileUrl: m.profileUrl,
        chatUrl: m.pageThreadId
          ? `https://www.facebook.com/messages/t/${m.pageThreadId}/`
          : m.urlThreadId
            ? `https://www.facebook.com/messages/t/${m.urlThreadId}/`
            : undefined,
        fbUserId: m.pageThreadId && /^\d+$/.test(m.pageThreadId) ? m.pageThreadId : undefined,
        fbUsername: m.urlThreadId && !m.urlThreadNumeric ? m.urlThreadId : undefined,
        // This is the "+ Add to CRM" button on a profile page, not a CSV row —
        // see the Conversation.source comment in storage.ts for why these were
        // ever conflated.
        source: 'profile',
        archived: false,
        createdAt: now,
        updatedAt: now,
        ...(m.diag ? { nameDiag: m.diag } : {}),
      };
      delete next.deleted[id];
      return { store: next, changed: true, conversationId: id };
    }

    case 'addTags': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const updated = addTagsWithChoice(conv, m.tagIds, store, now);
      if (updated === conv) return { store, changed: false, conversationId: m.conversationId };
      const next = copy(store);
      next.conversations[m.conversationId] = updated;
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'removeTags': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const updated = removeTagsFrom(conv, m.tagIds, now);
      if (updated === conv) return { store, changed: false, conversationId: m.conversationId };
      const next = copy(store);
      next.conversations[m.conversationId] = updated;
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'createTag': {
      const next = copy(store);
      // Stamped here rather than trusted from the caller, so a tag created in
      // the in-page panel merges by recency like every other definition record.
      next.tags[m.tag.id] = { ...m.tag, updatedAt: now };
      if (m.attachTo) {
        const conv = next.conversations[m.attachTo];
        if (conv) next.conversations[m.attachTo] = addTagsWithChoice(conv, [m.tag.id], next, now);
      }
      return { store: next, changed: true, conversationId: m.attachTo };
    }

    case 'renameContact': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const name = m.name.trim();
      if (!name || name === conv.participantName) {
        return { store, changed: false, conversationId: m.conversationId };
      }
      const next = copy(store);
      next.conversations[m.conversationId] = {
        ...conv,
        participantName: name,
        nameManual: true, // don't let DOM scraping override a hand-set name
        updatedAt: now,
      };
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'adoptPageName': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const name = m.name.trim();
      // A hand-set name is the user's; a non-name is never adopted.
      if (conv.nameManual || !looksLikeName(name) || name === conv.participantName) {
        return { store, changed: false, conversationId: m.conversationId };
      }
      const next = copy(store);
      const updated: Conversation = { ...conv, participantName: name, updatedAt: now };
      delete updated.nameDeclined;
      next.conversations[m.conversationId] = updated;
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'declinePageName': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const name = m.name.trim();
      if (!name || conv.nameDeclined === name) return { store, changed: false, conversationId: m.conversationId };
      const next = copy(store);
      next.conversations[m.conversationId] = { ...conv, nameDeclined: name, updatedAt: now };
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'setCustomField': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      // Only fields that still exist can hold a value — a def deleted on
      // another machine must not be resurrected by a stale panel.
      if (!store.fieldDefs[m.fieldId]) return { store, changed: false, conversationId: m.conversationId };
      const value = m.value.trim();
      const current = conv.customFields?.[m.fieldId] ?? '';
      // Don't burn a write (and a Drive sync) on a blur that changed nothing.
      if (value === current) return { store, changed: false, conversationId: m.conversationId };
      const nextFields = { ...(conv.customFields || {}) };
      if (value === '') delete nextFields[m.fieldId];
      else nextFields[m.fieldId] = value;
      const next = copy(store);
      next.conversations[m.conversationId] = { ...conv, customFields: nextFields, updatedAt: now };
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'repairName': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const name = m.name.trim();
      // Only ever replaces a name that isn't one: a section heading the
      // extractor took off the page before the profile header rendered, the
      // 'Unknown' sentinel, or one of the user's own tag names scraped off our
      // injected sidebar chips (isDamagedName has the full account). A hand-set
      // name is untouchable, and an undamaged stored name is left alone — this
      // repairs damage, it doesn't chase Facebook's spelling of someone fine.
      if (!looksLikeName(name)) return { store, changed: false, conversationId: m.conversationId };
      const tagNames = Object.values(store.tags).map((t) => t.name);
      if (conv.nameManual || !isDamagedName(conv.participantName, tagNames)) {
        return { store, changed: false, conversationId: m.conversationId };
      }
      // Already correct — don't burn a write (and a Drive sync) on a no-op.
      if (conv.participantName === name) {
        return { store, changed: false, conversationId: m.conversationId };
      }
      const next = copy(store);
      next.conversations[m.conversationId] = { ...conv, participantName: name, updatedAt: now };
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'setArchived': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      if (!!conv.archived === m.archived) return { store, changed: false, conversationId: m.conversationId };
      const next = copy(store);
      next.conversations[m.conversationId] = { ...conv, archived: m.archived, updatedAt: now };
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'setFunnelHidden': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      // Both directions are recorded as a manual choice — hiding in
      // hiddenFunnels, unhiding in shownFunnels — so a group's "hidden by
      // default" setting never overrides what someone picked for this contact.
      const hiddenNow = conv.hiddenFunnels || [];
      const shownNow = conv.shownFunnels || [];
      const [addTo, takeFrom] = m.hidden ? [hiddenNow, shownNow] : [shownNow, hiddenNow];
      if (addTo.includes(m.groupId) && !takeFrom.includes(m.groupId)) {
        return { store, changed: false, conversationId: m.conversationId };
      }
      const added = addTo.includes(m.groupId) ? addTo : [...addTo, m.groupId];
      const taken = takeFrom.filter((id) => id !== m.groupId);
      const hidden = m.hidden ? added : taken;
      const shown = m.hidden ? taken : added;
      const nextConv = { ...conv, updatedAt: now };
      if (hidden.length) nextConv.hiddenFunnels = hidden;
      else delete nextConv.hiddenFunnels;
      if (shown.length) nextConv.shownFunnels = shown;
      else delete nextConv.shownFunnels;
      const next = copy(store);
      next.conversations[m.conversationId] = nextConv;
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'resetFunnelVisibility': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const inHidden = !!conv.hiddenFunnels?.includes(m.groupId);
      const inShown = !!conv.shownFunnels?.includes(m.groupId);
      if (!inHidden && !inShown) return { store, changed: false, conversationId: m.conversationId };
      const nextConv = { ...conv, updatedAt: now };
      const hidden = (conv.hiddenFunnels || []).filter((id) => id !== m.groupId);
      const shown = (conv.shownFunnels || []).filter((id) => id !== m.groupId);
      if (hidden.length) nextConv.hiddenFunnels = hidden;
      else delete nextConv.hiddenFunnels;
      if (shown.length) nextConv.shownFunnels = shown;
      else delete nextConv.shownFunnels;
      const next = copy(store);
      next.conversations[m.conversationId] = nextConv;
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'setPanelSectionCollapsed': {
      const before = readCollapsedSections(store);
      if (before.has(m.section) === m.collapsed) return { store, changed: false };
      const out = copy(store);
      out.settings = { ...out.settings, [PANEL_COLLAPSED_KEY]: withSectionCollapsed(store, m.section, m.collapsed) };
      return { store: out, changed: true };
    }

    case 'runAction':
      return { store, changed: false };

    case 'setUiPref':
    case 'setDuplicateIgnored': {
      const settings = applyUiMutation(store.settings, m);
      if (settings === store.settings) return { store, changed: false };
      return { store: { ...copy(store), settings }, changed: true };
    }

    case 'setPinned': {
      if (m.pinned && !store.conversations[m.conversationId]) return { store, changed: false };
      const current = readPinnedContacts(store);
      // Newest pin goes to the FRONT, and the cap drops the oldest. Pinning a
      // sixth person silently doing nothing would look broken; pushing the
      // least recently pinned one out is what the gesture obviously means.
      const next = m.pinned
        ? [m.conversationId, ...current.filter((id) => id !== m.conversationId)].slice(0, MAX_PINNED_CONTACTS)
        : current.filter((id) => id !== m.conversationId);
      if (next.length === current.length && next.every((id, i) => id === current[i])) {
        return { store, changed: false, conversationId: m.conversationId };
      }
      const out = copy(store);
      // The sidecar stamp is what lets the newest star list win across
      // machines (settingsMerge.ts sidecarStampedKeys).
      out.settings = { ...out.settings, [PINNED_CONTACTS_KEY]: next, [sidecarStampKey(PINNED_CONTACTS_KEY)]: now };
      return { store: out, changed: true, conversationId: m.conversationId };
    }

    case 'deleteContact': {
      if (!store.conversations[m.conversationId]) return { store, changed: false };
      // tombstone() removes the record AND records the deletion, so a later
      // merge against a replica that still has it can't bring it back.
      return { store: tombstone(store, [m.conversationId], now), changed: true };
    }

    case 'markContacted': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      // The send's own time when it was given (never in the future).
      const at = m.at && m.at > 0 && m.at <= now ? m.at : now;
      // Already recorded at or after this send: another tab replayed it first,
      // or a later send landed before this one.
      if (m.at && !m.message && conv.lastContactedAt && conv.lastContactedAt >= at) {
        return { store, changed: false, conversationId: m.conversationId };
      }
      // Coalesce a burst of rapid manual sends into one write. A campaign send
      // carries its text and is never coalesced: its log line is the record of
      // what that person was sent.
      if (!m.message && conv.lastContactedAt && at - conv.lastContactedAt < 1500) {
        return { store, changed: false, conversationId: m.conversationId };
      }
      const next = copy(store);
      // "Last contacted" means a message actually went out. A dry run sent
      // nothing, so it only leaves its history line (marked as a dry run).
      if (!m.dryRun) {
        next.conversations[m.conversationId] = { ...conv, lastContactedAt: at, updatedAt: now };
      }
      // Logged here rather than by saveStore's diff: lastContactedAt also moves
      // on a contact merge or a CSV import, neither of which sent anything.
      next.history = { ...(store.history || {}) };
      next.history[m.conversationId] = appendHistory(next.history[m.conversationId], [
        { at, op: 'm', ...(m.message ? { arg: messageArg(m.message, m.dryRun) } : {}) },
      ]);
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'logQueued': {
      const entries = m.entries.filter((e) => store.conversations[e.conversationId] && e.message);
      if (!entries.length) return { store, changed: false };
      const next = copy(store);
      next.history = { ...(store.history || {}) };
      for (const e of entries) {
        next.history[e.conversationId] = appendHistory(next.history[e.conversationId], [
          { at: m.at, op: 'q', arg: messageArg(e.message, m.dryRun) },
        ]);
      }
      return { store: next, changed: true };
    }

    case 'logWebhook': {
      if (!store.conversations[m.conversationId]) return { store, changed: false };
      const next = copy(store);
      next.history = { ...(store.history || {}) };
      next.history[m.conversationId] = appendHistory(next.history[m.conversationId], [
        { at: m.at, op: m.ok ? 'w' : 'x', ...(m.arg ? { arg: m.arg } : {}) },
      ]);
      return { store: next, changed: true, conversationId: m.conversationId };
    }

    case 'logAutomationRun': {
      const entries = m.entries.filter((e) => store.conversations[e.conversationId]);
      if (!entries.length) return { store, changed: false };
      const next = copy(store);
      next.history = { ...(store.history || {}) };
      for (const e of entries) {
        next.history[e.conversationId] = appendHistory(next.history[e.conversationId], [
          { at: m.at, op: 'a', arg: automationRunArg({ ...m.run, ...(e.changes.length ? { changes: e.changes } : {}) }) },
        ]);
      }
      return { store: next, changed: true };
    }

    case 'resolveProfileThread': {
      const numeric = /^\d+$/.test(m.threadId);
      let next: Store | null = null;
      for (const conv of Object.values(store.conversations)) {
        if (profileKey(conv.profileUrl) !== m.profileKey) continue;
        // Upgrade when there's no chat URL yet, or when the more reliable
        // numeric id disagrees with an earlier vanity guess.
        if (conv.chatUrl && !(numeric && conv.chatUrl !== m.chatUrl)) continue;
        next = next || copy(store);
        next.conversations[conv.id] = {
          ...conv,
          chatUrl: m.chatUrl,
          participantId: m.threadId,
          ...(m.threadId !== conv.id ? { resolvedThreadId: m.threadId } : {}),
          updatedAt: now,
        };
      }
      return next ? { store: next, changed: true } : { store, changed: false };
    }

    // ---- Follow-up tasks ----
    //
    // Every task op rewrites the contact's whole task list and bumps the
    // contact's `updatedAt` — that stamp is what carries the edit through the
    // cross-machine merge (see the note on observeReadStates). A no-op writes
    // nothing, so a double-clicked checkbox doesn't cost a sync.

    case 'addTask': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const task = normalizeTask(m.task);
      if (!task || !task.title.trim()) return { store, changed: false, conversationId: m.conversationId };
      const current = tasksOf(conv);
      // Idempotent on id: a retried send must not add the task twice.
      if (current.some((t) => t.id === task.id)) return { store, changed: false, conversationId: m.conversationId };
      return withTasks(store, conv, [...current, task], now);
    }

    case 'updateTask': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const current = tasksOf(conv);
      let hit = false;
      const next = current.map((t) => {
        if (t.id !== m.taskId) return t;
        const patched = patchTask(t, m.patch, now);
        if (patched !== t) hit = true;
        return patched;
      });
      if (!hit) return { store, changed: false, conversationId: m.conversationId };
      return withTasks(store, conv, next, now);
    }

    case 'deleteTask': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const current = tasksOf(conv);
      const next = current.filter((t) => t.id !== m.taskId);
      if (next.length === current.length) return { store, changed: false, conversationId: m.conversationId };
      return withTasks(store, conv, next, now);
    }

    case 'completeOpenTasks': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const current = tasksOf(conv);
      if (!current.some((t) => !t.done)) return { store, changed: false, conversationId: m.conversationId };
      return withTasks(store, conv, current.map((t) => (t.done ? t : patchTask(t, { done: true }, now))), now);
    }

    case 'trackerPlace':
    case 'trackerSent':
    case 'trackerRespond':
    case 'trackerMove':
    case 'trackerNotYet':
    case 'trackerConvert':
    case 'trackerUnconvert':
    case 'trackerRemove': {
      const conv = store.conversations[m.conversationId];
      if (!conv) return { store, changed: false };
      const tracker = trackerById(store, m.trackerId);
      // A flow deleted on another machine: nothing to place anyone in. Removal
      // still works, so a contact can't be stuck holding a dead flow.
      if (!tracker && m.op !== 'trackerRemove') return { store, changed: false, conversationId: conv.id };
      let updated = conv;
      if (m.op === 'trackerPlace') {
        const node = nodeById(tracker!, m.nodeId) ? m.nodeId! : tracker!.startNodeId;
        if (node) updated = placeIn(conv, m.trackerId, node, now, !!m.restart);
      } else if (m.op === 'trackerSent') {
        // A step marked "sending this means they converted" converts them here.
        const node = nodeById(tracker!, m.nodeId);
        if (node) updated = recordSent(conv, m.trackerId, m.nodeId, m.versionId, now, !!node.converts, m.variantId);
      } else if (m.op === 'trackerRespond') {
        const def = m.responseId ? tracker!.responses.find((r) => r.id === m.responseId) : undefined;
        updated = recordResponse(conv, m.trackerId, {
          nodeId: m.nodeId,
          responseId: def?.id,
          outcome: def?.outcome ?? m.outcome,
          label: def?.label ?? m.label,
          to: def?.to,
          converts: !!def?.converts,
        }, now);
      } else if (m.op === 'trackerMove') {
        if (nodeById(tracker!, m.nodeId)) updated = moveTo(conv, m.trackerId, m.nodeId, now);
      } else if (m.op === 'trackerNotYet') {
        updated = dismissRule(conv, m.trackerId, now);
      } else if (m.op === 'trackerConvert') {
        updated = markConverted(conv, m.trackerId, now);
      } else if (m.op === 'trackerUnconvert') {
        updated = unmarkConverted(conv, m.trackerId, now);
      } else {
        updated = removeFrom(conv, m.trackerId, now);
      }
      if (updated === conv) return { store, changed: false, conversationId: conv.id };
      const next = copy(store);
      next.conversations[conv.id] = updated;
      return { store: next, changed: true, conversationId: conv.id };
    }

    case 'trackerAddResponse': {
      const tracker = trackerById(store, m.trackerId);
      if (!tracker || tracker.responses.some((r) => r.id === m.response.id)) return { store, changed: false };
      let withNode = tracker;
      if (m.node && !nodeById(tracker, m.node.id)) withNode = { ...tracker, nodes: [...tracker.nodes, m.node] };
      const edited = addResponse(withNode, m.response);
      if (edited === withNode && withNode === tracker) return { store, changed: false };
      const next = copy(store);
      let settings = store.settings;
      if (m.template) settings = upsertTemplates(settings, [m.template], now);
      next.settings = sweepFlowTemplates(putTracker(settings, edited, now), now)!;
      return { store: next, changed: true };
    }

    case 'trackerSave': {
      const clean = normalizeTracker(m.tracker);
      if (!clean) return { store, changed: false };
      const next = copy(store);
      let settings = store.settings;
      if (m.templates?.length) settings = upsertTemplates(settings, m.templates, now);
      // A step relinked to another template, or deleted, may leave the empty
      // one the flow made for it: gone with the same save (tracker.ts).
      next.settings = sweepFlowTemplates(putTracker(settings, clean, now), now)!;
      return { store: next, changed: true };
    }

    case 'trackerDelete': {
      const all = readTrackers(store);
      if (!all.some((t) => t.id === m.trackerId)) return { store, changed: false };
      const next = copy(store);
      let settings = writeTrackers(store.settings, all.filter((t) => t.id !== m.trackerId), now);
      // Its empty, unused step templates go; messages with text stay.
      settings = sweepFlowTemplates(settings, now)!;
      // Its messages stay (an action may send one) but stop being grouped under it.
      const tpls = readTemplates({ settings });
      if (tpls.some((t) => t.trackerId === m.trackerId)) {
        settings = writeTemplates(settings, tpls.map((t) => {
          if (t.trackerId !== m.trackerId) return t;
          const { trackerId: _gone, ...rest } = t;
          return rest;
        }), now);
      }
      next.settings = settings;
      return { store: next, changed: true };
    }

    case 'templateSave': {
      const next = copy(store);
      next.settings = upsertTemplates(store.settings, [m.template], now);
      return { store: next, changed: true };
    }

    default:
      return { store, changed: false };
  }
}

/** `settings` with these templates added or replaced (by id). */
function upsertTemplates(settings: Store['settings'], templates: MessageTemplate[], now: number): Store['settings'] {
  const all = readTemplates({ settings });
  const byId = new Map(templates.map((t) => [t.id, t]));
  const next = all.map((t) => byId.get(t.id) || t);
  for (const t of templates) if (!all.some((x) => x.id === t.id)) next.push({ ...t, order: next.length });
  return writeTemplates(settings, next, now);
}

/** Store `tasks` on `conv` (pruning old finished ones) and stamp the contact. */
function withTasks(store: Store, conv: Conversation, tasks: FollowUpTask[], now: number): MutationOutcome {
  const pruned = pruneDoneTasks(tasks);
  const updated: Conversation = { ...conv, updatedAt: now };
  if (pruned.length) updated.tasks = pruned;
  else delete updated.tasks;
  const next = copy(store);
  next.conversations[conv.id] = updated;
  return { store: next, changed: true, conversationId: conv.id };
}

/**
 * Apply mutations in order against `store`, returning the result and whether
 * anything actually changed. `changed: false` lets the caller skip the write
 * entirely — which matters because the sidebar's routine passes emit upsert
 * mutations on every repaint and almost all of them are no-ops.
 */
export function applyMutations(store: Store, mutations: Mutation[], now = Date.now()): MutationOutcome {
  let current = store;
  let changed = false;
  let conversationId: string | undefined;
  for (const m of mutations) {
    const res = applyOne(current, m, now);
    current = res.store;
    changed = changed || res.changed;
    if (res.conversationId) conversationId = res.conversationId;
  }
  return { store: current, changed, conversationId };
}
