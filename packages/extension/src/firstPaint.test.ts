// The cache-first paths behind the dashboard's and popup's first paint, and
// the entitlement fallback when the account token can't be refreshed.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

const mem: Record<string, unknown> = {};

vi.stubGlobal('chrome', {
  runtime: { id: 'test', lastError: undefined },
  storage: {
    local: {
      get(keys: string | string[], cb: (r: Record<string, unknown>) => void) {
        const out: Record<string, unknown> = {};
        for (const k of Array.isArray(keys) ? keys : [keys]) if (k in mem) out[k] = JSON.parse(JSON.stringify(mem[k]));
        cb(out);
      },
      set(items: Record<string, unknown>, cb?: () => void) {
        for (const [k, v] of Object.entries(items)) mem[k] = JSON.parse(JSON.stringify(v));
        cb?.();
      },
      remove(keys: string | string[], cb?: () => void) {
        for (const k of Array.isArray(keys) ? keys : [keys]) delete mem[k];
        cb?.();
      },
    },
    onChanged: { addListener() {}, removeListener() {} },
  },
});

type StorageModule = typeof import('./storage');
type LicenseModule = typeof import('./license');
let S: StorageModule;
let L: LicenseModule;

beforeAll(async () => {
  S = await import('./storage');
  L = await import('./license');
});

beforeEach(() => {
  for (const k of Object.keys(mem)) delete mem[k];
  S.invalidateLoadCache();
});

const conv = (id: string) => ({
  id, participantName: id, participantId: id, lastMessage: '', lastMessageTime: 0,
  tags: [] as string[], archived: false, createdAt: 1, updatedAt: 1,
});

describe('peekStore', () => {
  it('returns the personal local cache, stamped, without touching the network', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    mem.facebook_crm_store = { ...S.EMPTY_STORE, conversations: { a: conv('a'), b: conv('b') } };
    const s = await S.peekStore();
    expect(s && Object.keys(s.conversations).sort()).toEqual(['a', 'b']);
    expect(s?.workspace).toBe('personal');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is null when nothing is cached, so the caller waits for the real load', async () => {
    expect(await S.peekStore()).toBeNull();
  });

  it('reads the active team cache, not the personal one', async () => {
    mem.facebook_crm_store = { ...S.EMPTY_STORE, conversations: { p: conv('p') } };
    mem['facebook_crm_store@team:team1'] = { ...S.EMPTY_STORE, conversations: { t: conv('t') } };
    mem.crm_active_workspace = 'team1';
    const s = await S.peekStore();
    expect(s && Object.keys(s.conversations)).toEqual(['t']);
    expect(s?.workspace).toBe('team1');
  });
});

describe('getEntitlement when the token refresh fails', () => {
  it('keeps the cached Pro plan (stale) instead of caching Free', async () => {
    mem.crm_account_session = { accessToken: 'old', refreshToken: 'r', expiresAt: Date.now() - 1000, email: 'me@x.y', userId: 'u' };
    mem.crm_entitlement_cache = {
      isPro: true, contactsLimit: null, driveSync: true, status: 'active', email: 'me@x.y', signedIn: true,
      checkedAt: Date.now() - 7 * 60 * 60 * 1000, // past the 6h TTL, inside the grace period
    };
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const ent = await L.getEntitlement();
    expect(ent.isPro).toBe(true);
    expect(ent.stale).toBe(true);
    expect((mem.crm_entitlement_cache as { isPro: boolean }).isPro).toBe(true);
    expect(mem.crm_account_session).toBeTruthy(); // a network failure is not a sign-out
  });
});
