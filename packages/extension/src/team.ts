// Team workspaces: which workspace this browser is working in, and the client
// for the Supabase tables/RPCs in docs/TEAM_WORKSPACES_LOVABLE.md.
//
// See docs/TEAM_WORKSPACES.md for the design. In short: the personal workspace
// is today's store, untouched. A team workspace is one shared JSON document on
// the platform's Supabase, written with compare-and-swap, cached locally under
// its own key so personal and team data never share a slot.
//
// Like inboundClient.ts, the client never throws: every call resolves to
// { ok: false, error } so a missing server piece reads as a status, not a crash.

/** Id of the personal workspace (the user's own store). */
export const PERSONAL_WORKSPACE = 'personal';

/** chrome.storage.local key holding the active workspace id. */
export const ACTIVE_WORKSPACE_KEY = 'crm_active_workspace';

/** chrome.storage.local key caching the workspace list (for the switcher). */
export const WORKSPACES_CACHE_KEY = 'crm_workspaces';

/** How often the background pulls teammates' edits. */
export const TEAM_SYNC_ALARM = 'crm-team-sync';
export const TEAM_SYNC_PERIOD_MINUTES = 1;

export const TEAM_SETUP_PENDING_MESSAGE =
  'The server side of team workspaces is not set up yet (the Supabase tables/functions are missing).';

/**
 * 'owner' is the team's one primary owner (crm_teams.owner_id: billing, the
 * Pro check, scheduled automations by default). 'admin' can invite and remove
 * plain members. Both need the server's §7 (docs/TEAM_WORKSPACES_LOVABLE.md).
 */
export type TeamRole = 'owner' | 'admin' | 'member';

/** A role string from the server; anything unknown reads as a plain member. */
export function parseTeamRole(v: unknown): TeamRole {
  return v === 'owner' || v === 'admin' ? v : 'member';
}

/** Owners and admins manage the member list (invite, remove plain members). */
export function canManageMembers(w: { role: TeamRole }): boolean {
  return w.role === 'owner' || w.role === 'admin';
}

/**
 * What the extension says when the server has no owner/admin functions yet
 * (crm_transfer_team_ownership / crm_team_set_member_role are missing).
 */
export const TEAM_ROLES_SETUP_MESSAGE =
  'The server does not support admins or ownership transfer yet. It needs the "owners and admins" update (docs/TEAM_WORKSPACES_LOVABLE.md, section 7). Nothing was changed.';
export type SeatPurchasePolicy = 'owner' | 'members';

/** Pricing line used wherever teams are described. */
export const TEAM_PRICING_COPY = 'Teams include 2 seats (you included). Extra seats are $20/seat per month.';

export interface WorkspaceInfo {
  /** Team id (uuid). */
  id: string;
  name: string;
  role: TeamRole;
  /** 'invited' = waiting for this user to accept. */
  status: 'invited' | 'active';
  ownerEmail: string;
  /** Members plus pending invites — both take a seat. */
  memberCount: number;
  /** Seats the team can fill right now (included + paid, capped at maxSeats). */
  seatLimit: number;
  /** Included seats (2, or an admin's override). */
  freeSeats: number;
  /** Seats currently paid for. */
  paidSeats: number;
  /** Hard maximum for the team. */
  maxSeats: number;
  /** Who may buy seats: the owner only, or any active member. */
  seatPurchasePolicy: SeatPurchasePolicy;
  /** How many more seats the signed-in user can buy for this team (0 = can't). */
  seatsBuyable: number;
  /** False when the owner's Pro plan has lapsed: the workspace is read-only. */
  active: boolean;
}

export interface WorkspacesCache {
  list: WorkspaceInfo[];
  checkedAt: number;
  error?: string;
  /**
   * When the server first answered "team workspaces aren't set up". A single
   * such answer is normal while the database is being updated (a function is
   * briefly missing during a migration), so the list is only given up once it
   * has said so continuously for SETUP_GONE_MS.
   */
  setupPendingSince?: number;
}

/** How long "not set up" must persist before teams are treated as gone. */
export const SETUP_GONE_MS = 30 * 60_000;

/**
 * chrome.storage.local key: a one-off message about a workspace change the
 * user didn't make themselves ("you were moved to Personal because…"). The
 * dashboard and the Messenger panel show it until dismissed.
 */
export const WORKSPACE_NOTICE_KEY = 'crm_workspace_notice';

