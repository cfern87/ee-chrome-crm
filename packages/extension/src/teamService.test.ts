// teamService against an in-memory chrome.storage and a fake team server:
// creating a team by moving Personal into it, and deleting a team after
// merging it into another workspace. The order of the steps is what keeps
// data safe, so these check what is left behind when a step fails.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { Store } from './storage';
import type { TeamClient, WorkspaceInfo } from './team';

function makeArea(mem: Record<string, unknown>, area: string, listeners: Listener[]) {
  return {
    get(keys: string | string[] | null, cb: (r: Record<string, unknown>) => void) {
      const out: Record<string, unknown> = {};
      const list = keys == null ? Object.keys(mem) : Array.isArray(keys) ? keys : [keys];
      for (const k of list) if (k in mem) out[k] = JSON.parse(JSON.stringify(mem[k]));
      cb(out);
    },
    set(items: Record<string, unknown>, cb?: () => void) {
      const changes: Record<string, { newValue?: unknown }> = {};
      for (const [k, v] of Object.entries(items)) { mem[k] = JSON.parse(JSON.stringify(v)); changes[k] = { newValue: v }; }
      for (const l of listeners) l(changes, area);
      cb?.();
    },
    remove(keys: string | string[], cb?: () => void) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete mem[k];
      cb?.();
    },
    getBytesInUse(_k: unknown, cb: (n: number) => void) { cb(0); },
  };
}
type Listener = (changes: Record<string, { newValue?: unknown }>, area: string) => void;

const local: Record<string, unknown> = {};
const sync: Record<string, unknown> = {};
const listeners: Listener[] = [];

vi.stubGlobal('chrome', {
  runtime: { id: 'test', lastError: undefined },
  storage: {
    local: makeArea(local, 'local', listeners),
    sync: { ...makeArea(sync, 'sync', listeners), QUOTA_BYTES: 102400, QUOTA_BYTES_PER_ITEM: 8192, MAX_ITEMS: 512 },
    onChanged: { addListener: (l: Listener) => listeners.push(l), removeListener() {} },
  },
});

type StorageModule = typeof import('./storage');
type ServiceModule = typeof import('./teamService');
type AutoModule = typeof import('./automations');
let S: StorageModule;
let T: ServiceModule;
let A: AutoModule;

beforeAll(async () => {
  S = await import('./storage');
  T = await import('./teamService');
  A = await import('./automations');
});

// ---- fake server ----

interface FakeTeam { info: WorkspaceInfo; version: number; data: Store | null }

function makeServer(me = 'me@x.y') {
  const teams = new Map<string, FakeTeam>();
  const state = { failPut: false, failGet: false, deleted: [] as string[] };
  const info = (id: string, name: string, over: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
    id, name, role: 'owner', status: 'active', ownerEmail: me, memberCount: 1, seatLimit: 5, active: true,
    freeSeats: 2, paidSeats: 3, maxSeats: 10, seatPurchasePolicy: 'owner', seatsBuyable: 5, ...over,
  });
  const client = {
    async myWorkspaces() { return { ok: true as const, list: [...teams.values()].map((t) => t.info) }; },
    async createTeam(name: string) {
      const id = `t${teams.size + 1}`;
      teams.set(id, { info: info(id, name), version: 0, data: null });
      return { ok: true as const, id };
    },
    async getStore(id: string, known: number) {
      const t = teams.get(id);
      if (state.failGet || !t) return { ok: false as const, error: 'server down' };
      return { ok: true as const, version: t.version, data: t.data && known !== t.version ? JSON.parse(JSON.stringify(t.data)) : null, active: true };
    },
    async putStore(id: string, expected: number, data: unknown) {
      const t = teams.get(id)!;
      if (state.failPut) return { ok: false as const, error: 'server down' };
      if (expected !== t.version) return { ok: true as const, written: false, version: t.version };
      t.data = JSON.parse(JSON.stringify(data));
      t.version++;
      return { ok: true as const, written: true, version: t.version };
    },
    async deleteTeam(id: string) { teams.delete(id); state.deleted.push(id); return { ok: true as const }; },
    async invite() { return { ok: true as const }; },
    async remove() { return { ok: true as const }; },
    async accept() { return { ok: true as const }; },
    async members() { return { ok: true as const, members: [] }; },
    async setMemberRole() { return { ok: true as const }; },
    async transferOwnership() { return { ok: true as const }; },
  };
  return { client: client as unknown as TeamClient, teams, state, info };
}

function service(client: TeamClient, me = 'me@x.y') {
  return T.makeTeamService({
    client,
    withStoreLock: (fn) => fn(),
    isPro: async () => true,
    myEmail: async () => me,
  });
}

