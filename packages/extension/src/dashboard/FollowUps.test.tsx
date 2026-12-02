// Render tests for the Follow-ups page: that filtering, selecting, the side
// panel and the buttons send what they claim to.

import React, { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { FollowUps, type FollowUpsProps } from './FollowUps';
import { DEFAULT_FILTERS } from '../followups';
import type { Conversation } from '../storage';
import type { FollowUpTask } from '../tasks';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
});

const DAY = 24 * 60 * 60 * 1000;

function task(id: string, patch: Partial<FollowUpTask> = {}): FollowUpTask {
  return { id, title: `Task ${id}`, createdAt: 1, updatedAt: 1, ...patch };
}

function contact(id: string, name: string, tasks: FollowUpTask[]): Conversation {
  return {
    id, participantName: name, participantId: id, chatUrl: `https://m.example/${id}`, lastMessage: '', lastMessageTime: 0,
    tags: [], archived: false, createdAt: 1, updatedAt: 1, tasks,
  };
}

const people = () => [
  contact('c1', 'Ana', [task('late', { title: 'Send proposal', dueAt: Date.now() - 3 * DAY })]),
  contact('c2', 'Ben', [task('later', { title: 'Check in', dueAt: Date.now() + 3 * DAY }), task('undated', { title: 'Someday' })]),
  contact('c3', 'Cy', [task('done', { title: 'Old one', done: true, completedAt: Date.now() })]),
];

function mount(over: Partial<FollowUpsProps> = {}) {
  const spies = {
    onAddTask: vi.fn(), onUpdateTask: vi.fn(), onDeleteTask: vi.fn(),
    onApply: vi.fn<FollowUpsProps['onApply']>(),
    onViewContacts: vi.fn<FollowUpsProps['onViewContacts']>(),
    onMessage: vi.fn<FollowUpsProps['onMessage']>(),
    onOpenChats: vi.fn<FollowUpsProps['onOpenChats']>(),
  };
  function Harness() {
    const [filters, setFilters] = useState(DEFAULT_FILTERS);
    return (
      <FollowUps
        conversations={people()}
        tags={[]}
        handlers={spies}
        onApply={spies.onApply}
        filters={filters}
        onFiltersChange={setFilters}
        renderContact={(c) => <div>PROFILE {c.participantName}</div>}
        onViewContacts={spies.onViewContacts}
        onMessage={spies.onMessage}
        onOpenChats={spies.onOpenChats}
        {...over}
      />
    );
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(<Harness />); });
  return { el: container, spies };
}

const click = (el: Element, init: MouseEventInit = {}) =>
  act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, ...init })); });

const press = (key: string) => act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });

function button(el: Element, text: string | RegExp): HTMLButtonElement {
  const found = Array.from(el.querySelectorAll('button')).find((b) => {
    const t = b.textContent?.trim() || '';
    return typeof text === 'string' ? t === text : text.test(t);
  });
  if (!found) throw new Error(`No button ${text}`);
  return found;
}

const selectBox = (el: Element, title: string) => el.querySelector<HTMLInputElement>(`input[aria-label^='Select "${title}"']`)!;

describe('FollowUps', () => {
  it('groups open tasks by due date, soonest first', () => {
    const { el } = mount();
    const headings = Array.from(el.querySelectorAll('section')).map((s) => s.getAttribute('aria-label'));
    expect(headings).toEqual(['Overdue', 'Next 7 days', 'No due date']);
    expect(el.textContent).not.toContain('Old one');
  });

  it('narrows by due chip, and views exactly the matching contacts', () => {
    const { el, spies } = mount();
    expect(button(el, /^View 2 matching contacts/)).toBeTruthy();
    click(button(el, 'Overdue 1'));
    expect(el.textContent).not.toContain('Check in');
    click(button(el, /^View 1 matching contact /));
    expect(spies.onViewContacts).toHaveBeenCalledWith(['c1'], 'Overdue');
  });

  it('postpones a Shift-selected range in one write, and can undo it', () => {
    const { el, spies } = mount();
    click(selectBox(el, 'Send proposal'));
    click(selectBox(el, 'Someday'), { shiftKey: true });
    expect(el.textContent).toContain('3 selected · 2 contacts');

    const bar = el.querySelector('[aria-label="Actions for selected follow-ups"]')!;
    click(button(bar, '+7d'));
    expect(spies.onApply).toHaveBeenCalledTimes(1);
    expect(spies.onApply.mock.calls[0][0]).toHaveLength(3);
    expect(el.textContent).toContain('Postponed 3 follow-ups');

    click(button(el, 'Undo'));
    expect(spies.onApply.mock.calls[1][0]).toHaveLength(3);
  });

  it('opens one chat per selected contact', () => {
    const { el, spies } = mount();
    click(button(el.querySelector('section[aria-label="Overdue"]')!.parentElement!, 'Chat ↗'));
    expect(spies.onOpenChats.mock.calls[0][0].map((c) => c.id)).toEqual(['c1']);
    click(el.querySelector('input[type="checkbox"]')!); // Select all
    click(button(el, 'Open 2 chats'));
    expect(spies.onOpenChats.mock.calls[1][0].map((c) => c.id)).toEqual(['c1', 'c2']);
  });

  it('shows the profile beside the list and steps between contacts', () => {
    const { el } = mount();
    click(button(el, 'Ana'));
    expect(el.textContent).toContain('PROFILE Ana');
    expect(el.textContent).toContain('Send proposal');
    click(button(el, 'Next ›'));
    expect(el.textContent).toContain('PROFILE Ben');
    press('Escape');
    expect(el.textContent).not.toContain('PROFILE');
  });

  it('works from the keyboard', () => {
    const { el, spies } = mount();
    press('j');
    press('x');
    press('j');
    press('x');
    expect(el.textContent).toContain('2 selected');
    press('d');
    expect(spies.onApply.mock.calls[0][0]).toEqual([
      { op: 'updateTask', conversationId: 'c1', taskId: 'late', patch: { done: true } },
      { op: 'updateTask', conversationId: 'c2', taskId: 'later', patch: { done: true } },
    ]);
  });

  it('marks one task done from its row', () => {
    const { el, spies } = mount();
    click(el.querySelector('button[aria-label=\'Mark "Send proposal" done\']')!);
    expect(spies.onApply.mock.calls[0][0]).toEqual([{ op: 'updateTask', conversationId: 'c1', taskId: 'late', patch: { done: true } }]);
  });
});
