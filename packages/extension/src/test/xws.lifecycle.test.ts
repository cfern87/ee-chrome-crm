// Cross-workspace: the team's own lifecycle — delete (with merge), leave,
// removal, read-only — against queued work and a user who keeps switching.
// F#/N# ids: docs/TEAM_CROSS_WORKSPACE_REVIEW.md.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootBackground, conv, storeOf, historyOps, campaigns, startCampaign, bug, teamKey } from './bgHarness';

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => { vi.unstubAllGlobals(); });

const recipient = (id: string) => ({ threadId: id, participantName: id, chatUrl: `https://www.facebook.com/messages/t/${id}/` });

async function boot(active: string, extra: Record<string, unknown> = {}) {
  return bootBackground({
    personal: storeOf([conv('x', { tags: ['lead'] })]),
    teams: { acme: storeOf([conv('x', { tags: ['client'] }), conv('aonly')]), beta: storeOf([conv('b1')]) },
    active,
    ...extra,
  });
}

describe('Deleting a team', () => {
  it('delete with "merge into Personal": Personal gains the team\'s contacts, the team is gone, Personal is open', async () => {
    const h = await boot('acme');
    const res = await h.send<any>({ type: 'TEAM_DELETE', payload: { teamId: 'acme', mergeInto: 'personal' } });
    expect(res.ok).toBe(true);
    expect(h.personal().conversations.aonly).toBeTruthy();
    expect(h.get(teamKey('acme'))).toBeUndefined();
    expect(h.get('crm_active_workspace')).toBe('personal');
  });

  it('delete with merge into another team (beta) lands there, not in Personal', async () => {
    const h = await boot('acme');
    const res = await h.send<any>({ type: 'TEAM_DELETE', payload: { teamId: 'acme', mergeInto: 'beta' } });
    expect(res.ok).toBe(true);
    expect(h.team('beta').conversations.aonly).toBeTruthy();
    expect(h.personal().conversations.aonly).toBeUndefined();
  });

  it('N6: a user switch in the middle of the merge cannot divert it into the wrong workspace', async () => {
    const h = await boot('acme');
    // mergeInto switches to Personal, then loads "the open store". The user
    // clicks beta in the popup at that instant.
    h.onWrite('crm_active_workspace', () => h.switchTo('beta'));
    await h.send<any>({ type: 'TEAM_DELETE', payload: { teamId: 'acme', mergeInto: 'personal' } });
    expect(h.personal().conversations.aonly).toBeTruthy();
    expect(h.team('beta').conversations.aonly).toBeUndefined();
  });

  it('F10: an acme campaign still queued after "delete + merge into Personal" logs its history in Personal', async () => {
    const h = await boot('acme');
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    await startCampaign(h, { recipients: [recipient('aonly')] });
    await h.send<any>({ type: 'TEAM_DELETE', payload: { teamId: 'acme', mergeInto: 'personal' } });
    const res = await h.send<any>({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: campaigns(h)[0].workspace, threadId: 'aonly', message: 'hi', dryRun: false } });
    expect(res.ok).toBe(true);
    expect(historyOps(h.personal(), 'aonly')).toContain('m');
  });

  it('F10: ... and that campaign is paused with a notice rather than sending on', async () => {
    const h = await boot('acme');
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const c = await startCampaign(h, { recipients: [recipient('aonly')] });
    await h.send<any>({ type: 'TEAM_DELETE', payload: { teamId: 'acme' } }); // discard, no merge
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: false });
    await h.bg.processTick();
    await h.bg.idle();
    expect(h.content.sends).toHaveLength(0);
    expect(campaigns(h).find((x) => x.id === c.campaignId)!.status).toBe('paused');
  });

  it('a scheduled acme campaign whose team was deleted does not start as "sent to nobody"', async () => {
    const h = await boot('acme');
    const c = await startCampaign(h, { recipients: [], startAt: Date.now() + 60_000, audience: { kind: 'tags', tagIds: ['client'], match: 'any' } });
    await h.send<any>({ type: 'TEAM_DELETE', payload: { teamId: 'acme' } });
    const all = campaigns(h);
    all[0].startAt = Date.now() - 1;
    h.set('facebook_crm_campaigns', all);
    await h.bg.processTick();
    await h.bg.idle();
    const after = campaigns(h).find((x) => x.id === c.campaignId)!;
    // N7: paused with a reason, not started as "sent to nobody".
    expect(after.status).toBe('paused');
    expect(after.pausedReason).toBe('workspace-lost');
    expect(JSON.stringify(h.get('crm_workspace_notice'))).toMatch(/paused/);
  });
});

describe('Creating a team with "move my whole Personal workspace"', () => {
  it('moves Personal into the new team and empties Personal', async () => {
    const h = await boot('personal');
    const res = await h.send<any>({ type: 'TEAM_CREATE', payload: { name: 'New', seed: 'move' } });
    expect(res.ok).toBe(true);
    expect(h.team('newteam').conversations.x).toBeTruthy();
    expect(h.personal().conversations.x).toBeUndefined();
  });

  it('a switch to another team while Personal is being emptied never empties that team', async () => {
    const h = await boot('personal');
    // The user clicks acme while the upload runs; then, as the move switches
    // back to Personal to empty it, clicks acme again.
    h.onWrite('crm_team_dirty@newteam', async () => {
      await h.switchTo('acme');
      h.onWrite('crm_active_workspace', () => h.switchTo('acme'));
    });
    await h.send<any>({ type: 'TEAM_CREATE', payload: { name: 'New', seed: 'move' } });
    expect(h.team('acme').conversations.aonly).toBeTruthy();
    expect(h.team('acme').deleted?.aonly).toBeFalsy();
    expect(h.team('newteam').conversations.x).toBeTruthy();
  });
});

