// What depends on a saved search: the "Used by" column of the Saved searches
// library, and the warning before a delete.
//
// A saved search is referenced by id from four places, and deleting it breaks
// each one differently — an automation stops finding anyone, a ratio tile
// shows "—", a scheduled send resolves to nobody, and another search's
// "is in saved search" condition stops matching. Listing them up front is what
// tells the user which searches are alive and which are safe to remove.

import { savedSearchIdsIn, type SavedSearch } from './search';
import { tilesUsingSearch, type RatioTile } from './ratioTiles';
import type { Automation } from './automations';
import type { Campaign } from './campaigns';

export type UsageKind = 'automation' | 'ratioTile' | 'campaign' | 'search';

export interface SearchUsage {
  kind: UsageKind;
  name: string;
}

export interface UsageSources {
  savedSearches: Record<string, SavedSearch>;
  automations: Automation[];
  ratioTiles: RatioTile[];
  campaigns: Campaign[];
}

/** Campaigns that still resolve their audience later: the only ones a delete can break. */
const PENDING = new Set(['scheduled', 'running', 'paused']);

/** Everything that uses search `id`, grouped by kind in a fixed order. */
export function searchUsage(id: string, src: UsageSources): SearchUsage[] {
  const out: SearchUsage[] = [];
  for (const a of src.automations) {
    if (a.kind === 'search' && a.savedSearchId === id) out.push({ kind: 'automation', name: a.name || 'Untitled action' });
  }
  for (const t of tilesUsingSearch(src.ratioTiles, id)) out.push({ kind: 'ratioTile', name: t.name || 'Untitled tile' });
  for (const c of src.campaigns) {
    if (!PENDING.has(c.status) || !c.audience) continue;
    const a = c.audience;
    const uses = (a.kind === 'savedSearch' && a.savedSearchId === id)
      || (a.kind === 'filtered' && (a.savedSearchId === id || savedSearchIdsIn(a.filter).includes(id)));
    if (uses) out.push({ kind: 'campaign', name: c.name || 'Untitled send' });
  }
  for (const s of Object.values(src.savedSearches)) {
    if (s.id !== id && savedSearchIdsIn(s.query).includes(id)) out.push({ kind: 'search', name: s.name });
  }
  return out;
}

const NOUN: Record<UsageKind, [string, string]> = {
  automation: ['action', 'actions'],
  ratioTile: ['ratio tile', 'ratio tiles'],
  campaign: ['scheduled send', 'scheduled sends'],
  search: ['search', 'searches'],
};

/** "2 actions", "1 ratio tile" — one short label per kind used. */
export function usageSummary(usage: SearchUsage[]): string[] {
  const counts = new Map<UsageKind, number>();
  for (const u of usage) counts.set(u.kind, (counts.get(u.kind) ?? 0) + 1);
  return [...counts].map(([kind, n]) => `${n} ${NOUN[kind][n === 1 ? 0 : 1]}`);
}

/** One line per user: `Action “Tag new leads”`. */
export function usageLine(u: SearchUsage): string {
  const noun = NOUN[u.kind][0];
  return `${noun[0].toUpperCase()}${noun.slice(1)} “${u.name}”`;
}
