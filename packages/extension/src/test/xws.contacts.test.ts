// Cross-workspace: contact writes, moves, locks and the store guards.
// "x" is the same person in Personal (tag lead) and team "acme" (tag client).
// F#/N# ids: docs/TEAM_CROSS_WORKSPACE_REVIEW.md.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootBackground, conv, storeOf, historyOps, webhookSettings, bug, teamKey, PERSONAL_KEY, type Harness } from './bgHarness';
import type { Store } from '../storage';

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => { vi.unstubAllGlobals(); });

const P_HOOK = 'https://p.example/hook';
const A_HOOK = 'https://a.example/hook';
const CONTACT_EVENTS = ['contact.created', 'contact.deleted', 'contact.tag_added', 'contact.tag_removed'];

async function boot(active: string, over: { personal?: Partial<Store>; acme?: Partial<Store> } = {}, seed: Record<string, unknown> = {}) {
  const personal = storeOf([conv('x', { tags: ['lead'] }), conv('ponly', { tags: ['lead'] })], {
    settings: await webhookSettings(P_HOOK, CONTACT_EVENTS) as any, ...over.personal,
  });
  const acme = storeOf([conv('x', { tags: ['client'] }), conv('aonly', { tags: ['client'] })], {
    settings: await webhookSettings(A_HOOK, CONTACT_EVENTS) as any, ...over.acme,
  });
  return bootBackground({ personal, teams: { acme }, active, ...seed });
}

const deferred = () => { let release!: () => void; const p = new Promise<void>((r) => { release = r; }); return { p, release }; };
const mutate = (h: Harness, mutations: unknown[], extra: Record<string, unknown> = {}) =>
  h.send<any>({ type: 'MUTATE_STORE', payload: { mutations, ...extra } });

describe('Ordinary writes stay in the open workspace', () => {
  it('MUTATE_STORE tags only the open workspace\'s copy, and only its webhook hears it', async () => {
    const h = await boot('personal');
    const aBefore = JSON.stringify(h.team());
    const res = await mutate(h, [{ op: 'addTags', conversationId: 'x', tagIds: ['lead2'] }]);
    expect(res.success).toBe(true);
    expect(h.personal().conversations.x.tags).toContain('lead2');
    expect(JSON.stringify(h.team())).toBe(aBefore);
    await h.settle(100);
    expect(h.webhooks.every((w) => w.url === P_HOOK)).toBe(true);
  });

  it('deleting x in Personal tombstones Personal only; acme (cache and server) keeps x', async () => {
    const h = await boot('personal');
    await mutate(h, [{ op: 'deleteContact', conversationId: 'x' }]);
    expect(h.personal().conversations.x).toBeUndefined();
    expect(h.personal().deleted?.x).toBeTruthy();
    expect(h.team().conversations.x).toBeTruthy();
    expect(h.team().deleted?.x).toBeFalsy();
    expect(h.server.acme.data.conversations.x).toBeTruthy();
  });

  it('a whole-store save loaded in Personal is refused after switching to acme', async () => {
    const h = await boot('personal');
    const loaded = await h.send<Store>({ type: 'GET_STORE' });
    await h.switchTo('acme');
    const aBefore = JSON.stringify(h.team().conversations);
    const res = await h.send<any>({ type: 'SET_STORE', payload: { ...loaded, conversations: { ...loaded.conversations, z: conv('z') } } });
    expect(res.result.ok).toBe(false);
    expect(res.result.reason).toMatch(/switched workspace/i);
    expect(JSON.stringify(h.team().conversations)).toBe(aBefore);
  });

  bug('N2: that refused whole-store save fires no webhooks (today it diffs two workspaces)', async () => {
    const h = await boot('personal');
    const loaded = await h.send<Store>({ type: 'GET_STORE' });
    await h.switchTo('acme');
    h.webhooks.length = 0;
    await h.send<any>({ type: 'SET_STORE', payload: loaded });
    await h.settle(200);
    expect(h.webhooks).toEqual([]);
  });

  it('signed out: every write path is refused and nothing in storage changes', async () => {
    const h = await boot('personal', {}, { signedIn: false });
    const snap = JSON.stringify([h.get(PERSONAL_KEY), h.get(teamKey('acme'))]);
    expect((await mutate(h, [{ op: 'addTags', conversationId: 'x', tagIds: ['t'] }])).success).toBe(false);
    expect((await h.send<any>({ type: 'MOVE_CONTACT', payload: { conversationId: 'x', to: 'acme' } })).ok).toBe(false);
    expect((await h.send<any>({ type: 'START_CAMPAIGN', payload: { template: 'hi', recipients: [{ threadId: 'x', participantName: 'x' }] } })).success).toBe(false);
    expect((await h.send<any>({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: 'acme', threadId: 'x', message: 'hi' } })).ok).toBe(false);
    expect(JSON.stringify([h.get(PERSONAL_KEY), h.get(teamKey('acme'))])).toBe(snap);
  });
});

