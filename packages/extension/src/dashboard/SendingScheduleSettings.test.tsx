// Settings → Behavior → Sending schedule card, and the queue status line that
// says "Outside sending hours" instead of the stalled "Not scheduled".

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { SendingScheduleSettings } from './SendingScheduleSettings';
import { awaitingSchedule, outsideHours } from './Campaigns';
import { SENDING_SCHEDULE_KEY, readSchedule } from '../sendSchedule';
import { createCampaign, defaultQueueState } from '../campaigns';
import { EMPTY_STORE, type Store } from '../storage';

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

function mount(store: Store, updateStore = vi.fn(async (_s: Store) => ({ ok: true }) as never)) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(<SendingScheduleSettings store={store} updateStore={updateStore} />); });
  return { el: container, updateStore };
}

const button = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement;

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}

describe('SendingScheduleSettings', () => {
  it('starts off; turning it on and saving stores the schedule in the CRM store', async () => {
    const { el, updateStore } = mount({ ...EMPTY_STORE, settings: {} } as Store);
    expect(el.textContent).toContain('Sends any time of day');
    const save = button(el, 'Save schedule');
    expect(save.disabled).toBe(true);

    const toggle = [...el.querySelectorAll('input[type=checkbox]')].find((c) =>
      c.closest('label')?.textContent?.includes('Only send during these hours')) as HTMLInputElement;
    act(() => { toggle.click(); });

    // Saturday and Sunday off; Monday ends at 6pm.
    const dayBox = (name: string) => [...el.querySelectorAll('label')].find((l) => l.textContent === name)!.querySelector('input') as HTMLInputElement;
    act(() => { dayBox('Saturday').click(); });
    act(() => { dayBox('Sunday').click(); });
    setInput(el.querySelector('input[aria-label="Monday until"]') as HTMLInputElement, '18:00');

    expect(button(el, 'Save schedule').disabled).toBe(false);
    await act(async () => { button(el, 'Save schedule').click(); });

    const savedStore = updateStore.mock.calls[0][0] as Store;
    const s = readSchedule(savedStore);
    expect(s.enabled).toBe(true);
    expect(s.days[6].on).toBe(false);
    expect(s.days[0].on).toBe(false);
    expect(s.days[1]).toEqual({ on: true, start: 540, end: 1080 });
    expect(el.textContent).toContain('Sending holds outside these hours');
  });

  it('will not save an end before the start', () => {
    const { el } = mount({
      ...EMPTY_STORE,
      settings: { [SENDING_SCHEDULE_KEY]: { enabled: true, days: Array.from({ length: 7 }, () => ({ on: true, start: 540, end: 1200 })) } },
    } as Store);
    setInput(el.querySelector('input[aria-label="Tuesday until"]') as HTMLInputElement, '08:00');
    expect(el.textContent).toContain('Tuesday: the end time has to be after the start time.');
    expect(button(el, 'Save schedule').disabled).toBe(true);
  });
});

describe('queue status outside sending hours', () => {
  it('is "outside hours", not a stalled queue', () => {
    const camp = createCampaign({
      name: 'c', template: 'hi', recipients: [{ threadId: 't1', participantName: 'A', chatUrl: 'https://www.facebook.com/messages/t/1' }],
    } as never);
    camp.status = 'running';
    const q = { ...defaultQueueState(), scheduleWaitUntil: Date.now() + 3_600_000 };
    expect(outsideHours(q)).toBe(true);
    expect(awaitingSchedule(q, [camp])).toBe(false);
    expect(outsideHours({ ...q, paused: true })).toBe(false);
  });
});
