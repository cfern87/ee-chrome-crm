// How a campaign's recipients were chosen (Campaign.source), written down in
// plain words so a one-off send can be built again later.
//
// Words, not ids: the tags, fields and saved searches behind a send can be
// renamed, edited or deleted afterwards, and history has to keep saying what
// was true when it went. Every function here is pure and called at the moment
// the recipients are picked.

import type { Store } from './storage';
import type { CampaignAudience, CampaignSource, CampaignSourcePart, CampaignSourceView } from './campaigns';
import {
  describeQuery, isQueryEmpty, newCondition, newGroup, normalizeQuery, savedSearchIdsIn,
  SORT_LABELS, type ArchiveScope, type QueryContext, type QueryGroup, type SavedSearch,
} from './search';

type SourceStore = Pick<Store, 'tags' | 'tagGroups' | 'fieldDefs' | 'history' | 'savedSearches'>;

/** A route recipients were picked by, with who came that way. The composer holds
 *  these while the message is written; sourceFromOrigins turns them into the
 *  record kept on the campaign. */
export interface SelectionOrigin {
  title: string;
  criteria: string[];
  /** How many contacts matched the criteria when they were picked. */
  matched?: number;
  view?: CampaignSourceView;
  ids: string[];
}

export const TIME_RANGE_LABELS = { all: 'Any time', today: 'Last 24h', week: 'Last 7 days', month: 'Last 30 days' } as const;

const SCOPE_LABELS: Record<ArchiveScope, string> = {
  active: 'Active contacts only',
  archived: 'Archived contacts only',
  all: 'Active and archived contacts',
};

function queryContext(store: SourceStore, now: number): QueryContext {
  return {
    now,
    tags: store.tags,
    tagGroups: store.tagGroups,
    fieldDefs: store.fieldDefs,
    history: store.history,
    savedSearches: store.savedSearches,
  };
}

/**
 * A query in words, followed by what each saved search it refers to said at the
 * time — "In saved search [Leads]" alone can't be rebuilt once Leads changes.
 */
export function queryLines(query: QueryGroup, store: SourceStore, label = 'Search', now = Date.now()): string[] {
  const ctx = queryContext(store, now);
  const lines = [`${label}: ${describeQuery(query, ctx)}`];
  const seen = new Set<string>();
  const queue = savedSearchIdsIn(query);
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const s = store.savedSearches?.[id];
    if (!s) continue;
    const q = normalizeQuery(s.query);
    lines.push(`Saved search “${s.name}” was: ${describeQuery(q, ctx)}`);
    queue.push(...savedSearchIdsIn(q));
  }
  return lines;
}

type ViewFilters = Omit<CampaignSourceView, 'words'>;

/** The tags and query of a view in today's words. */
export function viewWords(view: ViewFilters, store: SourceStore, now = Date.now()): string[] {
  return [
    ...(view.filterTags || []).map((id) => `Tag: ${store.tags[id]?.name || '(deleted tag)'}`),
    ...(view.query && !isQueryEmpty(view.query) ? queryLines(view.query, store, 'Search', now) : []),
  ];
}

function makeView(filters: ViewFilters, store: SourceStore, now = Date.now()): CampaignSourceView {
  return { ...filters, words: viewWords(filters, store, now) };
}

/** Has something this view searches on been renamed, edited or deleted since? */
export function viewChanged(view: CampaignSourceView, store: SourceStore, now = Date.now()): boolean {
  return JSON.stringify(viewWords(view, store, now)) !== JSON.stringify(view.words);
}

/** `view` further limited to contacts matching `when` (an action's "only if"). */
export function narrowView(
  view: CampaignSourceView | undefined, when: QueryGroup | undefined, store: SourceStore, now = Date.now(),
): CampaignSourceView | undefined {
  if (!view || !when || isQueryEmpty(when)) return view;
  const query = view.query && !isQueryEmpty(view.query) ? newGroup('and', [view.query, when]) : when;
  return makeView({ ...view, query }, store, now);
}

