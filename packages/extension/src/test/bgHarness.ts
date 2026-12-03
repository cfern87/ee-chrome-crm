// Cross-workspace harness: the REAL background worker (background.ts) running
// against an in-memory chrome.* and a fake platform server, so a test can put
// the same contact in Personal and in team "acme", start something in one,
// switch to the other at a chosen moment, and see exactly where every write,
// webhook and trigger went.
//
// Each bootBackground() is a fresh module graph (vi.resetModules) with fresh
// listener arrays, so no state leaks between tests: storage.ts's load cache,
// background.ts's store lock, teamService's push timer.

import { vi, it } from 'vitest';
import type { Store, Conversation } from '../storage';
import type { Campaign } from '../campaigns';

export const PERSONAL_KEY = 'facebook_crm_store';
export const teamKey = (id: string) => `facebook_crm_store@team:${id}`;
export const ME = 'me@x.y';
export const SUPABASE = 'https://jivkzbtqnepzjgwzycjw.supabase.co';

type Listener = (...args: any[]) => any;
type OnChanged = (changes: Record<string, { newValue?: unknown; oldValue?: unknown }>, area: string) => void;

export interface WebhookCall { url: string; body: any }
export interface TeamDoc { version: number; data: any; active: boolean }

export interface Harness {
  mem: Record<string, any>;
  /** Raw storage as JSON-cloned values. */
  get(key: string): any;
  set(key: string, value: unknown): void;
  /** Send a runtime message the way a page does; resolves with the response. */
  /** `sender` defaults to one of our own extension pages; pass a content-script or foreign sender to test caller checks. */
  send<T = any>(msg: unknown, sender?: { id?: string; url?: string; tab?: unknown }): Promise<T>;
  /** Fire a chrome.alarms alarm by name. */
  alarm(name: string): void;
  bg: any;
  storage: typeof import('../storage');
  webhooks: WebhookCall[];
  /** Server-side team docs (fake crm_team_store_get / _put with CAS). */
  server: Record<string, TeamDoc>;
  /** Team ids the fake server says I'm in (edit to simulate removal). */
  memberOf: string[];
  /** Every RPC name called, in order. */
  rpcs: string[];
  /** While true, the team store RPCs answer 503 (server unreachable). */
  teamServerDown?: boolean;
  /** Runs before a webhook POST is answered — to switch workspace mid-delivery. */
  beforeWebhookReply?: (url: string, body: any) => void | Promise<void>;
  /** Hooks into the fake content script that answers sends. */
  content: ContentFake;
  /** Run fn the next time `key` is read from chrome.storage.local (once). */
  onRead(key: string, fn: () => void | Promise<void>, nth?: number): void;
  /** Run fn right after the next write of `key`, before the writer continues (once). */
  onWrite(key: string, fn: () => void | Promise<void>): void;
  /** Writes of these keys are refused as over quota (chrome.runtime.lastError set, nothing stored). */
  refuse: Set<string>;
  personal(): Store;
  team(id?: string): Store;
  switchTo(ws: string): Promise<void>;
  settle(ms?: number): Promise<void>;
}

export interface ContentFake {
  /** Called when the background asks the fake content script to send. */
  beforeReply?: (payload: any) => void | Promise<void>;
  /** Reply the fake gives (default: sent ok). */
  reply: (payload: any) => any;
  /** Every CRM_SEND_MESSAGE / CRM_SEND_VIA_DRAWER payload. */
  sends: any[];
  /** Answer to a reply check's list scroll (CRM_SCAN_READ_STATES); unset = no answer. */
  scanReply?: (payload: any) => any;
  /** Runs while the scroll is "in progress", before its answer — e.g. to switch workspace. */
  beforeScanReply?: (payload: any) => void | Promise<void>;
  /** Whether the fake hands the "sent" log back (LOG_CAMPAIGN_SEND) like content.ts does. */
  logBack: boolean;
}

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export function conv(id: string, over: Partial<Conversation> = {}): Conversation {
  return {
    id, participantName: id, participantId: id, lastMessage: '', lastMessageTime: 0,
    tags: [], archived: false, createdAt: 1, updatedAt: 1,
    chatUrl: `https://www.facebook.com/messages/t/${id}/`, ...over,
  } as Conversation;
}

export function tag(id: string) {
  return { id, name: id, color: '#123456', createdAt: 1, updatedAt: 1 };
}