describe('N1 — a refused save is not reported as success', () => {
  bug('acme read-only: MUTATE_STORE says it failed and fires no webhook', async () => {
    const h = await boot('acme');
    const ws = h.get('crm_workspaces');
    ws.list[0].active = false;
    h.set('crm_workspaces', ws);
    const res = await mutate(h, [{ op: 'addTags', conversationId: 'x', tagIds: ['t'] }], { here: true });
    await h.settle(200);
    expect(res.success).toBe(false);
    expect(h.webhooks).toEqual([]);
  });

  it('and nothing is written to the read-only team', async () => {
    const h = await boot('acme');
    const ws = h.get('crm_workspaces');
    ws.list[0].active = false;
    h.set('crm_workspaces', ws);
    await mutate(h, [{ op: 'addTags', conversationId: 'x', tagIds: ['t'] }], { here: true });
    expect(h.team().conversations.x.tags).not.toContain('t');
    expect(h.get('crm_team_dirty@acme')).toBeFalsy();
  });
});

describe('F2 — moving a contact between workspaces', () => {
  it('happy path: ponly moves Personal → acme with its history; Personal tombstones it', async () => {
    const h = await boot('personal', { personal: { history: { ponly: '000001a' } as any } });
    const res = await h.send<any>({ type: 'MOVE_CONTACT', payload: { conversationId: 'ponly', to: 'acme' } });
    expect(res.ok).toBe(true);
    expect(h.team().conversations.ponly).toBeTruthy();
    expect(h.team().conversations.ponly.tags).toEqual([]); // acme has no "lead" tag
    expect((h.team() as any).history?.ponly).toBeTruthy();
    expect(h.personal().conversations.ponly).toBeUndefined();
    expect(h.personal().deleted?.ponly).toBeTruthy();
  });

  it('switching to acme between the copy and the delete keeps the acme copy', async () => {
    const h = await boot('personal');
    // The panel offers "Switch to acme" right after saving there.
    h.onWrite(teamKey('acme'), () => h.switchTo('acme'));
    await h.send<any>({ type: 'MOVE_CONTACT', payload: { conversationId: 'ponly', to: 'acme' } });
    await h.settle(100);
    expect(h.team().conversations.ponly).toBeTruthy();
    expect(h.team().deleted?.ponly).toBeFalsy();
    expect(h.personal().conversations.ponly).toBeUndefined();
  });

  it('"already there": a teammate\'s existing record survives a move made while switching', async () => {
    const h = await boot('personal');
    // x already exists in acme; the move sees that (reading acme's copy) and
    // goes straight to the delete. The switch lands as it reads.
    h.onRead(teamKey('acme'), () => h.switchTo('acme'));
    await h.send<any>({ type: 'MOVE_CONTACT', payload: { conversationId: 'x', to: 'acme' } });
    await h.settle(200);
    expect(h.team().conversations.x).toBeTruthy();
    expect(h.team().deleted?.x).toBeFalsy();
    expect(h.server.acme.data.deleted?.x).toBeFalsy();
  });

  it('moving into a team we left is refused and changes nothing', async () => {
    const h = await boot('personal');
    h.set('crm_workspaces', { checkedAt: Date.now(), list: [] });
    const before = JSON.stringify(h.personal().conversations.ponly);
    const res = await h.send<any>({ type: 'MOVE_CONTACT', payload: { conversationId: 'ponly', to: 'acme' } });
    expect(res.ok).toBe(false);
    expect(JSON.stringify(h.personal().conversations.ponly)).toBe(before);
  });

  it('moving into a read-only team is refused', async () => {
    const h = await boot('personal');
    const ws = h.get('crm_workspaces');
    ws.list[0].active = false;
    h.set('crm_workspaces', ws);
    const res = await h.send<any>({ type: 'MOVE_CONTACT', payload: { conversationId: 'ponly', to: 'acme' } });
    expect(res.ok).toBe(false);
    expect(h.personal().conversations.ponly).toBeTruthy();
  });
});

