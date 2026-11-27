// When does the panel suggest switching a contact to the name the open
// conversation's header shows?
//
// Names are written once, at capture (see upsertContact in mutations.ts), so a
// real change on Facebook's side — a surname added, a first capture that read
// the wrong thing — has to come back some other way. It comes back as a
// suggestion the user accepts or declines, never as a silent overwrite: a page
// read that gets a vote on every render is what kept renaming contacts to
// "Draft".

import { looksLikeName, nameKey } from './names';

export interface SuggestionTarget {
  participantName: string;
  nameManual?: boolean;
  nameDeclined?: string;
}

/**
 * The name to suggest, or null when there is nothing worth asking about.
 * `headerName` must already be a CONFIRMED read of the conversation header
 * (the same answer on two reads a moment apart) — this only decides whether
 * it is different enough from what's stored to bother the user with.
 */
export function headerNameSuggestion(conv: SuggestionTarget, headerName: string | null | undefined): string | null {
  const name = (headerName || '').trim();
  if (!name || !looksLikeName(name)) return null;
  // A hand-set name is the user's decision already.
  if (conv.nameManual) return null;
  // Same name, give or take case, spacing and accents: nothing to ask.
  if (nameKey(name) === nameKey(conv.participantName)) return null;
  // The user already said no to exactly this name.
  if (conv.nameDeclined && nameKey(conv.nameDeclined) === nameKey(name)) return null;
  return name;
}
