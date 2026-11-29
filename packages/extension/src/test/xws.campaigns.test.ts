// Cross-workspace: campaigns. The same contact "x" lives in Personal (tag
// lead, its own webhook and actions) and in team "acme" (tag client, its own
// webhook and actions). A campaign belongs to the workspace it was started in,
// whatever is open while it sends. Finding ids (F#, N#) refer to
// docs/TEAM_CROSS_WORKSPACE_REVIEW.md.

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  bootBackground, conv, storeOf, historyOps, webhookSettings, actionSettings,
  campaigns, startCampaign, drainCampaign, hooksFor, bug, type Harness,
} from './bgHarness';
import type { Store } from '../storage';
import { writeTemplates, newTemplate } from '../templates';

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => { vi.unstubAllGlobals(); });

const P_HOOK = 'https://p.example/hook';
const A_HOOK = 'https://a.example/hook';
const SENT_EVENTS = ['message.sent', 'message.failed', 'campaign.started', 'campaign.completed'];

async function twoWorkspaces(active: string, over: { personal?: Partial<Store>; acme?: Partial<Store> } = {}, opts: { actions?: boolean } = {}) {
  const withActions = opts.actions !== false;
  const pSettings = await actionSettings(await webhookSettings(P_HOOK, SENT_EVENTS) as any,
    withActions ? [{ id: 'act-p', name: 'P sent', kind: 'search', onMessageSent: true, steps: [{ kind: 'addTag', tagId: 'p-followed' }] }] : []);
  const aSettings = await actionSettings(await webhookSettings(A_HOOK, SENT_EVENTS) as any,
    withActions ? [{ id: 'act-a', name: 'A sent', kind: 'search', onMessageSent: true, steps: [{ kind: 'addTag', tagId: 'a-followed' }] }] : []);
  const personal = storeOf([conv('x', { tags: ['lead'], participantName: 'Xavier P' }), conv('ponly')], {
    settings: pSettings as any, tags: { 'p-followed': { id: 'p-followed', name: 'pf', color: '#111', createdAt: 1, updatedAt: 1 } } as any, ...over.personal,
  });
  const acme = storeOf([conv('x', { tags: ['client'], participantName: 'Xavier A' }), conv('aonly')], {
    settings: aSettings as any, tags: { 'a-followed': { id: 'a-followed', name: 'af', color: '#222', createdAt: 1, updatedAt: 1 } } as any, ...over.acme,
  });
  return bootBackground({ personal, teams: { acme }, active });
}

const recipient = (id: string, name = id) => ({ threadId: id, participantName: name, chatUrl: `https://www.facebook.com/messages/t/${id}/` });

/** Tick the queue (as its alarm would) until `done`, or give up after a few seconds. */
async function tickUntil(h: Harness, done: () => boolean) {
  for (let i = 0; i < 40 && !done(); i++) {
    await h.bg.processTick();
    await h.bg.idle();
    await h.settle(100);
  }
}

/** Tick until the first recipient of `id` is sent; returns it. */
async function firstSent(h: Harness, id: string) {
  for (let i = 0; i < 60; i++) {
    const q = h.get('facebook_crm_send_queue');
    const r = campaigns(h).find((c) => c.id === id)?.recipients.find((x) => x.status === 'sent');
    if (r && !q?.inFlight && q?.nextSendAt) return r;
    // Tick only when the alarm would: processTick leaves pacing to its callers.
    if (!q?.nextSendAt || q.nextSendAt <= Date.now()) await h.bg.processTick();
    await h.bg.idle();
    await h.settle(100);
  }
  throw new Error('nothing was sent');
}

async function sendOne(h: Harness, workspace: string | undefined, id = 'x', extra: Record<string, unknown> = {}) {
  const res = await startCampaign(h, { recipients: [recipient(id)], ...(workspace ? { workspace } : {}), ...extra });
  expect(res.success).toBe(true);
  return drainCampaign(h, res.campaignId);
}