/** The composer's “Toggle all shown” as Contacts filters. Its search box reads
 *  names only, unlike Contacts', so it becomes a "Name contains" condition. */
export function composerView(search: string, tagId: string | null, store: SourceStore): CampaignSourceView {
  return makeView({
    archiveScope: 'active',
    ...(tagId ? { filterTags: [tagId] } : {}),
    ...(search.trim() ? { query: newGroup('and', [{ ...newCondition('name', 'text'), op: 'contains', value: search }]) } : {}),
  }, store);
}

/** A saved search as a campaign source: what it said, and which archive side. */
export function savedSearchPart(search: SavedSearch, store: SourceStore, now = Date.now()): CampaignSourcePart {
  const query = normalizeQuery(search.query);
  const archiveScope = search.archiveScope || 'active';
  return {
    title: `Saved search “${search.name}”`,
    criteria: [
      ...queryLines(query, store, 'Search', now),
      `Showing: ${SCOPE_LABELS[archiveScope]}`,
    ],
    view: makeView({
      archiveScope,
      query,
      ...(search.sortBy ? { sortBy: search.sortBy } : {}),
      ...(search.sortDir ? { sortDir: search.sortDir } : {}),
    }, store, now),
  };
}

/** Everything narrowing the Contacts list. */
export interface ContactsView {
  search: string;
  filterTags: string[];
  filterTagMode: 'all' | 'any';
  archiveScope: ArchiveScope;
  dateFilter: keyof typeof TIME_RANGE_LABELS;
  query: QueryGroup;
  /** The saved search applied, if any, and whether it was changed since. */
  preset?: { name: string; edited: boolean };
  sortBy: string;
  sortDir: 'asc' | 'desc';
  /** Contacts is limited to a hand-over from another screen, said in words. */
  only?: string;
}

/**
 * A selection made in the Contacts list. The sort order is only part of the
 * criteria when not everyone matching was picked — then it decides who "the
 * first page" was.
 */
export function contactsOrigin(
  view: ContactsView, store: SourceStore, ids: string[], matched: number, now = Date.now(),
): SelectionOrigin {
  const criteria: string[] = [];
  if (view.only) criteria.push(`Only the contacts from ${view.only}`);
  const typed = view.search.trim();
  if (typed) criteria.push(`Search box: “${typed}” (name or last message)`);
  if (view.filterTags.length) {
    const names = view.filterTags.map((id) => store.tags[id]?.name || '(deleted tag)');
    criteria.push(names.length === 1
      ? `Tag: ${names[0]}`
      : `Tags (${view.filterTagMode === 'all' ? 'has all of' : 'has any of'}): ${names.join(', ')}`);
  }
  if (!isQueryEmpty(view.query)) criteria.push(...queryLines(view.query, store, 'Advanced search', now));
  if (view.dateFilter !== 'all') criteria.push(`Time range: ${TIME_RANGE_LABELS[view.dateFilter]}`);
  if (!criteria.length) criteria.push('No search or tag filters');
  criteria.push(`Showing: ${SCOPE_LABELS[view.archiveScope]}`);
  if (ids.length < matched) {
    const dir = view.sortDir === 'asc' ? 'ascending' : 'descending';
    criteria.push(`Not everyone matching was selected. List sorted by ${SORT_LABELS[view.sortBy] || view.sortBy}, ${dir}`);
  }
  const title = view.preset
    ? `Contacts, saved search “${view.preset.name}”${view.preset.edited ? ' (edited, not saved)' : ''}`
    : 'Selected in Contacts';
  const filters = makeView({
    ...(typed ? { search: view.search } : {}),
    ...(view.filterTags.length ? { filterTags: view.filterTags, filterTagMode: view.filterTagMode } : {}),
    archiveScope: view.archiveScope,
    ...(view.dateFilter !== 'all' ? { dateFilter: view.dateFilter } : {}),
    ...(!isQueryEmpty(view.query) ? { query: view.query } : {}),
    sortBy: view.sortBy,
    sortDir: view.sortDir,
  }, store, now);
  // A handed-over list can't be rebuilt from filters, so none are kept to replay.
  return { title, criteria, matched, ...(view.only ? {} : { view: filters }), ids };
}

