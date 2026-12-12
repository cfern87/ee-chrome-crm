// @vitest-environment jsdom
// Conversation tracker (beta) in the dashboard: the flow page draws every step
// with its stats, and a contact's card logs answers — including one that isn't
// in the flow yet, which is added only after a sentence confirming the change.
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackerPanel } from './TrackerPanel';
import { ContactTracker } from './ContactTracker';
import { resetSyncedPrefs } from '../ui/prefs';
import { writeTrackers, placeIn, recordSent, type Tracker } from '../tracker';
import { writeTemplates } from '../templates';
import { EMPTY_STORE, type Conversation, type Store } from '../storage';
import type { Mutation } from '../mutations';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const flow: Tracker = {
  id: 'f1', name: 'Sales', startNodeId: 'opener', order: 0, createdAt: 1,
  nodes: [
    { id: 'opener', kind: 'message', title: 'Opener', templateId: 't1' },
    { id: 'pitch', kind: 'message', title: 'Pitch', templateId: 't2' },
    { id: 'reframe', kind: 'message', title: 'Price reframe', templateId: 't3' },
  ],
  responses: [
    { id: 'r-yes', from: 'opener', outcome: 'yes', label: 'Yes', to: 'pitch' },
    { id: 'r-book', from: 'pitch', outcome: 'yes', label: 'Book it', converts: true },
    { id: 'r-price', from: 'pitch', outcome: 'exception', label: 'Too expensive', to: 'reframe' },
  ],
};

const conv = (id: string, extra: Partial<Conversation> = {}): Conversation =>
  ({ id, participantName: 'Ada Lovelace', participantId: id, lastMessage: '', lastMessageTime: 0, tags: [], archived: false, createdAt: 1, updatedAt: 1, chatUrl: `https://www.facebook.com/messages/t/${id}/`, ...extra });

function makeStore(convs: Conversation[]): Store {
  let settings = writeTrackers({}, [flow], 10);
  settings = writeTemplates(settings, [
    { id: 't1', name: 'Opener', body: 'Hi {{firstName}}!', order: 0, createdAt: 1, trackerId: 'f1' },
    { id: 't2', name: 'Pitch', body: 'Want a call?', order: 1, createdAt: 1, trackerId: 'f1' },
    { id: 't3', name: 'Reframe', body: 'It pays for itself.', order: 2, createdAt: 1, trackerId: 'f1' },
  ], 10);
  return { ...EMPTY_STORE, conversations: Object.fromEntries(convs.map((c) => [c.id, c])), settings };
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  resetSyncedPrefs();
  window.localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
const buttonStarting = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(text));
const click = (el: Element | undefined | null) => act(() => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const type = (el: HTMLInputElement, text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

describe('flow page', () => {
  it('draws every step with who is there now, and the responses on its card', () => {
    const atPitch = recordSent(placeIn(conv('a'), 'f1', 'pitch', 1), 'f1', 'pitch', 'v1', 2);
    const s = makeStore([atPitch, conv('b')]);
    act(() => { root.render(<TrackerPanel store={s} mutate={vi.fn(async () => s)} onOpenContact={() => {}} />); });
    const cards = [...host.querySelectorAll('[aria-label$="step Pitch"], [aria-label^="Message step"], [aria-label^="Exit step"]')];
    expect(cards.length).toBeGreaterThanOrEqual(3);
    const pitch = host.querySelector('[aria-label="Message step Pitch"]')!;
    expect(pitch.textContent).toContain('1 here');
    expect(pitch.textContent).toContain('Too expensive');
    expect(pitch.textContent).toContain('Book it');
    // The totals live in Insights only, not in the title bar.
    expect(host.textContent).not.toContain('waiting on them');
    click([...host.querySelectorAll('[role="tab"]')].find((t) => t.textContent === 'Insights'));
    expect(host.textContent).toContain('1 waiting on them');
  });

  it('offers the sales starter when there are no flows', () => {
    const mutate = vi.fn(async (_m: Mutation[]) => EMPTY_STORE);
    act(() => { root.render(<TrackerPanel store={EMPTY_STORE} mutate={mutate} onOpenContact={() => {}} />); });
    click(button('Start from the sales starter'));
    const batch = mutate.mock.calls[0][0] as Mutation[];
    expect(batch[0].op).toBe('trackerSave');
    expect((batch[0] as Extract<Mutation, { op: 'trackerSave' }>).templates!.length).toBeGreaterThan(3);
  });
});

describe('contact card', () => {
  it('adds a contact to the flow in one click', () => {
    const s = makeStore([conv('c')]);
    const mutate = vi.fn(async (_m: Mutation[]) => s);
    act(() => { root.render(<ContactTracker conv={s.conversations.c} store={s} mutate={mutate} />); });
    click(button('+ Add to “Sales”'));
    expect(mutate).toHaveBeenCalledWith([{ op: 'trackerPlace', conversationId: 'c', trackerId: 'f1' }]);
  });

  it('proposes the step’s message when it’s their turn, rendered for them', () => {
    const s = makeStore([placeIn(conv('c'), 'f1', 'opener', 1)]);
    act(() => { root.render(<ContactTracker conv={s.conversations.c} store={s} mutate={vi.fn()} />); });
    expect(host.textContent).toContain('Your turn');
    expect(host.textContent).toContain('Hi Ada!');
  });

  it('logs a known response with one click', () => {
    const s = makeStore([placeIn(conv('c'), 'f1', 'pitch', 1)]);
    const mutate = vi.fn(async (_m: Mutation[]) => s);
    act(() => { root.render(<ContactTracker conv={s.conversations.c} store={s} mutate={mutate} />); });
    click(buttonStarting('⚠ Exception'));
    click(buttonStarting('Too expensive'));
    expect(mutate).toHaveBeenCalledWith([{ op: 'trackerRespond', conversationId: 'c', trackerId: 'f1', nodeId: 'pitch', responseId: 'r-price', outcome: 'exception' }]);
  });

  it('adds a response that isn’t in the flow only after confirming the sentence', () => {
    const s = makeStore([placeIn(conv('c'), 'f1', 'pitch', 1)]);
    const mutate = vi.fn(async (_m: Mutation[]) => s);
    act(() => { root.render(<ContactTracker conv={s.conversations.c} store={s} mutate={mutate} />); });
    click(buttonStarting('⚠ Exception'));
    click(button('Something else…'));
    type(host.querySelector<HTMLInputElement>('input[aria-label="What they said"]')!, 'How is AI any different?');
    const to = host.querySelector<HTMLSelectElement>('select[aria-label="What you send next"]')!;
    act(() => { to.value = 'reframe'; to.dispatchEvent(new Event('change', { bubbles: true })); });
    click(button('Add to flow…'));
    expect(mutate).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Add “How is AI any different?” as an exception to “Pitch”, answered by “Price reframe”?');
    click(button('Yes, add and log it'));
    const batch = mutate.mock.calls[0][0] as Mutation[];
    expect(batch.map((m) => m.op)).toEqual(['trackerAddResponse', 'trackerRespond']);
    const added = batch[0] as Extract<Mutation, { op: 'trackerAddResponse' }>;
    expect(added.response).toMatchObject({ from: 'pitch', outcome: 'exception', label: 'How is AI any different?', to: 'reframe' });
    expect((batch[1] as Extract<Mutation, { op: 'trackerRespond' }>).responseId).toBe(added.response.id);
  });
});
