// What the CRM button says about the open conversation with the panel closed.
// The point is the one case that went wrong: a to-do said "wait", the panel was
// shut, and the message went out anyway. So an open to-do must show by default,
// an overdue one must show as overdue, and a turned-off signal must not show.

import { describe, it, expect } from 'vitest';
import { clip, launcherSignals, launcherTooltip, LAUNCHER_SIGNALS, type LauncherContext } from './launcherSignals';
import type { Conversation, Tag, TagGroup } from './storage';
import type { FollowUpTask } from './tasks';

const NOW = new Date(2026, 11, 2, 12).getTime();
const DAY = 86_400_000;

function task(id: string, title: string, extra: Partial<FollowUpTask> = {}): FollowUpTask {
  return { id, title, createdAt: 1_000, updatedAt: 1_000, ...extra };
}

function conv(tasks: FollowUpTask[], tags: string[] = []): Conversation {
  return {
    id: 'c1', participantName: 'Pat', participantId: 'c1', lastMessage: '', lastMessageTime: 1_000,
    tags, archived: false, createdAt: 1_000, updatedAt: 1_000, tasks,
  } as Conversation;
}

const ctx = (c: Conversation | null, extra: Partial<LauncherContext> = {}): LauncherContext =>
  ({ conv: c, now: NOW, tags: {}, tagGroups: {}, ...extra });

const defaults = () => undefined;

describe('launcher signals', () => {
  it('shows nothing for a conversation that is not a saved contact', () => {
    expect(launcherSignals(ctx(null), defaults)).toEqual([]);
  });

  it('shows nothing for a contact with no open to-dos', () => {
    expect(launcherSignals(ctx(conv([task('t', 'done', { done: true })])), defaults)).toEqual([]);
  });

  it('shows a pending to-do by default — the "they are on vacation, wait" case', () => {
    const c = conv([task('t', 'Wait until back from vacation', { dueAt: NOW + 5 * DAY })]);
    expect(launcherSignals(ctx(c), defaults)).toEqual([{ id: 'openTasks', text: '1 to-do', tone: 'attention' }]);
  });

  it('a to-do with no due date still counts as pending', () => {
    expect(launcherSignals(ctx(conv([task('t', 'Someday')])), defaults).map((s) => s.text)).toEqual(['1 to-do']);
  });

  it('splits overdue from pending, overdue first, without double counting', () => {
    const c = conv([
      task('a', 'Late', { dueAt: NOW - DAY }),
      task('b', 'Later', { dueAt: NOW - 2 * DAY }),
      task('c', 'Soon', { dueAt: NOW + DAY }),
    ]);
    expect(launcherSignals(ctx(c), defaults)).toEqual([
      { id: 'overdueTasks', text: '2 overdue', tone: 'danger' },
      { id: 'openTasks', text: '1 to-do', tone: 'attention' },
    ]);
  });

  it('an all-day to-do due today is pending, not overdue', () => {
    const today = new Date(2026, 11, 2).getTime();
    const c = conv([task('t', 'Today', { dueAt: today, allDay: true })]);
    expect(launcherSignals(ctx(c), defaults).map((s) => s.id)).toEqual(['openTasks']);
  });

  it('a signal switched off is not shown; one switched on is', () => {
    const c = conv([task('a', 'Late', { dueAt: NOW - DAY }), task('b', 'Call about the offer', { dueAt: NOW + DAY })]);
    const choice: Record<string, boolean> = { overdueTasks: false, nextTask: true };
    const out = launcherSignals(ctx(c), (id) => choice[id]);
    expect(out.map((s) => s.id)).toEqual(['openTasks', 'nextTask']);
    // The most pressing open to-do: the overdue one, even though its count is hidden.
    expect(out[1].text).toBe('Late');
  });

  it('funnel stage shows the furthest stage of the first funnel the contact is in', () => {
    const g: TagGroup = { id: 'g', name: 'Pipeline', order: 0, createdAt: 1, funnel: true } as TagGroup;
    const tags: Record<string, Tag> = {
      s1: { id: 's1', name: 'Lead', color: '#000', groupId: 'g', order: 0, createdAt: 1 },
      s2: { id: 's2', name: 'Call booked', color: '#000', groupId: 'g', order: 1, createdAt: 1 },
    };
    const out = launcherSignals(ctx(conv([], ['s2']), { tags, tagGroups: { g } }), (id) => (id === 'funnelStage' ? true : undefined));
    expect(out).toEqual([{ id: 'funnelStage', text: 'Call booked', tone: 'info' }]);
  });

  it('every signal has a unique id and settings copy', () => {
    const ids = LAUNCHER_SIGNALS.map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const d of LAUNCHER_SIGNALS) expect(d.label && d.description).toBeTruthy();
  });

  it('clips long text to fit on the button', () => {
    expect(clip('short')).toBe('short');
    const long = clip('a'.repeat(60));
    expect(long.length).toBeLessThanOrEqual(28);
    expect(long.endsWith('…')).toBe(true);
  });

  it('the tooltip lists every open to-do whatever the toggles say', () => {
    const c = conv([task('a', 'Wait for vacation to end', { dueAt: NOW + 3 * DAY }), task('b', 'Old', { done: true })]);
    const tip = launcherTooltip(ctx(c), 'CRM');
    expect(tip).toContain('Wait for vacation to end');
    expect(tip).not.toContain('Old');
  });
});