export interface WorkspaceNotice {
  at: number;
  text: string;
}

export interface TeamMember {
  email: string;
  role: TeamRole;
  status: 'invited' | 'active';
  invited_at: string;
  joined_at: string | null;
}

export function isTeamWorkspace(id: string | null | undefined): boolean {
  return !!id && id !== PERSONAL_WORKSPACE;
}

/** chrome.storage.local key of a team workspace's local cache. */
export function teamCacheKey(baseKey: string, teamId: string): string {
  return `${baseKey}@team:${teamId}`;
}

/** chrome.storage.local key of a team workspace's sync bookkeeping. */
export function teamSyncMetaKey(teamId: string): string {
  return `crm_team_sync@${teamId}`;
}

/**
 * chrome.storage.local key of a team workspace's "local edits not yet on the
 * server" flag. Its own key, not a field of the meta object: saves set it from
 * any context while the background clears it, and a read-modify-write of a
 * shared object would let one undo the other.
 */
export function teamDirtyKey(teamId: string): string {
  return `crm_team_dirty@${teamId}`;
}

/** chrome.storage.local key of when each record last arrived from the server (teamMerge.Arrivals). */
export function teamArrivalsKey(teamId: string): string {
  return `crm_team_arrivals@${teamId}`;
}

export interface TeamSyncMeta {
  /** Last successful round-trip with the server, epoch ms. */
  lastSyncAt?: number;
  /** Server version the local cache was last reconciled with. */
  version?: number;
  lastError?: string;
}

// ---- chrome.storage.local helpers ----

function alive(): boolean {
  try {
    return typeof chrome !== 'undefined' && !!chrome.storage?.local && !!chrome.runtime?.id;
  } catch {
    return false;
  }
}

export function localGet<T>(key: string): Promise<T | null> {
  if (!alive()) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(key, (res) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve((res?.[key] as T) ?? null);
      });
    } catch { resolve(null); }
  });
}

export function localSet(key: string, value: unknown): Promise<void> {
  if (!alive()) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      if (value === null || value === undefined) chrome.storage.local.remove(key, () => { void chrome.runtime.lastError; resolve(); });
      else chrome.storage.local.set({ [key]: value }, () => { void chrome.runtime.lastError; resolve(); });
    } catch { resolve(); }
  });
}

// ---- active workspace ----

/** The workspace this browser is working in. Personal unless a team was picked. */
export async function getActiveWorkspaceId(): Promise<string> {
  const v = await localGet<string>(ACTIVE_WORKSPACE_KEY);
  return typeof v === 'string' && v ? v : PERSONAL_WORKSPACE;
}

export async function getCachedWorkspaces(): Promise<WorkspacesCache> {
  return (await localGet<WorkspacesCache>(WORKSPACES_CACHE_KEY)) || { list: [], checkedAt: 0 };
}

/** The cached record for one team, or null. */
export async function getWorkspaceInfo(id: string): Promise<WorkspaceInfo | null> {
  if (!isTeamWorkspace(id)) return null;
  return (await getCachedWorkspaces()).list.find((w) => w.id === id) || null;
}

export async function getTeamSyncMeta(teamId: string): Promise<TeamSyncMeta> {
  return (await localGet<TeamSyncMeta>(teamSyncMetaKey(teamId))) || {};
}

export async function patchTeamSyncMeta(teamId: string, patch: Partial<TeamSyncMeta>): Promise<void> {
  const cur = await getTeamSyncMeta(teamId);
  await localSet(teamSyncMetaKey(teamId), { ...cur, ...patch });
}

// ---- Supabase client ----

type Fail = { ok: false; error: string; status?: number; setupPending?: boolean };

export interface TeamClientDeps {
  baseUrl: string;
  anonKey: string;
  getToken(): Promise<string | null>;
  fetch: typeof fetch;
}

export interface TeamStoreGet {
  ok: true;
  version: number;
  /** null when unchanged since the known version, or nothing written yet. */
  data: unknown | null;
  active: boolean;
}

export interface TeamStorePut {
  ok: true;
  /** False when another writer got there first (stale expected version). */
  written: boolean;
  version: number;
}

function firstRow(data: unknown): Record<string, unknown> | null {
  const row = Array.isArray(data) ? data[0] : data;
  return row && typeof row === 'object' ? (row as Record<string, unknown>) : null;
}

