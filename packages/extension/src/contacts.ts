// Contact maintenance: merge duplicates, find likely duplicates, and clean up
// noisy stored names. All pure (no chrome / DOM), so they're easy to test and
// can run from the dashboard.

import { combineHistoryInto } from './history';
import { Store, Conversation } from './storage';
import { profileKey, extractThreadFromProfileUrl } from './csv';
import { cleanName, looksLikeName, nameKey } from './names';
import { tasksOf, pruneDoneTasks, type FollowUpTask } from './tasks';

/**
 * The chat link to show `member` (actorKey) for this contact in a team: their
 * own chat if they have one; otherwise — when another member's chat is all
 * there is, which won't open for them — a link by the person's account id,
 * which works for anyone; otherwise whatever is stored.
 */
export function memberChatUrl(conv: Conversation, member: string | undefined): string | undefined {
  if (!member) return conv.chatUrl;
  const own = conv.memberChats?.[member];
  if (own) return own.chatUrl || `https://www.facebook.com/messages/t/${own.threadId}/`;
  const others = conv.memberChats && Object.keys(conv.memberChats).length > 0;
  if (others && conv.fbUserId) return `https://www.facebook.com/messages/t/${conv.fbUserId}/`;
  return conv.chatUrl;
}

/** Thread id embedded in a Messenger chat URL, if any. */
function chatUrlThread(url: string | undefined): string | null {
  const m = (url || '').match(/\/t\/([^/?#]+)/);
  return m ? m[1].toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// Thread identity resolution
// ---------------------------------------------------------------------------
//
// A contact's STORE KEY is whatever id we captured first, and that is not always
// the id Facebook puts in a Messenger sidebar row's /t/<id> href:
//
//   * Added from a vanity profile (facebook.com/john.doe) → key "john.doe",
//     while that person's Messenger row is /t/6123456789.
//   * Added from profile.php?id=N or CSV → key N, which usually DOES match.
//   * A legacy thread Facebook redirected → resolvedThreadId holds the canonical
//     id while the key stays as captured.
//
// Looking a row up by its href id alone therefore misses the contact — which is
// what made tags vanish from the message list and made the row's "+" button
// create a second copy of someone already in the CRM. These map every id a
// contact can answer to back onto their record. The store key is never
// rewritten: campaign recipients and notes reference it.

/** Every thread id `conv` can legitimately be reached by, lowercased. */
export function threadAliases(conv: Conversation): string[] {
  const out: (string | undefined)[] = [
    conv.id,
    conv.participantId,
    conv.resolvedThreadId,
    conv.fbUserId,
    conv.fbUsername,
  ];
  const fromChat = chatUrlThread(conv.chatUrl);
  if (fromChat) out.push(fromChat);
  // Every team member's own chat with them is one of their ids too.
  for (const mc of Object.values(conv.memberChats || {})) {
    if (mc?.threadId) out.push(mc.threadId);
  }
  const fromProfile = extractThreadFromProfileUrl(conv.profileUrl);
  if (fromProfile) out.push(fromProfile.threadId);
  return out.filter((s): s is string => !!s).map((s) => s.toLowerCase());
}

/**
 * Index every thread id in `store` onto its contact. Store keys are indexed
 * first so a direct hit can never be shadowed by someone else's alias; among
 * aliases, the first writer wins.
 */
export function buildThreadIndex(store: Store): Map<string, Conversation> {
  const index = new Map<string, Conversation>();
  const convs = Object.values(store.conversations);
  for (const conv of convs) index.set(conv.id.toLowerCase(), conv);
  for (const conv of convs) {
    for (const alias of threadAliases(conv)) {
      if (!index.has(alias)) index.set(alias, conv);
    }
  }
  return index;
}

/**
 * Score a conversation for "best primary" when merging: a numeric (messageable)
 * thread id wins, then completeness, then a real name.
 */
function primaryScore(c: Conversation): number {
  let s = 0;
  if (/^\d+$/.test(c.id)) s += 100;        // numeric Messenger thread id
  if (c.chatUrl) s += 20;
  if (c.fbUserId) s += 10;
  if (c.profileUrl) s += 5;
  if (c.email) s += 3;
  if (looksLikeName(c.participantName)) s += 4;
  s += Math.min(c.tags.length, 10);
  return s;
}

export function pickPrimary(convs: Conversation[]): Conversation {
  return convs.slice().sort((a, b) => {
    const d = primaryScore(b) - primaryScore(a);
    if (d) return d;
    return (a.createdAt || 0) - (b.createdAt || 0); // tie-break: earliest wins
  })[0];
}

export interface MergeResult {
  store: Store;
  mergedInto: string;
  removed: number;
}

/**
 * Merge several conversations into one. Tags are unioned; scalar fields fill
 * from the primary first, then any other that has a value; timestamps take the
 * most meaningful extreme; notes pointing at removed contacts are repointed.
 * Pure — does not mutate `store`.
 */
export function mergeConversations(store: Store, ids: string[], primaryId?: string): MergeResult {
  const present = ids.map((id) => store.conversations[id]).filter(Boolean) as Conversation[];
  if (present.length < 2) {
    return { store, mergedInto: primaryId || present[0]?.id || '', removed: 0 };
  }
  const primary = (primaryId && store.conversations[primaryId]) || pickPrimary(present);
  const others = present.filter((c) => c.id !== primary.id);

  const merged: Conversation = { ...primary };
  const tagSet = new Set(primary.tags);
  // Keep the EARLIEST recorded date for each tag — the merged contact was first
  // tagged whenever the oldest of the duplicates was.
  const tagStamps: Record<string, number> = { ...(primary.tagAddedAt || {}) };
  for (const o of others) {
    for (const t of o.tags) tagSet.add(t);
    for (const [t, ts] of Object.entries(o.tagAddedAt || {})) {
      if (tagStamps[t] === undefined || ts < tagStamps[t]) tagStamps[t] = ts;
    }
    merged.email = merged.email || o.email;
    merged.profileUrl = merged.profileUrl || o.profileUrl;
    merged.fbUserId = merged.fbUserId || o.fbUserId;
    merged.fbUsername = merged.fbUsername || o.fbUsername;
    merged.chatUrl = merged.chatUrl || o.chatUrl;
    merged.resolvedThreadId = merged.resolvedThreadId || o.resolvedThreadId;
    if (!looksLikeName(merged.participantName) && looksLikeName(o.participantName)) {
      merged.participantName = o.participantName;
    }
  }
  merged.tags = Array.from(tagSet);
  if (Object.keys(tagStamps).length) merged.tagAddedAt = tagStamps;

  // Follow-up tasks from every duplicate come along. By id, so merging a pair
  // that already shared a task (one copied from the other) doesn't double it.
  const taskById = new Map<string, FollowUpTask>();
  for (const c of [primary, ...others]) {
    for (const t of tasksOf(c)) if (!taskById.has(t.id)) taskById.set(t.id, t);
  }
  if (taskById.size) merged.tasks = pruneDoneTasks(Array.from(taskById.values()));

  // A funnel hidden on any duplicate stays hidden on the merged contact.
  const hiddenFunnels = new Set(present.flatMap((c) => c.hiddenFunnels || []));
  if (hiddenFunnels.size) merged.hiddenFunnels = Array.from(hiddenFunnels);
  else delete merged.hiddenFunnels;
  // Explicit unhides carry over too, unless another duplicate hid it.
  const shownFunnels = new Set(present.flatMap((c) => c.shownFunnels || []).filter((id) => !hiddenFunnels.has(id)));
  if (shownFunnels.size) merged.shownFunnels = Array.from(shownFunnels);
  else delete merged.shownFunnels;

  // The keys we're about to drop are real thread ids Facebook still uses — the
  // Messenger sidebar looks contacts up by them. Losing the numeric one here
  // would make the merged contact's tags disappear from the message list all
  // over again, so keep a numeric survivor as the canonical thread id.
  if (!merged.resolvedThreadId || !/^\d+$/.test(merged.resolvedThreadId)) {
    const numericOther = others.map((o) => o.id).find((id) => /^\d+$/.test(id));
    if (numericOther && !/^\d+$/.test(merged.id)) merged.resolvedThreadId = numericOther;
  }
  if (!merged.fbUserId && /^\d+$/.test(merged.resolvedThreadId || '')) merged.fbUserId = merged.resolvedThreadId;

  const maxOf = (pick: (c: Conversation) => number | undefined) =>
    present.reduce((m, c) => Math.max(m, pick(c) || 0), 0) || undefined;
  merged.createdAt = present.reduce((m, c) => Math.min(m, c.createdAt || Infinity), Infinity);
  if (!Number.isFinite(merged.createdAt)) merged.createdAt = primary.createdAt || Date.now();
  merged.lastContactedAt = maxOf((c) => c.lastContactedAt);
  merged.lastOpenedAt = maxOf((c) => c.lastOpenedAt);
  merged.lastReplyAt = maxOf((c) => c.lastReplyAt);
  // Keep the most recent last message.
  const latest = present.slice().sort((a, b) => (b.lastMessageTime || 0) - (a.lastMessageTime || 0))[0];
  merged.lastMessage = latest.lastMessage;
  merged.lastMessageTime = latest.lastMessageTime || merged.lastMessageTime;
  // Stay un-archived if any copy was active.
  merged.archived = present.every((c) => c.archived);
  merged.updatedAt = Date.now();

  const conversations = { ...store.conversations };
  conversations[merged.id] = merged;
  for (const o of others) delete conversations[o.id];

  // Repoint any notes from removed contacts to the survivor.
  const removedIds = new Set(others.map((o) => o.id));
  const notes = { ...(store.notes as Record<string, { conversationId?: string }>) };
  for (const k of Object.keys(notes)) {
    const n = notes[k];
    if (n && typeof n === 'object' && n.conversationId && removedIds.has(n.conversationId)) {
      notes[k] = { ...n, conversationId: merged.id };
    }
  }

  // The duplicates' history comes along too; saveStore would otherwise prune
  // it along with the records it belonged to.
  const history = combineHistoryInto(store.history, merged.id, others.map((o) => o.id));

  return { store: { ...store, conversations, notes, history }, mergedInto: merged.id, removed: others.length };
}

/**
 * A contact no Messenger row can match by id: added from a vanity profile URL,
 * so every id we hold for them is the username, never the id Facebook uses in
 * the message list. `resolvedThreadId` marks one that has since been bound — it
 * makes binding one-time and one-way per contact, so a later pass can never
 * re-point someone already connected to a real thread.
 */
export function isUnboundOrphan(c: Conversation): boolean {
  if (c.resolvedThreadId) return false;
  return !threadAliases(c).some((a) => /^\d+$/.test(a));
}

/** One conversation row as seen in the Messenger sidebar. */
export interface ThreadRow {
  threadId: string;
  name: string;
}

export interface OrphanBind {
  conversationId: string;
  threadId: string;
}

/**
 * Decide which legacy contacts can be reconnected to a Messenger thread using
 * the one signal a sidebar row and a stored contact share: the person's name.
 *
 * Deliberately conservative, because a wrong bind silently attaches someone
 * else's tags to a real conversation:
 *   * rows that already resolve by id are left alone;
 *   * only unbound orphans are eligible — a contact with a numeric identity, or
 *     one already bound, is never re-pointed by a name guess;
 *   * the row's name must survive looksLikeName (no "Unknown", no previews);
 *   * exactly one orphan may carry that name — ties are skipped, not guessed;
 *   * each orphan is claimed at most once, so two rows can't both take it.
 *
 * Pure: returns the binds to apply, writes nothing.
 */
export function planOrphanBinds(store: Store, rows: ThreadRow[]): OrphanBind[] {
  const index = buildThreadIndex(store);

  const byName = new Map<string, Conversation[]>();
  for (const c of Object.values(store.conversations)) {
    if (!isUnboundOrphan(c)) continue;
    const k = nameKey(c.participantName);
    if (!k) continue;
    byName.set(k, [...(byName.get(k) || []), c]);
  }
  if (!byName.size) return [];

  const binds: OrphanBind[] = [];
  for (const row of rows) {
    if (!row.threadId) continue;
    if (index.has(row.threadId.toLowerCase())) continue; // already reachable by id
    if (!looksLikeName(row.name)) continue;
    const k = nameKey(row.name);
    const cands = byName.get(k) || [];
    if (cands.length !== 1) continue;
    binds.push({ conversationId: cands[0].id, threadId: row.threadId });
    byName.delete(k); // claimed
  }
  return binds;
}

export interface DuplicateGroup {
  reason: 'identity' | 'name';
  ids: string[];
}

/**
 * Stable identity for a suggestion, so "I've looked at this one, they're
 * different people" can survive a re-scan.
 *
 * Sorted, because grouping order depends on iteration order over the store and
 * would otherwise produce a different key for the same pair. The reason is part
 * of the key on purpose: a pair dismissed as a same-name coincidence deserves
 * to come back if it later turns out to share an identity, which is a much
 * stronger claim than the one that was dismissed.
 */
export function duplicateGroupKey(g: DuplicateGroup): string {
  return `${g.reason}:${[...g.ids].sort().join('|')}`;
}

/**
 * Find groups of likely-duplicate conversations.
 *   - 'identity': share a profile URL, FB user id/username, or thread id —
 *     these are almost certainly the same person (safe to merge).
 *   - 'name': same normalized display name but no shared identity — possible
 *     duplicates worth a human glance before merging.
 */
export function findDuplicateGroups(conversations: Record<string, Conversation>): DuplicateGroup[] {
  const convs = Object.values(conversations);

  // Union-find over identity facets.
  const parent: Record<string, string> = {};
  for (const c of convs) parent[c.id] = c.id;
  const root = (x: string): string => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (parent[x] !== r) { const n = parent[x]; parent[x] = r; x = n; }
    return r;
  };
  const union = (a: string, b: string) => { const ra = root(a); const rb = root(b); if (ra !== rb) parent[ra] = rb; };

  const owner = new Map<string, string>();
  const link = (key: string, id: string) => {
    const prev = owner.get(key);
    if (prev) union(prev, id); else owner.set(key, id);
  };
  for (const c of convs) {
    const pk = profileKey(c.profileUrl);
    if (pk) link('p:' + pk, c.id);
    if (c.fbUserId) link('u:' + c.fbUserId, c.id);
    if (c.fbUsername) link('n:' + c.fbUsername.toLowerCase(), c.id);
    link('t:' + String(c.id).toLowerCase(), c.id);
    if (c.participantId) link('t:' + String(c.participantId).toLowerCase(), c.id);
    // The canonical thread id when it differs from the store key — this is how a
    // contact added from a vanity profile (keyed "john.doe") links up with the
    // copy captured from their Messenger row (keyed on the numeric fbid).
    if (c.resolvedThreadId) link('t:' + String(c.resolvedThreadId).toLowerCase(), c.id);
    const ct = chatUrlThread(c.chatUrl);
    if (ct) link('t:' + ct, c.id);
  }

  const byRoot = new Map<string, string[]>();
  for (const c of convs) {
    const r = root(c.id);
    const arr = byRoot.get(r) || [];
    arr.push(c.id);
    byRoot.set(r, arr);
  }
  const identityGroups = [...byRoot.values()].filter((g) => g.length > 1);
  const grouped = new Set(identityGroups.flat());

  // Name-only duplicates among the contacts not already grouped by identity.
  const byName = new Map<string, string[]>();
  for (const c of convs) {
    if (grouped.has(c.id)) continue;
    const k = nameKey(c.participantName);
    if (!k) continue;
    const arr = byName.get(k) || [];
    arr.push(c.id);
    byName.set(k, arr);
  }
  const nameGroups = [...byName.values()].filter((g) => g.length > 1);

  return [
    ...identityGroups.map((ids) => ({ reason: 'identity' as const, ids })),
    ...nameGroups.map((ids) => ({ reason: 'name' as const, ids })),
  ];
}

export interface CleanNamesResult {
  store: Store;
  changed: number;
  examples: { from: string; to: string }[];
}

/**
 * Re-clean stored display names ("Conversation with X", "Name · 3h", …) using
 * the same logic the content script applies on capture. Only rewrites a name
 * when cleaning produces a different, still-name-shaped string.
 */
export function cleanStoredNames(store: Store): CleanNamesResult {
  const conversations = { ...store.conversations };
  let changed = 0;
  const examples: { from: string; to: string }[] = [];
  for (const [id, c] of Object.entries(conversations)) {
    if (c.nameManual) continue; // never override a hand-set name
    const cleaned = cleanName(c.participantName);
    if (cleaned && cleaned !== c.participantName && looksLikeName(cleaned)) {
      conversations[id] = { ...c, participantName: cleaned, updatedAt: Date.now() };
      changed++;
      if (examples.length < 8) examples.push({ from: c.participantName, to: cleaned });
    }
  }
  return { store: { ...store, conversations }, changed, examples };
}