describe('Phase 1 — the fixed bug stays fixed (28b322c)', () => {
  it('a team campaign started in acme files queued + sent history in acme even after switching to Personal', async () => {
    // No "message sent" actions here: that cross-fire is F5, tested below.
    const h = await twoWorkspaces('acme', {}, { actions: false });
    const res = await startCampaign(h, { recipients: [recipient('x')] });
    expect(campaigns(h)[0].workspace).toBe('acme');
    await h.switchTo('personal');
    const pBefore = JSON.stringify(h.personal().conversations.x);
    await drainCampaign(h, res.campaignId);
    const ops = historyOps(h.team(), 'x');
    expect(ops).toContain('q');
    expect(ops).toContain('m');
    expect(h.team().conversations.x.lastContactedAt).toBeGreaterThan(0);
    expect(JSON.stringify(h.personal().conversations.x)).toBe(pBefore);
    expect(historyOps(h.personal(), 'x')).not.toContain('m');
  });

  it('the send carries logTo = the campaign workspace to the content script', async () => {
    const h = await twoWorkspaces('acme');
    const res = await startCampaign(h, { recipients: [recipient('x')] });
    await h.switchTo('personal');
    await drainCampaign(h, res.campaignId);
    expect(h.content.sends[0].logTo).toBe('acme');
  });

  it('a legacy campaign with no workspace logs to Personal even with acme open', async () => {
    const h = await twoWorkspaces('acme');
    const res = await startCampaign(h, { recipients: [recipient('x')] });
    const all = campaigns(h);
    delete (all[0] as any).workspace;
    h.set('facebook_crm_campaigns', all);
    await drainCampaign(h, res.campaignId);
    expect(historyOps(h.personal(), 'x')).toContain('m');
    expect(historyOps(h.team(), 'x')).not.toContain('m');
  });

  it('requeueing a failed recipient logs the queued entry in the campaign workspace', async () => {
    const h = await twoWorkspaces('acme');
    h.content.reply = () => ({ ok: false, error: 'boom', failureKind: 'unavailable', log: [] });
    const res = await startCampaign(h, { recipients: [recipient('x')] });
    await drainCampaign(h, res.campaignId);
    await h.switchTo('personal');
    const qBefore = (historyOps(h.team(), 'x').match(/q/g) || []).length;
    const rq = await h.send<any>({ type: 'REQUEUE_CAMPAIGN_RECIPIENT', payload: { campaignId: res.campaignId, threadId: 'x' } });
    expect(rq.success ?? rq.ok).toBeTruthy();
    expect((historyOps(h.team(), 'x').match(/q/g) || []).length).toBe(qBefore + 1);
    expect(historyOps(h.personal(), 'x')).not.toContain('q');
  });

  it('a dry run logs history but never stamps lastContactedAt', async () => {
    const h = await twoWorkspaces('personal');
    await sendOne(h, 'acme', 'x', { dryRun: true });
    expect(historyOps(h.team(), 'x')).toContain('m');
    expect(h.team().conversations.x.lastContactedAt).toBeFalsy();
  });
});

describe('Scheduled start (Phase 1 / F7)', () => {
  it('a scheduled acme campaign that starts while Personal is open takes its audience and history from acme', async () => {
    const h = await twoWorkspaces('acme');
    const res = await startCampaign(h, {
      recipients: [], startAt: Date.now() + 60_000, audience: { kind: 'tags', tagIds: ['client'], match: 'any' },
    });
    expect(res.success).toBe(true);
    await h.switchTo('personal');
    const all = campaigns(h);
    all[0].startAt = Date.now() - 1;
    h.set('facebook_crm_campaigns', all);
    const c = await drainCampaign(h, res.campaignId);
    expect(c.recipients.map((r) => r.threadId)).toEqual(['x']);
    expect(c.recipients[0].participantName).toBe('Xavier A');
    expect(historyOps(h.team(), 'x')).toContain('q');
    expect(historyOps(h.personal(), 'x')).not.toContain('q');
  });

  it('F7: a scheduled acme campaign on a computer with no local copy of acme does not start with nobody', async () => {
    const h = await twoWorkspaces('acme');
    const res = await startCampaign(h, {
      recipients: [], startAt: Date.now() + 60_000, audience: { kind: 'tags', tagIds: ['client'], match: 'any' },
    });
    await h.switchTo('personal');
    // This computer has no copy of acme (never opened, or cache cleared);
    // the server has the contact.
    delete h.mem['facebook_crm_store@team:acme'];
    const all = campaigns(h);
    all[0].startAt = Date.now() - 1;
    h.set('facebook_crm_campaigns', all);
    await h.bg.processTick();
    await h.bg.idle();
    const c = campaigns(h).find((x) => x.id === res.campaignId)!;
    // Either it pulled acme first and found x, or it is still waiting to start.
    expect(c.status === 'scheduled' || c.recipients.some((r) => r.threadId === 'x')).toBe(true);
  });
});

