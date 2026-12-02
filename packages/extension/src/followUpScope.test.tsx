// Archived contacts take no part in follow-ups: no row, no count, no nudge, no
// new to-do. Their tasks stay on the record, so unarchiving brings them back.
//
// The bug this pins down: Follow-ups listed archived contacts' tasks while
// search left those contacts out, so the two disagreed about who was overdue.

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { allTasks, countOpenTasks, isOverdue, tasksOf, type FollowUpTask } from './tasks';
import { filterByQuery, newGroup, type QueryContext } from './search';
import { launcherSignals, launcherTooltip } from './launcherSignals';
import { ContactPicker } from './dashboard/TasksPanel';
import { EMPTY_STORE, type Conversation, type Store } from './storage';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

function task(id: string, patch: Partial<FollowUpTask> = {}): FollowUpTask {
  return { id, title: `Task ${id}`, createdAt: 1, updatedAt: 1, ...patch };
}

function contact(id: string, patch: Partial<Conversation> = {}): Conversation {
  return {
    id, participantName: id, participantId: id, lastMessage: '', lastMessageTime: 0,
    tags: [], archived: false, createdAt: 1, updatedAt: 1, ...patch,
  };
}

const people = () => [
  contact('Active Ann', { tasks: [task('a', { dueAt: NOW - 3 * DAY })] }),
  contact('Archived Al', {
    archived: true,
    tasks: [task('b', { dueAt: NOW - 3 * DAY }), task('c'), task('d', { done: true, completedAt: NOW })],
  }),
];

const storeOf = (convs: Conversation[]): Store =>
  ({ ...EMPTY_STORE, conversations: Object.fromEntries(convs.map((c) => [c.id, c])) });

describe('follow-ups leave out archived contacts', () => {
  it('lists none of their tasks, open or completed', () => {
    expect(allTasks(storeOf(people())).map((e) => e.task.id)).toEqual(['a']);
  });

  it('does not count them in the sidebar badge', () => {
    expect(countOpenTasks(storeOf(people()))).toEqual({ open: 1, overdue: 1 });
  });

  it('keeps the tasks on the record, so unarchiving brings them back', () => {
    const [, al] = people();
    expect(tasksOf(al)).toHaveLength(3);
    expect(allTasks(storeOf([{ ...al, archived: false }]))).toHaveLength(3);
  });

  it('agrees with an "Overdue tasks > 0" search about who is overdue', () => {
    const convs = people();
    const ctx: QueryContext = { now: NOW, tags: {}, tagGroups: {}, fieldDefs: {} };
    const query = { ...newGroup(), children: [{ type: 'condition' as const, id: 'q', field: 'overdueTaskCount', op: 'gt', value: '0' }] };
    // The contact list's default scope is active contacts only.
    const searched = filterByQuery(convs.filter((c) => !c.archived), query, ctx).map((c) => c.id);
    const listed = allTasks(storeOf(convs)).filter((e) => isOverdue(e.task, NOW)).map((e) => e.conv.id);
    expect(listed).toEqual(searched);
  });

  it('shows no to-do nudge on the Messenger button', () => {
    const [, al] = people();
    const ctx = { conv: al, now: NOW, tags: {}, tagGroups: {} };
    expect(launcherSignals(ctx, () => true)).toEqual([]);
    expect(launcherTooltip(ctx, 'CRM')).toBe('CRM');
  });
});

describe('new follow-up contact picker', () => {
  let root: Root | null = null;
  let el: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => { root?.unmount(); });
    el?.remove();
    root = null;
    el = null;
  });

  it('does not offer archived contacts', () => {
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
    act(() => { root!.render(<ContactPicker conversations={people()} value={null} onChange={() => {}} />); });
    const input = el.querySelector('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'A');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(Array.from(el.querySelectorAll('[role="option"]')).map((o) => o.textContent)).toEqual(['Active Ann']);
  });
});
