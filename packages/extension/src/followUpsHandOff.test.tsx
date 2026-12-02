// @vitest-environment jsdom
// "View matching contacts" on Follow-ups, through the whole dashboard.

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { bootBackground, conv, storeOf } from './test/bgHarness';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

const NAMES = ['Ann Zed', 'Bob Zed', 'Cat Moss'];
const person = (id: string, name: string, extra: Record<string, unknown> = {}) =>
  conv(id, { participantName: name, chatUrl: `https://www.facebook.com/messages/t/${id}/`, ...extra });
const task = (id: string) => ({ id, title: `Call ${id}`, createdAt: 1, updatedAt: 1 });

describe('Follow-ups → Contacts', () => {
  const find = (text: RegExp) => [...container!.querySelectorAll('button')].find((b) => text.test((b.textContent || '').trim()))!;
  const listed = () => NAMES.filter((n) => [...container!.querySelectorAll('[role="option"]')].some((o) => o.textContent?.includes(n)));
  const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); };

  it('lists exactly the people behind the follow-ups, archived ones included, until cleared', async () => {
    const h = await bootBackground({
      personal: storeOf([
        person('a', 'Ann Zed', { tasks: [task('t1')] }),
        person('b', 'Bob Zed'),
        person('c', 'Cat Moss', { tasks: [task('t2')], archived: true }),
      ]),
    });
    (globalThis as any).chrome.runtime.sendMessage = (m: unknown, cb?: (r: unknown) => void) => { void h.send(m as any).then((r) => cb?.(r)); };
    const { default: DashboardApp } = await import('./dashboard/DashboardApp');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root!.render(<DashboardApp />); await h.settle(150); });
    expect(listed()).toEqual(['Ann Zed', 'Bob Zed']);

    await click(find(/^Follow-ups/));
    await click(find(/^View 2 matching contacts/));

    expect(listed()).toEqual(['Ann Zed', 'Cat Moss']);
    expect(container.textContent).toContain('Showing 2 of 2 contacts from Follow-ups: All open');

    await click(find(/^Show all contacts$/));
    expect(listed()).toEqual(['Ann Zed', 'Bob Zed']);
    expect(container.textContent).not.toContain('from Follow-ups');
  }, 60_000);
});
