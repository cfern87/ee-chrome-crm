// Account + entitlement client for Not Another Social CRM.
//
// The extension itself stays local-first: nothing about your contacts ever
// leaves the machine. What this module does is answer one question — "is this
// person on the paid plan?" — so two features can be gated:
//
//   * more than FREE_CONTACT_LIMIT saved contacts   (storage.ts / saveStore)
//   * Google Drive sync                             (storage.ts / isDriveEnabled)
//
// Auth is a plain email+password (or pasted session) sign-in against the web
// platform's auth service. We keep the access/refresh token in
// chrome.storage.local, refresh it when it expires, and cache the entitlement
// answer so normal use never blocks on the network. If the network is down or
// the user is signed out, we fail CLOSED to the free tier — but we never delete
// data that already exists locally.

import { secureGet, secureSet, isTrustedContext } from './secureStore';

export const SUPABASE_URL = 'https://jivkzbtqnepzjgwzycjw.supabase.co';
export const SUPABASE_ANON_KEY ='sb_publishable_Lem1Q30_kVgPt0jO3kU5dQ_Wa906jkN';

/** The web platform (sign-up, billing, support). */
export const PLATFORM_URL = 'https://notanothersocialcrm.com';

/** How many contacts a free account may store. */
export const FREE_CONTACT_LIMIT = 25;

/**
 * chrome.storage.local key holding the signed-in session. Exported because the
 * extension is now gated on being signed in *everywhere* — the dashboard, the
 * popup and the in-page panel all watch this key via chrome.storage.onChanged so
 * signing in (or out) in one place unlocks (or locks) the others immediately,
 * rather than on their next poll.
 */
export const SESSION_KEY = 'crm_account_session';
const ENTITLEMENT_KEY = 'crm_entitlement_cache';

// Cached entitlement is trusted for this long before we re-check.
const ENTITLEMENT_TTL_MS = 6 * 60 * 60 * 1000; // 6h
// If we can't reach the server, keep honouring the last known answer for this
// long so a flaky connection doesn't lock a paying customer out mid-session.
const ENTITLEMENT_GRACE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const TOKEN_SKEW_MS = 60_000;
const ENTITLEMENT_TIMEOUT_MS = 6_000;
const AUTH_TIMEOUT_MS = 10_000;

export interface AccountSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
  email: string;
  userId: string;
}

export interface Entitlement {
  isPro: boolean;
  contactsLimit: number | null; // null = unlimited
  driveSync: boolean;
  status: string | null; // active | trialing | canceled | null
  email: string | null;
  signedIn: boolean;
  checkedAt: number;
  stale?: boolean; // served from cache because the server was unreachable
}

export const FREE_ENTITLEMENT: Entitlement = {
  isPro: false,
  contactsLimit: FREE_CONTACT_LIMIT,
  driveSync: false,
  status: null,
  email: null,
  signedIn: false,
  checkedAt: 0,
};

// ---- chrome.storage.local helpers ----

function alive(): boolean {
  try {
    return typeof chrome !== 'undefined' && !!chrome.storage?.local && !!chrome.runtime?.id;
  } catch {
    return false;
  }
}

function localGet<T>(key: string): Promise<T | null> {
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

function localSet(key: string, value: unknown): Promise<void> {
  if (!alive()) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      if (value === null) chrome.storage.local.remove(key, () => { void chrome.runtime.lastError; resolve(); });
      else chrome.storage.local.set({ [key]: value }, () => { void chrome.runtime.lastError; resolve(); });
    } catch { resolve(); }
  });
}

// ---- session ----

// SESSION_KEY in chrome.storage.local holds only a token-free marker (email,
// user id, expiry): it's what every surface watches to know "signed in", and
// the content script can read it. The tokens themselves live in secureStore
// (the extension origin's IndexedDB), which content scripts can't open.
// Security review A6.
const TOKENS_KEY = 'account_tokens';

type SessionMarker = Omit<AccountSession, 'accessToken' | 'refreshToken'> & Partial<Pick<AccountSession, 'accessToken' | 'refreshToken'>>;
interface SessionTokens { accessToken: string; refreshToken: string }

/**
 * The signed-in session. In our own pages and the worker this includes the
 * tokens; in a content script it's the marker with empty tokens, which is all
 * a content script ever needs (who's signed in).
 */