describe('Scheduled start with a linked saved template', () => {
  const template = (body: string) => ({ ...newTemplate('Check-in', body, 0), id: 'mt1' });

  /** Schedule in acme, change acme's templates to `after`, switch away, start. */
  async function run(after: ReturnType<typeof template>[]) {
    const h = await twoWorkspaces('acme');
    const res = await startCampaign(h, {
      template: 'As scheduled', templateId: 'mt1', recipients: [],
      startAt: Date.now() + 60_000, audience: { kind: 'tags', tagIds: ['client'], match: 'any' },
    });
    expect(res.success).toBe(true);
    const store = h.team();
    const settings = writeTemplates(writeTemplates(store.settings as any, [template('Earlier')], 1), after, 2);
    h.set('facebook_crm_store@team:acme', { ...h.mem['facebook_crm_store@team:acme'], settings });
    const all = campaigns(h);
    all[0].startAt = Date.now() - 1;
    h.set('facebook_crm_campaigns', all);
    return drainCampaign(h, res.campaignId);
  }

  it('sends the template as it reads at the start time, from the campaign workspace', async () => {
    const c = await run([template('Edited since, {{name}}')]);
    expect(c.template).toBe('Edited since, {{name}}');
    expect(c.recipients[0].renderedMessage).toBe('Edited since, Xavier A');
  });

  it('sends the copy saved when it was scheduled if the template is gone', async () => {
    const c = await run([]);
    expect(c.recipients[0].renderedMessage).toBe('As scheduled');
  });
});

describe('F1 — campaign webhooks belong to the campaign workspace', () => {
  it('a Personal campaign sending while acme is open posts only to the Personal webhook', async () => {
    const h = await twoWorkspaces('acme');
    await sendOne(h, 'personal');
    expect(hooksFor(h, 'message.sent')).toEqual([P_HOOK]);
  });

  it('an acme campaign sending while Personal is open posts only to the acme webhook', async () => {
    const h = await twoWorkspaces('personal');
    await sendOne(h, 'acme');
    expect(hooksFor(h, 'message.sent')).toEqual([A_HOOK]);
    expect(hooksFor(h, 'campaign.started')).toEqual([A_HOOK]);
  });

  it('no Personal contact data reaches the team endpoint', async () => {
    const h = await twoWorkspaces('acme');
    await sendOne(h, 'personal');
    const toTeam = h.webhooks.filter((w) => w.url === A_HOOK);
    expect(toTeam).toEqual([]);
  });

  it('control: with the campaign workspace open, its own hook fires', async () => {
    const h = await twoWorkspaces('acme');
    await sendOne(h, 'acme');
    expect(hooksFor(h, 'message.sent')).toEqual([A_HOOK]);
  });

  it('delivery receipts are recorded on the webhook that fired, in its own workspace', async () => {
    const h = await twoWorkspaces('acme');
    await sendOne(h, 'personal');
    const { readWebhooks } = await import('../webhooks');
    const pHook = readWebhooks(h.personal()).find((w) => w.url === P_HOOK)!;
    expect(pHook.lastDelivery).toBeTruthy();
  });
});

