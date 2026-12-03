// Which contacts a screen, count, search or send works on, as far as archiving
// goes. This is the only place that is decided: ask here rather than reading
// `archived` (archiveScope.test.ts fails on a hand-written check).
//
// The default is active only. Including archived contacts is a choice the
// caller has to make by name — normally one the user made, on a saved search.
//
// Pure module: no imports, so anything can use it.

/** Which side of the archive line a view shows. */
export type ArchiveScope = 'active' | 'archived' | 'all';

/** Absent or unrecognised reads as 'active'. */
export function isInScope(contact: { archived?: boolean }, scope: ArchiveScope = 'active'): boolean {
  if (scope === 'all') return true;
  return scope === 'archived' ? !!contact.archived : !contact.archived;
}

export function contactsInScope<T extends { archived?: boolean }>(contacts: T[], scope: ArchiveScope = 'active'): T[] {
  return contacts.filter((c) => isInScope(c, scope));
}