describe('F15 — the store lock and a switch queued behind it', () => {
  it('a history write for the OPEN team, queued behind a slow write, still lands in that team after a switch', async () => {
    const h = await boot('acme');
    const gate = deferred();
    void h.bg.withStoreLock(() => gate.p);
    const pending = h.send<any>({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: 'acme', threadId: 'x', message: 'hi', dryRun: false } });
    await h.settle(50);
    await h.switchTo('personal');
    gate.release();
    await pending;
    expect(historyOps(h.team(), 'x')).toContain('m');
    expect(historyOps(h.personal(), 'x')).not.toContain('m');
  });

  it('ten history writes and a Personal edit in parallel: nothing lost', async () => {
    const h = await boot('personal');
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => h.send<any>({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: 'acme', threadId: 'x', message: `m${i}`, dryRun: false } })),
      mutate(h, [{ op: 'addTags', conversationId: 'x', tagIds: ['lead2'] }]),
    ]);
    expect((historyOps(h.team(), 'x').match(/m/g) || []).length).toBe(10);
    expect(h.personal().conversations.x.tags).toContain('lead2');
  });
});

describe('LOG_CAMPAIGN_SEND edge cases (campaign "sent" history)', () => {
  const log = (h: Harness, payload: Record<string, unknown>) =>
    h.send<any>({ type: 'LOG_CAMPAIGN_SEND', payload: { message: 'hi', dryRun: false, ...payload } });

  it('resolves the contact through an alias (resolvedThreadId, any case) in the campaign workspace only', async () => {
    const h = await boot('personal', {
      personal: { conversations: { T9: conv('T9') } as any },
      acme: { conversations: { c1: conv('c1', { resolvedThreadId: 'T9' }) } as any },
    });
    const res = await log(h, { workspace: 'acme', threadId: 't9' });
    expect(res.ok).toBe(true);
    expect(historyOps(h.team(), 'c1')).toContain('m');
    expect(historyOps(h.personal(), 'T9')).not.toContain('m');
  });

  it('a contact missing from the campaign workspace is not logged anywhere (never falls back to Personal)', async () => {
    const h = await boot('personal');
    const res = await log(h, { workspace: 'acme', threadId: 'ponly' });
    expect(res.ok).toBe(false);
    expect(historyOps(h.personal(), 'ponly')).not.toContain('m');
  });

  it('N4: an empty workspace means Personal (legacy campaign), even while acme is open', async () => {
    const h = await boot('acme');
    const res = await log(h, { workspace: '', threadId: 'ponly' });
    expect(res.ok).toBe(true);
    expect(historyOps(h.personal(), 'ponly')).toContain('m');
  });

  it('a dry run logs the text but leaves lastContactedAt alone', async () => {
    const h = await boot('personal');
    await log(h, { workspace: 'acme', threadId: 'x', dryRun: true });
    expect(historyOps(h.team(), 'x')).toContain('m');
    expect(h.team().conversations.x.lastContactedAt).toBeFalsy();
  });

  it('a write into a non-open team is pushed to the server', async () => {
    const h = await boot('personal');
    await log(h, { workspace: 'acme', threadId: 'x' });
    for (let i = 0; i < 20 && !h.rpcs.includes('crm_team_store_put'); i++) await h.settle(50);
    expect(h.rpcs).toContain('crm_team_store_put');
    expect(h.server.acme.version).toBeGreaterThan(1);
    expect(historyOps(h.server.acme.data, 'x')).toContain('m');
  });
});

describe('F18 / F7 — writing into a team this computer never pulled', () => {
  it('a first write into an empty acme cache never shrinks the server document or tombstones teammates', async () => {
    const server = storeOf([conv('x', { tags: ['client'] }), ...Array.from({ length: 5 }, (_, i) => conv(`t${i}`))]);
    const h = await bootBackground({ personal: storeOf([conv('x')]), teams: { acme: null }, serverTeams: { acme: server }, active: 'personal' });
    await h.send<any>({ type: 'MUTATE_STORE', payload: { mutations: [{ op: 'upsertContact', threadId: 'newbie', allowCreate: true, name: 'Newbie' }], target: 'acme' } });
    for (let i = 0; i < 20 && !h.rpcs.includes('crm_team_store_put'); i++) await h.settle(50);
    await h.settle(100);
    const doc = h.server.acme.data;
    expect(Object.keys(doc.conversations).length).toBeGreaterThanOrEqual(7);
    expect(Object.keys(doc.deleted || {})).toEqual([]);
  });

  bug('F16/F7: history for a campaign whose team this computer never pulled is not dropped', async () => {
    const server = storeOf([conv('x', { tags: ['client'] })]);
    const h = await bootBackground({ personal: storeOf([conv('x')]), teams: { acme: null }, serverTeams: { acme: server }, active: 'personal' });
    const res = await h.send<any>({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: 'acme', threadId: 'x', message: 'hi', dryRun: false } });
    await h.settle(300);
    expect(res.ok).toBe(true);
    expect(historyOps(h.server.acme.data, 'x')).toContain('m');
  });
});

