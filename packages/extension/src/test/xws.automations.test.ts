// Cross-workspace: automations, scheduled jobs, incoming webhooks and the
// daily report. Each workspace has its own copy of "x" and its own action
// with the SAME id (as after copying a workspace), so a run that drifts into
// the wrong workspace silently acts on the wrong copy instead of erroring.
// F#/N# ids: docs/TEAM_CROSS_WORKSPACE_REVIEW.md.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootBackground, conv, storeOf, actionSettings, campaigns, bug, type Harness } from './bgHarness';
import type { Store } from '../storage';

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => { vi.unstubAllGlobals(); });

const RUNS_KEY = 'facebook_crm_automation_runs';
const REPORT_URL = 'https://report.example/daily';

const hotSearch = {
  id: 's1', name: 'Hot', order: 0, createdAt: 1, updatedAt: 1,
  query: { type: 'group', id: 'g', combinator: 'and', children: [{ type: 'condition', id: 'c', field: 'tags', op: 'hasAny', values: ['hot'] }] },
};

const tagDef = (id: string) => ({ id, name: id, color: '#333', createdAt: 1, updatedAt: 1 });

async function boot(active: string, action: Record<string, unknown>, opts: { teamInfo?: Record<string, any>; personalSettings?: Record<string, unknown>; acmeSettings?: Record<string, unknown>; personalAction?: Record<string, unknown> } = {}) {
  const base = { id: 'auto1', name: 'Mark done', kind: 'search', savedSearchId: 's1', steps: [{ kind: 'addTag', tagId: 'done' }], ...action };
  const personal = storeOf([conv('x', { tags: ['hot'] })], {
    tags: { done: tagDef('done') } as any, savedSearches: { s1: hotSearch } as any,
    settings: await actionSettings(opts.personalSettings || {}, [{ ...base, ...opts.personalAction }]) as any,
  });
  const acme = storeOf([conv('x', { tags: ['hot'] })], {
    tags: { done: tagDef('done') } as any, savedSearches: { s1: hotSearch } as any,
    settings: await actionSettings(opts.acmeSettings || {}, [base]) as any,
  });
  return bootBackground({ personal, teams: { acme }, active, teamInfo: opts.teamInfo });
}

async function runFinished(h: Harness, id = 'auto1') {
  for (let i = 0; i < 80; i++) {
    const r = h.get(RUNS_KEY)?.[id];
    if (r && !r.running && r.finishedAt) { await h.bg.idle(); return r; }
    await h.settle(50);
  }
  throw new Error('automation run never finished: ' + JSON.stringify(h.get(RUNS_KEY)));
}

const tagged = (s: Store) => s.conversations.x.tags.includes('done');

describe('Manual runs ("Run now" / "Run on…")', () => {
  it('control: a run started in Personal edits Personal only', async () => {
    const h = await boot('personal', {});
    const res = await h.send<any>({ type: 'RUN_AUTOMATION', payload: { automationId: 'auto1' } });
    expect(res.success).toBe(true);
    await runFinished(h);
    expect(tagged(h.personal())).toBe(true);
    expect(tagged(h.team())).toBe(false);
  });

  it('F3: switching to acme while a Personal run is underway leaves acme untouched', async () => {
    const h = await boot('personal', {});
    // The run records "saving" just before handing off to the job; the user
    // switches workspace at that moment.
    h.onWrite(RUNS_KEY, () => h.switchTo('acme'));
    await h.send<any>({ type: 'RUN_AUTOMATION', payload: { automationId: 'auto1' } });
    await runFinished(h);
    expect(tagged(h.team())).toBe(false);
    expect(tagged(h.personal())).toBe(true);
  });

  it('F3: the message campaign an automation queues belongs to the workspace it ran in', async () => {
    const h = await boot('personal', { message: { template: 'Hi there' } });
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    h.onWrite(RUNS_KEY, () => h.switchTo('acme'));
    await h.send<any>({ type: 'RUN_AUTOMATION', payload: { automationId: 'auto1' } });
    await runFinished(h);
    const c = campaigns(h).find((x) => x.automationId === 'auto1');
    expect(c?.workspace).toBe('personal');
  });

  it('"Run on…" with explicit contacts touches only those, in the open workspace', async () => {
    const h = await boot('acme', {});
    await h.send<any>({ type: 'RUN_AUTOMATION', payload: { automationId: 'auto1', ids: ['x'] } });
    await runFinished(h);
    expect(tagged(h.team())).toBe(true);
    expect(tagged(h.personal())).toBe(false);
  });
});

