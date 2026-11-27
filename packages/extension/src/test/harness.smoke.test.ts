// Does the real background boot in the harness, and do the basics route?
import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootBackground, conv, storeOf, historyOps } from './bgHarness';

afterEach(() => { vi.unstubAllGlobals(); });

describe('background harness', () => {
  it('boots and answers GET_STORE from the open workspace', async () => {
    const h = await bootBackground({
      personal: storeOf([conv('x', { tags: ['lead'] })]),
      teams: { acme: storeOf([conv('x', { tags: ['client'] })]) },
      active: 'acme',
    });
    const s = await h.send<any>({ type: 'GET_STORE' });
    expect(s.workspace).toBe('acme');
    expect(s.conversations.x.tags).toEqual(['client']);
  });

  it('LOG_CAMPAIGN_SEND files the history in the named workspace only', async () => {
    const h = await bootBackground({
      personal: storeOf([conv('x', { tags: ['lead'] })]),
      teams: { acme: storeOf([conv('x', { tags: ['client'] })]) },
      active: 'personal',
    });
    const before = JSON.stringify(h.personal());
    const res = await h.send<any>({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: 'acme', threadId: 'x', message: 'hi', dryRun: false } });
    expect(res.ok).toBe(true);
    expect(historyOps(h.team(), 'x')).toContain('m');
    expect(JSON.stringify(h.personal())).toBe(before);
  });
});