export async function getStoredSession(): Promise<AccountSession | null> {
  const marker = await localGet<SessionMarker>(SESSION_KEY);
  if (!marker) return null;
  // Older builds kept the tokens in the marker: move them out, once, from a
  // trusted context only (never into a page's storage).
  if (marker.accessToken && marker.refreshToken && isTrustedContext()) {
    await storeSession(marker as AccountSession);
    return marker as AccountSession;
  }
  const tokens = await secureGet<SessionTokens>(TOKENS_KEY);
  return {
    ...marker,
    accessToken: tokens?.accessToken ?? marker.accessToken ?? '',
    refreshToken: tokens?.refreshToken ?? marker.refreshToken ?? '',
  };
}

async function storeSession(s: AccountSession | null): Promise<void> {
  if (!s) {
    await secureSet(TOKENS_KEY, null);
    await localSet(SESSION_KEY, null);
    return;
  }
  await secureSet(TOKENS_KEY, { accessToken: s.accessToken, refreshToken: s.refreshToken });
  const marker: SessionMarker = { email: s.email, userId: s.userId, expiresAt: s.expiresAt };
  await localSet(SESSION_KEY, marker);
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  user?: { id?: string; email?: string };
  error?: string;
  error_description?: string;
  msg?: string;
}

function toSession(t: TokenResponse): AccountSession | null {
  if (!t.access_token || !t.refresh_token) return null;
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000,
    email: t.user?.email ?? '',
    userId: t.user?.id ?? '',
  };
}

async function authFetch(path: string, body: unknown): Promise<TokenResponse> {
  const res = await fetch(`${SUPABASE_URL}/auth/v1${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok) {
    throw new Error(json.error_description || json.msg || json.error || `Sign-in failed (${res.status}).`);
  }
  return json;
}

/** Sign in with the same email + password used on the website. */
export async function signIn(email: string, password: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const json = await authFetch('/token?grant_type=password', { email: email.trim(), password });
    const session = toSession(json);
    if (!session) return { ok: false, error: 'No session returned. Try again.' };
    await storeSession(session);
    await refreshEntitlement();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Sign out on this machine and drop back to the free tier. */
export async function signOut(): Promise<void> {
  const session = await getStoredSession();
  if (session) {
    try {
      await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
        method: 'POST',
        headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${session.accessToken}` },
      });
    } catch { /* best effort */ }
  }
  await storeSession(null);
  await localSet(ENTITLEMENT_KEY, null);
}

/** A valid access token, refreshing it if needed. Null when signed out. */
export async function getAccessToken(): Promise<string | null> {
  const session = await getStoredSession();
  if (!session) return null;
  // No tokens here (a content script, which only sees the marker): don't try a
  // refresh, and above all don't treat the failure as a dead session.
  if (!session.accessToken || !session.refreshToken) return null;
  if (session.expiresAt > Date.now() + TOKEN_SKEW_MS) return session.accessToken;

  try {
    const json = await authFetch('/token?grant_type=refresh_token', { refresh_token: session.refreshToken });
    const next = toSession(json);
    if (!next) return null;
    // The refresh response omits the user object on some versions — keep what we had.
    await storeSession({ ...next, email: next.email || session.email, userId: next.userId || session.userId });
    return next.accessToken;
  } catch (e) {
    const msg = String(e);
    // A hard rejection means the refresh token is dead — force a re-login.
    if (msg.includes('invalid') || msg.includes('400') || msg.includes('Refresh Token')) {
      await storeSession(null);
    }
    return null;
  }
}

// ---- entitlement ----

export function getCachedEntitlement(): Promise<Entitlement | null> {
  return localGet<Entitlement>(ENTITLEMENT_KEY);
}