describe('F5 — "message sent" actions belong to the campaign workspace', () => {
  const waitTag = async (h: Harness, ws: 'personal' | 'acme', tag: string) => {
    for (let i = 0; i < 30; i++) {
      const s = ws === 'personal' ? h.personal() : h.team();
      if (s.conversations.x.tags.includes(tag)) return true;
      await h.settle(50);
    }
    return false;
  };

  it('control: same workspace open, its action runs on its copy', async () => {
    const h = await twoWorkspaces('acme');
    await sendOne(h, 'acme');
    expect(await waitTag(h, 'acme', 'a-followed')).toBe(true);
  });

  it('an acme campaign sent with Personal open runs acme\'s action, never Personal\'s', async () => {
    const h = await twoWorkspaces('personal');
    await sendOne(h, 'acme');
    expect(await waitTag(h, 'acme', 'a-followed')).toBe(true);
    expect(h.personal().conversations.x.tags).not.toContain('p-followed');
  });

  it('an acme send never runs Personal\'s action on Personal\'s copy (cross-fire)', async () => {
    const h = await twoWorkspaces('personal');
    await sendOne(h, 'acme');
    await h.settle(400);
    expect(h.personal().conversations.x.tags).not.toContain('p-followed');
  });
});

describe('F6 — the send uses the campaign workspace\'s chat link', () => {
  it('a link corrected in acme is used even while Personal (with an older link) is open', async () => {
    const h = await twoWorkspaces('personal');
    const team = h.team();
    team.conversations.x.chatUrl = 'https://www.facebook.com/messages/e2ee/t/777/';
    h.set('facebook_crm_store@team:acme', team);
    const res = await startCampaign(h, { recipients: [recipient('x')], workspace: 'acme' });
    await drainCampaign(h, res.campaignId);
    const c = campaigns(h)[0];
    expect((c.recipients[0].log || []).join('\n')).toContain('e2ee/t/777');
  });
});

describe('F14 — START_CAMPAIGN keeps the workspace it was composed in', () => {
  it('an explicit payload workspace wins over the open one', async () => {
    const h = await twoWorkspaces('personal');
    const res = await startCampaign(h, { recipients: [recipient('x')], workspace: 'acme' });
    expect(campaigns(h).find((c) => c.id === res.campaignId)!.workspace).toBe('acme');
    expect(historyOps(h.team(), 'x')).toContain('q');
    expect(historyOps(h.personal(), 'x')).not.toContain('q');
  });

  it('the dashboard sends the workspace it composed in (Campaigns.tsx START_CAMPAIGN payload)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.resolve(__dirname, '../dashboard/Campaigns.tsx'), 'utf8');
    const start = src.slice(src.indexOf("type: 'START_CAMPAIGN'"), src.indexOf("type: 'START_CAMPAIGN'") + 1500);
    expect(start).toMatch(/workspace\s*:/);
  });
});

describe('F8 — Sending pace is per workspace (by design)', () => {
  it('each campaign follows the pace from its own workspace\'s Settings', async () => {
    const { SENDING_PACE_KEY } = await import('../pace') as any;
    const h = await twoWorkspaces('personal', {
      personal: { settings: { [SENDING_PACE_KEY]: { minDelay: 5, maxDelay: 5, batchSize: 10, pauseMin: 30, pauseMax: 30 } } as any },
      acme: { settings: { [SENDING_PACE_KEY]: { minDelay: 9, maxDelay: 9, batchSize: 10, pauseMin: 30, pauseMax: 30 } } as any },
    });
    const res = await startCampaign(h, { recipients: [recipient('x'), recipient('aonly')], workspace: 'acme', paceOverride: false });
    expect(res.success).toBe(true);
    const sent = await firstSent(h, res.campaignId);
    const q = h.get('facebook_crm_send_queue');
    expect(sent).toBeTruthy();
    // The gap to the next send is acme's 9 minutes, not Personal's 5.
    expect(q.nextSendAt - sent!.sentAt!).toBeGreaterThanOrEqual(8.5 * 60_000);
  });

  it('N3: with no local copy of the workspace the campaign keeps its own pace, not the shipped defaults', async () => {
    const h = await twoWorkspaces('personal');
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const res = await startCampaign(h, {
      recipients: [recipient('x'), recipient('aonly')], workspace: 'acme', paceOverride: false,
      config: { minDelayMs: 20 * 60_000, maxDelayMs: 20 * 60_000, batchSize: 50, pauseMinMs: 60_000, pauseMaxMs: 60_000 },
    });
    // No copy here, and the server can't be reached to get one: acme's
    // Settings are unknown.
    delete h.mem['facebook_crm_store@team:acme'];
    h.teamServerDown = true;
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: false });
    const sent = await firstSent(h, res.campaignId);
    const q = h.get('facebook_crm_send_queue');
    expect(q.nextSendAt - sent.sentAt!).toBeGreaterThanOrEqual(19 * 60_000);
  });
});

