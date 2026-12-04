// Sections for saved searches: named groups the user arranges searches into
// ("Daily workflow", "Follow-ups", "Admin"), shown as headers in the Saved
// searches library and as option groups in every saved-search picker.
//
// Why: users were numbering search names ("2.", "8.5", "10.5") to force an
// order and fake groups. Sections make the groups real.
//
// A search names its section by id (`SavedSearch.section`); the sections
// themselves live in `store.settings` as a SettingsCollection, so each one
// reconciles per record across machines with tombstones for deletes — the same
// way ratio tiles and automations do. A search whose section is missing (never
// set, deleted here, or deleted on another machine) is simply "not in a
// section": nothing is lost and nothing has to be rewritten.

// Value import into settingsMerge.ts, which imports SEARCH_SECTION_COLLECTION
// back out of here. Safe because nothing crosses at module-evaluation time —
// see the same note in presets.ts.
import { writeCollection, type SettingsBag, type SettingsCollection } from './settingsMerge';
import { sortSavedSearches, type SavedSearch } from './search';

export const SEARCH_SECTIONS_KEY = 'savedSearchSections';
export const SEARCH_SECTIONS_DELETED_KEY = 'savedSearchSectionsDeleted';
export const MAX_SEARCH_SECTIONS = 50;
export const SECTION_NAME_MAX = 60;

export interface SearchSection {
  id: string;
  name: string;
  order: number;
  createdAt: number;
  updatedAt?: number;
}

/** Defensive read: a section can arrive from a newer build or a restored backup. */
export function normalizeSearchSection(raw: unknown): SearchSection | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id) return null;
  const name = typeof o.name === 'string' && o.name.trim() ? o.name.trim().slice(0, SECTION_NAME_MAX) : 'Untitled section';
  return {
    id: o.id,
    name,
    order: typeof o.order === 'number' && Number.isFinite(o.order) ? o.order : 0,
    createdAt: typeof o.createdAt === 'number' ? o.createdAt : 0,
    ...(typeof o.updatedAt === 'number' ? { updatedAt: o.updatedAt } : {}),
  };
}