describe('F12 — "Save to" another workspace from the panel', () => {
  it('a new contact saved to acme while Personal is open lands in acme only, and says so', async () => {
    const h = await boot('personal');
    const res = await mutate(h, [{ op: 'upsertContact', threadId: 'newbie', allowCreate: true, name: 'Newbie' }], { target: 'acme' });
    expect(res.savedTo?.workspaceId).toBe('acme');
    expect(h.team().conversations.newbie).toBeTruthy();
    expect(h.personal().conversations.newbie).toBeUndefined();
  });

  it('an edit to someone already in Personal stays in Personal despite target', async () => {
    const h = await boot('personal');
    const res = await mutate(h, [{ op: 'upsertContact', threadId: 'x', allowCreate: true, name: 'X renamed' }], { target: 'acme' });
    expect(res.savedTo).toBeUndefined();
    expect(h.team().conversations.x.participantName).toBe('x');
  });

  it('target = a read-only team falls back to the open workspace and does not claim acme', async () => {
    const h = await boot('personal');
    const ws = h.get('crm_workspaces');
    ws.list[0].active = false;
    h.set('crm_workspaces', ws);
    const res = await mutate(h, [{ op: 'upsertContact', threadId: 'newbie', allowCreate: true, name: 'Newbie' }], { target: 'acme' });
    expect(res.savedTo?.workspaceId).not.toBe('acme');
    expect(h.team().conversations.newbie).toBeUndefined();
  });

  bug('acme\'s contact.created webhook fires for a contact saved into acme from Personal', async () => {
    const h = await boot('personal');
    await mutate(h, [{ op: 'upsertContact', threadId: 'newbie', allowCreate: true, name: 'Newbie' }], { target: 'acme' });
    await h.settle(200);
    expect(h.webhooks.filter((w) => w.body?.event === 'contact.created').map((w) => w.url)).toEqual([A_HOOK]);
  });
});

describe('F17 — writing Personal while a team is open', () => {
  it('switching back to Personal shows the write (no stale cached load)', async () => {
    const h = await boot('acme');
    await h.send<any>({ type: 'GET_STORE' }); // warm acme's load cache
    await h.send<any>({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: 'personal', threadId: 'x', message: 'hi', dryRun: false } });
    await h.switchTo('personal');
    const s = await h.send<Store>({ type: 'GET_STORE' });
    expect(historyOps(s, 'x')).toContain('m');
  });

  it('GET_STORE follows a switch made by another context within the 15 s cache window', async () => {
    const h = await boot('personal');
    expect((await h.send<Store>({ type: 'GET_STORE' })).workspace).toBe('personal');
    h.set('crm_active_workspace', 'acme');
    expect((await h.send<Store>({ type: 'GET_STORE' })).workspace).toBe('acme');
  });
});

describe('CONTACT_ELSEWHERE (the panel\'s "Also in …")', () => {
  it('names the other workspaces holding the same person, not the open one', async () => {
    const h = await boot('personal');
    const res = await h.send<any>({ type: 'CONTACT_ELSEWHERE', payload: { threadId: 'x' } });
    expect(res.workspaces.map((w: any) => w.workspaceId)).toEqual(['acme']);
    const none = await h.send<any>({ type: 'CONTACT_ELSEWHERE', payload: { threadId: 'ponly' } });
    expect(none.workspaces).toEqual([]);
  });

  it('a team we have left is not offered', async () => {
    const h = await boot('personal');
    h.set('crm_workspaces', { checkedAt: Date.now(), list: [] });
    const res = await h.send<any>({ type: 'CONTACT_ELSEWHERE', payload: { threadId: 'x' } });
    expect(res.workspaces).toEqual([]);
  });
});