describe('Scheduled automations and who runs them', () => {
  const scheduled = { everyMinutes: 60 };

  it('Personal schedule runs with Personal open', async () => {
    const h = await boot('personal', scheduled);
    await h.bg.runDueAutomations();
    await runFinished(h);
    expect(tagged(h.personal())).toBe(true);
  });

  it('team schedule without "Runs on": the owner\'s computer runs it', async () => {
    const h = await boot('acme', scheduled, { personalAction: { everyMinutes: 0 }, teamInfo: { acme: { role: 'owner' } } });
    await h.bg.runDueAutomations();
    await runFinished(h);
    expect(tagged(h.team())).toBe(true);
  });

  it('team schedule without "Runs on": a plain member\'s computer does NOT run it', async () => {
    const h = await boot('acme', scheduled, { personalAction: { everyMinutes: 0 }, teamInfo: { acme: { role: 'member' } } });
    await h.bg.runDueAutomations();
    await h.settle(300);
    expect(h.get(RUNS_KEY)?.auto1).toBeFalsy();
    expect(tagged(h.team())).toBe(false);
  });

  it('team schedule "Runs on" me: my computer runs it even as a plain member', async () => {
    const h = await boot('acme', { ...scheduled, runOn: 'me@x.y' }, { personalAction: { everyMinutes: 0 }, teamInfo: { acme: { role: 'member' } } });
    await h.bg.runDueAutomations();
    await runFinished(h);
    expect(tagged(h.team())).toBe(true);
  });

  it('team schedule "Runs on" someone else: not on my computer, even as owner', async () => {
    const h = await boot('acme', { ...scheduled, runOn: 'sam@x.y' }, { personalAction: { everyMinutes: 0 }, teamInfo: { acme: { role: 'owner' } } });
    await h.bg.runDueAutomations();
    await h.settle(300);
    expect(tagged(h.team())).toBe(false);
  });

  it('a read-only team (owner\'s plan lapsed) runs nothing', async () => {
    const h = await boot('acme', scheduled, { personalAction: { everyMinutes: 0 }, teamInfo: { acme: { role: 'owner', active: false } } });
    await h.bg.runDueAutomations();
    await h.settle(300);
    expect(tagged(h.team())).toBe(false);
  });

  it('known limit → F11/architect §6: a Personal schedule still runs while acme is open', async () => {
    const h = await boot('acme', scheduled, {
      // acme's copy of the action is NOT scheduled; only Personal's is.
      acmeSettings: {},
    });
    // Make acme's copy unscheduled.
    const team = h.team();
    const { writeActions, readActions } = await import('../automations');
    team.settings = writeActions(team.settings as any, readActions(team).map((a) => ({ ...a, everyMinutes: 0 }))) as any;
    h.set('facebook_crm_store@team:acme', team);
    await h.bg.runDueAutomations();
    await h.settle(500);
    expect(tagged(h.personal())).toBe(true);
    expect(tagged(h.team())).toBe(false);
  });
});

describe('F4 — incoming webhook commands', () => {
  it('control: a message.send for a contact in the open workspace is queued there', async () => {
    const h = await boot('acme', {});
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const out = await h.bg.sendInboundMessage({ contactId: 'x', message: 'Hi', dryRun: true, source: 'zap' });
    expect(out.contact.id).toBe('x');
    expect(campaigns(h)[0].workspace).toBe('acme');
  });

  it('a message.send for a team-only contact is not refused just because Personal is open', async () => {
    const h = await boot('personal', {});
    const team = h.team();
    team.conversations.aonly = conv('aonly');
    h.set('facebook_crm_store@team:acme', team);
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const out = await h.bg.sendInboundMessage({ contactId: 'aonly', message: 'Hi', dryRun: true, source: 'zap' });
    expect(out.contact.id).toBe('aonly');
    expect(campaigns(h)[0].workspace).toBe('acme');
  });
});

