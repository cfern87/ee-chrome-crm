import { describe, it, expect } from 'vitest';
import { isOpenableChatUrl, addPendingOpens, claimPendingOpen, PANEL_PENDING_TTL_MS } from './panelOpen';

describe('isOpenableChatUrl', () => {
  it('accepts Facebook and Messenger https pages only', () => {
    expect(isOpenableChatUrl('https://www.messenger.com/t/123')).toBe(true);
    expect(isOpenableChatUrl('https://www.facebook.com/messages/t/123')).toBe(true);
    expect(isOpenableChatUrl('http://www.messenger.com/t/123')).toBe(false);
    expect(isOpenableChatUrl('https://evil.test/www.messenger.com')).toBe(false);
    expect(isOpenableChatUrl('https://www.messenger.com.evil.test/t/1')).toBe(false);
    expect(isOpenableChatUrl('javascript:alert(1)')).toBe(false);
    expect(isOpenableChatUrl(undefined)).toBe(false);
    expect(isOpenableChatUrl('not a url')).toBe(false);
  });
});

describe('pending panel opens', () => {
  it('lets the opened tab claim its panel exactly once', () => {
    const pending = addPendingOpens(undefined, [7, 8], 1000);
    const first = claimPendingOpen(pending, 7, 2000);
    expect(first.open).toBe(true);
    expect(Object.keys(first.pending)).toEqual(['8']);
    expect(claimPendingOpen(first.pending, 7, 2000).open).toBe(false);
  });

  it('ignores other tabs, a missing tab id, and expired entries', () => {
    const pending = addPendingOpens({}, [7], 1000);
    expect(claimPendingOpen(pending, 9, 2000).open).toBe(false);
    expect(claimPendingOpen(pending, undefined, 2000).open).toBe(false);
    const late = claimPendingOpen(pending, 7, 1000 + PANEL_PENDING_TTL_MS + 1);
    expect(late.open).toBe(false);
    expect(late.pending).toEqual({});
  });

  it('drops expired entries when adding new ones', () => {
    const old = addPendingOpens(undefined, [1], 0);
    const next = addPendingOpens(old, [2], PANEL_PENDING_TTL_MS + 5);
    expect(Object.keys(next)).toEqual(['2']);
  });
});