/** Ask the platform what this account is entitled to, and cache the answer. */
export async function refreshEntitlement(): Promise<Entitlement> {
  const token = await getAccessToken();
  if (!token) {
    // Still signed in means the token REFRESH failed (offline, timed out) —
    // not that the account is gone. Throw so getEntitlement serves the cached
    // plan, instead of caching Free and locking a paying user out until the
    // next hourly check.
    if (await getStoredSession()) throw new Error('Could not refresh the account token.');
    const out = { ...FREE_ENTITLEMENT, checkedAt: Date.now() };
    await localSet(ENTITLEMENT_KEY, out);
    return out;
  }

  const session = await getStoredSession();
  // Bounded so a slow platform can't hold the popup or the dashboard: a
  // timeout throws, and getEntitlement then serves the cached plan (stale).
  const res = await fetch(`${PLATFORM_URL}/api/public/entitlement`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(ENTITLEMENT_TIMEOUT_MS),
  });

  if (res.status === 401) {
    await storeSession(null);
    const out = { ...FREE_ENTITLEMENT, checkedAt: Date.now() };
    await localSet(ENTITLEMENT_KEY, out);
    return out;
  }
  if (!res.ok) throw new Error(`Entitlement check failed (${res.status}).`);

  const json = (await res.json()) as {
    is_pro?: boolean;
    contacts_limit?: number | null;
    google_drive_sync?: boolean;
    subscription_status?: string | null;
    email?: string | null;
  };

  const out: Entitlement = {
    isPro: !!json.is_pro,
    contactsLimit: json.is_pro ? null : (json.contacts_limit ?? FREE_CONTACT_LIMIT),
    driveSync: !!json.google_drive_sync,
    status: json.subscription_status ?? null,
    email: json.email ?? session?.email ?? null,
    signedIn: true,
    checkedAt: Date.now(),
  };
  await localSet(ENTITLEMENT_KEY, out);
  return out;
}

/**
 * The entitlement to act on right now. Uses the cache when it's fresh, and
 * falls back to a stale-but-recent cache when the network is unreachable so a
 * paying customer isn't downgraded by a dropped Wi-Fi connection.
 */
export async function getEntitlement(force = false): Promise<Entitlement> {
  const raw = await getCachedEntitlement();
  // A check stamped in the future can only be a hand-edited cache: treat it as
  // absent rather than trusting it forever (security review C4).
  const cached = raw && typeof raw.checkedAt === 'number' && raw.checkedAt <= Date.now() + 60_000 ? raw : null;
  const fresh = cached && Date.now() - cached.checkedAt < ENTITLEMENT_TTL_MS;
  if (cached && fresh && !force) return cached;

  try {
    return await refreshEntitlement();
  } catch {
    if (cached && Date.now() - cached.checkedAt < ENTITLEMENT_GRACE_MS) {
      return { ...cached, stale: true };
    }
    return { ...FREE_ENTITLEMENT, signedIn: !!(await getStoredSession()), checkedAt: 0, stale: true };
  }
}

/** Convenience: is the paid plan active on this machine? */
export async function isPro(): Promise<boolean> {
  return (await getEntitlement()).isPro;
}

/** Contacts allowed on the current plan (Infinity when unlimited). */
export async function contactLimit(): Promise<number> {
  const ent = await getEntitlement();
  return ent.contactsLimit === null ? Infinity : ent.contactsLimit;
}

/** How often the background worker re-checks entitlement. */
export const ENTITLEMENT_ALARM = 'crm-entitlement-check';
export const ENTITLEMENT_PERIOD_MINUTES = 60;

// ---- Google / browser sign-in handoff ----
//
// Chrome extensions can't run the platform's Google OAuth flow directly, so we
// borrow the website's: open a small page on the platform, let the person sign
// in there however they like (Google or email), and the page hands the session
// back to this extension over chrome.runtime.sendMessage. Nothing but the
// session tokens crosses that bridge.

export const EXTENSION_AUTH_PATH = '/extension-auth';

export interface ExternalSessionPayload {
  accessToken?: string;
  access_token?: string;
  refreshToken?: string;
  refresh_token?: string;
  expiresAt?: number;
  expires_at?: number;
  expiresIn?: number;
  expires_in?: number;
  email?: string;
  userId?: string;
  user_id?: string;
}

// ---- handoff guard (security review A3) ----
//
// The sign-in page is a web page, and web origins may message this extension.
// Without a guard, any script on one of them (an XSS, a takeover of a preview
// deployment) could hand over the ATTACKER's session and silently log every
// visitor's extension into the attacker's account. So a handoff is accepted
// only while a sign-in the person started from the extension is pending, the
// tokens are checked against the auth server, and the account details come
// from that answer — never from the payload.