describe('F11 — the daily report belongs to its workspace', () => {
  const reportSettings = (time = '00:00') => ({ dailyReport: { enabled: true, time, webhookUrl: REPORT_URL, webhookSecret: '', at: 1 } });
  const reportsSent = (h: Harness) => h.webhooks.filter((w) => w.url === REPORT_URL);

  it('control: configured in Personal, Personal open → sent once, logged in Personal', async () => {
    const h = await boot('personal', {}, { personalSettings: reportSettings() });
    await h.bg.runDailyReportIfDue();
    await h.bg.idle();
    expect(reportsSent(h)).toHaveLength(1);
    await h.bg.runDailyReportIfDue();
    expect(reportsSent(h)).toHaveLength(1);
    expect((h.personal().settings as any).dailyReportLog).toBeTruthy();
  });

  it('configured in Personal, acme open all day → still sent', async () => {
    const h = await boot('acme', {}, { personalSettings: reportSettings() });
    await h.bg.runDailyReportIfDue();
    await h.bg.idle();
    expect(reportsSent(h)).toHaveLength(1);
  });

  it('a team report is sent only from the owner\'s computer', async () => {
    const member = await boot('acme', {}, { acmeSettings: reportSettings(), teamInfo: { acme: { role: 'member' } } });
    await member.bg.runDailyReportIfDue();
    expect(reportsSent(member)).toHaveLength(0);
    vi.unstubAllGlobals();
    const owner = await boot('acme', {}, { acmeSettings: reportSettings(), teamInfo: { acme: { role: 'owner' } } });
    await owner.bg.runDailyReportIfDue();
    await owner.bg.idle();
    expect(reportsSent(owner)).toHaveLength(1);
  });

  it('a switch between sending the report and logging it does not leave it "unsent" (no double send)', async () => {
    const h = await boot('personal', {}, { personalSettings: reportSettings() });
    // Switch the moment the report goes out, before its log is written.
    h.beforeWebhookReply = async (url) => { if (url === REPORT_URL) { h.beforeWebhookReply = undefined; await h.switchTo('acme'); } };
    await h.bg.runDailyReportIfDue();
    await h.bg.idle();
    await h.switchTo('personal');
    await h.bg.runDailyReportIfDue();
    await h.bg.idle();
    expect(reportsSent(h)).toHaveLength(1);
  });
});

describe('F4 — incoming commands end to end (executeInboundCommand + real deps)', () => {
  const allow = { inboundWebhooks: { enabled: true, automationIds: [], allowMessages: true } };
  const row = (contact: Record<string, string>) => ({ id: 'cmd1', command: 'message.send', payload: { contact, message: 'Hi', dryRun: true }, created_at: '2026-11-27T00:00:00Z' });

  async function bootInbound(active: string, where: { personal?: string[]; acme?: string[]; beta?: string[] }, settings: Record<string, Record<string, unknown>> = {}) {
    const mk = (ids: string[] = [], s: Record<string, unknown> = allow) => storeOf(ids.map((id) => conv(id)), { settings: s as any });
    const h = await bootBackground({
      personal: mk(where.personal, settings.personal ?? allow),
      teams: { acme: mk(where.acme, settings.acme ?? allow), beta: mk(where.beta, settings.beta ?? allow) },
      active,
    });
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    return h;
  }
  const exec = async (h: Harness, contact: Record<string, string>) => {
    const { executeInboundCommand } = await import('../inbound');
    return executeInboundCommand(row(contact) as any, h.bg.inboundDeps);
  };

  it('contact in the open workspace (and elsewhere): queued in the open one', async () => {
    const h = await bootInbound('personal', { personal: ['x'], acme: ['x'] });
    const out = await exec(h, { id: 'x' });
    expect(out.status).toBe('done');
    expect(campaigns(h)[0].workspace).toBe('personal');
  });

  it('team-only contact while Personal is open: queued in the team, not refused', async () => {
    const h = await bootInbound('personal', { personal: ['p'], acme: ['aonly'] });
    const out = await exec(h, { id: 'aonly' });
    expect(out.status).toBe('done');
    expect(campaigns(h)[0].workspace).toBe('acme');
  });

  it('in two workspaces, neither open: refused, naming both, nothing queued', async () => {
    const h = await bootInbound('personal', { personal: ['p'], acme: ['dup'], beta: ['dup'] });
    const out = await exec(h, { id: 'dup' });
    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/acme/);
    expect(out.error).toMatch(/beta/);
    expect(campaigns(h)).toHaveLength(0);
  });

  it('the workspace holding the contact decides whether webhook messages are allowed', async () => {
    const h = await bootInbound('personal', { personal: ['p'], acme: ['aonly'] }, { acme: { inboundWebhooks: { enabled: true, automationIds: [], allowMessages: false } } });
    const out = await exec(h, { id: 'aonly' });
    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/off/);
  });

  it('a switch after the command was checked does not move the message', async () => {
    const h = await bootInbound('acme', { personal: ['x'], acme: ['x'] });
    // Switch as soon as the command's first store read lands.
    h.onRead('*', () => h.switchTo('personal'), 3);
    const out = await exec(h, { id: 'x' });
    expect(out.status).toBe('done');
    expect(campaigns(h)[0].workspace).toBe('acme');
  });

  it('not in any workspace: refused as not in the CRM', async () => {
    const h = await bootInbound('personal', { personal: ['p'], acme: ['a'] });
    const out = await exec(h, { id: 'ghost' });
    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/not in the CRM/);
  });
});
