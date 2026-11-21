import { describe, it, expect } from 'vitest';
import {
  makeTeamClient, TEAM_SETUP_PENDING_MESSAGE, isNotMemberError, isTeamWorkspace, PERSONAL_WORKSPACE,
  addSeatsBlockedReason, addSeatsUrl, isTeamFullError, seatBreakdown, canManageMembers, type WorkspaceInfo,
} from './team';

function client(reply: (url: string, body: unknown) => { status?: number; json: unknown }, token: string | null = 'jwt') {
  const calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];
  const c = makeTeamClient({
    baseUrl: 'https://sb.example',
    anonKey: 'anon',
    getToken: async () => token,
    fetch: (async (url: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body, headers: init.headers as Record<string, string> });
      const r = reply(url, body);
      return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
    }) as unknown as typeof fetch,
  });
  return { c, calls };
}

describe('team client', () => {
  it('calls the RPC as the signed-in user', async () => {
    const { c, calls } = client(() => ({ json: [] }));
    await c.myWorkspaces();
    expect(calls[0].url).toBe('https://sb.example/rest/v1/rpc/crm_my_workspaces');
    expect(calls[0].headers.Authorization).toBe('Bearer jwt');
    expect(calls[0].headers.apikey).toBe('anon');
  });

  it('refuses without a session', async () => {
    const { c, calls } = client(() => ({ json: [] }), null);
    expect(await c.myWorkspaces()).toEqual({ ok: false, error: 'Not signed in.' });
    expect(calls).toHaveLength(0);
  });

  it('maps workspace rows, including seats', async () => {
    const { c } = client(() => ({
      json: [{
        team_id: 't1', name: 'Acme', role: 'owner', status: 'active', owner_email: 'a@x', member_count: 3, seat_limit: 3, active: false,
        free_seats: 2, paid_seats: 1, max_seats: 10, seat_purchase_policy: 'members', seats_buyable: 7,
      }],
    }));
    const r = await c.myWorkspaces();
    expect(r).toEqual({ ok: true, list: [{
      id: 't1', name: 'Acme', role: 'owner', status: 'active', ownerEmail: 'a@x', memberCount: 3, seatLimit: 3, active: false,
      freeSeats: 2, paidSeats: 1, maxSeats: 10, seatPurchasePolicy: 'members', seatsBuyable: 7,
    }] });
  });

  it('reads rows from a server without seat columns', async () => {
    const { c } = client(() => ({
      json: [{ team_id: 't1', name: 'Acme', role: 'member', status: 'active', owner_email: 'a@x', member_count: 3, seat_limit: 10, active: true }],
    }));
    const r = await c.myWorkspaces();
    expect(r).toMatchObject({ ok: true, list: [{ seatLimit: 10, freeSeats: 10, paidSeats: 0, maxSeats: 10, seatPurchasePolicy: 'owner', seatsBuyable: 0 }] });
  });

  it('sets the seat purchase policy', async () => {
    const { c, calls } = client(() => ({ json: null }));
    expect(await c.setSeatPurchasePolicy('t1', 'members')).toEqual({ ok: true });
    expect(calls[0].url).toBe('https://sb.example/rest/v1/rpc/crm_team_set_seat_purchase_policy');
    expect(calls[0].body).toEqual({ p_team: 't1', p_policy: 'members' });
  });

  it('recognises a server without the team functions', async () => {
    const { c } = client(() => ({ status: 404, json: { code: 'PGRST202', message: 'Could not find the function' } }));
    const r = await c.myWorkspaces();
    expect(r).toMatchObject({ ok: false, error: TEAM_SETUP_PENDING_MESSAGE, setupPending: true });
  });

  it('passes server messages through', async () => {
    const { c } = client(() => ({ status: 400, json: { code: 'P0001', message: 'Only the team owner can invite.' } }));
    expect(await c.invite('t', 'b@x')).toMatchObject({ ok: false, error: 'Only the team owner can invite.' });
  });

  it('parses store get/put, including a refused compare-and-swap', async () => {
    const { c, calls } = client((url) => url.endsWith('crm_team_store_get')
      ? { json: [{ version: 7, data: null, active: true }] }
      : { json: [{ ok: false, version: 8 }] });
    expect(await c.getStore('t', 7)).toEqual({ ok: true, version: 7, data: null, active: true });
    expect(calls[0].body).toEqual({ p_team: 't', p_known_version: 7 });
    expect(await c.putStore('t', 7, { conversations: {} })).toEqual({ ok: true, written: false, version: 8 });
    expect(calls[1].body).toEqual({ p_team: 't', p_expected_version: 7, p_data: { conversations: {} } });
  });

  it('reads admin roles from workspace and member rows; unknown roles read as member', async () => {
    const { c } = client((url) => url.endsWith('crm_my_workspaces')
      ? { json: [{ team_id: 't1', role: 'admin', status: 'active' }, { team_id: 't2', role: 'boss', status: 'active' }] }
      : { json: [{ email: 'a@x', role: 'owner' }, { email: 'b@x', role: 'admin' }, { email: 'c@x', role: 'weird' }] });
    const ws = await c.myWorkspaces();
    expect((ws as { list: { role: string }[] }).list.map((w) => w.role)).toEqual(['admin', 'member']);
    const ms = await c.members('t1');
    expect((ms as { members: { role: string }[] }).members.map((m) => m.role)).toEqual(['owner', 'admin', 'member']);
  });

  it('sets a member role and transfers ownership through their RPCs', async () => {
    const { c, calls } = client(() => ({ json: null }));
    expect(await c.setMemberRole('t1', 'b@x', 'admin')).toEqual({ ok: true });
    expect(calls[0].url).toBe('https://sb.example/rest/v1/rpc/crm_team_set_member_role');
    expect(calls[0].body).toEqual({ p_team: 't1', p_email: 'b@x', p_role: 'admin' });
    expect(await c.transferOwnership('t1', 'b@x')).toEqual({ ok: true });
    expect(calls[1].url).toBe('https://sb.example/rest/v1/rpc/crm_transfer_team_ownership');
    expect(calls[1].body).toEqual({ p_team: 't1', p_email: 'b@x' });
  });

  it('flags a server without the transfer function as not set up', async () => {
    const { c } = client(() => ({ status: 404, json: { code: 'PGRST202', message: 'Could not find the function public.crm_transfer_team_ownership' } }));
    expect(await c.transferOwnership('t1', 'b@x')).toMatchObject({ ok: false, setupPending: true });
  });

  it('reads the created team id from a scalar RPC result', async () => {
    const { c } = client(() => ({ json: 'uuid-1' }));
    expect(await c.createTeam('Acme')).toEqual({ ok: true, id: 'uuid-1' });
  });
});

