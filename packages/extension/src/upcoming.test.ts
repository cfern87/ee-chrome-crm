import { describe, it, expect } from 'vitest';
import { isDue, normalizeAutomation, writeActions, describeSchedule, MONTHLY_MINUTES, YEARLY_MINUTES, WEEKLY_MINUTES, type Automation } from './automations';
import { nextRunAt, upcomingActions, type UpcomingInput } from './upcoming';
import { createCampaign } from './campaigns';
import type { Store } from './storage';

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m, d, h, min).getTime();

const action = (over: Record<string, unknown> = {}): Automation => normalizeAutomation({
  id: 'a1', name: 'Nudge', kind: 'search', savedSearchId: 's1', enabled: true, tagTriggers: [], steps: [],
  everyMinutes: 60, createdAt: at(2026, 0, 1), message: { template: 'Hi' }, ...over,
})!;

describe('nextRunAt agrees with isDue', () => {
  const schedules: Array<[string, Record<string, unknown>]> = [
    ['every 15 minutes', { everyMinutes: 15 }],
    ['every 12 hours', { everyMinutes: 720 }],
    ['daily, any time', { everyMinutes: 1440 }],
    ['daily at 9', { everyMinutes: 1440, runAtHour: 9 }],
    ['weekly, Friday at 9', { everyMinutes: WEEKLY_MINUTES, calendar: { every: 'week', weekday: 5 }, runAtHour: 9 }],
    ['weekly, Sunday any time', { everyMinutes: WEEKLY_MINUTES, calendar: { every: 'week', weekday: 0 } }],
    ['monthly on the last day', { everyMinutes: MONTHLY_MINUTES, calendar: { every: 'month', on: { kind: 'day', day: -1 } }, runAtHour: 9 }],
    ['monthly on the 31st', { everyMinutes: MONTHLY_MINUTES, calendar: { every: 'month', on: { kind: 'day', day: 31 } } }],
    ['monthly, first Monday', { everyMinutes: MONTHLY_MINUTES, calendar: { every: 'month', on: { kind: 'weekday', nth: 1, weekday: 1 } } }],
    ['yearly, Feb last day', { everyMinutes: YEARLY_MINUTES, calendar: { every: 'year', month: 1, on: { kind: 'day', day: -1 } } }],
  ];
  const nows = [at(2026, 0, 30, 8), at(2026, 0, 31, 10), at(2026, 1, 28, 23, 59), at(2026, 11, 31, 12)];

  it.each(schedules)('%s', (_label, over) => {
    const a = action(over);
    for (const now of nows) {
      for (const last of [undefined, now - 60_000, now - 26 * 3600_000, now - 40 * 86400_000]) {
        const next = nextRunAt(a, last, now)!;
        expect(next).toBeGreaterThanOrEqual(now);
        // Due now exactly when isDue says so.
        expect(next === now).toBe(isDue(a, last, now));
        if (next > now) {
          expect(isDue(a, last, next)).toBe(true);
          // And not due much before then (isDue allows a minute of slack).
          expect(isDue(a, last, next - 2 * 60_000)).toBe(false);
        }
      }
    }
  });

  it('is null when paused or unscheduled', () => {
    expect(nextRunAt(action({ enabled: false }), undefined, 1)).toBeNull();
    expect(nextRunAt(action({ everyMinutes: 0 }), undefined, 1)).toBeNull();
  });
});

const NOW = at(2026, 5, 10, 12);

function storeWith(actions: Automation[], withSearch = true): Store {
  return {
    conversations: { x: { id: 'x', participantName: 'X', tags: ['hot'], chatUrl: 'u' } },
    tags: { hot: { id: 'hot', name: 'hot' } },
    tagGroups: {}, fieldDefs: {}, history: {},
    savedSearches: withSearch ? {
      s1: { id: 's1', name: 'Warm', order: 0, createdAt: 1, query: { type: 'group', id: 'g', combinator: 'and', children: [{ type: 'condition', id: 'c', field: 'tags', op: 'hasAny', values: ['hot'] }] } },
    } : {},
    settings: writeActions({}, actions),
  } as unknown as Store;
}