export function storeOf(convs: Conversation[], extra: Partial<Store> = {}): Store {
  const tags: Record<string, any> = {};
  for (const c of convs) for (const t of c.tags) tags[t] = tag(t);
  return {
    conversations: Object.fromEntries(convs.map((c) => [c.id, c])),
    tags: { ...tags, ...(extra.tags || {}) },
    tagGroups: {}, fieldDefs: {}, savedSearches: {}, notes: {}, settings: {}, deleted: {},
    ...extra,
    ...(extra.tags ? { tags: { ...tags, ...extra.tags } } : {}),
  } as Store;
}

export interface Seed {
  personal?: Store;
  teams?: Record<string, Store | null>;
  /** Server copy of each team (defaults to the local copy). */
  serverTeams?: Record<string, Store>;
  active?: string;
  /** Workspace list entries, by team id. */
  teamInfo?: Record<string, Partial<{ role: string; status: string; active: boolean; name: string }>>;
  campaigns?: Campaign[];
  signedIn?: boolean;
}

export async function bootBackground(seed: Seed = {}): Promise<Harness> {
  vi.resetModules();
  const mem: Record<string, any> = {};
  const onChanged: OnChanged[] = [];
  const onMessage: Listener[] = [];
  const onAlarm: Listener[] = [];
  const readHooks: { key: string; fn: () => void | Promise<void>; nth: number }[] = [];
  const writeHooks: { key: string; fn: () => void | Promise<void> }[] = [];
  const refuse = new Set<string>();
  const webhooks: WebhookCall[] = [];
  const rpcs: string[] = [];
  const server: Record<string, TeamDoc> = {};
  const content: ContentFake = {
    reply: () => ({ ok: true, deliveryStatus: 'Sent', log: ['fake send'] }),
    sends: [],
    logBack: true,
  };

  const fire = (changes: Record<string, { newValue?: unknown }>) => {
    for (const l of [...onChanged]) { try { l(changes, 'local'); } catch { /* listener errors are the listener's */ } }
  };

  const local = {
    get(keys: string | string[] | null, cb: (r: Record<string, unknown>) => void) {
      const list = keys == null ? Object.keys(mem) : Array.isArray(keys) ? keys : [keys];
      const run = async () => {
        // '*' counts storage reads of any key (one per get call).
        const any = readHooks.find((h) => h.key === '*');
        if (any) {
          any.nth -= 1;
          if (any.nth <= 0) { readHooks.splice(readHooks.indexOf(any), 1); await any.fn(); }
        }
        for (const k of list) {
          const hook = readHooks.find((h) => h.key === k);
          if (hook) {
            hook.nth -= 1;
            if (hook.nth <= 0) {
              readHooks.splice(readHooks.indexOf(hook), 1);
              await hook.fn();
            }
          }
        }
        const out: Record<string, unknown> = {};
        for (const k of list) if (k in mem) out[k] = clone(mem[k]);
        cb(out);
      };
      if (readHooks.length) { void run(); return; }
      const out: Record<string, unknown> = {};
      for (const k of list) if (k in mem) out[k] = clone(mem[k]);
      cb(out);
    },
    set(items: Record<string, unknown>, cb?: () => void) {
      if (Object.keys(items).some((k) => refuse.has(k))) {
        const rt = (globalThis as any).chrome.runtime;
        rt.lastError = { message: 'QUOTA_BYTES quota exceeded' };
        try { cb?.(); } finally { rt.lastError = undefined; }
        return;
      }
      const changes: Record<string, { newValue?: unknown }> = {};
      for (const [k, v] of Object.entries(items)) { mem[k] = clone(v); changes[k] = { newValue: clone(v) }; }
      fire(changes);
      const hook = writeHooks.find((h) => h.key in items);
      if (hook) {
        writeHooks.splice(writeHooks.indexOf(hook), 1);
        // The writer's callback waits for the injected action, so it lands
        // exactly between this write and whatever the writer does next.
        void Promise.resolve(hook.fn()).then(() => cb?.());
        return;
      }
      cb?.();
    },
    remove(keys: string | string[], cb?: () => void) {
      const changes: Record<string, { newValue?: unknown }> = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) { delete mem[k]; changes[k] = { newValue: undefined }; }
      fire(changes);
      cb?.();
    },
  };

  let nextTabId = 100;
  const tabs: Record<number, { id: number; status: string; url: string; windowId: number }> = {};
  const makePort = () => {
    const msgL: Listener[] = [];
    const discL: Listener[] = [];
    return {
      name: 'crm-send',
      onMessage: { addListener: (l: Listener) => msgL.push(l) },
      onDisconnect: { addListener: (l: Listener) => discL.push(l) },
      disconnect() { /* nothing */ },
      postMessage(msg: any) {
        void (async () => {
          if (msg?.type === 'CRM_SEND_MESSAGE' || msg?.type === 'CRM_SEND_VIA_DRAWER') {
            const p = msg.payload || {};
            content.sends.push(clone(p));
            await content.beforeReply?.(p);
            const res = content.reply(p);
            if (res?.ok && content.logBack && p.logTo) {
              await harness.send({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: p.logTo, threadId: p.threadId, message: p.message, dryRun: !!p.dryRun } });
            }
            for (const l of msgL) l(res);
          } else if (msg?.type === 'CRM_SCAN_READ_STATES' && content.scanReply) {
            await content.beforeScanReply?.(msg.payload);
            const res = content.scanReply(msg.payload);
            for (const l of msgL) l(res);
          } else {
            for (const l of msgL) l(null);
          }
        })();
      },
    };
  };

  const chromeFake = {
    runtime: {
      id: 'test',
      lastError: undefined,
      getManifest: () => ({ version: 'test' }),
      getURL: (p: string) => `chrome-extension://test/${p}`,
      onMessage: { addListener: (l: Listener) => onMessage.push(l), removeListener() {} },
      onMessageExternal: { addListener() {} },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      sendMessage: (_m: unknown, cb?: Listener) => cb?.(undefined),
    },
    storage: {
      local,
      onChanged: { addListener: (l: OnChanged) => onChanged.push(l), removeListener() {} },
    },
    alarms: {
      create() {}, clear(_n: string, cb?: Listener) { cb?.(true); },
      get(_n: string, cb: Listener) { cb(undefined); },
      getAll(cb: Listener) { cb([]); },
      onAlarm: { addListener: (l: Listener) => onAlarm.push(l) },
    },
    tabs: {
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
      get(id: number, cb: Listener) { cb(tabs[id] ? { ...tabs[id] } : undefined); },
      create(p: any, cb: Listener) { const id = nextTabId++; tabs[id] = { id, status: 'complete', url: p.url, windowId: 1 }; cb({ ...tabs[id] }); },
      update(id: number, p: any, cb: Listener) { if (tabs[id]) tabs[id].url = p.url || tabs[id].url; cb(tabs[id] ? { ...tabs[id] } : undefined); },
      remove(_id: number, cb?: Listener) { cb?.(); },
      query(_q: unknown, cb: Listener) { cb([]); },
      sendMessage(id: number, msg: any, cb: Listener) {
        if (msg?.type === 'CRM_PING') cb({ pong: true, ready: true, onProfile: false, threadId: null });
        else cb(undefined);
        void id;
      },
      connect: () => makePort(),
    },
    windows: {
      create(p: any, cb: Listener) { const id = nextTabId++; tabs[id] = { id, status: 'complete', url: p.url, windowId: 1 }; cb({ id: 1, tabs: [{ ...tabs[id] }] }); },
      get(_id: number, cb: Listener) { cb({ id: 1, width: 1280, height: 900 }); },
      update(_id: number, _p: unknown, cb?: Listener) { cb?.({ id: 1 }); },
      remove(_id: number, cb?: Listener) { cb?.(); },
    },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
    notifications: { create() {}, clear() {} },
  };

  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

  const fetchFake = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(typeof input === 'object' && 'url' in input ? (input as Request).url : input);
    const body = init?.body ? (() => { try { return JSON.parse(String(init.body)); } catch { return init.body; } })() : undefined;
    if (url.startsWith(`${SUPABASE}/rest/v1/rpc/`)) {
      const name = url.slice(`${SUPABASE}/rest/v1/rpc/`.length);
      rpcs.push(name);
      if (harness.teamServerDown && name.startsWith('crm_team_store_')) return json({ message: 'fake server: down' }, 503);
      if (name === 'crm_team_store_get') {
        const doc = server[body.p_team];
        if (!doc) return json([{ version: 0, data: null, active: true }]);
        if (doc.version === body.p_known_version) return json([{ version: doc.version, data: null, active: doc.active }]);
        return json([{ version: doc.version, data: clone(doc.data), active: doc.active }]);
      }
      if (name === 'crm_team_store_put') {
        const doc = server[body.p_team] || (server[body.p_team] = { version: 0, data: null, active: true });
        if (doc.version !== body.p_expected_version) return json([{ ok: false, version: doc.version }]);
        doc.version += 1;
        doc.data = clone(body.p_data);
        return json([{ ok: true, version: doc.version }]);
      }
      if (name === 'crm_my_workspaces') return json(workspaceRows());
      if (name === 'crm_delete_team' || (name === 'crm_remove_member' && String(body.p_email).toLowerCase() === ME)) {
        const i = teamIds.indexOf(body.p_team);
        if (i >= 0) teamIds.splice(i, 1);
        if (name === 'crm_delete_team') delete server[body.p_team];
        return json(true);
      }
      if (name === 'crm_remove_member') return json(true);
      if (name === 'crm_create_team') {
        const id = 'newteam';
        if (!teamIds.includes(id)) teamIds.push(id);
        return json(id);
      }
      return json({ message: `fake server: no RPC ${name}` }, 500);
    }
    if (url.startsWith(SUPABASE)) return json({ message: `fake server: unexpected ${url}` }, 500);
    webhooks.push({ url, body });
    await harness.beforeWebhookReply?.(url, body);
    return new Response('', { status: 200 });
  });

  const teamIds = Object.keys(seed.teams || {});
  const infoFor = (id: string) => ({
    id, name: seed.teamInfo?.[id]?.name || id, role: seed.teamInfo?.[id]?.role || 'owner',
    status: seed.teamInfo?.[id]?.status || 'active', ownerEmail: ME, memberCount: 2, seatLimit: 10,
    active: seed.teamInfo?.[id]?.active ?? true,
  });
  const workspaceRows = () => teamIds.map((id) => {
    const i = infoFor(id);
    return { team_id: id, name: i.name, role: i.role, status: i.status, owner_email: i.ownerEmail, member_count: 2, seat_limit: 10, active: i.active };
  });

  // ---- seed ----
  const now = Date.now();
  if (seed.signedIn !== false) {
    mem.crm_account_session = { accessToken: 'a', refreshToken: 'r', expiresAt: now + 3600_000, email: ME, userId: 'u' };
  }
  mem.crm_entitlement_cache = { isPro: true, contactsLimit: 100000, driveSync: false, status: 'active', email: ME, signedIn: true, checkedAt: now };
  mem.crm_workspaces = { checkedAt: now, list: teamIds.map(infoFor) };
  mem.crm_active_workspace = seed.active || 'personal';
  if (seed.personal) mem[PERSONAL_KEY] = clone(seed.personal);
  for (const [id, s] of Object.entries(seed.teams || {})) {
    if (s) mem[teamKey(id)] = clone(s);
    const serverCopy = seed.serverTeams?.[id] ?? s;
    if (serverCopy) server[id] = { version: 1, data: clone(serverCopy), active: infoFor(id).active };
    if (s) mem[`crm_team_sync@${id}`] = { version: 1 };
  }
  if (seed.campaigns) mem.facebook_crm_campaigns = clone(seed.campaigns);
  mem.facebook_crm_send_queue = { updatedAt: now, mode: 'interleave', sentSinceBatchPause: 0 };

  vi.stubGlobal('chrome', chromeFake);
  vi.stubGlobal('fetch', fetchFake);

  const storage = await import('../storage');
  storage.invalidateLoadCache();
  await import('../background');
  const bg = { __test: (globalThis as any).__crmBackgroundTest };

  const harness: Harness = {
    mem,
    get: (k) => clone(mem[k]),
    set: (k, v) => local.set({ [k]: v }),
    send: (msg, sender) => new Promise((resolve) => {
      let answered = false;
      for (const l of onMessage) {
        const keep = l(msg, sender ?? { id: 'test', url: 'chrome-extension://test/dashboard.html' }, (res: unknown) => { if (!answered) { answered = true; resolve(res as any); } });
        if (keep !== true && !answered) { /* sync listener that didn't answer: keep waiting for others */ }
      }
    }),
    alarm: (name) => { for (const l of onAlarm) l({ name }); },
    bg: (bg as any).__test,
    storage,
    webhooks,
    server,
    memberOf: teamIds,
    rpcs,
    content,
    onRead: (key, fn, nth = 1) => { readHooks.push({ key, fn, nth }); },
    onWrite: (key, fn) => { writeHooks.push({ key, fn }); },
    refuse,
    personal: () => clone(mem[PERSONAL_KEY]) as Store,
    team: (id = 'acme') => clone(mem[teamKey(id)]) as Store,
    switchTo: async (ws) => { await storage.switchWorkspace(ws); },
    settle: (ms = 30) => new Promise((r) => setTimeout(r, ms)),
  };

  // Let import-time work (queue seed, initial team sync, heartbeat) finish
  // before the test starts poking, so it doesn't race the test's own writes.
  await harness.settle(50);
  webhooks.length = 0;
  rpcs.length = 0;
  return harness;
}