describe('F10 — losing access to the campaign\'s team: pause and notify (decided)', () => {
  const pausedFor = (h: Harness, id: string) => campaigns(h).find((c) => c.id === id)!;

  it('removed from acme with a queued campaign → it pauses before the next send', async () => {
    const h = await twoWorkspaces('personal');
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const res = await startCampaign(h, { recipients: [recipient('x')], workspace: 'acme' });
    h.set('crm_workspaces', { checkedAt: Date.now(), list: [] }); // no longer a member
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: false });
    await tickUntil(h, () => campaigns(h).some((c) => c.status === 'paused'));
    expect(h.content.sends).toHaveLength(0);
    expect(pausedFor(h, res.campaignId).status).toBe('paused');
  });

  it('acme read-only (owner\'s plan lapsed) → the campaign pauses', async () => {
    const h = await twoWorkspaces('personal');
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const res = await startCampaign(h, { recipients: [recipient('x')], workspace: 'acme' });
    const ws = h.get('crm_workspaces');
    ws.list[0].active = false;
    h.set('crm_workspaces', ws);
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: false });
    await tickUntil(h, () => campaigns(h).some((c) => c.status === 'paused'));
    expect(h.content.sends).toHaveLength(0);
    expect(pausedFor(h, res.campaignId).status).toBe('paused');
  });

  it('a visible notice names the campaign and the team', async () => {
    const h = await twoWorkspaces('personal');
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    await startCampaign(h, { recipients: [recipient('x')], workspace: 'acme' });
    h.set('crm_workspaces', { checkedAt: Date.now(), list: [] });
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: false });
    await tickUntil(h, () => campaigns(h).some((c) => c.status === 'paused'));
    const notice = JSON.stringify(h.get('crm_workspace_notice') || h.get('crm_campaign_notice') || '');
    expect(notice).toMatch(/acme/);
  });

  it('today: history for a team we can no longer write is skipped, never written to Personal', async () => {
    const h = await twoWorkspaces('personal');
    h.set('crm_workspaces', { checkedAt: Date.now(), list: [] });
    const res = await h.send<any>({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: 'acme', threadId: 'x', message: 'hi', dryRun: false } });
    expect(res.ok).toBe(false);
    expect(historyOps(h.personal(), 'x')).not.toContain('m');
  });
});

describe('F19 — duplicate guard across workspaces', () => {
  it('the same text already queued to x from Personal is reported as already queued for acme', async () => {
    const h = await twoWorkspaces('personal');
    const first = await startCampaign(h, { recipients: [recipient('x')], template: 'Same text', workspace: 'personal' });
    expect(first.success).toBe(true);
    // Hold the queue so the first is still pending.
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const second = await startCampaign(h, { recipients: [recipient('x')], template: 'Same text', workspace: 'acme', skipAlreadyQueued: true });
    expect(second.success).toBe(false);
    expect(second.alreadyQueued).toBe(1);
  });
});

describe('Failure alerts per workspace', () => {
  it('a failure in an acme campaign is not shown as Personal\'s', async () => {
    const h = await twoWorkspaces('personal');
    h.content.reply = () => ({ ok: false, error: 'boom', failureKind: 'unavailable', log: [] });
    await sendOne(h, 'acme');
    const { collectUnseenFailures } = await import('../campaigns');
    expect(collectUnseenFailures(campaigns(h), 0, new Set(), 'personal')).toHaveLength(0);
    expect(collectUnseenFailures(campaigns(h), 0, new Set(), 'acme').length).toBeGreaterThan(0);
  });
});
