// @vitest-environment jsdom
// A reload (or Chrome reloading a tab it discarded while asleep) comes back to
// the page, saved search and contact the URL hash names — through the whole
// dashboard, store load included.

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { bootBackground, conv, storeOf } from './test/bgHarness';
import { newGroup, type Condition, type QueryGroup, type SavedSearch } from './search';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  window.history.replaceState(null, '', '#');
  vi.unstubAllGlobals();
});

const NAMES = ['Ann Zed', 'Bob Zed', 'Cat Moss'];
const person = (id: string, name: string) => conv(id, { participantName: name, chatUrl: `https://www.facebook.com/messages/t/${id}/` });
const nameHas = (text: string): QueryGroup => ({
  ...newGroup('and'),
  children: [{ type: 'condition', id: 'c1', field: 'name', op: 'contains', value: text } as unknown as Condition],
});
const ZEDS: SavedSearch = { id: 'sq_zeds', name: 'Zeds', query: nameHas('Zed'), order: 0, createdAt: 1, updatedAt: 1 };

async function boot(hash: string) {
  window.history.replaceState(null, '', hash);
  const h = await bootBackground({
    personal: storeOf([person('a', 'Ann Zed'), person('b', 'Bob Zed'), person('c', 'Cat Moss')], { savedSearches: { [ZEDS.id]: ZEDS } }),
  });
  (globalThis as any).chrome.runtime.sendMessage = (m: unknown, cb?: (r: unknown) => void) => { void h.send(m as any).then((r) => cb?.(r)); };
  const { default: DashboardApp } = await import('./dashboard/DashboardApp');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<DashboardApp />); await h.settle(150); });
  return h;
}

const listed = () => NAMES.filter((n) => [...container!.querySelectorAll('[role="option"]')].some((o) => o.textContent?.includes(n)));
const openName = () => container!.querySelector('h2')?.textContent;
const find = (text: RegExp) => [...container!.querySelectorAll('button')].find((b) => text.test((b.textContent || '').trim()))!;

describe('dashboard URL', () => {
  it('restores the saved search and open contact from the hash', async () => {
    await boot('#/contacts?search=sq_zeds&contact=b');
    expect(listed()).toEqual(['Ann Zed', 'Bob Zed']);
    expect(openName()).toBe('Bob Zed');
    expect(window.location.hash).toBe('#/contacts?search=sq_zeds&contact=b');
  }, 60_000);

  it('drops a saved search or contact that no longer exists', async () => {
    await boot('#/contacts?search=sq_gone&contact=gone');
    expect(listed()).toEqual(NAMES);
    expect(window.location.hash).toBe('#/contacts');
  }, 60_000);

  it('writes the page to the hash, and Back returns to it', async () => {
    await boot('');
    expect(window.location.hash).toBe('#/contacts');
    await act(async () => { find(/^Follow-ups/).click(); });
    expect(window.location.hash).toBe('#/tasks');

    // Back: the browser moves the hash, then fires popstate.
    await act(async () => {
      window.history.replaceState(null, '', '#/contacts?search=sq_zeds');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(listed()).toEqual(['Ann Zed', 'Bob Zed']);
    expect(window.location.hash).toBe('#/contacts?search=sq_zeds');
  }, 60_000);
});