const conv = (id: string, over: Record<string, unknown> = {}) => ({
  id, participantName: id, participantId: id, lastMessage: '', lastMessageTime: 0,
  tags: [] as string[], archived: false, createdAt: 1, updatedAt: 1, ...over,
});

async function seedPersonal(ids: string[], jobIds: string[]) {
  const s = await S.loadStore({ maxAgeMs: 0 });
  const settings = A.writeAutomations(s.settings as never, jobIds.map((id, i) => ({ ...A.newSearchAutomation(i, 'q'), id, name: id })));
  const res = await S.saveStore({ ...s, conversations: Object.fromEntries(ids.map((id) => [id, conv(id)])), settings });
  expect(res.signedOut).toBeFalsy();
  S.invalidateLoadCache();
}

beforeEach(() => {
  for (const m of [local, sync]) for (const k of Object.keys(m)) delete m[k];
  local.crm_account_session = { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600_000, email: 'me@x.y', userId: 'u' };
  local.crm_entitlement_cache = { isPro: true, contactsLimit: null, driveSync: false, status: 'active', email: 'me@x.y', signedIn: true, checkedAt: Date.now() };
  S.invalidateLoadCache();
});

describe('create a team by moving Personal into it', () => {
  it('the team gets everything and Personal is emptied', async () => {
    await seedPersonal(['a', 'b'], ['job']);
    const { client, teams } = makeServer();
    const r = await service(client).createTeam('Acme', 'move');
    expect(r.ok).toBe(true);
    expect((r as { moved?: boolean }).moved).toBe(true);

    const server = teams.get('t1')!.data!;
    expect(Object.keys(server.conversations).sort()).toEqual(['a', 'b']);
    expect(A.readAutomations(server).map((a) => a.id)).toEqual(['job']);

    const personal = (await S.readPersonalCache())!;
    expect(Object.keys(personal.conversations)).toEqual([]);
    expect(A.readAutomations(personal)).toEqual([]);
    expect(await S.loadStore({ maxAgeMs: 0 }).then((s) => s.workspace)).toBe('t1');
  });

  it('a failed upload leaves Personal exactly as it was', async () => {
    await seedPersonal(['a'], ['job']);
    const { client, state } = makeServer();
    state.failPut = true;
    const r = await service(client).createTeam('Acme', 'move');
    expect(r.ok).toBe(true);
    expect((r as { warning?: string }).warning).toMatch(/left as it was/);
    const personal = (await S.readPersonalCache())!;
    expect(Object.keys(personal.conversations)).toEqual(['a']);
    expect(A.readAutomations(personal).map((a) => a.id)).toEqual(['job']);
  });

  it('copy keeps Personal and leaves automations out of the team', async () => {
    await seedPersonal(['a'], ['job']);
    const { client, teams } = makeServer();
    expect((await service(client).createTeam('Acme', 'copy')).ok).toBe(true);
    const server = teams.get('t1')!.data!;
    expect(Object.keys(server.conversations)).toEqual(['a']);
    expect(A.readAutomations(server)).toEqual([]);
    expect(Object.keys((await S.readPersonalCache())!.conversations)).toEqual(['a']);
  });
});

describe('more than one team per owner', () => {
  it('a second team is created, seeded and opened', async () => {
    await seedPersonal(['a'], []);
    const { client, teams } = makeServer();
    const svc = service(client);
    expect((await svc.createTeam('Acme', 'empty')).ok).toBe(true);
    const r = await svc.createTeam('Beta', 'copy');
    expect(r).toMatchObject({ ok: true, id: 't2' });
    expect(teams.size).toBe(2);
    // Seeded even though the owner already had a team (v1 skipped this).
    expect(Object.keys(teams.get('t2')!.data!.conversations)).toEqual(['a']);
    expect(await S.loadStore({ maxAgeMs: 0 }).then((s) => s.workspace)).toBe('t2');
  });

  it('says the server needs updating when it hands back the team you already own', async () => {
    await seedPersonal(['a'], []);
    const fake = makeServer();
    const svc = service(fake.client);
    expect((await svc.createTeam('Acme', 'empty')).ok).toBe(true);
    // A server still on one-team-per-owner: create returns the existing team.
    (fake.client as unknown as { createTeam: () => Promise<unknown> }).createTeam = async () => ({ ok: true, id: 't1' });
    const r = await svc.createTeam('Beta', 'move');
    expect(r).toEqual({ ok: false, error: T.SINGLE_TEAM_SERVER_ERROR });
    // Nothing was moved out of Personal.
    expect(Object.keys((await S.readPersonalCache())!.conversations)).toEqual(['a']);
  });
});

