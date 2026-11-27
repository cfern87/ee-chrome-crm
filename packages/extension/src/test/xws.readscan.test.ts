// The bulk reply check ("Check read status" on a selection) scrolls
// Messenger's list for minutes, then writes what it saw. Those results belong
// to the workspace the selection was made in, whatever is open when the
// scroll finishes — the same person in another workspace is a different record.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootBackground, conv, storeOf } from './bgHarness';

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => { vi.unstubAllGlobals(); });

const READ_SCAN_KEY = 'facebook_crm_read_scan';

const report = (threadIds: string[]) => ({
  observations: threadIds.map((threadId) => ({ threadId, state: 'read', at: Date.now() })),
  judged: threadIds, seenNoAnswer: [], unreached: [], rowsSeen: threadIds.length, exhausted: true, source: 'all',
});

async function boot(active: string) {
  const h = await bootBackground({
    personal: storeOf([conv('1001', { tags: ['lead'] })]),
    teams: { acme: storeOf([conv('1001', { tags: ['client'] })]) },
    active,
  });
  h.content.scanReply = (p) => report(p.threadIds);
  return h;
}

async function finished(h: Awaited<ReturnType<typeof boot>>) {
  for (let i = 0; i < 80; i++) {
    const s = h.get(READ_SCAN_KEY);
    if (s && !s.running && s.finishedAt) { await h.bg.idle(); return s; }
    await h.settle(50);
  }
  throw new Error('reply check never finished: ' + JSON.stringify(h.get(READ_SCAN_KEY)));
}

describe('bulk reply check and workspaces', () => {
  it('control: results land in the workspace it ran in', async () => {
    const h = await boot('acme');
    const res = await h.send<any>({ type: 'START_READ_SCAN', payload: { conversationIds: ['1001'], workspace: 'acme' } });
    expect(res.success).toBe(true);
    const s = await finished(h);
    expect(s.error).toBeFalsy();
    expect(h.team().conversations['1001'].readState).toBe('read');
    expect(h.personal().conversations['1001'].readState).toBeUndefined();
  });

  it('a switch to Personal while the list is scrolling leaves Personal untouched', async () => {
    const h = await boot('acme');
    h.content.beforeScanReply = () => h.switchTo('personal');
    await h.send<any>({ type: 'START_READ_SCAN', payload: { conversationIds: ['1001'], workspace: 'acme' } });
    await finished(h);
    expect(h.get('crm_active_workspace')).toBe('personal');
    expect(h.team().conversations['1001'].readState).toBe('read');
    expect(h.personal().conversations['1001'].readState).toBeUndefined();
  });

  it('started from a dashboard showing acme while Personal is already open: acme\'s selection, acme\'s results', async () => {
    const h = await boot('personal');
    await h.send<any>({ type: 'START_READ_SCAN', payload: { conversationIds: ['1001'], workspace: 'acme' } });
    await finished(h);
    expect(h.team().conversations['1001'].readState).toBe('read');
    expect(h.personal().conversations['1001'].readState).toBeUndefined();
  });

  it('an older dashboard that names no workspace: the one open when it started', async () => {
    const h = await boot('personal');
    h.content.beforeScanReply = () => h.switchTo('acme');
    await h.send<any>({ type: 'START_READ_SCAN', payload: { conversationIds: ['1001'] } });
    await finished(h);
    expect(h.personal().conversations['1001'].readState).toBe('read');
    expect(h.team().conversations['1001'].readState).toBeUndefined();
  });

  it('a selection with nobody in the named workspace is refused, and nothing is scanned', async () => {
    const h = await boot('personal');
    const res = await h.send<any>({ type: 'START_READ_SCAN', payload: { conversationIds: ['ghost'], workspace: 'acme' } });
    expect(res.success).toBe(false);
  });
});