function view(actions: Automation[], over: Partial<UpcomingInput> = {}, opts: { mine?: boolean; withSearch?: boolean } = {}) {
  return upcomingActions({
    workspaces: [{ workspace: 'personal', store: storeWith(actions, opts.withSearch), isMine: () => opts.mine ?? true }],
    runs: {}, isSender: true, campaigns: [], now: NOW, ...over,
  });
}

describe('upcomingActions', () => {
  it('lists only actions that message on a schedule, and counts event senders', () => {
    const v = view([
      action(),
      action({ id: 'tagOnly', message: undefined, steps: [{ kind: 'addTag', tagId: 'hot' }] }),
      action({ id: 'event', everyMinutes: 0, onReplied: true }),
    ]);
    expect(v.actions.map((r) => r.id)).toEqual(['a1']);
    expect(v.eventSenders).toBe(1);
    expect(v.actions[0]).toMatchObject({
      audience: 'Saved search “Warm”', matching: 1, due: true, estimated: false, runner: 'this computer',
      repeat: 'Only people it hasn’t messaged yet · up to 25 per run',
    });
  });

  it('times the next run from this computer’s record when it is the sender', () => {
    const v = view([action()], { runs: { a1: { startedAt: NOW - 600_000 } as any } });
    expect(v.actions[0].nextAt).toBe(NOW + 3_000_000);
  });

  it('elsewhere, uses the newest campaign it queued', () => {
    const c = { ...createCampaign({ template: 'Hi', recipients: [], automationId: 'a1' }), createdAt: NOW - 600_000 };
    const v = view([action()], { isSender: false, campaigns: [c] });
    expect(v.actions[0]).toMatchObject({ nextAt: NOW + 3_000_000, estimated: true, runner: 'your sending computer' });
  });

  it('elsewhere with no evidence, gives no time to an interval but a date to a daily hour', () => {
    expect(view([action()], { isSender: false }).actions[0].nextAt).toBeUndefined();
    const daily = view([action({ everyMinutes: 1440, runAtHour: 9 })], { isSender: false }).actions[0];
    expect(daily.nextAt).toBe(at(2026, 5, 11, 9));
    expect(daily.due).toBe(false);
  });

  it('names another member’s computer and keeps no time from my records', () => {
    const v = view([action({ runOn: 'sam@x.y' })], { runs: { a1: { startedAt: NOW } as any } }, { mine: false });
    expect(v.actions[0]).toMatchObject({ runner: 'sam@x.y’s computer', estimated: true });
    expect(v.actions[0].nextAt).toBeUndefined();
  });

  it('flags a deleted saved search and a paused action, with no next time', () => {
    const gone = view([action()], {}, { withSearch: false }).actions[0];
    expect(gone.blocker).toBe('Its saved search was deleted.');
    expect(gone.nextAt).toBeUndefined();
    const paused = view([action({ enabled: false })]).actions[0];
    expect(paused.paused).toBe(true);
    expect(paused.nextAt).toBeUndefined();
  });
});

describe('weekly schedule', () => {
  it('keeps its weekday, and is described by it', () => {
    const a = action({ everyMinutes: WEEKLY_MINUTES, calendar: { every: 'week', weekday: 5 }, runAtHour: 9 });
    expect(a.calendar).toEqual({ every: 'week', weekday: 5 });
    expect(describeSchedule(a.everyMinutes, a.runAtHour, a.calendar)).toMatch(/^Once a week, on Friday, around/);
  });
  it('without a valid weekday reads as only when I run it', () => {
    expect(action({ everyMinutes: WEEKLY_MINUTES, calendar: { every: 'week', weekday: 9 } }).everyMinutes).toBe(0);
  });
  it('next run is the coming Friday at 9', () => {
    const a = action({ everyMinutes: WEEKLY_MINUTES, calendar: { every: 'week', weekday: 5 }, runAtHour: 9, createdAt: at(2026, 5, 1) });
    // Wednesday June 10, 2026, after a run on Friday June 5.
    expect(nextRunAt(a, at(2026, 5, 5, 9, 2), at(2026, 5, 10, 12))).toBe(at(2026, 5, 12, 9));
  });
});
