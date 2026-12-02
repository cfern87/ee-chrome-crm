// The Follow-ups screen's logic: which tasks a filter shows, how they group,
// and the edits a bulk action sends (with the edits that undo them).
//
// Pure module: no chrome, no DOM, no React.

import type { Conversation } from './storage';
import type { Mutation } from './mutations';
import {
  addLocalDays, bucketOf, compareTasks, dueToInputs, inputsToDue, isOverdue, priorityOf, rescheduleDue,
  TASK_PRIORITIES, type FollowUpTask, type TaskEntry, type TaskPatch, type TaskPriority,
} from './tasks';

export type DueSlice = 'all' | 'overdue' | 'today' | 'week' | 'later' | 'none';
export type ReplyFilter = 'any' | 'responded' | 'read' | 'unread' | 'unknown';
export type GroupBy = 'due' | 'contact' | 'priority';

export interface FollowUpFilters {
  view: 'open' | 'done';
  due: DueSlice;
  priority: 'any' | TaskPriority;
  /** '' = any tag. */
  tagId: string;
  /** Whose turn it is in the conversation (Conversation.readState). */
  reply: ReplyFilter;
  search: string;
}

export const DEFAULT_FILTERS: FollowUpFilters = {
  view: 'open', due: 'all', priority: 'any', tagId: '', reply: 'any', search: '',
};

export const DUE_SLICE_LABELS: Record<DueSlice, string> = {
  all: 'All open',
  overdue: 'Overdue',
  today: 'Due today',
  week: 'Next 7 days',
  later: 'Later',
  none: 'No due date',
};

export const REPLY_LABELS: Record<ReplyFilter, string> = {
  any: 'Any reply state',
  responded: 'Needs response',
  read: 'Read, no reply',
  unread: 'Not read yet',
  unknown: 'Reply state unknown',
};

const PRIORITY_WORDS: Record<TaskPriority, string> = { high: 'High', normal: 'Normal', low: 'Low' };

export const entryKey = (e: TaskEntry): string => `${e.conv.id}:${e.task.id}`;

/** Which due slice an open task falls in. */
export function dueSliceOf(t: FollowUpTask, now: number): Exclude<DueSlice, 'all'> {
  const bucket = bucketOf(t, now);
  if (bucket === 'overdue' || bucket === 'today') return bucket;
  if (t.dueAt === undefined) return 'none';
  // Tomorrow through the seventh day from today.
  return t.dueAt < addLocalDays(now, 8) ? 'week' : 'later';
}

/** Every filter except the due slice, so the slice chips can count what each would show. */
export function matchesExceptDue(e: TaskEntry, f: FollowUpFilters): boolean {
  if ((f.view === 'done') !== !!e.task.done) return false;
  if (f.priority !== 'any' && priorityOf(e.task) !== f.priority) return false;
  if (f.tagId && !e.conv.tags.includes(f.tagId)) return false;
  if (f.reply !== 'any' && (e.conv.readState ?? 'unknown') !== f.reply) return false;
  const needle = f.search.trim().toLowerCase();
  if (!needle) return true;
  return e.task.title.toLowerCase().includes(needle)
    || (e.task.notes || '').toLowerCase().includes(needle)
    || (e.conv.participantName || '').toLowerCase().includes(needle);
}

export function filterEntries(entries: TaskEntry[], f: FollowUpFilters, now: number): TaskEntry[] {
  return entries
    .filter((e) => matchesExceptDue(e, f))
    .filter((e) => f.view === 'done' || f.due === 'all' || dueSliceOf(e.task, now) === f.due)
    .sort((a, b) => compareTasks(a.task, b.task));
}

export function sliceCounts(entries: TaskEntry[], f: FollowUpFilters, now: number): Record<DueSlice, number> {
  const counts: Record<DueSlice, number> = { all: 0, overdue: 0, today: 0, week: 0, later: 0, none: 0 };
  for (const e of entries) {
    if (e.task.done || !matchesExceptDue(e, { ...f, view: 'open' })) continue;
    counts.all++;
    counts[dueSliceOf(e.task, now)]++;
  }
  return counts;
}

export interface TaskGroup {
  key: string;
  label: string;
  danger?: boolean;
  items: TaskEntry[];
}