describe('helpers', () => {
  it('tells team workspaces from personal', () => {
    expect(isTeamWorkspace(PERSONAL_WORKSPACE)).toBe(false);
    expect(isTeamWorkspace('')).toBe(false);
    expect(isTeamWorkspace('abc')).toBe(true);
    expect(isNotMemberError('not a member of this team')).toBe(true);
    expect(isNotMemberError('network down')).toBe(false);
  });

  it('owners and admins manage members; members do not', () => {
    expect(canManageMembers({ role: 'owner' })).toBe(true);
    expect(canManageMembers({ role: 'admin' })).toBe(true);
    expect(canManageMembers({ role: 'member' })).toBe(false);
  });
});

describe('seats', () => {
  const team = (over: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
    id: 't1', name: 'Acme', role: 'owner', status: 'active', ownerEmail: 'a@x', memberCount: 2, seatLimit: 2, active: true,
    freeSeats: 2, paidSeats: 0, maxSeats: 10, seatPurchasePolicy: 'owner', seatsBuyable: 8, ...over,
  });

  it('words the breakdown', () => {
    expect(seatBreakdown(team())).toBe('2 included · max 10');
    expect(seatBreakdown(team({ paidSeats: 1 }))).toBe('2 included + 1 paid · max 10');
    expect(seatBreakdown(team({ freeSeats: 5 }))).toBe('5 included · max 10');
  });

  it('explains why seats cannot be added', () => {
    expect(addSeatsBlockedReason(team())).toBeNull();
    expect(addSeatsBlockedReason(team({ seatsBuyable: 0, active: false }))).toMatch(/active Pro plan/);
    expect(addSeatsBlockedReason(team({ seatsBuyable: 0, role: 'member' }))).toBe('Only the team owner can add seats.');
    expect(addSeatsBlockedReason(team({ seatsBuyable: 0, seatLimit: 10 }))).toBe('This team has the maximum of 10 seats.');
    // Members may buy, but the team is at max.
    expect(addSeatsBlockedReason(team({ seatsBuyable: 0, role: 'member', seatPurchasePolicy: 'members', seatLimit: 10 }))).toMatch(/maximum/);
  });

  it('recognises the "team is full" errors and links to the website', () => {
    expect(isTeamFullError('This team is full (2 seats). Add seats at notanothersocialcrm.com/account/teams')).toBe(true);
    expect(isTeamFullError('This team is full (10 seats, the maximum).')).toBe(true);
    expect(isTeamFullError('Only the team owner can invite.')).toBe(false);
    expect(addSeatsUrl('abc')).toBe('https://notanothersocialcrm.com/account/teams?team=abc');
  });
});