describe('switching edge cases', () => {
  const setupPending = { ok: false as const, error: 'not set up', setupPending: true };

  async function inTeam() {
    const fake = makeServer();
    const svc = service(fake.client);
    expect((await svc.createTeam('Acme', 'empty')).ok).toBe(true);
    expect(await S.loadStore({ maxAgeMs: 0 }).then((s) => s.workspace)).toBe('t1');
    return { ...fake, svc };
  }

  it('a brief "not set up" (the server mid-update) keeps you in the team', async () => {
    const { client, svc } = await inTeam();
    (client as unknown as { myWorkspaces: () => Promise<unknown> }).myWorkspaces = async () => setupPending;
    await svc.refreshWorkspaces();
    expect(await S.loadStore({ maxAgeMs: 0 }).then((s) => s.workspace)).toBe('t1');
    expect(local.crm_workspace_notice).toBeUndefined();
  });

  it('a long run of "not set up" moves you to Personal, says so, and keeps unsynced team edits', async () => {
    const { client, svc } = await inTeam();
    await S.setTeamDirty('t1', true);
    (client as unknown as { myWorkspaces: () => Promise<unknown> }).myWorkspaces = async () => setupPending;
    await svc.refreshWorkspaces(); // starts the clock
    const cache = local.crm_workspaces as { setupPendingSince: number };
    local.crm_workspaces = { ...cache, setupPendingSince: Date.now() - 31 * 60_000 };
    await svc.refreshWorkspaces();
    expect(await S.loadStore({ maxAgeMs: 0 }).then((s) => s.workspace)).toBe('personal');
    expect((local.crm_workspace_notice as { text: string }).text).toMatch(/moved to your Personal workspace/);
    expect(await S.isTeamDirty('t1')).toBe(true); // the local copy was not deleted
  });

  it('removal from a team moves you to Personal with a notice naming the team', async () => {
    const { teams, svc } = await inTeam();
    teams.delete('t1');
    await svc.refreshWorkspaces();
    expect(await S.loadStore({ maxAgeMs: 0 }).then((s) => s.workspace)).toBe('personal');
    expect((local.crm_workspace_notice as { text: string }).text).toMatch(/no longer a member.*Acme/);
  });

  it('accepting an invite opens the team', async () => {
    const fake = makeServer();
    fake.teams.set('t9', { info: fake.info('t9', 'Invited', { role: 'member', status: 'active' }), version: 0, data: null });
    const svc = service(fake.client);
    expect((await svc.accept('t9')).ok).toBe(true);
    expect(await S.loadStore({ maxAgeMs: 0 }).then((s) => s.workspace)).toBe('t9');
  });
});

describe('saving into a workspace that is not open', () => {
  it('a contact saved to Personal while a team is open lands in Personal only', async () => {
    const fake = makeServer();
    const svc = service(fake.client);
    expect((await svc.createTeam('Acme', 'empty')).ok).toBe(true);
    const personal = await S.loadStoreIn('personal');
    expect(personal.workspace).toBe('personal');
    const res = await S.saveStoreIn('personal', { ...personal, conversations: { ...personal.conversations, p1: conv('p1') } });
    expect(res.ok).toBe(true);
    expect(Object.keys((await S.readPersonalCache())!.conversations)).toContain('p1');
    const team = await S.loadStore({ maxAgeMs: 0 });
    expect(team.workspace).toBe('t1');
    expect(team.conversations.p1).toBeUndefined();
  });

  it('refuses a copy loaded from another workspace', async () => {
    const fake = makeServer();
    expect((await service(fake.client).createTeam('Acme', 'empty')).ok).toBe(true);
    const team = await S.loadStore({ maxAgeMs: 0 });
    const res = await S.saveStoreIn('personal', team);
    expect(res.ok).toBe(false);
  });
});

describe('chat links per member', () => {
  it('each member sees their own chat link; saving their view keeps the shared one', async () => {
    const fake = makeServer();
    expect((await service(fake.client).createTeam('Acme', 'empty')).ok).toBe(true);
    const H = await import('./history');
    const me = H.actorKey('me@x.y');
    const loaded = await S.loadStore({ maxAgeMs: 0 });
    const c = { ...conv('p1'), chatUrl: 'https://www.facebook.com/messages/t/OTHER/', memberChats: { [me]: { threadId: 'MINE', chatUrl: 'https://www.facebook.com/messages/t/MINE/' } } };
    expect((await S.saveStore({ ...loaded, conversations: { p1: c } })).ok).toBe(true);
    S.invalidateLoadCache();
    const view = await S.loadStore({ maxAgeMs: 0 });
    expect(view.conversations.p1.chatUrl).toBe('https://www.facebook.com/messages/t/MINE/');
    // Save the member's view straight back: the stored shared link is unchanged.
    expect((await S.saveStore({ ...view, conversations: { ...view.conversations, p1: { ...view.conversations.p1, tags: ['x'] } } })).ok).toBe(true);
    const stored = (await S.readTeamCache('t1'))!;
    expect(stored.conversations.p1.chatUrl).toBe('https://www.facebook.com/messages/t/OTHER/');
    expect(stored.conversations.p1.tags).toEqual(['x']);
  });
});

