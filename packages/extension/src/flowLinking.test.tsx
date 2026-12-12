// @vitest-environment jsdom
// Conversation flows: linking messages by dragging an answer's dot on the canvas.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { CARD_W, linkResponse, writeTrackers, type Tracker } from './tracker';
import { EMPTY_STORE, type Store } from './storage';
import { TrackerPanel } from './dashboard/TrackerPanel';
import { resetSyncedPrefs } from './ui/prefs';
import type { Mutation } from './mutations';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const flow: Tracker = {
  id: 'f1', name: 'Sales', startNodeId: 'a', order: 0, createdAt: 1,
  nodes: [
    { id: 'a', kind: 'message', title: 'Opener', x: 0, y: 0 },
    { id: 'b', kind: 'message', title: 'Pitch', x: 400, y: 0 },
    { id: 'c', kind: 'exit', title: 'Closed', x: 400, y: 400 },
  ],
  responses: [
    { id: 'linked', from: 'a', outcome: 'yes', label: 'Yes', to: 'b' },
    { id: 'loose', from: 'a', outcome: 'no', label: 'No' },
  ],
};

describe('linkResponse', () => {
  it('links, relinks and unlinks, and ignores links that make no sense', () => {
    const to = (t: Tracker, id: string) => t.responses.find((r) => r.id === id)!.to;
    expect(to(linkResponse(flow, 'loose', 'c'), 'loose')).toBe('c');
    expect(to(linkResponse(flow, 'linked', 'c'), 'linked')).toBe('c');
    expect(to(linkResponse(flow, 'linked', undefined), 'linked')).toBeUndefined();
    for (const [r, t] of [['loose', 'a'], ['loose', 'gone'], ['gone', 'b'], ['linked', 'b']]) expect(linkResponse(flow, r, t)).toBe(flow);
  });
});

describe('dragging on the canvas', () => {
  let host: HTMLDivElement, root: Root;
  const mutate = vi.fn(async (_m: Mutation[]) => EMPTY_STORE as Store);
  beforeEach(() => {
    resetSyncedPrefs();
    mutate.mockClear();
    // jsdom has no layout: put the canvas at 0,0 in a 1200 × 800 view.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON() {} } as DOMRect);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const store: Store = { ...EMPTY_STORE, settings: writeTrackers({}, [flow], 10) };
    act(() => { root.render(<TrackerPanel store={store} mutate={mutate} onOpenContact={() => {}} />); });
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

  const fire = (el: Element, type: string, x: number, y: number) =>
    act(() => { el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y })); });
  /** The dots on the Opener card: its answers in order, then "new answer". */
  const dot = (i: number) => host.querySelector('[aria-label="Message step Opener"]')!.querySelectorAll('[data-link-dot]')[i];
  const drag = (i: number, x: number, y: number) => {
    const el = dot(i);
    fire(el, 'pointerdown', CARD_W, 100);
    fire(el, 'pointermove', x, y);
    fire(el, 'pointerup', x, y);
  };
  const press = (text: string) => act(() => {
    [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const saved = () => (mutate.mock.calls[0][0][0] as Extract<Mutation, { op: 'trackerSave' }>).tracker;
  const answer = (id: string) => saved().responses.find((r) => r.id === id)!;

  it('an answer dropped on a card leads there', () => {
    drag(1, 420, 10);
    expect(answer('loose').to).toBe('b');
    expect(saved().nodes).toHaveLength(3);
  });

  it('a linked answer can be dragged to a different card', () => {
    drag(0, 420, 410);
    expect(answer('linked').to).toBe('c');
  });

  it('an unlinked answer dropped on empty canvas gets a new message there', () => {
    drag(1, 700, 300);
    const made = saved().nodes[3];
    expect(made).toMatchObject({ kind: 'message', x: 700 });
    expect(answer('loose').to).toBe(made.id);
  });

  it('a missed drop changes nothing: linked answer on empty space, own card, outside the canvas', () => {
    drag(0, 700, 300);
    drag(1, 20, 20);
    drag(1, 1500, 300);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('Escape lets go of a link', () => {
    fire(dot(1), 'pointerdown', CARD_W, 100);
    fire(dot(1), 'pointermove', 420, 10);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    fire(dot(1), 'pointerup', 420, 10);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('a new answer asks what kind it is, then links', () => {
    drag(2, 420, 10);
    expect(mutate).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Which answer leads to “Pitch”?');
    press('⚠ Exception');
    expect(saved().responses[2]).toMatchObject({ from: 'a', to: 'b', outcome: 'exception', label: 'New objection' });
  });

  it('clicking an arrow offers Unlink, which keeps the answer', () => {
    fire(host.querySelector('[data-testid="arrow-linked"]')!, 'click', 300, 50);
    press('✕ Unlink');
    expect(answer('linked')).toMatchObject({ label: 'Yes' });
    expect(answer('linked').to).toBeUndefined();
  });
});