/** A webhook config for a workspace's settings, subscribed to `events`. */
export async function webhookSettings(url: string, events: string[], id = 'wh-' + url.replace(/\W+/g, '').slice(-8)) {
  const { writeWebhooks } = await import('../webhooks');
  return writeWebhooks({}, [{ id, url, events: events as any, enabled: true, createdAt: 1 }]);
}

/** Settings bag holding these actions (automations). */
export async function actionSettings(settings: Record<string, unknown>, actions: Record<string, unknown>[]) {
  const { writeActions, normalizeAutomation } = await import('../automations');
  return writeActions(settings as any, actions.map((a) => normalizeAutomation({ enabled: true, tagTriggers: [], steps: [], ...a })!).filter(Boolean));
}

/** How many history events of op `op` a contact has (history.ts token format). */
export function historyOps(store: Store | undefined, id: string): string {
  const raw = (store as any)?.history?.[id] as string | undefined;
  if (!raw) return '';
  return raw.split(',').map((t) => t.slice(6, 7)).join('');
}

/** All campaigns as stored. */
export function campaigns(h: Harness): Campaign[] {
  return (h.get('facebook_crm_campaigns') || []) as Campaign[];
}

/** Start a campaign through START_CAMPAIGN (the dashboard's path). */
export async function startCampaign(h: Harness, input: Record<string, unknown>): Promise<any> {
  return h.send({
    type: 'START_CAMPAIGN',
    payload: {
      template: 'Hello {first_name}', dryRun: false,
      config: { minDelayMs: 60_000, maxDelayMs: 60_000, batchSize: 50, pauseMinMs: 60_000, pauseMaxMs: 60_000 },
      paceOverride: true,
      ...input,
    },
  });
}