describe('delete a team after merging it', () => {
  async function teamWith(ids: string[], jobIds: string[]) {
    const fake = makeServer();
    const svc = service(fake.client);
    await svc.createTeam('Acme', 'empty');
    const s = await S.loadStore({ maxAgeMs: 0 });
    const settings = A.writeAutomations(s.settings as never, jobIds.map((id, i) => ({ ...A.newSearchAutomation(i, 'q'), id, name: id })));
    await S.saveStore({ ...s, conversations: Object.fromEntries(ids.map((id) => [id, conv(id)])), settings });
    await svc.syncActiveTeam();
    return { ...fake, svc };
  }

  it('merges into Personal, then deletes, and opens Personal', async () => {
    await seedPersonal(['mine'], []);
    const { svc, state } = await teamWith(['shared'], ['teamjob']);
    const r = await svc.deleteTeam('t1', 'personal');
    expect(r).toEqual({ ok: true });
    expect(state.deleted).toEqual(['t1']);
    const personal = (await S.readPersonalCache())!;
    expect(Object.keys(personal.conversations).sort()).toEqual(['mine', 'shared']);
    expect(A.readAutomations(personal).map((a) => a.id)).toEqual(['teamjob']);
    expect((await S.loadStore({ maxAgeMs: 0 })).workspace).toBe('personal');
  });

  it("doesn't delete when the team's latest copy can't be fetched", async () => {
    const { svc, state } = await teamWith(['shared'], []);
    state.failGet = true;
    const r = await svc.deleteTeam('t1', 'personal');
    expect(r.ok).toBe(false);
    expect(state.deleted).toEqual([]);
  });

  it('refuses a merge target that is not a workspace you can write to', async () => {
    const { svc, state } = await teamWith([], []);
    expect((await svc.deleteTeam('t1', 'someone-elses')).ok).toBe(false);
    expect(state.deleted).toEqual([]);
  });

  it('without a target it just deletes', async () => {
    const { svc, state } = await teamWith(['shared'], []);
    expect((await svc.deleteTeam('t1')).ok).toBe(true);
    expect(state.deleted).toEqual(['t1']);
    expect(Object.keys((await S.readPersonalCache())?.conversations || {})).toEqual([]);
  });
});

describe('who runs a scheduled automation in a team', () => {
  async function inTeam(role: 'owner' | 'member', me: string) {
    const fake = makeServer();
    fake.teams.set('t1', { info: fake.info('t1', 'Acme', { role, ownerEmail: 'boss@x.y' }), version: 0, data: null });
    const svc = service(fake.client, me);
    await svc.refreshWorkspaces();
    await svc.switchTo('t1');
    return svc;
  }

  it('the owner runs jobs with no runOn; a member does not', async () => {
    expect(await (await inTeam('owner', 'boss@x.y')).mayRunScheduledAutomations({})).toBe(true);
    expect(await (await inTeam('member', 'me@x.y')).mayRunScheduledAutomations({})).toBe(false);
  });

  it('a job set to run on a member runs only there', async () => {
    const member = await inTeam('member', 'me@x.y');
    expect(await member.mayRunScheduledAutomations({ runOn: 'me@x.y' })).toBe(true);
    expect(await member.mayRunScheduledAutomations({ runOn: 'other@x.y' })).toBe(false);
    const owner = await inTeam('owner', 'boss@x.y');
    expect(await owner.mayRunScheduledAutomations({ runOn: 'me@x.y' })).toBe(false);
  });

  it('in Personal everything may run', async () => {
    const svc = service(makeServer().client);
    expect(await svc.mayRunScheduledAutomations({ runOn: 'other@x.y' })).toBe(true);
  });
});