const HANDOFF_KEY = 'crm_signin_handoff';
/** How long after "Sign in" is pressed the website may hand a session back. */
export const HANDOFF_TTL_MS = 15 * 60 * 1000;

interface PendingHandoff { nonce: string; startedAt: number }

/** chrome.storage.session where there is one (content scripts can't read it), else local. */
function handoffArea(): chrome.storage.StorageArea | null {
  try {
    if (typeof chrome === 'undefined' || !chrome.storage) return null;
    return (chrome.storage as { session?: chrome.storage.StorageArea }).session || chrome.storage.local || null;
  } catch { return null; }
}

async function handoffGet(): Promise<PendingHandoff | null> {
  const area = handoffArea();
  if (!area) return null;
  try {
    const res = await area.get(HANDOFF_KEY);
    const h = res?.[HANDOFF_KEY] as PendingHandoff | undefined;
    return h && typeof h.nonce === 'string' && typeof h.startedAt === 'number' ? h : null;
  } catch { return null; }
}

async function handoffSet(h: PendingHandoff | null): Promise<void> {
  const area = handoffArea();
  if (!area) return;
  try {
    if (h) await area.set({ [HANDOFF_KEY]: h });
    else await area.remove(HANDOFF_KEY);
  } catch { /* best effort */ }
}

function randomNonce(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * Record that the person asked to sign in on the website, and return the page
 * to open. The nonce rides along so the site can echo it back; a site that
 * doesn't yet still works, because the pending window is checked either way.
 */
export async function beginWebSignIn(now = Date.now()): Promise<string> {
  const nonce = randomNonce();
  await handoffSet({ nonce, startedAt: now });
  return `${PLATFORM_URL}${EXTENSION_AUTH_PATH}?nonce=${nonce}`;
}

/** Who these tokens belong to, per the auth server. Null if it rejects them. */
async function verifyAccessToken(accessToken: string): Promise<{ id: string; email: string } | null> {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    method: 'GET',
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const u = (await res.json().catch(() => ({}))) as { id?: string; email?: string };
  return u.id ? { id: u.id, email: u.email ?? '' } : null;
}

/**
 * Accept a session handed over by the platform page — only while a sign-in
 * started here is pending (with the matching nonce, when the page echoes one),
 * and only for tokens the auth server vouches for.
 */
export async function adoptExternalSession(
  p: ExternalSessionPayload & { nonce?: string },
  now = Date.now(),
): Promise<{ ok: boolean; error?: string }> {
  const accessToken = p.accessToken || p.access_token;
  const refreshToken = p.refreshToken || p.refresh_token;
  if (!accessToken || !refreshToken) return { ok: false, error: 'Incomplete session.' };

  const pending = await handoffGet();
  if (!pending || now - pending.startedAt > HANDOFF_TTL_MS || pending.startedAt > now + 60_000) {
    return { ok: false, error: 'No sign-in was started from the extension. Press Sign in in the extension and try again.' };
  }
  if (p.nonce !== undefined && p.nonce !== pending.nonce) {
    return { ok: false, error: 'This sign-in link is out of date. Press Sign in in the extension again.' };
  }

  let user: { id: string; email: string } | null = null;
  try { user = await verifyAccessToken(accessToken); } catch { user = null; }
  if (!user) return { ok: false, error: 'The account service did not accept that sign-in. Try again.' };

  const expiresAt =
    p.expiresAt ??
    (p.expires_at ? p.expires_at * 1000 : undefined) ??
    now + (p.expiresIn ?? p.expires_in ?? 3600) * 1000;

  // Single use: another handoff needs another press.
  await handoffSet(null);
  await storeSession({ accessToken, refreshToken, expiresAt, email: user.email, userId: user.id });
  try { await refreshEntitlement(); } catch { /* offline — cache stands */ }
  return { ok: true };
}

/** Open the platform sign-in page (Google or email) in a new tab. */
export async function openWebSignIn(): Promise<void> {
  const url = await beginWebSignIn();
  try { chrome.tabs.create({ url }); } catch { /* no tabs API */ }
}

/** Is anyone signed in on this machine? Everything is gated on this. */
export async function isSignedIn(): Promise<boolean> {
  return !!(await getStoredSession());
}
