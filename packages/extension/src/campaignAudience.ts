// Who a scheduled campaign goes to (Campaign.audience), worked out against the
// contacts as they are at the moment it's resolved. The sender calls this at
// the start time; the composer and the scheduled card call it to say "right
// now that would be N people".

import { isInScope } from './archiveScope';
import type { Store, Conversation } from './storage';
import type { CampaignAudience } from './campaigns';
import { matchSavedSearch, savedSearchProblem } from './automations';

export interface ResolvedAudience {
  /** Everyone who can actually be messaged: matched, with a chat link. */
  recipients: Array<{ threadId: string; participantName: string; chatUrl?: string }>;
  /** Contacts the rule matched, including those with no chat link. */
  matched: number;
  /** Matched but no chat link, so they can't be sent to. */
  noChatUrl: number;
  /** The rule points at something that no longer exists (a deleted saved search, every tag gone). */
  missing?: string;
  /** Its saved search can't be applied as written: nobody is picked until it is fixed. */
  blocked?: string;
}

export function audienceContacts(audience: CampaignAudience, store: Store, now = Date.now()): { contacts: Conversation[]; missing?: string; blocked?: string } {
  const all = Object.values(store.conversations || {});
  switch (audience.kind) {
    case 'contacts': {
      const want = new Set(audience.ids);
      return { contacts: all.filter((c) => want.has(c.id) && isInScope(c)) };
    }
    case 'tags': {
      const live = audience.tagIds.filter((id) => store.tags?.[id]);
      if (live.length === 0) return { contacts: [], missing: 'None of its tags exist any more.' };
      // A tag deleted since counts as nobody having it: under "all" that would
      // otherwise empty the audience, under "any" it simply drops out.
      const has = (c: Conversation) => (audience.match === 'all'
        ? live.every((t) => c.tags.includes(t))
        : live.some((t) => c.tags.includes(t)));
      return { contacts: all.filter((c) => isInScope(c) && has(c)) };
    }
    case 'savedSearch': {
      const search = store.savedSearches?.[audience.savedSearchId];
      if (!search) return { contacts: [], missing: 'Its saved search was deleted.' };
      const blocked = savedSearchProblem(search, store);
      return blocked ? { contacts: [], blocked } : { contacts: matchSavedSearch(search, store, now) };
    }
  }
}

export function resolveAudience(audience: CampaignAudience, store: Store, now = Date.now()): ResolvedAudience {
  const { contacts, missing, blocked } = audienceContacts(audience, store, now);
  const withUrl = contacts.filter((c) => c.chatUrl);
  return {
    recipients: withUrl.map((c) => ({ threadId: c.id, participantName: c.participantName, chatUrl: c.chatUrl })),
    matched: contacts.length,
    noChatUrl: contacts.length - withUrl.length,
    ...(missing ? { missing } : {}),
    ...(blocked ? { blocked } : {}),
  };
}

/** "Anyone tagged VIP or Lead", "Saved search “Warm leads”", "12 picked contacts". */
export function describeAudience(audience: CampaignAudience, store: Pick<Store, 'tags' | 'savedSearches'>): string {
  switch (audience.kind) {
    case 'contacts':
      return `${audience.ids.length} picked contact${audience.ids.length !== 1 ? 's' : ''}`;
    case 'tags': {
      const names = audience.tagIds.map((id) => store.tags?.[id]?.name || '(deleted tag)');
      if (names.length === 1) return `Anyone tagged ${names[0]}`;
      return `Anyone tagged ${names.join(audience.match === 'all' ? ' and ' : ' or ')}`;
    }
    case 'savedSearch':
      return `Saved search “${store.savedSearches?.[audience.savedSearchId]?.name || '(deleted)'}”`;
  }
}
