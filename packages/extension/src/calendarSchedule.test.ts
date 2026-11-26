import { describe, it, expect } from 'vitest';
import {
  normalizeAutomation, isDue, calendarDate, latestOccurrence, describeCalendar, describeSchedule, calendarFor,
  MONTHLY_MINUTES, YEARLY_MINUTES, ordinal, type CalendarRule,
} from './automations';

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m, d, h, min).getTime();

const firstMonday: CalendarRule = { every: 'month', on: { kind: 'weekday', nth: 1, weekday: 1 } };
const the15th: CalendarRule = { every: 'month', on: { kind: 'day', day: 15 } };
const marchFifteenth: CalendarRule = { every: 'year', month: 2, on: { kind: 'day', day: 15 } };

function scheduled(patch: Record<string, unknown>) {
  return normalizeAutomation({ id: 'a', kind: 'search', savedSearchId: 's', createdAt: 0, ...patch });
}

describe('calendarDate', () => {
  // November 2026: the 1st is a Sunday, the 30th a Monday.
  it('finds the Nth weekday of a month', () => {
    expect(calendarDate({ kind: 'weekday', nth: 1, weekday: 1 }, 2026, 10)).toBe(2); // first Monday
    expect(calendarDate({ kind: 'weekday', nth: 3, weekday: 0 }, 2026, 10)).toBe(15); // third Sunday
    expect(calendarDate({ kind: 'weekday', nth: 4, weekday: 6 }, 2026, 10)).toBe(28); // fourth Saturday
  });

  it('finds the last weekday of a month', () => {
    expect(calendarDate({ kind: 'weekday', nth: -1, weekday: 5 }, 2026, 10)).toBe(27); // last Friday
    expect(calendarDate({ kind: 'weekday', nth: -1, weekday: 1 }, 2026, 10)).toBe(30); // last Monday
  });

  it('clamps a day a month does not have, and -1 means the last day', () => {
    expect(calendarDate({ kind: 'day', day: 31 }, 2026, 3)).toBe(30); // 31st in April
    expect(calendarDate({ kind: 'day', day: 30 }, 2026, 1)).toBe(28); // 30th in February
    expect(calendarDate({ kind: 'day', day: -1 }, 2028, 1)).toBe(29); // last day, leap February
  });
});

describe('isDue for a monthly schedule', () => {
  const monthly = { ...scheduled({ everyMinutes: MONTHLY_MINUTES, calendar: the15th, runAtHour: 9 })! };

  it('runs once after its date, then waits for the next month', () => {
    expect(isDue(monthly, at(2026, 9, 15, 9, 5), at(2026, 10, 14))).toBe(false); // last ran for October's 15th
    expect(isDue(monthly, at(2026, 9, 15, 9, 5), at(2026, 10, 15, 8, 59))).toBe(false); // not yet 9 AM on the 15th
    expect(isDue(monthly, at(2026, 9, 15, 9, 5), at(2026, 10, 15, 9, 6))).toBe(true);
    expect(isDue(monthly, at(2026, 10, 15, 9, 6), at(2026, 10, 20))).toBe(false); // already ran this month
  });

  it('a new one waits for its first date instead of running on save', () => {
    const fresh = { ...monthly, createdAt: at(2026, 10, 10, 12) };
    expect(isDue(fresh, undefined, at(2026, 10, 12))).toBe(false);
    expect(isDue(fresh, undefined, at(2026, 10, 16))).toBe(true);
  });

  it('catches up with a missed month once the computer is back', () => {
    expect(isDue(monthly, at(2026, 8, 15, 9, 5), at(2026, 11, 2))).toBe(true);
  });
});

describe('isDue for a yearly schedule', () => {
  const yearly = { ...scheduled({ everyMinutes: YEARLY_MINUTES, calendar: marchFifteenth })! };

  it('runs once a year on its date', () => {
    expect(isDue(yearly, at(2026, 2, 15, 1), at(2026, 3, 1))).toBe(false);
    expect(isDue(yearly, at(2026, 2, 14), at(2026, 2, 16))).toBe(true); // last ran the day before
    expect(isDue(yearly, at(2026, 2, 14), at(2026, 2, 1))).toBe(false); // before this year's date, last run after last year's
    expect(isDue(yearly, at(2027, 2, 15, 1), at(2027, 2, 16))).toBe(false);
  });
});

describe('latestOccurrence', () => {
  it('is this period’s date once it has come, else the previous one', () => {
    expect(latestOccurrence(the15th, 9, at(2026, 10, 20))).toBe(at(2026, 10, 15, 9));
    expect(latestOccurrence(the15th, 9, at(2026, 10, 10))).toBe(at(2026, 9, 15, 9));
    expect(latestOccurrence(marchFifteenth, 0, at(2026, 1, 1))).toBe(at(2025, 2, 15));
  });
});

describe('normalizeAutomation for calendar schedules', () => {
  it('keeps a valid rule and its hour', () => {
    const a = scheduled({ everyMinutes: MONTHLY_MINUTES, calendar: firstMonday, runAtHour: 8 })!;
    expect(a.everyMinutes).toBe(MONTHLY_MINUTES);
    expect(a.calendar).toEqual(firstMonday);
    expect(a.runAtHour).toBe(8);
  });

  it('drops a rule that does not match its schedule', () => {
    expect(scheduled({ everyMinutes: YEARLY_MINUTES, calendar: firstMonday })!.calendar).toBeUndefined();
    expect(scheduled({ everyMinutes: MONTHLY_MINUTES, calendar: marchFifteenth })!.calendar).toBeUndefined();
  });

  it('a monthly or yearly schedule with no valid day reads as manual, not as a guess', () => {
    const bad = scheduled({ everyMinutes: MONTHLY_MINUTES, calendar: { every: 'month', on: { kind: 'day', day: 40 } } })!;
    expect(bad.everyMinutes).toBe(0);
    expect(bad.calendar).toBeUndefined();
  });

  it('rejects an out-of-range weekday or month', () => {
    expect(scheduled({ everyMinutes: MONTHLY_MINUTES, calendar: { every: 'month', on: { kind: 'weekday', nth: 5, weekday: 1 } } })!.everyMinutes).toBe(0);
    expect(scheduled({ everyMinutes: YEARLY_MINUTES, calendar: { every: 'year', month: 12, on: { kind: 'day', day: 1 } } })!.everyMinutes).toBe(0);
  });
});

describe('describing calendar schedules', () => {
  it('reads plainly', () => {
    expect(describeCalendar(firstMonday)).toBe('Once a month, on the first Monday');
    expect(describeCalendar(the15th)).toBe('Once a month, on the 15th');
    expect(describeCalendar({ every: 'month', on: { kind: 'day', day: -1 } })).toBe('Once a month, on the last day');
    expect(describeCalendar(marchFifteenth)).toBe('Once a year, March 15');
    expect(describeCalendar({ every: 'year', month: 10, on: { kind: 'weekday', nth: -1, weekday: 5 } })).toBe('Once a year, on the last Friday of November');
    expect(describeSchedule(MONTHLY_MINUTES, 9, the15th)).toMatch(/^Once a month, on the 15th, around 9/);
  });

  it('has ordinals', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 31].map(ordinal)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '31st']);
  });

  it('calendarFor carries the day over between month and year', () => {
    expect(calendarFor(MONTHLY_MINUTES, marchFifteenth)).toEqual({ every: 'month', on: marchFifteenth.on });
    expect(calendarFor(YEARLY_MINUTES, the15th)).toEqual({ every: 'year', month: 0, on: the15th.on });
    expect(calendarFor(60)).toBeUndefined();
  });
});