const originKey = (o: Pick<SelectionOrigin, 'title' | 'criteria'>) => JSON.stringify([o.title, o.criteria]);

/**
 * Attribute `ids` to `route`, taking them from whichever route had them before:
 * the record says how each person was most recently picked.
 */
export function addToOrigins(origins: SelectionOrigin[], route: Omit<SelectionOrigin, 'ids'>, ids: string[]): SelectionOrigin[] {
  if (!ids.length) return origins;
  const moving = new Set(ids);
  const key = originKey(route);
  let found = false;
  const next = origins.map((o) => {
    const kept = o.ids.filter((id) => !moving.has(id));
    if (originKey(o) !== key) return { ...o, ids: kept };
    found = true;
    return { ...o, ...route, ids: [...kept, ...ids] };
  });
  if (!found) next.push({ ...route, ids });
  return next.filter((o) => o.ids.length);
}

/** The record for a campaign going to `recipientIds`. */
export function sourceFromOrigins(origins: SelectionOrigin[], recipientIds: string[]): CampaignSource | undefined {
  const left = new Set(recipientIds);
  const parts: CampaignSourcePart[] = [];
  for (const o of origins) {
    let count = 0;
    for (const id of o.ids) if (left.delete(id)) count++;
    if (!count) continue;
    parts.push({
      title: o.title, criteria: o.criteria, count,
      ...(o.matched !== undefined ? { matched: o.matched } : {}),
      ...(o.view ? { view: o.view } : {}),
    });
  }
  if (left.size) parts.push({ title: 'Ticked by hand', criteria: [], count: left.size });
  return parts.length ? { parts } : undefined;
}

/** The record for an action's "Add to campaign" step. */
export function actionSource(
  label: string,
  chosenBy: Omit<CampaignSourcePart, 'count'>,
  send: { when?: QueryGroup; recipients: unknown[] },
  store: SourceStore,
): CampaignSource {
  const { view: chosenView, ...route } = chosenBy;
  const view = narrowView(chosenView, send.when, store);
  return {
    parts: [{
      ...route,
      ...(view ? { view } : {}),
      title: `Action “${label}” · ${chosenBy.title}`,
      criteria: [...chosenBy.criteria, ...(send.when ? queryLines(send.when, store, 'Only if') : [])],
      count: send.recipients.length,
    }],
  };
}

/** A resend's route: the failed sends of an earlier campaign, and how that one chose them. */
export function resendRoute(original: { name: string; sentOn: string; source?: CampaignSource }): Omit<SelectionOrigin, 'ids'> {
  return {
    title: `Failed sends from “${original.name}”`,
    criteria: [
      `Original campaign sent ${original.sentOn}`,
      ...(original.source?.parts || []).flatMap((p) => [`Originally: ${p.title}`, ...p.criteria.map((c) => `↳ ${c}`)]),
    ],
  };
}