function toWorkspace(r: Record<string, unknown>): WorkspaceInfo {
  const num = (v: unknown, fallback: number) =>
    (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? fallback : Number(v));
  const seatLimit = num(r.seat_limit, 0);
  return {
    id: String(r.team_id ?? ''),
    name: String(r.name ?? 'Team'),
    role: parseTeamRole(r.role),
    status: r.status === 'invited' ? 'invited' : 'active',
    ownerEmail: String(r.owner_email ?? ''),
    memberCount: Number(r.member_count ?? 0) || 0,
    seatLimit,
    // Older servers send only seat_limit: treat it all as included, none buyable.
    freeSeats: num(r.free_seats, seatLimit),
    paidSeats: num(r.paid_seats, 0),
    maxSeats: num(r.max_seats, seatLimit),
    seatPurchasePolicy: r.seat_purchase_policy === 'members' ? 'members' : 'owner',
    seatsBuyable: num(r.seats_buyable, 0),
    active: r.active !== false,
  };
}

export function makeTeamClient(deps: TeamClientDeps) {
  async function rpc(name: string, args: Record<string, unknown>): Promise<{ ok: true; data: unknown } | Fail> {
    const token = await deps.getToken();
    if (!token) return { ok: false, error: 'Not signed in.' };
    let res: Response;
    try {
      res = await deps.fetch(`${deps.baseUrl}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: { apikey: deps.anonKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
      });
    } catch (e) {
      return { ok: false, error: String(e) };
    }
    const text = await res.text().catch(() => '');
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!res.ok) {
      const j = (json || {}) as { code?: string; message?: string; error?: string };
      if (j.code === 'PGRST202' || j.code === '42P01' || j.code === 'PGRST205' || (res.status === 404 && !j.message)) {
        return { ok: false, error: TEAM_SETUP_PENDING_MESSAGE, status: res.status, setupPending: true };
      }
      return { ok: false, error: j.message || j.error || `Server replied ${res.status}.`, status: res.status };
    }
    return { ok: true, data: json };
  }
  // Compiled without strictNullChecks, so narrow on the `error` field.
  const failed = (r: { ok: true; data: unknown } | Fail): r is Fail => 'error' in r;

  return {
    async myWorkspaces(): Promise<{ ok: true; list: WorkspaceInfo[] } | Fail> {
      const r = await rpc('crm_my_workspaces', {});
      if (failed(r)) return r;
      const rows = Array.isArray(r.data) ? (r.data as Record<string, unknown>[]) : [];
      return { ok: true, list: rows.map(toWorkspace).filter((w) => w.id) };
    },

    async createTeam(name: string): Promise<{ ok: true; id: string } | Fail> {
      const r = await rpc('crm_create_team', { p_name: name });
      if (failed(r)) return r;
      const id = typeof r.data === 'string' ? r.data : String(firstRow(r.data)?.crm_create_team ?? '');
      return id ? { ok: true, id } : { ok: false, error: 'The server did not return a team.' };
    },

    async invite(teamId: string, email: string): Promise<{ ok: true } | Fail> {
      const r = await rpc('crm_invite_member', { p_team: teamId, p_email: email });
      return failed(r) ? r : { ok: true };
    },

    async setSeatPurchasePolicy(teamId: string, policy: SeatPurchasePolicy): Promise<{ ok: true } | Fail> {
      const r = await rpc('crm_team_set_seat_purchase_policy', { p_team: teamId, p_policy: policy });
      return failed(r) ? r : { ok: true };
    },

    async remove(teamId: string, email: string): Promise<{ ok: true } | Fail> {
      const r = await rpc('crm_remove_member', { p_team: teamId, p_email: email });
      return failed(r) ? r : { ok: true };
    },

    async accept(teamId: string): Promise<{ ok: true } | Fail> {
      const r = await rpc('crm_accept_invite', { p_team: teamId });
      return failed(r) ? r : { ok: true };
    },

    async members(teamId: string): Promise<{ ok: true; members: TeamMember[] } | Fail> {
      const r = await rpc('crm_team_members_list', { p_team: teamId });
      if (failed(r)) return r;
      const rows = Array.isArray(r.data) ? (r.data as TeamMember[]) : [];
      return { ok: true, members: rows.map((m) => ({ ...m, role: parseTeamRole(m.role) })) };
    },

    /** Owner only: make a member an admin, or an admin a plain member again. */
    async setMemberRole(teamId: string, email: string, role: 'admin' | 'member'): Promise<{ ok: true } | Fail> {
      const r = await rpc('crm_team_set_member_role', { p_team: teamId, p_email: email, p_role: role });
      return failed(r) ? r : { ok: true };
    },

    /** Owner only: hand the team to an active member; the caller becomes an admin. */
    async transferOwnership(teamId: string, email: string): Promise<{ ok: true } | Fail> {
      const r = await rpc('crm_transfer_team_ownership', { p_team: teamId, p_email: email });
      return failed(r) ? r : { ok: true };
    },

    async deleteTeam(teamId: string): Promise<{ ok: true } | Fail> {
      const r = await rpc('crm_delete_team', { p_team: teamId });
      return failed(r) ? r : { ok: true };
    },

    async getStore(teamId: string, knownVersion: number): Promise<TeamStoreGet | Fail> {
      const r = await rpc('crm_team_store_get', { p_team: teamId, p_known_version: knownVersion });
      if (failed(r)) return r;
      const row = firstRow(r.data);
      if (!row) return { ok: false, error: 'The server returned nothing.' };
      return { ok: true, version: Number(row.version) || 0, data: row.data ?? null, active: row.active !== false };
    },

    async putStore(teamId: string, expectedVersion: number, data: unknown): Promise<TeamStorePut | Fail> {
      const r = await rpc('crm_team_store_put', { p_team: teamId, p_expected_version: expectedVersion, p_data: data });
      if (failed(r)) return r;
      const row = firstRow(r.data);
      if (!row) return { ok: false, error: 'The server returned nothing.' };
      return { ok: true, written: row.ok === true, version: Number(row.version) || 0 };
    },

    /**
     * Owner/admin: the team's recent saved versions, newest first (security
     * review A1 — a teammate can't wipe the shared data for good). Answers
     * setupPending on a server without docs/SECURITY_SERVER_LOVABLE.md §2.
     */
    async history(teamId: string): Promise<{ ok: true; versions: TeamVersion[] } | Fail> {
      const r = await rpc('crm_team_store_history', { p_team: teamId });
      if (failed(r)) return r;
      const rows = Array.isArray(r.data) ? (r.data as Record<string, unknown>[]) : [];
      return {
        ok: true,
        versions: rows.map((x) => ({
          version: Number(x.version) || 0,
          savedAt: String(x.saved_at ?? ''),
          savedBy: String(x.saved_by_email ?? ''),
          contacts: Number(x.contact_count ?? 0) || 0,
        })),
      };
    },

    /** Owner/admin: make an old version the current one (as a new version). */
    async restore(teamId: string, version: number): Promise<{ ok: true } | Fail> {
      const r = await rpc('crm_team_store_restore', { p_team: teamId, p_version: version });
      return failed(r) ? r : { ok: true };
    },
  };
}

export interface TeamVersion { version: number; savedAt: string; savedBy: string; contacts: number }

export type TeamClient = ReturnType<typeof makeTeamClient>;

/** True when an error means this user is no longer in the team. */
export function isNotMemberError(error: string | undefined): boolean {
  return !!error && /not a member/i.test(error);
}

// ---- seats (the backend does the math; these only word it) ----

/** crm_invite_member's error when the team has no free seat. */
export function isTeamFullError(error: string | undefined): boolean {
  return !!error && /^This team is full/i.test(error.trim());
}

/** Where seats are bought: the website, with this team's card highlighted. */
export function addSeatsUrl(teamId: string): string {
  return `https://notanothersocialcrm.com/account/teams?team=${encodeURIComponent(teamId)}`;
}

/** "2 included + 1 paid · max 10". */
export function seatBreakdown(w: WorkspaceInfo): string {
  return `${w.freeSeats} included${w.paidSeats > 0 ? ` + ${w.paidSeats} paid` : ''} · max ${w.maxSeats}`;
}

/** Why this user can't add seats to the team, or null when they can (or no reason applies). */
export function addSeatsBlockedReason(w: WorkspaceInfo): string | null {
  if (w.seatsBuyable > 0) return null;
  if (!w.active) return 'The team owner needs an active Pro plan before seats can be added.';
  if (w.role !== 'owner' && w.seatPurchasePolicy === 'owner') return 'Only the team owner can add seats.';
  if (w.seatLimit >= w.maxSeats) return `This team has the maximum of ${w.maxSeats} seats.`;
  return null;
}