function compareSections(a: SearchSection, b: SearchSection): number {
  return a.order - b.order || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function allSectionsIn(settings: SettingsBag | undefined): SearchSection[] {
  const raw = settings?.[SEARCH_SECTIONS_KEY];
  if (!Array.isArray(raw)) return [];
  const out: SearchSection[] = [];
  for (const item of raw) {
    const s = normalizeSearchSection(item);
    if (s) out.push(s);
  }
  return out.sort(compareSections);
}

/** The sections, in the user's order. */
export function readSearchSections(settings: SettingsBag | undefined): SearchSection[] {
  return allSectionsIn(settings).slice(0, MAX_SEARCH_SECTIONS);
}

/** How sections reconcile across machines. See SettingsCollection. */
export const SEARCH_SECTION_COLLECTION: SettingsCollection<SearchSection> = {
  key: SEARCH_SECTIONS_KEY,
  deletedKey: SEARCH_SECTIONS_DELETED_KEY,
  max: MAX_SEARCH_SECTIONS,
  readAll: allSectionsIn,
  id: (s) => s.id,
  compare: compareSections,
  revision: (s) => s.updatedAt ?? s.createdAt ?? 0,
  stamp: (s, now) => ({ ...s, updatedAt: now }),
  content: (s) => {
    const { updatedAt: _rev, ...rest } = normalizeSearchSection(s) as SearchSection;
    return JSON.stringify(rest);
  },
  arrange: (list) => list.map((s, i) => (s.order === i ? s : { ...s, order: i })),
};

/** The only supported way to save sections. See writeCollection. */
export function writeSearchSections(settings: SettingsBag | undefined, next: SearchSection[], now = Date.now()): SettingsBag {
  return writeCollection(SEARCH_SECTION_COLLECTION, settings, next, now);
}

/** Add a section at the end. Returns the new settings and the section's id. */
export function addSearchSection(
  settings: SettingsBag | undefined, name: string, now = Date.now(),
): { settings: SettingsBag; id: string } {
  const list = allSectionsIn(settings);
  const id = `ss_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const section: SearchSection = {
    id, name: name.trim().slice(0, SECTION_NAME_MAX) || 'New section', order: list.length, createdAt: now, updatedAt: now,
  };
  return { settings: writeSearchSections(settings, [...list, section], now), id };
}

export function renameSearchSection(settings: SettingsBag | undefined, id: string, name: string, now = Date.now()): SettingsBag {
  const trimmed = name.trim().slice(0, SECTION_NAME_MAX);
  if (!trimmed) return settings || {};
  return writeSearchSections(settings, allSectionsIn(settings).map((s) => (s.id === id ? { ...s, name: trimmed } : s)), now);
}

/** Move a section one place up (-1) or down (+1). */
export function moveSearchSection(settings: SettingsBag | undefined, id: string, delta: number, now = Date.now()): SettingsBag {
  const list = allSectionsIn(settings);
  const from = list.findIndex((s) => s.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= list.length) return settings || {};
  const [moved] = list.splice(from, 1);
  list.splice(to, 0, moved);
  return writeSearchSections(settings, list, now);
}

/**
 * Remove a section (tombstoned, so the delete syncs). Its searches are not
 * touched: they point at an id that no longer exists, which reads as "not in
 * a section" everywhere — the same result another machine's delete has.
 */
export function deleteSearchSection(settings: SettingsBag | undefined, id: string, now = Date.now()): SettingsBag {
  return writeSearchSections(settings, allSectionsIn(settings).filter((s) => s.id !== id), now);
}

/** The section a search is shown under, or null when it is in none that exists. */
export function sectionOf(search: SavedSearch, sections: SearchSection[]): string | null {
  return search.section && sections.some((s) => s.id === search.section) ? search.section : null;
}

export interface SectionGroup {
  /** null = the searches in no section, listed after every section. */
  section: SearchSection | null;
  searches: SavedSearch[];
}

/**
 * Searches grouped under their sections, in section order, each group in the
 * searches' own order; the ones in no section come last. Every section is
 * listed, even an empty one (the library needs somewhere to drop into); the
 * no-section group only when it has searches or there are no sections at all.
 */
export function groupBySection(searches: Record<string, SavedSearch> | SavedSearch[], sections: SearchSection[]): SectionGroup[] {
  const ordered = Array.isArray(searches) ? searches : sortSavedSearches(searches);
  const groups: SectionGroup[] = sections.map((section) => ({ section, searches: [] }));
  const byId = new Map(groups.map((g) => [g.section!.id, g]));
  const loose: SavedSearch[] = [];
  for (const s of ordered) {
    const g = s.section ? byId.get(s.section) : undefined;
    if (g) g.searches.push(s);
    else loose.push(s);
  }
  if (loose.length || sections.length === 0) groups.push({ section: null, searches: loose });
  return groups;
}

/** The searches in display order: section by section, then the ones in none. */
export function orderBySections(searches: Record<string, SavedSearch>, sections: SearchSection[]): SavedSearch[] {
  if (sections.length === 0) return sortSavedSearches(searches);
  return groupBySection(searches, sections).flatMap((g) => g.searches);
}

// A leading number used to force an order: "2. Rest", "8.5 I dropped these",
// "10) Recovery", "9.5. Rest of responded". A name that is only a number is
// left alone, as is a number that is part of the name ("30 day check-in").
const NUMBER_PREFIX = /^\s*\d+(?:\.\d+)?(?:[.):]\s*|\s+-\s+|\s+)(?=\S)/;

/** The name without a leading ordering number, or the name itself when it has none. */
export function stripNumberPrefix(name: string): string {
  const m = name.match(NUMBER_PREFIX);
  if (!m) return name;
  // "30 day check-in": a bare whole number followed by a unit is part of the
  // name, not an ordering prefix.
  if (!/[.):-]/.test(m[0])) {
    const rest = name.slice(m[0].length);
    if (/^(day|days|week|weeks|month|months|hour|hours|min|mins|minute|minutes|year|years|d|h|m|w)\b/i.test(rest)) return name;
  }
  const stripped = name.slice(m[0].length).replace(/^[-–:\s]+/, '').trim();
  return stripped || name;
}

/** Searches whose names start with an ordering number. */
export function numberedSearches(searches: Record<string, SavedSearch>): SavedSearch[] {
  return sortSavedSearches(searches).filter((s) => stripNumberPrefix(s.name) !== s.name);
}