describe('Resuming a campaign whose team was lost (F10)', () => {
  it('resume sends the rest, without writing their history anywhere', async () => {
    const h = await boot('personal');
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const c = await startCampaign(h, { recipients: [recipient('x')], workspace: 'acme' });
    h.set('crm_workspaces', { checkedAt: Date.now(), list: [] });
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: false });
    for (let i = 0; i < 20 && campaigns(h)[0].status !== 'paused'; i++) { await h.bg.processTick(); await h.settle(100); }
    expect(campaigns(h)[0].status).toBe('paused');
    const pBefore = JSON.stringify(h.personal().conversations.x);
    expect((await h.send<any>({ type: 'RESUME_CAMPAIGN', payload: { campaignId: c.campaignId } })).success).toBe(true);
    for (let i = 0; i < 40 && campaigns(h)[0].recipients[0].status !== 'sent'; i++) { await h.bg.processTick(); await h.settle(100); }
    expect(campaigns(h)[0].recipients[0].status).toBe('sent');
    expect(campaigns(h)[0].workspaceLossAccepted).toBe(true);
    expect(JSON.stringify(h.personal().conversations.x)).toBe(pBefore);
  });
});

describe('Leaving or being removed', () => {
  it('removed while acme is open: moved to Personal with a notice naming the team; unsynced edits kept', async () => {
    const h = await boot('acme', { teamInfo: { acme: { name: 'Acme Inc' } } });
    h.set('crm_team_dirty@acme', true);
    h.memberOf.splice(h.memberOf.indexOf('acme'), 1);
    await h.send<any>({ type: 'TEAM_WORKSPACES', payload: { refresh: true } });
    expect(h.get('crm_active_workspace')).toBe('personal');
    expect(JSON.stringify(h.get('crm_workspace_notice'))).toContain('Acme Inc');
    expect(h.get(teamKey('acme'))).toBeTruthy();
  });

  it('removed while acme is NOT open: nothing switches, Personal untouched', async () => {
    const h = await boot('personal');
    const before = JSON.stringify(h.personal());
    h.memberOf.splice(h.memberOf.indexOf('acme'), 1);
    await h.send<any>({ type: 'TEAM_WORKSPACES', payload: { refresh: true } });
    expect(h.get('crm_active_workspace')).toBe('personal');
    expect(JSON.stringify(h.personal())).toBe(before);
  });

  it('N8: leaving with unsynced team edits uploads them first (or keeps them), never drops them silently', async () => {
    const h = await boot('acme');
    const team = h.team();
    team.conversations.unsynced = conv('unsynced');
    h.mem[teamKey('acme')] = team; // a local edit not yet pushed
    h.set('crm_team_dirty@acme', true);
    await h.send<any>({ type: 'TEAM_LEAVE', payload: { teamId: 'acme' } });
    const kept = !!h.get(teamKey('acme'))?.conversations?.unsynced;
    const uploaded = !!h.server.acme?.data?.conversations?.unsynced;
    expect(kept || uploaded).toBe(true);
  });

  it('after leaving, writes aimed at the team are refused, and nothing reaches the server', async () => {
    const h = await boot('personal');
    await h.send<any>({ type: 'TEAM_LEAVE', payload: { teamId: 'acme' } });
    h.rpcs.length = 0;
    const res = await h.send<any>({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: 'acme', threadId: 'x', message: 'hi', dryRun: false } });
    expect(res.ok).toBe(false);
    await h.settle(100);
    expect(h.rpcs).not.toContain('crm_team_store_put');
  });
});

describe('Switching itself', () => {
  it('TEAM_SWITCH to a team pulls it, then opens it; switching back to Personal needs no server', async () => {
    const h = await boot('personal');
    h.server.acme.data.conversations.fresh = conv('fresh');
    h.server.acme.version = 5;
    const res = await h.send<any>({ type: 'TEAM_SWITCH', payload: { id: 'acme' } });
    expect(res.ok).toBe(true);
    expect(h.get('crm_active_workspace')).toBe('acme');
    expect(h.team().conversations.fresh).toBeTruthy();
    h.rpcs.length = 0;
    await h.send<any>({ type: 'TEAM_SWITCH', payload: { id: 'personal' } });
    expect(h.get('crm_active_workspace')).toBe('personal');
    expect(h.rpcs.filter((r) => r !== 'crm_my_workspaces')).toEqual([]);
  });

  it('switching to a team we are not in is refused and leaves the open workspace alone', async () => {
    const h = await boot('personal');
    const res = await h.send<any>({ type: 'TEAM_SWITCH', payload: { id: 'nope' } });
    expect(res.ok).toBe(false);
    expect(h.get('crm_active_workspace')).toBe('personal');
  });

  it('a rapid Personal → acme → Personal leaves Personal open and GET_STORE returns Personal', async () => {
    const h = await boot('personal');
    await Promise.all([
      h.send<any>({ type: 'TEAM_SWITCH', payload: { id: 'acme' } }),
      h.switchTo('personal'),
    ]);
    await h.send<any>({ type: 'TEAM_SWITCH', payload: { id: 'personal' } });
    const s = await h.send<any>({ type: 'GET_STORE' });
    expect(s.workspace).toBe('personal');
    expect(s.conversations.x.tags).toEqual(['lead']);
  });

  it('N9: a dirty team that is not open is still pushed by the minute alarm', async () => {
    const h = await boot('personal');
    const team = h.team();
    team.conversations.late = conv('late');
    h.mem[teamKey('acme')] = team;
    h.set('crm_team_dirty@acme', true);
    h.alarm('crm-team-sync');
    await h.settle(400);
    expect(h.server.acme.data.conversations.late).toBeTruthy();
  });
});
