import { describe, it, expect } from 'vitest';
import { campaignViewOf, formatHash, isPageChange, parseHash, schemaViewOf } from './urlState';

describe('dashboard URL hash', () => {
  it('round-trips pages, sub-views, saved search and contact', () => {
    for (const s of [
      { route: 'dashboard' as const },
      { route: 'campaigns' as const, view: 'past' },
      { route: 'tags' as const, view: 'fields' },
      { route: 'contacts' as const, search: 'sq_abc_12', contact: '100042' },
      { route: 'contacts' as const, contact: 'a b&c' },
    ]) {
      expect(parseHash(formatHash(s))).toEqual(s);
    }
    expect(formatHash({ route: 'contacts', search: 'sq_1' })).toBe('#/contacts?search=sq_1');
    expect(formatHash({ route: 'campaigns', view: 'upcoming' })).toBe('#/campaigns/upcoming');
  });

  it('ignores a hash that is not ours, an unknown page, or a bad sub-view', () => {
    expect(parseHash('')).toBeNull();
    expect(parseHash('#section-3')).toBeNull();
    expect(parseHash('#/nowhere')).toBeNull();
    expect(parseHash('#/campaigns/bogus')).toEqual({ route: 'campaigns' });
    expect(campaignViewOf(parseHash('#/campaigns/bogus'))).toBeUndefined();
    expect(schemaViewOf(parseHash('#/tags/fields'))).toBe('fields');
  });

  it('keeps a saved search and contact only on Contacts', () => {
    expect(formatHash({ route: 'tasks', search: 'x', contact: 'y' })).toBe('#/tasks');
    expect(parseHash('#/tasks?search=x')).toEqual({ route: 'tasks' });
  });

  it('treats a new page or sub-view as a page change, a new search or contact as not', () => {
    expect(isPageChange('#/contacts', '#/tasks')).toBe(true);
    expect(isPageChange('#/campaigns/compose', '#/campaigns/past')).toBe(true);
    expect(isPageChange('#/contacts', '#/contacts?search=a')).toBe(false);
    expect(isPageChange('#/contacts?search=a', '#/contacts?search=a&contact=b')).toBe(false);
  });
});