/** `entries` must already be in list order; groups keep it. */
export function groupEntries(entries: TaskEntry[], by: GroupBy, view: 'open' | 'done', now: number): TaskGroup[] {
  let groups: TaskGroup[];
  if (by === 'contact') {
    const byContact = new Map<string, TaskGroup>();
    for (const e of entries) {
      let g = byContact.get(e.conv.id);
      if (!g) {
        g = { key: e.conv.id, label: e.conv.participantName || 'Unknown', items: [] };
        byContact.set(e.conv.id, g);
      }
      g.items.push(e);
    }
    groups = [...byContact.values()];
  } else if (by === 'priority') {
    groups = TASK_PRIORITIES.map((p) => ({
      key: p, label: `${PRIORITY_WORDS[p]} priority`, items: entries.filter((e) => priorityOf(e.task) === p),
    }));
  } else if (view === 'done') {
    groups = [{ key: 'done', label: 'Completed', items: entries }];
  } else {
    groups = (['overdue', 'today', 'week', 'later', 'none'] as const).map((slice) => ({
      key: slice,
      label: DUE_SLICE_LABELS[slice],
      danger: slice === 'overdue',
      items: entries.filter((e) => dueSliceOf(e.task, now) === slice),
    }));
  }
  return groups.filter((g) => g.items.length > 0);
}

/** The contacts behind a set of tasks, each once, in list order. */
export function contactsOf(entries: TaskEntry[]): Conversation[] {
  const seen = new Map<string, Conversation>();
  for (const e of entries) if (!seen.has(e.conv.id)) seen.set(e.conv.id, e.conv);
  return [...seen.values()];
}

/** The filters in words, for the Contacts banner and a campaign's record. */
export function describeFilters(f: FollowUpFilters, tagName?: string): string {
  const parts = [f.view === 'done' ? 'Completed' : DUE_SLICE_LABELS[f.due]];
  if (f.priority !== 'any') parts.push(`${PRIORITY_WORDS[f.priority]} priority`);
  if (f.tagId) parts.push(`tag ${tagName || '(deleted tag)'}`);
  if (f.reply !== 'any') parts.push(REPLY_LABELS[f.reply]);
  if (f.search.trim()) parts.push(`“${f.search.trim()}”`);
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Bulk edits
// ---------------------------------------------------------------------------

export interface BulkEdit {
  /** What to send. Empty when the edit changes nothing. */
  apply: Mutation[];
  /** What puts it back. */
  undo: Mutation[];
}

const update = (e: TaskEntry, patch: TaskPatch): Mutation =>
  ({ op: 'updateTask', conversationId: e.conv.id, taskId: e.task.id, patch });

const dueNow = (t: FollowUpTask): TaskPatch => ({ dueAt: t.dueAt ?? null, allDay: !!t.allDay });

function editDue(entries: TaskEntry[], next: (t: FollowUpTask) => { dueAt: number; allDay: boolean } | null): BulkEdit {
  const out: BulkEdit = { apply: [], undo: [] };
  for (const e of entries) {
    if (e.task.done) continue;
    const due = next(e.task);
    if (!due || (due.dueAt === e.task.dueAt && due.allDay === !!e.task.allDay)) continue;
    out.apply.push(update(e, due));
    out.undo.push(update(e, dueNow(e.task)));
  }
  return out;
}

/** Due `days` from today (see rescheduleDue). */
export function postponeBy(entries: TaskEntry[], days: number, now: number): BulkEdit {
  return editDue(entries, (t) => rescheduleDue(t, days, now));
}

/** Due on a chosen date ("YYYY-MM-DD"); a task due at a time keeps that time. */
export function postponeTo(entries: TaskEntry[], date: string): BulkEdit {
  return editDue(entries, (t) => {
    const due = inputsToDue(date, dueToInputs(t).time);
    return due.dueAt === null ? null : { dueAt: due.dueAt, allDay: due.allDay };
  });
}

/** Days from today to next Monday (a week out when today is Monday). */
export function daysToNextMonday(now: number): number {
  return ((8 - new Date(now).getDay()) % 7) || 7;
}

export function setPriorityOf(entries: TaskEntry[], priority: TaskPriority): BulkEdit {
  const hits = entries.filter((e) => priorityOf(e.task) !== priority);
  return {
    apply: hits.map((e) => update(e, { priority })),
    undo: hits.map((e) => update(e, { priority: priorityOf(e.task) })),
  };
}

export function setDoneOf(entries: TaskEntry[], done: boolean): BulkEdit {
  const hits = entries.filter((e) => !!e.task.done !== done);
  return {
    apply: hits.map((e) => update(e, { done })),
    undo: hits.map((e) => update(e, { done: !done })),
  };
}

export function deleteOf(entries: TaskEntry[]): BulkEdit {
  return {
    apply: entries.map((e) => ({ op: 'deleteTask', conversationId: e.conv.id, taskId: e.task.id })),
    undo: entries.map((e) => ({ op: 'addTask', conversationId: e.conv.id, task: e.task })),
  };
}

export function overdueEntries(entries: TaskEntry[], now: number): TaskEntry[] {
  return entries.filter((e) => isOverdue(e.task, now));
}