/** Wait until every recipient of campaign `id` has left 'pending'/'sending'. */
export async function drainCampaign(h: Harness, id: string, timeout = 8000): Promise<Campaign> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const c = campaigns(h).find((x) => x.id === id);
    if (c && c.recipients.length && c.recipients.every((r) => r.status !== 'pending' && r.status !== 'sending')) {
      await h.bg.idle();
      await h.settle(50);
      return c;
    }
    if (Date.now() > deadline) throw new Error(`campaign ${id} did not drain: ${JSON.stringify(c?.recipients.map((r) => r.status))}`);
    // Pacing: let the next send go now rather than in a minute.
    const q = h.get('facebook_crm_send_queue');
    if (q?.nextSendAt && q.nextSendAt > Date.now() && !q.inFlight) {
      h.set('facebook_crm_send_queue', { ...q, nextSendAt: Date.now() - 1, pausedForBatchUntil: undefined });
    }
    await h.bg.processTick();
    await h.settle(100);
  }
}

/** Webhook URLs called for `event`. */
export function hooksFor(h: Harness, event: string): string[] {
  return h.webhooks.filter((w) => w.body?.event === event).map((w) => w.url);
}

/**
 * A test of the CORRECT behaviour for a known, unfixed bug (finding F#/N# in
 * docs/TEAM_CROSS_WORKSPACE_REVIEW.md). Runs as it.fails so the suite stays
 * green while the bug stands, and flips red the moment the bug is fixed — then
 * change `bug(` to `it(`. XWS_STRICT=1 runs them as plain tests, to read why
 * each one fails (it must be the bug, not the harness).
 */
export const bug: typeof it = (process.env.XWS_STRICT ? it : it.fails) as typeof it;
