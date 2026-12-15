// Where the dashboard is, written into the page's URL hash so a reload — or
// Chrome discarding the tab while it sleeps and reloading it on return — lands
// back on the same page, saved search and open contact instead of Contacts.
//
//   #/contacts                          the contact list
//   #/contacts?search=<id>&contact=<id> with a saved search applied / a contact open
//   #/campaigns/past                    a page with a sub-view
//
// Only ids go in the URL, never names, filters or message text: the hash is
// what a person would copy, and it's re-read against whatever the store holds
// when the page comes back (a deleted search or contact is simply dropped).

export type Route = 'dashboard' | 'contacts' | 'tasks' | 'campaigns' | 'automations' | 'tags' | 'settings' | 'tracker' | 'birthdays';
export type CampaignView = 'compose' | 'upcoming' | 'active' | 'past' | 'templates';
export type SchemaView = 'tags' | 'fields';

export const ROUTES: readonly Route[] = ['dashboard', 'contacts', 'tasks', 'campaigns', 'automations', 'tags', 'settings', 'tracker', 'birthdays'];
const CAMPAIGN_VIEWS: readonly CampaignView[] = ['compose', 'upcoming', 'active', 'past', 'templates'];
const SCHEMA_VIEWS: readonly SchemaView[] = ['tags', 'fields'];

export interface UrlState {
  route: Route;
  /** Sub-view: a CampaignView on campaigns, a SchemaView on tags. */
  view?: string;
  /** Saved search applied to Contacts. */
  search?: string;
  /** Contact open in Contacts. */
  contact?: string;
}

const VIEWS: Partial<Record<Route, readonly string[]>> = { campaigns: CAMPAIGN_VIEWS, tags: SCHEMA_VIEWS };

/** The state a hash names, or null when it names none (empty, or not ours). */
export function parseHash(hash: string): UrlState | null {
  const raw = hash.replace(/^#/, '');
  if (!raw.startsWith('/')) return null;
  const [path, qs = ''] = raw.slice(1).split('?', 2);
  const [first, second] = path.split('/');
  const route = ROUTES.find((r) => r === first);
  if (!route) return null;
  const out: UrlState = { route };
  if (second && VIEWS[route]?.includes(second)) out.view = second;
  if (route === 'contacts') {
    const params = new URLSearchParams(qs);
    const search = params.get('search');
    const contact = params.get('contact');
    if (search) out.search = search;
    if (contact) out.contact = contact;
  }
  return out;
}

/** The hash for a state. Search and contact are only kept on Contacts. */
export function formatHash(s: UrlState): string {
  let out = `#/${s.route}`;
  if (s.view && VIEWS[s.route]?.includes(s.view)) out += `/${s.view}`;
  if (s.route === 'contacts') {
    const params = new URLSearchParams();
    if (s.search) params.set('search', s.search);
    if (s.contact) params.set('contact', s.contact);
    const qs = params.toString();
    if (qs) out += `?${qs}`;
  }
  return out;
}

/** Whether going from one hash to the other changes the page (a history entry) rather than what's on it. */
export function isPageChange(from: string, to: string): boolean {
  const a = parseHash(from);
  const b = parseHash(to);
  return !a || !b || a.route !== b.route || (a.view ?? '') !== (b.view ?? '');
}

export function campaignViewOf(s: UrlState | null): CampaignView | undefined {
  return s?.route === 'campaigns' ? CAMPAIGN_VIEWS.find((v) => v === s.view) : undefined;
}

export function schemaViewOf(s: UrlState | null): SchemaView | undefined {
  return s?.route === 'tags' ? SCHEMA_VIEWS.find((v) => v === s.view) : undefined;
}
