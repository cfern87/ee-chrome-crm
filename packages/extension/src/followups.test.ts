import { describe, it, expect } from 'vitest';
import {
  DEFAULT_FILTERS, contactsOf, daysToNextMonday, deleteOf, describeFilters, dueSliceOf, filterEntries,
  groupEntries, postponeBy, postponeTo, setDoneOf, setPriorityOf, sliceCounts,
} from './followups';
import { applyMutations } from './mutations';
import { addLocalDays, tasksOf, type FollowUpTask, type TaskEntry } from './tasks';
import type { Conversation, Store } from './storage';

// A Wednesday, mid-morning, local time.
const NOW = new Date(2026, 11, 2, 10, 0).getTime();
const day = (n: number) => addLocalDays(NOW, n);

function task(id: string, patch: Partial<FollowUpTask> = {}): FollowUpTask {
  return { id, title: `Task ${id}`, createdAt: 1, updatedAt: 1, ...patch };
}

function contact(id: string, tasks: FollowUpTask[], patch: Partial<Conversation> = {}): Conversation {
  return {
    id, participantName: id, participantId: id, lastMessage: '', lastMessageTime: 0,
    tags: [], archived: false, createdAt: 1, updatedAt: 1, tasks, ...patch,
  };
}

const entriesOf = (...convs: Conversation[]): TaskEntry[] => convs.flatMap((conv) => tasksOf(conv).map((t) => ({ conv, task: t })));

const sample = entriesOf(
  contact('ana', [task('late', { dueAt: day(-3), allDay: true }), task('today', { dueAt: day(0), allDay: true })], { tags: ['vip'], readState: 'responded' }),
  contact('ben', [task('week', { dueAt: day(7), allDay: true, priority: 'high' }), task('later', { dueAt: day(8), allDay: true })]),
  contact('cy', [task('none'), task('done', { done: true, completedAt: 5 })]),
);

const ids = (list: TaskEntry[]) => list.map((e) => e.task.id);

describe('filtering', () => {
  it('slices by due date, with the seventh day still inside "next 7 days"', () => {
    expect(sample.filter((e) => !e.task.done).map((e) => dueSliceOf(e.task, NOW)))
      .toEqual(['overdue', 'today', 'week', 'later', 'none']);
    expect(sliceCounts(sample, DEFAULT_FILTERS, NOW)).toEqual({ all: 5, overdue: 1, today: 1, week: 1, later: 1, none: 1 });
  });

  it('combines contact and task filters', () => {
    expect(ids(filterEntries(sample, { ...DEFAULT_FILTERS, tagId: 'vip' }, NOW))).toEqual(['late', 'today']);
    expect(ids(filterEntries(sample, { ...DEFAULT_FILTERS, reply: 'responded', due: 'overdue' }, NOW))).toEqual(['late']);
    expect(ids(filterEntries(sample, { ...DEFAULT_FILTERS, priority: 'high' }, NOW))).toEqual(['week']);
    expect(ids(filterEntries(sample, { ...DEFAULT_FILTERS, reply: 'unknown' }, NOW))).toEqual(['week', 'later', 'none']);
    expect(ids(filterEntries(sample, { ...DEFAULT_FILTERS, view: 'done' }, NOW))).toEqual(['done']);
  });

  it('lists each matching contact once', () => {
    expect(contactsOf(filterEntries(sample, DEFAULT_FILTERS, NOW)).map((c) => c.id)).toEqual(['ana', 'ben', 'cy']);
  });

  it('groups by contact and by priority', () => {
    const open = filterEntries(sample, DEFAULT_FILTERS, NOW);
    expect(groupEntries(open, 'contact', 'open', NOW).map((g) => [g.label, g.items.length])).toEqual([['ana', 2], ['ben', 2], ['cy', 1]]);
    expect(groupEntries(open, 'priority', 'open', NOW).map((g) => g.key)).toEqual(['high', 'normal']);
  });

  it('says the filters in words', () => {
    expect(describeFilters({ ...DEFAULT_FILTERS, due: 'overdue', priority: 'high', tagId: 'vip' }, 'VIP'))
      .toBe('Overdue · High priority · tag VIP');
  });
});

describe('bulk edits', () => {
  const storeOf = (convs: Conversation[]) => ({ conversations: Object.fromEntries(convs.map((c) => [c.id, c])) }) as unknown as Store;
  const convs = [contact('ana', [
    task('timed', { dueAt: new Date(2026, 10, 20, 15, 30).getTime() }),
    task('undated'),
  ])];
  const strip = (s: Store) => tasksOf(s.conversations.ana).map(({ updatedAt: _u, ...t }) => t);

  it('postpones from today, keeping a time of day, and undoes exactly', () => {
    const edit = postponeBy(entriesOf(...convs), 3, NOW);
    const after = applyMutations(storeOf(convs), edit.apply, NOW).store;
    expect(tasksOf(after.conversations.ana).map((t) => [t.dueAt, !!t.allDay])).toEqual([
      [new Date(2026, 11, 5, 15, 30).getTime(), false],
      [day(3), true],
    ]);
    const back = applyMutations(after, edit.undo, NOW + 1).store;
    expect(strip(back)).toEqual(strip(storeOf(convs)));
  });

  it('postpones to a chosen date', () => {
    const edit = postponeTo(entriesOf(...convs), '2027-01-15');
    const after = applyMutations(storeOf(convs), edit.apply, NOW).store;
    expect(tasksOf(after.conversations.ana).map((t) => t.dueAt)).toEqual([
      new Date(2027, 0, 15, 15, 30).getTime(), new Date(2027, 0, 15).getTime(),
    ]);
    expect(postponeTo(entriesOf(...convs), '').apply).toEqual([]);
  });

  it('undoes done, priority and delete', () => {
    for (const edit of [setDoneOf(entriesOf(...convs), true), setPriorityOf(entriesOf(...convs), 'high'), deleteOf(entriesOf(...convs))]) {
      const after = applyMutations(storeOf(convs), edit.apply, NOW).store;
      expect(tasksOf(after.conversations.ana)).not.toEqual(tasksOf(convs[0]));
      const back = applyMutations(after, edit.undo, NOW + 1).store;
      expect(strip(back)).toEqual(strip(storeOf(convs)));
    }
  });

  it('sends nothing for tasks already as asked, or finished ones when postponing', () => {
    expect(setPriorityOf(entriesOf(...convs), 'normal').apply).toEqual([]);
    expect(postponeBy(sample.filter((e) => e.task.done), 3, NOW).apply).toEqual([]);
  });

  it('counts to next Monday', () => {
    expect(daysToNextMonday(NOW)).toBe(5);
    expect(daysToNextMonday(new Date(2026, 11, 7).getTime())).toBe(7);
    expect(daysToNextMonday(new Date(2026, 11, 6).getTime())).toBe(1);
  });
});