/** A scheduled tag or saved-search audience, as its rule reads right now. */
export function audiencePart(audience: CampaignAudience, store: SourceStore, now = Date.now()): CampaignSourcePart {
  switch (audience.kind) {
    case 'contacts':
      return { title: 'Contacts picked by hand', criteria: [] };
    case 'tags': {
      const names = audience.tagIds.map((id) => store.tags?.[id]?.name || '(deleted tag)');
      // The audience ignores tags deleted since, so the view does too.
      const live = audience.tagIds.filter((id) => store.tags?.[id]);
      return {
        ...(live.length ? { view: makeView({ filterTags: live, filterTagMode: audience.match, archiveScope: 'active' }, store, now) } : {}),
        title: 'Scheduled by tag',
        criteria: [
          names.length === 1 ? `Tag: ${names[0]}` : `Tags (${audience.match === 'all' ? 'has all of' : 'has any of'}): ${names.join(', ')}`,
          `Showing: ${SCOPE_LABELS.active}`,
        ],
      };
    }
    case 'savedSearch': {
      const search = store.savedSearches?.[audience.savedSearchId];
      return search
        ? savedSearchPart(search, store, now)
        : { title: 'Scheduled by saved search', criteria: ['The saved search had been deleted'] };
    }
    case 'filtered': {
      const filter = normalizeQuery(audience.filter);
      if (!audience.savedSearchId) {
        const part = savedSearchPart({ id: '', name: '', query: filter, order: 0, createdAt: now, updatedAt: now, archiveScope: 'active' }, store, now);
        return { ...part, title: 'Custom search' };
      }
      const search = store.savedSearches?.[audience.savedSearchId];
      if (!search) {
        return { title: 'Scheduled by saved search', criteria: ['The saved search had been deleted', ...queryLines(filter, store, 'Only if', now)] };
      }
      const base = savedSearchPart(search, store, now);
      const view = narrowView(base.view, filter, store, now);
      return {
        ...base,
        title: `${base.title}, further narrowed`,
        criteria: [...base.criteria, ...queryLines(filter, store, 'Only if', now)],
        ...(view ? { view } : {}),
      };
    }
    default:
      return { title: 'Audience', criteria: [] };
  }
}

function readView(raw: unknown): CampaignSourceView | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const v = raw as Record<string, unknown>;
  const scope = v.archiveScope;
  if (scope !== 'active' && scope !== 'archived' && scope !== 'all') return undefined;
  const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []);
  const tags = strings(v.filterTags);
  return {
    archiveScope: scope,
    ...(typeof v.search === 'string' && v.search ? { search: v.search } : {}),
    ...(tags.length ? { filterTags: tags } : {}),
    ...(v.filterTagMode === 'all' || v.filterTagMode === 'any' ? { filterTagMode: v.filterTagMode } : {}),
    ...(v.dateFilter === 'today' || v.dateFilter === 'week' || v.dateFilter === 'month' ? { dateFilter: v.dateFilter } : {}),
    ...(v.query ? { query: normalizeQuery(v.query) } : {}),
    ...(typeof v.sortBy === 'string' && v.sortBy in SORT_LABELS ? { sortBy: v.sortBy } : {}),
    ...(v.sortDir === 'asc' || v.sortDir === 'desc' ? { sortDir: v.sortDir } : {}),
    words: strings(v.words),
  };
}

/**
 * A source arriving in a message or from another machine: only the shape the UI
 * can draw, or nothing.
 */
export function readCampaignSource(raw: unknown): CampaignSource | undefined {
  const list = (raw as { parts?: unknown } | null | undefined)?.parts;
  if (!Array.isArray(list)) return undefined;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const parts: CampaignSourcePart[] = [];
  for (const p of list as Array<Record<string, unknown> | null>) {
    if (!p || typeof p.title !== 'string' || !p.title) continue;
    const count = num(p.count);
    const matched = num(p.matched);
    const view = readView(p.view);
    parts.push({
      title: p.title,
      criteria: Array.isArray(p.criteria) ? p.criteria.filter((c): c is string => typeof c === 'string' && !!c) : [],
      ...(count !== undefined ? { count } : {}),
      ...(matched !== undefined ? { matched } : {}),
      ...(view ? { view } : {}),
    });
  }
  return parts.length ? { parts } : undefined;
}

/** "12 sent to, of 40 matching" — blank when neither number is known. */
export function partCounts(p: CampaignSourcePart): string {
  if (p.count === undefined) return '';
  const people = `${p.count} contact${p.count === 1 ? '' : 's'}`;
  return p.matched !== undefined && p.matched !== p.count ? `${people} of ${p.matched} matching` : people;
}

/** The whole record as plain text, for the Copy button and resend notes. */
export function sourceText(source: CampaignSource): string {
  return source.parts.map((p) => {
    const counts = partCounts(p);
    return [`${p.title}${counts ? ` (${counts})` : ''}`, ...p.criteria.map((c) => `  • ${c}`)].join('\n');
  }).join('\n');
}
