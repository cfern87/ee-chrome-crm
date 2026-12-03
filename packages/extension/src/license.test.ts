// @vitest-environment node
// Security review A3 / C3 / C4: the website sign-in handoff and the entitlement cache.
import { describe, it, expect, beforeEach, vi } from 'vitest';

type Bag = Record<string, unknown>;
const local: Bag = {};
const session: Bag = {};

function area(bag: Bag) {
  return {
    get: (key: string, cb?: (r: Bag) => void) => {
      const out = key in bag ? { [key]: structuredClone(bag[key]) } : {};
      if (cb) { cb(out); return undefined; }
      return Promise.resolve(out);
    },
    set: (o: Bag, cb?: () => void) => { Object.assign(bag, structuredClone(o)); if (cb) { cb(); return undefined; } return Promise.resolve(); },
    remove: (k: string, cb?: () => void) => { delete bag[k]; if (cb) { cb(); return undefined; } return Promise.resolve(); },
  };
}

const created: string[] = [];
(globalThis as any).chrome = {
  runtime: { id: 'test', lastError: undefined },
  storage: { local: area(local), session: area(session) },
  tabs: { create: ({ url }: { url: string }) => { created.push(url); } },
};

const lic = await import('./license');

/** /auth/v1/user answers for this token; everything else is a 200 entitlement. */
function mockFetch(users: Record<string, { id: string; email: string }>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(String(url));
    if (String(url).endsWith('/auth/v1/user')) {
      const tok = String((init?.headers as Record<string, string>)?.Authorization || '').replace('Bearer ', '');
      const u = users[tok];
      return new Response(u ? JSON.stringify(u) : '{}', { status: u ? 200 : 401 });
    }
    return new Response(JSON.stringify({ is_pro: false }), { status: 200 });
  }));
  return calls;
}

const SESSION = { access_token: 'good-token', refresh_token: 'r1', expires_in: 3600, email: 'attacker@evil', user_id: 'evil' };

beforeEach(() => {
  for (const k of Object.keys(local)) delete local[k];
  for (const k of Object.keys(session)) delete session[k];
  created.length = 0;
});

describe('security: website sign-in handoff', () => {
  it('refuses a session nobody asked for (the session-fixation replay)', async () => {
    mockFetch({ 'good-token': { id: 'u1', email: 'me@x.co' } });
    const res = await lic.adoptExternalSession(SESSION);
    expect(res.ok).toBe(false);
    expect(await lic.getStoredSession()).toBeNull();
  });

  it('accepts after Sign in was pressed, taking the account from the server, once', async () => {
    mockFetch({ 'good-token': { id: 'u1', email: 'me@x.co' } });
    await lic.openWebSignIn();
    expect(created[0]).toMatch(/^https:\/\/notanothersocialcrm\.com\/extension-auth\?nonce=[0-9a-f]{32}$/);
    // The pending record lives in session storage, out of content scripts' reach.
    expect(Object.keys(session)).toContain('crm_signin_handoff');

    const res = await lic.adoptExternalSession(SESSION);
    expect(res.ok).toBe(true);
    const s = await lic.getStoredSession();
    expect(s?.email).toBe('me@x.co');
    expect(s?.userId).toBe('u1');

    // Single use.
    const again = await lic.adoptExternalSession({ ...SESSION, access_token: 'good-token' });
    expect(again.ok).toBe(false);
  });

  it('refuses a wrong nonce when the page echoes one', async () => {
    mockFetch({ 'good-token': { id: 'u1', email: 'me@x.co' } });
    const url = await lic.beginWebSignIn();
    const nonce = new URL(url).searchParams.get('nonce')!;
    expect((await lic.adoptExternalSession({ ...SESSION, nonce: 'nope' })).ok).toBe(false);
    expect((await lic.adoptExternalSession({ ...SESSION, nonce })).ok).toBe(true);
  });

  it('refuses tokens the auth server rejects', async () => {
    mockFetch({});
    await lic.beginWebSignIn();
    expect((await lic.adoptExternalSession(SESSION)).ok).toBe(false);
    expect(await lic.getStoredSession()).toBeNull();
  });

  it('refuses once the pending window has passed', async () => {
    mockFetch({ 'good-token': { id: 'u1', email: 'me@x.co' } });
    const t0 = Date.now();
    await lic.beginWebSignIn(t0);
    expect((await lic.adoptExternalSession(SESSION, t0 + lic.HANDOFF_TTL_MS + 1)).ok).toBe(false);
  });
});

describe('security: entitlement cache', () => {
  it('ignores a hand-edited cache stamped in the future', async () => {
    mockFetch({});
    local.crm_entitlement_cache = {
      isPro: true, contactsLimit: null, driveSync: true, status: 'active', email: 'x', signedIn: true,
      checkedAt: Date.now() * 2,
    };
    const ent = await lic.getEntitlement();
    expect(ent.isPro).toBe(false);
  });
});

describe('security: tokens kept out of content-script reach', () => {
  it('stores only a token-free marker where content scripts can read', async () => {
    mockFetch({ 'good-token': { id: 'u1', email: 'me@x.co' } });
    await lic.beginWebSignIn();
    expect((await lic.adoptExternalSession(SESSION)).ok).toBe(true);
    const marker = local[lic.SESSION_KEY] as Record<string, unknown>;
    expect(marker.email).toBe('me@x.co');
    expect(marker).not.toHaveProperty('accessToken');
    expect(marker).not.toHaveProperty('refreshToken');
    expect(JSON.stringify(local[lic.SESSION_KEY])).not.toContain('good-token');
    // Trusted contexts still get the whole session.
    expect((await lic.getStoredSession())?.refreshToken).toBe('r1');
  });

  it('moves tokens out of an older marker', async () => {
    local[lic.SESSION_KEY] = { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600_000, email: 'e', userId: 'u' };
    expect((await lic.getStoredSession())?.accessToken).toBe('a');
    expect(local[lic.SESSION_KEY]).not.toHaveProperty('accessToken');
    expect((await lic.getStoredSession())?.accessToken).toBe('a');
  });

  it('a content script sees who is signed in, gets no tokens, and never signs out', async () => {
    mockFetch({});
    local[lic.SESSION_KEY] = { email: 'e', userId: 'u', expiresAt: Date.now() - 1 };
    (globalThis as any).location = { protocol: 'https:' };
    try {
      const s = await lic.getStoredSession();
      expect(s?.email).toBe('e');
      expect(s?.accessToken).toBe('');
      expect(await lic.getAccessToken()).toBeNull();
      expect(await lic.isSignedIn()).toBe(true);
    } finally {
      delete (globalThis as any).location;
    }
  });
});
