// Settings › Failed-send safeguard: the failures-in-a-row limit is the user's
// to set, saved into the synced settings the sender reads.

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { FailureStreakSettings } from './SettingsPanel';
import { FAILURE_STREAK_LIMIT_KEY } from '../failureStreak';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
});

function render(settings: Record<string, unknown>, updateStore = vi.fn(async () => ({ ok: true }) as any)) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const store = { settings } as any;
  act(() => { root!.render(<FailureStreakSettings store={store} updateStore={updateStore} />); });
  return { el: container, updateStore };
}

function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const button = (el: HTMLElement, re: RegExp) => [...el.querySelectorAll('button')].find((b) => re.test(b.textContent || ''))!;

describe('Failed-send safeguard setting', () => {
  it('shows 5 by default', () => {
    const { el } = render({});
    expect((el.querySelector('input') as HTMLInputElement).value).toBe('5');
    expect(el.textContent).toMatch(/Currently 5 in a row/);
  });

  it('shows the saved value', () => {
    const { el } = render({ [FAILURE_STREAK_LIMIT_KEY]: 8 });
    expect((el.querySelector('input') as HTMLInputElement).value).toBe('8');
  });

  it('saves a new limit into settings, keeping the other settings', async () => {
    const { el, updateStore } = render({ other: 1 });
    type(el.querySelector('input')!, '3');
    await act(async () => { button(el, /^Save$/).click(); });
    expect(updateStore).toHaveBeenCalledOnce();
    expect((updateStore.mock.calls[0] as any)[0].settings).toEqual({ other: 1, [FAILURE_STREAK_LIMIT_KEY]: 3 });
  });

  it('refuses a value out of range', () => {
    const { el } = render({});
    type(el.querySelector('input')!, '0');
    expect(el.textContent).toMatch(/whole number from 1 to 100/);
    expect(button(el, /^Save$/).disabled).toBe(true);
  });
});