describe('transferring ownership and admins', () => {
  async function ownerOf(fake: ReturnType<typeof makeServer>) {
    fake.teams.set('t1', { info: fake.info('t1', 'Acme', { role: 'owner', ownerEmail: 'boss@x.y' }), version: 0, data: null });
    const svc = service(fake.client, 'boss@x.y');
    await svc.refreshWorkspaces();
    await svc.switchTo('t1');
    return svc;
  }

  it('after a transfer this computer stops running the owner jobs at once', async () => {
    const fake = makeServer();
    const svc = await ownerOf(fake);
    expect(await svc.mayRunScheduledAutomations({})).toBe(true);
    const calls: string[] = [];
    (fake.client as unknown as Record<string, unknown>).transferOwnership = async (team: string, email: string) => {
      calls.push(`${team}:${email}`);
      // What the server does: the old owner becomes an admin, the new one owns it.
      fake.teams.get('t1')!.info = { ...fake.teams.get('t1')!.info, role: 'admin', ownerEmail: 'new@x.y' };
      return { ok: true as const };
    };
    expect(await svc.transferOwnership('t1', ' New@X.y ')).toEqual({ ok: true });
    expect(calls).toEqual(['t1:new@x.y']);
    expect(await svc.mayRunScheduledAutomations({})).toBe(false);
    // An automation pinned to the old owner keeps running on them.
    expect(await svc.mayRunScheduledAutomations({ runOn: 'boss@x.y' })).toBe(true);
    const view = await svc.getWorkspaces();
    expect(view.list[0]).toMatchObject({ role: 'admin', ownerEmail: 'new@x.y' });
    // Still in the team, still on it.
    expect(view.active).toBe('t1');
  });

  it('the new owner runs them once their list refreshes', async () => {
    const fake = makeServer();
    fake.teams.set('t1', { info: fake.info('t1', 'Acme', { role: 'member', ownerEmail: 'boss@x.y' }), version: 0, data: null });
    const svc = service(fake.client, 'new@x.y');
    await svc.refreshWorkspaces();
    await svc.switchTo('t1');
    expect(await svc.mayRunScheduledAutomations({})).toBe(false);
    fake.teams.get('t1')!.info = { ...fake.teams.get('t1')!.info, role: 'owner', ownerEmail: 'new@x.y' };
    await svc.refreshWorkspaces();
    expect(await svc.mayRunScheduledAutomations({})).toBe(true);
  });

  it('refuses to transfer to yourself without asking the server', async () => {
    const fake = makeServer();
    const svc = await ownerOf(fake);
    const spy = vi.fn(async () => ({ ok: true as const }));
    (fake.client as unknown as Record<string, unknown>).transferOwnership = spy;
    expect(await svc.transferOwnership('t1', 'BOSS@x.y')).toMatchObject({ ok: false, error: 'You already own this team.' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('says the server needs the admins update when the functions are missing, and keeps the team', async () => {
    const fake = makeServer();
    const svc = await ownerOf(fake);
    const missing = async () => ({ ok: false as const, error: 'not set up', setupPending: true });
    (fake.client as unknown as Record<string, unknown>).transferOwnership = missing;
    (fake.client as unknown as Record<string, unknown>).setMemberRole = missing;
    const { TEAM_ROLES_SETUP_MESSAGE } = await import('./team');
    expect(await svc.transferOwnership('t1', 'b@x.y')).toEqual({ ok: false, error: TEAM_ROLES_SETUP_MESSAGE });
    expect(await svc.setMemberRole('t1', 'b@x.y', 'admin')).toEqual({ ok: false, error: TEAM_ROLES_SETUP_MESSAGE });
    const view = await svc.getWorkspaces();
    expect(view.active).toBe('t1');
    expect(view.list).toHaveLength(1);
    expect(view.setupPending).toBeFalsy();
  });

  it('passes server refusals through (e.g. the new owner is not on Pro)', async () => {
    const fake = makeServer();
    const svc = await ownerOf(fake);
    (fake.client as unknown as Record<string, unknown>).transferOwnership = async () =>
      ({ ok: false as const, error: 'The new owner needs an active Pro plan: a team works only while its owner is on Pro.' });
    expect(await svc.transferOwnership('t1', 'b@x.y')).toMatchObject({ ok: false, error: expect.stringMatching(/needs an active Pro plan/) });
    expect(await svc.mayRunScheduledAutomations({})).toBe(true);
  });

  it('sets a member role, lower-casing the email', async () => {
    const fake = makeServer();
    const svc = await ownerOf(fake);
    const spy = vi.fn(async () => ({ ok: true as const }));
    (fake.client as unknown as Record<string, unknown>).setMemberRole = spy;
    expect(await svc.setMemberRole('t1', 'B@X.y', 'admin')).toEqual({ ok: true });
    expect(spy).toHaveBeenCalledWith('t1', 'b@x.y', 'admin');
  });
});
